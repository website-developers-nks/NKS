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
import { OnboardingDraft } from '../../src/db/models/onboarding-draft.model';
import { ScheduledEmail, ScheduledEmailStatus } from '../../src/db/models/scheduled-email.model';
import { SheetConfig } from '../../src/db/models/sheet-config.model';
import { DriveConfig } from '../../src/db/models/drive-config.model';
import { RateLimitHit } from '../../src/db/models/rate-limit-hit.model';
import { AuditLog, AuditAction, AuditCategory } from '../../src/db/models/audit-log.model';
import { getMcpConfig } from '../../src/mcp/config';
import { issueTokens } from '../../src/mcp/auth/provider';
import { setMcpLogger } from '../../src/mcp/log';
import { sha256 } from '../../src/mcp/auth/secrets';

const PUBLIC_BASE = 'https://admin.example.com';
const DAY = 24 * 60 * 60 * 1000;
const SENTINEL = 'SENTINEL-ANSWER-7731';
const REMOVED_TOOLS = ['preview_onboarding_invite', 'send_onboarding_invite', 'preview_onboarding_reminder', 'send_onboarding_reminder'];
const NEW_TOOLS = [
  'list_onboardings',
  'get_onboarding_progress',
  'list_onboarding_drafts',
  'list_onboarding_integrations',
  'list_onboarding_threads',
  'create_onboarding_draft',
  'update_onboarding_draft',
  'delete_onboarding_draft',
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
    OnboardingDraft.init(),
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
  for (const name of REMOVED_TOOLS) assert.ok(!tools.has(name), `${name} should be gone`);
  for (const name of ['create_onboarding_draft', 'update_onboarding_draft', 'list_onboarding_drafts']) {
    assert.match(String(tools.get(name)?.description), /You cannot send onboarding invites/);
  }
  const createDescription = String(tools.get('create_onboarding_draft')?.description);
  assert.match(createDescription, /call list_onboarding_integrations and list_onboarding_threads for the person, then ask the user only what they have not already said, in at most two rounds of multiple-choice questions/);
  assert.match(createDescription, /AskUserQuestion in Claude Code/);
  assert.match(createDescription, /Round 1: company .*office .*department .*employment type/);
  assert.match(createDescription, /Round 2: link expiry .*Google Sheet .*Google Drive sync .*send in thread .*pass null when the office is Dubai.*"Add anything else\?" with Documents, Extra message, Custom subject .*and CC\/BCC/);
  assert.match(createDescription, /never ask about the same item twice, and do not ask the user to confirm before creating the draft/);
  assert.match(createDescription, /as soon as the user says the upload is done/);
  assert.match(createDescription, /CSV/);
  assert.equal(tools.get('delete_onboarding_draft')?.annotations?.destructiveHint, true);
  assert.equal(tools.get('create_onboarding_draft')?.annotations?.openWorldHint, false);
  assert.equal(tools.get('list_onboarding_drafts')?.annotations?.readOnlyHint, true);
  assert.equal(tools.get('list_onboardings')?.annotations?.readOnlyHint, true);
  assert.match(String(tools.get('list_onboardings')?.description), /IST/);

  const viewer = await connect(veraGrant, ['admin.read', 'admin.write']);
  const visible = (await viewer.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(visible, ['get_onboarding_progress', 'list_onboarding_drafts', 'list_onboardings', 'whoami']);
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

const COMPLETE = {
  company: Company.NKSR,
  location: OfficeLocation.Gurugram,
  department: Department.Tech,
  employmentType: EmploymentType.FullTime,
  expirationDate: '2099-01-15',
  sheetId: null,
  driveId: null,
  replyToEmailId: null,
  userAnsweredOptionalItems: true,
};

test('create_onboarding_draft refuses a draft with a required field missing or the optional items not answered', async () => {
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const before = await OnboardingDraft.countDocuments({});
  const { tools } = await client.listTools();
  const schema = tools.find((tool) => tool.name === 'create_onboarding_draft')?.inputSchema as { required?: string[] };
  for (const field of ['company', 'location', 'department', 'employmentType', 'expirationDate', 'sheetId', 'driveId', 'userAnsweredOptionalItems']) {
    assert.ok(schema.required?.includes(field), `${field} should be required`);
    const args: Record<string, unknown> = { userId: String(cara._id), ...COMPLETE };
    delete args[field];
    const refused = await call(client, 'create_onboarding_draft', args);
    assert.equal(refused.isError, true, field);
  }
  const notAnswered = await call(client, 'create_onboarding_draft', { userId: String(cara._id), ...COMPLETE, userAnsweredOptionalItems: false });
  assert.equal(notAnswered.isError, true);
  assert.equal(await OnboardingDraft.countDocuments({}), before);
});

test('create_onboarding_draft saves a complete draft by email, sends nothing and lists what is not included', async () => {
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  await AuditLog.deleteMany({});
  const beforeMails = mails.length;
  const beforeAuths = await OnboardingAuth.countDocuments({ user: bob._id });
  const result = await call(client, 'create_onboarding_draft', {
    email: 'BOB@x.com',
    ...COMPLETE,
    extraContent: 'Bring **your laptop**',
  });
  assert.ok(!result.isError, text(result));
  const out = result.structuredContent as Structured;
  assert.equal(out.draft.status, 'draft');
  assert.deepEqual(out.draft.person, { id: String(bob._id), name: 'Bob Builder', email: 'bob@x.com' });
  assert.equal(out.draft.preparedBy, 'Olga Ops via AI (Claude)');
  assert.equal(out.draft.extraContent, 'Bring **your laptop**');
  assert.equal(out.draft.expiresAt.iso, '2099-01-15T18:29:59.000Z');
  assert.deepEqual(out.missing, []);
  assert.equal(out.ready, true);
  assert.deepEqual(out.notIncluded, [
    'Session length (default 10:00) and custom questions can only be set by the admin when opening the draft in the dashboard',
    'Not recorded in a Google Sheet',
    'Documents not filed to Google Drive',
    'No attachments (use create_upload_link to add files)',
    'Sent as a new email, not in an earlier email thread',
    'Default subject ("<name> | Complete your onboarding - <company>")',
    'No extra CC',
    'No BCC',
  ]);
  assert.match(text(result), /Nothing was sent/);
  assert.match(text(result), /View Onboardings/);
  await settle();
  assert.equal(mails.length, beforeMails);
  assert.equal(await OnboardingAuth.countDocuments({ user: bob._id }), beforeAuths);
  const stored = await OnboardingDraft.findById(out.draft.id).lean();
  assert.equal(stored?.createdVia, 'ai');
  assert.equal(stored?.mcpClientName, 'Claude');
  assert.equal(String(stored?.mcpGrant), String(olgaGrant._id));
  const created = await AuditLog.findOne({ action: AuditAction.OnboardingDraftCreated, targetId: out.draft.id }).lean();
  assert.equal(created?.meta?.via, 'ai');
  const toolAudit = await AuditLog.findOne({ action: AuditAction.AiToolCalled, 'meta.tool': 'create_onboarding_draft' }).lean();
  assert.equal(toolAudit?.meta?.outcome, 'success');
  assert.ok(!JSON.stringify(toolAudit).includes('your laptop'));
});

test('the AI lists the Sheet and Drive integrations and sets them on a draft', async () => {
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const sheet = await SheetConfig.create({ name: 'Joiners 2027', spreadsheetId: 'sheet-abc', tabName: 'Interns', spreadsheetTitle: 'HR tracker' });
  const drive = await DriveConfig.create({ name: 'HR documents' });
  const listed = await ok(client, 'list_onboarding_integrations', {});
  assert.deepEqual(listed.sheets, [{ id: String(sheet._id), name: 'Joiners 2027', tabName: 'Interns', spreadsheetTitle: 'HR tracker' }]);
  assert.deepEqual(listed.drives, [{ id: String(drive._id), name: 'HR documents' }]);
  assert.ok(!JSON.stringify(listed).includes('sheet-abc'));

  const created = await call(client, 'create_onboarding_draft', { userId: String(cara._id), ...COMPLETE, sheetId: String(sheet._id), driveId: String(drive._id) });
  assert.ok(!created.isError, text(created));
  const out = created.structuredContent as Structured;
  assert.deepEqual(out.draft.sheet, { id: String(sheet._id), name: 'Joiners 2027' });
  assert.deepEqual(out.draft.drive, { id: String(drive._id), name: 'HR documents' });
  assert.ok(!out.notIncluded.includes('Not recorded in a Google Sheet'));
  assert.ok(!out.notIncluded.includes('Documents not filed to Google Drive'));
  assert.match(text(created), /Google Sheet: Joiners 2027/);
  assert.match(text(created), /Google Drive: HR documents/);
  const stored = await OnboardingDraft.findById(out.draft.id).lean();
  assert.equal(String(stored?.sheetId), String(sheet._id));
  assert.equal(String(stored?.driveId), String(drive._id));

  const cleared = await ok(client, 'update_onboarding_draft', { draftId: out.draft.id, sheetId: null, driveId: null });
  assert.equal(cleared.draft.sheet, null);
  assert.equal(cleared.draft.drive, null);
  assert.ok(cleared.notIncluded.includes('Not recorded in a Google Sheet'));

  const unknown = await call(client, 'create_onboarding_draft', { userId: String(cara._id), ...COMPLETE, sheetId: String(new Types.ObjectId()) });
  assert.equal(unknown.isError, true);
  assert.match(text(unknown), /That Google Sheet is no longer set up/);

  await OnboardingDraft.deleteOne({ _id: out.draft.id });
  await SheetConfig.deleteMany({});
  await DriveConfig.deleteMany({});
});

test('update and delete work only on the AI\'s own drafts for the same admin', async () => {
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const mine = (await ok(client, 'create_onboarding_draft', { userId: String(cara._id), ...COMPLETE, cc: ['hr@x.com'] })).draft;
  const updated = await ok(client, 'update_onboarding_draft', {
    draftId: mine.id,
    location: OfficeLocation.Dubai,
    department: Department.Business,
    employmentType: EmploymentType.Intern,
    title: 'Welcome',
    cc: [],
  });
  assert.equal(updated.draft.location, OfficeLocation.Dubai);
  assert.equal(updated.draft.title, 'Welcome');
  assert.deepEqual(updated.draft.cc, []);
  assert.deepEqual(updated.missing, []);

  const dashboardDraft = await OnboardingDraft.create({ user: cara._id, createdBy: olga._id, createdVia: 'dashboard' });
  const veraDraft = await OnboardingDraft.create({ user: cara._id, createdBy: vera._id, createdVia: 'ai', mcpClientName: 'ChatGPT' });
  for (const draft of [dashboardDraft, veraDraft]) {
    const refused = await call(client, 'update_onboarding_draft', { draftId: String(draft._id), title: 'x' });
    assert.equal(refused.isError, true);
    assert.equal(reasonOf(refused), 'draft_not_editable');
    const notDeleted = await call(client, 'delete_onboarding_draft', { draftId: String(draft._id) });
    assert.equal(reasonOf(notDeleted), 'draft_not_editable');
  }
  const sent = await OnboardingDraft.create({ user: cara._id, createdBy: olga._id, createdVia: 'ai', status: 'sent', sentAt: new Date() });
  assert.equal(reasonOf(await call(client, 'update_onboarding_draft', { draftId: String(sent._id), title: 'x' })), 'draft_sent');

  const deleted = await ok(client, 'delete_onboarding_draft', { draftId: mine.id });
  assert.deepEqual(deleted, { id: mine.id, deleted: true });
  assert.equal(await OnboardingDraft.countDocuments({ _id: mine.id }), 0);
  assert.equal(await OnboardingDraft.countDocuments({ _id: dashboardDraft._id }), 1);
});

test('draft tools refuse clearly invalid values with a message the AI can relay', async () => {
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const before = await OnboardingDraft.countDocuments({});
  const pastDay = new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10);
  const past = await call(client, 'create_onboarding_draft', { userId: String(cara._id), ...COMPLETE, expirationDate: pastDay });
  assert.equal(past.isError, true);
  assert.match(text(past), /Link expiry date must be in the future/);
  const badDate = await call(client, 'create_onboarding_draft', { userId: String(cara._id), ...COMPLETE, expirationDate: '2099-13-45' });
  assert.equal(badDate.isError, true);
  assert.match(text(badDate), /Link expiry date must be a valid date/);
  for (const args of [
    { cc: ['not-an-email'] },
    { bcc: Array.from({ length: 21 }, (_, i) => `p${i}@x.com`) },
    { company: 'acme' },
    { location: 'mars' },
    { department: 'sales' },
    { employmentType: 'contractor' },
    { title: 'x'.repeat(201) },
    { attachmentIds: Array.from({ length: 11 }, () => String(new Types.ObjectId())) },
  ]) {
    const refused = await call(client, 'create_onboarding_draft', { userId: String(cara._id), ...COMPLETE, ...args });
    assert.equal(refused.isError, true, JSON.stringify(args));
  }
  assert.equal(await OnboardingDraft.countDocuments({}), before);

  const mine = (await ok(client, 'create_onboarding_draft', { userId: String(cara._id), ...COMPLETE })).draft;
  const pastUpdate = await call(client, 'update_onboarding_draft', { draftId: mine.id, expirationDate: pastDay });
  assert.equal(pastUpdate.isError, true);
  assert.match(text(pastUpdate), /Link expiry date must be in the future/);
  await OnboardingDraft.deleteOne({ _id: mine.id });
});

test('draft tools report problems and readiness so the AI can say what to fix before the admin sends it', async () => {
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const full = await call(client, 'create_onboarding_draft', {
    userId: String(cara._id),
    ...COMPLETE,
  });
  const out = full.structuredContent as Structured;
  assert.deepEqual(out.missing, []);
  assert.deepEqual(out.problems, []);
  assert.equal(out.ready, true);
  assert.equal(out.draft.ready, true);
  assert.match(text(full), /Ready to send: an admin can open it from View Onboardings in the dashboard and send it/);

  await OnboardingDraft.updateOne({ _id: out.draft.id }, { $set: { expirationDate: new Date(Date.now() - DAY) } });
  const changed = await call(client, 'update_onboarding_draft', { draftId: out.draft.id, title: 'Welcome' });
  const changedOut = changed.structuredContent as Structured;
  assert.deepEqual(changedOut.problems, ['Link expiry date has passed']);
  assert.equal(changedOut.ready, false);
  assert.match(text(changed), /Must be fixed before it can be sent: Link expiry date has passed/);

  const listed = await ok(client, 'list_onboarding_drafts', { status: 'draft' });
  const entry = listed.drafts.find((draft: Structured) => draft.id === out.draft.id);
  assert.deepEqual(entry.problems, ['Link expiry date has passed']);
  assert.equal(entry.ready, false);
  const listedText = text(await call(client, 'list_onboarding_drafts', { status: 'draft' }));
  assert.match(listedText, /Link expiry date has passed/);
  await OnboardingDraft.deleteOne({ _id: out.draft.id });
});

test('the draft tools never offer sending and never mention sending several drafts at once', async () => {
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const { tools } = await client.listTools();
  const draftTools = tools.filter((tool) => tool.name.includes('draft'));
  assert.ok(draftTools.length >= 4);
  for (const tool of draftTools) {
    assert.ok(!/several selected|send selected|at once/i.test(tool.description ?? ''), tool.name);
  }
  assert.ok(!tools.some((tool) => /^send_/.test(tool.name)));
});

test('list_onboarding_drafts shows who prepared each draft and is open to onboarding viewers', async () => {
  await OnboardingDraft.deleteMany({});
  await OnboardingDraft.create({ user: dan._id, createdBy: olga._id, createdVia: 'dashboard', company: Company.NKSR });
  const aiDraft = await OnboardingDraft.create({ user: bob._id, createdBy: olga._id, createdVia: 'ai', mcpClientName: 'Claude' });
  await OnboardingDraft.create({ user: cara._id, createdBy: olga._id, createdVia: 'ai', mcpClientName: 'Claude', status: 'sent', sentAt: new Date() });

  const viewer = await connect(veraGrant, ['admin.read', 'admin.write']);
  const listed = await ok(viewer, 'list_onboarding_drafts', {});
  assert.equal(listed.total, 2);
  assert.deepEqual(listed.drafts.map((draft: Structured) => draft.preparedBy).sort(), ['Olga Ops', 'Olga Ops via AI (Claude)']);
  const entry = listed.drafts.find((draft: Structured) => draft.id === String(aiDraft._id));
  assert.equal(entry.person.email, 'bob@x.com');
  assert.equal(entry.extraContent, undefined);
  assert.ok(entry.missing.includes('Company'));
  const sentOnly = await ok(viewer, 'list_onboarding_drafts', { status: 'sent' });
  assert.equal(sentOnly.total, 1);
  assert.equal(sentOnly.drafts[0].status, 'sent');
});

test('list_onboardings and get_onboarding_progress report reminder counts and the last reminder time', async () => {
  const last = new Date('2026-12-28T04:00:00Z');
  const auth = await seedAuth(dan, { reminderCount: 2, lastReminderAt: last, location: OfficeLocation.Singapore });
  const client = await connect(olgaGrant, ['admin.read']);
  const listed = await ok(client, 'list_onboardings', { location: OfficeLocation.Singapore });
  const item = listed.onboardings.find((entry: Structured) => entry.id === String(auth._id));
  assert.equal(item.reminderCount, 2);
  assert.equal(item.lastReminderAt.iso, last.toISOString());
  assert.match(item.lastReminderAt.ist, /9:30 AM IST$/);
  const progress = await ok(client, 'get_onboarding_progress', { onboardingId: String(auth._id) });
  assert.equal(progress.reminderCount, 2);
  assert.equal(progress.lastReminderAt.iso, last.toISOString());
  const fresh = await seedAuth(bob, { location: OfficeLocation.Singapore });
  const freshItem = (await ok(client, 'list_onboardings', { location: OfficeLocation.Singapore })).onboardings.find(
    (entry: Structured) => entry.id === String(fresh._id),
  );
  assert.equal(freshItem.reminderCount, 0);
  assert.equal(freshItem.lastReminderAt, undefined);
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

test('the AI lists the person\'s earlier emails and creates a draft that replies in one of them', async () => {
  const client = await connect(olgaGrant, ['admin.read', 'admin.write']);
  const joiner = await User.create({ email: 'zed@x.com', firstName: 'Zed', lastName: 'Ray' });
  const empty = await ok(client, 'list_onboarding_threads', { email: 'zed@x.com' });
  assert.deepEqual(empty.threads, []);

  const parent = await ScheduledEmail.create({
    recipients: [joiner._id, bob._id],
    title: 'Intern batch 2027',
    subject: 'Intern batch 2027',
    contentHtml: '<p>hi</p>',
    scheduledAt: new Date(),
    sentAt: new Date(),
    status: ScheduledEmailStatus.Sent,
    messageId: '<batch-2027@nks.test>',
  });
  const listed = await ok(client, 'list_onboarding_threads', { userId: String(joiner._id) });
  assert.equal(listed.threads.length, 1);
  assert.equal(listed.threads[0].emailId, String(parent._id));
  assert.equal(listed.threads[0].subject, 'Intern batch 2027');
  assert.ok(!JSON.stringify(listed).includes('batch-2027@'));

  const out = await ok(client, 'create_onboarding_draft', { ...COMPLETE, userId: String(joiner._id), replyToEmailId: String(parent._id) });
  assert.equal(out.draft.thread.emailId, String(parent._id));
  assert.equal(out.draft.thread.subject, 'Intern batch 2027');
  assert.ok(!out.notIncluded.includes('Sent as a new email, not in an earlier email thread'));
  assert.ok(!out.notIncluded.some((line: string) => line.startsWith('Default subject')));

  const dubai = await call(client, 'create_onboarding_draft', { ...COMPLETE, userId: String(joiner._id), location: OfficeLocation.Dubai, replyToEmailId: String(parent._id) });
  assert.equal(dubai.isError, true);
  assert.match(text(dubai), /not available for the Dubai office/);
  await OnboardingDraft.deleteOne({ _id: out.draft.id });
});
