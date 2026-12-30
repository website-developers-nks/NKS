import test, { before, after, beforeEach } from 'node:test';
import '../helpers/r2-env';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { Server } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startTestDb } from '../helpers/db';
import { User, IUser } from '../../src/db/models/user.model';
import { Permission, PermissionGroup } from '../../src/db/models/permission-group.model';
import { McpClient } from '../../src/db/models/mcp-client.model';
import { McpGrant, IMcpGrant } from '../../src/db/models/mcp-grant.model';
import { McpToken } from '../../src/db/models/mcp-token.model';
import { McpAuthCode } from '../../src/db/models/mcp-auth-code.model';
import { McpAuthRequest } from '../../src/db/models/mcp-auth-request.model';
import { McpUsage } from '../../src/db/models/mcp-usage.model';
import { RateLimitHit } from '../../src/db/models/rate-limit-hit.model';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { getMcpConfig } from '../../src/mcp/config';
import { issueTokens } from '../../src/mcp/auth/provider';
import { defineTool } from '../../src/mcp/tool-registry';
import { toolDefinitions } from '../../src/mcp/server';
import { consumeSendQuota } from '../../src/mcp/limits';
import { ServiceError } from '../../src/services/admin/actor';
import { setMcpLogger } from '../../src/mcp/log';
import { extractWWWAuthenticateParams } from '@modelcontextprotocol/sdk/client/auth.js';

const PUBLIC_BASE = 'https://admin.example.com';
const RESOURCE = `${PUBLIC_BASE}/api/mcp`;
const METADATA_URL = `${PUBLIC_BASE}/.well-known/oauth-protected-resource/api/mcp`;
const LOOPBACK_REDIRECT = 'http://127.0.0.1:5555/callback';

let stopDb: () => Promise<void>;
let server: Server;
let base: string;
let groupId: mongoose.Types.ObjectId;
let ada: IUser;
let noEmail: IUser;
let adaGrant: IMcpGrant;
let noEmailGrant: IMcpGrant;

const openClients: Client[] = [];
const logged: string[] = [];

async function waitForLog(pattern: RegExp): Promise<string | undefined> {
  for (let i = 0; i < 50; i++) {
    const line = logged.find((entry) => pattern.test(entry));
    if (line) return line;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return undefined;
}

async function tokenFor(grant: IMcpGrant, scopes: string[]): Promise<string> {
  const tokens = await issueTokens(grant, scopes, undefined, { config: getMcpConfig() });
  return tokens.access_token;
}

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'endpoint-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  openClients.push(client);
  return client;
}

function rpc(token: string | undefined, body: unknown, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...extra,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`${base}/api/mcp`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

async function grantFor(admin: IUser, clientId: string, scopes = ['admin.read', 'admin.write']): Promise<IMcpGrant> {
  return McpGrant.create({ admin: admin._id, clientId, clientName: 'Claude', scopes });
}

function pkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

before(async () => {
  setMcpLogger((line) => logged.push(line));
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
    McpGrant.init(),
    McpToken.init(),
    McpClient.init(),
    McpAuthCode.init(),
    McpAuthRequest.init(),
    McpUsage.init(),
    RateLimitHit.init(),
  ]);

  const app = (await import('../../src/app')).default;
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const group = await PermissionGroup.create({
    name: 'AI admins',
    permissions: [Permission.UseAiConnector, Permission.EmailUsers, Permission.ManageUsers],
  });
  groupId = group._id as mongoose.Types.ObjectId;
  const limited = await PermissionGroup.create({ name: 'AI readers', permissions: [Permission.UseAiConnector] });

  ada = await User.create({
    email: 'ada@x.com',
    firstName: 'Ada',
    lastName: 'Admin',
    isAdmin: true,
    permissionGroup: groupId,
    authKey: 'dash-key-ada',
    lastLoginAt: new Date(),
  });
  noEmail = await User.create({
    email: 'reader@x.com',
    firstName: 'Rita',
    lastName: 'Reader',
    isAdmin: true,
    permissionGroup: limited._id,
  });
  adaGrant = await grantFor(ada, 'client-ada');
  noEmailGrant = await grantFor(noEmail, 'client-rita');

  toolDefinitions.push(
    defineTool({
      name: 'test_write_tool',
      title: 'Test write tool',
      description: 'Test only.',
      scope: 'admin.write',
      anyOf: [Permission.EmailUsers],
      input: { note: z.string().describe('A note to echo') },
      output: { echoed: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      audit: 'always',
      handler: async (input: { note: string }) => ({
        structured: { echoed: input.note, secret: 'never-returned' },
        summary: `Echoed ${input.note}`,
        targetIds: ['t1'],
      }),
    }),
  );
});

beforeEach(async () => {
  logged.length = 0;
  process.env.MCP_ENABLED = 'true';
  process.env.PUBLIC_BASE_URL = PUBLIC_BASE;
  await PermissionGroup.updateOne(
    { _id: groupId },
    { permissions: [Permission.UseAiConnector, Permission.EmailUsers, Permission.ManageUsers] },
  );
});

after(async () => {
  await Promise.allSettled(openClients.map((client) => client.close()));
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (stopDb) await stopDb();
});

test('no token gives 401 with the exact WWW-Authenticate header', async () => {
  const res = await rpc(undefined, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('www-authenticate'), `Bearer resource_metadata="${METADATA_URL}", scope="admin.read admin.write"`);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.match((await waitForLog(/^\[mcp\] /)) ?? '', /^\[mcp\] \S+ - error 401 \d+ms$/);
});

test('a client that takes its scope from the 401 asks for both scopes, so the consent page can offer actions', async () => {
  const res = await rpc(undefined, { jsonrpc: '2.0', id: 1, method: 'ping' });
  const { scope } = extractWWWAuthenticateParams(res);
  assert.deepEqual(scope?.split(' ').sort(), ['admin.read', 'admin.write']);
});

test('an unknown token gives 401 invalid_token', async () => {
  const res = await rpc('nksa_nope', { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(res.status, 401);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, 'invalid_token');
  assert.match(res.headers.get('www-authenticate') ?? '', /^Bearer error="invalid_token"/);
  assert.match(res.headers.get('www-authenticate') ?? '', new RegExp(`resource_metadata="${METADATA_URL}"`));
  assert.match((await waitForLog(/^\[mcp\] /)) ?? '', /^\[mcp\] \S+ - error 401 \d+ms \(Invalid access token\)$/);
  assert.ok(!logged.some((entry) => entry.includes('nksa_nope')));
});

test('protected resource metadata is served at both paths', async () => {
  for (const path of ['/.well-known/oauth-protected-resource/api/mcp', '/.well-known/oauth-protected-resource']) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.resource, RESOURCE);
    assert.deepEqual(body.authorization_servers, [getMcpConfig().publicBaseUrl.href]);
    assert.deepEqual(body.scopes_supported, ['admin.read', 'admin.write']);
    assert.equal(body.resource_name, 'NK Securities Admin');
  }
});

test('authorization server metadata points at the mounted endpoints and public clients only', async () => {
  const res = await fetch(`${base}/.well-known/oauth-authorization-server`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.issuer, getMcpConfig().publicBaseUrl.href);
  assert.equal(body.authorization_endpoint, `${PUBLIC_BASE}/api/mcp/oauth/authorize`);
  assert.equal(body.token_endpoint, `${PUBLIC_BASE}/api/mcp/oauth/token`);
  assert.equal(body.registration_endpoint, `${PUBLIC_BASE}/api/mcp/oauth/register`);
  assert.equal(body.revocation_endpoint, `${PUBLIC_BASE}/api/mcp/oauth/revoke`);
  assert.deepEqual(body.token_endpoint_auth_methods_supported, ['none']);
  assert.deepEqual(body.revocation_endpoint_auth_methods_supported, ['none']);
  assert.deepEqual(body.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(body.grant_types_supported, ['authorization_code', 'refresh_token']);
  assert.deepEqual(body.response_types_supported, ['code']);
  assert.deepEqual(body.scopes_supported, ['admin.read', 'admin.write']);
});

test('initialize returns nks-admin with instructions naming the admin', async () => {
  const client = await connect(await tokenFor(adaGrant, ['admin.read']));
  const info = client.getServerVersion();
  assert.equal(info?.name, 'nks-admin');
  assert.equal(info?.title, 'NK Securities Admin');
  assert.ok(info?.version);
  const instructions = client.getInstructions() ?? '';
  assert.match(instructions, /Ada Admin/);
  assert.match(instructions, /preview_/);
  assert.match(instructions, /read out its notIncluded list/);
  const tools = await client.listTools();
  assert.ok(tools.tools.some((tool) => tool.name === 'whoami'));
  assert.ok(tools.tools.every((tool) => tool.annotations?.readOnlyHint === true));
});

test('tools/list hides write tools from read-only tokens and admins without the permission', async () => {
  const readOnly = await connect(await tokenFor(adaGrant, ['admin.read']));
  assert.ok(!(await readOnly.listTools()).tools.some((tool) => tool.name === 'test_write_tool'));

  const rita = await connect(await tokenFor(noEmailGrant, ['admin.read', 'admin.write']));
  assert.ok(!(await rita.listTools()).tools.some((tool) => tool.name === 'test_write_tool'));

  const full = await connect(await tokenFor(adaGrant, ['admin.read', 'admin.write']));
  const listed = (await full.listTools()).tools.find((tool) => tool.name === 'test_write_tool');
  assert.ok(listed);
  assert.equal(listed.title, 'Test write tool');
  assert.equal(listed.annotations?.idempotentHint, true);
});

test('a tool call returns only the declared output and is audited via AI', async () => {
  await AuditLog.deleteMany({});
  const full = await connect(await tokenFor(adaGrant, ['admin.read', 'admin.write']));
  const result = await full.callTool({ name: 'test_write_tool', arguments: { note: 'hello' } });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, { echoed: 'hello' });
  assert.deepEqual(result.content, [{ type: 'text', text: 'Echoed hello' }]);

  const entry = await AuditLog.findOne({ action: AuditAction.AiToolCalled }).lean();
  assert.ok(entry);
  assert.equal(entry.actorLabel, 'Ada Admin (via Claude)');
  assert.equal(entry.outcome, 'success');
  assert.equal(entry.meta?.via, 'ai');
  assert.equal(entry.meta?.tool, 'test_write_tool');
  assert.equal(entry.meta?.clientName, 'Claude');
  assert.equal(entry.meta?.grantId, String(adaGrant._id));
  assert.deepEqual(entry.meta?.targetIds, ['t1']);
  assert.equal(typeof entry.meta?.durationMs, 'number');
  assert.ok(!JSON.stringify(entry.meta).includes('hello'));
  const line = await waitForLog(/^\[mcp\] test_write_tool /);
  assert.match(line ?? '', new RegExp(`^\\[mcp\\] test_write_tool ${String(ada._id)} ok 200 \\d+ms$`));
  assert.ok(!logged.some((entry) => entry.includes('nksa_') || entry.includes('hello')));
});

test('re-consent narrowing applies to tokens immediately', async () => {
  const token = await tokenFor(adaGrant, ['admin.read', 'admin.write']);
  await McpGrant.updateOne({ _id: adaGrant._id }, { scopes: ['admin.read'] });
  try {
    const client = await connect(token);
    assert.ok(!(await client.listTools()).tools.some((tool) => tool.name === 'test_write_tool'));
  } finally {
    await McpGrant.updateOne({ _id: adaGrant._id }, { scopes: ['admin.read', 'admin.write'] });
  }
});

test('losing a permission mid-session shrinks tools/list and losing use_ai_connector gives 401', async () => {
  const token = await tokenFor(adaGrant, ['admin.read', 'admin.write']);
  const client = await connect(token);
  assert.ok((await client.listTools()).tools.some((tool) => tool.name === 'test_write_tool'));

  await PermissionGroup.updateOne({ _id: groupId }, { permissions: [Permission.UseAiConnector, Permission.ManageUsers] });
  assert.ok(!(await client.listTools()).tools.some((tool) => tool.name === 'test_write_tool'));
  const denied = await client.callTool({ name: 'test_write_tool', arguments: { note: 'x' } });
  assert.equal(denied.isError, true);

  await PermissionGroup.updateOne({ _id: groupId }, { permissions: [Permission.EmailUsers, Permission.ManageUsers] });
  const res = await rpc(token, { jsonrpc: '2.0', id: 9, method: 'tools/list' });
  assert.equal(res.status, 401);
  const body = (await res.json()) as { error: string; error_description: string };
  assert.equal(body.error, 'invalid_token');
  assert.match(body.error_description, /can no longer use the AI connector/);
  await assert.rejects(client.listTools());
});

test('the kill switch returns 503 for /api/mcp and OAuth endpoints but keeps discovery', async () => {
  const token = await tokenFor(adaGrant, ['admin.read']);
  process.env.MCP_ENABLED = 'false';
  const mcp = await rpc(token, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(mcp.status, 503);
  assert.deepEqual(await mcp.json(), { error: 'AI connector is turned off' });

  for (const path of ['/api/mcp/oauth/authorize', '/api/mcp/oauth/token', '/api/mcp/oauth/register', '/api/mcp/oauth/revoke']) {
    const res = await fetch(base + path, { method: 'POST' });
    assert.equal(res.status, 503, path);
    assert.deepEqual(await res.json(), { error: 'AI connector is turned off' });
  }

  const discovery = await fetch(`${base}/.well-known/oauth-protected-resource/api/mcp`);
  assert.equal(discovery.status, 200);
  const asMeta = await fetch(`${base}/.well-known/oauth-authorization-server`);
  assert.equal(asMeta.status, 200);

  delete process.env.PUBLIC_BASE_URL;
  const missing = await fetch(`${base}/.well-known/oauth-protected-resource/api/mcp`);
  assert.equal(missing.status, 404);
  const missingAs = await fetch(`${base}/.well-known/oauth-authorization-server`);
  assert.equal(missingAs.status, 404);
});

test('GET and DELETE on /api/mcp give 405 JSON-RPC errors', async () => {
  for (const method of ['GET', 'DELETE']) {
    const res = await fetch(`${base}/api/mcp`, { method });
    assert.equal(res.status, 405, method);
    assert.deepEqual(await res.json(), {
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed.' },
      id: null,
    });
  }
});

test('a 1.5 MB body gives 413', async () => {
  const token = await tokenFor(adaGrant, ['admin.read']);
  const res = await rpc(token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'ping',
    params: { padding: 'x'.repeat(1.5 * 1024 * 1024) },
  });
  assert.equal(res.status, 413);
  const body = (await res.json()) as { error: { code: number } };
  assert.equal(body.error.code, -32000);
});

test('CORS on MCP paths allows any origin without credentials; consent routes keep site CORS', async () => {
  const preflight = await fetch(`${base}/api/mcp`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://claude.ai',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type,mcp-protocol-version',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.equal(preflight.headers.get('access-control-allow-credentials'), null);
  const allowed = (preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase();
  for (const header of ['authorization', 'content-type', 'mcp-protocol-version', 'mcp-session-id', 'last-event-id']) {
    assert.ok(allowed.includes(header), header);
  }

  const unauth = await rpc(undefined, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://claude.ai' });
  const exposed = (unauth.headers.get('access-control-expose-headers') ?? '').toLowerCase();
  assert.ok(exposed.includes('www-authenticate'));
  assert.ok(exposed.includes('mcp-session-id'));

  const consent = await fetch(`${base}/api/mcp/oauth/requests/abc`, { headers: { Origin: 'https://evil.example' } });
  assert.notEqual(consent.headers.get('access-control-allow-origin'), '*');
  assert.equal(consent.status, 403);
});

test('daily per-grant limit gives a 429 JSON-RPC error', async () => {
  const grant = await grantFor(ada, 'client-daily', ['admin.read']);
  const token = await tokenFor(grant, ['admin.read']);
  const day = new Date().toISOString().slice(0, 10);
  await McpUsage.create({ key: `grant:${String(grant._id)}:${day}`, count: 2000, expiresAt: new Date(Date.now() + 86_400_000) });
  const res = await rpc(token, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(res.status, 429);
  const body = (await res.json()) as { error: { message: string } };
  assert.equal(body.error.message, 'Daily AI request limit reached.');
});

test('per-grant minute limit gives a 429 JSON-RPC error', async () => {
  const grant = await grantFor(ada, 'client-minute', ['admin.read']);
  const token = await tokenFor(grant, ['admin.read']);
  await RateLimitHit.create({ key: `mcp-grant:grant:${String(grant._id)}`, hits: 120, resetAt: new Date(Date.now() + 60_000) });
  const res = await rpc(token, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(res.status, 429);
  const body = (await res.json()) as { jsonrpc: string; error: { code: number } };
  assert.equal(body.jsonrpc, '2.0');
});

test('consumeSendQuota allows 20 sends per admin per hour', async () => {
  const adminId = new mongoose.Types.ObjectId().toString();
  for (let i = 0; i < 20; i++) await consumeSendQuota(adminId);
  await assert.rejects(consumeSendQuota(adminId), (err: unknown) => {
    assert.ok(err instanceof ServiceError);
    assert.equal(err.status, 429);
    assert.equal(err.reason, 'send_quota');
    assert.equal(err.message, 'You have reached 20 AI sends this hour. Try again later or use the dashboard.');
    return true;
  });
  await consumeSendQuota(new mongoose.Types.ObjectId().toString());
});

test('the OAuth flow works end to end through the mounted endpoints', async () => {
  const register = await fetch(`${base}/api/mcp/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Flow Test',
      redirect_uris: [LOOPBACK_REDIRECT],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  assert.equal(register.status, 201);
  const registered = (await register.json()) as { client_id: string; client_secret?: string; token_endpoint_auth_method: string };
  assert.ok(registered.client_id);
  assert.equal(registered.client_secret, undefined);
  assert.equal(registered.token_endpoint_auth_method, 'none');

  const { verifier, challenge } = pkcePair();
  const authorizeUrl = new URL(`${base}/api/mcp/oauth/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: registered.client_id,
    redirect_uri: LOOPBACK_REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'admin.read admin.write',
    state: 'flow-state',
    resource: RESOURCE,
  }).toString();
  const authorize = await fetch(authorizeUrl, { redirect: 'manual' });
  assert.equal(authorize.status, 302);
  const location = authorize.headers.get('location') ?? '';
  assert.match(location, /^\/mcp-authorize\.html\?request=/);
  const requestId = new URL(location, base).searchParams.get('request')!;

  const decision = await fetch(`${base}/api/mcp/oauth/decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: PUBLIC_BASE, Cookie: 'admin-auth=dash-key-ada' },
    body: JSON.stringify({ requestId, decision: 'allow', scopes: ['admin.read', 'admin.write'] }),
  });
  assert.equal(decision.status, 200);
  const redirect = new URL(((await decision.json()) as { redirect: string }).redirect);
  assert.equal(redirect.searchParams.get('state'), 'flow-state');
  const code = redirect.searchParams.get('code')!;
  assert.ok(code);

  const exchange = (codeVerifier: string) =>
    fetch(`${base}/api/mcp/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: registered.client_id,
        code,
        code_verifier: codeVerifier,
        redirect_uri: LOOPBACK_REDIRECT,
        resource: RESOURCE,
      }).toString(),
    });

  const wrong = await exchange(pkcePair().verifier);
  assert.equal(wrong.status, 400);
  assert.equal(((await wrong.json()) as { error: string }).error, 'invalid_grant');

  const good = await exchange(verifier);
  assert.equal(good.status, 200);
  const tokens = (await good.json()) as { access_token: string; refresh_token: string; scope: string };
  assert.match(tokens.access_token, /^nksa_/);
  assert.match(tokens.refresh_token, /^nksr_/);
  assert.equal(tokens.scope, 'admin.read admin.write');

  const client = await connect(tokens.access_token);
  assert.ok((await client.listTools()).tools.some((tool) => tool.name === 'test_write_tool'));

  const refreshed = await fetch(`${base}/api/mcp/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: registered.client_id,
      refresh_token: tokens.refresh_token,
    }).toString(),
  });
  assert.equal(refreshed.status, 200);
  const next = (await refreshed.json()) as { access_token: string };

  const revoke = await fetch(`${base}/api/mcp/oauth/revoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: registered.client_id, token: next.access_token }).toString(),
  });
  assert.equal(revoke.status, 200);
  const afterRevoke = await rpc(next.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(afterRevoke.status, 401);
});

test('registration with a redirect outside the allowlist is refused', async () => {
  const res = await fetch(`${base}/api/mcp/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Bad', redirect_uris: ['https://evil.example/cb'], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { error: string }).error, 'invalid_redirect_uri');
  assert.match((await waitForLog(/^\[mcp\/oauth\] /)) ?? '', /^\[mcp\/oauth\] register 400 \d+ms \(invalid_redirect_uri\)$/);
});

test('the global per-IP limiter does not count /api/mcp', async () => {
  const grant = await grantFor(ada, 'client-burst', ['admin.read']);
  const token = await tokenFor(grant, ['admin.read']);
  for (let i = 0; i < 101; i++) {
    const res = await rpc(token, { jsonrpc: '2.0', id: i, method: 'ping' });
    assert.equal(res.status, 200, `request ${i}`);
    await res.arrayBuffer();
  }
  const other = await fetch(`${base}/api/not-a-route`);
  assert.equal(other.status, 404);
});
