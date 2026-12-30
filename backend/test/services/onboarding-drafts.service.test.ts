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
import { ScheduledEmail, ScheduledEmailStatus } from '../../src/db/models/scheduled-email.model';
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

test('a draft changed during a send is not sent with the older content', async () => {
  const draft = await drafts.createDraft(manager(), complete(bob));
  const before = await OnboardingAuth.countDocuments({ user: bob._id });
  const original = OnboardingDraft.findOneAndUpdate.bind(OnboardingDraft);
  const patched = OnboardingDraft as unknown as { findOneAndUpdate: typeof original };
  patched.findOneAndUpdate = ((...args: Parameters<typeof original>) => {
    patched.findOneAndUpdate = original;
    return OnboardingDraft.updateOne({ _id: draft.id }, { $set: { title: 'Changed meanwhile', updatedAt: new Date(Date.now() + 5000) } }).then(() => original(...args));
  }) as typeof original;
  try {
    await assert.rejects(() => drafts.sendDraft(manager(), draft.id), isServiceError(409, 'draft_changed'));
  } finally {
    patched.findOneAndUpdate = original;
  }
  const stored = await OnboardingDraft.findById(draft.id).lean();
  assert.equal(stored?.status, 'draft');
  assert.equal(await OnboardingAuth.countDocuments({ user: bob._id }), before);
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

test('a failing step after the invite email does not fail the send or reopen the draft', async () => {
  const draft = await drafts.createDraft(manager(), complete(bob));
  const findById = OnboardingAuth.findById;
  const sentBefore = mails.length;
  (OnboardingAuth as unknown as { findById: unknown }).findById = () => {
    throw new Error('slack lookup exploded');
  };
  let result;
  try {
    result = await drafts.sendDraft(manager(), draft.id);
  } finally {
    (OnboardingAuth as unknown as { findById: unknown }).findById = findById;
  }
  assert.equal(result.status, 'sent');
  await waitForMails(sentBefore + 1);
  assert.ok(mails.length > sentBefore);
  const stored = await OnboardingDraft.findById(draft.id).lean();
  assert.equal(stored?.status, 'sent');
  assert.equal(String(stored?.sentOnboardingId), result.onboardingId);
  assert.ok(await OnboardingAuth.exists({ _id: result.onboardingId }));
});

test('an invite whose onboarding could not be rolled back stays sent and needs attention', async () => {
  const draft = await drafts.createDraft(manager(), complete(rex));
  const deleteOne = OnboardingAuth.deleteOne;
  (OnboardingAuth as unknown as { deleteOne: unknown }).deleteOne = () => Promise.reject(new Error('db down'));
  try {
    await assert.rejects(() => drafts.sendDraft(manager(), draft.id), isServiceError(502));
  } finally {
    (OnboardingAuth as unknown as { deleteOne: unknown }).deleteOne = deleteOne;
  }
  const stored = await OnboardingDraft.findById(draft.id).lean();
  assert.equal(stored?.status, 'sent');
  assert.equal(stored?.sentOnboardingId, undefined);

  const fresh = await drafts.getDraft(manager(), draft.id);
  assert.equal(fresh.needsAttention, false);
  await OnboardingDraft.updateOne({ _id: draft.id }, { $set: { sentAt: new Date(Date.now() - 3 * 60_000) } });
  const stale = await drafts.getDraft(manager(), draft.id);
  assert.equal(stale.needsAttention, true);
  assert.equal(stale.attention, 'Sending was interrupted; check the onboardings list before sending again.');

  const byDefault = await drafts.listDrafts(manager(), {});
  assert.ok(byDefault.drafts.some((entry) => entry.id === draft.id && entry.needsAttention));
  const waitingOnly = await drafts.listDrafts(manager(), { status: 'draft' });
  assert.ok(!waitingOnly.drafts.some((entry) => entry.id === draft.id));
  await assert.rejects(() => drafts.sendDraft(manager(), draft.id), isServiceError(409, 'draft_sent'));
  await OnboardingAuth.deleteMany({ user: rex._id });
});

test('a sent invite is reported as sent even when saving its onboarding id on the draft fails', async () => {
  const draft = await drafts.createDraft(manager(), complete(cat));
  const updateOne = OnboardingDraft.updateOne;
  (OnboardingDraft as unknown as { updateOne: unknown }).updateOne = function (this: unknown, filter: unknown, update: { $set?: Record<string, unknown> }, ...rest: unknown[]) {
    if (update?.$set && 'sentOnboardingId' in update.$set) return Promise.reject(new Error('write failed'));
    return (updateOne as (...args: unknown[]) => unknown).call(OnboardingDraft, filter, update, ...rest);
  };
  let result;
  try {
    result = await drafts.sendDraft(manager(), draft.id);
  } finally {
    (OnboardingDraft as unknown as { updateOne: unknown }).updateOne = updateOne;
  }
  assert.equal(result.status, 'sent');
  assert.ok(result.onboardingId);
  assert.equal(result.person?.email, 'cat@x.com');
  const stored = await OnboardingDraft.findById(draft.id).lean();
  assert.equal(stored?.status, 'sent');
  assert.equal(stored?.sentOnboardingId, undefined);
});

test('the extra message HTML is sanitized when a draft is saved', async () => {
  const dirty = '<p onclick="steal()">Welcome <strong>aboard</strong></p><script>alert(1)</script><img src="x" onerror="steal()">';
  const created = await drafts.createDraft(manager(), complete(ada, { extraContent: dirty }));
  assert.ok(created.extraContent?.includes('Welcome <strong>aboard</strong>'));
  assert.ok(!/script|onclick|onerror/i.test(created.extraContent ?? ''));
  const updated = await drafts.updateDraft(manager(), created.id, complete(ada, { extraContent: '<a href="javascript:alert(1)">x</a><p>ok</p>' }), 'replace');
  assert.ok(!/javascript:/i.test(updated.extraContent ?? ''));
  assert.ok(updated.extraContent?.includes('<p>ok</p>'));
  const stored = await OnboardingDraft.findById(created.id).lean();
  assert.equal(stored?.extraContent, updated.extraContent);
  await OnboardingDraft.deleteOne({ _id: created.id });
});

async function rawDraft(fields: Record<string, unknown>) {
  const base = complete(ada);
  return OnboardingDraft.create({
    user: ada._id,
    company: base.company,
    location: base.location,
    department: base.department,
    employmentType: base.employmentType,
    expirationDate: new Date(base.expirationDate),
    createdBy: root._id,
    createdVia: 'dashboard',
    ...fields,
  });
}

async function refusedWith(id: unknown, problem: string) {
  const before = await OnboardingAuth.countDocuments({});
  await assert.rejects(() => drafts.sendDraft(manager(), String(id)), (err: unknown) => {
    assert.ok(err instanceof ServiceError, String(err));
    assert.equal(err.status, 400);
    assert.equal(err.reason, 'draft_incomplete');
    assert.ok(err.message.includes(problem), `${err.message} should mention ${problem}`);
    assert.ok((err.extra?.problems as string[]).includes(problem), JSON.stringify(err.extra));
    return true;
  });
  assert.equal(await OnboardingAuth.countDocuments({}), before);
  assert.equal((await OnboardingDraft.findById(id).lean())?.status, 'draft');
}

test('a complete draft is ready with no missing fields and no problems', async () => {
  const draft = await drafts.createDraft(manager(), complete(ada));
  assert.deepEqual(draft.missing, []);
  assert.deepEqual(draft.problems, []);
  assert.equal(draft.ready, true);
  const partial = await drafts.createDraft(manager(), { userId: String(ada._id) });
  assert.equal(partial.ready, false);
  assert.deepEqual(partial.problems, []);
  await OnboardingDraft.deleteMany({ _id: { $in: [draft.id, partial.id] } });
});

test('a draft whose link expiry date has passed is not ready and cannot be sent', async () => {
  const doc = await rawDraft({ expirationDate: new Date(Date.now() - DAY) });
  const view = await drafts.getDraft(manager(), String(doc._id));
  assert.deepEqual(view.missing, []);
  assert.deepEqual(view.problems, ['Link expiry date has passed']);
  assert.equal(view.ready, false);
  await refusedWith(doc._id, 'Link expiry date has passed');
  await OnboardingDraft.deleteOne({ _id: doc._id });
});

test('a session length outside 00:01 to 23:59 or not in whole minutes blocks sending', async () => {
  for (const ttl of [90_000, 90, 30]) {
    const doc = await rawDraft({ ttl });
    const view = await drafts.getDraft(manager(), String(doc._id));
    assert.deepEqual(view.problems, ['Session length must be between 00:01 and 23:59 (HH:MM)'], String(ttl));
    await refusedWith(doc._id, 'Session length must be between 00:01 and 23:59 (HH:MM)');
    await OnboardingDraft.deleteOne({ _id: doc._id });
  }
  const noTtl = await drafts.getDraft(manager(), String((await rawDraft({}))._id));
  assert.deepEqual(noTtl.problems, [], 'no session length uses the 10:00 default, like the form');
  await OnboardingDraft.deleteOne({ _id: noTtl.id });
});

test('a deleted person or an admin as the person blocks sending', async () => {
  const gone = await User.create({ email: `gone-${new Types.ObjectId()}@x.com`, firstName: 'Gone', lastName: 'Person' });
  const goneDraft = await rawDraft({ user: gone._id });
  await User.deleteOne({ _id: gone._id });
  assert.deepEqual((await drafts.getDraft(manager(), String(goneDraft._id))).problems, ['The person this draft is for no longer exists']);
  await refusedWith(goneDraft._id, 'The person this draft is for no longer exists');

  const adminDraft = await rawDraft({ user: other._id });
  assert.deepEqual((await drafts.getDraft(manager(), String(adminDraft._id))).problems, ['The person is an admin; onboardings are only for new joiners']);
  await refusedWith(adminDraft._id, 'The person is an admin; onboardings are only for new joiners');
  await OnboardingDraft.deleteMany({ _id: { $in: [goneDraft._id, adminDraft._id] } });
});

test('a title over 200 characters or an extra message over the limit blocks sending', async () => {
  const longTitle = await rawDraft({ title: 'x'.repeat(201) });
  assert.deepEqual((await drafts.getDraft(manager(), String(longTitle._id))).problems, ['Title is longer than 200 characters']);
  await refusedWith(longTitle._id, 'Title is longer than 200 characters');
  const longMessage = await rawDraft({ extraContentMarkdown: 'y'.repeat(50_001) });
  assert.deepEqual((await drafts.getDraft(manager(), String(longMessage._id))).problems, ['Extra message is longer than 50000 characters']);
  await refusedWith(longMessage._id, 'Extra message is longer than 50000 characters');
  await OnboardingDraft.deleteMany({ _id: { $in: [longTitle._id, longMessage._id] } });
});

test('invalid or too many CC and BCC addresses block sending', async () => {
  const badCc = await rawDraft({ cc: ['hr@x.com', 'not-an-email'] });
  assert.deepEqual((await drafts.getDraft(manager(), String(badCc._id))).problems, ['CC has an invalid email: not-an-email']);
  await refusedWith(badCc._id, 'CC has an invalid email: not-an-email');
  const manyBcc = await rawDraft({ bcc: Array.from({ length: 21 }, (_, i) => `p${i}@x.com`) });
  assert.deepEqual((await drafts.getDraft(manager(), String(manyBcc._id))).problems, ['BCC has more than 20 addresses']);
  await refusedWith(manyBcc._id, 'BCC has more than 20 addresses');
  await OnboardingDraft.deleteMany({ _id: { $in: [badCc._id, manyBcc._id] } });
});

test('attachments that are gone or over the limit block sending', async () => {
  const kept = await dashboardFile(root, 'kept.pdf');
  const goneFile = await rawDraft({ attachments: [kept._id, new Types.ObjectId()] });
  const view = await drafts.getDraft(manager(), String(goneFile._id));
  assert.equal(view.attachments.length, 1);
  assert.deepEqual(view.problems, ['1 attachment is no longer available; open the draft, save it and attach the file again']);
  await refusedWith(goneFile._id, '1 attachment is no longer available; open the draft, save it and attach the file again');

  const files = await Promise.all(Array.from({ length: 11 }, (_, i) => dashboardFile(root, `f${i}.pdf`)));
  const tooMany = await rawDraft({ attachments: files.map((file) => file._id) });
  assert.deepEqual((await drafts.getDraft(manager(), String(tooMany._id))).problems, ['More than 10 attachments']);
  await refusedWith(tooMany._id, 'More than 10 attachments');
  await OnboardingDraft.deleteMany({ _id: { $in: [goneFile._id, tooMany._id] } });
});

test('invalid custom questions block sending', async () => {
  const doc = await rawDraft({ extraFields: [{ key: 'size', label: 'Shirt size', type: 'select', required: false, options: ['M'] }] });
  assert.deepEqual((await drafts.getDraft(manager(), String(doc._id))).problems, ['Custom questions: "Shirt size" needs at least two choices.']);
  await refusedWith(doc._id, 'Custom questions: "Shirt size" needs at least two choices.');
  await OnboardingDraft.deleteOne({ _id: doc._id });
});

test('a Google Sheet or Drive sync that is no longer set up blocks sending', async () => {
  const doc = await rawDraft({ sheetId: new Types.ObjectId(), driveId: new Types.ObjectId() });
  assert.deepEqual((await drafts.getDraft(manager(), String(doc._id))).problems, [
    'The Google Sheet chosen for this draft is no longer set up',
    'The Drive sync chosen for this draft is no longer set up',
  ]);
  await refusedWith(doc._id, 'The Google Sheet chosen for this draft is no longer set up');
  await OnboardingDraft.deleteOne({ _id: doc._id });
});

test('send reports missing fields and problems together', async () => {
  const doc = await rawDraft({ company: undefined, expirationDate: new Date(Date.now() - DAY) });
  await assert.rejects(() => drafts.sendDraft(manager(), String(doc._id)), (err: unknown) => {
    assert.ok(err instanceof ServiceError);
    assert.equal(err.reason, 'draft_incomplete');
    assert.equal(err.message, 'Company is missing. Link expiry date has passed.');
    assert.deepEqual(err.extra, { missing: ['Company'], problems: ['Link expiry date has passed'] });
    return true;
  });
  await OnboardingDraft.deleteOne({ _id: doc._id });
});

test('saving refuses a malformed session length and a new expiry date in the past', async () => {
  for (const ttl of [30, 90, 90_000, 1.5]) {
    await assert.rejects(
      () => drafts.createDraft(manager(), complete(ada, { ttl })),
      (err: unknown) => err instanceof ServiceError && err.status === 400 && err.message === 'Session length must be between 00:01 and 23:59 (HH:MM).',
    );
  }
  const minute = await drafts.createDraft(manager(), complete(ada, { ttl: 86_340 }));
  assert.equal(minute.ttl, 86_340);
  await assert.rejects(
    () => drafts.createDraft(manager(), complete(ada, { expirationDate: new Date(Date.now() - DAY).toISOString() })),
    (err: unknown) => err instanceof ServiceError && err.status === 400 && err.message === 'Link expiry date must be in the future.',
  );
  await assert.rejects(
    () => drafts.createDraft(ai(), { userId: String(ada._id), expirationDate: new Date(Date.now() - DAY).toISOString() }),
    (err: unknown) => err instanceof ServiceError && err.status === 400 && err.message === 'Link expiry date must be in the future.',
  );
  await assert.rejects(
    () => drafts.createDraft(manager(), complete(ada, { expirationDate: 'not a date' })),
    (err: unknown) => err instanceof ServiceError && err.status === 400 && err.message === 'Link expiry date must be a valid date.',
  );
  await OnboardingDraft.deleteOne({ _id: minute.id });
});

test('re-saving a draft keeps its stored expiry even after it passed, and reports the problem', async () => {
  const passed = new Date(Date.now() - DAY);
  const doc = await rawDraft({ expirationDate: passed });
  const saved = await drafts.updateDraft(manager(), String(doc._id), complete(ada, { expirationDate: passed.toISOString(), title: 'Hi' }), 'replace');
  assert.equal(saved.title, 'Hi');
  assert.deepEqual(saved.problems, ['Link expiry date has passed']);
  await assert.rejects(
    () => drafts.updateDraft(manager(), String(doc._id), complete(ada, { expirationDate: new Date(Date.now() - 2 * DAY).toISOString() }), 'replace'),
    (err: unknown) => err instanceof ServiceError && err.status === 400 && err.message === 'Link expiry date must be in the future.',
  );
  await OnboardingDraft.deleteOne({ _id: doc._id });
});

test('CC and BCC duplicates are dropped ignoring case', async () => {
  const draft = await drafts.createDraft(manager(), complete(ada, { cc: ['HR@x.com', 'hr@x.com', 'ops@x.com'], bcc: 'a@x.com; A@X.COM' }));
  assert.deepEqual(draft.cc, ['HR@x.com', 'ops@x.com']);
  assert.deepEqual(draft.bcc, ['a@x.com']);
  await OnboardingDraft.deleteOne({ _id: draft.id });
});

async function sentEmailTo(user: IUser, subject = 'Welcome to the 2027 intern batch') {
  return ScheduledEmail.create({
    user: user._id,
    title: subject,
    subject,
    contentHtml: '<p>hi</p>',
    scheduledAt: new Date(),
    sentAt: new Date(),
    status: ScheduledEmailStatus.Sent,
    messageId: `<${new Types.ObjectId()}@nks.test>`,
  });
}

test('a draft keeps its email thread, shows it, and the send replies in that thread', async () => {
  const joiner = await User.create({ email: 'wen@x.com', firstName: 'Wen', lastName: 'Li' });
  const parent = await sentEmailTo(joiner);
  const draft = await drafts.createDraft(ai(), complete(joiner, { replyToEmailId: String(parent._id), title: 'Ignored subject' }));
  assert.equal(draft.replyToEmailId, String(parent._id));
  assert.deepEqual(draft.thread, { id: String(parent._id), subject: 'Welcome to the 2027 intern batch', sentAt: parent.sentAt });
  assert.equal(draft.ready, true);

  const before = mails.length;
  const result = await drafts.sendDraft(manager(), draft.id);
  await waitForMails(before + 1);
  const mail = mails[mails.length - 1];
  assert.equal(mail.subject, 'Re: Welcome to the 2027 intern batch');
  assert.equal(mail.inReplyTo, parent.messageId);
  const auth = await OnboardingAuth.findById(result.onboardingId).lean();
  assert.equal(String(auth?.threadEmail), String(parent._id));

  const cleared = await drafts.createDraft(manager(), complete(joiner, { replyToEmailId: String(parent._id) }));
  const updated = await drafts.updateDraft(manager(), cleared.id, { replyToEmailId: null }, 'merge');
  assert.equal(updated.replyToEmailId, null);
  assert.equal(updated.thread, null);
  await OnboardingDraft.deleteOne({ _id: cleared.id });
});

test('saving a draft refuses a thread for the Dubai office or one not sent to the person', async () => {
  const joiner = await User.create({ email: 'xia@x.com', firstName: 'Xia', lastName: 'Wu' });
  const mine = await sentEmailTo(joiner);
  const theirs = await sentEmailTo(bob);
  await assert.rejects(
    () => drafts.createDraft(ai(), complete(joiner, { location: OfficeLocation.Dubai, replyToEmailId: String(mine._id) })),
    isServiceError(400, 'thread_not_allowed'),
  );
  await assert.rejects(
    () => drafts.createDraft(ai(), complete(joiner, { replyToEmailId: String(theirs._id) })),
    isServiceError(404, 'thread_not_found'),
  );
  const saved = await drafts.createDraft(manager(), complete(joiner, { replyToEmailId: String(mine._id) }));
  await assert.rejects(
    () => drafts.updateDraft(manager(), saved.id, { location: OfficeLocation.Dubai, replyToEmailId: String(mine._id) }, 'merge'),
    isServiceError(400, 'thread_not_allowed'),
  );
  await OnboardingDraft.deleteOne({ _id: saved.id });
});

test('a draft whose thread no longer fits is listed as a problem and cannot be sent', async () => {
  const joiner = await User.create({ email: 'yas@x.com', firstName: 'Yas', lastName: 'Khan' });
  const mine = await sentEmailTo(joiner);
  const dubai = await rawDraft({ user: joiner._id, location: OfficeLocation.Dubai, replyToEmailId: mine._id });
  await refusedWith(dubai._id, drafts.DRAFT_THREAD_DUBAI);

  const elsewhere = await rawDraft({ user: joiner._id, replyToEmailId: (await sentEmailTo(bob))._id });
  await refusedWith(elsewhere._id, drafts.DRAFT_THREAD_GONE);

  const gone = await rawDraft({ user: joiner._id, replyToEmailId: new Types.ObjectId() });
  const view = await drafts.getDraft(manager(), String(gone._id));
  assert.deepEqual(view.problems, [drafts.DRAFT_THREAD_GONE]);
  assert.equal(view.thread, null);
  await refusedWith(gone._id, drafts.DRAFT_THREAD_GONE);
  await OnboardingDraft.deleteMany({ _id: { $in: [dubai._id, elsewhere._id, gone._id] } });
});
