import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ServiceError } from '../services/admin/actor';
import { mcpLog } from './log';

export const UNKNOWN_TOOL_ERROR = 'Something went wrong. Nothing was changed.';

export function toToolError(err: unknown): CallToolResult {
  if (err instanceof ServiceError) {
    return {
      isError: true,
      content: [{ type: 'text', text: err.message }],
      structuredContent: { error: err.message, reason: err.reason ?? 'error' },
    };
  }
  mcpLog(`[mcp] tool failed ${err instanceof Error ? err.message : String(err)}`, 'error');
  return {
    isError: true,
    content: [{ type: 'text', text: UNKNOWN_TOOL_ERROR }],
    structuredContent: { error: UNKNOWN_TOOL_ERROR, reason: 'internal_error' },
  };
}

export function jsonRpcError(code: number, message: string) {
  return { jsonrpc: '2.0' as const, error: { code, message }, id: null };
}
