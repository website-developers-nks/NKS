import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { Permission } from '../db/models/permission-group.model';
import { AuditAction } from '../db/models/audit-log.model';
import { ServiceError, hasAnyPermission } from '../services/admin/actor';
import { adminActor, recordAudit } from '../services/audit-log.service';
import { McpContext } from './context';
import { toToolError } from './errors';
import { pickOutput } from './output';

export type McpScope = 'admin.read' | 'admin.write';
export type ToolAuditPolicy = 'always' | 'personal-data' | 'never';

export const TOOL_TIMEOUT_MS = 20_000;
export const TIMEOUT_MESSAGE =
  'This took too long and was stopped. Check the result before trying again, because part of it may already have been done.';
export const PERMISSION_MESSAGE = 'Your permission group does not allow this. Ask an admin with Manage Permissions.';
export const SCOPE_MESSAGE = 'This AI connection only allows reading. Reconnect and allow read and actions to do this.';

export interface ToolResult<O> {
  structured: O;
  summary: string;
  targetIds?: string[];
  counts?: Record<string, number>;
}

export interface ToolDefinition<I, O> {
  name: string;
  title: string;
  description: string;
  scope: McpScope;
  anyOf: Permission[] | 'none';
  input: z.ZodRawShape;
  output?: z.ZodRawShape;
  annotations: ToolAnnotations;
  audit: ToolAuditPolicy;
  handler(input: I, ctx: McpContext): Promise<ToolResult<O>>;
}

export type ToolDef = ToolDefinition<any, any>;

export interface RegisterToolsOptions {
  timeoutMs?: number;
}

export function defineTool<I, O>(def: ToolDefinition<I, O>): ToolDef {
  return def as ToolDef;
}

function scopeAllowed(def: ToolDef, ctx: McpContext): boolean {
  return ctx.scopes.includes(def.scope);
}

function permissionAllowed(def: ToolDef, ctx: McpContext): boolean {
  return def.anyOf === 'none' || hasAnyPermission(ctx.actor, ...def.anyOf);
}

export function toolVisible(def: ToolDef, ctx: McpContext): boolean {
  return scopeAllowed(def, ctx) && permissionAllowed(def, ctx);
}

async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new ServiceError(504, TIMEOUT_MESSAGE, 'timeout');
      reject(err);
      controller.abort(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => work(controller.signal)), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function shouldAudit(policy: ToolAuditPolicy, ok: boolean): boolean {
  if (policy === 'always') return true;
  if (policy === 'personal-data') return ok;
  return false;
}

async function auditCall(
  def: ToolDef,
  ctx: McpContext,
  ok: boolean,
  durationMs: number,
  result: ToolResult<unknown> | undefined,
  err: unknown,
): Promise<void> {
  if (!shouldAudit(def.audit, ok)) return;
  const meta: Record<string, unknown> = {
    tool: def.name,
    clientName: ctx.clientName,
    grantId: ctx.grantId,
    outcome: ok ? 'success' : 'failure',
    durationMs,
  };
  if (result?.targetIds?.length) meta.targetIds = result.targetIds;
  if (result?.counts) meta.counts = result.counts;
  if (!ok) meta.reason = err instanceof ServiceError ? err.reason ?? 'error' : 'internal_error';
  await recordAudit({
    action: AuditAction.AiToolCalled,
    outcome: ok ? 'success' : 'failure',
    actor: adminActor(ctx.admin, { kind: 'mcp', clientName: ctx.clientName, grantId: ctx.grantId }),
    target: { type: 'mcp_tool', id: def.name, label: def.title },
    ip: ctx.actor.context?.ip,
    userAgent: ctx.actor.context?.userAgent,
    meta,
  });
}

async function runTool(def: ToolDef, input: unknown, ctx: McpContext, timeoutMs: number): Promise<CallToolResult> {
  const started = Date.now();
  let result: ToolResult<unknown> | undefined;
  let response: CallToolResult;
  let failure: unknown;
  try {
    if (!scopeAllowed(def, ctx)) throw new ServiceError(403, SCOPE_MESSAGE, 'insufficient_scope');
    if (!permissionAllowed(def, ctx)) throw new ServiceError(403, PERMISSION_MESSAGE, 'missing_permission');
    const value = await withTimeout((signal) => def.handler(input, { ...ctx, signal, startedAt: started }), timeoutMs);
    result = value;
    const structured = def.output ? pickOutput(def.output, value.structured) : value.structured;
    response = { content: [{ type: 'text', text: value.summary }] };
    if (structured !== undefined && structured !== null && typeof structured === 'object') {
      response.structuredContent = structured as Record<string, unknown>;
    }
  } catch (err) {
    failure = err;
    result = undefined;
    response = toToolError(err);
    if (def.output && response.structuredContent) {
      response._meta = { ...response._meta, ...response.structuredContent };
      delete response.structuredContent;
    }
  }
  const ok = failure === undefined;
  if (ctx.stats) {
    ctx.stats.tool = def.name;
    ctx.stats.toolOutcome = ok ? 'ok' : 'error';
  }
  await auditCall(def, ctx, ok, Date.now() - started, result, failure);
  return response;
}

export function registerTools(
  server: McpServer,
  ctx: McpContext,
  defs: ToolDef[],
  options: RegisterToolsOptions = {},
): string[] {
  const timeoutMs = options.timeoutMs ?? TOOL_TIMEOUT_MS;
  const registered: string[] = [];
  for (const def of defs) {
    if (!toolVisible(def, ctx)) continue;
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.input,
        outputSchema: def.output,
        annotations: def.annotations,
      },
      async (input: unknown) => runTool(def, input, ctx, timeoutMs),
    );
    registered.push(def.name);
  }
  return registered;
}
