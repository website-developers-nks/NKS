import test, { before, after, beforeEach } from 'node:test';
import '../helpers/r2-env';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { Server } from 'node:http';
import mongoose from 'mongoose';
import { startTestDb } from '../helpers/db';
import { User, IUser } from '../../src/db/models/user.model';
import { Permission, PermissionGroup } from '../../src/db/models/permission-group.model';
import { McpClient } from '../../src/db/models/mcp-client.model';
import { McpGrant, IMcpGrant } from '../../src/db/models/mcp-grant.model';
import { McpToken } from '../../src/db/models/mcp-token.model';
import { McpUsage } from '../../src/db/models/mcp-usage.model';
import { RateLimitHit } from '../../src/db/models/rate-limit-hit.model';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { UserGroup } from '../../src/db/models/user-group.model';
import { ScheduledEmail, ScheduledEmailStatus } from '../../src/db/models/scheduled-email.model';
import { getMcpConfig } from '../../src/mcp/config';
import { issueTokens } from '../../src/mcp/auth/provider';
import { recordAudit, adminActor } from '../../src/services/audit-log.service';

const PUBLIC_BASE = 'https://admin.example.com';
const LOOPBACK_REDIRECT = 'http://127.0.0.1:5555/callback';

let stopDb: () => Promise<void>;
let server: Server;
let base: string;
let ada: IUser;
let bob: IUser;
let root: IUser;
let clientId: string;

function cookie(admin: IUser): string {
  return `admin-auth=${admin.authKey}`;
}

function api(path: string, admin: IUser | undefined, init: RequestInit = {}) {
  const headers: Record<string, string> = { Accept: 'application/json', Origin: PUBLIC_BASE };
  if (admin) headers.Cookie = cookie(admin);
  return fetch(`${base}/api/admin${path}`, { ...init, headers: { ...headers, ...(init.headers as Record<string, string>) } });
}

function ping(token: string) {
  return fetch(`${base}/api/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
}

function refresh(refreshToken: string) {
  return fetch(`${base}/api/mcp/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken }).toString(),
  });
}

async function grantFor(admin: IUser, name = 'Claude', id = clientId): Promise<IMcpGrant> {
  return McpGrant.create({ admin: admin._id, clientId: id, clientName: name, scopes: ['admin.read', 'admin.write'] });
}

before(async () => {
  process.env.MCP_ENABLED = 'true';
  process.env.PUBLIC_BASE_URL = PUBLIC_BASE;
  process.env.MCP_ALLOW_LOCALHOST_REDIRECTS = 'true';
  process.env.MCP_REDIRECT_ALLOWLIST = '';
  process.env.CORS_ORIGINS = PUBLIC_BASE;

  const db = await startTestDb();
  stopDb = db.stop;
  await Promise.all([
    User.init(),
    McpGrant.init(),
    McpToken.init(),
    McpClient.init(),
    McpUsage.init(),
    RateLimitHit.init(),
    AuditLog.init(),
  ]);

  const app = (await import('../../src/app')).default;
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const aiGroup = await PermissionGroup.create({
    name: 'AI users',
    permissions: [Permission.UseAiConnector, Permission.EmailUsers, Permission.ViewAuditLogs],
  });
  const owners = await PermissionGroup.create({ name: 'Owners', permissions: [Permission.ManagePermissions] });
  const now = new Date();
  ada = await User.create({ email: 'ada@x.com', firstName: 'Ada', lastName: 'Admin', isAdmin: true, permissionGroup: aiGroup._id, authKey: 'key-ada', lastLoginAt: now });
  bob = await User.create({ email: 'bob@x.com', firstName: 'Bob', lastName: 'Boss', isAdmin: true, permissionGroup: aiGroup._id, authKey: 'key-bob', lastLoginAt: now });
  root = await User.create({ email: 'root@x.com', firstName: 'Root', lastName: 'Owner', isAdmin: true, permissionGroup: owners._id, authKey: 'key-root', lastLoginAt: now });

  const register = await fetch(`${base}/api/mcp/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Claude',
      redirect_uris: [LOOPBACK_REDIRECT],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  assert.equal(register.status, 201);
  clientId = ((await register.json()) as { client_id: string }).client_id;
});

beforeEach(async () => {
  await Promise.all([McpGrant.deleteMany({}), McpToken.deleteMany({})]);
});

after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (stopDb) await stopDb();
});

test('GET /ai-grants lists my apps and needs the session and use_ai_connector', async () => {
  const grant = await grantFor(ada, 'Claude Desktop');
  await grantFor(bob, 'Bob app', 'bob-client');

  const unauth = await api('/ai-grants', undefined);
  assert.equal(unauth.status, 401);

  const res = await api('/ai-grants', ada);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { grants: Array<Record<string, unknown>> };
  const mine = body.grants.find((item) => item.id === String(grant._id));
  assert.ok(mine);
  assert.equal(mine.clientName, 'Claude Desktop');
  assert.deepEqual(mine.scopes, ['admin.read', 'admin.write']);
  assert.ok(body.grants.every((item) => item.clientName !== 'Bob app'));

  const denied = await api('/ai-grants', root);
  assert.equal(denied.status, 403);
  assert.equal(((await denied.json()) as { reason: string }).reason, 'missing_permission');

});

test('DELETE /ai-grants/:id kills the access token at /api/mcp and the refresh token at /token', async () => {
  const grant = await grantFor(ada);
  const tokens = await issueTokens(grant, ['admin.read', 'admin.write'], undefined, { config: getMcpConfig() });
  const before = await ping(tokens.access_token);
  assert.equal(before.status, 200);
  await before.arrayBuffer();

  const res = await api(`/ai-grants/${grant._id}`, ada, { method: 'DELETE' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: String(grant._id), revoked: true });

  const after = await ping(tokens.access_token);
  assert.equal(after.status, 401);
  await after.arrayBuffer();

  const refreshed = await refresh(tokens.refresh_token!);
  assert.equal(refreshed.status, 400);
  assert.equal(((await refreshed.json()) as { error: string }).error, 'invalid_grant');

  const audit = await AuditLog.findOne({ action: AuditAction.AiRevoked, targetId: String(grant._id) }).lean();
  assert.equal(audit?.actorEmail, 'ada@x.com');
  assert.ok(audit?.ip);

  const again = await api(`/ai-grants/${grant._id}`, ada, { method: 'DELETE' });
  assert.equal(again.status, 404);

});

test('another admin\'s app: 403 without manage_permissions, listed and revocable with it', async () => {
  const grant = await grantFor(bob, 'ChatGPT');

  const notMine = await api(`/ai-grants/${grant._id}`, ada, { method: 'DELETE' });
  assert.equal(notMine.status, 403);
  assert.equal((await McpGrant.findById(grant._id).lean())?.revokedAt, undefined);

  const allDenied = await api('/ai-grants/all', ada);
  assert.equal(allDenied.status, 403);

  const all = await api('/ai-grants/all', root);
  assert.equal(all.status, 200);
  const body = (await all.json()) as { grants: Array<{ id: string; clientName: string; admin: { name: string; email: string } }> };
  const row = body.grants.find((item) => item.id === String(grant._id));
  assert.equal(row?.clientName, 'ChatGPT');
  assert.equal(row?.admin.email, 'bob@x.com');
  assert.equal(row?.admin.name, 'Bob Boss');

  const revoked = await api(`/ai-grants/${grant._id}`, root, { method: 'DELETE' });
  assert.equal(revoked.status, 200);
  assert.equal(String((await McpGrant.findById(grant._id).lean())?.revokedBy), String(root._id));

  const bad = await api('/ai-grants/not-an-id', root, { method: 'DELETE' });
  assert.equal(bad.status, 400);

});

async function opsAdmin(): Promise<IUser> {
  const existing = await User.findOne({ email: 'ops@x.com' });
  if (existing) return existing;
  const group = await PermissionGroup.create({
    name: 'Ops',
    permissions: [Permission.DeleteUsers, Permission.ManagePermissions],
  });
  return User.create({ email: 'ops@x.com', firstName: 'Ops', lastName: 'Lead', isAdmin: true, permissionGroup: group._id, authKey: 'key-ops', lastLoginAt: new Date() });
}

async function connectedAdmin(email: string) {
  const group = await PermissionGroup.findOne({ name: 'AI users' });
  const user = await User.create({ email, firstName: 'Gone', lastName: 'Soon', isAdmin: true, permissionGroup: group!._id });
  const grant = await grantFor(user, 'Claude');
  const tokens = await issueTokens(grant, ['admin.read', 'admin.write'], undefined, { config: getMcpConfig() });
  return { user, grant, tokens };
}

async function assertDisconnected(grant: IMcpGrant, tokens: { access_token: string; refresh_token?: string }) {
  assert.ok((await McpGrant.findById(grant._id).lean())?.revokedAt);
  const live = await McpToken.countDocuments({ grant: grant._id, revokedAt: { $exists: false } });
  assert.equal(live, 0);
  const pinged = await ping(tokens.access_token);
  assert.equal(pinged.status, 401);
  await pinged.arrayBuffer();
  const refreshed = await refresh(tokens.refresh_token!);
  assert.equal(refreshed.status, 400);
  assert.equal(((await refreshed.json()) as { error: string }).error, 'invalid_grant');
}

test('deleting an admin disconnects their AI apps and keeps the delete response unchanged', async () => {
  const ops = await opsAdmin();
  const { user, grant, tokens } = await connectedAdmin('gone@x.com');
  await AuditLog.deleteMany({ action: AuditAction.AiRevoked });

  const res = await api(`/users/${user._id}`, ops, { method: 'DELETE' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: String(user._id), deleted: true, onboardings: 0, documents: 0, queuedEmails: 0 });

  await assertDisconnected(grant, tokens);
  const audit = await AuditLog.findOne({ action: AuditAction.AiRevoked, targetId: String(grant._id) }).lean();
  assert.equal(audit?.actorEmail, 'ops@x.com');
  const meta = audit?.meta as Record<string, unknown>;
  assert.equal(meta.reason, 'admin_deleted');
  assert.equal(meta.ownerEmail, 'gone@x.com');
  assert.equal(meta.tokensRevoked, 2);
});

test('moving an admin to a group without use_ai_connector disconnects their AI apps', async () => {
  const ops = await opsAdmin();
  const { user, grant, tokens } = await connectedAdmin('moved@x.com');
  const plain = await PermissionGroup.create({ name: 'Mailers', permissions: [Permission.EmailUsers] });
  const aiGroup = await PermissionGroup.findOne({ name: 'AI users' });

  const keep = await api(`/users/${user._id}/permission-group`, ops, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissionGroupId: String(aiGroup!._id) }),
  });
  assert.equal(keep.status, 200);
  await keep.arrayBuffer();
  assert.equal((await McpGrant.findById(grant._id).lean())?.revokedAt, undefined);

  const res = await api(`/users/${user._id}/permission-group`, ops, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissionGroupId: String(plain._id) }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: String(user._id), permissionGroup: { id: String(plain._id), name: 'Mailers' } });

  await assertDisconnected(grant, tokens);
  const audit = await AuditLog.findOne({ action: AuditAction.AiRevoked, targetId: String(grant._id) }).lean();
  assert.equal((audit?.meta as Record<string, unknown>).reason, 'permission_removed');
});

test('GET /audit-logs?viaAi=true only returns entries done via AI', async () => {
  await AuditLog.deleteMany({});
  await recordAudit({ action: AuditAction.UserCreated, actor: adminActor(ada), target: { label: 'dashboard' } });
  await recordAudit({
    action: AuditAction.UserCreated,
    actor: adminActor(ada, { kind: 'mcp', clientName: 'Claude', grantId: 'g1' }),
    target: { label: 'via ai' },
  });

  const all = await api('/audit-logs', ada);
  assert.equal(((await all.json()) as { total: number }).total, 2);

  const res = await api('/audit-logs?viaAi=true', ada);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { total: number; entries: Array<{ targetLabel: string; actorLabel: string }> };
  assert.equal(body.total, 1);
  assert.equal(body.entries[0].targetLabel, 'via ai');
  assert.equal(body.entries[0].actorLabel, 'Ada Admin (via Claude)');
});

test('email history marks AI sends and leaves dashboard sends unchanged', async () => {
  const person = await User.create({ email: 'pat@x.com', firstName: 'Pat', lastName: 'Person' });
  const group = await UserGroup.create({ name: 'Team', members: [person._id], createdBy: ada._id });
  const common = {
    contentHtml: '<p>Hi</p>',
    scheduledAt: new Date(),
    sentAt: new Date(),
    status: ScheduledEmailStatus.Sent,
    createdBy: ada._id,
  };
  const viaAi = await ScheduledEmail.create({ ...common, title: 'From AI', user: person._id, userGroup: group._id, createdVia: 'ai', mcpClientName: '<b>Claude</b>' });
  const manual = await ScheduledEmail.create({ ...common, title: 'From dashboard', user: person._id, userGroup: group._id, createdVia: 'dashboard' });

  const aiDetail = (await (await api(`/users/${person._id}/emails/${viaAi._id}`, ada)).json()) as Record<string, unknown>;
  assert.equal(aiDetail.createdVia, 'ai');
  assert.equal(aiDetail.mcpClientName, '<b>Claude</b>');

  const manualDetail = (await (await api(`/users/${person._id}/emails/${manual._id}`, ada)).json()) as Record<string, unknown>;
  assert.equal(manualDetail.title, 'From dashboard');
  assert.equal('createdVia' in manualDetail, false);
  assert.equal('mcpClientName' in manualDetail, false);

  const history = (await (await api(`/user-groups/${group._id}/emails`, ada)).json()) as Array<Record<string, unknown>>;
  const aiRow = history.find((row) => row.title === 'From AI');
  const manualRow = history.find((row) => row.title === 'From dashboard');
  assert.equal(aiRow?.createdVia, 'ai');
  assert.equal(aiRow?.mcpClientName, '<b>Claude</b>');
  assert.equal(manualRow && 'createdVia' in manualRow, false);
  assert.equal(manualRow && 'mcpClientName' in manualRow, false);
  assert.ok(mongoose.isValidObjectId(String(manualRow?.id)));
});
