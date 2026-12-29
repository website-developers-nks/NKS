import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startTestDb } from '../helpers/db';
import { IUser } from '../../src/db/models/user.model';
import { Permission } from '../../src/db/models/permission-group.model';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { ServiceError } from '../../src/services/admin/actor';
import { McpContext } from '../../src/mcp/context';
import { ToolDef, defineTool, registerTools } from '../../src/mcp/tool-registry';
import { pickOutput } from '../../src/mcp/output';
import { toToolError } from '../../src/mcp/errors';
import { setMcpLogger } from '../../src/mcp/log';

let stop: () => Promise<void>;
const logged: string[] = [];

const admin = { _id: '507f1f77bcf86cd799439011', email: 'a@x.com', firstName: 'Ada', lastName: 'Admin' } as unknown as IUser;

function context(permissions: Permission[], scopes = ['admin.read', 'admin.write']): McpContext {
  const via = { kind: 'mcp' as const, clientName: 'Claude', grantId: 'g1' };
  return {
    admin,
    permissions,
    scopes,
    grantId: 'g1',
    clientId: 'c1',
    clientName: 'Claude',
    expiresAt: new Date(Date.now() + 3600_000),
    actor: { admin, permissions, via },
    requestId: 'r1',
  };
}

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function tool(name: string, overrides: Partial<ToolDef> = {}): ToolDef {
  return defineTool({
    name,
    title: name,
    description: 'test',
    scope: 'admin.read',
    anyOf: 'none',
    input: {},
    annotations,
    audit: 'never',
    handler: async () => ({ structured: { ok: true }, summary: 'ok' }),
    ...overrides,
  } as ToolDef);
}

async function clientFor(ctx: McpContext, defs: ToolDef[], timeoutMs?: number) {
  const server = new McpServer({ name: 't', version: '1' });
  const names = registerTools(server, ctx, defs, timeoutMs ? { timeoutMs } : {});
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'c', version: '1' });
  await client.connect(b);
  return { client, names };
}

before(async () => {
  setMcpLogger((line) => logged.push(line));
  stop = (await startTestDb()).stop;
});

beforeEach(async () => {
  logged.length = 0;
  await AuditLog.deleteMany({});
});

after(async () => {
  await stop();
});

test('registerTools registers only tools allowed by scope and permission', async () => {
  const defs = [
    tool('read_any'),
    tool('read_email', { anyOf: [Permission.EmailUsers] }),
    tool('write_any', { scope: 'admin.write' }),
    tool('write_users', { scope: 'admin.write', anyOf: [Permission.ManageUsers, Permission.EmailUsers] }),
  ];
  const readOnly = await clientFor(context([Permission.EmailUsers], ['admin.read']), defs);
  assert.deepEqual(readOnly.names, ['read_any', 'read_email']);
  const writer = await clientFor(context([Permission.ManageUsers]), defs);
  assert.deepEqual(writer.names, ['read_any', 'write_any', 'write_users']);
  const listed = (await writer.client.listTools()).tools.map((t) => t.name);
  assert.deepEqual(listed, ['read_any', 'write_any', 'write_users']);
});

test('a slow tool is aborted through its signal and reported as a timeout', async () => {
  const message = 'This took too long and was stopped. Check the result before trying again, because part of it may already have been done.';
  let seen: AbortSignal | undefined;
  let abortedAt: number | undefined;
  const slow = tool('slow', {
    handler: (_input: unknown, ctx: McpContext) =>
      new Promise((_resolve, reject) => {
        seen = ctx.signal;
        ctx.signal?.addEventListener('abort', () => {
          abortedAt = Date.now();
          reject(new Error('aborted'));
        });
      }),
  });
  const started = Date.now();
  const { client } = await clientFor(context([]), [slow], 50);
  const result = await client.callTool({ name: 'slow', arguments: {} });
  assert.ok(seen, 'handler received a signal');
  assert.equal(seen.aborted, true);
  assert.ok(abortedAt !== undefined && abortedAt - started < 5000);
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: 'text', text: message }]);
  assert.deepEqual(result.structuredContent, { error: message, reason: 'timeout' });
});

test('a fast tool gets a signal that is never aborted', async () => {
  let seen: AbortSignal | undefined;
  const fast = tool('fast', {
    handler: async (_input: unknown, ctx: McpContext) => {
      seen = ctx.signal;
      return { structured: { ok: true }, summary: 'ok' };
    },
  });
  const { client } = await clientFor(context([]), [fast], 50);
  await client.callTool({ name: 'fast', arguments: {} });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(seen);
  assert.equal(seen.aborted, false);
});

test('a tool gets the time its call started', async () => {
  let startedAt: number | undefined;
  const timed = tool('timed', {
    handler: async (_input: unknown, ctx: McpContext) => {
      startedAt = ctx.startedAt;
      return { structured: { ok: true }, summary: 'ok' };
    },
  });
  const { client } = await clientFor(context([]), [timed]);
  const before = Date.now();
  await client.callTool({ name: 'timed', arguments: {} });
  assert.equal(typeof startedAt, 'number');
  assert.ok(startedAt! >= before && startedAt! <= Date.now());
});

test('service errors map to tool errors and unknown errors are hidden', async () => {
  const failing = tool('failing', {
    handler: async () => {
      throw new ServiceError(404, 'No such user.', 'not_found');
    },
  });
  const broken = tool('broken', {
    handler: async () => {
      throw new Error('database exploded at /secret/path');
    },
  });
  const { client } = await clientFor(context([]), [failing, broken]);
  const a = await client.callTool({ name: 'failing', arguments: {} });
  assert.equal(a.isError, true);
  assert.deepEqual(a.structuredContent, { error: 'No such user.', reason: 'not_found' });
  const b = await client.callTool({ name: 'broken', arguments: {} });
  assert.equal(b.isError, true);
  assert.deepEqual(b.content, [{ type: 'text', text: 'Something went wrong. Nothing was changed.' }]);
  assert.ok(!JSON.stringify(b).includes('exploded'));
  assert.deepEqual(logged, ['[mcp] tool failed Error']);
});

test('unknown tool errors log the error name and code, never the message', () => {
  const duplicate = Object.assign(new Error('E11000 duplicate key error dup key: { email: "secret@x.com" }'), {
    name: 'MongoServerError',
    code: 11000,
  });
  toToolError(duplicate);
  const cast = Object.assign(new Error('Cast to ObjectId failed for value "secret-input"'), { name: 'CastError' });
  toToolError(cast);
  assert.deepEqual(logged, ['[mcp] tool failed MongoServerError code=11000', '[mcp] tool failed CastError']);
  assert.ok(!logged.join(' ').includes('secret'));
});

test('errors from tools with an output schema stay readable by SDK clients', async () => {
  const typed = tool('typed', {
    output: { count: z.number() },
    handler: async () => {
      throw new ServiceError(403, 'Not allowed.', 'missing_permission');
    },
  });
  const { client } = await clientFor(context([]), [typed]);
  await client.listTools();
  const result = await client.callTool({ name: 'typed', arguments: {} });
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: 'text', text: 'Not allowed.' }]);
  assert.equal(result.structuredContent, undefined);
});

test('pickOutput keeps only declared fields', () => {
  const shape = { id: z.string(), nested: z.object({ name: z.string() }) };
  assert.deepEqual(pickOutput(shape, { id: '1', otp: '123456', nested: { name: 'a', authKey: 'k' } }), {
    id: '1',
    nested: { name: 'a' },
  });
});

test('toToolError maps ServiceError and unknown errors', () => {
  const a = toToolError(new ServiceError(400, 'Bad.', 'bad'));
  assert.equal(a.isError, true);
  assert.deepEqual(a.structuredContent, { error: 'Bad.', reason: 'bad' });
  const b = toToolError('weird');
  assert.deepEqual(b.content, [{ type: 'text', text: 'Something went wrong. Nothing was changed.' }]);
  assert.deepEqual(logged, ['[mcp] tool failed NonError(string)']);
});

test('audit policy: always audits failures, personal-data audits successes only, never skips', async () => {
  const always = tool('always_tool', {
    audit: 'always',
    handler: async () => {
      throw new ServiceError(400, 'Bad.', 'bad');
    },
  });
  const personal = tool('personal_tool', { audit: 'personal-data' });
  const personalFail = tool('personal_fail', {
    audit: 'personal-data',
    handler: async () => {
      throw new ServiceError(400, 'Bad.', 'bad');
    },
  });
  const never = tool('never_tool');
  const { client } = await clientFor(context([]), [always, personal, personalFail, never]);
  for (const name of ['always_tool', 'personal_tool', 'personal_fail', 'never_tool']) {
    await client.callTool({ name, arguments: {} });
  }
  const entries = await AuditLog.find({ action: AuditAction.AiToolCalled }).sort({ createdAt: 1 }).lean();
  assert.deepEqual(
    entries.map((e) => [e.meta?.tool, e.outcome]),
    [
      ['always_tool', 'failure'],
      ['personal_tool', 'success'],
    ],
  );
  assert.equal(entries[0].meta?.reason, 'bad');
  assert.equal(entries[0].actorLabel, 'Ada Admin (via Claude)');
});
