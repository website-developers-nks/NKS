import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { Server } from 'node:http';
import { Types } from 'mongoose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { startTestDb } from '../helpers/db';
import { startTestSmtp, CapturedMail } from '../helpers/smtp';
import { User, IUser } from '../../src/db/models/user.model';
import { Permission, PermissionGroup } from '../../src/db/models/permission-group.model';
import { UserGroup } from '../../src/db/models/user-group.model';
import {
  OnboardingAuth,
  Company,
  Department,
  EmploymentType,
  OfficeLocation,
} from '../../src/db/models/onboarding-auth.model';
import { OnboardingData } from '../../src/db/models/onboarding-data.model';
import { Notification } from '../../src/db/models/notification.model';
import { EmailLog, EmailLogStatus } from '../../src/db/models/email-log.model';
import { McpClient } from '../../src/db/models/mcp-client.model';
import { McpGrant, IMcpGrant } from '../../src/db/models/mcp-grant.model';
import { McpToken } from '../../src/db/models/mcp-token.model';
import { McpUsage } from '../../src/db/models/mcp-usage.model';
import { McpConfirmation } from '../../src/db/models/mcp-confirmation.model';
import { RateLimitHit } from '../../src/db/models/rate-limit-hit.model';
import { AuditLog, AuditAction, AuditCategory } from '../../src/db/models/audit-log.model';
import { getMcpConfig } from '../../src/mcp/config';
import { issueTokens } from '../../src/mcp/auth/provider';
import { setMcpLogger } from '../../src/mcp/log';
import { sha256 } from '../../src/mcp/auth/secrets';

const PUBLIC_BASE = 'https://admin.example.com';
const DAY = 24 * 60 * 60 * 1000;
const SENTINEL = 'SENTINEL-ANSWER-7731';
const PLACEHOLDER = '[personal onboarding link]';
const CONFIRM_LINE = 'Show this preview to the user and send only after they confirm.';
const NEW_TOOLS = [
  'list_onboardings',
  'get_onboarding_progress',
  'preview_onboarding_invite',
  'send_onboarding_invite',
  'preview_onboarding_reminder',
  'send_onboarding_reminder',
  'list_notifications',
  'mark_notifications_read',
  'search_audit_logs',
];

let stopDb: () => Promise<void>;
let stopSmtp: () => Promise<void>;
let mails: CapturedMail[];
let server: Server;
let base: string;
let olga: IUser;
let vera: IUser;
let bob: IUser;
let cara: IUser;
let dan: IUser;
let rex: IUser;
let olgaGrant: IMcpGrant;
let veraGrant: IMcpGrant;
const openClients: Client[] = [];
const allKeys: string[] = [];

type Structured = Record<string, any>;

async function connect(grant: IMcpGrant, scopes: string[]): Promise<Client> {
  const tokens = await issueTokens(grant, scopes, undefined, { config: getMcpConfig() });
  const client = new Client({ name: 'tools-onboarding-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
  });
  await client.connect(transport);
  openClients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const json = JSON.stringify(result);
  assert.ok(!json.includes('onboardingKey'), `${name} leaked the word onboardingKey`);
  for (const key of allKeys) assert.ok(!json.includes(key), `${name} leaked an onboarding key`);
  assert.ok(!json.includes('verify-onboarding'), `${name} leaked an onboarding url`);
  return result;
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

async function seedAuth(user: IUser, extra: Record<string, unknown> = {}) {
  const key = `key-${new Types.ObjectId()}-${Math.random().toString(36).slice(2)}`;
  allKeys.push(key);
  return OnboardingAuth.create({
    onboardingKey: key,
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

async function setCreatedAt(id: unknown, iso: string) {
  await OnboardingAuth.collection.updateOne({ _id: id as Types.ObjectId }, { $set: { createdAt: new Date(iso) } });
}

const inviteArgs = (user: IUser, extra: Record<string, unknown> = {}) => ({
  userId: String(user._id),
  company: Company.NKSR,
  location: OfficeLocation.Gurugram,
  department: Department.Business,
  employmentType: EmploymentType.Intern,
  expirationDate: new Date(Date.now() + 10 * DAY).toISOString(),
  title: 'Summer internship',
  extraContent: 'Bring **your laptop**',
  ...extra,
});

function sendKey(admin: IUser): string {
  return `sends:${String(admin._id)}:${new Date().toISOString().slice(0, 13)}`;
}

async function rememberKeys(userId: unknown) {
  const auths = await OnboardingAuth.find({ user: userId }, { onboardingKey: 1 }).lean();
  for (const auth of auths) if (!allKeys.includes(auth.onboardingKey)) allKeys.push(auth.onboardingKey);
}

before(async () => {
  setMcpLogger(() => undefined);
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
    OnboardingAuth.init(),
    OnboardingData.init(),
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
    name: 'AI onboarding',
    permissions: [
      Permission.UseAiConnector,
      Permission.ManageOnboardings,
      Permission.ViewOnboardingList,
      Permission.ViewNotifications,
      Permission.ViewAuditLogs,
    ],
  });
  const viewers = await PermissionGroup.create({
    name: 'AI onboarding viewers',
    permissions: [Permission.UseAiConnector, Permission.ViewOnboardingList],
  });

  olga = await User.create({ email: 'olga@x.com', firstName: 'Olga', lastName: 'Ops', isAdmin: true, permissionGroup: full._id });
  vera = await User.create({ email: 'vera@x.com', firstName: 'Vera', lastName: 'Viewer', isAdmin: true, permissionGroup: viewers._id });
  bob = await User.create({ email: 'bob@x.com', firstName: 'Bob', lastName: 'Builder' });
  cara = await User.create({ email: 'cara@x.com', firstName: 'Cara', lastName: 'Carter' });
  dan = await User.create({ email: 'dan@x.com', firstName: 'Dan', lastName: 'Brown' });
  rex = await User.create({ email: 'rex@x.com', firstName: 'Rex', lastName: 'Rejected' });

  olgaGrant = await McpGrant.create({ admin: olga._id, clientId: 'client-olga', clientName: 'Claude', scopes: ['admin.read', 'admin.write'] });
  veraGrant = await McpGrant.create({ admin: vera._id, clientId: 'client-vera', clientName: 'ChatGPT', scopes: ['admin.read', 'admin.write'] });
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

test('the onboarding, notification and audit tools are listed with the right annotations', async () => {
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
  for (const name of NEW_TOOLS) assert.ok(tools.has(name), `${name} missing`);
  for (const name of ['send_onboarding_invite', 'send_onboarding_reminder']) {
    assert.deepEqual(tools.get(name)?.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    const description = String(tools.get(name)?.description);
    assert.match(description, /preview/i);
    assert.match(description, /confirmation_in_progress/);
    assert.match(description, /outcome_unknown/);
    if (name === 'send_onboarding_invite') {
      assert.match(description, /invite_rolled_back/);
      assert.doesNotMatch(description, /if nothing is there/);
    }
    assert.match(description, /reason timeout, call this same send tool again with the same confirmationToken/);
    assert.match(description, /Never run the preview again after a timeout/);
  }
  assert.equal(tools.get('list_onboardings')?.annotations?.readOnlyHint, true);
  assert.match(String(tools.get('list_onboardings')?.description), /IST/);

  const viewer = await connect(veraGrant, ['admin.read', 'admin.write']);
  const visible = (await viewer.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(visible, ['get_onboarding_progress', 'list_onboardings', 'whoami']);
});

test('list_onboardings filters pending not started and counts filled fields without the key', async () => {
  const notStarted = await seedAuth(bob);
  const started = await seedAuth(cara, { lastActivityAt: new Date() });
  await seedAuth(dan, { completed: true, lastActivityAt: new Date() });
  await seedAuth(dan, { expirationDate: new Date(Date.now() - DAY) });

  const client = await connect(olgaGrant, ['admin.read']);
  const result = await ok(client, 'list_onboardings', { status: 'pending', started: false });
  const ids = result.onboardings.map((item: Structured) => item.id);
  assert.ok(ids.includes(String(notStarted._id)));
  assert.ok(!ids.includes(String(started._id)));
  for (const item of result.onboardings) {
    assert.equal(item.status, 'pending');
    assert.equal(item.started, false);
  }
  const item = result.onboardings.find((entry: Structured) => entry.id === String(notStarted._id));
  assert.deepEqual(item.person, { id: String(bob._id), name: 'Bob Builder', email: 'bob@x.com' });
  assert.equal(item.filledFields, 0);
  assert.match(item.createdAt.iso, /Z$/);
  assert.match(item.createdAt.ist, /IST$/);
  assert.match(item.expiresAt.ist, /IST$/);
  assert.equal(typeof result.total, 'number');

  const startedOnly = await ok(client, 'list_onboardings', { status: 'pending', started: true });
  assert.ok(startedOnly.onboardings.some((entry: Structured) => entry.id === String(started._id)));
  assert.ok(startedOnly.onboardings.every((entry: Structured) => entry.started === true));
});

test('list_onboardings date-only bounds cover whole IST days', async () => {
  const lateOn20 = await seedAuth(bob, { department: Department.Business, location: OfficeLocation.Dubai });
  await setCreatedAt(lateOn20._id, '2026-12-20T23:00:00+05:30');
  const earlyOn21 = await seedAuth(cara, { department: Department.Business, location: OfficeLocation.Dubai });
  await setCreatedAt(earlyOn21._id, '2026-12-21T00:30:00+05:30');

  const client = await connect(olgaGrant, ['admin.read']);
  const ids = async (args: Record<string, unknown>) =>
    (await ok(client, 'list_onboardings', { location: OfficeLocation.Dubai, ...args })).onboardings.map((e: Structured) => e.id);

  assert.deepEqual(await ids({ createdBefore: '2026-12-20' }), [String(lateOn20._id)]);
  assert.deepEqual(await ids({ createdAfter: '2026-12-21' }), [String(earlyOn21._id)]);
  assert.deepEqual(await ids({ createdAfter: '2026-12-20', createdBefore: '2026-12-20' }), [String(lateOn20._id)]);
  assert.deepEqual(await ids({ createdBefore: '2026-12-19' }), []);
  assert.deepEqual(
    (await ids({ createdAfter: '2026-12-20', createdBefore: '2026-12-21' })).sort(),
    [String(lateOn20._id), String(earlyOn21._id)].sort(),
  );
  assert.deepEqual(await ids({ createdBefore: '2026-12-20T18:00:00Z' }), [String(lateOn20._id)]);

  const bad = await call(client, 'list_onboardings', { createdBefore: '2026-12-20T10:00' });
  assert.equal(bad.isError, true);
});

test('get_onboarding_progress returns labels and never an answer', async () => {
  const auth = await seedAuth(dan, {
    lastActivityAt: new Date(),
    reminderCount: 3,
    extraFields: [
      { key: 'shoe', label: 'Shoe size', type: 'text', required: false },
      { key: 'pet', label: 'Pet name', type: 'text', required: true },
    ],
  });
  await OnboardingData.create({
    userId: dan._id,
    onboardingAuthId: auth._id,
    fullName: SENTINEL,
    mobile: SENTINEL,
    extraFields: { shoe: SENTINEL },
  });

  const client = await connect(olgaGrant, ['admin.read']);
  const result = await call(client, 'get_onboarding_progress', { onboardingId: String(auth._id) });
  assert.ok(!result.isError, text(result));
  assert.ok(!JSON.stringify(result).includes(SENTINEL));
  const progress = result.structuredContent as Structured;
  assert.equal(progress.id, String(auth._id));
  assert.ok(progress.filled.includes('Full name'));
  assert.ok(progress.filled.includes('Shoe size'));
  assert.deepEqual(progress.missing, ['Pet name']);
  assert.equal(progress.remindersSent, 3);
  assert.equal(progress.started, true);
  assert.match(progress.lastActivityAt.ist, /IST$/);
  assert.equal(progress.person.email, 'dan@x.com');

  const missing = await call(client, 'get_onboarding_progress', { onboardingId: String(new Types.ObjectId()) });
  assert.equal(missing.isError, true);
  assert.equal(text(missing), 'Onboarding not found.');
});

test('invite preview shows the placeholder, send delivers the real link once, and a retry returns the same result', async () => {
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const beforeAuths = await OnboardingAuth.countDocuments({ user: bob._id });

  const previewResult = await call(client, 'preview_onboarding_invite', inviteArgs(bob, { userId: undefined, email: 'BOB@x.com' }));
  assert.ok(!previewResult.isError, text(previewResult));
  assert.ok(text(previewResult).endsWith(CONFIRM_LINE), text(previewResult));
  const preview = previewResult.structuredContent as Structured;
  assert.equal(preview.preview.subject, 'Bob Builder | Summer internship');
  assert.ok(preview.preview.html.includes(PLACEHOLDER), preview.preview.html);
  assert.ok(text(previewResult).includes(PLACEHOLDER));
  assert.ok(preview.preview.text.includes('Bring your laptop'));
  assert.ok(preview.preview.html.includes('<strong>your laptop</strong>'));
  assert.deepEqual(preview.recipients.to, [{ name: 'Bob Builder', email: 'bob@x.com' }]);
  assert.match(preview.confirmationToken, /^nksc_/);
  assert.match(preview.expiresAt.ist, /IST$/);
  assert.equal(await OnboardingAuth.countDocuments({ user: bob._id }), beforeAuths);

  const stored = await McpConfirmation.findOne({ tokenHash: sha256(preview.confirmationToken) }).lean();
  assert.equal(stored?.tool, 'send_onboarding_invite');
  assert.equal(typeof (stored?.input as Structured).invite.expirationDate, 'string');

  const beforeMails = mails.length;
  const sendResult = await call(client, 'send_onboarding_invite', { confirmationToken: preview.confirmationToken });
  assert.ok(!sendResult.isError, text(sendResult));
  const sent = sendResult.structuredContent as Structured;
  assert.equal(sent.sent, true);
  assert.ok(Types.ObjectId.isValid(sent.onboardingId));
  await waitForMails(beforeMails + 1);
  assert.equal(mails.length, beforeMails + 1);

  const auth = await OnboardingAuth.findById(sent.onboardingId).lean();
  assert.ok(auth);
  allKeys.push(auth.onboardingKey);
  const mail = mails[mails.length - 1];
  assert.ok(mail.raw.includes(auth.onboardingKey));
  assert.ok(!mail.raw.includes(PLACEHOLDER));
  assert.equal(auth.extraContent, 'Bring **your laptop**');

  const log = await EmailLog.findOne({ type: 'onboarding-invite', onboardingAuth: auth._id }).lean();
  assert.equal(log?.via, 'ai');
  assert.equal(log?.mcpClientName, 'Claude');

  const retry = await call(client, 'send_onboarding_invite', { confirmationToken: preview.confirmationToken });
  assert.ok(!retry.isError, text(retry));
  assert.deepEqual(retry.structuredContent, sendResult.structuredContent);
  await settle();
  assert.equal(mails.length, beforeMails + 1);
  assert.equal(await OnboardingAuth.countDocuments({ user: bob._id }), beforeAuths + 1);

  const ai = await AuditLog.findOne({ action: AuditAction.OnboardingCreated, targetId: sent.onboardingId }).lean();
  assert.equal(ai?.meta?.via, 'ai');
});

test('empty extraContent is treated as absent and does not break the preview', async () => {
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const preview = await ok(client, 'preview_onboarding_invite', inviteArgs(cara, { extraContent: '', title: undefined }));
  assert.equal(preview.preview.subject, 'Cara Carter | Complete your onboarding - NK Securities Research');
});

test('invite preview lists what it will not include, and the description says to ask first', async () => {
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const description = String((await client.listTools()).tools.find((tool) => tool.name === 'preview_onboarding_invite')?.description);
  assert.match(description, /ask the user about the optional items/);
  assert.match(description, /extra message, custom subject, CC, BCC/);
  assert.match(description, /read out notIncluded and ask the user to confirm/);

  const dashboardOnly = [
    'No documents or attachments (attach them in the dashboard if needed)',
    'No custom questions (set them up in the dashboard if needed)',
    'No Google Sheet or Drive sync (set it up in the dashboard if needed)',
  ];
  const minimalResult = await call(client, 'preview_onboarding_invite', inviteArgs(cara, { extraContent: undefined, title: undefined }));
  assert.ok(!minimalResult.isError, text(minimalResult));
  const minimal = minimalResult.structuredContent as Structured;
  assert.deepEqual(minimal.notIncluded, [
    ...dashboardOnly,
    'No extra message',
    'Default subject: Cara Carter | Complete your onboarding - NK Securities Research',
    'No CC',
    'No BCC',
  ]);
  assert.ok(text(minimalResult).includes('Not included (point these out and ask the user to confirm this is fine):'));
  assert.ok(text(minimalResult).includes('- No documents or attachments (attach them in the dashboard if needed)'));
  assert.ok(text(minimalResult).endsWith(CONFIRM_LINE));

  const full = await ok(client, 'preview_onboarding_invite', inviteArgs(cara, { cc: ['hr@x.com'], bcc: ['audit@x.com'] }));
  assert.deepEqual(full.notIncluded, dashboardOnly);
});

test('the 21st send in an hour is refused with send_quota and the token stays usable', async () => {
  await McpUsage.deleteMany({});
  await McpUsage.create({ key: sendKey(olga), count: 19, expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000) });

  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const first = await seedAuth(cara, { inviteMessageId: '<invite-cara@nks.test>', inviteSubject: 'Cara Carter | Join us' });
  const second = await seedAuth(dan);

  const firstPreview = await call(client, 'preview_onboarding_reminder', { onboardingId: String(first._id) });
  assert.ok(!firstPreview.isError, text(firstPreview));
  assert.ok(text(firstPreview).endsWith(CONFIRM_LINE));
  const firstToken = (firstPreview.structuredContent as Structured).confirmationToken;
  assert.equal((firstPreview.structuredContent as Structured).preview.subject, 'Re: Cara Carter | Join us');
  assert.ok((firstPreview.structuredContent as Structured).preview.html.includes(PLACEHOLDER));
  assert.ok(text(firstPreview).includes(PLACEHOLDER));

  const beforeMails = mails.length;
  const twentieth = await call(client, 'send_onboarding_reminder', { confirmationToken: firstToken });
  assert.ok(!twentieth.isError, text(twentieth));
  assert.equal((twentieth.structuredContent as Structured).sent, true);
  assert.equal((twentieth.structuredContent as Structured).remindersSent, 1);
  await waitForMails(beforeMails + 1);
  assert.ok(mails[mails.length - 1].raw.includes(first.onboardingKey));

  const secondToken = (await ok(client, 'preview_onboarding_reminder', { onboardingId: String(second._id) })).confirmationToken;
  const refused = await call(client, 'send_onboarding_reminder', { confirmationToken: secondToken });
  assert.equal(refused.isError, true);
  assert.equal(reasonOf(refused), 'send_quota');
  await settle();
  assert.equal(mails.length, beforeMails + 1);
  const pending = await McpConfirmation.findOne({ tokenHash: sha256(secondToken) }).lean();
  assert.equal(pending?.usedAt, undefined);

  await McpUsage.deleteMany({});
  const later = await call(client, 'send_onboarding_reminder', { confirmationToken: secondToken });
  assert.ok(!later.isError, text(later));
  await waitForMails(beforeMails + 2);
  assert.equal(mails.length, beforeMails + 2);
});

test('reminder preview on a completed onboarding fails with the dashboard message', async () => {
  const done = await seedAuth(bob, { completed: true });
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  await AuditLog.deleteMany({});
  const result = await call(client, 'preview_onboarding_reminder', { onboardingId: String(done._id) });
  assert.equal(result.isError, true);
  assert.equal(text(result), 'That onboarding is already complete.');
  const entries = await AuditLog.find({ action: AuditAction.AiToolCalled }).lean();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].meta?.tool, 'preview_onboarding_reminder');
  assert.equal(entries[0].meta?.outcome, 'failure');
  assert.deepEqual(Object.keys(entries[0].meta ?? {}).sort(), ['clientName', 'durationMs', 'grantId', 'outcome', 'reason', 'tool', 'via']);

  await AuditLog.deleteMany({});
  const invite = await call(client, 'preview_onboarding_invite', inviteArgs(bob, { extraContent: 'SecretExtra55', expirationDate: '2020-01-01' }));
  assert.equal(invite.isError, true);
  const inviteEntries = await AuditLog.find({ action: AuditAction.AiToolCalled }).lean();
  assert.equal(inviteEntries.length, 1);
  assert.equal(inviteEntries[0].meta?.tool, 'preview_onboarding_invite');
  assert.equal(inviteEntries[0].meta?.outcome, 'failure');
  assert.ok(!JSON.stringify(inviteEntries[0]).includes('SecretExtra55'));
  assert.ok(!JSON.stringify(inviteEntries[0]).includes('2020-01-01'));
});

test('a validation failure at send time keeps the token retryable and creates nothing', async () => {
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const ghost = await User.create({ email: 'ghost@x.com', firstName: 'Ghost', lastName: 'User' });
  const token = (await ok(client, 'preview_onboarding_invite', inviteArgs(ghost))).confirmationToken;
  await User.deleteOne({ _id: ghost._id });

  await McpUsage.deleteMany({});
  await McpUsage.create({ key: sendKey(olga), count: 5, expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000) });
  const result = await call(client, 'send_onboarding_invite', { confirmationToken: token });
  assert.equal(result.isError, true);
  assert.equal(text(result), 'User not found.');
  const again = await call(client, 'send_onboarding_invite', { confirmationToken: token });
  assert.equal(again.isError, true);
  assert.equal(text(again), 'User not found.');
  assert.equal((await McpUsage.findOne({ key: sendKey(olga) }).lean())?.count, 5);
  const record = await McpConfirmation.findOne({ tokenHash: sha256(token) }).lean();
  assert.equal(record?.usedAt, undefined);
  assert.equal(record?.sentAt, undefined);
  assert.equal(await OnboardingAuth.countDocuments({ user: ghost._id }), 0);
});

test('an invite the mail server refuses is rolled back and reported as invite_rolled_back, also on retry', async () => {
  await McpUsage.deleteMany({});
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const token = (await ok(client, 'preview_onboarding_invite', inviteArgs(rex))).confirmationToken;
  const beforeMails = mails.length;

  const result = await call(client, 'send_onboarding_invite', { confirmationToken: token });
  await rememberKeys(rex._id);
  assert.equal(result.isError, true);
  assert.equal(reasonOf(result), 'invite_rolled_back');
  assert.equal(text(result), 'The invite email could not be sent, so no onboarding was created. You can preview again.');
  assert.equal(await OnboardingAuth.countDocuments({ user: rex._id }), 0);
  assert.equal(await EmailLog.countDocuments({ type: 'onboarding-invite', user: rex._id, status: EmailLogStatus.Failed }), 1);
  const notice = await Notification.findOne({ type: 'invite_failed', user: rex._id }).lean();
  assert.ok(notice);
  const record = await McpConfirmation.findOne({ tokenHash: sha256(token) }).lean();
  assert.ok(record?.usedAt);
  assert.ok(record?.result);

  const retry = await call(client, 'send_onboarding_invite', { confirmationToken: token });
  assert.equal(retry.isError, true);
  assert.equal(reasonOf(retry), 'invite_rolled_back');
  assert.equal(text(retry), text(result));
  await settle();
  assert.equal(mails.length, beforeMails);
  assert.equal(await EmailLog.countDocuments({ type: 'onboarding-invite', user: rex._id }), 1);

  const fresh = await ok(client, 'preview_onboarding_invite', inviteArgs(rex));
  assert.ok(fresh.confirmationToken);
  assert.notEqual(fresh.confirmationToken, token);
  const second = await call(client, 'send_onboarding_invite', { confirmationToken: fresh.confirmationToken });
  assert.equal(reasonOf(second), 'invite_rolled_back');
  assert.equal(await EmailLog.countDocuments({ type: 'onboarding-invite', user: rex._id }), 2);
});

test('the REST invite failure keeps its message and has no reason', async () => {
  const { InviteNotSentError } = await import('../../src/services/admin/onboarding.service');
  for (const rolledBack of [true, false]) {
    const err = new InviteNotSentError(rolledBack);
    assert.equal(err.status, 502);
    assert.equal(err.reason, undefined);
    assert.equal(err.extra, undefined);
    assert.equal(err.message, 'The invite email could not be sent, so the onboarding was not created. Please try again.');
  }
});

test('an invite whose rollback also fails stays outcome_unknown', async () => {
  await McpUsage.deleteMany({});
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const token = (await ok(client, 'preview_onboarding_invite', inviteArgs(rex))).confirmationToken;
  const original = OnboardingAuth.deleteOne;
  (OnboardingAuth as unknown as { deleteOne: () => Promise<never> }).deleteOne = () => Promise.reject(new Error('db down'));
  try {
    const result = await call(client, 'send_onboarding_invite', { confirmationToken: token });
    assert.equal(reasonOf(result), 'outcome_unknown');
    const retry = await call(client, 'send_onboarding_invite', { confirmationToken: token });
    assert.equal(reasonOf(retry), 'outcome_unknown');
  } finally {
    OnboardingAuth.deleteOne = original;
    await rememberKeys(rex._id);
    await OnboardingAuth.deleteMany({ user: rex._id });
  }
});

test('list_notifications caps long messages and mark_notifications_read needs 1 to 100 ids', async () => {
  await Notification.deleteMany({});
  const long = await Notification.create({
    type: 'invite_failed',
    severity: 'error',
    title: 'Onboarding invite could not be sent',
    message: `Google said: ${'x'.repeat(2000)}`,
    user: bob._id,
  });
  const short = await Notification.create({ type: 'drive_sync_failed', title: 'Drive sync failed', message: 'short', read: true });

  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const listed = await ok(client, 'list_notifications', {});
  assert.equal(listed.notifications.length, 2);
  const longOut = listed.notifications.find((n: Structured) => n.id === String(long._id));
  assert.ok(longOut.message.length <= 500, String(longOut.message.length));
  assert.ok(longOut.message.startsWith('Google said: xxx'));
  assert.equal(longOut.read, false);
  assert.match(longOut.createdAt.ist, /IST$/);
  assert.deepEqual(longOut.person, { name: 'Bob Builder', email: 'bob@x.com' });
  assert.equal(listed.unread, 1);

  const unread = await ok(client, 'list_notifications', { unreadOnly: true });
  assert.deepEqual(unread.notifications.map((n: Structured) => n.id), [String(long._id)]);

  const empty = await call(client, 'mark_notifications_read', { ids: [] });
  assert.equal(empty.isError, true);
  const tooMany = await call(client, 'mark_notifications_read', {
    ids: Array.from({ length: 101 }, () => String(new Types.ObjectId())),
  });
  assert.equal(tooMany.isError, true);
  const missing = await call(client, 'mark_notifications_read', {});
  assert.equal(missing.isError, true);

  const marked = await ok(client, 'mark_notifications_read', { ids: [String(long._id), String(short._id)] });
  assert.equal(marked.count, 1);
  assert.equal(marked.unread, 0);
  assert.equal(await Notification.countDocuments({ read: false }), 0);
});

test('search_audit_logs filters by viaAi, target and IST days and pages with a cursor', async () => {
  await AuditLog.deleteMany({});
  const target = String(new Types.ObjectId());
  const made = [];
  for (let i = 0; i < 3; i++) {
    made.push(
      await AuditLog.create({
        action: AuditAction.OnboardingReminded,
        category: AuditCategory.Onboarding,
        outcome: 'success',
        actorEmail: 'olga@x.com',
        actorLabel: 'Olga Ops (via Claude)',
        targetType: 'onboarding',
        targetId: target,
        targetLabel: 'bob@x.com',
        meta: { via: 'ai' },
      }),
    );
  }
  const human = await AuditLog.create({
    action: AuditAction.OnboardingCreated,
    category: AuditCategory.Onboarding,
    outcome: 'success',
    actorEmail: 'olga@x.com',
    actorLabel: 'Olga Ops',
    targetType: 'onboarding',
    targetId: String(new Types.ObjectId()),
    targetLabel: 'cara@x.com',
    ip: '10.0.0.1',
  });
  await AuditLog.collection.updateOne({ _id: human._id }, { $set: { createdAt: new Date('2026-12-20T23:30:00+05:30') } });

  const client = await connect(olgaGrant, ['admin.read']);
  const ai = await ok(client, 'search_audit_logs', { viaAi: true, targetId: target, limit: 2 });
  assert.equal(ai.entries.length, 2);
  assert.equal(ai.total, 3);
  assert.ok(ai.nextCursor);
  for (const entry of ai.entries) {
    assert.equal(entry.viaAi, true);
    assert.equal(entry.actionLabel, 'Sent onboarding reminder');
    assert.equal(entry.categoryLabel, 'Onboarding');
    assert.equal(entry.targetId, target);
    assert.match(entry.createdAt.ist, /IST$/);
  }
  const page2 = await ok(client, 'search_audit_logs', { viaAi: true, targetId: target, limit: 2, cursor: ai.nextCursor });
  assert.equal(page2.entries.length, 1);
  assert.equal(page2.nextCursor, undefined);
  const seen = new Set([...ai.entries, ...page2.entries].map((e: Structured) => e.id));
  assert.deepEqual([...seen].sort(), made.map((m) => String(m._id)).sort());

  const humans = await ok(client, 'search_audit_logs', { viaAi: false, category: 'onboarding' });
  assert.deepEqual(humans.entries.map((e: Structured) => e.id), [String(human._id)]);
  assert.equal(humans.entries[0].viaAi, false);

  const day = await ok(client, 'search_audit_logs', { since: '2026-12-20', until: '2026-12-20' });
  assert.deepEqual(day.entries.map((e: Structured) => e.id), [String(human._id)]);

  const secretName = 'SECRET-PASSPORT-SCAN-9931.pdf';
  const download = await AuditLog.create({
    action: AuditAction.DocumentDownloaded,
    category: AuditCategory.Document,
    outcome: 'success',
    actorEmail: 'olga@x.com',
    actorLabel: 'Olga Ops',
    targetType: 'document',
    targetId: String(new Types.ObjectId()),
    targetLabel: secretName,
    meta: { onboardingId: String(new Types.ObjectId()) },
  });
  for (const args of [{}, { category: 'document' }, { action: AuditAction.DocumentDownloaded }, { targetId: download.targetId }]) {
    const raw = await call(client, 'search_audit_logs', args);
    assert.ok(!raw.isError, text(raw));
    assert.ok(!JSON.stringify(raw).includes(secretName), JSON.stringify(args));
    assert.ok(!JSON.stringify(raw).includes('PASSPORT'), JSON.stringify(args));
  }
  const docEntry = (await ok(client, 'search_audit_logs', { category: 'document' })).entries[0];
  assert.equal(docEntry.id, String(download._id));
  assert.equal(docEntry.targetLabel, 'document');

  await ok(client, 'list_onboardings', {});
  const calls = await ok(client, 'search_audit_logs', { viaAi: true, action: AuditAction.AiToolCalled });
  assert.ok(calls.entries.length >= 1);
  assert.ok(calls.entries.some((e: Structured) => e.aiTool === 'list_onboardings'));
});
