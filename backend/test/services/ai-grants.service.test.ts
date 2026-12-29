import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestDb } from '../helpers/db';
import { User, IUser } from '../../src/db/models/user.model';
import { Permission, PermissionGroup } from '../../src/db/models/permission-group.model';
import { McpGrant, IMcpGrant } from '../../src/db/models/mcp-grant.model';
import { McpToken } from '../../src/db/models/mcp-token.model';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { AdminActor, ServiceError } from '../../src/services/admin/actor';
import { McpConfig } from '../../src/mcp/config';
import { issueTokens, McpOAuthProvider } from '../../src/mcp/auth/provider';
import { verifyToken } from '../../src/mcp/auth/verify-token';
import { sha256 } from '../../src/mcp/auth/secrets';

type AiGrantsService = typeof import('../../src/services/admin/ai-grants.service');

const config: McpConfig = {
  enabled: true,
  publicBaseUrl: new URL('https://admin.example.com/'),
  resourceUrl: new URL('https://admin.example.com/api/mcp'),
  redirectAllowlist: [],
  allowLocalhostRedirects: true,
};

let service: AiGrantsService;
let stopDb: () => Promise<void>;
let ada: IUser;
let bob: IUser;
let root: IUser;

const AI = [Permission.UseAiConnector];

function actor(admin: IUser, permissions: Permission[]): AdminActor {
  return { admin, permissions, context: { ip: '10.0.0.9', userAgent: 'test-agent' } };
}

function isServiceError(status: number) {
  return (err: unknown) => {
    assert.ok(err instanceof ServiceError, String(err));
    assert.equal((err as ServiceError).status, status);
    return true;
  };
}

async function grantFor(admin: IUser, clientId: string, clientName = 'Claude', scopes = ['admin.read', 'admin.write']): Promise<IMcpGrant> {
  return McpGrant.create({ admin: admin._id, clientId, clientName, scopes });
}

before(async () => {
  const db = await startTestDb();
  stopDb = db.stop;
  await Promise.all([User.init(), McpGrant.init(), McpToken.init(), AuditLog.init()]);
  service = await import('../../src/services/admin/ai-grants.service');
  const group = await PermissionGroup.create({ name: 'AI', permissions: [Permission.UseAiConnector] });
  ada = await User.create({ email: 'ada@x.com', firstName: 'Ada', lastName: 'Admin', isAdmin: true, permissionGroup: group._id });
  bob = await User.create({ email: 'bob@x.com', firstName: 'Bob', lastName: 'Boss', isAdmin: true, permissionGroup: group._id });
  root = await User.create({ email: 'root@x.com', firstName: 'Root', lastName: 'Owner', isAdmin: true, permissionGroup: group._id });
});

beforeEach(async () => {
  await Promise.all([McpGrant.deleteMany({}), McpToken.deleteMany({}), AuditLog.deleteMany({})]);
});

after(async () => {
  await stopDb();
});

test('listMyGrants returns only the admin\'s active grants and needs use_ai_connector', async () => {
  const mine = await grantFor(ada, 'c-ada', 'Claude', ['admin.read']);
  await grantFor(bob, 'c-bob', 'ChatGPT');
  const gone = await grantFor(ada, 'c-old', 'Old app');
  await McpGrant.updateOne({ _id: gone._id }, { $set: { revokedAt: new Date() } });
  const used = new Date('2026-12-20T10:00:00Z');
  await McpGrant.updateOne({ _id: mine._id }, { $set: { lastUsedAt: used } });

  const list = await service.listMyGrants(actor(ada, AI));
  assert.equal(list.length, 1);
  assert.deepEqual(Object.keys(list[0]).sort(), ['clientName', 'createdAt', 'id', 'lastUsedAt', 'scopes']);
  assert.equal(list[0].id, String(mine._id));
  assert.equal(list[0].clientName, 'Claude');
  assert.deepEqual(list[0].scopes, ['admin.read']);
  assert.equal(list[0].lastUsedAt?.toISOString(), used.toISOString());

  await assert.rejects(() => service.listMyGrants(actor(ada, [Permission.ManagePermissions])), isServiceError(403));
  await assert.rejects(() => service.listMyGrants(actor(ada, [])), isServiceError(403));
});

test('listAllGrants needs manage_permissions and adds the admin name and email', async () => {
  await grantFor(ada, 'c-ada', 'Claude');
  await grantFor(bob, 'c-bob', 'ChatGPT');
  const gone = await grantFor(bob, 'c-gone', 'Gone');
  await McpGrant.updateOne({ _id: gone._id }, { $set: { revokedAt: new Date() } });

  await assert.rejects(() => service.listAllGrants(actor(ada, AI)), isServiceError(403));

  const all = await service.listAllGrants(actor(root, [Permission.ManagePermissions]));
  assert.equal(all.length, 2);
  const byApp = new Map(all.map((item) => [item.clientName, item]));
  assert.deepEqual(byApp.get('Claude')?.admin, { id: String(ada._id), name: 'Ada Admin', email: 'ada@x.com' });
  assert.deepEqual(byApp.get('ChatGPT')?.admin, { id: String(bob._id), name: 'Bob Boss', email: 'bob@x.com' });
});

test('revoking your own grant revokes every token of every family and audits ai.revoked', async () => {
  const grant = await grantFor(ada, 'c-ada');
  const other = await grantFor(ada, 'c-keep', 'Keep me');
  const first = await issueTokens(grant, ['admin.read', 'admin.write'], undefined, { config });
  const second = await issueTokens(grant, ['admin.read'], undefined, { config });
  const kept = await issueTokens(other, ['admin.read'], undefined, { config });

  await verifyToken(first.access_token, { config });
  await verifyToken(second.access_token, { config });

  const result = await service.revokeGrant(actor(ada, AI), { grantId: String(grant._id) });
  assert.deepEqual(result, { id: String(grant._id), revoked: true, tokensRevoked: 4 });

  const saved = await McpGrant.findById(grant._id).lean();
  assert.ok(saved?.revokedAt);
  assert.equal(String(saved?.revokedBy), String(ada._id));

  const tokens = await McpToken.find({ grant: grant._id }).lean();
  assert.equal(tokens.length, 4);
  assert.ok(tokens.every((token) => token.revokedAt));
  assert.deepEqual([...new Set(tokens.map((token) => token.kind))].sort(), ['access', 'refresh']);

  await assert.rejects(() => verifyToken(first.access_token, { config }));
  await assert.rejects(() => verifyToken(second.access_token, { config }));
  await verifyToken(kept.access_token, { config });

  const audits = await AuditLog.find({ action: AuditAction.AiRevoked }).lean();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].category, 'ai');
  assert.equal(audits[0].targetType, 'mcp_grant');
  assert.equal(audits[0].targetId, String(grant._id));
  assert.equal(audits[0].targetLabel, 'Claude');
  assert.equal(audits[0].actorEmail, 'ada@x.com');
  assert.equal(audits[0].actorLabel, 'Ada Admin');
  assert.equal(audits[0].ip, '10.0.0.9');
  assert.equal((audits[0].meta as Record<string, unknown>).tokensRevoked, 4);
  assert.equal((audits[0].meta as Record<string, unknown>).ownerId, undefined);
});

test('old tokens stay dead when the same app is approved again after a revoke', async () => {
  const grant = await grantFor(ada, 'c-ada');
  const tokens = await issueTokens(grant, ['admin.read'], undefined, { config });
  await service.revokeGrant(actor(ada, AI), { grantId: String(grant._id) });

  await McpGrant.updateOne({ _id: grant._id }, { $unset: { revokedAt: 1, revokedBy: 1 } });

  await assert.rejects(() => verifyToken(tokens.access_token, { config }));
  const provider = new McpOAuthProvider({ config });
  const client = { client_id: 'c-ada', redirect_uris: ['http://127.0.0.1/cb'] };
  await assert.rejects(() => provider.exchangeRefreshToken(client, tokens.refresh_token!), (err: Error) => {
    assert.equal(err.name, 'InvalidGrantError');
    return true;
  });
  const refresh = await McpToken.findOne({ hash: sha256(tokens.refresh_token!) }).lean();
  assert.ok(refresh?.revokedAt);
});

test('another admin\'s grant needs manage_permissions to revoke', async () => {
  const grant = await grantFor(bob, 'c-bob', 'ChatGPT');
  const tokens = await issueTokens(grant, ['admin.read'], undefined, { config });

  await assert.rejects(
    () => service.revokeGrant(actor(ada, AI), { grantId: String(grant._id) }),
    (err: unknown) => {
      isServiceError(403)(err);
      assert.equal((err as ServiceError).reason, 'missing_permission');
      return true;
    },
  );
  assert.equal((await McpGrant.findById(grant._id).lean())?.revokedAt, undefined);
  await verifyToken(tokens.access_token, { config });
  assert.equal(await AuditLog.countDocuments({ action: AuditAction.AiRevoked }), 0);

  const result = await service.revokeGrant(actor(root, [Permission.ManagePermissions]), { grantId: String(grant._id) });
  assert.equal(result.revoked, true);
  await assert.rejects(() => verifyToken(tokens.access_token, { config }));

  const saved = await McpGrant.findById(grant._id).lean();
  assert.equal(String(saved?.revokedBy), String(root._id));
  const audit = await AuditLog.findOne({ action: AuditAction.AiRevoked }).lean();
  assert.equal(audit?.actorEmail, 'root@x.com');
  const meta = audit?.meta as Record<string, unknown>;
  assert.equal(meta.ownerId, String(bob._id));
  assert.equal(meta.ownerEmail, 'bob@x.com');
  assert.equal(meta.ownerName, 'Bob Boss');
});

test('revokeGrant refuses bad ids, unknown grants, already revoked grants and admins without either permission', async () => {
  const grant = await grantFor(ada, 'c-ada');
  await assert.rejects(() => service.revokeGrant(actor(ada, AI), { grantId: 'nope' }), isServiceError(400));
  await assert.rejects(
    () => service.revokeGrant(actor(ada, AI), { grantId: String(bob._id) }),
    isServiceError(404),
  );
  await assert.rejects(
    () => service.revokeGrant(actor(ada, [Permission.EmailUsers]), { grantId: String(grant._id) }),
    isServiceError(403),
  );
  await service.revokeGrant(actor(ada, AI), { grantId: String(grant._id) });
  await assert.rejects(() => service.revokeGrant(actor(ada, AI), { grantId: String(grant._id) }), isServiceError(404));
  assert.equal(await AuditLog.countDocuments({ action: AuditAction.AiRevoked }), 1);
});
