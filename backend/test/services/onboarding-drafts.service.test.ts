import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { startTestDb } from '../helpers/db';
import { startTestSmtp, CapturedMail } from '../helpers/smtp';
import { installFakeR2, FakeR2 } from '../helpers/fake-r2';
import { User, IUser } from '../../src/db/models/user.model';
import {
  OnboardingAuth,
  Company,
  Department,
  EmploymentType,
  OfficeLocation,
} from '../../src/db/models/onboarding-auth.model';
import { OnboardingDraft } from '../../src/db/models/onboarding-draft.model';
import { AdminAttachment } from '../../src/db/models/admin-attachment.model';
import { McpUploadLink } from '../../src/db/models/mcp-upload-link.model';
import { AuditLog, AuditAction, AuditCategory } from '../../src/db/models/audit-log.model';
import { Permission } from '../../src/db/models/permission-group.model';
import { AdminActor, ServiceError } from '../../src/services/admin/actor';

type DraftsService = typeof import('../../src/services/admin/onboarding-drafts.service');

let drafts: DraftsService;
let stopDb: () => Promise<void>;
let stopSmtp: () => Promise<void>;
let fakeR2: FakeR2;
let mails: CapturedMail[];
let root: IUser;
let other: IUser;
let ada: IUser;
let bob: IUser;
let cat: IUser;
let rex: IUser;
const grantId = String(new Types.ObjectId());

const DAY = 24 * 60 * 60 * 1000;

const manager = (admin: IUser = root): AdminActor => ({ admin, permissions: [Permission.ManageOnboardings] });
const viewer = (): AdminActor => ({ admin: root, permissions: [Permission.ViewOnboardingList] });
const ai = (admin: IUser = root, grant = grantId): AdminActor => ({
  admin,
  permissions: [Permission.ManageOnboardings],
  via: { kind: 'mcp', clientName: 'Claude', grantId: grant },
});

function isServiceError(status: number, reason?: string) {
  return (err: unknown) => {
    assert.ok(err instanceof ServiceError, String(err));
    assert.equal(err.status, status, err.message);
    if (reason !== undefined) assert.equal(err.reason, reason, err.message);
    return true;
  };
}

async function waitForMails(count: number) {
  for (let i = 0; i < 150 && mails.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 20));
}

const complete = (user: IUser, extra: Record<string, unknown> = {}) => ({
  userId: String(user._id),
  company: Company.NKSR,
  location: OfficeLocation.Gurugram,
  department: Department.Tech,
  employmentType: EmploymentType.FullTime,
  expirationDate: new Date(Date.now() + 5 * DAY).toISOString(),
  ...extra,
});

async function dashboardFile(owner: IUser, name = 'offer.pdf') {
  const key = `admin-attachments/${String(owner._id)}/${new Types.ObjectId()}-${name}`;
  fakeR2.store.set(key, Buffer.from(`content of ${name}`));
  return AdminAttachment.create({ uploadedBy: owner._id, originalName: name, mimeType: 'application/pdf', sizeBytes: 20, path: key });
}

before(async () => {
  const smtp = await startTestSmtp({ rejectRecipients: ['rex@x.com'] });
  mails = smtp.mails;
  stopSmtp = smtp.stop;
  process.env.SMTP_INDIA_HOST = '127.0.0.1';
  process.env.SMTP_INDIA_PORT = String(smtp.port);
  process.env.SMTP_INDIA_SECURE = 'false';
  process.env.SMTP_INDIA_USER = 'hr@nks.test';
  process.env.SMTP_INDIA_PASS = 'test';
  process.env.SMTP_INDIA_FROM_ADDRESS = 'hr@nks.test';
  process.env.ONBOARDING_DEFAULT_CC = '';
  process.env.R2_ENDPOINT = process.env.R2_ENDPOINT ?? 'http://127.0.0.1:9';
  process.env.R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID ?? 'test';
  process.env.R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY ?? 'test';
  process.env.R2_BUCKET = process.env.R2_BUCKET ?? 'test';

  const db = await startTestDb();
  stopDb = db.stop;
  await Promise.all([User.init(), OnboardingAuth.init(), OnboardingDraft.init(), McpUploadLink.init()]);
  fakeR2 = await installFakeR2();
  drafts = await import('../../src/services/admin/onboarding-drafts.service');

  root = await User.create({ email: 'root@x.com', firstName: 'Root', lastName: 'Admin', isAdmin: true });
  other = await User.create({ email: 'other@x.com', firstName: 'Other', lastName: 'Admin', isAdmin: true });
  ada = await User.create({ email: 'ada@x.com', firstName: 'Ada', lastName: 'Lovelace' });
  bob = await User.create({ email: 'bob@x.com', firstName: 'Bob', lastName: 'Builder' });
  cat = await User.create({ email: 'cat@x.com', firstName: 'Cat', lastName: 'Stevens' });
  rex = await User.create({ email: 'rex@x.com', firstName: 'Rex', lastName: 'Rejected' });
});

after(async () => {
  fakeR2?.restore();
  if (stopDb) await stopDb();
  if (stopSmtp) await stopSmtp();
});

test('a partial draft saves with what is missing, and is audited as created via AI', async () => {
  await AuditLog.deleteMany({});
  const draft = await drafts.createDraft(ai(), { userId: String(ada._id), company: Company.NKSR });
  assert.equal(draft.status, 'draft');
  assert.equal(draft.person?.email, 'ada@x.com');
  assert.equal(draft.createdVia, 'ai');
  assert.equal(draft.mcpClientName, 'Claude');
  assert.equal(draft.createdBy?.email, 'root@x.com');
  assert.deepEqual(draft.missing, ['Office location', 'Department', 'Employment type', 'Link expiry date']);
  const audit = await AuditLog.findOne({ action: AuditAction.OnboardingDraftCreated }).lean();
  assert.equal(audit?.category, AuditCategory.Onboarding);
  assert.equal(audit?.targetId, draft.id);
  assert.equal(audit?.actorLabel, 'Root Admin (via Claude)');
});

test('drafts refuse admins as the person, bad enums and dashboard-only fields from the AI', async () => {
  await assert.rejects(() => drafts.createDraft(manager(), { userId: String(other._id) }), isServiceError(400));
  await assert.rejects(() => drafts.createDraft(manager(), { userId: String(ada._id), company: 'acme' }), isServiceError(400));
  await assert.rejects(() => drafts.createDraft(manager(), { userId: String(new Types.ObjectId()) }), isServiceError(404));
  await assert.rejects(() => drafts.createDraft(viewer(), { userId: String(ada._id) }), isServiceError(403));
  await assert.rejects(
    () => drafts.createDraft(ai(), { userId: String(ada._id), extraFields: [{ label: 'Shirt size', type: 'text' }] }),
    isServiceError(400, 'dashboard_only'),
  );
  await assert.rejects(
    () => drafts.createDraft(manager(), { userId: String(ada._id), cc: ['not-an-email'] }),
    isServiceError(400),
  );
});

test('the dashboard saves every field, including custom questions and its own attachments, and replaces on update', async () => {
  const file = await dashboardFile(root);
  const foreign = await dashboardFile(other, 'foreign.pdf');
  await assert.rejects(
    () => drafts.createDraft(manager(), complete(bob, { attachmentIds: [String(foreign._id)] })),
    isServiceError(400),
  );
  const draft = await drafts.createDraft(
    manager(),
    complete(bob, {
      ttl: 7200,
      title: 'Welcome aboard',
      extraContent: '<p>Hello</p>',
      extraContentMarkdown: 'Hello',
      cc: 'hr@x.com',
      bcc: ['audit@x.com'],
      attachmentIds: [String(file._id)],
      extraFields: [{ label: 'Shirt size', type: 'text' }],
    }),
  );
  assert.equal(draft.createdVia, 'dashboard');
  assert.equal(draft.ttl, 7200);
  assert.deepEqual(draft.cc, ['hr@x.com']);
  assert.deepEqual(draft.attachments.map((entry) => entry.originalName), ['offer.pdf']);
  assert.equal(draft.extraFields.length, 1);
  assert.equal(draft.extraFields[0].label, 'Shirt size');
  assert.deepEqual(draft.missing, []);

  const updated = await drafts.updateDraft(manager(other), draft.id, { userId: String(bob._id), company: Company.NKSRT, attachmentIds: [String(file._id)] }, 'replace');
  assert.equal(updated.company, Company.NKSRT);
  assert.equal(updated.title, null);
  assert.deepEqual(updated.cc, []);
  assert.equal(updated.extraFields.length, 0);
  assert.deepEqual(updated.attachments.map((entry) => entry.originalName), ['offer.pdf'], 'kept attachments need not be owned by the editor');
  assert.equal(updated.updatedBy?.email, 'other@x.com');
  assert.ok(updated.missing.includes('Office location'));
  assert.ok(await AuditLog.exists({ action: AuditAction.OnboardingDraftUpdated, targetId: draft.id }));
});

test('the AI can only change and delete its own AI drafts that are still drafts', async () => {
  const dashboardDraft = await drafts.createDraft(manager(), { userId: String(ada._id) });
  const otherAdmins = await drafts.createDraft(ai(other), { userId: String(ada._id) });
  const mine = await drafts.createDraft(ai(), { userId: String(ada._id) });

  await assert.rejects(() => drafts.updateDraft(ai(), dashboardDraft.id, { title: 'x' }, 'merge'), isServiceError(403, 'draft_not_editable'));
  await assert.rejects(() => drafts.updateDraft(ai(), otherAdmins.id, { title: 'x' }, 'merge'), isServiceError(403, 'draft_not_editable'));
  await assert.rejects(() => drafts.deleteDraft(ai(), dashboardDraft.id), isServiceError(403, 'draft_not_editable'));

  const merged = await drafts.updateDraft(ai(), mine.id, { title: 'Hello', location: OfficeLocation.Dubai }, 'merge');
  assert.equal(merged.title, 'Hello');
  assert.equal(merged.location, OfficeLocation.Dubai);
  assert.equal(merged.person?.email, 'ada@x.com');

  await AuditLog.deleteMany({});
  assert.deepEqual(await drafts.deleteDraft(ai(), mine.id), { id: mine.id, deleted: true });
  assert.equal(await OnboardingDraft.countDocuments({ _id: mine.id }), 0);
  assert.ok(await AuditLog.exists({ action: AuditAction.OnboardingDraftDeleted, targetId: mine.id }));
  await assert.rejects(() => drafts.deleteDraft(ai(), mine.id), isServiceError(404));

  assert.equal((await drafts.deleteDraft(manager(other), dashboardDraft.id)).deleted, true);
});

test('sending one draft creates the onboarding, emails it with the attachment and marks it sent', async () => {
  const file = await dashboardFile(root, 'handbook.pdf');
  const draft = await drafts.createDraft(manager(), complete(cat, { attachmentIds: [String(file._id)], title: 'Join us' }));
  await AuditLog.deleteMany({});
  const before = mails.length;
  const result = await drafts.sendDraft(manager(other), draft.id);
  assert.equal(result.status, 'sent');
  assert.ok(result.onboardingId);
  await waitForMails(before + 1);
  assert.equal(mails.length, before + 1);
  const mail = mails[mails.length - 1];
  assert.equal(mail.subject, 'Cat Stevens | Join us');
  assert.match(mail.raw, /filename="?handbook\.pdf/);
  assert.ok(mail.raw.includes(Buffer.from('content of handbook.pdf').toString('base64')));

  const stored = await OnboardingDraft.findById(draft.id).lean();
  assert.equal(stored?.status, 'sent');
  assert.equal(String(stored?.sentOnboardingId), result.onboardingId);
  assert.equal(String(stored?.sentBy), String(other._id));
  assert.ok(stored?.sentAt);
  assert.ok(await OnboardingAuth.exists({ _id: result.onboardingId, user: cat._id }));
  assert.ok(await AuditLog.exists({ action: AuditAction.OnboardingDraftSent, targetId: draft.id }));
  assert.ok(await AuditLog.exists({ action: AuditAction.OnboardingCreated, targetId: result.onboardingId }));

  await assert.rejects(() => drafts.sendDraft(manager(), draft.id), isServiceError(409, 'draft_sent'));
  await assert.rejects(() => drafts.updateDraft(manager(), draft.id, complete(cat), 'replace'), isServiceError(409, 'draft_sent'));
  await assert.rejects(() => drafts.deleteDraft(manager(), draft.id), isServiceError(409, 'draft_sent'));
  assert.equal(await OnboardingAuth.countDocuments({ user: cat._id }), 1);

  const listed = await drafts.listDrafts(manager(), {});
  assert.ok(!listed.drafts.some((entry) => entry.id === draft.id), 'sent drafts are hidden by default');
  const sentList = await drafts.listDrafts(viewer(), { status: 'sent' });
  assert.ok(sentList.drafts.some((entry) => entry.id === draft.id));
});

test('two sends of the same draft at once create one onboarding', async () => {
  const draft = await drafts.createDraft(manager(), complete(bob));
  const before = await OnboardingAuth.countDocuments({ user: bob._id });
  const results = await Promise.allSettled([drafts.sendDraft(manager(), draft.id), drafts.sendDraft(manager(), draft.id)]);
  assert.equal(results.filter((entry) => entry.status === 'fulfilled').length, 1);
  const rejected = results.find((entry) => entry.status === 'rejected') as PromiseRejectedResult;
  assert.ok(rejected.reason instanceof ServiceError);
  assert.equal(rejected.reason.status, 409);
  assert.equal(await OnboardingAuth.countDocuments({ user: bob._id }), before + 1);
});

test('a refused send keeps the draft a draft and returns the error', async () => {
  const draft = await drafts.createDraft(manager(), complete(rex));
  await assert.rejects(() => drafts.sendDraft(manager(), draft.id), isServiceError(502));
  const stored = await OnboardingDraft.findById(draft.id).lean();
  assert.equal(stored?.status, 'draft');
  assert.equal(stored?.sentAt, undefined);
  assert.equal(stored?.sentBy, undefined);
  assert.equal(await OnboardingAuth.countDocuments({ user: rex._id }), 0);

  const incomplete = await drafts.createDraft(manager(), { userId: String(ada._id), location: OfficeLocation.Gurugram });
  await assert.rejects(() => drafts.sendDraft(manager(), incomplete.id), (err: unknown) => {
    assert.ok(err instanceof ServiceError);
    assert.equal(err.status, 400);
    assert.equal(err.reason, 'draft_incomplete');
    assert.equal(err.message, 'Company, Department, Employment type and Link expiry date are missing.');
    return true;
  });
  const past = await drafts.createDraft(manager(), complete(ada, { expirationDate: new Date(Date.now() - DAY).toISOString() }));
  assert.deepEqual(past.missing, ['Link expiry date (the saved date has passed)']);
});

test('send selected reports sent, failed and not reached per draft within the budget', async () => {
  const good = await drafts.createDraft(manager(), complete(ada));
  const noCompany = await drafts.createDraft(manager(), complete(bob, { company: undefined }));
  const later = await drafts.createDraft(manager(), complete(cat));
  const missingId = String(new Types.ObjectId());

  let clock = 0;
  const now = () => {
    clock += 6_000;
    return clock;
  };
  const result = await drafts.sendDrafts(manager(), [good.id, noCompany.id, missingId, later.id], { budgetMs: 20_000, now });
  assert.deepEqual(
    result.results.map((entry) => entry.status),
    ['sent', 'failed', 'failed', 'not_reached'],
  );
  assert.equal(result.results[1].error, 'Company is missing.');
  assert.equal(result.results[2].error, 'Draft not found.');
  assert.equal(result.results[0].person?.email, 'ada@x.com');
  assert.ok(result.results[0].onboardingId);
  assert.deepEqual({ sent: result.sent, failed: result.failed, notReached: result.notReached }, { sent: 1, failed: 2, notReached: 1 });
  assert.equal((await OnboardingDraft.findById(later.id).lean())?.status, 'draft');
  assert.equal((await OnboardingDraft.findById(noCompany.id).lean())?.status, 'draft');

  await assert.rejects(() => drafts.sendDrafts(manager(), [], {}), isServiceError(400));
  await assert.rejects(
    () => drafts.sendDrafts(manager(), Array.from({ length: 51 }, () => String(new Types.ObjectId())), {}),
    isServiceError(400),
  );
});

test('AI attachments must come from an upload link of the same admin and connection', async () => {
  const link = await McpUploadLink.create({
    admin: root._id,
    grant: grantId,
    clientName: 'Claude',
    tokenHash: `hash-${new Types.ObjectId()}`,
    expiresAt: new Date(Date.now() + 60_000),
  });
  const otherLink = await McpUploadLink.create({
    admin: root._id,
    grant: new Types.ObjectId(),
    clientName: 'ChatGPT',
    tokenHash: `hash-${new Types.ObjectId()}`,
    expiresAt: new Date(Date.now() + 60_000),
  });
  const viaLink = await AdminAttachment.create({ uploadedBy: root._id, originalName: 'id.pdf', mimeType: 'application/pdf', sizeBytes: 5, path: 'k1', source: 'mcp_link', uploadLink: link._id });
  const viaOther = await AdminAttachment.create({ uploadedBy: root._id, originalName: 'o.pdf', mimeType: 'application/pdf', sizeBytes: 5, path: 'k2', source: 'mcp_link', uploadLink: otherLink._id });
  const dash = await dashboardFile(root, 'dash.pdf');

  const draft = await drafts.createDraft(ai(), { userId: String(ada._id), attachmentIds: [String(viaLink._id)] });
  assert.deepEqual(draft.attachments.map((entry) => entry.originalName), ['id.pdf']);
  await assert.rejects(
    () => drafts.createDraft(ai(), { userId: String(ada._id), attachmentIds: [String(dash._id)] }),
    isServiceError(400, 'attachment_not_allowed'),
  );
  await assert.rejects(
    () => drafts.updateDraft(ai(), draft.id, { attachmentIds: [String(viaLink._id), String(viaOther._id)] }, 'merge'),
    isServiceError(400, 'attachment_not_allowed'),
  );
});
