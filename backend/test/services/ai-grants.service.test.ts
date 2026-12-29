import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { startTestDb } from '../helpers/db';
import { User, IUser } from '../../src/db/models/user.model';
import { Permission, PermissionGroup } from '../../src/db/models/permission-group.model';
import { McpGrant, IMcpGrant } from '../../src/db/models/mcp-grant.model';
import { McpToken } from '../../src/db/models/mcp-token.model';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { AdminActor, ServiceError } from '../../src/services/admin/actor';
import { McpConfig } from '../../src/mcp/config';
import { issueTokens, McpOAuthProvider } from '../../src/mcp/auth/provider';
import { verifyToken } from '../../src/mcp/auth/verify-token';
import { sha256 } from '../../src/mcp/auth/secrets';

type AiGrantsService = typeof import('../../src/services/admin/ai-grants.service');

const config: McpConfig = {
  enabled: true,
  publicBaseUrl: new URL('https://admin.example.com/'),
  resourceUrl: new URL('https://admin.example.com/api/mcp'),
  redirectAllowlist: [],
  allowLocalhostRedirects: true,
};

let service: AiGrantsService;
let stopDb: () => Promise<void>;
let ada: IUser;
let bob: IUser;
let root: IUser;

const AI = [Permission.UseAiConnector];

function actor(admin: IUser, permissions: Permission[]): AdminActor {
  return { admin, permissions, context: { ip: '10.0.0.9', userAgent: 'test-agent' } };
}

function isServiceError(status: number) {
  return (err: unknown) => {
    assert.ok(err instanceof ServiceError, String(err));
    assert.equal((err as ServiceError).status, status);
    return true;
  };
}

async function grantFor(admin: IUser, clientId: string, clientName = 'Claude', scopes = ['admin.read', 'admin.write']): Promise<IMcpGrant> {
  return McpGrant.create({ admin: admin._id, clientId, clientName, scopes });
}

before(async () => {
  const db = await startTestDb();
  stopDb = db.stop;
  await Promise.all([User.init(), McpGrant.init(), McpToken.init(), AuditLog.init()]);
  service = await import('../../src/services/admin/ai-grants.service');
  const group = await PermissionGroup.create({ name: 'AI', permissions: [Permission.UseAiConnector] });
  ada = await User.create({ email: 'ada@x.com', firstName: 'Ada', lastName: 'Admin', isAdmin: true, permissionGroup: group._id });
  bob = await User.create({ email: 'bob@x.com', firstName: 'Bob', lastName: 'Boss', isAdmin: true, permissionGroup: group._id });
  root = await User.create({ email: 'root@x.com', firstName: 'Root', lastName: 'Owner', isAdmin: true, permissionGroup: group._id });
});

beforeEach(async () => {
  await Promise.all([McpGrant.deleteMany({}), McpToken.deleteMany({}), AuditLog.deleteMany({})]);
});

after(async () => {
  await stopDb();
});

test('listMyGrants returns only the admin\'s active grants and needs use_ai_connector', async () => {
  const mine = await grantFor(ada, 'c-ada', 'Claude', ['admin.read']);
  await grantFor(bob, 'c-bob', 'ChatGPT');
  const gone = await grantFor(ada, 'c-old', 'Old app');
  await McpGrant.updateOne({ _id: gone._id }, { $set: { revokedAt: new Date() } });
  const used = new Date('2026-12-20T10:00:00Z');
  await McpGrant.updateOne({ _id: mine._id }, { $set: { lastUsedAt: used } });

  const list = await service.listMyGrants(actor(ada, AI));
  assert.equal(list.length, 1);
  assert.deepEqual(Object.keys(list[0]).sort(), ['clientName', 'createdAt', 'expired', 'expiresAt', 'id', 'lastUsedAt', 'scopes']);
  assert.equal(list[0].expiresAt, null);
  assert.equal(list[0].expired, false);
  assert.equal(list[0].id, String(mine._id));
  assert.equal(list[0].clientName, 'Claude');
  assert.deepEqual(list[0].scopes, ['admin.read']);
  assert.equal(list[0].lastUsedAt?.toISOString(), used.toISOString());

  await assert.rejects(() => service.listMyGrants(actor(ada, [Permission.ManagePermissions])), isServiceError(403));
  await assert.rejects(() => service.listMyGrants(actor(ada, [])), isServiceError(403));
});

test('listAllGrants needs manage_permissions and adds the admin name and email', async () => {
  await grantFor(ada, 'c-ada', 'Claude');
  await grantFor(bob, 'c-bob', 'ChatGPT');
  const gone = await grantFor(bob, 'c-gone', 'Gone');
  await McpGrant.updateOne({ _id: gone._id }, { $set: { revokedAt: new Date() } });

  await assert.rejects(() => service.listAllGrants(actor(ada, AI)), isServiceError(403));

  const all = await service.listAllGrants(actor(root, [Permission.ManagePermissions]));
  assert.equal(all.length, 2);
  const byApp = new Map(all.map((item) => [item.clientName, item]));
  assert.deepEqual(byApp.get('Claude')?.admin, { id: String(ada._id), name: 'Ada Admin', email: 'ada@x.com' });
  assert.deepEqual(byApp.get('ChatGPT')?.admin, { id: String(bob._id), name: 'Bob Boss', email: 'bob@x.com' });
});

test('grant lists show the connection expiry, keep expired grants and still let them be disconnected', async () => {
  const live = await grantFor(ada, 'c-live', 'Live');
  const old = await grantFor(ada, 'c-expired', 'Expired');
  const future = new Date(Date.now() + 3600_000);
  const past = new Date(Date.now() - 1000);
  await McpGrant.updateOne({ _id: live._id }, { $set: { expiresAt: future } });
  await McpGrant.updateOne({ _id: old._id }, { $set: { expiresAt: past } });

  const mine = new Map((await service.listMyGrants(actor(ada, AI))).map((item) => [item.clientName, item]));
  assert.equal(mine.get('Live')?.expiresAt?.toISOString(), future.toISOString());
  assert.equal(mine.get('Live')?.expired, false);
  assert.equal(mine.get('Expired')?.expiresAt?.toISOString(), past.toISOString());
  assert.equal(mine.get('Expired')?.expired, true);

  const all = new Map((await service.listAllGrants(actor(root, [Permission.ManagePermissions]))).map((item) => [item.clientName, item]));
  assert.equal(all.get('Expired')?.expired, true);
  assert.equal(all.get('Live')?.expired, false);

  const result = await service.revokeGrant(actor(ada, AI), { grantId: String(old._id) });
  assert.equal(result.revoked, true);
  assert.equal((await service.listMyGrants(actor(ada, AI))).length, 1);
});

test('revoking your own grant revokes every token of every family and audits ai.revoked', async () => {
  const grant = await grantFor(ada, 'c-ada');
  const other = await grantFor(ada, 'c-keep', 'Keep me');
  const first = await issueTokens(grant, ['admin.read', 'admin.write'], undefined, { config });
  const second = await issueTokens(grant, ['admin.read'], undefined, { config });
  const kept = await issueTokens(other, ['admin.read'], undefined, { config });

  await verifyToken(first.access_token, { config });
  await verifyToken(second.access_token, { config });

  const result = await service.revokeGrant(actor(ada, AI), { grantId: String(grant._id) });
  assert.deepEqual(result, { id: String(grant._id), revoked: true, tokensRevoked: 4 });

  const saved = await McpGrant.findById(grant._id).lean();
  assert.ok(saved?.revokedAt);
  assert.equal(String(saved?.revokedBy), String(ada._id));

  const tokens = await McpToken.find({ grant: grant._id }).lean();
  assert.equal(tokens.length, 4);
  assert.ok(tokens.every((token) => token.revokedAt));
  assert.deepEqual([...new Set(tokens.map((token) => token.kind))].sort(), ['access', 'refresh']);

  await assert.rejects(() => verifyToken(first.access_token, { config }));
  await assert.rejects(() => verifyToken(second.access_token, { config }));
  await verifyToken(kept.access_token, { config });

  const audits = await AuditLog.find({ action: AuditAction.AiRevoked }).lean();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].category, 'ai');
  assert.equal(audits[0].targetType, 'mcp_grant');
  assert.equal(audits[0].targetId, String(grant._id));
  assert.equal(audits[0].targetLabel, 'Claude');
  assert.equal(audits[0].actorEmail, 'ada@x.com');
  assert.equal(audits[0].actorLabel, 'Ada Admin');
  assert.equal(audits[0].ip, '10.0.0.9');
  assert.equal((audits[0].meta as Record<string, unknown>).tokensRevoked, 4);
  assert.equal((audits[0].meta as Record<string, unknown>).ownerId, undefined);
});

test('old tokens stay dead when the same app is approved again after a revoke', async () => {
  const grant = await grantFor(ada, 'c-ada');
  const tokens = await issueTokens(grant, ['admin.read'], undefined, { config });
  await service.revokeGrant(actor(ada, AI), { grantId: String(grant._id) });

  await McpGrant.updateOne({ _id: grant._id }, { $unset: { revokedAt: 1, revokedBy: 1 } });

  await assert.rejects(() => verifyToken(tokens.access_token, { config }));
  const provider = new McpOAuthProvider({ config });
  const client = { client_id: 'c-ada', redirect_uris: ['http://127.0.0.1/cb'] };
  await assert.rejects(() => provider.exchangeRefreshToken(client, tokens.refresh_token!), (err: Error) => {
    assert.equal(err.name, 'InvalidGrantError');
    return true;
  });
  const refresh = await McpToken.findOne({ hash: sha256(tokens.refresh_token!) }).lean();
  assert.ok(refresh?.revokedAt);
});

function refreshClient(clientId: string) {
  return { client_id: clientId, redirect_uris: ['http://127.0.0.1/cb'] };
}

async function assertRefreshRefused(clientId: string, refreshToken: string) {
  const provider = new McpOAuthProvider({ config });
  await assert.rejects(() => provider.exchangeRefreshToken(refreshClient(clientId), refreshToken), (err: Error) => {
    assert.equal(err.name, 'InvalidGrantError');
    return true;
  });
}

test('revokeAllGrantsForAdmin ends every grant and token of that admin and audits each grant', async () => {
  const first = await grantFor(bob, 'c-one', 'Claude');
  const second = await grantFor(bob, 'c-two', 'ChatGPT');
  const kept = await grantFor(ada, 'c-ada');
  const a = await issueTokens(first, ['admin.read'], undefined, { config });
  const b = await issueTokens(second, ['admin.read'], undefined, { config });
  const k = await issueTokens(kept, ['admin.read'], undefined, { config });

  const count = await service.revokeAllGrantsForAdmin(bob._id as Types.ObjectId, { userId: root._id as Types.ObjectId, email: 'root@x.com', label: 'Root Owner' }, 'admin_deleted', { ip: '10.0.0.1' });
  assert.equal(count, 2);

  for (const grant of [first, second]) assert.ok((await McpGrant.findById(grant._id).lean())?.revokedAt);
  assert.equal(await McpToken.countDocuments({ admin: bob._id, revokedAt: { $exists: false } }), 0);
  await assert.rejects(() => verifyToken(a.access_token, { config }));
  await assertRefreshRefused('c-one', a.refresh_token!);
  await assertRefreshRefused('c-two', b.refresh_token!);
  await verifyToken(k.access_token, { config });

  const audits = await AuditLog.find({ action: AuditAction.AiRevoked }).lean();
  assert.equal(audits.length, 2);
  for (const audit of audits) {
    const meta = audit.meta as Record<string, unknown>;
    assert.equal(meta.reason, 'admin_deleted');
    assert.equal(meta.ownerEmail, 'bob@x.com');
    assert.equal(audit.actorEmail, 'root@x.com');
    assert.equal(audit.ip, '10.0.0.1');
  }
  assert.equal(String((await McpGrant.findById(first._id).lean())?.revokedBy), String(root._id));

  assert.equal(await service.revokeAllGrantsForAdmin(String(bob._id), { label: 'x' }, 'admin_deleted'), 0);
  assert.equal(await AuditLog.countDocuments({ action: AuditAction.AiRevoked }), 2);
});

test('demoting an admin with save() disconnects their AI apps and re-promoting does not bring them back', async () => {
  const grant = await grantFor(bob, 'c-bob');
  const tokens = await issueTokens(grant, ['admin.read', 'admin.write'], undefined, { config });
  try {
    const user = await User.findById(bob._id);
    user!.isAdmin = false;
    await user!.save();

    assert.ok((await McpGrant.findById(grant._id).lean())?.revokedAt);
    assert.equal(await McpToken.countDocuments({ grant: grant._id, revokedAt: { $exists: false } }), 0);
    const audit = await AuditLog.findOne({ action: AuditAction.AiRevoked }).lean();
    assert.equal(audit?.actorLabel, 'System (admin access removed)');
    assert.equal((audit?.meta as Record<string, unknown>).reason, 'admin_removed');

    user!.isAdmin = true;
    await user!.save();
    await assertRefreshRefused('c-bob', tokens.refresh_token!);
    await assert.rejects(() => verifyToken(tokens.access_token, { config }));

    user!.firstName = 'Bobby';
    await user!.save();
    assert.equal(await AuditLog.countDocuments({ action: AuditAction.AiRevoked }), 1);
  } finally {
    await User.updateOne({ _id: bob._id }, { $set: { isAdmin: true, firstName: 'Bob' } });
  }
});

test('demoting admins with updateOne or findOneAndUpdate disconnects their AI apps', async () => {
  const one = await grantFor(bob, 'c-bob');
  const two = await grantFor(ada, 'c-ada');
  const t1 = await issueTokens(one, ['admin.read'], undefined, { config });
  const t2 = await issueTokens(two, ['admin.read'], undefined, { config });
  try {
    await User.updateOne({ _id: bob._id }, { $set: { isAdmin: false } });
    await User.findOneAndUpdate({ _id: ada._id }, { isAdmin: false });

    await assertRefreshRefused('c-bob', t1.refresh_token!);
    await assertRefreshRefused('c-ada', t2.refresh_token!);
    assert.equal(await AuditLog.countDocuments({ action: AuditAction.AiRevoked }), 2);

    await User.updateMany({ _id: { $in: [bob._id, ada._id] } }, { $set: { isAdmin: true } });
    await assertRefreshRefused('c-bob', t1.refresh_token!);
    await assert.rejects(() => verifyToken(t2.access_token, { config }));
  } finally {
    await User.updateMany({ _id: { $in: [bob._id, ada._id] } }, { $set: { isAdmin: true } });
  }
});

test('listAllGrants keeps a grant whose admin no longer exists with admin null', async () => {
  const orphan = await McpGrant.create({ admin: new Types.ObjectId(), clientId: 'c-orphan', clientName: 'Orphan', scopes: ['admin.read'] });
  const all = await service.listAllGrants(actor(root, [Permission.ManagePermissions]));
  const row = all.find((item) => item.id === String(orphan._id));
  assert.equal(row?.admin, null);
});

test('another admin\'s grant needs manage_permissions to revoke', async () => {
  const grant = await grantFor(bob, 'c-bob', 'ChatGPT');
  const tokens = await issueTokens(grant, ['admin.read'], undefined, { config });

  await assert.rejects(
    () => service.revokeGrant(actor(ada, AI), { grantId: String(grant._id) }),
    (err: unknown) => {
      isServiceError(403)(err);
      assert.equal((err as ServiceError).reason, 'missing_permission');
      return true;
    },
  );
  assert.equal((await McpGrant.findById(grant._id).lean())?.revokedAt, undefined);
  await verifyToken(tokens.access_token, { config });
  assert.equal(await AuditLog.countDocuments({ action: AuditAction.AiRevoked }), 0);

  const result = await service.revokeGrant(actor(root, [Permission.ManagePermissions]), { grantId: String(grant._id) });
  assert.equal(result.revoked, true);
  await assert.rejects(() => verifyToken(tokens.access_token, { config }));

  const saved = await McpGrant.findById(grant._id).lean();
  assert.equal(String(saved?.revokedBy), String(root._id));
  const audit = await AuditLog.findOne({ action: AuditAction.AiRevoked }).lean();
  assert.equal(audit?.actorEmail, 'root@x.com');
  const meta = audit?.meta as Record<string, unknown>;
  assert.equal(meta.ownerId, String(bob._id));
  assert.equal(meta.ownerEmail, 'bob@x.com');
  assert.equal(meta.ownerName, 'Bob Boss');
});

test('revokeGrant refuses bad ids, unknown grants, already revoked grants and admins without either permission', async () => {
  const grant = await grantFor(ada, 'c-ada');
  await assert.rejects(() => service.revokeGrant(actor(ada, AI), { grantId: 'nope' }), isServiceError(400));
  await assert.rejects(
    () => service.revokeGrant(actor(ada, AI), { grantId: String(bob._id) }),
    isServiceError(404),
  );
  await assert.rejects(
    () => service.revokeGrant(actor(ada, [Permission.EmailUsers]), { grantId: String(grant._id) }),
    isServiceError(403),
  );
  await service.revokeGrant(actor(ada, AI), { grantId: String(grant._id) });
  await assert.rejects(() => service.revokeGrant(actor(ada, AI), { grantId: String(grant._id) }), isServiceError(404));
  assert.equal(await AuditLog.countDocuments({ action: AuditAction.AiRevoked }), 1);
});
