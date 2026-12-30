import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { Response } from 'express';
import {
  InvalidGrantError,
  InvalidRequestError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { startTestDb } from '../helpers/db';
import { McpConfig } from '../../src/mcp/config';
import { User, IUser } from '../../src/db/models/user.model';
import { Permission, PermissionGroup } from '../../src/db/models/permission-group.model';
import { McpClient } from '../../src/db/models/mcp-client.model';
import { McpGrant, IMcpGrant } from '../../src/db/models/mcp-grant.model';
import { McpToken } from '../../src/db/models/mcp-token.model';
import { McpAuthCode } from '../../src/db/models/mcp-auth-code.model';
import { McpAuthRequest, IMcpAuthRequest } from '../../src/db/models/mcp-auth-request.model';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { MongoClientsStore } from '../../src/mcp/auth/clients-store';
import { McpOAuthProvider, createAuthCode, issueTokens } from '../../src/mcp/auth/provider';
import { verifyToken } from '../../src/mcp/auth/verify-token';
import { randomToken, sha256 } from '../../src/mcp/auth/secrets';

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

let stop: () => Promise<void>;
let admin: IUser;
let groupId: mongoose.Types.ObjectId;
let clock: Date;
let config: McpConfig;
let provider: McpOAuthProvider;
let client: OAuthClientInformationFull;
let otherClient: OAuthClientInformationFull;
let grant: IMcpGrant;

const now = () => clock;

function advance(seconds: number): void {
  clock = new Date(clock.getTime() + seconds * 1000);
}

function makeConfig(base = 'https://admin.example.com'): McpConfig {
  const url = new URL(base);
  return {
    enabled: true,
    publicBaseUrl: url,
    resourceUrl: new URL('/api/mcp', url),
    redirectAllowlist: [REDIRECT],
    allowLocalhostRedirects: true,
  };
}

function fakeResponse(): { res: Response; redirects: string[] } {
  const redirects: string[] = [];
  const res = {
    redirect(...args: unknown[]) {
      redirects.push(String(args[args.length - 1]));
    },
  } as unknown as Response;
  return { res, redirects };
}

async function makeRequest(scopes = ['admin.read', 'admin.write'], forClient = client): Promise<IMcpAuthRequest> {
  return McpAuthRequest.create({
    requestIdHash: sha256(randomToken('')),
    clientId: forClient.client_id,
    redirectUri: REDIRECT,
    codeChallenge: CHALLENGE,
    scopes,
    resource: config.resourceUrl.href,
    expiresAt: new Date(clock.getTime() + 600_000),
  });
}

async function newCode(scopes = ['admin.read', 'admin.write']): Promise<string> {
  const request = await makeRequest(scopes);
  return createAuthCode(request, grant, scopes, { now, config });
}

function isError(type: Function) {
  return (err: unknown) => {
    assert.ok(err instanceof type, `expected ${type.name}, got ${String(err)}`);
    return true;
  };
}

before(async () => {
  const db = await startTestDb();
  stop = db.stop;
  await Promise.all([User.init(), McpClient.init(), McpGrant.init(), McpToken.init(), McpAuthCode.init(), McpAuthRequest.init()]);
  clock = new Date(Math.floor(Date.now() / 1000) * 1000);
  config = makeConfig();
  const group = await PermissionGroup.create({
    name: 'AI admins',
    permissions: [Permission.UseAiConnector, Permission.ManageUsers],
  });
  groupId = group._id as mongoose.Types.ObjectId;
  admin = await User.create({
    email: 'root@x.com',
    firstName: 'Root',
    lastName: 'Admin',
    isAdmin: true,
    permissionGroup: groupId,
  });
  const store = new MongoClientsStore({ config });
  provider = new McpOAuthProvider({ clientsStore: store, config, now });
  client = await store.registerClient({
    client_id: 'client-main',
    client_name: 'Claude',
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: 'none',
  } as unknown as OAuthClientInformationFull);
  otherClient = await store.registerClient({
    client_id: 'client-other',
    client_name: 'Other',
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: 'none',
  } as unknown as OAuthClientInformationFull);
  grant = await McpGrant.create({
    admin: admin._id,
    clientId: client.client_id,
    clientName: 'Claude',
    scopes: ['admin.read', 'admin.write'],
  });
});

beforeEach(async () => {
  await PermissionGroup.updateOne({ _id: groupId }, { permissions: [Permission.UseAiConnector, Permission.ManageUsers] });
  await User.updateOne({ _id: admin._id }, { isAdmin: true, permissionGroup: groupId });
  await McpGrant.updateOne({ _id: grant._id }, { $unset: { revokedAt: 1, expiresAt: 1, duration: 1 } });
});

after(async () => {
  await stop();
});

test('authorize stores only the hashed request id and redirects to the consent page', async () => {
  const { res, redirects } = fakeResponse();
  await provider.authorize(
    client,
    {
      state: 'st-1',
      scopes: ['admin.read'],
      codeChallenge: CHALLENGE,
      redirectUri: REDIRECT,
      resource: config.resourceUrl,
    },
    res,
  );
  assert.equal(redirects.length, 1);
  const target = new URL(redirects[0], 'https://admin.example.com');
  assert.equal(target.pathname, '/mcp-authorize.html');
  const plain = target.searchParams.get('request');
  assert.ok(plain && plain.length >= 43);
  assert.equal(await McpAuthRequest.countDocuments({ requestIdHash: plain }), 0);
  const stored = await McpAuthRequest.findOne({ requestIdHash: sha256(plain) }).lean();
  assert.ok(stored);
  assert.equal(stored.clientId, client.client_id);
  assert.equal(stored.redirectUri, REDIRECT);
  assert.equal(stored.codeChallenge, CHALLENGE);
  assert.deepEqual(stored.scopes, ['admin.read']);
  assert.equal(stored.state, 'st-1');
  assert.equal(stored.resource, config.resourceUrl.href);
  assert.equal(stored.expiresAt.getTime(), clock.getTime() + 600_000);
});

test('authorize rejects a redirect no longer on the allowlist', async () => {
  const strict = new McpOAuthProvider({
    clientsStore: provider.clientsStore,
    config: { ...config, redirectAllowlist: [] },
    now,
  });
  const { res, redirects } = fakeResponse();
  await assert.rejects(
    strict.authorize(client, { codeChallenge: CHALLENGE, redirectUri: REDIRECT, scopes: [] }, res),
    isError(InvalidRequestError),
  );
  assert.equal(redirects.length, 0);
});

test('authorize rejects unknown scopes and a foreign resource', async () => {
  const { res } = fakeResponse();
  await assert.rejects(
    provider.authorize(client, { codeChallenge: CHALLENGE, redirectUri: REDIRECT, scopes: ['admin.delete'] }, res),
    isError(InvalidScopeError),
  );
  await assert.rejects(
    provider.authorize(
      client,
      { codeChallenge: CHALLENGE, redirectUri: REDIRECT, scopes: [], resource: new URL('https://other.example/api/mcp') },
      res,
    ),
    isError(InvalidTargetError),
  );
});

test('authorization code exchange issues prefixed tokens and is single use', async () => {
  const code = await newCode(['admin.read']);
  assert.equal(await McpAuthCode.countDocuments({ codeHash: code }), 0);
  assert.equal(await provider.challengeForAuthorizationCode(client, code), CHALLENGE);
  const tokens = await provider.exchangeAuthorizationCode(client, code, undefined, REDIRECT, config.resourceUrl);
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.expires_in, 3600);
  assert.equal(tokens.scope, 'admin.read');
  assert.match(tokens.access_token, /^nksa_[A-Za-z0-9_-]{43}$/);
  assert.match(tokens.refresh_token ?? '', /^nksr_[A-Za-z0-9_-]{43}$/);

  await assert.rejects(provider.exchangeAuthorizationCode(client, code, undefined, REDIRECT), isError(InvalidGrantError));
  await assert.rejects(provider.challengeForAuthorizationCode(client, code), isError(InvalidGrantError));

  const stored = await McpClient.findOne({ clientId: client.client_id }).lean();
  assert.equal(stored?.hasGrant, true);
});

test('code exchange rejects a wrong redirect_uri', async () => {
  const code = await newCode();
  await assert.rejects(
    provider.exchangeAuthorizationCode(client, code, undefined, 'https://claude.com/api/mcp/auth_callback'),
    isError(InvalidGrantError),
  );
  await assert.rejects(provider.exchangeAuthorizationCode(client, code, undefined, REDIRECT), isError(InvalidGrantError));
});

test('code exchange requires redirect_uri', async () => {
  const code = await newCode();
  await assert.rejects(provider.exchangeAuthorizationCode(client, code), isError(InvalidGrantError));
  await assert.rejects(provider.exchangeAuthorizationCode(client, code, undefined, REDIRECT), isError(InvalidGrantError));
});

test('code exchange rejects another client', async () => {
  const code = await newCode();
  await assert.rejects(provider.challengeForAuthorizationCode(otherClient, code), isError(InvalidGrantError));
  await assert.rejects(provider.exchangeAuthorizationCode(otherClient, code, undefined, REDIRECT), isError(InvalidGrantError));
});

test('code exchange rejects an expired code after 61 seconds', async () => {
  const code = await newCode();
  advance(61);
  await assert.rejects(provider.challengeForAuthorizationCode(client, code), isError(InvalidGrantError));
  await assert.rejects(provider.exchangeAuthorizationCode(client, code, undefined, REDIRECT), isError(InvalidGrantError));
});

test('code exchange rejects a resource mismatch', async () => {
  const code = await newCode();
  await assert.rejects(
    provider.exchangeAuthorizationCode(client, code, undefined, REDIRECT, new URL('https://other.example/api/mcp')),
    isError(InvalidTargetError),
  );
  await assert.rejects(provider.exchangeAuthorizationCode(client, code, undefined, REDIRECT), isError(InvalidGrantError));
});

test('code exchange rejects a revoked grant', async () => {
  const code = await newCode();
  await McpGrant.updateOne({ _id: grant._id }, { revokedAt: clock });
  await assert.rejects(provider.exchangeAuthorizationCode(client, code, undefined, REDIRECT), isError(InvalidGrantError));
});

test('refresh rotates and returns the same pair for a retry within 30 seconds', async () => {
  const first = await issueTokens(grant, ['admin.read', 'admin.write'], undefined, { now, config });
  const second = await provider.exchangeRefreshToken(client, first.refresh_token!);
  assert.notEqual(second.access_token, first.access_token);
  assert.notEqual(second.refresh_token, first.refresh_token);
  assert.equal(second.scope, 'admin.read admin.write');

  advance(29);
  const retry = await provider.exchangeRefreshToken(client, first.refresh_token!);
  assert.deepEqual(retry, second);

  const third = await provider.exchangeRefreshToken(client, second.refresh_token!);
  assert.notEqual(third.refresh_token, second.refresh_token);
  const context = await verifyToken(third.access_token, { now, config });
  assert.equal(context.grantId, String(grant._id));
});

test('parallel refreshes with the same token both succeed with the same pair', async () => {
  const first = await issueTokens(grant, ['admin.read'], undefined, { now, config });
  const results = await Promise.all([
    provider.exchangeRefreshToken(client, first.refresh_token!),
    provider.exchangeRefreshToken(client, first.refresh_token!),
    provider.exchangeRefreshToken(client, first.refresh_token!),
  ]);
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(results[2], results[0]);
  const old = await McpToken.findOne({ hash: sha256(first.refresh_token!) }).lean();
  assert.ok(old?.rotatedAt);
  assert.equal(await McpToken.countDocuments({ familyId: old.familyId, revokedAt: { $exists: true } }), 0);
  assert.equal(await McpToken.countDocuments({ familyId: old.familyId }), 4);
});

test('reuse of a rotated refresh token after 31 seconds revokes the family and audits', async () => {
  const first = await issueTokens(grant, ['admin.read'], undefined, { now, config });
  const second = await provider.exchangeRefreshToken(client, first.refresh_token!);
  advance(31);
  await assert.rejects(provider.exchangeRefreshToken(client, first.refresh_token!), isError(InvalidGrantError));

  const family = await McpToken.find({ hash: sha256(first.refresh_token!) }).lean();
  const familyId = family[0].familyId;
  const tokens = await McpToken.find({ familyId }).lean();
  assert.equal(tokens.length, 4);
  assert.ok(tokens.every((token) => token.revokedAt));

  await assert.rejects(verifyToken(first.access_token, { now, config }), isError(InvalidTokenError));
  await assert.rejects(verifyToken(second.access_token, { now, config }), isError(InvalidTokenError));
  await assert.rejects(provider.exchangeRefreshToken(client, second.refresh_token!), isError(InvalidGrantError));

  const audit = await AuditLog.findOne({ action: AuditAction.AiTokenReuseDetected, 'meta.familyId': familyId }).lean();
  assert.ok(audit);
  assert.equal(audit.category, 'ai');
  assert.equal(audit.actorLabel, 'Root Admin (via Claude)');
  assert.equal(String(audit.actorUserId), String(admin._id));
  assert.equal((audit.meta as Record<string, unknown>).grantId, String(grant._id));
  assert.equal((audit.meta as Record<string, unknown>).clientId, client.client_id);
});

test('a grace replay is refused once the grant is revoked or the admin loses access', async () => {
  const first = await issueTokens(grant, ['admin.read'], undefined, { now, config });
  await provider.exchangeRefreshToken(client, first.refresh_token!);
  await McpGrant.updateOne({ _id: grant._id }, { revokedAt: clock });
  await assert.rejects(provider.exchangeRefreshToken(client, first.refresh_token!), isError(InvalidGrantError));
  await McpGrant.updateOne({ _id: grant._id }, { $unset: { revokedAt: 1 } });

  const second = await issueTokens(grant, ['admin.read'], undefined, { now, config });
  await provider.exchangeRefreshToken(client, second.refresh_token!);
  await PermissionGroup.updateOne({ _id: groupId }, { permissions: [Permission.ManageUsers] });
  await assert.rejects(provider.exchangeRefreshToken(client, second.refresh_token!), isError(InvalidGrantError));

  const familyIds = await McpToken.distinct('familyId', {
    hash: { $in: [sha256(first.refresh_token!), sha256(second.refresh_token!)] },
  });
  assert.equal(await McpToken.countDocuments({ familyId: { $in: familyIds }, revokedAt: { $exists: true } }), 0);
  assert.equal(await AuditLog.countDocuments({ action: AuditAction.AiTokenReuseDetected, 'meta.familyId': { $in: familyIds } }), 0);
});

test('refresh rejects other clients, unknown tokens, expired tokens and wider scopes', async () => {
  const first = await issueTokens(grant, ['admin.read'], undefined, { now, config });
  await assert.rejects(provider.exchangeRefreshToken(otherClient, first.refresh_token!), isError(InvalidGrantError));
  await assert.rejects(provider.exchangeRefreshToken(client, 'nksr_unknown'), isError(InvalidGrantError));
  await assert.rejects(provider.exchangeRefreshToken(client, first.refresh_token!, ['admin.write']), isError(InvalidScopeError));
  await assert.rejects(provider.exchangeRefreshToken(client, first.access_token), isError(InvalidGrantError));
  await assert.rejects(
    provider.exchangeRefreshToken(client, first.refresh_token!, undefined, new URL('https://other.example/api/mcp')),
    isError(InvalidTargetError),
  );
  const fresh = await provider.exchangeRefreshToken(client, first.refresh_token!);
  advance(30 * 24 * 3600 + 1);
  await assert.rejects(provider.exchangeRefreshToken(client, fresh.refresh_token!), isError(InvalidGrantError));
});

test('refresh fails once the admin loses the AI connector permission', async () => {
  const first = await issueTokens(grant, ['admin.read'], undefined, { now, config });
  await PermissionGroup.updateOne({ _id: groupId }, { permissions: [Permission.ManageUsers] });
  await assert.rejects(provider.exchangeRefreshToken(client, first.refresh_token!), isError(InvalidGrantError));
});

test('verifyToken returns the context and throttles lastUsedAt', async () => {
  const tokens = await issueTokens(grant, ['admin.read'], undefined, { now, config });
  const context = await verifyToken(tokens.access_token, { now, config });
  assert.equal(String(context.admin._id), String(admin._id));
  assert.deepEqual(context.permissions, [Permission.UseAiConnector, Permission.ManageUsers]);
  assert.deepEqual(context.scopes, ['admin.read']);
  assert.equal(context.grantId, String(grant._id));
  assert.equal(context.clientId, client.client_id);
  assert.equal(context.clientName, 'Claude');

  const hash = sha256(tokens.access_token);
  const firstUse = (await McpToken.findOne({ hash }).lean())?.lastUsedAt;
  assert.equal(firstUse?.getTime(), clock.getTime());
  assert.equal((await McpGrant.findById(grant._id).lean())?.lastUsedAt?.getTime(), clock.getTime());

  advance(30);
  await verifyToken(tokens.access_token, { now, config });
  assert.equal((await McpToken.findOne({ hash }).lean())?.lastUsedAt?.getTime(), firstUse.getTime());

  advance(31);
  await verifyToken(tokens.access_token, { now, config });
  assert.equal((await McpToken.findOne({ hash }).lean())?.lastUsedAt?.getTime(), clock.getTime());
  assert.equal((await McpGrant.findById(grant._id).lean())?.lastUsedAt?.getTime(), clock.getTime());
});

test('verifyToken rejects when the admin loses use_ai_connector', async () => {
  const tokens = await issueTokens(grant, ['admin.read'], undefined, { now, config });
  await PermissionGroup.updateOne({ _id: groupId }, { permissions: [Permission.ManageUsers] });
  await assert.rejects(verifyToken(tokens.access_token, { now, config }), isError(InvalidTokenError));
  await assert.rejects(provider.verifyAccessToken(tokens.access_token), isError(InvalidTokenError));
});

test('verifyToken rejects a revoked grant', async () => {
  const tokens = await issueTokens(grant, ['admin.read'], undefined, { now, config });
  await McpGrant.updateOne({ _id: grant._id }, { revokedAt: clock });
  await assert.rejects(verifyToken(tokens.access_token, { now, config }), isError(InvalidTokenError));
});

test('verifyToken rejects non-admins, missing admins, expired, wrong-resource and refresh tokens', async () => {
  const tokens = await issueTokens(grant, ['admin.read'], undefined, { now, config });
  const demoted = await User.create({ email: 'demoted@x.com', firstName: 'Demoted', lastName: 'Admin', isAdmin: true, permissionGroup: groupId });
  const demotedGrant = await McpGrant.create({ admin: demoted._id, clientId: client.client_id, clientName: 'Claude', scopes: ['admin.read'] });
  const demotedTokens = await issueTokens(demotedGrant, ['admin.read'], undefined, { now, config });
  await verifyToken(demotedTokens.access_token, { now, config });
  await User.updateOne({ _id: demoted._id }, { isAdmin: false });
  await assert.rejects(verifyToken(demotedTokens.access_token, { now, config }), isError(InvalidTokenError));
  await User.updateOne({ _id: demoted._id }, { isAdmin: true });
  await assert.rejects(verifyToken(demotedTokens.access_token, { now, config }), isError(InvalidTokenError));

  await User.updateOne({ _id: admin._id }, { $unset: { permissionGroup: 1 } });
  await assert.rejects(verifyToken(tokens.access_token, { now, config }), isError(InvalidTokenError));
  await User.updateOne({ _id: admin._id }, { permissionGroup: groupId });

  await assert.rejects(verifyToken(tokens.access_token, { now, config: makeConfig('https://other.example') }), isError(InvalidTokenError));
  await assert.rejects(verifyToken(tokens.refresh_token!, { now, config }), isError(InvalidTokenError));
  await assert.rejects(verifyToken('nksa_unknown', { now, config }), isError(InvalidTokenError));
  await assert.rejects(verifyToken('', { now, config }), isError(InvalidTokenError));

  const ghost = await User.create({ email: 'ghost@x.com', firstName: 'Ghost', lastName: 'Admin', isAdmin: true, permissionGroup: groupId });
  const ghostGrant = await McpGrant.create({ admin: ghost._id, clientId: client.client_id, clientName: 'Claude', scopes: ['admin.read'] });
  const ghostTokens = await issueTokens(ghostGrant, ['admin.read'], undefined, { now, config });
  await User.deleteOne({ _id: ghost._id });
  await assert.rejects(verifyToken(ghostTokens.access_token, { now, config }), isError(InvalidTokenError));

  await verifyToken(tokens.access_token, { now, config });
  advance(3601);
  await assert.rejects(verifyToken(tokens.access_token, { now, config }), isError(InvalidTokenError));
});

test('verifyAccessToken returns AuthInfo bound to the resource', async () => {
  const tokens = await issueTokens(grant, ['admin.read', 'admin.write'], undefined, { now, config });
  const info = await provider.verifyAccessToken(tokens.access_token);
  assert.equal(info.token, tokens.access_token);
  assert.equal(info.clientId, client.client_id);
  assert.deepEqual(info.scopes, ['admin.read', 'admin.write']);
  assert.equal(info.expiresAt, Math.floor(clock.getTime() / 1000) + 3600);
  assert.equal(info.resource?.href, config.resourceUrl.href);
  assert.deepEqual(info.extra, { adminId: String(admin._id), grantId: String(grant._id), clientName: 'Claude' });
});

test('revokeToken revokes access tokens and whole refresh families, ignoring other clients', async () => {
  const tokens = await issueTokens(grant, ['admin.read'], undefined, { now, config });
  await provider.revokeToken(otherClient, { token: tokens.access_token });
  await verifyToken(tokens.access_token, { now, config });
  await provider.revokeToken(client, { token: tokens.access_token });
  await assert.rejects(verifyToken(tokens.access_token, { now, config }), isError(InvalidTokenError));
  await provider.revokeToken(client, { token: 'nksa_unknown' });

  const more = await issueTokens(grant, ['admin.read'], undefined, { now, config });
  await provider.revokeToken(client, { token: more.refresh_token!, token_type_hint: 'refresh_token' });
  await assert.rejects(verifyToken(more.access_token, { now, config }), isError(InvalidTokenError));
  await assert.rejects(provider.exchangeRefreshToken(client, more.refresh_token!), isError(InvalidGrantError));
});

test('tokens are stored only as hashes and no plain token is in the database', async () => {
  const tokens = await issueTokens(grant, ['admin.read'], undefined, { now, config });
  await provider.exchangeRefreshToken(client, tokens.refresh_token!);
  assert.equal(await McpToken.findOne({ hash: tokens.access_token }), null);
  assert.ok(await McpToken.findOne({ hash: sha256(tokens.access_token) }));
  const collections = await mongoose.connection.db!.collections();
  for (const collection of collections) {
    const docs = await collection.find({}).toArray();
    const raw = JSON.stringify(docs);
    assert.equal(raw.includes('nksa_'), false, `plain access token found in ${collection.collectionName}`);
    assert.equal(raw.includes('nksr_'), false, `plain refresh token found in ${collection.collectionName}`);
  }
});

test('verifyToken and verifyAccessToken narrow scopes to the grant current scopes', async () => {
  const tokens = await issueTokens(grant, ['admin.read', 'admin.write'], undefined, { now, config });
  try {
    await McpGrant.updateOne({ _id: grant._id }, { scopes: ['admin.read'] });
    const context = await verifyToken(tokens.access_token, { now, config });
    assert.deepEqual(context.scopes, ['admin.read']);
    const info = await provider.verifyAccessToken(tokens.access_token);
    assert.deepEqual(info.scopes, ['admin.read']);
    await McpGrant.updateOne({ _id: grant._id }, { scopes: [] });
    await assert.rejects(verifyToken(tokens.access_token, { now, config }), isError(InvalidTokenError));
  } finally {
    await McpGrant.updateOne({ _id: grant._id }, { scopes: ['admin.read', 'admin.write'] });
  }
});

async function grantExpiringIn(seconds: number): Promise<IMcpGrant> {
  await McpGrant.updateOne({ _id: grant._id }, { $set: { expiresAt: new Date(clock.getTime() + seconds * 1000), duration: '1d' } });
  return (await McpGrant.findById(grant._id))!;
}

test('tokens never outlive the connection: access and refresh expiry are capped at the grant expiry', async () => {
  const short = await grantExpiringIn(1800);
  const tokens = await issueTokens(short, ['admin.read'], undefined, { now, config });
  assert.equal(tokens.expires_in, 1800);
  const access = await McpToken.findOne({ hash: sha256(tokens.access_token) }).lean();
  const refresh = await McpToken.findOne({ hash: sha256(tokens.refresh_token!) }).lean();
  assert.equal(access?.expiresAt.getTime(), clock.getTime() + 1800_000);
  assert.equal(refresh?.expiresAt.getTime(), clock.getTime() + 1800_000);

  const week = await grantExpiringIn(7 * 24 * 3600);
  const longer = await issueTokens(week, ['admin.read'], undefined, { now, config });
  assert.equal(longer.expires_in, 3600);
  const longAccess = await McpToken.findOne({ hash: sha256(longer.access_token) }).lean();
  const longRefresh = await McpToken.findOne({ hash: sha256(longer.refresh_token!) }).lean();
  assert.equal(longAccess?.expiresAt.getTime(), clock.getTime() + 3600_000);
  assert.equal(longRefresh?.expiresAt.getTime(), clock.getTime() + 7 * 24 * 3600_000);
});

test('code exchange caps expires_in at the grant expiry and refuses an expired grant', async () => {
  await grantExpiringIn(600);
  const code = await newCode(['admin.read']);
  const tokens = await provider.exchangeAuthorizationCode(client, code, undefined, REDIRECT, config.resourceUrl);
  assert.equal(tokens.expires_in, 600);

  const late = await newCode(['admin.read']);
  await McpGrant.updateOne({ _id: grant._id }, { $set: { expiresAt: new Date(clock.getTime() - 1000) } });
  await assert.rejects(provider.exchangeAuthorizationCode(client, late, undefined, REDIRECT), isError(InvalidGrantError));
});

test('after the connection expires access tokens are rejected and refresh fails with invalid_grant', async () => {
  const day = await grantExpiringIn(24 * 3600);
  const first = await issueTokens(day, ['admin.read'], undefined, { now, config });
  await verifyToken(first.access_token, { now, config });
  advance(23 * 3600 + 1800);
  const second = await provider.exchangeRefreshToken(client, first.refresh_token!);
  assert.equal(second.expires_in, 1800);
  const context = await verifyToken(second.access_token, { now, config });
  assert.equal(context.connectionExpiresAt?.getTime(), day.expiresAt!.getTime());

  await McpToken.updateOne({ hash: sha256(second.access_token) }, { $set: { expiresAt: new Date(clock.getTime() + 3600_000) } });
  await McpToken.updateOne({ hash: sha256(second.refresh_token!) }, { $set: { expiresAt: new Date(clock.getTime() + 3600_000) } });
  advance(1800);
  await assert.rejects(verifyToken(second.access_token, { now, config }), (err: unknown) => {
    assert.ok(err instanceof InvalidTokenError);
    assert.match((err as Error).message, /expired/i);
    return true;
  });
  await assert.rejects(provider.exchangeRefreshToken(client, second.refresh_token!), isError(InvalidGrantError));
});

test('grants without expiresAt are treated as not expired', async () => {
  const tokens = await issueTokens(grant, ['admin.read'], undefined, { now, config });
  assert.equal(tokens.expires_in, 3600);
  const context = await verifyToken(tokens.access_token, { now, config });
  assert.equal(context.connectionExpiresAt, undefined);
  advance(3000);
  const next = await provider.exchangeRefreshToken(client, tokens.refresh_token!);
  assert.equal(next.expires_in, 3600);
});
