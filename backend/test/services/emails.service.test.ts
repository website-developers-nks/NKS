import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { startTestDb } from '../helpers/db';
import { startTestSmtp, CapturedMail } from '../helpers/smtp';
import { User, IUser } from '../../src/db/models/user.model';
import { UserGroup } from '../../src/db/models/user-group.model';
import { ScheduledEmail, ScheduledEmailStatus } from '../../src/db/models/scheduled-email.model';
import { EmailLog } from '../../src/db/models/email-log.model';
import { MessageTemplate } from '../../src/db/models/message-template.model';
import { Permission } from '../../src/db/models/permission-group.model';
import { AdminActor, ServiceError } from '../../src/services/admin/actor';

type EmailsService = typeof import('../../src/services/admin/emails.service');
type TemplatesService = typeof import('../../src/services/admin/templates.service');

let emails: EmailsService;
let templates: TemplatesService;
let stopDb: () => Promise<void>;
let stopSmtp: () => Promise<void>;
let mails: CapturedMail[];
let admin: IUser;
let ada: IUser;
let bob: IUser;
let cat: IUser;

const emailer = (): AdminActor => ({ admin, permissions: [Permission.EmailUsers] });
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

async function waitForMails(count: number) {
  for (let i = 0; i < 50 && mails.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 20));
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
  process.env.R2_ENDPOINT = process.env.R2_ENDPOINT ?? 'http://127.0.0.1:9';
  process.env.R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID ?? 'test';
  process.env.R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY ?? 'test';
  process.env.R2_BUCKET = process.env.R2_BUCKET ?? 'test';

  const db = await startTestDb();
  stopDb = db.stop;
  await User.init();
  await UserGroup.init();
  await MessageTemplate.init();

  emails = await import('../../src/services/admin/emails.service');
  templates = await import('../../src/services/admin/templates.service');

  admin = await User.create({ email: 'root@x.com', firstName: 'Root', lastName: 'Admin', isAdmin: true });
  ada = await User.create({ email: 'ada@x.com', firstName: 'Ada', lastName: 'Lovelace' });
  bob = await User.create({ email: 'bob@x.com', firstName: 'Bob', lastName: 'Builder' });
  cat = await User.create({ email: 'cat@x.com', firstName: 'Cat', lastName: 'Stevens' });
});

after(async () => {
  await stopDb();
  await stopSmtp();
});

test('prepareUserEmail refuses to reply to an email that has no message id', async () => {
  const old = await ScheduledEmail.create({
    user: ada._id,
    title: 'Old note',
    contentHtml: '<p>old</p>',
    scheduledAt: new Date(),
    status: ScheduledEmailStatus.Sent,
  });
  await assert.rejects(
    () => emails.prepareUserEmail(emailer(), {
      userId: String(ada._id),
      title: 'Follow up',
      markdown: 'Hello',
      replyToEmailId: String(old._id),
    }),
    isServiceError(409, 'no_thread'),
  );
});

test('prepareUserEmail checks permission and the send time', async () => {
  await assert.rejects(
    () => emails.prepareUserEmail(outsider(), { userId: String(ada._id), title: 'Hi', markdown: 'Hello' }),
    isServiceError(403, 'missing_permission'),
  );
  await assert.rejects(
    () => emails.prepareUserEmail(emailer(), { userId: String(ada._id), title: 'Hi', markdown: 'Hello', sendAt: '2026-12-29T10:00:00' }),
    isServiceError(400, 'send_at_timezone'),
  );
  await assert.rejects(
    () => emails.prepareUserEmail(emailer(), {
      userId: String(ada._id),
      title: 'Hi',
      markdown: 'Hello',
      sendAt: new Date(Date.now() - 3600_000).toISOString(),
    }),
    isServiceError(400, 'send_at_past'),
  );
});

test('a reply prepared from markdown is sent with Re: and In-Reply-To and marked as sent via AI', async () => {
  const parent = await ScheduledEmail.create({
    user: ada._id,
    title: 'Welcome',
    subject: 'Welcome',
    contentHtml: '<p>hi</p>',
    scheduledAt: new Date(),
    status: ScheduledEmailStatus.Sent,
    messageId: '<parent-1@nks.test>',
  });

  const prepared = await emails.prepareUserEmail(emailer(), {
    userId: String(ada._id),
    title: 'Follow up for {{firstName}}',
    markdown: 'Hi **{{firstName}}**\nsee you soon',
    replyToEmailId: String(parent._id),
  });

  assert.equal(prepared.rendered.subject, 'Re: Welcome');
  assert.equal(prepared.rendered.inReplyTo, '<parent-1@nks.test>');
  assert.deepEqual(prepared.rendered.to, [{ name: 'Ada Lovelace', address: 'ada@x.com' }]);
  assert.ok(prepared.rendered.html.includes('<strong>Ada</strong>'), prepared.rendered.html);
  assert.ok(prepared.rendered.html.includes('Follow up for Ada'));
  assert.ok(prepared.rendered.text.includes('Ada'));
  assert.equal(prepared.rendered.sendAt, undefined);

  const before = mails.length;
  const result = await emails.executeUserEmail(emailer(), roundTrip(prepared), { via: 'ai', mcpClientName: 'Claude' });
  assert.equal(result.sent, true);
  assert.equal(result.scheduled, false);
  assert.equal(result.error, undefined);

  await waitForMails(before + 1);
  const mail = mails[mails.length - 1];
  assert.equal(mail.subject, 'Re: Welcome');
  assert.equal(mail.inReplyTo, '<parent-1@nks.test>');
  assert.deepEqual(mail.envelopeTo, ['ada@x.com']);

  const record = await ScheduledEmail.findById(result.id).lean();
  assert.equal(record?.createdVia, 'ai');
  assert.equal(record?.mcpClientName, 'Claude');
  assert.equal(record?.contentMarkdown, 'Hi **Ada**\nsee you soon');
  assert.equal(String(record?.replyTo), String(parent._id));

  const log = await EmailLog.findOne({ scheduledEmail: result.id }).lean();
  assert.equal(log?.via, 'ai');
  assert.equal(log?.mcpClientName, 'Claude');

  const detail = await emails.getEmailForUser(emailer(), String(ada._id), result.id);
  assert.equal(detail.createdVia, 'ai');
  assert.equal(detail.mcpClientName, 'Claude');
});

test('a dashboard send leaves createdVia and via unset', async () => {
  const prepared = await emails.prepareUserEmail(emailer(), {
    userId: String(bob._id),
    title: 'Plain',
    content: '<p>Hello {{firstName}}</p>',
    contentMarkdown: 'Hello {{firstName}}',
  });
  const result = await emails.executeUserEmail(emailer(), prepared, {});
  assert.equal(result.sent, true);
  const record = await ScheduledEmail.findById(result.id).lean();
  assert.equal(record?.createdVia, undefined);
  assert.equal(record?.mcpClientName, undefined);
  assert.equal(record?.contentHtml, '<p>Hello Bob</p>');
  const log = await EmailLog.findOne({ scheduledEmail: result.id }).lean();
  assert.equal(log?.via, undefined);
  assert.equal(log?.mcpClientName, undefined);
});

test('a scheduled email is stored without sending and can be cancelled', async () => {
  const sendAt = new Date(Date.now() + 3600_000).toISOString();
  const prepared = await emails.prepareUserEmail(emailer(), { userId: String(cat._id), title: 'Later', markdown: 'Later on', sendAt });
  assert.equal(prepared.rendered.sendAt, new Date(sendAt).toISOString());
  const before = mails.length;
  const result = await emails.executeUserEmail(emailer(), roundTrip(prepared), {});
  assert.equal(result.scheduled, true);
  assert.equal(mails.length, before);

  const listed = await emails.listEmailsForUser(emailer(), String(cat._id));
  assert.equal(listed[0].id, result.id);
  assert.equal(listed[0].status, ScheduledEmailStatus.Pending);

  assert.deepEqual(await emails.cancelForUser(emailer(), String(cat._id), result.id), { id: result.id, cancelled: true });
  await assert.rejects(() => emails.cancelForUser(emailer(), String(cat._id), result.id), isServiceError(409));
});

test('templateId fills the body when no body is given', async () => {
  const template = await MessageTemplate.create({ name: 'Greeting', content: 'Dear **{{firstName}}**', createdBy: admin._id });
  const listed = await templates.listTemplates(emailer());
  assert.equal(listed.find((entry) => entry.id === String(template._id))?.content, 'Dear **{{firstName}}**');
  await assert.rejects(() => templates.listTemplates(outsider()), isServiceError(403));

  const prepared = await emails.prepareUserEmail(emailer(), { userId: String(ada._id), title: 'Hello', templateId: String(template._id) });
  assert.ok(prepared.rendered.html.includes('<strong>Ada</strong>'));
});

test('prepareGroupEmail with onlyMembers restricts the recipients and refuses non-members', async () => {
  const group = await UserGroup.create({ name: 'Interns', members: [ada._id, bob._id], createdBy: admin._id });

  const prepared = await emails.prepareGroupEmail(emailer(), {
    groupId: String(group._id),
    mode: 'separate',
    title: 'Hi {{firstName}}',
    markdown: 'Hello **{{firstName}}**',
    onlyMembers: [String(bob._id)],
  });
  assert.deepEqual(prepared.recipients.map((r) => r.userId), [String(bob._id)]);
  assert.equal(prepared.recipients[0].name, 'Bob Builder');
  assert.equal(prepared.recipients[0].email, 'bob@x.com');
  assert.deepEqual(prepared.recipients[0].cc, []);
  assert.ok(prepared.sample.html.includes('<strong>Bob</strong>'));

  await assert.rejects(
    () => emails.prepareGroupEmail(emailer(), {
      groupId: String(group._id),
      mode: 'separate',
      title: 'Hi',
      markdown: 'Hello',
      onlyMembers: [String(bob._id), String(cat._id)],
    }),
    (err: unknown) => {
      isServiceError(400, 'not_members')(err);
      assert.deepEqual((err as ServiceError).extra, { userIds: [String(cat._id)] });
      return true;
    },
  );
});

test('executeGroupEmail sends one email per member', async () => {
  const group = await UserGroup.create({ name: 'Team', members: [ada._id, bob._id], createdBy: admin._id });
  const prepared = await emails.prepareGroupEmail(emailer(), {
    groupId: String(group._id),
    mode: 'separate',
    title: 'Hi {{firstName}}',
    markdown: 'Hello **{{firstName}}**',
    cc: ['lead@x.com'],
  });
  assert.deepEqual(prepared.recipients.map((r) => r.name), ['Ada Lovelace', 'Bob Builder']);
  assert.deepEqual(prepared.recipients[0].cc, ['lead@x.com']);
  const before = mails.length;
  const result = await emails.executeGroupEmail(emailer(), roundTrip(prepared), { via: 'ai', mcpClientName: 'ChatGPT' });
  assert.equal(result.sentNow, 2);
  assert.equal(result.failed, 0);
  assert.equal(result.queued, 0);
  assert.ok(result.batchId);
  await waitForMails(before + 2);
  assert.deepEqual(mails.slice(before).map((mail) => mail.subject).sort(), ['Hi Ada', 'Hi Bob']);
  const records = await ScheduledEmail.find({ batchId: result.batchId }).lean();
  assert.ok(records.every((record) => record.createdVia === 'ai' && record.mcpClientName === 'ChatGPT'));

  const history = await emails.listEmailsForGroup(emailer(), String(group._id));
  assert.equal(history[0].id, result.batchId);
  assert.equal(history[0].sent, 2);
});

test('executeGroupEmail refuses when a member was removed after the preview', async () => {
  const group = await UserGroup.create({ name: 'Movers', members: [ada._id, bob._id, cat._id], createdBy: admin._id });
  const prepared = await emails.prepareGroupEmail(emailer(), {
    groupId: String(group._id),
    mode: 'combined',
    addressing: 'bcc',
    title: 'Office closed',
    markdown: 'The office is closed on Friday.',
  });
  assert.equal(prepared.recipients.length, 3);

  await UserGroup.updateOne({ _id: group._id }, { $pull: { members: bob._id } });
  await UserGroup.updateOne({ _id: group._id }, { $push: { members: new Types.ObjectId() } });

  const before = mails.length;
  await assert.rejects(
    () => emails.executeGroupEmail(emailer(), roundTrip(prepared), {}),
    (err: unknown) => {
      isServiceError(409, 'recipients_changed')(err);
      assert.deepEqual((err as ServiceError).extra, { removed: ['Bob Builder'] });
      return true;
    },
  );
  assert.equal(mails.length, before);
});
