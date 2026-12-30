import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { InvalidClientMetadataError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { startTestDb } from '../helpers/db';
import { McpConfig } from '../../src/mcp/config';
import { McpClient } from '../../src/db/models/mcp-client.model';
import { MongoClientsStore, isRedirectAllowed, InvalidRedirectUriError } from '../../src/mcp/auth/clients-store';

let stop: () => Promise<void>;

function makeConfig(overrides: Partial<McpConfig> = {}): McpConfig {
  const base = new URL('https://admin.example.com');
  return {
    enabled: true,
    publicBaseUrl: base,
    resourceUrl: new URL('/api/mcp', base),
    redirectAllowlist: [
      'https://claude.ai/api/mcp/auth_callback',
      'https://claude.com/api/mcp/auth_callback',
      'https://chatgpt.com/',
    ],
    allowLocalhostRedirects: false,
    ...overrides,
  };
}

function registration(redirectUris: string[], extra: Record<string, unknown> = {}) {
  return {
    client_id: `client-${Math.random().toString(36).slice(2)}`,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: 'Claude',
    redirect_uris: redirectUris,
    token_endpoint_auth_method: 'none',
    ...extra,
  } as unknown as Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>;
}

before(async () => {
  const db = await startTestDb();
  stop = db.stop;
  await McpClient.init();
});

after(async () => {
  await stop();
});

test('isRedirectAllowed accepts exact allowlist entries', () => {
  const config = makeConfig();
  assert.equal(isRedirectAllowed('https://claude.ai/api/mcp/auth_callback', config), true);
  assert.equal(isRedirectAllowed('https://claude.com/api/mcp/auth_callback', config), true);
  assert.equal(isRedirectAllowed('https://claude.ai/api/mcp/auth_callback/extra', config), false);
});

test('isRedirectAllowed rejects unknown hosts', () => {
  const config = makeConfig();
  assert.equal(isRedirectAllowed('https://evil.example/cb', config), false);
  assert.equal(isRedirectAllowed('not a url', config), false);
});

test('isRedirectAllowed treats https host prefixes strictly', () => {
  const config = makeConfig();
  assert.equal(isRedirectAllowed('https://chatgpt.com/connector_platform_oauth_redirect', config), true);
  assert.equal(isRedirectAllowed('https://chatgpt.com/aip/g-123/oauth/callback', config), true);
  assert.equal(isRedirectAllowed('https://chatgpt.com.evil.io/connector_platform_oauth_redirect', config), false);
  assert.equal(isRedirectAllowed('http://chatgpt.com/connector_platform_oauth_redirect', config), false);
  assert.equal(isRedirectAllowed('https://chatgpt.com:8443/cb', config), false);
  assert.equal(isRedirectAllowed('https://chatgpt.com@evil.io/cb', config), false);
});

test('isRedirectAllowed rejects userinfo and fragments', () => {
  const config = makeConfig({ allowLocalhostRedirects: true });
  assert.equal(isRedirectAllowed('https://user:pw@chatgpt.com/cb', config), false);
  assert.equal(isRedirectAllowed('https://chatgpt.com/cb#frag', config), false);
  assert.equal(isRedirectAllowed('https://claude.ai/api/mcp/auth_callback#', config), false);
  assert.equal(isRedirectAllowed('http://user@localhost:6274/oauth/callback', config), false);
});

test('isRedirectAllowed allows loopback only with the localhost flag', () => {
  const off = makeConfig();
  const on = makeConfig({ allowLocalhostRedirects: true });
  assert.equal(isRedirectAllowed('http://localhost:6274/oauth/callback', off), false);
  assert.equal(isRedirectAllowed('http://localhost:6274/oauth/callback', on), true);
  assert.equal(isRedirectAllowed('http://127.0.0.1:33418/callback', on), true);
  assert.equal(isRedirectAllowed('http://localhost/callback', on), true);
  assert.equal(isRedirectAllowed('http://localhost.evil.io:6274/callback', on), false);
  assert.equal(isRedirectAllowed('http://10.0.0.1:6274/callback', on), false);
  assert.equal(isRedirectAllowed('ftp://localhost:6274/callback', on), false);
});

test('registerClient stores an allowed public client and getClient returns it', async () => {
  const store = new MongoClientsStore({ config: makeConfig() });
  const input = registration(['https://claude.ai/api/mcp/auth_callback']);
  const saved = await store.registerClient(input);
  assert.equal(saved.token_endpoint_auth_method, 'none');
  assert.equal(saved.client_secret, undefined);
  assert.deepEqual(saved.redirect_uris, ['https://claude.ai/api/mcp/auth_callback']);
  assert.deepEqual(saved.grant_types, ['authorization_code', 'refresh_token']);

  const loaded = await store.getClient(saved.client_id);
  assert.ok(loaded);
  assert.equal(loaded.client_id, saved.client_id);
  assert.equal(loaded.client_name, 'Claude');
  assert.equal(loaded.client_secret, undefined);
  assert.deepEqual(loaded.redirect_uris, ['https://claude.ai/api/mcp/auth_callback']);

  const doc = await McpClient.findOne({ clientId: saved.client_id }).lean();
  assert.ok(doc);
  assert.equal(doc.hasGrant, false);
  assert.equal(doc.tokenEndpointAuthMethod, 'none');
});

test('registerClient rejects a disallowed redirect_uri', async () => {
  const store = new MongoClientsStore({ config: makeConfig() });
  await assert.rejects(
    async () => store.registerClient(registration(['https://claude.ai/api/mcp/auth_callback', 'https://evil.example/cb'])),
    (err: unknown) => {
      assert.ok(err instanceof InvalidRedirectUriError);
      assert.equal(err.errorCode, 'invalid_redirect_uri');
      assert.match(err.message, /redirect_uri is not allowed/);
      assert.deepEqual(Object.keys(err.toResponseObject()).sort(), ['error', 'error_description']);
      assert.equal(err.toResponseObject().error, 'invalid_redirect_uri');
      return true;
    },
  );
  assert.equal(await McpClient.countDocuments({ redirectUris: 'https://evil.example/cb' }), 0);
});

test('registerClient rejects loopback without the flag and accepts it with the flag', async () => {
  const off = new MongoClientsStore({ config: makeConfig() });
  await assert.rejects(async () => off.registerClient(registration(['http://localhost:6274/oauth/callback'])), InvalidRedirectUriError);
  const on = new MongoClientsStore({ config: makeConfig({ allowLocalhostRedirects: true }) });
  const saved = await on.registerClient(registration(['http://localhost:6274/oauth/callback']));
  assert.deepEqual(saved.redirect_uris, ['http://localhost:6274/oauth/callback']);
});

test('registerClient rejects an empty redirect list', async () => {
  const store = new MongoClientsStore({ config: makeConfig() });
  await assert.rejects(async () => store.registerClient(registration([])), InvalidClientMetadataError);
});

test('registerClient forces confidential registrations to public clients and drops the secret', async () => {
  const store = new MongoClientsStore({ config: makeConfig() });
  const saved = await store.registerClient(
    registration(['https://claude.ai/api/mcp/auth_callback'], {
      token_endpoint_auth_method: 'client_secret_post',
      client_secret: 'plain-secret-value',
      client_secret_expires_at: 0,
    }),
  );
  assert.equal(saved.token_endpoint_auth_method, 'none');
  assert.equal(saved.client_secret, undefined);
  assert.equal(saved.client_secret_expires_at, undefined);
  const loaded = await store.getClient(saved.client_id);
  assert.ok(loaded);
  assert.equal(loaded.client_secret, undefined);
  const raw = JSON.stringify(await McpClient.findOne({ clientId: saved.client_id }).lean());
  assert.equal(raw.includes('plain-secret-value'), false);
});

test('registerClient fills a default name when none is given', async () => {
  const store = new MongoClientsStore({ config: makeConfig() });
  const input = registration(['https://claude.ai/api/mcp/auth_callback']) as unknown as Record<string, unknown>;
  delete input.client_name;
  const saved = await store.registerClient(input as unknown as Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>);
  assert.equal(saved.client_name, 'Unnamed AI app');
});

test('getClient returns undefined for unknown ids', async () => {
  const store = new MongoClientsStore({ config: makeConfig() });
  assert.equal(await store.getClient('nope'), undefined);
});

test('the SDK register handler returns invalid_redirect_uri with HTTP 400', async () => {
  const app = express();
  app.use('/register', clientRegistrationHandler({ clientsStore: new MongoClientsStore({ config: makeConfig() }), rateLimit: false }));
  const server = app.listen(0);
  try {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const response = await fetch(`http://127.0.0.1:${port}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Evil', redirect_uris: ['https://evil.example/cb'] }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: string; error_description: string };
    assert.equal(body.error, 'invalid_redirect_uri');
    assert.match(body.error_description, /redirect_uri is not allowed/);
  } finally {
    server.close();
  }
});
