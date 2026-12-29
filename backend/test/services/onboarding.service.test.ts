import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { startTestDb } from '../helpers/db';
import { startTestSmtp, CapturedMail } from '../helpers/smtp';
import { User, IUser } from '../../src/db/models/user.model';
import { UserGroup } from '../../src/db/models/user-group.model';
import {
  OnboardingAuth,
  Company,
  Department,
  EmploymentType,
  OfficeLocation,
} from '../../src/db/models/onboarding-auth.model';
import { OnboardingData } from '../../src/db/models/onboarding-data.model';
import { EmailLog } from '../../src/db/models/email-log.model';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { McpConfirmation } from '../../src/db/models/mcp-confirmation.model';
import { Permission } from '../../src/db/models/permission-group.model';
import { AdminActor, ServiceError } from '../../src/services/admin/actor';

type OnboardingService = typeof import('../../src/services/admin/onboarding.service');

let onboarding: OnboardingService;
let stopDb: () => Promise<void>;
let stopSmtp: () => Promise<void>;
let mails: CapturedMail[];
let admin: IUser;
let ada: IUser;
let bob: IUser;
let cat: IUser;
let dan: IUser;
let eve: IUser;

const DAY = 24 * 60 * 60 * 1000;
const SENTINEL = 'SENTINEL-ANSWER-1';

const manager = (): AdminActor => ({ admin, permissions: [Permission.ManageOnboardings] });
const viewer = (): AdminActor => ({ admin, permissions: [Permission.ViewOnboardingList] });
const aiManager = (): AdminActor => ({
  admin,
  permissions: [Permission.ManageOnboardings, Permission.ViewOnboardingList],
  via: { kind: 'mcp', clientName: 'Claude', grantId: String(new Types.ObjectId()) },
});
const outsider = (): AdminActor => ({ admin, permissions: [Permission.EmailUsers] });

function isServiceError(status: number, message?: string) {
  return (err: unknown) => {
    assert.ok(err instanceof ServiceError, String(err));
    assert.equal(err.status, status, err.message);
    if (message !== undefined) assert.equal(err.message, message);
    return true;
  };
}

async function waitForMails(count: number) {
  for (let i = 0; i < 100 && mails.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 20));
}

let seq = 0;
async function seedAuth(user: IUser, extra: Record<string, unknown> = {}) {
  seq += 1;
  return OnboardingAuth.create({
    onboardingKey: `key-${seq}-${new Types.ObjectId()}`,
    user: user._id,
    ttl: 3600,
    company: Company.NKSR,
    location: OfficeLocation.Gurugram,
    department: Department.Tech,
    employmentType: EmploymentType.FullTime,
    expirationDate: new Date(Date.now() + 7 * DAY),
    ...extra,
  });
}

const inviteInput = (userId: string) => ({
  userId,
  company: Company.NKSR,
  location: OfficeLocation.Gurugram,
  department: Department.Business,
  employmentType: EmploymentType.Intern,
  expirationDate: new Date(Date.now() + 10 * DAY).toISOString(),
  title: 'Summer internship',
  markdown: 'Bring **your laptop**',
});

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
  process.env.R2_ENDPOINT = process.env.R2_ENDPOINT ?? 'http://127.0.0.1:9';
  process.env.R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID ?? 'test';
  process.env.R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY ?? 'test';
  process.env.R2_BUCKET = process.env.R2_BUCKET ?? 'test';

  const db = await startTestDb();
  stopDb = db.stop;
  await User.init();
  await UserGroup.init();
  await OnboardingAuth.init();
  await OnboardingData.init();
  await McpConfirmation.init();

  onboarding = await import('../../src/services/admin/onboarding.service');

  admin = await User.create({ email: 'root@x.com', firstName: 'Root', lastName: 'Admin', isAdmin: true });
  ada = await User.create({ email: 'ada@x.com', firstName: 'Ada', lastName: 'Lovelace' });
  bob = await User.create({ email: 'bob@x.com', firstName: 'Bob', lastName: 'Builder' });
  cat = await User.create({ email: 'cat@x.com', firstName: 'Cat', lastName: 'Stevens' });
  dan = await User.create({ email: 'dan@x.com', firstName: 'Dan', lastName: 'Brown' });
  eve = await User.create({ email: 'eve@x.com', firstName: 'Eve', lastName: 'Online' });
});

after(async () => {
  await stopDb();
  await stopSmtp();
});

test('listOnboardings computes status and started like the dashboard and never returns the key', async () => {
  const notStarted = await seedAuth(ada);
  const started = await seedAuth(bob, { lastActivityAt: new Date() });
  const completed = await seedAuth(cat, { completed: true, lastActivityAt: new Date(), expirationDate: new Date(Date.now() - DAY) });
  const expired = await seedAuth(dan, { expirationDate: new Date(Date.now() - DAY) });
  const flagged = await seedAuth(dan, { expired: true });

  const all = await onboarding.listOnboardings(viewer(), { limit: 50 });
  const byId = new Map(all.items.map((item) => [item.id, item]));
  assert.equal(byId.get(String(notStarted._id))?.status, 'pending');
  assert.equal(byId.get(String(notStarted._id))?.started, false);
  assert.equal(byId.get(String(started._id))?.status, 'pending');
  assert.equal(byId.get(String(started._id))?.started, true);
  assert.equal(byId.get(String(completed._id))?.status, 'completed');
  assert.equal(byId.get(String(expired._id))?.status, 'expired');
  assert.equal(byId.get(String(flagged._id))?.status, 'expired');
  assert.deepEqual(byId.get(String(started._id))?.person, { id: String(bob._id), name: 'Bob Builder', email: 'bob@x.com' });
  assert.ok(!JSON.stringify(all).includes('onboardingKey'));
  assert.ok(!JSON.stringify(all).includes(notStarted.onboardingKey));

  for (const status of ['pending', 'completed', 'expired'] as const) {
    const filtered = await onboarding.listOnboardings(viewer(), { limit: 50, status });
    assert.ok(filtered.items.length > 0);
    assert.ok(filtered.items.every((item) => item.status === status), status);
    assert.equal(filtered.total, all.items.filter((item) => item.status === status).length);
  }

  const startedOnly = await onboarding.listOnboardings(viewer(), { limit: 50, status: 'pending', started: true });
  assert.deepEqual(startedOnly.items.map((item) => item.id), [String(started._id)]);
  const notStartedOnly = await onboarding.listOnboardings(viewer(), { limit: 50, status: 'pending', started: false });
  assert.deepEqual(notStartedOnly.items.map((item) => item.id), [String(notStarted._id)]);

  const page1 = await onboarding.listOnboardings(viewer(), { limit: 2 });
  assert.equal(page1.items.length, 2);
  assert.ok(page1.nextCursor);
  const page2 = await onboarding.listOnboardings(viewer(), { limit: 2, cursor: page1.nextCursor });
  assert.ok(page2.items.every((item) => !page1.items.some((first) => first.id === item.id)));

  await assert.rejects(() => onboarding.listOnboardings(outsider(), { limit: 10 }), isServiceError(403));
});

test('listOnboardings filters by group, department and employment type and counts filled fields', async () => {
  const auth = await seedAuth(eve, { department: Department.Business, employmentType: undefined, lastActivityAt: new Date() });
  await OnboardingData.create({
    userId: eve._id,
    onboardingAuthId: auth._id,
    fullName: 'Eve Online',
    mobile: '123',
    submittedAt: new Date(),
  });
  const group = await UserGroup.create({ name: 'Eve only', members: [eve._id] });

  const result = await onboarding.listOnboardings(viewer(), {
    limit: 10,
    groupId: String(group._id),
    department: Department.Business,
    employmentType: EmploymentType.FullTime,
  });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, String(auth._id));
  assert.equal(result.items[0].filledFields, 5);
  assert.ok(result.items[0].submittedAt);
  assert.ok(result.items[0].lastActivityAt);

  const none = await onboarding.listOnboardings(viewer(), { limit: 10, groupId: String(group._id), employmentType: EmploymentType.Intern });
  assert.equal(none.items.length, 0);

  await assert.rejects(
    () => onboarding.listOnboardings(viewer(), { limit: 10, groupId: String(new Types.ObjectId()) }),
    isServiceError(404),
  );
});

test('getOnboardingProgress returns labels only and never an answer value', async () => {
  const auth = await seedAuth(ada, {
    lastActivityAt: new Date(),
    reminderCount: 2,
    extraFields: [
      { key: 'shoe', label: 'Shoe size', type: 'text', required: false },
      { key: 'pet', label: 'Pet name', type: 'text', required: true },
    ],
  });
  await OnboardingData.create({
    userId: ada._id,
    onboardingAuthId: auth._id,
    fullName: SENTINEL,
    mobile: SENTINEL,
    extraFields: { shoe: SENTINEL },
  });

  const progress = await onboarding.getOnboardingProgress(viewer(), { onboardingId: String(auth._id) });
  assert.equal(progress.id, String(auth._id));
  assert.equal(progress.status, 'pending');
  assert.equal(progress.started, true);
  assert.ok(progress.filled.includes('Full name'));
  assert.ok(progress.filled.includes('Mobile'));
  assert.ok(progress.filled.includes('Shoe size'));
  assert.deepEqual(progress.missing, ['Pet name']);
  assert.deepEqual(progress.customFields, ['Shoe size', 'Pet name']);
  assert.equal(progress.remindersSent, 2);
  assert.ok(progress.expiresAt);
  assert.equal(progress.person?.email, 'ada@x.com');

  const json = JSON.stringify(progress);
  assert.ok(!json.includes(SENTINEL));
  assert.ok(!json.includes(auth.onboardingKey));

  await assert.rejects(
    () => onboarding.getOnboardingProgress(manager(), { onboardingId: String(auth._id) }),
    isServiceError(403),
  );
  await assert.rejects(
    () => onboarding.getOnboardingProgress(viewer(), { onboardingId: 'nope' }),
    isServiceError(400, 'Invalid onboarding id.'),
  );
  await assert.rejects(
    () => onboarding.getOnboardingProgress(viewer(), { onboardingId: String(new Types.ObjectId()) }),
    isServiceError(404, 'Onboarding not found.'),
  );
});

test('invite preview shows the placeholder link, creates nothing and carries no key', async () => {
  const beforeAuths = await OnboardingAuth.countDocuments();
  const beforeMails = mails.length;

  const prepared = await onboarding.prepareOnboardingInvite(manager(), inviteInput(String(bob._id)));

  assert.equal(await OnboardingAuth.countDocuments(), beforeAuths);
  assert.equal(mails.length, beforeMails);
  assert.ok(prepared.rendered.html.includes('[personal onboarding link]'), prepared.rendered.html);
  assert.ok(prepared.rendered.html.includes('<strong>your laptop</strong>'));
  assert.equal(prepared.rendered.subject, 'Bob Builder | Summer internship');
  assert.deepEqual(prepared.rendered.to, [{ name: 'Bob Builder', address: 'bob@x.com' }]);
  const json = JSON.stringify(prepared);
  assert.ok(!json.includes('onboardingKey'));
  assert.ok(!json.includes('verify-onboarding'));
  assert.ok(!json.includes('attachment'));

  await assert.rejects(
    () => onboarding.prepareOnboardingInvite(outsider(), inviteInput(String(bob._id))),
    isServiceError(403),
  );
  await assert.rejects(
    () => onboarding.prepareOnboardingInvite(manager(), { ...inviteInput(String(bob._id)), expirationDate: new Date(Date.now() - DAY).toISOString() }),
    isServiceError(400, 'expirationDate must be in the future.'),
  );
  await assert.rejects(
    () => onboarding.prepareOnboardingInvite(manager(), { ...inviteInput(String(bob._id)), company: 'acme' }),
    (err: unknown) => {
      assert.ok(err instanceof ServiceError);
      assert.equal(err.status, 400);
      assert.deepEqual(err.extra, { validCompanies: Object.values(Company) });
      return true;
    },
  );
  await assert.rejects(
    () => onboarding.prepareOnboardingInvite(manager(), inviteInput(String(new Types.ObjectId()))),
    isServiceError(404, 'User not found.'),
  );
});

test('an empty extraContent does not drop the markdown', async () => {
  const prepared = await onboarding.prepareOnboardingInvite(manager(), { ...inviteInput(String(bob._id)), extraContent: '' });
  assert.ok(prepared.rendered.html.includes('<strong>your laptop</strong>'));
  assert.equal(prepared.invite.extraContentMarkdown, 'Bring **your laptop**');
});

test('executing an invite creates exactly one onboarding and one email and audits via the AI', async () => {
  const prepared = await onboarding.prepareOnboardingInvite(aiManager(), inviteInput(String(cat._id)));
  const beforeAuths = await OnboardingAuth.countDocuments({ user: cat._id });
  const beforeLogs = await EmailLog.countDocuments({ type: 'onboarding-invite', user: cat._id });
  const beforeMails = mails.length;

  const result = await onboarding.executeOnboardingInvite(aiManager(), JSON.parse(JSON.stringify(prepared)), {
    via: 'ai',
    mcpClientName: 'Claude',
  });

  assert.equal(result.sent, true);
  assert.deepEqual(Object.keys(result).sort(), ['onboardingId', 'sent']);
  assert.equal(await OnboardingAuth.countDocuments({ user: cat._id }), beforeAuths + 1);
  assert.equal(await EmailLog.countDocuments({ type: 'onboarding-invite', user: cat._id }), beforeLogs + 1);
  await waitForMails(beforeMails + 1);
  assert.equal(mails.length, beforeMails + 1);

  const auth = await OnboardingAuth.findById(result.onboardingId).lean();
  assert.ok(auth);
  assert.equal(auth.department, Department.Business);
  assert.equal(auth.employmentType, EmploymentType.Intern);
  assert.equal(auth.title, 'Summer internship');
  assert.equal(auth.extraContent, 'Bring **your laptop**');
  assert.equal(auth.inviteSubject, 'Cat Stevens | Summer internship');
  assert.ok(auth.inviteMessageId);

  const mail = mails[mails.length - 1];
  assert.ok(mail.raw.includes(auth.onboardingKey));
  assert.ok(!mail.raw.includes('[personal onboarding link]'));

  const log = await EmailLog.findOne({ type: 'onboarding-invite', onboardingAuth: auth._id }).lean();
  assert.equal(log?.via, 'ai');
  assert.equal(log?.mcpClientName, 'Claude');

  const audit = await AuditLog.findOne({ action: AuditAction.OnboardingCreated, targetId: result.onboardingId }).lean();
  assert.ok(audit);
  assert.equal(audit.actorLabel, 'Root Admin (via Claude)');
  assert.equal(audit.meta?.via, 'ai');
});

test('a prepared invite survives a Mongo store and load and still executes', async () => {
  const prepared = await onboarding.prepareOnboardingInvite(manager(), {
    userId: String(dan._id),
    company: Company.NKSR,
    location: OfficeLocation.Gurugram,
    department: Department.Tech,
    employmentType: EmploymentType.FullTime,
    expirationDate: new Date(Date.now() + 5 * DAY).toISOString(),
  });
  const stored = await McpConfirmation.create({
    tokenHash: `hash-${new Types.ObjectId()}`,
    admin: admin._id,
    grant: new Types.ObjectId(),
    tool: 'send_onboarding_invite',
    input: prepared,
    inputHash: 'x',
    expiresAt: new Date(Date.now() + 60_000),
  });
  const loaded = await McpConfirmation.findById(stored._id).lean();
  const beforeMails = mails.length;
  const result = await onboarding.executeOnboardingInvite(manager(), loaded!.input as typeof prepared, {});
  assert.equal(result.sent, true);
  await waitForMails(beforeMails + 1);
  const auth = await OnboardingAuth.findById(result.onboardingId).lean();
  assert.equal(auth?.title, undefined);
  assert.equal(auth?.sheetConfig, undefined);
  assert.equal(auth?.inviteSubject, 'Dan Brown | Complete your onboarding - NK Securities Research');

  const reminderAuth = await seedAuth(dan);
  const reminder = await onboarding.prepareReminder(manager(), { onboardingId: String(reminderAuth._id) });
  const storedReminder = await McpConfirmation.create({
    tokenHash: `hash-${new Types.ObjectId()}`,
    admin: admin._id,
    grant: new Types.ObjectId(),
    tool: 'send_onboarding_reminder',
    input: reminder,
    inputHash: 'x',
    expiresAt: new Date(Date.now() + 60_000),
  });
  const loadedReminder = await McpConfirmation.findById(storedReminder._id).lean();
  const sent = await onboarding.executeReminder(manager(), loadedReminder!.input as typeof reminder, {});
  assert.equal(sent.sent, true);
});

test('reminders: refused for completed and expired onboardings, otherwise previewed then sent and audited', async () => {
  const done = await seedAuth(eve, { completed: true });
  await assert.rejects(
    () => onboarding.prepareReminder(manager(), { onboardingId: String(done._id) }),
    isServiceError(400, 'That onboarding is already complete.'),
  );
  const dead = await seedAuth(eve, { expirationDate: new Date(Date.now() - DAY) });
  await assert.rejects(
    () => onboarding.prepareReminder(manager(), { onboardingId: String(dead._id) }),
    isServiceError(400, 'That onboarding has expired - send a new link instead.'),
  );
  await assert.rejects(
    () => onboarding.prepareReminder(viewer(), { onboardingId: String(dead._id) }),
    isServiceError(403),
  );

  const live = await seedAuth(eve, { inviteMessageId: '<invite-eve@nks.test>', inviteSubject: 'Eve Online | Join us' });
  const prepared = await onboarding.prepareReminder(aiManager(), { onboardingId: String(live._id) });
  assert.ok(prepared.rendered.html.includes('[personal onboarding link]'));
  assert.equal(prepared.rendered.subject, 'Re: Eve Online | Join us');
  assert.equal(prepared.rendered.inReplyTo, '<invite-eve@nks.test>');
  assert.ok(!JSON.stringify(prepared).includes(live.onboardingKey));

  const beforeMails = mails.length;
  const result = await onboarding.executeReminder(aiManager(), JSON.parse(JSON.stringify(prepared)), { via: 'ai', mcpClientName: 'Claude' });
  assert.equal(result.sent, true);
  await waitForMails(beforeMails + 1);
  assert.equal(mails.length, beforeMails + 1);
  assert.ok(mails[mails.length - 1].raw.includes(live.onboardingKey));

  const after = await OnboardingAuth.findById(live._id).lean();
  assert.equal(after?.reminderCount, 1);
  const log = await EmailLog.findOne({ type: 'onboarding-reminder', onboardingAuth: live._id }).lean();
  assert.equal(log?.via, 'ai');
  const audit = await AuditLog.findOne({ action: AuditAction.OnboardingReminded, targetId: String(live._id) }).lean();
  assert.equal(audit?.actorLabel, 'Root Admin (via Claude)');

  await OnboardingAuth.updateOne({ _id: live._id }, { completed: true });
  await assert.rejects(
    () => onboarding.executeReminder(manager(), prepared, {}),
    isServiceError(400, 'That onboarding is already complete.'),
  );
});
