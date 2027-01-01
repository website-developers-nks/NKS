import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { Server } from 'node:http';
import mongoose from 'mongoose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { startTestDb } from '../helpers/db';
import { User, IUser } from '../../src/db/models/user.model';
import { Permission, PermissionGroup } from '../../src/db/models/permission-group.model';
import { UserGroup } from '../../src/db/models/user-group.model';
import { McpClient } from '../../src/db/models/mcp-client.model';
import { McpGrant, IMcpGrant } from '../../src/db/models/mcp-grant.model';
import { McpToken } from '../../src/db/models/mcp-token.model';
import { McpUsage } from '../../src/db/models/mcp-usage.model';
import { RateLimitHit } from '../../src/db/models/rate-limit-hit.model';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { getMcpConfig } from '../../src/mcp/config';
import { issueTokens } from '../../src/mcp/auth/provider';
import { setMcpLogger } from '../../src/mcp/log';
import { usersToolDeps } from '../../src/mcp/tools/users';

const PUBLIC_BASE = 'https://admin.example.com';
const READ_TOOLS = ['whoami', 'search_users', 'get_user', 'list_user_groups', 'get_user_group'];
const WRITE_TOOLS = [
  'create_user',
  'create_user_group',
  'update_user_group',
  'add_group_members',
  'remove_group_member',
  'set_group_fields',
  'set_member_values',
];
const EMAIL_READ_TOOLS = ['list_email_templates', 'list_conversations', 'list_sent_emails', 'get_sent_email'];
const EMAIL_WRITE_TOOLS = [
  'preview_email_to_user',
  'send_email_to_user',
  'preview_group_email',
  'send_group_email',
  'cancel_scheduled_email',
  'preview_scheduled_email_update',
  'update_scheduled_email',
  'enable_replies',
  'create_upload_link',
  'list_upload_link_files',
];
const ALL_READ_TOOLS = [...READ_TOOLS, ...EMAIL_READ_TOOLS];

let stopDb: () => Promise<void>;
let server: Server;
let base: string;
let ada: IUser;
let rita: IUser;
let bob: IUser;
let cara: IUser;
let dev: IUser;
let adaGrant: IMcpGrant;
let ritaGrant: IMcpGrant;
const openClients: Client[] = [];

type Structured = Record<string, any>;

async function connect(grant: IMcpGrant, scopes: string[]): Promise<Client> {
  const tokens = await issueTokens(grant, scopes, undefined, { config: getMcpConfig() });
  const client = new Client({ name: 'tools-test', version: '1.0.0' });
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
  assert.ok(result.structuredContent, `${name} has no structuredContent`);
  assert.equal(result.content[0]?.type, 'text');
  return result.structuredContent as Structured;
}

function errorText(result: CallToolResult): string {
  assert.equal(result.isError, true);
  const first = result.content[0];
  return first?.type === 'text' ? first.text : '';
}

before(async () => {
  setMcpLogger(() => undefined);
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
  await Promise.all([User.init(), UserGroup.init(), McpGrant.init(), McpToken.init(), McpClient.init(), McpUsage.init(), RateLimitHit.init()]);

  const app = (await import('../../src/app')).default;
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const full = await PermissionGroup.create({
    name: 'AI admins',
    permissions: [Permission.UseAiConnector, Permission.EmailUsers, Permission.ManageUsers],
  });
  const limited = await PermissionGroup.create({ name: 'AI readers', permissions: [Permission.UseAiConnector] });

  ada = await User.create({
    email: 'ada@x.com',
    firstName: 'Ada',
    lastName: 'Admin',
    isAdmin: true,
    permissionGroup: full._id,
    authKey: 'dash-key-ada',
  });
  rita = await User.create({ email: 'rita@x.com', firstName: 'Rita', lastName: 'Reader', isAdmin: true, permissionGroup: limited._id });
  bob = await User.create({ email: 'bob@x.com', firstName: 'Bob', lastName: 'Builder', authKey: 'secret-bob' });
  cara = await User.create({ email: 'cara@x.com', firstName: 'Cara', lastName: 'Carter' });
  dev = await User.create({ email: 'dev@x.com', firstName: 'Dev', lastName: 'Patel' });

  adaGrant = await McpGrant.create({ admin: ada._id, clientId: 'client-ada', clientName: 'Claude', scopes: ['admin.read', 'admin.write'] });
  ritaGrant = await McpGrant.create({ admin: rita._id, clientId: 'client-rita', clientName: 'ChatGPT', scopes: ['admin.read', 'admin.write'] });
});

beforeEach(async () => {
  await UserGroup.deleteMany({});
  await AuditLog.deleteMany({});
});

after(async () => {
  await Promise.allSettled(openClients.map((client) => client.close()));
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (stopDb) await stopDb();
});

test('whoami on a read-only grant lists permission labels and only read tools', async () => {
  const client = await connect(adaGrant, ['admin.read']);
  const listed = (await client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(listed, [...ALL_READ_TOOLS].sort());

  const me = await ok(client, 'whoami');
  assert.deepEqual(me.admin, { id: String(ada._id), name: 'Ada Admin', email: 'ada@x.com' });
  assert.equal(me.permissionGroup.name, 'AI admins');
  const labels = me.permissions.map((p: { label: string }) => p.label).sort();
  assert.deepEqual(labels, ['Email Users', 'Manage Users', 'Use AI connector']);
  assert.deepEqual(me.scopes, ['admin.read']);
  assert.equal(me.client, 'Claude');
  assert.equal(me.connectionExpiresAt, null);
  const available = me.tools.available.map((t: { name: string }) => t.name).sort();
  assert.deepEqual(available, [...ALL_READ_TOOLS].sort());
  const unavailable = new Map(me.tools.unavailable.map((t: { name: string; reason: string }) => [t.name, t.reason]));
  for (const name of [...WRITE_TOOLS, ...EMAIL_WRITE_TOOLS]) assert.match(String(unavailable.get(name)), /admin\.write/);
  assert.ok(!JSON.stringify(me).includes('dash-key-ada'));
});

test('whoami shows when the connection expires', async () => {
  const expiresAt = new Date(Date.UTC(2027, 0, 2, 4, 0, 0));
  await McpGrant.updateOne({ _id: ritaGrant._id }, { $set: { expiresAt, duration: '7d' } });
  try {
    const client = await connect(ritaGrant, ['admin.read']);
    const me = await ok(client, 'whoami');
    assert.equal(me.connectionExpiresAt.iso, expiresAt.toISOString());
    assert.match(me.connectionExpiresAt.ist, /IST/);
    const result = await call(client, 'whoami');
    assert.match(JSON.stringify(result.content), /Connection expires/);
  } finally {
    await McpGrant.updateOne({ _id: ritaGrant._id }, { $unset: { expiresAt: 1, duration: 1 } });
  }
});

test('whoami explains missing permissions for an admin without user permissions', async () => {
  const client = await connect(ritaGrant, ['admin.read', 'admin.write']);
  const listed = (await client.listTools()).tools.map((tool) => tool.name);
  assert.deepEqual(listed, ['whoami']);
  const me = await ok(client, 'whoami');
  const unavailable = new Map(me.tools.unavailable.map((t: { name: string; reason: string }) => [t.name, t.reason]));
  assert.match(String(unavailable.get('search_users')), /Manage Users or Email Users/);
  assert.match(String(unavailable.get('create_user')), /needs permission Manage Users$/);
  assert.doesNotMatch(String(unavailable.get('create_user')), /scope/);
});

test('tool annotations follow the spec', async () => {
  const client = await connect(adaGrant, ['admin.read', 'admin.write']);
  const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
  assert.deepEqual([...tools.keys()].sort(), [...ALL_READ_TOOLS, ...WRITE_TOOLS, ...EMAIL_WRITE_TOOLS].sort());
  assert.deepEqual(tools.get('create_user')?.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  });
  assert.equal(tools.get('remove_group_member')?.annotations?.destructiveHint, true);
  assert.equal(tools.get('set_group_fields')?.annotations?.destructiveHint, true);
  for (const name of ALL_READ_TOOLS) assert.equal(tools.get(name)?.annotations?.readOnlyHint, true);
  for (const tool of tools.values()) {
    assert.ok(tool.description && tool.description.length > 80, `${tool.name} description`);
    assert.ok(tool.outputSchema, `${tool.name} outputSchema`);
    for (const [field, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
      assert.ok((schema as { description?: string }).description, `${tool.name}.${field} has no description`);
    }
  }
});

test('search_users strips keys the output schema does not allow, even if the service returns them', async () => {
  const client = await connect(adaGrant, ['admin.read']);
  const original = usersToolDeps.searchUsers;
  usersToolDeps.searchUsers = async (actor, input) => {
    const result = await original(actor, input);
    return {
      ...result,
      authKey: 'top-secret',
      items: result.items.map((item) => ({ ...item, authKey: 'leak', password: 'pw', onboardingKey: 'ok-key' })),
    } as typeof result;
  };
  try {
    const result = await ok(client, 'search_users', { query: 'bob' });
    assert.equal(result.users.length, 1);
    assert.equal(result.users[0].email, 'bob@x.com');
    const text = JSON.stringify(result);
    for (const key of ['authKey', 'password', 'onboardingKey', 'leak', 'top-secret']) assert.ok(!text.includes(key), key);
    assert.deepEqual(Object.keys(result.users[0]).sort(), ['email', 'firstName', 'groups', 'id', 'isAdmin', 'lastName']);
  } finally {
    usersToolDeps.searchUsers = original;
  }
});

test('search_users pages with limit and cursor and filters by group', async () => {
  const client = await connect(adaGrant, ['admin.read']);
  const all = await ok(client, 'search_users', {});
  assert.equal(all.total, 5);
  assert.equal(all.users.length, 5);

  const first = await ok(client, 'search_users', { isAdmin: false, limit: 2 });
  assert.equal(first.total, 3);
  assert.equal(first.users.length, 2);
  assert.ok(first.nextCursor);
  const second = await ok(client, 'search_users', { isAdmin: false, limit: 2, cursor: first.nextCursor });
  assert.equal(second.users.length, 1);
  assert.equal(second.nextCursor, undefined);
  const seen = new Set([...first.users, ...second.users].map((u: { email: string }) => u.email));
  assert.deepEqual([...seen].sort(), ['bob@x.com', 'cara@x.com', 'dev@x.com']);

  const group = await UserGroup.create({ name: 'Builders', members: [bob._id] });
  const inGroup = await ok(client, 'search_users', { groupId: String(group._id) });
  assert.deepEqual(inGroup.users.map((u: { email: string }) => u.email), ['bob@x.com']);
  assert.deepEqual(inGroup.users[0].groups, [{ id: String(group._id), name: 'Builders' }]);

  const tooMany = await call(client, 'search_users', { limit: 101 });
  assert.equal(tooMany.isError, true);
});

test('get_user by email returns groups, dates in IST and email counts', async () => {
  const client = await connect(adaGrant, ['admin.read']);
  await UserGroup.create({ name: 'Ops', members: [cara._id] });
  const user = await ok(client, 'get_user', { email: 'CARA@x.com' });
  assert.equal(user.id, String(cara._id));
  assert.deepEqual(user.groups.map((g: { name: string }) => g.name), ['Ops']);
  assert.match(user.createdAt.iso, /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.match(user.createdAt.ist, /IST$/);
  assert.deepEqual(user.emailCounts, { sent: 0, scheduled: 0 });
  assert.equal(user.onboardings, undefined);
  assert.ok(!JSON.stringify(user).includes('authKey'));

  const missing = await call(client, 'get_user', {});
  assert.match(errorText(missing), /userId or an email/);
  assert.deepEqual(missing._meta, { error: 'Give a userId or an email.', reason: 'invalid_input' });
});

test('create_user creates a non-admin, ignores isAdmin, and names the existing id on duplicates', async () => {
  const client = await connect(adaGrant, ['admin.read', 'admin.write']);
  const created = await ok(client, 'create_user', { email: 'New.Joiner@x.com', firstName: 'New', lastName: 'Joiner', isAdmin: true });
  assert.equal(created.user.email, 'new.joiner@x.com');
  assert.equal(created.user.isAdmin, false);
  const stored = await User.findById(created.user.id).lean();
  assert.equal(stored?.isAdmin, false);

  const audit = await AuditLog.findOne({ action: AuditAction.UserCreated }).lean();
  assert.equal(audit?.actorLabel, 'Ada Admin (via Claude)');

  const dup = await call(client, 'create_user', { email: 'bob@x.com', firstName: 'B', lastName: 'B' });
  assert.match(errorText(dup), new RegExp(`user id ${String(bob._id)}`));
  assert.equal((dup._meta as Structured).reason, 'duplicate_email');
  await User.deleteOne({ _id: created.user.id });
});

test('group lifecycle: create, list, update, add members by email, remove', async () => {
  const client = await connect(adaGrant, ['admin.read', 'admin.write']);
  const created = await ok(client, 'create_user_group', {
    name: 'Jan joiners',
    description: 'January batch',
    memberEmails: ['bob@x.com'],
  });
  assert.equal(created.group.memberCount, 1);
  assert.match(created.group.createdAt.ist, /IST$/);
  const groupId = created.group.id;

  await ok(client, 'create_user_group', { name: 'Other team' });
  const listed = await ok(client, 'list_user_groups', { query: 'jan' });
  assert.equal(listed.total, 1);
  assert.equal(listed.groups[0].id, groupId);
  const paged = await ok(client, 'list_user_groups', { limit: 1 });
  assert.equal(paged.total, 2);
  assert.ok(paged.nextCursor);
  const rest = await ok(client, 'list_user_groups', { limit: 1, cursor: paged.nextCursor });
  assert.equal(rest.groups.length, 1);
  assert.notEqual(rest.groups[0].id, paged.groups[0].id);

  const renamed = await ok(client, 'update_user_group', { groupId, name: 'January joiners', description: '' });
  assert.equal(renamed.group.name, 'January joiners');
  assert.equal(renamed.group.description, null);

  const added = await ok(client, 'add_group_members', {
    groupId,
    emails: ['BOB@x.com', 'cara@x.com', 'ghost@x.com'],
    userIds: [String(dev._id)],
  });
  assert.equal(added.added, 2);
  assert.deepEqual(added.alreadyMembers, ['BOB@x.com']);
  assert.deepEqual(added.notFound, ['ghost@x.com']);
  assert.equal(added.group.memberCount, 3);

  const byId = await ok(client, 'add_group_members', { groupId, userIds: [String(dev._id)] });
  assert.equal(byId.added, 0);
  assert.deepEqual(byId.alreadyMembers, [String(dev._id)]);

  const removed = await ok(client, 'remove_group_member', { groupId, email: 'cara@x.com' });
  assert.equal(removed.ok, true);
  assert.equal(removed.group.memberCount, 2);
  const again = await call(client, 'remove_group_member', { groupId, userId: String(cara._id) });
  assert.match(errorText(again), /not a member/);
});

test('set_member_values by email and label changes one cell and get_user_group shows it', async () => {
  const client = await connect(adaGrant, ['admin.read', 'admin.write']);
  const group = await UserGroup.create({
    name: 'Desks',
    members: [bob._id, cara._id],
    fields: [
      { key: 'desk', label: 'Desk' },
      { key: 'joiningDate', label: 'Joining date' },
    ],
    memberValues: { [String(bob._id)]: { desk: 'A1', joiningDate: '2 Jan' }, [String(cara._id)]: { desk: 'B2' } },
  });
  const groupId = String(group._id);

  const result = await ok(client, 'set_member_values', {
    groupId,
    values: { 'Cara@x.com': { 'joining date': '5 Jan' }, 'ghost@x.com': { desk: 'Z' } },
  });
  assert.deepEqual(result, { updated: 1, unknownMembers: ['ghost@x.com'], unknownFields: [] });

  const detail = await ok(client, 'get_user_group', { groupId });
  const values = new Map(detail.members.map((m: { email: string; values: Record<string, string> }) => [m.email, m.values]));
  assert.deepEqual(values.get('cara@x.com'), { desk: 'B2', joiningDate: '5 Jan' });
  assert.deepEqual(values.get('bob@x.com'), { desk: 'A1', joiningDate: '2 Jan' });
  assert.deepEqual(detail.fields, [
    { key: 'desk', label: 'Desk' },
    { key: 'joiningDate', label: 'Joining date' },
  ]);
  assert.equal(detail.memberCount, 2);

  const cleared = await ok(client, 'set_member_values', { groupId, values: { [String(bob._id)]: { desk: '', nope: 'x' } } });
  assert.deepEqual(cleared, { updated: 1, unknownMembers: [], unknownFields: ['nope'] });
  const after = await ok(client, 'get_user_group', { groupId });
  const bobAfter = after.members.find((m: { email: string }) => m.email === 'bob@x.com');
  assert.deepEqual(bobAfter.values, { desk: '', joiningDate: '2 Jan' });
});

test('set_group_fields keeps values of kept fields and removes values of dropped fields', async () => {
  const client = await connect(adaGrant, ['admin.read', 'admin.write']);
  const group = await UserGroup.create({
    name: 'Fields',
    members: [bob._id],
    fields: [
      { key: 'seat', label: 'Desk' },
      { key: 'laptop', label: 'Laptop' },
    ],
    memberValues: { [String(bob._id)]: { seat: 'A1', laptop: 'Mac' } },
  });
  const groupId = String(group._id);
  const result = await ok(client, 'set_group_fields', {
    groupId,
    fields: [{ label: 'Desk' }, { label: 'Start time' }],
  });
  assert.deepEqual(result.fields, [
    { key: 'seat', label: 'Desk' },
    { key: 'startTime', label: 'Start time' },
  ]);
  assert.deepEqual(result.removedFields, [{ key: 'laptop', label: 'Laptop' }]);
  const detail = await ok(client, 'get_user_group', { groupId });
  assert.deepEqual(detail.members[0].values, { seat: 'A1', startTime: '' });

  const reserved = await call(client, 'set_group_fields', { groupId, fields: [{ label: 'First name' }] });
  assert.match(errorText(reserved), /already available/);
});

test('every write tool writes exactly one ai.tool_called audit with the client name and via ai', async () => {
  const client = await connect(adaGrant, ['admin.read', 'admin.write']);
  const created = await ok(client, 'create_user_group', { name: 'Audit group', memberIds: [String(bob._id)] });
  const groupId = created.group.id;
  await ok(client, 'update_user_group', { groupId, description: 'Audited' });
  await ok(client, 'add_group_members', { groupId, userIds: [String(cara._id)] });
  await ok(client, 'set_group_fields', { groupId, fields: [{ label: 'Desk' }] });
  await ok(client, 'set_member_values', { groupId, values: { [String(bob._id)]: { Desk: 'A1' } } });
  await ok(client, 'remove_group_member', { groupId, userId: String(cara._id) });
  const user = await ok(client, 'create_user', { email: 'audit.user@x.com', firstName: 'Audit', lastName: 'User' });

  const entries = await AuditLog.find({ action: AuditAction.AiToolCalled }).lean();
  for (const name of WRITE_TOOLS) {
    const mine = entries.filter((entry) => entry.meta?.tool === name);
    assert.equal(mine.length, 1, `${name} audits`);
    assert.equal(mine[0].meta?.clientName, 'Claude');
    assert.equal(mine[0].meta?.via, 'ai');
    assert.equal(mine[0].meta?.outcome, 'success');
    assert.equal(mine[0].actorLabel, 'Ada Admin (via Claude)');
  }
  assert.equal(entries.length, WRITE_TOOLS.length);

  await AuditLog.deleteMany({});
  const failed = await call(client, 'update_user_group', { groupId: new mongoose.Types.ObjectId().toString(), name: 'X' });
  assert.equal(failed.isError, true);
  const failure = await AuditLog.find({ action: AuditAction.AiToolCalled }).lean();
  assert.equal(failure.length, 1);
  assert.equal(failure[0].meta?.outcome, 'failure');

  await AuditLog.deleteMany({});
  await ok(client, 'get_user_group', { groupId });
  await ok(client, 'list_user_groups', {});
  await ok(client, 'whoami');
  const reads = await AuditLog.find({ action: AuditAction.AiToolCalled }).lean();
  assert.deepEqual(reads.map((entry) => entry.meta?.tool), ['get_user_group']);
  await User.deleteOne({ _id: user.user.id });
});

test('a read-only grant cannot call write tools', async () => {
  const client = await connect(adaGrant, ['admin.read']);
  const result = await call(client, 'create_user', { email: 'x@x.com', firstName: 'X', lastName: 'Y' });
  assert.equal(result.isError, true);
  assert.equal(await User.countDocuments({ email: 'x@x.com' }), 0);
});
