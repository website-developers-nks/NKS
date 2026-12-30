import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { Server, createServer } from 'node:http';
import { Types } from 'mongoose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { startTestDb } from '../helpers/db';
import { startTestSmtp, CapturedMail } from '../helpers/smtp';
import { installFakeR2, FakeR2 } from '../helpers/fake-r2';
import { User, IUser } from '../../src/db/models/user.model';
import { Permission, PermissionGroup } from '../../src/db/models/permission-group.model';
import { UserGroup } from '../../src/db/models/user-group.model';
import { McpClient } from '../../src/db/models/mcp-client.model';
import { McpGrant, IMcpGrant } from '../../src/db/models/mcp-grant.model';
import { McpToken } from '../../src/db/models/mcp-token.model';
import { McpUsage } from '../../src/db/models/mcp-usage.model';
import { McpConfirmation } from '../../src/db/models/mcp-confirmation.model';
import { McpUploadLink } from '../../src/db/models/mcp-upload-link.model';
import { AdminAttachment } from '../../src/db/models/admin-attachment.model';
import { OnboardingDraft } from '../../src/db/models/onboarding-draft.model';
import { RateLimitHit } from '../../src/db/models/rate-limit-hit.model';
import { AuditLog, AuditAction, AuditCategory } from '../../src/db/models/audit-log.model';
import { getMcpConfig } from '../../src/mcp/config';
import { issueTokens } from '../../src/mcp/auth/provider';
import { setMcpLogger } from '../../src/mcp/log';
import { sha256 } from '../../src/mcp/auth/secrets';

const PUBLIC_BASE = 'https://admin.example.com';

let stopDb: () => Promise<void>;
let stopSmtp: () => Promise<void>;
let fakeR2: FakeR2;
let mails: CapturedMail[];
let server: Server;
let base: string;
let olga: IUser;
let ada: IUser;
let bob: IUser;
let olgaGrant: IMcpGrant;
let otherGrant: IMcpGrant;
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
  const client = new Client({ name: 'upload-links-test', version: '1.0.0' });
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
  return result.structuredContent as Structured;
}

function text(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : '';
}

function reasonOf(result: CallToolResult): string | undefined {
  return (result._meta as Structured | undefined)?.reason ?? (result.structuredContent as Structured | undefined)?.reason;
}

async function waitForMails(count: number) {
  for (let i = 0; i < 150 && mails.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 20));
}

function tokenOf(url: string): string {
  return url.split('#')[1];
}

async function upload(token: string, name: string, content = `bytes of ${name}`) {
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'application/pdf' }), name);
  const response = await fetch(`${base}/api/mcp/upload`, { method: 'POST', body: form, headers: bearer(token) });
  return { status: response.status, body: (await response.json()) as Structured };
}

function bearer(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

async function info(token: string) {
  const response = await fetch(`${base}/api/mcp/upload/info`, { headers: bearer(token) });
  return { status: response.status, body: (await response.json()) as Structured, headers: response.headers };
}

async function newLink(client: Client, purpose?: string): Promise<Structured> {
  const created = await ok(client, 'create_upload_link', purpose ? { purpose } : {});
  return { ...created, token: tokenOf(created.url) };
}

before(async () => {
  setMcpLogger(() => undefined);
  const smtp = await startTestSmtp();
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
    McpGrant.init(),
    McpToken.init(),
    McpClient.init(),
    McpUsage.init(),
    McpConfirmation.init(),
    McpUploadLink.init(),
    OnboardingDraft.init(),
    RateLimitHit.init(),
  ]);
  fakeR2 = await installFakeR2();

  const app = (await import('../../src/app')).default;
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const full = await PermissionGroup.create({
    name: 'AI uploads',
    permissions: [Permission.UseAiConnector, Permission.EmailUsers, Permission.ManageOnboardings, Permission.ViewOnboardingList],
  });
  olga = await User.create({ email: 'olga@x.com', firstName: 'Olga', lastName: 'Ops', isAdmin: true, permissionGroup: full._id });
  ada = await User.create({ email: 'ada@x.com', firstName: 'Ada', lastName: 'Lovelace' });
  bob = await User.create({ email: 'bob@x.com', firstName: 'Bob', lastName: 'Builder' });
  olgaGrant = await McpGrant.create({ admin: olga._id, clientId: 'client-olga', clientName: 'Claude', scopes: ['admin.read', 'admin.write'] });
  otherGrant = await McpGrant.create({ admin: olga._id, clientId: 'client-other', clientName: 'ChatGPT', scopes: ['admin.read', 'admin.write'] });
});

after(async () => {
  fakeR2?.restore();
  await Promise.allSettled(openClients.map((client) => client.close()));
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (stopDb) await stopDb();
  if (stopSmtp) await stopSmtp();
});

test('create_upload_link returns a fragment URL, stores only the hash and audits without the token', async () => {
  const client = await connect(olgaGrant);
  await AuditLog.deleteMany({});
  const link = await newLink(client, 'Offer letter for Ada');
  assert.match(link.url, /^https:\/\/admin\.example\.com\/mcp-upload\.html#nksu_[A-Za-z0-9_-]{43}$/);
  assert.equal(link.maxFiles, 10);
  assert.equal(link.maxBytes, 10 * 1024 * 1024);
  assert.match(link.expiresAt.ist, /IST$/);
  const minutes = (new Date(link.expiresAt.iso).getTime() - Date.now()) / 60_000;
  assert.ok(minutes > 29 && minutes <= 30, String(minutes));
  const stored = await McpUploadLink.findById(link.uploadLinkId).lean();
  assert.equal(stored?.tokenHash, sha256(link.token));
  assert.equal(String(stored?.grant), String(olgaGrant._id));
  assert.equal(stored?.purpose, 'Offer letter for Ada');
  assert.ok(!JSON.stringify(stored).includes(link.token));
  const audit = await AuditLog.findOne({ action: AuditAction.AiUploadLinkCreated }).lean();
  assert.equal(audit?.category, AuditCategory.Ai);
  assert.equal(audit?.meta?.uploadLinkId, link.uploadLinkId);
  assert.ok(!JSON.stringify(await AuditLog.find({}).lean()).includes(link.token));
});

test('the upload page info and a file upload work without a session and are audited', async () => {
  const client = await connect(olgaGrant);
  const link = await newLink(client, 'Documents for Ada');
  const shown = await info(link.token);
  assert.equal(shown.status, 200);
  assert.deepEqual(shown.body, {
    adminName: 'Olga Ops',
    clientName: 'Claude',
    purpose: 'Documents for Ada',
    expiresAt: link.expiresAt.iso,
    filesUploaded: 0,
    maxFiles: 10,
    maxBytes: 10 * 1024 * 1024,
    requestLimitBytes: 4_500_000,
  });
  assert.equal(shown.headers.get('cache-control'), 'no-store');
  assert.equal(shown.headers.get('referrer-policy'), 'no-referrer');

  await AuditLog.deleteMany({});
  const sent = await upload(link.token, 'offer.pdf');
  assert.equal(sent.status, 201);
  assert.equal(sent.body.name, 'offer.pdf');
  assert.equal(sent.body.size, 'bytes of offer.pdf'.length);
  const stored = await AdminAttachment.findById(sent.body.attachmentId).lean();
  assert.equal(stored?.source, 'mcp_link');
  assert.equal(String(stored?.uploadLink), link.uploadLinkId);
  assert.equal(String(stored?.uploadedBy), String(olga._id));
  const audit = await AuditLog.findOne({ action: AuditAction.AiFileUploaded }).lean();
  assert.deepEqual(
    { fileName: audit?.meta?.fileName, size: audit?.meta?.size, uploadLinkId: audit?.meta?.uploadLinkId },
    { fileName: 'offer.pdf', size: 18, uploadLinkId: link.uploadLinkId },
  );
  assert.equal(audit?.actorLabel, 'Olga Ops (via Claude)');
  assert.ok(!JSON.stringify(audit).includes('bytes of'));

  const listed = await ok(client, 'list_upload_link_files', { uploadLinkId: link.uploadLinkId });
  assert.equal(listed.files.length, 1);
  assert.equal(listed.files[0].attachmentId, sent.body.attachmentId);
  assert.equal(listed.files[0].name, 'offer.pdf');
  assert.equal(listed.open, true);
  assert.equal((await info(link.token)).body.filesUploaded, 1);

  const elsewhere = await connect(otherGrant);
  const foreign = await call(elsewhere, 'list_upload_link_files', { uploadLinkId: link.uploadLinkId });
  assert.equal(reasonOf(foreign), 'not_found');

  const empty = await fetch(`${base}/api/mcp/upload`, { method: 'POST', body: new FormData(), headers: bearer(link.token) });
  assert.equal(empty.status, 400);
});

test('the upload token is accepted only in the Authorization header and never reaches logs or audit entries', async () => {
  const client = await connect(olgaGrant);
  const link = await newLink(client);
  const logged: string[] = [];
  const originals = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  const capture = (...args: unknown[]) => {
    logged.push(args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.stack}` : typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  };
  console.log = capture;
  console.error = capture;
  console.warn = capture;
  console.info = capture;
  const bodies: string[] = [];
  try {
    const inPath = await fetch(`${base}/api/mcp/upload/${link.token}`, { method: 'POST', body: new FormData() });
    assert.equal(inPath.status, 404);
    bodies.push(await inPath.text());
    const infoInPath = await fetch(`${base}/api/mcp/upload/${link.token}/info`);
    assert.equal(infoInPath.status, 404);
    bodies.push(await infoInPath.text());

    const noHeader = await fetch(`${base}/api/mcp/upload/info`);
    assert.equal(noHeader.status, 404);
    assert.equal(((await noHeader.json()) as Structured).reason, 'link_not_found');
    const wrongScheme = await fetch(`${base}/api/mcp/upload/info`, { headers: { Authorization: `Basic ${link.token}` } });
    assert.equal(wrongScheme.status, 404);

    const okUpload = await upload(link.token, 'quiet.pdf');
    assert.equal(okUpload.status, 201);
    bodies.push(JSON.stringify(okUpload.body));
    const shown = await info(link.token);
    bodies.push(JSON.stringify(shown.body));
    await McpUploadLink.updateOne({ _id: link.uploadLinkId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const late = await upload(link.token, 'late.pdf');
    assert.equal(late.status, 410);
    bodies.push(JSON.stringify(late.body));
  } finally {
    Object.assign(console, originals);
  }
  const secret = link.token.slice('nksu_'.length);
  assert.ok(!logged.some((line) => line.includes(secret)), 'a log line contains the token');
  assert.ok(!bodies.some((body) => body.includes(secret)), 'a response contains the token');
  const audits = await AuditLog.find({}).lean();
  assert.ok(!JSON.stringify(audits).includes(secret), 'an audit entry contains the token');
});

test('the 11th file, expired links, unknown links and ended connections are refused', async () => {
  const client = await connect(olgaGrant);
  const link = await newLink(client);
  await McpUploadLink.updateOne({ _id: link.uploadLinkId }, { $set: { filesUploaded: 9 } });
  assert.equal((await upload(link.token, 'tenth.pdf')).status, 201);
  const eleventh = await upload(link.token, 'eleventh.pdf');
  assert.equal(eleventh.status, 409);
  assert.equal(eleventh.body.reason, 'link_full');
  assert.equal(await AdminAttachment.countDocuments({ uploadLink: link.uploadLinkId }), 1);

  const unknown = await upload('nksu_doesnotexist', 'x.pdf');
  assert.equal(unknown.body.error, 'This upload link is not valid. Ask your AI app for a new link.');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.reason, 'link_not_found');

  const expired = await newLink(client);
  await McpUploadLink.updateOne({ _id: expired.uploadLinkId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  const late = await upload(expired.token, 'late.pdf');
  assert.equal(late.status, 410);
  assert.equal(late.body.reason, 'link_expired');
  assert.equal((await info(expired.token)).status, 410);
  assert.equal((await ok(client, 'list_upload_link_files', { uploadLinkId: expired.uploadLinkId })).open, false);

  const revokable = await McpGrant.create({ admin: olga._id, clientId: 'client-revoke', clientName: 'Gemini', scopes: ['admin.read', 'admin.write'] });
  const revokedClient = await connect(revokable);
  const orphan = await newLink(revokedClient);
  await McpGrant.updateOne({ _id: revokable._id }, { $set: { revokedAt: new Date() } });
  const refused = await upload(orphan.token, 'orphan.pdf');
  assert.equal(refused.status, 410);
  assert.equal(refused.body.reason, 'connection_ended');
  assert.equal(await AdminAttachment.countDocuments({ uploadLink: orphan.uploadLinkId }), 0);

  process.env.MCP_ENABLED = 'false';
  try {
    const off = await upload(link.token, 'off.pdf');
    assert.equal(off.status, 503);
  } finally {
    process.env.MCP_ENABLED = 'true';
  }
});

test('previews attach only this connection\'s uploads, list them, and the email goes out with the file', async () => {
  const client = await connect(olgaGrant);
  const link = await newLink(client);
  const mine = (await upload(link.token, 'handbook.pdf', 'HANDBOOK-CONTENT-123')).body;

  const otherClient = await connect(otherGrant);
  const otherLink = await newLink(otherClient);
  const theirs = (await upload(otherLink.token, 'theirs.pdf')).body;
  const dashboardKey = `admin-attachments/${String(olga._id)}/dash.pdf`;
  fakeR2.store.set(dashboardKey, Buffer.from('dash'));
  const dashboard = await AdminAttachment.create({ uploadedBy: olga._id, originalName: 'dash.pdf', mimeType: 'application/pdf', sizeBytes: 4, path: dashboardKey });

  const base = { userId: String(ada._id), title: 'Your handbook', body: 'Please read it.' };
  for (const id of [String(dashboard._id), theirs.attachmentId]) {
    const refused = await call(client, 'preview_email_to_user', { ...base, attachmentIds: [id] });
    assert.equal(refused.isError, true);
    assert.equal(reasonOf(refused), 'attachment_not_allowed');
  }

  const plain = await ok(client, 'preview_email_to_user', base);
  assert.ok(plain.notIncluded.includes('No attachments (use create_upload_link to add files)'));
  assert.deepEqual(plain.attachments, []);

  const previewResult = await call(client, 'preview_email_to_user', { ...base, attachmentIds: [mine.attachmentId] });
  assert.ok(!previewResult.isError, text(previewResult));
  const preview = previewResult.structuredContent as Structured;
  assert.deepEqual(preview.attachments, [{ attachmentId: mine.attachmentId, name: 'handbook.pdf', size: 20 }]);
  assert.ok(!preview.notIncluded.some((line: string) => line.startsWith('No attachments')));
  assert.match(text(previewResult), /Attachments \(1\): handbook\.pdf \(20 B\)/);

  const before = mails.length;
  const sent = await ok(client, 'send_email_to_user', { confirmationToken: preview.confirmationToken });
  assert.equal(sent.status, 'sent');
  await waitForMails(before + 1);
  const mail = mails[mails.length - 1];
  assert.match(mail.raw, /filename="?handbook\.pdf/);
  assert.ok(mail.raw.includes(Buffer.from('HANDBOOK-CONTENT-123').toString('base64')));

  const group = await UserGroup.create({ name: 'Joiners', members: [ada._id, bob._id], createdBy: olga._id });
  const groupPreview = await ok(client, 'preview_group_email', {
    groupId: String(group._id),
    mode: 'separate',
    title: 'Hi {{firstName}}',
    body: 'See attached.',
    attachmentIds: [mine.attachmentId],
  });
  assert.deepEqual(groupPreview.attachments.map((file: Structured) => file.name), ['handbook.pdf']);
  const groupRefused = await call(client, 'preview_group_email', {
    groupId: String(group._id),
    mode: 'combined',
    title: 'Hi',
    body: 'x',
    attachmentIds: [String(dashboard._id)],
  });
  assert.equal(reasonOf(groupRefused), 'attachment_not_allowed');
});

test('send re-checks the attachments and keeps the token when one is no longer allowed', async () => {
  const client = await connect(olgaGrant);
  const link = await newLink(client);
  const file = (await upload(link.token, 'late-change.pdf')).body;
  const preview = await ok(client, 'preview_email_to_user', {
    userId: String(bob._id),
    title: 'Docs',
    body: 'Here.',
    attachmentIds: [file.attachmentId],
  });
  await AdminAttachment.updateOne({ _id: file.attachmentId }, { $set: { source: 'dashboard' } });
  const before = mails.length;
  const refused = await call(client, 'send_email_to_user', { confirmationToken: preview.confirmationToken });
  assert.equal(reasonOf(refused), 'attachment_not_allowed');
  const record = await McpConfirmation.findOne({ tokenHash: sha256(preview.confirmationToken) }).lean();
  assert.equal(record?.usedAt, undefined);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(mails.length, before);

  await AdminAttachment.updateOne({ _id: file.attachmentId }, { $set: { source: 'mcp_link' } });
  const sent = await ok(client, 'send_email_to_user', { confirmationToken: preview.confirmationToken });
  assert.equal(sent.status, 'sent');
});

test('drafts take upload-link files and the dashboard send includes them', async () => {
  const client = await connect(olgaGrant);
  const link = await newLink(client, 'Onboarding documents for Bob');
  const file = (await upload(link.token, 'policy.pdf', 'POLICY-BYTES-9')).body;
  const created = await ok(client, 'create_onboarding_draft', {
    userId: String(bob._id),
    company: 'nksecurities',
    location: 'gurugram',
    department: 'tech',
    employmentType: 'full_time',
    expirationDate: '2099-06-01',
    attachmentIds: [file.attachmentId],
    sheetId: null,
    driveId: null,
    replyToEmailId: null,
    userAnsweredOptionalItems: true,
  });
  assert.deepEqual(created.draft.attachments, [{ attachmentId: file.attachmentId, name: 'policy.pdf', size: 14 }]);
  assert.deepEqual(created.missing, []);
  assert.ok(!created.notIncluded.some((line: string) => line.startsWith('No attachments')));

  const refused = await call(client, 'update_onboarding_draft', { draftId: created.draft.id, attachmentIds: [String(new Types.ObjectId())] });
  assert.equal(reasonOf(refused), 'attachment_not_allowed');

  const { sendDraft } = await import('../../src/services/admin/onboarding-drafts.service');
  const sender = await User.create({ email: 'sender@x.com', firstName: 'Sam', lastName: 'Sender', isAdmin: true });
  const before = mails.length;
  const result = await sendDraft({ admin: sender, permissions: [Permission.ManageOnboardings] }, created.draft.id);
  assert.equal(result.status, 'sent');
  await waitForMails(before + 1);
  const mail = mails[mails.length - 1];
  assert.match(mail.raw, /filename="?policy\.pdf/);
  assert.ok(mail.raw.includes(Buffer.from('POLICY-BYTES-9').toString('base64')));
});
