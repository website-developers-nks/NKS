import test, { before, after } from 'node:test';
import '../helpers/r2-env';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { Server } from 'node:http';
import { Types } from 'mongoose';
import { startTestDb } from '../helpers/db';
import { startTestSmtp, CapturedMail } from '../helpers/smtp';
import { installFakeR2, FakeR2 } from '../helpers/fake-r2';
import { User, IUser } from '../../src/db/models/user.model';
import { UserGroup } from '../../src/db/models/user-group.model';
import { ScheduledEmail, ScheduledEmailStatus, CombinedAddressing } from '../../src/db/models/scheduled-email.model';
import { AdminAttachment } from '../../src/db/models/admin-attachment.model';
import { OnboardingAuth } from '../../src/db/models/onboarding-auth.model';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { Permission, PermissionGroup } from '../../src/db/models/permission-group.model';
import { RateLimitHit } from '../../src/db/models/rate-limit-hit.model';
import { AdminActor, ServiceError } from '../../src/services/admin/actor';

type EmailsService = typeof import('../../src/services/admin/emails.service');
type CronService = typeof import('../../src/services/scheduled-email.service');
type Json = Record<string, any>;

const PUBLIC_BASE = 'https://admin.example.com';
const HOUR = 60 * 60 * 1000;

let emails: EmailsService;
let cron: CronService;
let stopDb: () => Promise<void>;
let stopSmtp: () => Promise<void>;
let mails: CapturedMail[];
let fakeR2: FakeR2;
let server: Server;
let base: string;
let admin: IUser;
let other: IUser;
let viewer: IUser;
let ada: IUser;
let bob: IUser;
let cat: IUser;

const emailer = (who: IUser = admin): AdminActor => ({ admin: who, permissions: [Permission.EmailUsers] });
const outsider = (): AdminActor => ({ admin, permissions: [Permission.ViewAuditLogs] });

function isServiceError(status: number, reason?: string) {
  return (err: unknown) => {
    assert.ok(err instanceof ServiceError, String(err));
    assert.equal(err.status, status, err.message);
    if (reason !== undefined) assert.equal(err.reason, reason);
    return true;
  };
}

const roundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const later = (hours = 2) => new Date(Date.now() + hours * HOUR).toISOString();

async function waitForMails(count: number) {
  for (let i = 0; i < 100 && mails.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 20));
}

function api(path: string, who: IUser | undefined, init: RequestInit & { json?: unknown } = {}) {
  const headers: Record<string, string> = { Accept: 'application/json', Origin: PUBLIC_BASE };
  if (who) headers.Cookie = `admin-auth=${who.authKey}`;
  if (init.json !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(`${base}/api/admin${path}`, {
    ...init,
    body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
    headers: { ...headers, ...(init.headers as Record<string, string>) },
  });
}

async function json(response: Response): Promise<Json> {
  return (await response.json()) as Json;
}

async function file(name: string, owner: IUser = admin) {
  const path = `admin-attachments/${String(owner._id)}/${new Types.ObjectId()}-${name}`;
  fakeR2.store.set(path, Buffer.from(`contents of ${name}`));
  return AdminAttachment.create({ uploadedBy: owner._id, originalName: name, mimeType: 'text/plain', sizeBytes: 20, path });
}

async function scheduleUserEmail(user: IUser, extra: Record<string, unknown> = {}) {
  const prepared = await emails.prepareUserEmail(emailer(), {
    userId: String(user._id),
    title: 'Original title',
    markdown: 'Original **body** for {{firstName}}',
    scheduledAt: later(),
    ...extra,
  });
  const result = await emails.executeUserEmail(emailer(), roundTrip(prepared), {});
  assert.equal(result.scheduled, true);
  return result.id;
}

before(async () => {
  const smtp = await startTestSmtp();
  mails = smtp.mails;
  stopSmtp = smtp.stop;
  process.env.SMTP_INDIA_HOST = '127.0.0.1';
  process.env.SMTP_INDIA_PORT = String(smtp.port);
  process.env.SMTP_INDIA_SECURE = 'false';
  process.env.SMTP_INDIA_USER = 'hr@nks.test';
  process.env.SMTP_INDIA_PASS = 'test';
  process.env.SMTP_INDIA_FROM_ADDRESS = 'hr@nks.test';
  process.env.MCP_ENABLED = 'true';
  process.env.PUBLIC_BASE_URL = PUBLIC_BASE;
  process.env.CORS_ORIGINS = PUBLIC_BASE;

  const db = await startTestDb();
  stopDb = db.stop;
  await Promise.all([User.init(), UserGroup.init(), OnboardingAuth.init(), RateLimitHit.init()]);

  emails = await import('../../src/services/admin/emails.service');
  cron = await import('../../src/services/scheduled-email.service');
  fakeR2 = await installFakeR2();

  const app = (await import('../../src/app')).default;
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const emailers = await PermissionGroup.create({ name: 'Emailers', permissions: [Permission.EmailUsers] });
  const viewers = await PermissionGroup.create({ name: 'Viewers', permissions: [Permission.ViewAuditLogs, Permission.ManageUsers] });
  const now = new Date();
  admin = await User.create({ email: 'root@x.com', firstName: 'Root', lastName: 'Admin', isAdmin: true, permissionGroup: emailers._id, authKey: 'key-root', lastLoginAt: now });
  other = await User.create({ email: 'olive@x.com', firstName: 'Olive', lastName: 'Other', isAdmin: true, permissionGroup: emailers._id, authKey: 'key-olive', lastLoginAt: now });
  viewer = await User.create({ email: 'vic@x.com', firstName: 'Vic', lastName: 'Viewer', isAdmin: true, permissionGroup: viewers._id, authKey: 'key-vic', lastLoginAt: now });
  ada = await User.create({ email: 'ada@x.com', firstName: 'Ada', lastName: 'Lovelace' });
  bob = await User.create({ email: 'bob@x.com', firstName: 'Bob', lastName: 'Builder' });
  cat = await User.create({ email: 'cat@x.com', firstName: 'Cat', lastName: 'Stevens' });
});

after(async () => {
  fakeR2?.restore();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (stopDb) await stopDb();
  if (stopSmtp) await stopSmtp();
});

test('a scheduled email to a person is edited in place and the cron sends the new version', async () => {
  const keep = await file('keep.txt');
  const drop = await file('drop.txt');
  const id = await scheduleUserEmail(ada, { cc: ['old@x.com'], attachmentIds: [String(keep._id), String(drop._id)] });

  const editable = await emails.getEditableUserEmail(emailer(), String(ada._id), id);
  assert.equal(editable.kind, 'user');
  assert.equal(editable.title, 'Original title');
  assert.equal(editable.contentMarkdown, 'Original **body** for Ada');
  assert.deepEqual(editable.cc, ['old@x.com']);
  assert.deepEqual(editable.attachments.map((entry) => entry.name).sort(), ['drop.txt', 'keep.txt']);
  assert.ok(editable.attachments.every((entry) => Types.ObjectId.isValid(entry.id)));
  assert.equal(editable.replyTo, null);
  assert.deepEqual(editable.people, [{ id: String(ada._id), firstName: 'Ada', lastName: 'Lovelace', email: 'ada@x.com', values: {} }]);

  const added = await file('added.txt');
  const when = later(3);
  const prepared = await emails.prepareUserEmailUpdate(emailer(), {
    userId: String(ada._id),
    emailId: id,
    title: 'New title for {{firstName}}',
    subtitle: 'A subtitle',
    content: '<p>New <strong>body</strong></p>',
    contentMarkdown: 'New **body**',
    bcc: ['hr@x.com'],
    scheduledAt: when,
    attachmentIds: [String(keep._id), String(added._id)],
  });
  const result = await emails.executeUserEmailUpdate(emailer(), roundTrip(prepared), {});
  assert.equal(result.id, id);
  assert.equal(result.updated, true);
  assert.equal(new Date(result.scheduledAt).toISOString(), new Date(when).toISOString());

  const record = await ScheduledEmail.findById(id).lean();
  assert.equal(record?.status, ScheduledEmailStatus.Pending);
  assert.equal(record?.title, 'New title for Ada');
  assert.equal(record?.subtitle, 'A subtitle');
  assert.equal(record?.contentMarkdown, 'New **body**');
  assert.equal(record?.contentHtml, '<p>New <strong>body</strong></p>');
  assert.equal(record?.cc, undefined);
  assert.deepEqual(record?.bcc, ['hr@x.com']);
  assert.deepEqual((record?.attachments ?? []).map(String).sort(), [String(keep._id), String(added._id)].sort());
  assert.equal(record?.scheduledAt.toISOString(), new Date(when).toISOString());

  assert.ok(await AdminAttachment.exists({ _id: drop._id }), 'a removed file is kept, as after a cancel or a send');

  const beforeMails = mails.length;
  const run = await cron.sendDueScheduledEmails(new Date(Date.now() + 4 * HOUR));
  assert.ok(run.sent >= 1);
  await waitForMails(beforeMails + 1);
  const mail = mails.find((entry) => entry.envelopeTo.includes('ada@x.com') && entry.subject === 'New title for Ada');
  assert.ok(mail, 'the edited email went out');
  assert.ok(mail!.envelopeTo.includes('hr@x.com'));
  assert.ok(!mail!.envelopeTo.includes('old@x.com'));
  assert.ok(mail!.raw.includes('added.txt'));
  assert.ok(!mail!.raw.includes('drop.txt'));
});

test('an edit records an audit entry without the email body', async () => {
  await AuditLog.deleteMany({});
  const id = await scheduleUserEmail(bob);
  const prepared = await emails.prepareUserEmailUpdate(
    { ...emailer(), context: { ip: '10.0.0.1', userAgent: 'test-agent' } },
    {
      userId: String(bob._id),
      emailId: id,
      title: 'Original title',
      markdown: 'SecretBody42 changed',
      scheduledAt: later(5),
    },
  );
  await emails.executeUserEmailUpdate({ ...emailer(), context: { ip: '10.0.0.1', userAgent: 'test-agent' } }, prepared, {});

  const entries = await AuditLog.find({ action: AuditAction.ScheduledEmailUpdated }).lean();
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.category, 'email');
  assert.equal(entry.targetType, 'scheduled_email');
  assert.equal(entry.targetId, id);
  assert.equal(String(entry.actorUserId), String(admin._id));
  assert.equal(entry.ip, '10.0.0.1');
  assert.equal(entry.meta?.kind, 'user');
  assert.deepEqual((entry.meta?.changed as string[]).sort(), ['content', 'scheduledAt']);
  assert.ok(!JSON.stringify(entry).includes('SecretBody42'), JSON.stringify(entry));
});

test('editing needs Email Users, a pending email of that person and valid input', async () => {
  const id = await scheduleUserEmail(cat);
  const base = { userId: String(cat._id), emailId: id, title: 'T', markdown: 'M', scheduledAt: later() };

  await assert.rejects(() => emails.getEditableUserEmail(outsider(), String(cat._id), id), isServiceError(403, 'missing_permission'));
  await assert.rejects(() => emails.prepareUserEmailUpdate(outsider(), base), isServiceError(403, 'missing_permission'));
  await assert.rejects(() => emails.prepareUserEmailUpdate(emailer(), { ...base, userId: String(ada._id) }), isServiceError(404));
  await assert.rejects(() => emails.prepareUserEmailUpdate(emailer(), { ...base, emailId: 'nope' }), isServiceError(400));
  await assert.rejects(() => emails.prepareUserEmailUpdate(emailer(), { ...base, title: '  ' }), isServiceError(400));
  await assert.rejects(() => emails.prepareUserEmailUpdate(emailer(), { ...base, markdown: '' }), isServiceError(400));
  await assert.rejects(() => emails.prepareUserEmailUpdate(emailer(), { ...base, title: 'Hi {{nope}}' }), isServiceError(400, 'unknown_placeholder'));
  await assert.rejects(
    () => emails.prepareUserEmailUpdate(emailer(), { ...base, scheduledAt: new Date(Date.now() - HOUR).toISOString() }),
    isServiceError(400),
  );
  await assert.rejects(() => emails.prepareUserEmailUpdate(emailer(), { ...base, scheduledAt: undefined }), isServiceError(400, 'schedule_required'));
  await assert.rejects(() => emails.prepareUserEmailUpdate(emailer(), { ...base, scheduledAt: 'soon' }), isServiceError(400));

  const foreign = await file('theirs.txt', other);
  await assert.rejects(
    () => emails.prepareUserEmailUpdate(emailer(), { ...base, attachmentIds: [String(foreign._id)] }),
    isServiceError(400),
  );
  const many = await Promise.all(Array.from({ length: 11 }, (_, index) => file(`f${index}.txt`)));
  await assert.rejects(
    () => emails.prepareUserEmailUpdate(emailer(), { ...base, attachmentIds: many.map((doc) => String(doc._id)) }),
    isServiceError(400),
  );

  const record = await ScheduledEmail.findById(id).lean();
  assert.equal(record?.title, 'Original title');
});

test('a file already on the email can be kept by another admin, and a deleted one is refused', async () => {
  const theirs = await file('theirs-kept.txt', other);
  const prepared = await emails.prepareUserEmail(emailer(other), {
    userId: String(ada._id),
    title: 'From Olive',
    markdown: 'Body',
    scheduledAt: later(),
    attachmentIds: [String(theirs._id)],
  });
  const { id } = await emails.executeUserEmail(emailer(other), prepared, {});

  const update = await emails.prepareUserEmailUpdate(emailer(), {
    userId: String(ada._id),
    emailId: id,
    title: 'From Olive, edited by Root',
    markdown: 'Body',
    scheduledAt: later(),
    attachmentIds: [String(theirs._id)],
  });
  await emails.executeUserEmailUpdate(emailer(), update, {});
  assert.deepEqual((await ScheduledEmail.findById(id).lean())?.attachments?.map(String), [String(theirs._id)]);

  await AdminAttachment.deleteOne({ _id: theirs._id });
  await assert.rejects(
    () => emails.prepareUserEmailUpdate(emailer(), {
      userId: String(ada._id),
      emailId: id,
      title: 'Again',
      markdown: 'Body',
      scheduledAt: later(),
      attachmentIds: [String(theirs._id)],
    }),
    isServiceError(400),
  );
});

test('sent, cancelled, failed and claimed emails cannot be edited and stay unchanged', async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['sent', { status: ScheduledEmailStatus.Sent, sentAt: new Date() }],
    ['cancelled', { status: ScheduledEmailStatus.Cancelled, cancelledAt: new Date() }],
    ['failed', { status: ScheduledEmailStatus.Failed }],
    ['claimed', { lockedUntil: new Date(Date.now() + 60_000) }],
  ];
  for (const [label, change] of cases) {
    const id = await scheduleUserEmail(bob);
    await ScheduledEmail.updateOne({ _id: id }, { $set: change });
    await assert.rejects(() => emails.getEditableUserEmail(emailer(), String(bob._id), id), isServiceError(409, 'not_editable'), label);
    await assert.rejects(
      () => emails.prepareUserEmailUpdate(emailer(), { userId: String(bob._id), emailId: id, title: 'X', markdown: 'Y', scheduledAt: later() }),
      isServiceError(409, 'not_editable'),
      label,
    );
    assert.equal((await ScheduledEmail.findById(id).lean())?.title, 'Original title', label);
  }

  const sentId = await scheduleUserEmail(bob);
  await ScheduledEmail.updateOne({ _id: sentId }, { $set: { status: ScheduledEmailStatus.Sent } });
  await assert.rejects(
    () => emails.getEditableUserEmail(emailer(), String(bob._id), sentId),
    (err: unknown) => {
      isServiceError(409, 'not_editable')(err);
      assert.equal((err as Error).message, 'This email has already been sent or cancelled and can no longer be edited.');
      return true;
    },
  );
});

test('when the cron claims the email between the preview and the save, the save is refused and the cron sends the original', async () => {
  const id = await scheduleUserEmail(cat);
  const prepared = await emails.prepareUserEmailUpdate(emailer(), {
    userId: String(cat._id),
    emailId: id,
    title: 'Too late edit',
    markdown: 'Too late',
    scheduledAt: later(),
  });

  await ScheduledEmail.updateOne({ _id: id }, { $set: { lockedUntil: new Date(Date.now() + 60_000) } });
  await assert.rejects(() => emails.executeUserEmailUpdate(emailer(), prepared, {}), isServiceError(409, 'not_editable'));
  assert.equal((await ScheduledEmail.findById(id).lean())?.title, 'Original title');

  await ScheduledEmail.updateOne({ _id: id }, { $set: { status: ScheduledEmailStatus.Sent }, $unset: { lockedUntil: 1 } });
  await assert.rejects(() => emails.executeUserEmailUpdate(emailer(), prepared, {}), isServiceError(409, 'not_editable'));
  assert.equal((await ScheduledEmail.findById(id).lean())?.title, 'Original title');
});

test('an edit that wins the race is what the cron claims and sends', async () => {
  const id = await scheduleUserEmail(ada);
  await ScheduledEmail.updateOne({ _id: id }, { $set: { scheduledAt: new Date(Date.now() - 1000) } });
  const prepared = await emails.prepareUserEmailUpdate(emailer(), {
    userId: String(ada._id),
    emailId: id,
    title: 'Race winner',
    markdown: 'Won',
    scheduledAt: new Date(Date.now() + 2000).toISOString(),
  });
  await emails.executeUserEmailUpdate(emailer(), prepared, {});
  const record = await ScheduledEmail.findById(id);
  const beforeMails = mails.length;
  assert.equal(await cron.deliverScheduledEmail(record!), 'sent');
  await waitForMails(beforeMails + 1);
  assert.equal(mails[mails.length - 1].subject, 'Race winner');
  await assert.rejects(
    () => emails.prepareUserEmailUpdate(emailer(), { userId: String(ada._id), emailId: id, title: 'After', markdown: 'After', scheduledAt: later() }),
    isServiceError(409, 'not_editable'),
  );
});

test('the reply thread of a person\'s email can be changed or removed', async () => {
  const parent = await ScheduledEmail.create({
    user: bob._id,
    title: 'Welcome aboard',
    contentHtml: '<p>hi</p>',
    scheduledAt: new Date(),
    status: ScheduledEmailStatus.Sent,
    messageId: '<welcome-1@nks.test>',
  });
  const id = await scheduleUserEmail(bob);

  const threaded = await emails.prepareUserEmailUpdate(emailer(), {
    userId: String(bob._id),
    emailId: id,
    title: 'Follow up',
    markdown: 'More',
    scheduledAt: later(),
    replyToEmailId: String(parent._id),
  });
  await emails.executeUserEmailUpdate(emailer(), threaded, {});
  let record = await ScheduledEmail.findById(id).lean();
  assert.equal(record?.subject, 'Re: Welcome aboard');
  assert.equal(record?.inReplyTo, '<welcome-1@nks.test>');
  assert.equal(String(record?.replyTo), String(parent._id));

  const editable = await emails.getEditableUserEmail(emailer(), String(bob._id), id);
  assert.deepEqual(editable.replyTo, { kind: 'email', id: String(parent._id), subject: 'Welcome aboard' });

  const plain = await emails.prepareUserEmailUpdate(emailer(), {
    userId: String(bob._id),
    emailId: id,
    title: 'Follow up',
    markdown: 'More',
    scheduledAt: later(),
  });
  await emails.executeUserEmailUpdate(emailer(), plain, {});
  record = await ScheduledEmail.findById(id).lean();
  assert.equal(record?.subject, undefined);
  assert.equal(record?.inReplyTo, undefined);
  assert.equal(record?.replyTo, undefined);

  const unsent = await ScheduledEmail.create({
    user: bob._id,
    title: 'Not yet',
    contentHtml: '<p>x</p>',
    scheduledAt: new Date(Date.now() + HOUR),
    status: ScheduledEmailStatus.Pending,
  });
  await assert.rejects(
    () => emails.prepareUserEmailUpdate(emailer(), {
      userId: String(bob._id),
      emailId: id,
      title: 'Follow up',
      markdown: 'More',
      scheduledAt: later(),
      replyToEmailId: String(unsent._id),
    }),
    isServiceError(409, 'no_thread'),
  );
});

test('a combined group email is edited in place, keeps its recipients and thread, and refuses placeholders', async () => {
  const group = await UserGroup.create({ name: 'Combined', members: [ada._id, bob._id], createdBy: admin._id });
  const prepared = await emails.prepareGroupEmail(emailer(), {
    groupId: String(group._id),
    mode: 'combined',
    addressing: 'to',
    title: 'Office party',
    markdown: 'Friday at 5',
    scheduledAt: later(),
  });
  const sent = await emails.executeGroupEmail(emailer(), roundTrip(prepared), {});
  const id = sent.id!;

  await assert.rejects(() => emails.getEditableUserEmail(emailer(), String(ada._id), id), isServiceError(409));

  const editable = await emails.getEditableGroupEmail(emailer(), String(group._id), id);
  assert.equal(editable.kind, 'combined');
  assert.equal(editable.addressing, 'to');
  assert.equal(editable.recipients, 2);
  assert.equal(editable.contentMarkdown, 'Friday at 5');

  await assert.rejects(
    () => emails.prepareGroupEmailUpdate(emailer(), {
      groupId: String(group._id),
      emailId: id,
      title: 'Hi {{firstName}}',
      markdown: 'x',
      scheduledAt: later(),
    }),
    isServiceError(400, 'placeholder_in_combined'),
  );
  await assert.rejects(
    () => emails.prepareGroupEmailUpdate(outsider(), { groupId: String(group._id), emailId: id, title: 'a', markdown: 'b', scheduledAt: later() }),
    isServiceError(403),
  );

  const update = await emails.prepareGroupEmailUpdate(emailer(), {
    groupId: String(group._id),
    emailId: id,
    addressing: 'bcc',
    title: 'Office party moved',
    markdown: 'Saturday at 5',
    cc: ['lead@x.com'],
    scheduledAt: later(4),
  });
  const result = await emails.executeGroupEmailUpdate(emailer(), roundTrip(update), {});
  assert.equal(result.updated, true);
  const record = await ScheduledEmail.findById(id).lean();
  assert.equal(record?.title, 'Office party moved');
  assert.equal(record?.addressing, CombinedAddressing.Bcc);
  assert.deepEqual(record?.cc, ['lead@x.com']);
  assert.deepEqual(record?.recipients?.map(String), [String(ada._id), String(bob._id)]);

  await ScheduledEmail.updateOne({ _id: id }, { $set: { status: ScheduledEmailStatus.Cancelled } });
  await assert.rejects(() => emails.executeGroupEmailUpdate(emailer(), roundTrip(update), {}), isServiceError(409, 'not_editable'));
});

test('a batch of separate emails is edited for everyone still waiting, re-personalised, keeping personal CC, files and threads', async () => {
  const group = await UserGroup.create({
    name: 'Batch',
    members: [ada._id, bob._id, cat._id],
    createdBy: admin._id,
    fields: [{ key: 'desk', label: 'Desk' }],
    memberValues: {
      [String(ada._id)]: { desk: 'A1' },
      [String(bob._id)]: { desk: 'B2' },
      [String(cat._id)]: { desk: 'C3' },
    },
  });
  const common = await file('common.txt');
  const adaOnly = await file('ada-only.txt');
  const prepared = await emails.prepareGroupEmail(emailer(), {
    groupId: String(group._id),
    mode: 'separate',
    title: 'Hello {{firstName}}',
    markdown: 'Your desk is {{desk}}',
    cc: ['team@x.com'],
    memberCc: { [String(ada._id)]: [String(bob._id)] },
    attachmentIds: [String(common._id)],
    memberAttachments: { [String(ada._id)]: [String(adaOnly._id)] },
    scheduledAt: later(),
  });
  const sent = await emails.executeGroupEmail(emailer(), roundTrip(prepared), {});
  const batchId = sent.batchId!;

  const catCopy = await ScheduledEmail.findOne({ batchId, user: cat._id });
  await ScheduledEmail.updateOne({ _id: catCopy!._id }, { $set: { status: ScheduledEmailStatus.Sent } });

  const editable = await emails.getEditableBatch(emailer(), batchId);
  assert.equal(editable.kind, 'batch');
  assert.equal(editable.title, 'Hello {{firstName}}');
  assert.equal(editable.contentMarkdown, 'Your desk is {{desk}}');
  assert.deepEqual(editable.cc, ['team@x.com']);
  assert.deepEqual(editable.attachments.map((entry) => entry.name), ['common.txt']);
  assert.equal(editable.pending, 2);
  assert.equal(editable.recipients, 3);
  assert.equal(editable.groupId, String(group._id));
  assert.deepEqual(editable.fields, [{ key: 'desk', label: 'Desk' }]);
  assert.deepEqual(
    editable.people.map((person) => [person.firstName, person.values.desk]).sort(),
    [['Ada', 'A1'], ['Bob', 'B2']],
  );

  await assert.rejects(
    () => emails.prepareBatchUpdate(emailer(), { batchId, title: 'Hi {{nope}}', markdown: 'x', scheduledAt: later() }),
    isServiceError(400, 'unknown_placeholder'),
  );

  const extra = await file('extra.txt');
  const update = await emails.prepareBatchUpdate(emailer(), {
    batchId,
    title: 'Updated for {{firstName}}',
    content: '<p>Desk {{desk}} confirmed</p>',
    contentMarkdown: 'Desk {{desk}} confirmed',
    cc: ['boss@x.com'],
    attachmentIds: [String(extra._id)],
    scheduledAt: later(6),
  });
  const result = await emails.executeBatchUpdate(emailer(), roundTrip(update), {});
  assert.equal(result.updated, 2);
  assert.equal(result.notUpdated, 0);
  assert.equal(result.total, 3);

  const adaCopy = await ScheduledEmail.findOne({ batchId, user: ada._id }).lean();
  assert.equal(adaCopy?.title, 'Updated for Ada');
  assert.equal(adaCopy?.contentMarkdown, 'Desk A1 confirmed');
  assert.equal(adaCopy?.contentHtml, '<p>Desk A1 confirmed</p>');
  assert.deepEqual(adaCopy?.cc, ['boss@x.com', 'bob@x.com']);
  assert.deepEqual(adaCopy?.attachments?.map(String).sort(), [String(extra._id), String(adaOnly._id)].sort());
  assert.equal(adaCopy?.batchTitle, 'Updated for {{firstName}}');

  const bobCopy = await ScheduledEmail.findOne({ batchId, user: bob._id }).lean();
  assert.equal(bobCopy?.title, 'Updated for Bob');
  assert.equal(bobCopy?.contentMarkdown, 'Desk B2 confirmed');
  assert.deepEqual(bobCopy?.cc, ['boss@x.com']);
  assert.deepEqual(bobCopy?.attachments?.map(String), [String(extra._id)]);

  const catAfter = await ScheduledEmail.findOne({ batchId, user: cat._id }).lean();
  assert.equal(catAfter?.title, 'Hello Cat');

  const again = await emails.getEditableBatch(emailer(), batchId);
  assert.equal(again.title, 'Updated for {{firstName}}');
  assert.equal(again.contentMarkdown, 'Desk {{desk}} confirmed');
  assert.deepEqual(again.cc, ['boss@x.com']);

  await ScheduledEmail.updateOne({ batchId, user: ada._id }, { $set: { lockedUntil: new Date(Date.now() + 60_000) } });
  const partial = await emails.executeBatchUpdate(emailer(), roundTrip(update), {});
  assert.equal(partial.updated, 1);
  assert.equal(partial.notUpdated, 1);

  await ScheduledEmail.updateMany({ batchId }, { $set: { status: ScheduledEmailStatus.Cancelled } });
  await assert.rejects(() => emails.getEditableBatch(emailer(), batchId), isServiceError(409, 'not_editable'));
  await assert.rejects(() => emails.executeBatchUpdate(emailer(), roundTrip(update), {}), isServiceError(409, 'not_editable'));
  await assert.rejects(() => emails.getEditableBatch(outsider(), batchId), isServiceError(403));
  await assert.rejects(() => emails.getEditableBatch(emailer(), String(new Types.ObjectId())), isServiceError(404));
});

test('a bulk batch from Manage Users is editable and an older personalised batch without a saved template is refused', async () => {
  const bulk = await emails.sendSeparately(
    [ada, bob].map((user) => ({ _id: user._id, firstName: user.firstName, lastName: user.lastName, email: user.email })),
    { title: 'Bulk {{firstName}}', contentHtml: '<p>Hi {{firstName}}</p>', contentMarkdown: 'Hi {{firstName}}', when: new Date(Date.now() + HOUR) },
    admin._id as Types.ObjectId,
    Date.now(),
  );
  const editable = await emails.getEditableBatch(emailer(), bulk.batchId);
  assert.equal(editable.contentMarkdown, 'Hi {{firstName}}');
  assert.equal(editable.groupId, null);
  const update = await emails.prepareBatchUpdate(emailer(), { batchId: bulk.batchId, title: 'Bulk {{lastName}}', markdown: 'Bye {{firstName}}', scheduledAt: later() });
  await emails.executeBatchUpdate(emailer(), update, {});
  const bobCopy = await ScheduledEmail.findOne({ batchId: bulk.batchId, user: bob._id }).lean();
  assert.equal(bobCopy?.title, 'Bulk Builder');
  assert.equal(bobCopy?.contentMarkdown, 'Bye Bob');

  await ScheduledEmail.updateMany({ batchId: bulk.batchId }, { $unset: { batchTemplate: 1 } });
  await assert.rejects(() => emails.getEditableBatch(emailer(), bulk.batchId), isServiceError(409, 'not_editable'));
});

test('edit routes: GET the editable email, PATCH it, 403 without Email Users, 409 once sent', async () => {
  const id = await scheduleUserEmail(ada);
  const path = `/users/${ada._id}/emails/${id}`;

  assert.equal((await api(`${path}/edit`, viewer)).status, 403);
  assert.equal((await api(path, viewer, { method: 'PATCH', json: {} })).status, 403);
  assert.equal((await api(path, undefined, { method: 'PATCH', json: {} })).status, 401);

  const got = await api(`${path}/edit`, admin);
  assert.equal(got.status, 200);
  const editable = await json(got);
  assert.equal(editable.title, 'Original title');
  assert.equal(editable.kind, 'user');

  const bad = await api(path, admin, { method: 'PATCH', json: { title: 'x', content: '<p>x</p>', contentMarkdown: 'x' } });
  assert.equal(bad.status, 400);
  assert.equal((await json(bad)).reason, 'schedule_required');

  const when = later(7);
  const patched = await api(path, admin, {
    method: 'PATCH',
    json: { title: 'Patched', content: '<p>Patched</p>', contentMarkdown: 'Patched', cc: 'x@x.com', scheduledAt: when },
  });
  assert.equal(patched.status, 200);
  const body = await json(patched);
  assert.equal(body.id, id);
  assert.equal(body.updated, true);
  assert.equal(new Date(body.scheduledAt).toISOString(), new Date(when).toISOString());
  const record = await ScheduledEmail.findById(id).lean();
  assert.equal(record?.title, 'Patched');
  assert.deepEqual(record?.cc, ['x@x.com']);

  await ScheduledEmail.updateOne({ _id: id }, { $set: { status: ScheduledEmailStatus.Sent } });
  const late = await api(path, admin, { method: 'PATCH', json: { title: 'Late', content: '<p>l</p>', contentMarkdown: 'l', scheduledAt: later() } });
  assert.equal(late.status, 409);
  const lateBody = await json(late);
  assert.equal(lateBody.reason, 'not_editable');
  assert.equal(lateBody.error, 'This email has already been sent or cancelled and can no longer be edited.');
});

test('group and batch edit routes', async () => {
  const group = await UserGroup.create({ name: 'Routes', members: [ada._id, bob._id], createdBy: admin._id });
  const combined = await emails.executeGroupEmail(
    emailer(),
    await emails.prepareGroupEmail(emailer(), { groupId: String(group._id), mode: 'combined', title: 'C', markdown: 'c', scheduledAt: later() }),
    {},
  );
  const groupPath = `/user-groups/${group._id}/emails/${combined.id}`;
  assert.equal((await api(groupPath, viewer, { method: 'PATCH', json: {} })).status, 403);
  assert.equal((await api(`${groupPath}/edit`, admin)).status, 200);
  const patchedGroup = await api(groupPath, admin, {
    method: 'PATCH',
    json: { title: 'C2', content: '<p>c2</p>', contentMarkdown: 'c2', addressing: 'bcc', scheduledAt: later() },
  });
  assert.equal(patchedGroup.status, 200);
  assert.equal((await ScheduledEmail.findById(combined.id).lean())?.addressing, 'bcc');

  const separate = await emails.executeGroupEmail(
    emailer(),
    await emails.prepareGroupEmail(emailer(), { groupId: String(group._id), mode: 'separate', title: 'S {{firstName}}', markdown: 's', scheduledAt: later() }),
    {},
  );
  const batchPath = `/email-batches/${separate.batchId}`;
  assert.equal((await api(batchPath, viewer, { method: 'PATCH', json: {} })).status, 403);
  const gotBatch = await api(`${batchPath}/edit`, admin);
  assert.equal(gotBatch.status, 200);
  assert.equal((await json(gotBatch)).title, 'S {{firstName}}');
  const patchedBatch = await api(batchPath, admin, {
    method: 'PATCH',
    json: { title: 'S2 {{firstName}}', content: '<p>s2</p>', contentMarkdown: 's2', scheduledAt: later() },
  });
  assert.equal(patchedBatch.status, 200);
  const batchBody = await json(patchedBatch);
  assert.equal(batchBody.updated, 2);
  assert.equal(batchBody.batchId, separate.batchId);
  assert.deepEqual(
    (await ScheduledEmail.find({ batchId: separate.batchId }).lean()).map((record) => record.title).sort(),
    ['S2 Ada', 'S2 Bob'],
  );
});
