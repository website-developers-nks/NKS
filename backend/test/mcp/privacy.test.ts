import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { startTestDb } from '../helpers/db';
import { startTestSmtp } from '../helpers/smtp';
import { User, IUser } from '../../src/db/models/user.model';
import { Permission, PermissionGroup } from '../../src/db/models/permission-group.model';
import { UserGroup } from '../../src/db/models/user-group.model';
import {
  OnboardingAuth,
  IOnboardingAuth,
  Company,
  Department,
  EmploymentType,
  OfficeLocation,
} from '../../src/db/models/onboarding-auth.model';
import { OnboardingData } from '../../src/db/models/onboarding-data.model';
import { Doc } from '../../src/db/models/doc.model';
import { Otp, OtpType } from '../../src/db/models/otp.model';
import { AdminLoginOtp } from '../../src/db/models/admin-login-otp.model';
import { Notification } from '../../src/db/models/notification.model';
import { ScheduledEmail, ScheduledEmailStatus } from '../../src/db/models/scheduled-email.model';
import { MessageTemplate } from '../../src/db/models/message-template.model';
import { McpClient } from '../../src/db/models/mcp-client.model';
import { McpGrant, IMcpGrant } from '../../src/db/models/mcp-grant.model';
import { McpToken } from '../../src/db/models/mcp-token.model';
import { McpUsage } from '../../src/db/models/mcp-usage.model';
import { McpConfirmation } from '../../src/db/models/mcp-confirmation.model';
import { RateLimitHit } from '../../src/db/models/rate-limit-hit.model';
import { McpUploadLink } from '../../src/db/models/mcp-upload-link.model';
import { OnboardingDraft } from '../../src/db/models/onboarding-draft.model';
import { AuditLog, AuditAction, AuditCategory } from '../../src/db/models/audit-log.model';
import { ExtraFieldType } from '../../src/lib/extra-fields';
import { getMcpConfig } from '../../src/mcp/config';
import { issueTokens } from '../../src/mcp/auth/provider';
import { setMcpLogger } from '../../src/mcp/log';

const PUBLIC_BASE = 'https://admin.example.com';
const DAY = 24 * 60 * 60 * 1000;
const ONBOARDING_KEY = 'sentinelkey-7f3a91c2-4b6d-4e8f-a1b2-c3d4e5f60718';
const ONBOARDING_OTP = '918273';
const ADMIN_OTP = '564738';
const AUTH_KEY = 'SENTINEL-AUTHKEY-55aa';
const PASSWORD_HASH = '$2b$10$SENTINELHASHSENTINELHASHSENTINELHASHSENTINELHASHxx';
const ANSWER = (n: number) => `SENTINEL-ANSWER-${n}`;
const DOC = (n: number) => `SENTINEL-DOC-${n}.pdf`;

const FORBIDDEN = [
  'SENTINEL-ANSWER',
  'SENTINEL-DOC',
  'SENTINEL-AUTHKEY',
  'SENTINELHASH',
  ONBOARDING_KEY,
  ONBOARDING_KEY.split('-')[0],
  ONBOARDING_OTP,
  ADMIN_OTP,
  'onboardingKey',
  'authKey',
  'passwordHash',
  '$2b$',
  '$2a$',
  'verify-onboarding',
];

let stopDb: () => Promise<void>;
let stopSmtp: () => Promise<void>;
let server: Server;
let base: string;
let pia: IUser;
let sam: IUser;
let tia: IUser;
let grant: IMcpGrant;
let auth: IOnboardingAuth;
let groupId: string;
let samEmailId: string;
let samScheduledId: string;
const issued: string[] = [];
const logLines: string[] = [];
const checked = new Set<string>();
const originalConsole = { log: console.log, error: console.error, warn: console.warn, info: console.info };

type Structured = Record<string, any>;

function capture(level: 'log' | 'error' | 'warn' | 'info') {
  return (...args: unknown[]) => {
    logLines.push(args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.stack}` : typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
    if (level === 'error' && process.env.PRIVACY_TEST_VERBOSE) originalConsole.error(...args);
  };
}

async function connect(): Promise<Client> {
  const tokens = await issueTokens(grant, ['admin.read', 'admin.write'], undefined, { config: getMcpConfig() });
  issued.push(tokens.access_token);
  if (tokens.refresh_token) issued.push(tokens.refresh_token);
  const client = new Client({ name: 'privacy-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
  });
  await client.connect(transport);
  return client;
}

function assertClean(label: string, value: unknown) {
  const json = JSON.stringify(value);
  for (const needle of FORBIDDEN) assert.ok(!json.includes(needle), `${label} leaked ${needle}: ${json.slice(0, 2000)}`);
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Structured> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  assertClean(name, result);
  assert.ok(!result.isError, `${name} failed: ${JSON.stringify(result.content)}`);
  checked.add(name);
  return (result.structuredContent ?? {}) as Structured;
}

before(async () => {
  console.log = capture('log');
  console.error = capture('error');
  console.warn = capture('warn');
  console.info = capture('info');
  setMcpLogger((line) => logLines.push(line));
  const smtp = await startTestSmtp();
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
    MessageTemplate.init(),
    McpGrant.init(),
    McpToken.init(),
    McpClient.init(),
    McpUsage.init(),
    McpConfirmation.init(),
    McpUploadLink.init(),
    OnboardingDraft.init(),
    RateLimitHit.init(),
  ]);

  const app = (await import('../../src/app')).default;
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const everything = await PermissionGroup.create({ name: 'Everything', permissions: Object.values(Permission) });
  pia = await User.create({
    email: 'pia@x.com',
    firstName: 'Pia',
    lastName: 'Privacy',
    isAdmin: true,
    permissionGroup: everything._id,
    passwordHash: PASSWORD_HASH,
    authKey: AUTH_KEY,
  });
  sam = await User.create({ email: 'sam@x.com', firstName: 'Sam', lastName: 'Subject', authKey: `${AUTH_KEY}-sam` });
  tia = await User.create({ email: 'tia@x.com', firstName: 'Tia', lastName: 'Two', passwordHash: PASSWORD_HASH });

  auth = await OnboardingAuth.create({
    onboardingKey: ONBOARDING_KEY,
    user: sam._id,
    ttl: 3600,
    company: Company.NKSR,
    location: OfficeLocation.Gurugram,
    department: Department.Tech,
    employmentType: EmploymentType.FullTime,
    expirationDate: new Date(Date.now() + 7 * DAY),
    lastActivityAt: new Date(),
    inviteSubject: 'Welcome to NK Securities',
    inviteMessageId: '<invite-sam@nks.test>',
    sheetError: `Unable to write ${ANSWER(90)} to ${DOC(90)}`,
    driveError: `Upload of ${DOC(91)} failed`,
    extraFields: [
      { key: 'shoe', label: 'Shoe size', type: ExtraFieldType.Text, required: false },
      { key: 'pet', label: 'Pet name', type: ExtraFieldType.Text, required: true },
    ],
  });

  const docs = await Promise.all(
    [1, 2, 3].map((n) =>
      Doc.create({
        userId: sam._id,
        onboardingKey: ONBOARDING_KEY,
        docType: 'pan_card',
        originalName: DOC(n),
        storedName: `${ONBOARDING_KEY}-${DOC(n)}`,
        mimeType: 'application/pdf',
        sizeBytes: 1234,
        path: `onboarding/${ONBOARDING_KEY}/${DOC(n)}`,
      }),
    ),
  );

  await OnboardingData.create({
    userId: sam._id,
    onboardingAuthId: auth._id,
    firstName: ANSWER(1),
    lastName: ANSWER(2),
    preferredName: ANSWER(3),
    nationality: ANSWER(4),
    panNumber: ANSWER(5),
    passportNo: ANSWER(6),
    uanNumber: ANSWER(7),
    fathersName: ANSWER(8),
    mothersName: ANSWER(9),
    bankName: ANSWER(10),
    accountHolder: ANSWER(11),
    accountNumber: ANSWER(12),
    ifsc: ANSWER(13),
    introLine: ANSWER(14),
    experienceFeedback: ANSWER(15),
    extraFields: { shoe: ANSWER(16) },
    panDoc: docs[0]._id,
    resumeDoc: docs[1]._id,
    bankDoc: docs[2]._id,
  });

  await Otp.create({
    type: OtpType.Onboarding,
    key: `otp-${ONBOARDING_KEY}`,
    onboardingKey: ONBOARDING_KEY,
    otp: ONBOARDING_OTP,
    ttl: 600,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  });
  await AdminLoginOtp.create({ userId: pia._id, otp: ADMIN_OTP, expiresAt: new Date(Date.now() + 10 * 60 * 1000) });

  await Notification.create([
    {
      type: 'sheet_sync_failed',
      severity: 'error',
      title: 'Google Sheets sync failed',
      message: `An onboarding could not be written to its sheet after 5 attempts. Invalid value ${ANSWER(20)} in ${DOC(20)}`,
      onboardingAuth: auth._id,
    },
    {
      type: 'drive_sync_failed',
      severity: 'error',
      title: 'Google Drive sync failed',
      message: `An onboarding could not be filed to Drive after 5 attempts. File not found: Sam Subject - PAN card [sentinelkey]${DOC(21)}`,
      onboardingAuth: auth._id,
    },
    {
      type: 'drive_sync_failed',
      severity: 'error',
      title: 'Google Drive sync failed',
      message: '2 document(s) for an onboarding could not be filed to Drive after 5 attempts.',
      onboardingAuth: auth._id,
    },
    {
      type: 'invite_failed',
      severity: 'error',
      title: 'Onboarding invite could not be sent',
      message: 'The invite to Tia Two (tia@x.com) failed to send, so no onboarding was created. 550 Mailbox unavailable',
      user: tia._id,
    },
  ]);

  await AuditLog.create([
    {
      action: AuditAction.DocumentDownloaded,
      category: AuditCategory.Document,
      actorLabel: 'pia@x.com',
      actorEmail: 'pia@x.com',
      targetType: 'document',
      targetId: String(docs[0]._id),
      targetLabel: DOC(1),
      meta: { onboardingId: String(auth._id) },
    },
    {
      action: AuditAction.OnboardingExpired,
      category: AuditCategory.Onboarding,
      actorLabel: 'pia@x.com',
      actorEmail: 'pia@x.com',
      targetType: 'onboarding',
      targetId: String(auth._id),
      targetLabel: ONBOARDING_KEY,
    },
    {
      action: AuditAction.OnboardingExported,
      category: AuditCategory.Onboarding,
      actorLabel: 'pia@x.com',
      actorEmail: 'pia@x.com',
      targetType: 'onboarding',
      targetId: String(auth._id),
      targetLabel: `onboarding-Sam-Subject-${String(auth._id)}.html`,
    },
  ]);

  const group = await UserGroup.create({
    name: 'Privacy interns',
    members: [sam._id, tia._id],
    fields: [{ key: 'desk', label: 'Desk' }],
    memberValues: { [String(sam._id)]: { desk: 'D-12' }, [String(tia._id)]: { desk: 'D-14' } },
    createdBy: pia._id,
  });
  groupId = String(group._id);

  await MessageTemplate.create({ name: 'Nudge', content: 'Hello **{{firstName}}**, please finish your onboarding.' });

  const sent = await ScheduledEmail.create({
    user: sam._id,
    title: 'Laptop pickup',
    contentHtml: '<p>Please collect your laptop.</p>',
    contentMarkdown: 'Please collect your laptop.',
    messageId: '<laptop-sam@nks.test>',
    status: ScheduledEmailStatus.Sent,
    scheduledAt: new Date(Date.now() - DAY),
    sentAt: new Date(Date.now() - DAY),
    createdBy: pia._id,
  });
  samEmailId = String(sent._id);

  const scheduled = await ScheduledEmail.create({
    user: sam._id,
    title: 'Desk setup',
    contentHtml: '<p>Your desk is ready.</p>',
    contentMarkdown: 'Your desk is ready.',
    status: ScheduledEmailStatus.Pending,
    scheduledAt: new Date(Date.now() + DAY),
    createdBy: pia._id,
  });
  samScheduledId = String(scheduled._id);

  grant = await McpGrant.create({ admin: pia._id, clientId: 'client-pia', clientName: 'Claude', scopes: ['admin.read', 'admin.write'] });
});

after(async () => {
  console.log = originalConsole.log;
  console.error = originalConsole.error;
  console.warn = originalConsole.warn;
  console.info = originalConsole.info;
  setMcpLogger(undefined);
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (stopDb) await stopDb();
  if (stopSmtp) await stopSmtp();
});

test('no read or preview tool returns answers, document names, keys, OTPs or password data, and no token is logged', async () => {
  const client = await connect();
  const tools = (await client.listTools()).tools;
  assertClean('tools/list', tools);

  const readTools = tools.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name).sort();
  const previewTools = tools.filter((tool) => tool.name.startsWith('preview_')).map((tool) => tool.name).sort();

  await call(client, 'whoami');
  const found = await call(client, 'search_users', { query: 'sam' });
  assert.equal(found.users[0].id, String(sam._id));
  await call(client, 'search_users', {});
  await call(client, 'search_users', { groupId });
  await call(client, 'get_user', { userId: String(sam._id) });
  await call(client, 'get_user', { email: 'pia@x.com' });
  await call(client, 'get_user', { email: 'tia@x.com' });
  await call(client, 'list_user_groups', {});
  await call(client, 'get_user_group', { groupId });
  await call(client, 'list_onboardings', {});
  await call(client, 'list_onboardings', { status: 'pending', started: true, groupId });
  const progress = await call(client, 'get_onboarding_progress', { onboardingId: String(auth._id) });
  assert.ok(progress.filled.length + progress.missing.length > 0);
  await call(client, 'list_email_templates');
  await call(client, 'list_conversations', { userId: String(sam._id) });
  await call(client, 'list_sent_emails', { userId: String(sam._id) });
  await call(client, 'list_sent_emails', { groupId });
  await call(client, 'get_sent_email', { emailId: samEmailId, userId: String(sam._id) });
  const notifications = await call(client, 'list_notifications', {});
  assert.equal(notifications.notifications.length, 4);
  const syncMessages = notifications.notifications
    .filter((item: Structured) => item.type !== 'invite_failed')
    .map((item: Structured) => item.message);
  for (const message of syncMessages) assert.match(message, /after 5 attempts\./);
  assert.ok(
    notifications.notifications.some((item: Structured) => item.message.includes('550 Mailbox unavailable')),
    'invite failures keep the mail server reason',
  );
  const audit = await call(client, 'search_audit_logs', {});
  const expired = audit.entries.find((entry: Structured) => entry.action === AuditAction.OnboardingExpired);
  assert.equal(expired.targetId, String(auth._id));
  const exported = audit.entries.find((entry: Structured) => entry.action === AuditAction.OnboardingExported);
  assert.ok(exported.targetLabel.includes(String(auth._id)));
  await call(client, 'search_audit_logs', { category: AuditCategory.Document });
  await call(client, 'search_audit_logs', { targetId: String(auth._id) });

  const draft = await call(client, 'create_onboarding_draft', {
    userId: String(tia._id),
    company: Company.NKSR,
    location: OfficeLocation.Gurugram,
    department: Department.Business,
    employmentType: EmploymentType.Intern,
    expirationDate: new Date(Date.now() + 10 * DAY).toISOString(),
    title: 'Summer internship',
    extraContent: 'Bring your laptop',
    sheetId: null,
    driveId: null,
    replyToEmailId: null,
    userAnsweredOptionalItems: true,
  });
  assert.equal(draft.draft.status, 'draft');
  await call(client, 'list_onboarding_drafts', {});
  await call(client, 'list_onboarding_integrations', {});
  await call(client, 'list_onboarding_threads', { userId: String(tia._id) });
  const link = await call(client, 'create_upload_link', { purpose: 'Privacy check' });
  issued.push(link.url.split('#')[1]);
  await call(client, 'list_upload_link_files', { uploadLinkId: link.uploadLinkId });
  await call(client, 'preview_email_to_user', {
    userId: String(sam._id),
    title: 'Hi {{firstName}}',
    body: 'Hello **{{firstName}}**',
    replyToOnboardingId: String(auth._id),
  });
  await call(client, 'preview_email_to_user', {
    email: 'sam@x.com',
    title: 'Following up',
    body: 'About the laptop',
    replyToEmailId: samEmailId,
  });
  await call(client, 'preview_group_email', {
    groupId,
    mode: 'separate',
    title: 'Hi {{firstName}}',
    body: 'Your desk is {{desk}}',
  });
  await call(client, 'preview_group_email', {
    groupId,
    mode: 'combined',
    addressing: 'bcc',
    title: 'Hello all',
    body: 'Team note',
  });

  await call(client, 'preview_scheduled_email_update', {
    emailId: samScheduledId,
    userId: String(sam._id),
    title: 'Desk setup moved',
  });

  for (const name of [...readTools, ...previewTools]) assert.ok(checked.has(name), `${name} was not exercised`);
  assert.ok(readTools.length >= 13, `expected every read tool, got ${readTools.join(', ')}`);
  assert.deepEqual(previewTools, ['preview_email_to_user', 'preview_group_email', 'preview_scheduled_email_update']);

  const prompts = (await client.listPrompts()).prompts;
  for (const prompt of prompts) {
    const got = await client.getPrompt({ name: prompt.name, arguments: { groupId } });
    assertClean(`prompt ${prompt.name}`, got);
  }

  await client.close();
  await new Promise((resolve) => setTimeout(resolve, 100));

  const audits = await AuditLog.find({}).lean();
  const auditJson = JSON.stringify(audits);
  assert.ok(audits.some((entry) => entry.action === AuditAction.AiToolCalled));
  for (const prefix of ['nksa_', 'nksr_', 'nksc_', 'nksu_']) assert.ok(!auditJson.includes(prefix), `audit log holds a ${prefix} token`);
  for (const token of issued) assert.ok(!auditJson.includes(token));

  const logs = logLines.join('\n');
  assert.ok(logs.includes('[mcp]'), 'request log lines were captured');
  for (const prefix of ['nksa_', 'nksr_', 'nksc_', 'nksu_']) assert.ok(!logs.includes(prefix), `console output holds a ${prefix} token`);
  for (const needle of ['SENTINEL-ANSWER', 'SENTINEL-DOC', ONBOARDING_KEY, ONBOARDING_OTP, ADMIN_OTP, 'Bring your laptop', 'Your desk is']) {
    assert.ok(!logs.includes(needle), `console output holds ${needle}`);
  }
});
