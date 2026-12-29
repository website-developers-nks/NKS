import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { Server } from 'node:http';
import mongoose from 'mongoose';
import { startTestDb } from '../helpers/db';
import { startTestSmtp, CapturedMail } from '../helpers/smtp';
import { User, IUser } from '../../src/db/models/user.model';
import { Permission, PermissionGroup } from '../../src/db/models/permission-group.model';
import { McpClient } from '../../src/db/models/mcp-client.model';
import { McpGrant } from '../../src/db/models/mcp-grant.model';
import { McpAuthCode } from '../../src/db/models/mcp-auth-code.model';
import { McpAuthRequest } from '../../src/db/models/mcp-auth-request.model';
import { AdminLoginOtp } from '../../src/db/models/admin-login-otp.model';
import { RateLimitHit } from '../../src/db/models/rate-limit-hit.model';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { randomToken, sha256 } from '../../src/mcp/auth/secrets';
import { McpToken } from '../../src/db/models/mcp-token.model';
import { getMcpConfig } from '../../src/mcp/config';
import { issueTokens } from '../../src/mcp/auth/provider';
import { verifyToken } from '../../src/mcp/auth/verify-token';
import { hashPassword } from '../../src/lib/password';

const PUBLIC_BASE = 'https://admin.example.com';
const SITE = 'http://localhost:8899';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback?keep=1';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const PASSWORD = 'correct-horse-battery';

let stopDb: () => Promise<void>;
let stopSmtp: () => Promise<void>;
let mails: CapturedMail[];
let server: Server;
let base: string;
let aiAdmin: IUser;
let plainAdmin: IUser;
let aiGroupId: mongoose.Types.ObjectId;

async function waitForMails(count: number) {
  for (let i = 0; i < 200 && mails.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 20));
}

function otpFrom(mail: CapturedMail): string {
  const body = mail.raw.split(/\r?\n\r?\n/).slice(1).join('\n').replace(/=\r?\n/g, '');
  const match = /\b(\d{6})\b/.exec(body);
  assert.ok(match, 'otp not found in email');
  return match[1];
}

async function newRequest(options: { scopes?: string[]; state?: string; clientId?: string; expiresInMs?: number } = {}) {
  const id = randomToken('');
  await McpAuthRequest.create({
    requestIdHash: sha256(id),
    clientId: options.clientId ?? 'client-1',
    redirectUri: REDIRECT,
    codeChallenge: CHALLENGE,
    scopes: options.scopes ?? [],
    state: options.state ?? 'state-xyz',
    resource: `${PUBLIC_BASE}/api/mcp`,
    expiresAt: new Date(Date.now() + (options.expiresInMs ?? 600_000)),
  });
  return id;
}

interface CallResult {
  status: number;
  body: Record<string, unknown>;
  cookies: string[];
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  options: { cookie?: string; origin?: string | null } = {},
): Promise<CallResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const origin = options.origin === undefined ? PUBLIC_BASE : options.origin;
  if (origin) headers.Origin = origin;
  if (options.cookie) headers.Cookie = options.cookie;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed, cookies: res.headers.getSetCookie() };
}

function cookieValue(cookies: string[], name: string): string | undefined {
  const line = cookies.find((c) => c.startsWith(`${name}=`));
  return line ? decodeURIComponent(line.split(';')[0].slice(name.length + 1)) : undefined;
}

async function consentLogin(requestId: string, email = 'ai@x.com'): Promise<string> {
  const before = mails.length;
  const login = await call('POST', '/api/mcp/oauth/login', { requestId, email, password: PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.deepEqual(login.body, { otpRequired: true });
  await waitForMails(before + 1);
  const otp = otpFrom(mails[mails.length - 1]);
  const verify = await call('POST', '/api/mcp/oauth/verify-otp', { requestId, otp });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  const line = verify.cookies.find((c) => c.startsWith('mcp-consent='));
  assert.ok(line, 'consent cookie set');
  assert.match(line, /HttpOnly/i);
  assert.match(line, /SameSite=Lax/i);
  assert.match(line, /Path=\/api\/mcp\/oauth/i);
  const maxAge = Number(/Max-Age=(\d+)/i.exec(line)?.[1]);
  assert.ok(maxAge > 0 && maxAge <= 600, `max-age ${maxAge}`);
  return `mcp-consent=${cookieValue(verify.cookies, 'mcp-consent')}`;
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
  process.env.CORS_ORIGINS = `${SITE},${PUBLIC_BASE}`;
  process.env.MCP_ENABLED = 'true';
  process.env.PUBLIC_BASE_URL = PUBLIC_BASE;
  process.env.MCP_ALLOW_LOCALHOST_REDIRECTS = 'true';
  process.env.MCP_REDIRECT_ALLOWLIST = 'https://claude.ai/api/mcp/auth_callback';

  const db = await startTestDb();
  stopDb = db.stop;
  await Promise.all([User.init(), McpGrant.init(), McpAuthRequest.init(), McpAuthCode.init(), McpClient.init()]);

  const app = (await import('../../src/app')).default;
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const passwordHash = await hashPassword(PASSWORD);
  const aiGroup = await PermissionGroup.create({ name: 'AI admins', permissions: [Permission.ManageUsers, Permission.UseAiConnector] });
  aiGroupId = aiGroup._id as mongoose.Types.ObjectId;
  const plainGroup = await PermissionGroup.create({ name: 'Plain admins', permissions: [Permission.ManageUsers] });
  aiAdmin = await User.create({
    email: 'ai@x.com',
    firstName: 'Ada',
    lastName: 'Admin',
    isAdmin: true,
    passwordHash,
    permissionGroup: aiGroup._id,
    authKey: 'dash-key-ai',
    lastLoginAt: new Date(),
  });
  plainAdmin = await User.create({
    email: 'plain@x.com',
    firstName: 'Pat',
    lastName: 'Plain',
    isAdmin: true,
    passwordHash,
    permissionGroup: plainGroup._id,
    authKey: 'dash-key-plain',
    lastLoginAt: new Date(),
  });
  await McpClient.create({ clientId: 'client-1', clientName: 'Claude', redirectUris: [REDIRECT] });
});

beforeEach(async () => {
  await RateLimitHit.deleteMany({});
  process.env.MCP_ENABLED = 'true';
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await stopDb();
  await stopSmtp();
});

test('full flow via consent login returns a code and the original state without touching the dashboard session', async () => {
  const before = await User.findById(aiAdmin._id).lean();
  const requestId = await newRequest({ scopes: ['admin.read'], state: 'abc 123' });

  const anonymous = await call('GET', `/api/mcp/oauth/requests/${encodeURIComponent(requestId)}`);
  assert.equal(anonymous.status, 200);
  assert.equal(anonymous.body.clientName, 'Claude');
  assert.equal(anonymous.body.redirectHost, 'claude.ai');
  assert.deepEqual(anonymous.body.scopes, ['admin.read']);
  assert.equal(anonymous.body.signedIn, null);

  const cookie = await consentLogin(requestId);

  const signedIn = await call('GET', `/api/mcp/oauth/requests/${encodeURIComponent(requestId)}`, undefined, { cookie });
  assert.deepEqual(signedIn.body.signedIn, {
    name: 'Ada Admin',
    email: 'ai@x.com',
    permissionGroup: 'AI admins',
    hasAiPermission: true,
  });

  const decision = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'] }, { cookie });
  assert.equal(decision.status, 200, JSON.stringify(decision.body));
  const redirect = new URL(String(decision.body.redirect));
  assert.equal(`${redirect.origin}${redirect.pathname}`, 'https://claude.ai/api/mcp/auth_callback');
  assert.equal(redirect.searchParams.get('keep'), '1');
  assert.equal(redirect.searchParams.get('state'), 'abc 123');
  const code = redirect.searchParams.get('code');
  assert.ok(code);

  const stored = await McpAuthCode.findOne({ codeHash: sha256(code) }).lean();
  assert.ok(stored);
  assert.deepEqual(stored.scopes, ['admin.read']);
  const grant = await McpGrant.findOne({ admin: aiAdmin._id, clientId: 'client-1' }).lean();
  assert.ok(grant);
  assert.deepEqual(grant.scopes, ['admin.read']);
  assert.equal(grant.clientName, 'Claude');
  assert.equal(String(stored.grant), String(grant._id));
  assert.equal((await McpClient.findOne({ clientId: 'client-1' }).lean())?.hasGrant, true);

  const afterUser = await User.findById(aiAdmin._id).lean();
  assert.equal(afterUser?.authKey, before?.authKey);
  assert.equal(afterUser?.lastLoginAt?.getTime(), before?.lastLoginAt?.getTime());

  const connected = await AuditLog.findOne({ action: AuditAction.AiConnected }).sort({ createdAt: -1 }).lean();
  assert.ok(connected);
  assert.equal(String(connected.actorUserId), String(aiAdmin._id));
  assert.equal((connected.meta as Record<string, unknown>).clientName, 'Claude');
  assert.deepEqual((connected.meta as Record<string, unknown>).scopes, ['admin.read']);
  const success = await AuditLog.findOne({ action: AuditAction.LoginSuccess, actorUserId: aiAdmin._id }).sort({ createdAt: -1 }).lean();
  assert.equal((success?.meta as Record<string, unknown> | undefined)?.via, 'ai_consent');

  const reuse = await call('GET', `/api/mcp/oauth/requests/${encodeURIComponent(requestId)}`, undefined, { cookie });
  assert.equal(reuse.status, 404);
  assert.equal(reuse.body.reason, 'request_not_found');
});

test('the consent session only works for its own request', async () => {
  const first = await newRequest();
  const cookie = await consentLogin(first);
  const second = await newRequest();
  const res = await call('POST', '/api/mcp/oauth/decision', { requestId: second, decision: 'allow', scopes: ['admin.read'] }, { cookie });
  assert.equal(res.status, 401);
  const view = await call('GET', `/api/mcp/oauth/requests/${encodeURIComponent(second)}`, undefined, { cookie });
  assert.equal(view.body.signedIn, null);
});

test('dashboard cookie path skips login and allows read and actions when no scope was requested', async () => {
  const requestId = await newRequest({ scopes: [] });
  const cookie = 'admin-auth=dash-key-ai';
  const view = await call('GET', `/api/mcp/oauth/requests/${encodeURIComponent(requestId)}`, undefined, { cookie });
  assert.equal(view.status, 200);
  assert.equal((view.body.signedIn as Record<string, unknown>).email, 'ai@x.com');
  const res = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read', 'admin.write'] }, { cookie });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const code = new URL(String(res.body.redirect)).searchParams.get('code');
  const stored = await McpAuthCode.findOne({ codeHash: sha256(String(code)) }).lean();
  assert.deepEqual(stored?.scopes, ['admin.read', 'admin.write']);
  const grant = await McpGrant.findOne({ admin: aiAdmin._id, clientId: 'client-1' }).lean();
  assert.deepEqual(grant?.scopes, ['admin.read', 'admin.write']);
});

test('an expired dashboard session is not accepted', async () => {
  await User.updateOne({ _id: plainAdmin._id }, { $set: { permissionGroup: aiGroupId, lastLoginAt: new Date(Date.now() - 365 * 24 * 3600 * 1000) } });
  try {
    const requestId = await newRequest();
    const res = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'] }, { cookie: 'admin-auth=dash-key-plain' });
    assert.equal(res.status, 401);
  } finally {
    await User.updateOne({ _id: plainAdmin._id }, { $set: { permissionGroup: (await PermissionGroup.findOne({ name: 'Plain admins' }))!._id, lastLoginAt: new Date() } });
  }
});

test('deny redirects with access_denied and the state', async () => {
  const requestId = await newRequest({ state: 's-1' });
  const res = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'deny', scopes: [] }, { cookie: 'admin-auth=dash-key-ai' });
  assert.equal(res.status, 200);
  const redirect = new URL(String(res.body.redirect));
  assert.equal(redirect.searchParams.get('error'), 'access_denied');
  assert.equal(redirect.searchParams.get('state'), 's-1');
  assert.equal(redirect.searchParams.get('code'), null);
  assert.equal(redirect.searchParams.get('keep'), '1');
  const again = await call('GET', `/api/mcp/oauth/requests/${encodeURIComponent(requestId)}`);
  assert.equal(again.status, 404);
});

test('deny works before sign-in but allow still needs an admin', async () => {
  const requestId = await newRequest({ state: 'anon' });
  const allow = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'] });
  assert.equal(allow.status, 401);
  assert.equal(allow.body.reason, 'not_signed_in');
  const deny = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'deny', scopes: [] });
  assert.equal(deny.status, 200, JSON.stringify(deny.body));
  const redirect = new URL(String(deny.body.redirect));
  assert.equal(redirect.searchParams.get('error'), 'access_denied');
  assert.equal(redirect.searchParams.get('state'), 'anon');
  const again = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'deny', scopes: [] });
  assert.equal(again.status, 404);
  const noOrigin = await call('POST', '/api/mcp/oauth/decision', { requestId: await newRequest(), decision: 'deny', scopes: [] }, { origin: null });
  assert.equal(noOrigin.status, 403);
});

test('admin without use_ai_connector gets 403 missing_ai_permission', async () => {
  const requestId = await newRequest();
  const view = await call('GET', `/api/mcp/oauth/requests/${encodeURIComponent(requestId)}`, undefined, { cookie: 'admin-auth=dash-key-plain' });
  assert.equal((view.body.signedIn as Record<string, unknown>).hasAiPermission, false);
  const res = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'] }, { cookie: 'admin-auth=dash-key-plain' });
  assert.equal(res.status, 403);
  assert.equal(res.body.reason, 'missing_ai_permission');
  assert.equal(await McpGrant.countDocuments({ admin: plainAdmin._id }), 0);
});

test('a used request is refused the second time and a double submit mints one code', async () => {
  const requestId = await newRequest();
  const cookie = 'admin-auth=dash-key-ai';
  const codesBefore = await McpAuthCode.countDocuments();
  const [a, b] = await Promise.all([
    call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'] }, { cookie }),
    call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'] }, { cookie }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 404]);
  assert.equal(await McpAuthCode.countDocuments(), codesBefore + 1);
  const third = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'] }, { cookie });
  assert.equal(third.status, 404);
  assert.equal(third.body.reason, 'request_not_found');
});

test('an expired request is not found', async () => {
  const requestId = await newRequest({ expiresInMs: -1000 });
  const res = await call('GET', `/api/mcp/oauth/requests/${encodeURIComponent(requestId)}`);
  assert.equal(res.status, 404);
  assert.equal(res.body.reason, 'request_not_found');
});

test('POSTs need a trusted Origin', async () => {
  const requestId = await newRequest();
  const cookie = 'admin-auth=dash-key-ai';
  const missing = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'] }, { cookie, origin: null });
  assert.equal(missing.status, 403);
  const wrong = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'] }, { cookie, origin: 'https://evil.example' });
  assert.equal(wrong.status, 403);
  const login = await call('POST', '/api/mcp/oauth/login', { requestId, email: 'ai@x.com', password: PASSWORD }, { origin: null });
  assert.equal(login.status, 403);
  const site = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'] }, { cookie, origin: SITE });
  assert.equal(site.status, 200, JSON.stringify(site.body));
});

test('write scope is refused when only read was requested and scopes are validated', async () => {
  const requestId = await newRequest({ scopes: ['admin.read'] });
  const cookie = 'admin-auth=dash-key-ai';
  const write = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read', 'admin.write'] }, { cookie });
  assert.equal(write.status, 400);
  const empty = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: [] }, { cookie });
  assert.equal(empty.status, 400);
  const noRead = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.write'] }, { cookie });
  assert.equal(noRead.status, 400);
  const unknown = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read', 'root'] }, { cookie });
  assert.equal(unknown.status, 400);
  const badDecision = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'maybe', scopes: ['admin.read'] }, { cookie });
  assert.equal(badDecision.status, 400);
  const ok = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'] }, { cookie });
  assert.equal(ok.status, 200);
});

test('a revoked grant is restored with the new scopes', async () => {
  await McpClient.create({ clientId: 'client-2', clientName: 'ChatGPT', redirectUris: [REDIRECT] });
  await McpGrant.create({
    admin: aiAdmin._id,
    clientId: 'client-2',
    clientName: 'ChatGPT',
    scopes: ['admin.read', 'admin.write'],
    revokedAt: new Date(),
    revokedBy: plainAdmin._id,
  });
  const requestId = await newRequest({ clientId: 'client-2' });
  const res = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'] }, { cookie: 'admin-auth=dash-key-ai' });
  assert.equal(res.status, 200);
  const grant = await McpGrant.findOne({ admin: aiAdmin._id, clientId: 'client-2' }).lean();
  assert.equal(grant?.revokedAt, undefined);
  assert.equal(grant?.revokedBy, undefined);
  assert.deepEqual(grant?.scopes, ['admin.read']);
  assert.equal(await McpGrant.countDocuments({ admin: aiAdmin._id, clientId: 'client-2' }), 1);
});

test('re-approving a revoked grant kills tokens minted during the revoke race, but re-approving an active one does not', async () => {
  await McpClient.create({ clientId: 'client-3', clientName: 'Race', redirectUris: [REDIRECT] });
  const grant = await McpGrant.create({ admin: aiAdmin._id, clientId: 'client-3', clientName: 'Race', scopes: ['admin.read'] });
  const stray = await issueTokens(grant, ['admin.read'], undefined, { config: getMcpConfig() });
  await McpGrant.updateOne({ _id: grant._id }, { $set: { revokedAt: new Date() } });
  assert.equal(await McpToken.countDocuments({ grant: grant._id, revokedAt: { $exists: false } }), 2);

  const requestId = await newRequest({ clientId: 'client-3' });
  const res = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'] }, { cookie: 'admin-auth=dash-key-ai' });
  assert.equal(res.status, 200);
  assert.equal((await McpGrant.findById(grant._id).lean())?.revokedAt, undefined);
  assert.equal(await McpToken.countDocuments({ grant: grant._id, revokedAt: { $exists: false } }), 0);
  await assert.rejects(() => verifyToken(stray.access_token, { config: getMcpConfig() }));

  const live = await issueTokens(grant, ['admin.read'], undefined, { config: getMcpConfig() });
  const again = await newRequest({ clientId: 'client-3' });
  const second = await call('POST', '/api/mcp/oauth/decision', { requestId: again, decision: 'allow', scopes: ['admin.read'] }, { cookie: 'admin-auth=dash-key-ai' });
  assert.equal(second.status, 200);
  await verifyToken(live.access_token, { config: getMcpConfig() });
});

test('wrong password and wrong code keep the existing messages and audit entries', async () => {
  const requestId = await newRequest();
  const bad = await call('POST', '/api/mcp/oauth/login', { requestId, email: 'ai@x.com', password: 'nope-nope-nope' });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.error, 'Invalid credentials.');
  assert.ok(await AuditLog.findOne({ action: AuditAction.LoginFailed, actorEmail: 'ai@x.com' }));

  const noLogin = await call('POST', '/api/mcp/oauth/verify-otp', { requestId, otp: '123456' });
  assert.equal(noLogin.status, 400);

  const before = mails.length;
  const ok = await call('POST', '/api/mcp/oauth/login', { requestId, email: 'ai@x.com', password: PASSWORD });
  assert.equal(ok.status, 200);
  await waitForMails(before + 1);
  const otp = otpFrom(mails[mails.length - 1]);
  const wrong = await call('POST', '/api/mcp/oauth/verify-otp', { requestId, otp: otp === '000000' ? '111111' : '000000' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error, 'Invalid code.');
  assert.ok(await AuditLog.findOne({ action: AuditAction.LoginOtpFailed, actorUserId: aiAdmin._id }));
});

test('dashboard login keeps its behaviour after the extraction', async () => {
  const before = mails.length;
  const login = await call('POST', '/api/admin/login', { username: 'plain@x.com', password: PASSWORD }, { origin: SITE });
  assert.equal(login.status, 200);
  assert.deepEqual(login.body, { auth: false, otpRequired: true, userId: String(plainAdmin._id) });
  await waitForMails(before + 1);
  const record = await AdminLoginOtp.findOne({ userId: plainAdmin._id }).lean();
  assert.equal(otpFrom(mails[mails.length - 1]), record?.otp);
  const verify = await call('POST', '/api/admin/verify-login-otp', { userId: String(plainAdmin._id), otp: record?.otp }, { origin: SITE });
  assert.equal(verify.status, 200);
  assert.equal(verify.body.auth, true);
  const key = cookieValue(verify.cookies, 'admin-auth');
  assert.ok(key);
  const updated = await User.findById(plainAdmin._id).lean();
  assert.equal(updated?.authKey, key);
  assert.notEqual(key, 'dash-key-plain');
  await User.updateOne({ _id: plainAdmin._id }, { $set: { authKey: 'dash-key-plain' } });
});

test('every consent route answers 503 when the connector is turned off', async () => {
  process.env.MCP_ENABLED = 'false';
  const requestId = await newRequest();
  const view = await call('GET', `/api/mcp/oauth/requests/${encodeURIComponent(requestId)}`);
  assert.equal(view.status, 503);
  assert.equal(view.body.error, 'AI connector is turned off');
  const decision = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'deny', scopes: [] }, { cookie: 'admin-auth=dash-key-ai' });
  assert.equal(decision.status, 503);
});

async function approveWith(clientId: string, extra: Record<string, unknown>): Promise<CallResult> {
  const requestId = await newRequest({ clientId });
  return call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'], ...extra }, { cookie: 'admin-auth=dash-key-ai' });
}

test('the chosen connection duration sets the grant expiry, defaults to 1 day and is audited', async () => {
  await McpClient.create({ clientId: 'client-dur', clientName: 'Durations', redirectUris: [REDIRECT] });
  const cases: [string | undefined, number][] = [
    [undefined, 24 * 3600_000],
    ['1h', 3600_000],
    ['1d', 24 * 3600_000],
    ['7d', 7 * 24 * 3600_000],
    ['30d', 30 * 24 * 3600_000],
  ];
  for (const [duration, ms] of cases) {
    const startedAt = Date.now();
    const res = await approveWith('client-dur', duration === undefined ? {} : { duration });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const grant = await McpGrant.findOne({ admin: aiAdmin._id, clientId: 'client-dur' }).lean();
    assert.ok(grant?.expiresAt);
    assert.ok(grant.expiresAt.getTime() >= startedAt + ms && grant.expiresAt.getTime() <= Date.now() + ms, `${duration}`);
    assert.equal(grant.duration, duration ?? '1d');
    const audit = await AuditLog.findOne({ action: AuditAction.AiConnected, 'meta.clientId': 'client-dur' }).sort({ createdAt: -1, _id: -1 }).lean();
    assert.equal((audit?.meta as Record<string, unknown>).duration, duration ?? '1d');
  }
});

test('an unknown connection duration is refused with invalid_duration and keeps the request open', async () => {
  await McpClient.create({ clientId: 'client-bad-dur', clientName: 'Bad', redirectUris: [REDIRECT] });
  const requestId = await newRequest({ clientId: 'client-bad-dur' });
  for (const duration of ['2d', '', 3600, null, ['1d']]) {
    const res = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'], duration }, { cookie: 'admin-auth=dash-key-ai' });
    assert.equal(res.status, 400, JSON.stringify(duration));
    assert.equal(res.body.reason, 'invalid_duration');
  }
  assert.equal(await McpGrant.countDocuments({ clientId: 'client-bad-dur' }), 0);
  const ok = await call('POST', '/api/mcp/oauth/decision', { requestId, decision: 'allow', scopes: ['admin.read'], duration: '7d' }, { cookie: 'admin-auth=dash-key-ai' });
  assert.equal(ok.status, 200);
});

test('re-approval resets the connection expiry and duration', async () => {
  await McpClient.create({ clientId: 'client-reapprove', clientName: 'Again', redirectUris: [REDIRECT] });
  await McpGrant.create({
    admin: aiAdmin._id,
    clientId: 'client-reapprove',
    clientName: 'Again',
    scopes: ['admin.read'],
    expiresAt: new Date(Date.now() - 1000),
    duration: '1h',
  });
  const res = await approveWith('client-reapprove', { duration: '30d' });
  assert.equal(res.status, 200);
  const grant = await McpGrant.findOne({ admin: aiAdmin._id, clientId: 'client-reapprove' }).lean();
  assert.equal(grant?.duration, '30d');
  assert.ok(grant!.expiresAt!.getTime() > Date.now() + 29 * 24 * 3600_000);
});
