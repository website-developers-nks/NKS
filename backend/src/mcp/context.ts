import { randomUUID } from 'node:crypto';
import { Request } from 'express';
import { AdminActor } from '../services/admin/actor';
import { requestContext } from '../services/audit-log.service';
import { McpContextBase } from './auth/verify-token';

export interface McpRequestStats {
  tool?: string;
  toolOutcome?: 'ok' | 'error';
}

export type McpContext = McpContextBase & {
  actor: AdminActor;
  requestId: string;
  stats?: McpRequestStats;
  signal?: AbortSignal;
  startedAt?: number;
};

export function buildContext(base: McpContextBase, req: Request): McpContext {
  return {
    ...base,
    actor: {
      admin: base.admin,
      permissions: base.permissions,
      via: { kind: 'mcp', clientName: base.clientName, grantId: base.grantId },
      context: requestContext(req),
    },
    requestId: randomUUID(),
    stats: {},
  };
}
