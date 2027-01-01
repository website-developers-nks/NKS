import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { AddressInfo, createServer } from 'node:net';
import { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { startTestDb } from '../helpers/db';
import { startTestSmtp, CapturedMail } from '../helpers/smtp';
import { User, IUser } from '../../src/db/models/user.model';
import { Permission, PermissionGroup } from '../../src/db/models/permission-group.model';
import { UserGroup } from '../../src/db/models/user-group.model';
import { ScheduledEmail, ScheduledEmailStatus } from '../../src/db/models/scheduled-email.model';
import { MessageTemplate } from '../../src/db/models/message-template.model';
import { McpClient } from '../../src/db/models/mcp-client.model';
import { McpGrant, IMcpGrant } from '../../src/db/models/mcp-grant.model';
import { McpToken } from '../../src/db/models/mcp-token.model';
import { McpUsage } from '../../src/db/models/mcp-usage.model';
import { McpConfirmation } from '../../src/db/models/mcp-confirmation.model';
import { RateLimitHit } from '../../src/db/models/rate-limit-hit.model';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { AdminAttachment } from '../../src/db/models/admin-attachment.model';
import { getMcpConfig } from '../../src/mcp/config';
import { issueTokens } from '../../src/mcp/auth/provider';
import { setMcpLogger } from '../../src/mcp/log';
import { sha256 } from '../../src/mcp/auth/secrets';
import { formatIST } from '../../src/lib/send-at';

interface MailboxServer {
  listen(port: number, host: string, callback: () => void): void;
  close(callback: () => void): void;
}

const hoodiecrow: (options: unknown) => MailboxServer = require('hoodiecrow-imap');

const PUBLIC_BASE = 'https://admin.example.com';
const HOUR = 60 * 60 * 1000;
const CONFIRM_LINE = 'Show this preview to the user and send only after they confirm.';
const EMAIL_TOOLS = [
  'list_email_templates',
  'list_conversations',
  'list_sent_emails',
  'get_sent_email',
  'preview_email_to_user',
  'send_email_to_user',
  'preview_group_email',
  'send_group_email',
  'cancel_scheduled_email',
  'preview_scheduled_email_update',
  'update_scheduled_email',
  'enable_replies',
];

let stopDb: () => Promise<void>;
let stopSmtp: () => Promise<void>;
let mails: CapturedMail[];
let server: Server;
let base: string;
let olga: IUser;
let emma: IUser;
let ada: IUser;
let bob: IUser;
let cat: IUser;
let lead: IUser;
let rex: IUser;
let olgaGrant: IMcpGrant;
let emmaGrant: IMcpGrant;
const openClients: Client[] = [];

type Structured = Record<string, any>;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function connect(grant: IMcpGrant, scopes: string[] = ['admin.read', 'admin.write']): Promise<Client> {
  const tokens = await issueTokens(grant, scopes, undefined, { config: getMcpConfig() });
  const client = new Client({ name: 'tools-emails-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
  });
  await client.connect(transport);
  openClients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

async function ok(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Structured> {
  const result = await call(client, name, args);
  assert.ok(!result.isError, `${name} failed: ${JSON.stringify(result.content)}`);
  assert.ok(result.structuredContent, `${name} has no structuredContent`);
  return result.structuredContent as Structured;
}

function text(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : '';
}

function reasonOf(result: CallToolResult): string | undefined {
  const fromMeta = (result._meta as Structured | undefined)?.reason;
  const fromStructured = (result.structuredContent as Structured | undefined)?.reason;
  return fromMeta ?? fromStructured;
}

async function waitForMails(count: number) {
  for (let i = 0; i < 150 && mails.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 20));
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 150));
}

function sendKey(admin: IUser): string {
  return `sends:${String(admin._id)}:${new Date().toISOString().slice(0, 13)}`;
}

async function quotaCount(admin: IUser): Promise<number> {
  return (await McpUsage.findOne({ key: sendKey(admin) }).lean())?.count ?? 0;
}

function unfold(raw: string): string {
  return raw.replace(/=\r?\n/g, '');
}

function header(raw: string, name: string): string {
  const block = raw.split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, ' ');
  return new RegExp(`^${name}:[ \\t]*(.*)$`, 'im').exec(block)?.[1].trim() ?? '';
}

async function makeGroup(name: string, members: IUser[]) {
  return UserGroup.create({ name, members: members.map((member) => member._id), createdBy: olga._id });
}

before(async () => {
  setMcpLogger(() => undefined);
  const smtp = await startTestSmtp({ rejectRecipients: ['rex@x.com'] });
  mails = smtp.mails;
  stopSmtp = smtp.stop;
  process.env.SMTP_INDIA_HOST = '127.0.0.1';
  process.env.SMTP_INDIA_PORT = String(smtp.port);
  process.env.SMTP_INDIA_SECURE = 'false';
  process.env.SMTP_INDIA_USER = 'testuser';
  process.env.SMTP_INDIA_PASS = 'testpass';
  process.env.SMTP_INDIA_FROM_ADDRESS = 'hr@nks.test';
  process.env.IMAP_HOST = '127.0.0.1';
  process.env.IMAP_SECURE = 'false';
  process.env.IMAP_PORT = String(await freePort());
  process.env.MCP_ENABLED = 'true';
  process.env.PUBLIC_BASE_URL = PUBLIC_BASE;
  process.env.MCP_ALLOW_LOCALHOST_REDIRECTS = 'true';
  process.env.MCP_REDIRECT_ALLOWLIST = 'https://claude.ai/api/mcp/auth_callback';
  process.env.CORS_ORIGINS = PUBLIC_BASE;
  process.env.R2_ENDPOINT = process.env.R2_ENDPOINT ?? 'http://127.0.0.1:9';
  process.env.R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID ?? 'test';
  process.env.R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY ?? 'test';
  process.env.R2_BUCKET = process.env.R2_BUCKET ?? 'test';

  const db = await startTestDb();
  stopDb = db.stop;
  await Promise.all([
    User.init(),
    UserGroup.init(),
    MessageTemplate.init(),
    McpGrant.init(),
    McpToken.init(),
    McpClient.init(),
    McpUsage.init(),
    McpConfirmation.init(),
    RateLimitHit.init(),
  ]);

  const app = (await import('../../src/app')).default;
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const full = await PermissionGroup.create({
    name: 'AI everything',
    permissions: [
      Permission.UseAiConnector,
      Permission.EmailUsers,
      Permission.ManageUsers,
      Permission.ManageOnboardings,
      Permission.ViewOnboardingList,
    ],
  });
  const emailers = await PermissionGroup.create({
    name: 'AI emailers',
    permissions: [Permission.UseAiConnector, Permission.EmailUsers],
  });

  olga = await User.create({ email: 'olga@x.com', firstName: 'Olga', lastName: 'Ops', isAdmin: true, permissionGroup: full._id });
  emma = await User.create({ email: 'emma@x.com', firstName: 'Emma', lastName: 'Mailer', isAdmin: true, permissionGroup: emailers._id });
  ada = await User.create({ email: 'ada@x.com', firstName: 'Ada', lastName: 'Lovelace' });
  bob = await User.create({ email: 'bob@x.com', firstName: 'Bob', lastName: 'Builder' });
  cat = await User.create({ email: 'cat@x.com', firstName: 'Cat', lastName: 'Stevens' });
  lead = await User.create({ email: 'lead@x.com', firstName: 'Lena', lastName: 'Lead' });
  rex = await User.create({ email: 'rex@x.com', firstName: 'Rex', lastName: 'Rejected' });

  olgaGrant = await McpGrant.create({ admin: olga._id, clientId: 'client-olga', clientName: 'Claude', scopes: ['admin.read', 'admin.write'] });
  emmaGrant = await McpGrant.create({ admin: emma._id, clientId: 'client-emma', clientName: 'ChatGPT', scopes: ['admin.read', 'admin.write'] });
});

after(async () => {
  await Promise.allSettled(openClients.map((client) => client.close()));
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (stopDb) await stopDb();
  if (stopSmtp) await stopSmtp();
});

test('the email tools are listed with send rules and the cancel tool asks the user first', async () => {
  const client = await connect(emmaGrant);
  const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
  for (const name of EMAIL_TOOLS) assert.ok(tools.has(name), `${name} missing`);
  for (const name of ['send_email_to_user', 'send_group_email']) {
    assert.equal(tools.get(name)?.annotations?.openWorldHint, true);
    const description = String(tools.get(name)?.description);
    assert.match(description, /preview/i);
    assert.match(description, /confirmation_in_progress/);
    assert.match(description, /outcome_unknown/);
    assert.match(description, /list_sent_emails/);
    assert.match(description, /reason timeout, call this same send tool again with the same confirmationToken/);
    assert.match(description, /Never run the preview again after a timeout/);
  }
  assert.equal(tools.get('cancel_scheduled_email')?.annotations?.destructiveHint, true);
  assert.match(String(tools.get('cancel_scheduled_email')?.description), /ask the user first/i);
  assert.equal(tools.get('list_sent_emails')?.annotations?.readOnlyHint, true);
  assert.ok(!tools.has('list_onboardings'));

  const readOnly = await connect(emmaGrant, ['admin.read']);
  const visible = (await readOnly.listTools()).tools.map((tool) => tool.name);
  assert.ok(visible.includes('list_sent_emails'));
  assert.ok(!visible.includes('preview_email_to_user'));
});

test('a failed preview writes exactly one failure audit without body or argument values', async () => {
  const client = await connect(emmaGrant);
  const group = await makeGroup('Audit group', [ada]);
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['preview_email_to_user', { userId: String(ada._id), title: 'SecretTitle77', body: 'SecretBody77', sendAt: '2027-01-05T10:00:00' }, 'send_at_timezone'],
    ['preview_group_email', { groupId: String(group._id), mode: 'separate', title: 'SecretTitle77', body: 'SecretBody77', onlyMembers: [String(cat._id)] }, 'not_members'],
  ];
  for (const [tool, args, reason] of cases) {
    await AuditLog.deleteMany({});
    const result = await call(client, tool, args);
    assert.equal(result.isError, true);
    assert.equal(reasonOf(result), reason);
    const entries = await AuditLog.find({ action: AuditAction.AiToolCalled }).lean();
    assert.equal(entries.length, 1, tool);
    assert.equal(entries[0].meta?.tool, tool);
    assert.equal(entries[0].meta?.outcome, 'failure');
    assert.equal(entries[0].meta?.reason, reason);
    const json = JSON.stringify(entries[0]);
    assert.ok(!json.includes('SecretTitle77') && !json.includes('SecretBody77'), json);
    assert.ok(!json.includes('2027-01-05'), json);
    assert.deepEqual(Object.keys(entries[0].meta ?? {}).sort(), ['clientName', 'durationMs', 'grantId', 'outcome', 'reason', 'tool', 'via']);
  }
});

test('email previews list what they will not include, and the descriptions say to ask first', async () => {
  const client = await connect(emmaGrant);
  const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
  for (const name of ['preview_email_to_user', 'preview_group_email']) {
    const description = String(tools.get(name)?.description);
    assert.match(description, /ask the user about the optional items \(CC, BCC/);
    assert.match(description, /documents to attach/);
    assert.match(description, /create_upload_link/);
    assert.match(description, /read out notIncluded and ask the user to confirm/);
  }
  assert.match(String(tools.get('preview_group_email')?.description), /per-member CC/);

  const minimalResult = await call(client, 'preview_email_to_user', { userId: String(ada._id), title: 'Hi', body: 'Hello' });
  assert.ok(!minimalResult.isError, text(minimalResult));
  assert.deepEqual((minimalResult.structuredContent as Structured).notIncluded, [
    'No attachments (use create_upload_link to add files)',
    'No CC',
    'No BCC',
    'No subtitle',
    'Sends right after confirmation (not scheduled)',
  ]);
  assert.ok(text(minimalResult).includes('Not included (point these out and ask the user to confirm this is fine):'));
  assert.ok(text(minimalResult).includes('- No subtitle'));

  const full = await ok(client, 'preview_email_to_user', {
    userId: String(ada._id),
    title: 'Hi',
    subtitle: 'Quick note',
    body: 'Hello',
    cc: ['manager@x.com'],
    bcc: ['audit@x.com'],
    sendAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
  });
  assert.deepEqual(full.notIncluded, ['No attachments (use create_upload_link to add files)']);

  const group = await makeGroup('Not included group', [ada, bob]);
  const separate = await call(client, 'preview_group_email', { groupId: String(group._id), mode: 'separate', title: 'Hi', body: 'Hello' });
  assert.ok(!separate.isError, text(separate));
  assert.deepEqual((separate.structuredContent as Structured).notIncluded, [
    'No attachments (use create_upload_link to add files)',
    'No CC',
    'No BCC',
    'No per-member CC',
    'No subtitle',
    'Sends right after confirmation (not scheduled)',
  ]);
  assert.ok(text(separate).includes('- No per-member CC'));

  const combined = await ok(client, 'preview_group_email', {
    groupId: String(group._id),
    mode: 'combined',
    addressing: 'bcc',
    title: 'Hi',
    subtitle: 'Quick note',
    body: 'Hello',
    cc: ['manager@x.com'],
  });
  assert.deepEqual(combined.notIncluded, [
    'No attachments (use create_upload_link to add files)',
    'No extra BCC besides the members',
    'Sends right after confirmation (not scheduled)',
  ]);

  const memberCc = await ok(client, 'preview_group_email', {
    groupId: String(group._id),
    mode: 'separate',
    title: 'Hi',
    body: 'Hello',
    bcc: ['audit@x.com'],
    memberCc: { 'ada@x.com': ['lead@x.com'] },
  });
  assert.ok(!memberCc.notIncluded.includes('No per-member CC'));
  assert.ok(!memberCc.notIncluded.includes('No BCC'));
});

test('list_email_templates returns the saved templates', async () => {
  const template = await MessageTemplate.create({ name: 'Welcome', content: 'Hello **{{firstName}}**' });
  const client = await connect(emmaGrant, ['admin.read']);
  const result = await ok(client, 'list_email_templates');
  const found = result.templates.find((entry: Structured) => entry.id === String(template._id));
  assert.equal(found.name, 'Welcome');
  assert.equal(found.body, 'Hello **{{firstName}}**');
});

test('a user email preview is delivered exactly as previewed and a retry sends nothing more', async () => {
  await McpUsage.deleteMany({});
  const client = await connect(emmaGrant);
  const previewResult = await call(client, 'preview_email_to_user', {
    email: 'ADA@x.com',
    title: 'Kickoff for {{firstName}}',
    body: 'Hello **{{firstName}}**, the kickoff word is Zebra42.',
    cc: ['manager@x.com'],
    bcc: ['audit@x.com'],
  });
  assert.ok(!previewResult.isError, text(previewResult));
  assert.ok(text(previewResult).endsWith(CONFIRM_LINE), text(previewResult));
  const preview = previewResult.structuredContent as Structured;
  assert.equal(preview.preview.subject, 'Kickoff for Ada');
  assert.deepEqual(preview.recipients.to, [{ name: 'Ada Lovelace', email: 'ada@x.com' }]);
  assert.deepEqual(preview.recipients.cc, ['manager@x.com']);
  assert.deepEqual(preview.recipients.bcc, ['audit@x.com']);
  assert.ok(preview.preview.html.includes('<strong>Ada</strong>'));
  assert.ok(preview.preview.text.includes('Zebra42'));
  assert.equal(preview.schedule, null);
  assert.match(preview.confirmationToken, /^nksc_/);

  const beforeMails = mails.length;
  const sendResult = await call(client, 'send_email_to_user', { confirmationToken: preview.confirmationToken });
  assert.ok(!sendResult.isError, text(sendResult));
  const sent = sendResult.structuredContent as Structured;
  assert.equal(sent.status, 'sent');
  await waitForMails(beforeMails + 1);
  assert.equal(mails.length, beforeMails + 1);
  const mail = mails[mails.length - 1];
  assert.equal(mail.subject, preview.preview.subject);
  assert.deepEqual([...mail.envelopeTo].sort(), ['ada@x.com', 'audit@x.com', 'manager@x.com']);
  assert.match(header(mail.raw, 'To'), /ada@x\.com/);
  assert.match(header(mail.raw, 'Cc'), /manager@x\.com/);
  assert.ok(unfold(mail.raw).includes('Zebra42'));

  const stored = await ScheduledEmail.findById(sent.emailId).lean();
  assert.equal(stored?.createdVia, 'ai');
  assert.equal(stored?.mcpClientName, 'ChatGPT');
  assert.equal(stored?.contentMarkdown, 'Hello **Ada**, the kickoff word is Zebra42.');
  assert.equal(await quotaCount(emma), 1);

  const retry = await call(client, 'send_email_to_user', { confirmationToken: preview.confirmationToken });
  assert.ok(!retry.isError, text(retry));
  assert.deepEqual(retry.structuredContent, sendResult.structuredContent);
  await settle();
  assert.equal(mails.length, beforeMails + 1);
  assert.equal(await quotaCount(emma), 1);

  const detail = await ok(client, 'get_sent_email', { emailId: sent.emailId, userId: String(ada._id) });
  assert.equal(detail.subject, 'Kickoff for Ada');
  assert.equal(detail.via, 'ai');
  assert.equal(detail.bodyMarkdown, 'Hello **Ada**, the kickoff word is Zebra42.');
  assert.ok(detail.bodyHtml.includes('Zebra42'));
  assert.deepEqual(detail.cc, ['manager@x.com']);
  assert.equal(detail.delivery.status, 'sent');
});

test('a reply keeps the thread, and a thread lost before sending is refused without using the token', async () => {
  await McpUsage.deleteMany({});
  const client = await connect(emmaGrant);
  const parentToken = (await ok(client, 'preview_email_to_user', {
    userId: String(bob._id),
    title: 'Offer letter',
    body: 'Your offer is attached in the dashboard.',
  })).confirmationToken;
  const parent = await ok(client, 'send_email_to_user', { confirmationToken: parentToken });
  const parentRecord = await ScheduledEmail.findById(parent.emailId).lean();
  assert.ok(parentRecord?.messageId);

  const conversations = await ok(client, 'list_conversations', { userId: String(bob._id) });
  const listed = conversations.conversations.find((entry: Structured) => entry.id === parent.emailId);
  assert.equal(listed.kind, 'email');
  assert.equal(listed.canReply, true);

  const reply = await ok(client, 'preview_email_to_user', {
    userId: String(bob._id),
    title: 'Follow up',
    body: 'Did you get a chance to read it?',
    replyToEmailId: parent.emailId,
  });
  assert.equal(reply.preview.subject, 'Re: Offer letter');
  assert.equal(reply.preview.inReplyTo, parentRecord.messageId);

  const beforeMails = mails.length;
  const sent = await ok(client, 'send_email_to_user', { confirmationToken: reply.confirmationToken });
  assert.equal(sent.status, 'sent');
  await waitForMails(beforeMails + 1);
  const mail = mails[mails.length - 1];
  assert.equal(mail.subject, 'Re: Offer letter');
  assert.equal(mail.inReplyTo, parentRecord.messageId);

  const lost = await ok(client, 'preview_email_to_user', {
    userId: String(bob._id),
    title: 'Another follow up',
    body: 'Second nudge.',
    replyToEmailId: parent.emailId,
  });
  await ScheduledEmail.updateOne({ _id: parent.emailId }, { $unset: { messageId: 1 } });
  const quotaBefore = await quotaCount(emma);
  const countBefore = await ScheduledEmail.countDocuments({ user: bob._id });
  const refused = await call(client, 'send_email_to_user', { confirmationToken: lost.confirmationToken });
  assert.equal(refused.isError, true);
  assert.equal(reasonOf(refused), 'no_thread');
  const record = await McpConfirmation.findOne({ tokenHash: sha256(lost.confirmationToken) }).lean();
  assert.equal(record?.usedAt, undefined);
  assert.equal(await quotaCount(emma), quotaBefore);
  assert.equal(await ScheduledEmail.countDocuments({ user: bob._id }), countBefore);
  await settle();
  assert.equal(mails.length, beforeMails + 1);
});

test('the send quota is used right before sending and nothing is created when it is reached', async () => {
  await McpUsage.deleteMany({});
  await McpUsage.create({ key: sendKey(emma), count: 20, expiresAt: new Date(Date.now() + 2 * HOUR) });
  const client = await connect(emmaGrant);
  const preview = await ok(client, 'preview_email_to_user', { userId: String(cat._id), title: 'Quota', body: 'Quota body' });
  const before = await ScheduledEmail.countDocuments({ user: cat._id });
  const refused = await call(client, 'send_email_to_user', { confirmationToken: preview.confirmationToken });
  assert.equal(reasonOf(refused), 'send_quota');
  assert.equal(await ScheduledEmail.countDocuments({ user: cat._id }), before);
  await McpUsage.deleteMany({});
  const later = await ok(client, 'send_email_to_user', { confirmationToken: preview.confirmationToken });
  assert.equal(later.status, 'sent');
});

test('sendAt needs a timezone; a future time is scheduled, shown in IST, listed and can be cancelled', async () => {
  await McpUsage.deleteMany({});
  const client = await connect(emmaGrant);
  const naive = await call(client, 'preview_email_to_user', {
    userId: String(cat._id),
    title: 'Later',
    body: 'Later on',
    sendAt: '2027-01-05T10:00:00',
  });
  assert.equal(naive.isError, true);
  assert.equal(reasonOf(naive), 'send_at_timezone');

  const when = new Date(Date.now() + 3 * HOUR);
  when.setUTCSeconds(0, 0);
  const preview = await ok(client, 'preview_email_to_user', {
    userId: String(cat._id),
    title: 'Later',
    body: 'Later on',
    sendAt: when.toISOString(),
  });
  assert.equal(preview.schedule.iso, when.toISOString());
  assert.equal(preview.schedule.ist, formatIST(when));
  const previewText = text(await call(client, 'preview_email_to_user', {
    userId: String(cat._id),
    title: 'Later',
    body: 'Later on',
    sendAt: when.toISOString(),
  }));
  assert.ok(previewText.includes(formatIST(when)), previewText);

  const beforeMails = mails.length;
  const sent = await ok(client, 'send_email_to_user', { confirmationToken: preview.confirmationToken });
  assert.equal(sent.status, 'scheduled');
  assert.equal(sent.scheduledAt.ist, formatIST(when));
  await settle();
  assert.equal(mails.length, beforeMails);

  const scheduled = await ok(client, 'list_sent_emails', { userId: String(cat._id), status: 'scheduled' });
  assert.ok(scheduled.emails.some((entry: Structured) => entry.id === sent.emailId && entry.status === 'scheduled'));
  assert.ok(scheduled.emails.every((entry: Structured) => entry.status === 'scheduled'));

  const cancelled = await ok(client, 'cancel_scheduled_email', { emailId: sent.emailId, userId: String(cat._id) });
  assert.equal(cancelled.cancelled, 1);
  const record = await ScheduledEmail.findById(sent.emailId).lean();
  assert.equal(record?.status, ScheduledEmailStatus.Cancelled);
  const listed = await ok(client, 'list_sent_emails', { email: 'cat@x.com', status: 'cancelled' });
  assert.ok(listed.emails.some((entry: Structured) => entry.id === sent.emailId));
});

test('list_sent_emails pages a person\'s history with a cursor', async () => {
  const pal = await User.create({ email: 'pal@x.com', firstName: 'Pal', lastName: 'Pages' });
  for (let i = 0; i < 3; i++) {
    await ScheduledEmail.create({
      user: pal._id,
      title: `Note ${i}`,
      contentHtml: '<p>x</p>',
      status: ScheduledEmailStatus.Sent,
      scheduledAt: new Date(Date.now() - (i + 1) * HOUR),
      sentAt: new Date(Date.now() - (i + 1) * HOUR),
      createdBy: olga._id,
    });
  }
  const client = await connect(emmaGrant, ['admin.read']);
  const first = await ok(client, 'list_sent_emails', { userId: String(pal._id), limit: 2 });
  assert.equal(first.emails.length, 2);
  assert.equal(first.total, 3);
  assert.ok(first.nextCursor);
  const second = await ok(client, 'list_sent_emails', { userId: String(pal._id), limit: 2, cursor: first.nextCursor });
  assert.equal(second.emails.length, 1);
  assert.equal(second.nextCursor, undefined);
  const ids = new Set([...first.emails, ...second.emails].map((entry: Structured) => entry.id));
  assert.equal(ids.size, 3);
  assert.equal(first.emails[0].via, 'dashboard');
  assert.match(first.emails[0].sentAt.ist, /IST$/);
});

test('group separate emails use member CC by email or id and onlyMembers, and list skipped people', async () => {
  await McpUsage.deleteMany({});
  const ghost = await User.create({ email: 'ghost@x.com', firstName: 'Ghost', lastName: 'Gone' });
  const group = await makeGroup('Interns', [ada, bob, cat, ghost]);
  await User.deleteOne({ _id: ghost._id });

  const client = await connect(emmaGrant);
  const previewResult = await call(client, 'preview_group_email', {
    groupId: String(group._id),
    mode: 'separate',
    title: 'Hi {{firstName}}',
    body: 'Welcome **{{firstName}}**',
    memberCc: { [String(ada._id)]: ['lead@x.com'], 'bob@x.com': [String(lead._id)] },
    onlyMembers: [String(ada._id), 'bob@x.com', String(ghost._id)],
  });
  assert.ok(!previewResult.isError, text(previewResult));
  assert.ok(text(previewResult).endsWith(CONFIRM_LINE));
  assert.ok(text(previewResult).includes(String(ghost._id)));
  const preview = previewResult.structuredContent as Structured;
  assert.equal(preview.recipientCount, 2);
  assert.deepEqual(preview.skippedMembers, [String(ghost._id)]);
  assert.deepEqual(
    preview.recipients.map((entry: Structured) => [entry.email, entry.cc]),
    [['ada@x.com', ['lead@x.com']], ['bob@x.com', ['lead@x.com']]],
  );
  assert.equal(preview.sample.subject, 'Hi Ada');

  const beforeMails = mails.length;
  const sent = await ok(client, 'send_group_email', { confirmationToken: preview.confirmationToken });
  assert.equal(sent.mode, 'separate');
  assert.ok(sent.batchId);
  assert.equal(sent.sentNow, 2);
  assert.equal(sent.queued, 0);
  assert.equal(sent.failed, 0);
  assert.deepEqual(sent.skippedMembers, [String(ghost._id)]);
  await waitForMails(beforeMails + 2);
  const delivered = mails.slice(beforeMails);
  assert.deepEqual(delivered.map((mail) => mail.subject).sort(), ['Hi Ada', 'Hi Bob']);
  const adaMail = delivered.find((mail) => mail.subject === 'Hi Ada')!;
  assert.deepEqual([...adaMail.envelopeTo].sort(), ['ada@x.com', 'lead@x.com']);
  assert.match(header(adaMail.raw, 'Cc'), /lead@x\.com/);
  assert.equal(await quotaCount(emma), 1);

  const retry = await ok(client, 'send_group_email', { confirmationToken: preview.confirmationToken });
  assert.deepEqual(retry, sent);
  await settle();
  assert.equal(mails.length, beforeMails + 2);

  const history = await ok(client, 'list_sent_emails', { groupId: String(group._id) });
  assert.equal(history.emails[0].id, sent.batchId);
  assert.equal(history.emails[0].kind, 'separate');
  assert.equal(history.emails[0].via, 'ai');
  assert.equal(history.emails[0].sent, 2);
});

test('onlyMembers naming someone outside the group is refused with their name', async () => {
  const group = await makeGroup('Small', [ada]);
  const client = await connect(emmaGrant);
  const result = await call(client, 'preview_group_email', {
    groupId: String(group._id),
    mode: 'separate',
    title: 'Hi',
    body: 'Hello',
    onlyMembers: [String(ada._id), String(cat._id)],
  });
  assert.equal(result.isError, true);
  assert.equal(reasonOf(result), 'not_members');
  assert.match(text(result), /Cat Stevens/);
});

test('a combined BCC email hides the members and goes out once', async () => {
  await McpUsage.deleteMany({});
  const group = await makeGroup('Whole batch', [ada, bob, cat]);
  const client = await connect(emmaGrant);
  const preview = await ok(client, 'preview_group_email', {
    groupId: String(group._id),
    mode: 'combined',
    addressing: 'bcc',
    title: 'Office closed',
    body: 'The office is closed on Friday.',
  });
  assert.equal(preview.recipientCount, 3);
  assert.deepEqual(preview.sample.to.map((entry: Structured) => entry.email), ['hr@nks.test']);
  assert.deepEqual([...preview.sample.bcc].sort(), ['ada@x.com', 'bob@x.com', 'cat@x.com']);

  const beforeMails = mails.length;
  const sent = await ok(client, 'send_group_email', { confirmationToken: preview.confirmationToken });
  assert.equal(sent.mode, 'combined');
  assert.ok(sent.emailId);
  assert.equal(sent.sentNow, 1);
  await waitForMails(beforeMails + 1);
  assert.equal(mails.length, beforeMails + 1);
  const mail = mails[mails.length - 1];
  assert.deepEqual([...mail.envelopeTo].sort(), ['ada@x.com', 'bob@x.com', 'cat@x.com', 'hr@nks.test']);
  assert.ok(!header(mail.raw, 'To').includes('ada@x.com'));
  const stored = await ScheduledEmail.findById(sent.emailId).lean();
  assert.equal(stored?.createdVia, 'ai');
  assert.ok(stored?.contentMarkdown);
});

test('a member removed or added after the preview makes the send refuse with their names and send nothing', async () => {
  await McpUsage.deleteMany({});
  const group = await makeGroup('Changing', [ada, bob]);
  const client = await connect(emmaGrant);
  const args = { groupId: String(group._id), mode: 'separate', title: 'Update', body: 'An update.' };

  const removedPreview = await ok(client, 'preview_group_email', args);
  await UserGroup.updateOne({ _id: group._id }, { $pull: { members: bob._id } });
  const beforeMails = mails.length;
  const removed = await call(client, 'send_group_email', { confirmationToken: removedPreview.confirmationToken });
  assert.equal(removed.isError, true);
  assert.equal(reasonOf(removed), 'recipients_changed');
  assert.match(text(removed), /Bob Builder/);

  const addedPreview = await ok(client, 'preview_group_email', args);
  await UserGroup.updateOne({ _id: group._id }, { $push: { members: cat._id } });
  const added = await call(client, 'send_group_email', { confirmationToken: addedPreview.confirmationToken });
  assert.equal(added.isError, true);
  assert.equal(reasonOf(added), 'recipients_changed');
  assert.match(text(added), /Cat Stevens/);

  await settle();
  assert.equal(mails.length, beforeMails);
  assert.equal(await quotaCount(emma), 0);
  assert.equal(await ScheduledEmail.countDocuments({ userGroup: group._id }), 0);
});

test('a group send where one member is refused reports the normal counts, not an unknown outcome', async () => {
  await McpUsage.deleteMany({});
  const group = await makeGroup('Mixed', [ada, rex]);
  const client = await connect(emmaGrant);
  const preview = await ok(client, 'preview_group_email', {
    groupId: String(group._id),
    mode: 'separate',
    title: 'Mixed',
    body: 'Mixed delivery.',
  });
  const result = await call(client, 'send_group_email', { confirmationToken: preview.confirmationToken });
  assert.ok(!result.isError, text(result));
  const sent = result.structuredContent as Structured;
  assert.equal(sent.sentNow, 1);
  assert.equal(sent.sentNow + sent.queued + sent.failed, 2);
  assert.match(text(result), /about 5 minutes/);
});

test('a scheduled group email is shown in IST and can be cancelled by batch id', async () => {
  await McpUsage.deleteMany({});
  const group = await makeGroup('Later batch', [ada, bob]);
  const client = await connect(emmaGrant);
  const when = new Date(Date.now() + 5 * HOUR);
  when.setUTCSeconds(0, 0);
  const naive = await call(client, 'preview_group_email', {
    groupId: String(group._id),
    mode: 'separate',
    title: 'Later',
    body: 'Later',
    sendAt: '2027-01-05 10:00',
  });
  assert.equal(reasonOf(naive), 'send_at_timezone');
  const preview = await ok(client, 'preview_group_email', {
    groupId: String(group._id),
    mode: 'separate',
    title: 'Later',
    body: 'Later',
    sendAt: when.toISOString().replace('Z', '+00:00'),
  });
  assert.equal(preview.schedule.ist, formatIST(when));
  const sent = await ok(client, 'send_group_email', { confirmationToken: preview.confirmationToken });
  assert.equal(sent.scheduled, true);
  assert.equal(sent.scheduledAt.ist, formatIST(when));

  const listed = await ok(client, 'list_sent_emails', { groupId: String(group._id), status: 'scheduled' });
  assert.equal(listed.emails[0].id, sent.batchId);
  assert.equal(listed.emails[0].status, 'scheduled');

  const cancelled = await ok(client, 'cancel_scheduled_email', { batchId: sent.batchId });
  assert.equal(cancelled.cancelled, 2);
  const none = await ok(client, 'list_sent_emails', { groupId: String(group._id), status: 'scheduled' });
  assert.equal(none.emails.length, 0);
});

test('enable_replies explains a missing mailbox and recovers 2 of 3 from the Sent folder', async () => {
  await McpUsage.deleteMany({});
  const group = await makeGroup('Old batch', [ada, bob, cat]);
  const client = await connect(emmaGrant);
  const preview = await ok(client, 'preview_group_email', {
    groupId: String(group._id),
    mode: 'separate',
    title: 'Pre-onboarding, {{firstName}}',
    body: 'Hi',
  });
  const beforeMails = mails.length;
  const sent = await ok(client, 'send_group_email', { confirmationToken: preview.confirmationToken });
  await waitForMails(beforeMails + 3);
  const copies = mails.slice(beforeMails);
  await ScheduledEmail.updateMany({ batchId: sent.batchId }, { $unset: { messageId: 1 } });

  const unreachable = await call(client, 'enable_replies', { groupId: String(group._id), entryId: sent.batchId });
  assert.equal(unreachable.isError, true);
  assert.equal(reasonOf(unreachable), 'mailbox_unavailable');
  assert.match(text(unreachable), /Check that IMAP is enabled/);

  const messages = copies
    .filter((mail) => !mail.envelopeTo.includes('cat@x.com'))
    .map((mail) => ({
      raw: mail.raw.replace(/^Message-ID: .*$/im, `Message-ID: <${randomUUID()}@nksecurities.com>`),
      internaldate: new Date(),
    }));
  const mailbox = hoodiecrow({
    plugins: ['SPECIAL-USE'],
    storage: {
      INBOX: {},
      '': {
        separator: '/',
        folders: {
          '[Gmail]': {
            flags: ['\\Noselect'],
            folders: { 'All Mail': { 'special-use': '\\All' }, 'Sent Mail': { 'special-use': '\\Sent', messages } },
          },
        },
      },
    },
  });
  await new Promise<void>((resolve) => mailbox.listen(Number(process.env.IMAP_PORT), '127.0.0.1', resolve));
  try {
    const recovered = await ok(client, 'enable_replies', { groupId: String(group._id), entryId: sent.batchId });
    assert.equal(recovered.total, 3);
    assert.equal(recovered.recovered, 2);
    assert.equal(recovered.notFound, 1);
    assert.equal(recovered.mailbox, 'testuser');
  } finally {
    await new Promise<void>((resolve) => mailbox.close(() => resolve()));
  }

  const history = await ok(client, 'list_sent_emails', { groupId: String(group._id) });
  const entry = history.emails.find((item: Structured) => item.id === sent.batchId);
  assert.equal(entry.replyable, true);
  assert.equal(entry.missingThread, 1);

  const reply = await ok(client, 'preview_group_email', {
    groupId: String(group._id),
    mode: 'separate',
    title: 'Your documents',
    body: 'Please bring them.',
    replyToId: sent.batchId,
  });
  assert.equal(reply.threaded, 2);
  assert.equal(reply.unthreaded, 1);
});

test('prompts follow the caller\'s tools', async () => {
  const emailer = await connect(emmaGrant);
  const names = (await emailer.listPrompts()).prompts.map((prompt) => prompt.name).sort();
  assert.deepEqual(names, ['email_group', 'reply_to_group_email']);

  const full = await connect(olgaGrant);
  const all = (await full.listPrompts()).prompts.map((prompt) => prompt.name).sort();
  assert.deepEqual(all, ['email_group', 'onboarding_status_report', 'pending_onboardings_report', 'reply_to_group_email']);

  const groupId = String(new Types.ObjectId());
  const prompt = await emailer.getPrompt({ name: 'email_group', arguments: { groupId } });
  assert.equal(prompt.messages.length, 1);
  assert.equal(prompt.messages[0].role, 'user');
  const body = prompt.messages[0].content.type === 'text' ? prompt.messages[0].content.text : '';
  assert.ok(body.includes(groupId));
  assert.match(body, /preview_group_email/);
  assert.match(body, /confirm/i);

  const report = await full.getPrompt({ name: 'onboarding_status_report', arguments: { department: 'tech' } });
  const reportText = report.messages[0].content.type === 'text' ? report.messages[0].content.text : '';
  assert.match(reportText, /list_onboardings/);
  assert.match(reportText, /tech/);

  const pending = await full.getPrompt({ name: 'pending_onboardings_report', arguments: {} });
  const pendingText = pending.messages[0].content.type === 'text' ? pending.messages[0].content.text : '';
  assert.match(pendingText, /reminderCount/);
  assert.match(pendingText, /lastReminderAt/);
  assert.match(pendingText, /9:30 AM IST/);
  assert.match(pendingText, /Remind/);
  assert.doesNotMatch(pendingText, /preview_onboarding_reminder|send_onboarding_reminder/);

  const readOnly = await connect(emmaGrant, ['admin.read']);
  const readable = await readOnly.listPrompts().then((r) => r.prompts.map((p) => p.name)).catch(() => []);
  assert.deepEqual(readable, []);
});

test('a scheduled email can be changed through a preview and a confirmation, with only the given fields changing', async () => {
  await RateLimitHit.deleteMany({});
  await McpUsage.deleteMany({});
  const client = await connect(emmaGrant);
  const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
  assert.equal(tools.get('update_scheduled_email')?.annotations?.destructiveHint, true);
  assert.match(String(tools.get('preview_scheduled_email_update')?.description), /not_editable/);
  const readOnly = await connect(emmaGrant, ['admin.read']);
  assert.ok(!(await readOnly.listTools()).tools.some((tool) => tool.name === 'preview_scheduled_email_update'));

  const when = new Date(Date.now() + 4 * HOUR);
  when.setUTCSeconds(0, 0);
  const preview = await ok(client, 'preview_email_to_user', {
    userId: String(bob._id),
    title: 'Planning {{firstName}}',
    body: 'Original plan',
    cc: ['lead@x.com'],
    sendAt: when.toISOString(),
  });
  const sent = await ok(client, 'send_email_to_user', { confirmationToken: preview.confirmationToken });
  assert.equal(sent.status, 'scheduled');

  const moved = new Date(Date.now() + 6 * HOUR);
  moved.setUTCSeconds(0, 0);
  const changes = await ok(client, 'preview_scheduled_email_update', {
    emailId: sent.emailId,
    email: 'bob@x.com',
    body: 'New plan for **{{firstName}}**',
    sendAt: moved.toISOString(),
  });
  assert.equal(changes.kind, 'user');
  assert.equal(changes.emailId, sent.emailId);
  assert.equal(changes.preview.subject, 'Planning Bob');
  assert.ok(changes.preview.html.includes('<strong>Bob</strong>'));
  assert.deepEqual(changes.recipients.cc, ['lead@x.com']);
  assert.equal(changes.schedule.ist, formatIST(moved));
  assert.equal((await ScheduledEmail.findById(sent.emailId).lean())?.contentMarkdown, 'Original plan');

  await AuditLog.deleteMany({ action: AuditAction.ScheduledEmailUpdated });
  const saved = await ok(client, 'update_scheduled_email', { confirmationToken: changes.confirmationToken });
  assert.equal(saved.updated, 1);
  assert.equal(saved.scheduledAt.ist, formatIST(moved));
  const record = await ScheduledEmail.findById(sent.emailId).lean();
  assert.equal(record?.status, ScheduledEmailStatus.Pending);
  assert.equal(record?.title, 'Planning Bob');
  assert.equal(record?.contentMarkdown, 'New plan for **Bob**');
  assert.deepEqual(record?.cc, ['lead@x.com']);
  assert.equal(record?.scheduledAt.toISOString(), moved.toISOString());
  assert.equal(await quotaCount(emma), 1);

  const audit = await AuditLog.find({ action: AuditAction.ScheduledEmailUpdated }).lean();
  assert.equal(audit.length, 1);
  assert.equal(audit[0].meta?.via, 'ai');
  assert.ok(!JSON.stringify(audit[0]).includes('New plan'), JSON.stringify(audit[0]));

  const retry = await ok(client, 'update_scheduled_email', { confirmationToken: changes.confirmationToken });
  assert.deepEqual(retry, saved);
  assert.equal(await AuditLog.countDocuments({ action: AuditAction.ScheduledEmailUpdated }), 1);

  const wrongAddressing = await call(client, 'preview_scheduled_email_update', { emailId: sent.emailId, userId: String(bob._id), addressing: 'bcc' });
  assert.equal(reasonOf(wrongAddressing), 'invalid_input');

  const foreign = await AdminAttachment.create({ uploadedBy: emma._id, originalName: 'dash.pdf', mimeType: 'application/pdf', sizeBytes: 10, path: 'x/dash.pdf' });
  const notAllowed = await call(client, 'preview_scheduled_email_update', {
    emailId: sent.emailId,
    userId: String(bob._id),
    attachmentIds: [String(foreign._id)],
  });
  assert.equal(reasonOf(notAllowed), 'attachment_not_allowed');

  const past = await call(client, 'preview_scheduled_email_update', {
    emailId: sent.emailId,
    userId: String(bob._id),
    sendAt: new Date(Date.now() - HOUR).toISOString(),
  });
  assert.equal(past.isError, true);

  const late = await ok(client, 'preview_scheduled_email_update', { emailId: sent.emailId, userId: String(bob._id), title: 'Too late' });
  await ScheduledEmail.updateOne({ _id: sent.emailId }, { $set: { lockedUntil: new Date(Date.now() + 60_000) } });
  const refused = await call(client, 'update_scheduled_email', { confirmationToken: late.confirmationToken });
  assert.equal(refused.isError, true);
  assert.equal(reasonOf(refused), 'not_editable');
  assert.equal((await ScheduledEmail.findById(sent.emailId).lean())?.title, 'Planning Bob');

  await ScheduledEmail.updateOne({ _id: sent.emailId }, { $set: { status: ScheduledEmailStatus.Sent }, $unset: { lockedUntil: 1 } });
  const afterSend = await call(client, 'preview_scheduled_email_update', { emailId: sent.emailId, userId: String(bob._id), title: 'Later' });
  assert.equal(reasonOf(afterSend), 'not_editable');
});

test('a scheduled batch is changed for everyone still waiting and stays personalised', async () => {
  await RateLimitHit.deleteMany({});
  await McpUsage.deleteMany({});
  const group = await makeGroup('Edit batch', [ada, cat]);
  const client = await connect(emmaGrant);
  const when = new Date(Date.now() + 5 * HOUR);
  when.setUTCSeconds(0, 0);
  const preview = await ok(client, 'preview_group_email', {
    groupId: String(group._id),
    mode: 'separate',
    title: 'Hi {{firstName}}',
    body: 'Old text',
    sendAt: when.toISOString(),
  });
  const sent = await ok(client, 'send_group_email', { confirmationToken: preview.confirmationToken });

  const changes = await ok(client, 'preview_scheduled_email_update', { batchId: sent.batchId, body: 'New text for {{firstName}}' });
  assert.equal(changes.kind, 'batch');
  assert.equal(changes.recipientCount, 2);
  assert.equal(changes.schedule.iso, when.toISOString());
  const saved = await ok(client, 'update_scheduled_email', { confirmationToken: changes.confirmationToken });
  assert.equal(saved.updated, 2);
  assert.equal(saved.batchId, sent.batchId);
  const copies = await ScheduledEmail.find({ batchId: sent.batchId }).lean();
  assert.deepEqual(copies.map((copy) => copy.contentMarkdown).sort(), ['New text for Ada', 'New text for Cat']);
  assert.deepEqual(copies.map((copy) => copy.title).sort(), ['Hi Ada', 'Hi Cat']);
});
