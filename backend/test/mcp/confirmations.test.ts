import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { startTestDb } from '../helpers/db';
import { IUser } from '../../src/db/models/user.model';
import { Permission } from '../../src/db/models/permission-group.model';
import { McpConfirmation } from '../../src/db/models/mcp-confirmation.model';
import { ServiceError } from '../../src/services/admin/actor';
import { McpContext } from '../../src/mcp/context';
import { sha256 } from '../../src/mcp/auth/secrets';
import {
  CONFIRMATION_INVALID_MESSAGE,
  CONFIRMATION_RETENTION_MS,
  OUTCOME_UNKNOWN_MESSAGE,
  SettledFailure,
  canonicalJson,
  consumeConfirmation,
  createConfirmation,
  normalizePrepared,
} from '../../src/mcp/confirmations';

let stop: () => Promise<void>;

function makeAdmin(): IUser {
  return { _id: new Types.ObjectId(), email: 'a@x.com', firstName: 'Ada', lastName: 'Admin' } as unknown as IUser;
}

function context(admin: IUser, grantId = new Types.ObjectId().toString(), signal?: AbortSignal): McpContext {
  const via = { kind: 'mcp' as const, clientName: 'Claude', grantId };
  return {
    admin,
    permissions: [Permission.EmailUsers],
    scopes: ['admin.read', 'admin.write'],
    grantId,
    clientId: 'c1',
    clientName: 'Claude',
    expiresAt: new Date(Date.now() + 3600_000),
    actor: { admin, permissions: [Permission.EmailUsers], via },
    requestId: 'r1',
    signal,
  };
}

async function rejectsWith(promise: Promise<unknown>, reason: string, message?: string) {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof ServiceError, `expected ServiceError, got ${String(err)}`);
    assert.equal(err.reason, reason);
    if (message) assert.equal(err.message, message);
    return true;
  });
}

before(async () => {
  const db = await startTestDb();
  stop = db.stop;
  await McpConfirmation.init();
});

beforeEach(async () => {
  await McpConfirmation.deleteMany({});
});

after(async () => {
  if (stop) await stop();
});

test('createConfirmation stores only the hash, the canonical input hash and a 15 minute expiry', async () => {
  const ctx = context(makeAdmin());
  const before = Date.now();
  const { confirmationToken, expiresAt } = await createConfirmation(ctx, 'send_email_to_user', { b: 1, a: 2 });
  assert.match(confirmationToken, /^nksc_[A-Za-z0-9_-]{40,}$/);
  const stored = await McpConfirmation.findOne({}).lean();
  assert.ok(stored);
  assert.equal(stored.tokenHash, sha256(confirmationToken));
  assert.notEqual(stored.tokenHash, confirmationToken);
  assert.equal(stored.inputHash, sha256(canonicalJson({ a: 2, b: 1 })));
  assert.equal(String(stored.admin), String(ctx.admin._id));
  assert.equal(String(stored.grant), ctx.grantId);
  assert.equal(stored.tool, 'send_email_to_user');
  const ttl = expiresAt.getTime() - before;
  assert.ok(ttl >= 15 * 60_000 - 1000 && ttl <= 15 * 60_000 + 1000, `ttl ${ttl}`);
  assert.equal(stored.usedAt, undefined);
});

test('canonicalJson sorts keys at every level and keeps array order', () => {
  assert.equal(canonicalJson({ b: [3, { y: 1, x: 2 }], a: { d: 1, c: 2 } }), '{"a":{"c":2,"d":1},"b":[3,{"x":2,"y":1}]}');
});

test('a realistic prepared input survives the Mongo round trip unchanged', async () => {
  const ctx = context(makeAdmin());
  const prepared = {
    groupId: new Types.ObjectId().toString(),
    mode: 'separate',
    addressing: undefined,
    title: 'Welcome {{firstName}}',
    contentMarkdown: 'Hello **there**',
    content: '<p>Hello <strong>there</strong></p>',
    subtitle: undefined,
    cc: [],
    bcc: ['boss@x.com'],
    memberCc: { [new Types.ObjectId().toString()]: ['a@x.com', 'b@x.com'] },
    recipients: [
      { userId: 'u1', email: 'one@x.com', cc: [], values: { team: 'Ops', note: '' } },
      { userId: 'u2', email: 'two@x.com', cc: ['m@x.com'], values: {}, threadId: undefined },
    ],
    onlyMembers: undefined,
    sendAt: new Date('2027-01-02T03:04:05.000Z'),
    nested: [[1, 2], [], [{ deep: [true, false, null] }]],
    count: 0,
    flag: false,
  };
  const { confirmationToken } = await createConfirmation(ctx, 'send_group_email', prepared);
  const expected = normalizePrepared(prepared);
  assert.equal('addressing' in (expected as Record<string, unknown>), false);
  assert.equal((expected as { sendAt: unknown }).sendAt, '2027-01-02T03:04:05.000Z');

  const stored = await McpConfirmation.findOne({ tokenHash: sha256(confirmationToken) }).lean();
  assert.deepEqual(stored?.input, expected);

  let seen: unknown;
  await consumeConfirmation(ctx, 'send_group_email', confirmationToken, async (input) => {
    seen = input;
    return { ok: true };
  });
  assert.deepEqual(seen, expected);
  assert.equal(canonicalJson(seen), canonicalJson(expected));
});

test('a token works once; a retry returns the identical stored result without running again', async () => {
  const ctx = context(makeAdmin());
  const { confirmationToken } = await createConfirmation(ctx, 'send_email_to_user', { userId: 'u1' });
  let calls = 0;
  const run = async (prepared: { userId: string }, markSent: () => Promise<void>) => {
    calls += 1;
    await markSent();
    return { emailId: 'e1', status: 'sent', to: prepared.userId, extra: undefined, list: [1, 2] };
  };
  const first = await consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run);
  const second = await consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run);
  assert.equal(calls, 1);
  assert.deepEqual(first, { emailId: 'e1', status: 'sent', to: 'u1', list: [1, 2] });
  assert.deepEqual(second, first);
  const stored = await McpConfirmation.findOne({}).lean();
  assert.ok(stored?.usedAt);
  assert.deepEqual(stored?.result, first);
});

test('another admin, another grant, another tool or a made-up token gets confirmation_invalid', async () => {
  const admin = makeAdmin();
  const ctx = context(admin);
  const { confirmationToken } = await createConfirmation(ctx, 'send_email_to_user', { userId: 'u1' });
  let calls = 0;
  const run = async () => {
    calls += 1;
    return { ok: true };
  };
  await rejectsWith(
    consumeConfirmation(context(makeAdmin(), ctx.grantId), 'send_email_to_user', confirmationToken, run),
    'confirmation_invalid',
    CONFIRMATION_INVALID_MESSAGE,
  );
  await rejectsWith(consumeConfirmation(context(admin), 'send_email_to_user', confirmationToken, run), 'confirmation_invalid');
  await rejectsWith(consumeConfirmation(ctx, 'send_group_email', confirmationToken, run), 'confirmation_invalid');
  await rejectsWith(consumeConfirmation(ctx, 'send_email_to_user', 'nksc_madeup', run), 'confirmation_invalid');
  assert.equal(calls, 0);
  assert.deepEqual(await consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run), { ok: true });
  assert.equal(calls, 1);
});

test('a token 16 minutes old gets confirmation_invalid', async () => {
  const ctx = context(makeAdmin());
  const { confirmationToken } = await createConfirmation(ctx, 'send_email_to_user', { userId: 'u1' });
  let calls = 0;
  await rejectsWith(
    consumeConfirmation(
      ctx,
      'send_email_to_user',
      confirmationToken,
      async () => {
        calls += 1;
        return { ok: true };
      },
      { now: new Date(Date.now() + 16 * 60_000) },
    ),
    'confirmation_invalid',
  );
  assert.equal(calls, 0);
});

test('if run fails before the irreversible step the token can be used again', async () => {
  const ctx = context(makeAdmin());
  const { confirmationToken } = await createConfirmation(ctx, 'send_email_to_user', { userId: 'u1' });
  let calls = 0;
  await rejectsWith(
    consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, async () => {
      calls += 1;
      throw new ServiceError(400, 'Recipient vanished.', 'not_found');
    }),
    'not_found',
  );
  const cleared = await McpConfirmation.findOne({}).lean();
  assert.equal(cleared?.usedAt, undefined);
  const result = await consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, async (_p, markSent) => {
    calls += 1;
    await markSent();
    return { ok: true };
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 2);
});

test('if run fails after markSent the outcome is unknown, kept used, and never re-run', async () => {
  const ctx = context(makeAdmin());
  const { confirmationToken } = await createConfirmation(ctx, 'send_email_to_user', { userId: 'u1' });
  let calls = 0;
  const run = async (_p: unknown, markSent: () => Promise<void>) => {
    calls += 1;
    await markSent();
    throw new Error('smtp socket closed');
  };
  await rejectsWith(consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run), 'outcome_unknown', OUTCOME_UNKNOWN_MESSAGE);
  const stored = await McpConfirmation.findOne({}).lean();
  assert.ok(stored?.usedAt);
  assert.deepEqual(stored?.result, { status: 'unknown', error: 'smtp socket closed' });
  await rejectsWith(consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run), 'outcome_unknown', OUTCOME_UNKNOWN_MESSAGE);
  assert.equal(calls, 1);
});

test('a SettledFailure after markSent is stored and replayed without re-running', async () => {
  const ctx = context(makeAdmin());
  const { confirmationToken } = await createConfirmation(ctx, 'send_onboarding_invite', { userId: 'u1' });
  let calls = 0;
  const run = async (_p: unknown, markSent: () => Promise<void>) => {
    calls += 1;
    await markSent();
    throw new SettledFailure(new ServiceError(502, 'Nothing was created.', 'invite_rolled_back'));
  };
  await rejectsWith(consumeConfirmation(ctx, 'send_onboarding_invite', confirmationToken, run), 'invite_rolled_back', 'Nothing was created.');
  const stored = await McpConfirmation.findOne({}).lean();
  assert.ok(stored?.usedAt);
  assert.deepEqual(stored?.result, { status: 'settled_failure', httpStatus: 502, message: 'Nothing was created.', reason: 'invite_rolled_back' });
  await assert.rejects(consumeConfirmation(ctx, 'send_onboarding_invite', confirmationToken, run), (err: unknown) => {
    assert.ok(err instanceof ServiceError);
    assert.equal(err.status, 502);
    assert.equal(err.reason, 'invite_rolled_back');
    return true;
  });
  assert.equal(calls, 1);
});

test('a SettledFailure before markSent releases the token and throws the inner error', async () => {
  const ctx = context(makeAdmin());
  const { confirmationToken } = await createConfirmation(ctx, 'send_onboarding_invite', { userId: 'u1' });
  await rejectsWith(
    consumeConfirmation(ctx, 'send_onboarding_invite', confirmationToken, async () => {
      throw new SettledFailure(new ServiceError(400, 'No.', 'nope'));
    }),
    'nope',
  );
  assert.equal((await McpConfirmation.findOne({}).lean())?.usedAt, undefined);
});

test('an aborted call stops at markSent and leaves the token usable', async () => {
  const admin = makeAdmin();
  const grantId = new Types.ObjectId().toString();
  const controller = new AbortController();
  const ctx = context(admin, grantId, controller.signal);
  const { confirmationToken } = await createConfirmation(ctx, 'send_email_to_user', { userId: 'u1' });
  let sent = 0;
  const run = async (_p: unknown, markSent: () => Promise<void>) => {
    controller.abort(new ServiceError(504, 'took too long', 'timeout'));
    await markSent();
    sent += 1;
    return { ok: true };
  };
  await rejectsWith(consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run), 'timeout');
  assert.equal(sent, 0);
  const stored = await McpConfirmation.findOne({}).lean();
  assert.equal(stored?.usedAt, undefined);
  const fresh = context(admin, grantId);
  assert.deepEqual(
    await consumeConfirmation(fresh, 'send_email_to_user', confirmationToken, async () => ({ ok: true })),
    { ok: true },
  );
});

test('two parallel calls with one token run the action once', async () => {
  const ctx = context(makeAdmin());
  const { confirmationToken } = await createConfirmation(ctx, 'send_email_to_user', { userId: 'u1' });
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const run = async (_p: unknown, markSent: () => Promise<void>) => {
    calls += 1;
    await markSent();
    await gate;
    return { emailId: 'e1' };
  };
  const first = consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await rejectsWith(consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run), 'confirmation_in_progress');
  release();
  assert.deepEqual(await first, { emailId: 'e1' });
  assert.deepEqual(await consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run), { emailId: 'e1' });
  assert.equal(calls, 1);
});

async function backdateClaim(token: string, ageMs: number, withSentAt: boolean) {
  const usedAt = new Date(Date.now() - ageMs);
  const set: Record<string, Date> = { usedAt, expiresAt: new Date(usedAt.getTime() + CONFIRMATION_RETENTION_MS) };
  if (withSentAt) set.sentAt = new Date(usedAt.getTime() + 1000);
  await McpConfirmation.updateOne({ tokenHash: sha256(token) }, { $set: set });
}

test('markSent persists sentAt before the irreversible step', async () => {
  const ctx = context(makeAdmin());
  const { confirmationToken } = await createConfirmation(ctx, 'send_email_to_user', { userId: 'u1' });
  let sentAtSeen: Date | undefined;
  await consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, async (_p, markSent) => {
    await markSent();
    sentAtSeen = (await McpConfirmation.findOne({ tokenHash: sha256(confirmationToken) }).lean())?.sentAt;
    return { ok: true };
  });
  assert.ok(sentAtSeen instanceof Date);
});

test('a claim abandoned 60 s ago after markSent becomes outcome_unknown and never re-runs', async () => {
  const ctx = context(makeAdmin());
  const { confirmationToken } = await createConfirmation(ctx, 'send_email_to_user', { userId: 'u1' });
  await backdateClaim(confirmationToken, 60_000, true);
  let calls = 0;
  const run = async () => {
    calls += 1;
    return { ok: true };
  };
  await rejectsWith(consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run), 'outcome_unknown', OUTCOME_UNKNOWN_MESSAGE);
  const stored = await McpConfirmation.findOne({}).lean();
  assert.deepEqual(stored?.result, { status: 'unknown', error: 'interrupted' });
  await rejectsWith(consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run), 'outcome_unknown');
  assert.equal(calls, 0);
});

test('a claim abandoned 60 s ago before markSent is released and runs normally', async () => {
  const ctx = context(makeAdmin());
  const { confirmationToken } = await createConfirmation(ctx, 'send_email_to_user', { userId: 'u1' });
  await backdateClaim(confirmationToken, 60_000, false);
  let calls = 0;
  const run = async (_p: unknown, markSent: () => Promise<void>) => {
    calls += 1;
    await markSent();
    return { emailId: 'e9' };
  };
  assert.deepEqual(await consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run), { emailId: 'e9' });
  assert.deepEqual(await consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run), { emailId: 'e9' });
  assert.equal(calls, 1);
});

test('a claim younger than the 30 s lease with no result stays in progress', async () => {
  const ctx = context(makeAdmin());
  const { confirmationToken } = await createConfirmation(ctx, 'send_email_to_user', { userId: 'u1' });
  await backdateClaim(confirmationToken, 10_000, false);
  await rejectsWith(
    consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, async () => ({ ok: true })),
    'confirmation_in_progress',
  );
});

test('a used token is kept 24 h and a retry after 20 minutes returns the stored result', async () => {
  const ctx = context(makeAdmin());
  const { confirmationToken, expiresAt } = await createConfirmation(ctx, 'send_email_to_user', { userId: 'u1' });
  let calls = 0;
  const run = async (_p: unknown, markSent: () => Promise<void>) => {
    calls += 1;
    await markSent();
    return { emailId: 'e1', status: 'sent' };
  };
  const first = await consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run);
  const stored = await McpConfirmation.findOne({}).lean();
  assert.ok(stored?.usedAt);
  assert.equal(stored.expiresAt.getTime(), stored.usedAt.getTime() + CONFIRMATION_RETENTION_MS);
  assert.equal(stored.claimableUntil?.getTime(), expiresAt.getTime());
  const later = await consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, run, {
    now: new Date(Date.now() + 20 * 60_000),
  });
  assert.deepEqual(later, first);
  assert.equal(calls, 1);
});

test('a failure before markSent restores the 15 minute expiry', async () => {
  const ctx = context(makeAdmin());
  const { confirmationToken, expiresAt } = await createConfirmation(ctx, 'send_email_to_user', { userId: 'u1' });
  await assert.rejects(
    consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, async () => {
      throw new ServiceError(400, 'nope', 'bad');
    }),
  );
  const stored = await McpConfirmation.findOne({}).lean();
  assert.equal(stored?.usedAt, undefined);
  assert.equal(stored?.expiresAt.getTime(), expiresAt.getTime());
});

test('a run whose lease was taken over cannot mark sent and does not release the new claim', async () => {
  const ctx = context(makeAdmin());
  const { confirmationToken } = await createConfirmation(ctx, 'send_email_to_user', { userId: 'u1' });
  const takeover = new Date(Date.now() + 5_000);
  let sent = 0;
  await rejectsWith(
    consumeConfirmation(ctx, 'send_email_to_user', confirmationToken, async (_p, markSent) => {
      await McpConfirmation.updateOne({ tokenHash: sha256(confirmationToken) }, { $set: { usedAt: takeover } });
      await markSent();
      sent += 1;
      return { ok: true };
    }),
    'confirmation_in_progress',
  );
  assert.equal(sent, 0);
  const stored = await McpConfirmation.findOne({}).lean();
  assert.equal(stored?.usedAt?.getTime(), takeover.getTime());
  assert.equal(stored?.sentAt, undefined);
});
