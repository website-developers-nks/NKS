import { z } from 'zod';
import { AuditAction, AuditCategory } from '../../db/models/audit-log.model';
import { Permission } from '../../db/models/permission-group.model';
import { AuditEntry, searchAuditLogs } from '../../services/admin/audit.service';
import { McpContext } from '../context';
import { ToolDef, defineTool } from '../tool-registry';
import { READ_ONLY, cursor, dateFilter, dateIST, limit, moreHint, toDateIST } from './common';

interface SearchInput {
  category?: AuditCategory;
  action?: AuditAction;
  actorEmail?: string;
  targetId?: string;
  outcome?: 'success' | 'failure';
  since?: string;
  until?: string;
  viaAi?: boolean;
  limit: number;
  cursor?: string;
}

function entryOut(entry: AuditEntry) {
  return { ...entry, createdAt: toDateIST(entry.createdAt) };
}

export const searchAuditLogsTool = defineTool({
  name: 'search_audit_logs',
  title: 'Search audit logs',
  description: [
    'Search the dashboard audit log: who did what and when (sign-ins, users created, onboardings registered or reminded, permission and integration changes, and every AI tool call).',
    'Filter by category, action, the actor\'s email, the target id (e.g. an onboarding or user id), outcome, a time range and viaAi (true: only actions done through an AI connection; false: only actions done in the dashboard).',
    'since and until take a date (YYYY-MM-DD, a whole day in India Standard Time (IST): since from 00:00 IST, until up to the end of that day IST) or a date-time with an offset.',
    'Returns entries newest first with readable labels, paged with cursor. Document names are never shown: for document entries targetLabel is just "document". For AI tool calls, aiTool and aiClient say which tool and which AI app.',
  ].join(' '),
  scope: 'admin.read',
  anyOf: [Permission.ViewAuditLogs],
  input: {
    category: z.enum(AuditCategory).optional().describe('auth, user, permission, onboarding, document, config or ai.'),
    action: z.enum(AuditAction).optional().describe('Exact action, e.g. onboarding.reminded or ai.tool_called.'),
    actorEmail: z.string().trim().max(254).optional().describe('Email of the admin who did it (exact match).'),
    targetId: z.string().trim().max(100).optional().describe('Id of the thing acted on, e.g. an onboarding id, a user id or a tool name.'),
    outcome: z.enum(['success', 'failure']).optional().describe('Only successful or only failed actions.'),
    since: dateFilter('Only entries at or after this. A plain date means from 00:00 IST that day.'),
    until: dateFilter('Only entries at or before this. A plain date includes that whole day (up to 23:59:59 IST).'),
    viaAi: z.boolean().optional().describe('true: only actions done through an AI connection; false: only dashboard actions.'),
    limit,
    cursor,
  },
  output: {
    entries: z.array(
      z.object({
        id: z.string(),
        action: z.string(),
        actionLabel: z.string(),
        category: z.string(),
        categoryLabel: z.string(),
        outcome: z.string(),
        actorLabel: z.string().describe('Who did it; "(via <AI app>)" is added for AI actions.'),
        actorEmail: z.string().optional(),
        targetType: z.string().optional(),
        targetId: z.string().optional(),
        targetLabel: z.string().optional(),
        ip: z.string().optional(),
        viaAi: z.boolean(),
        aiClient: z.string().optional(),
        aiTool: z.string().optional(),
        createdAt: dateIST,
      }),
    ),
    total: z.number().int().describe('Matches across all pages.'),
    nextCursor: z.string().optional().describe('Pass as cursor to get the next page. Absent on the last page.'),
  },
  annotations: READ_ONLY,
  audit: 'personal-data',
  handler: async (input: SearchInput, ctx: McpContext) => {
    const result = await searchAuditLogs(ctx.actor, input);
    const entries = result.items.map(entryOut);
    const lines = entries.map(
      (entry) =>
        `- ${entry.createdAt.ist} ${entry.actorLabel}: ${entry.actionLabel}${entry.aiTool ? ` (${entry.aiTool})` : ''}${entry.targetLabel ? ` → ${entry.targetLabel}` : ''}${entry.outcome === 'failure' ? ' [failed]' : ''}`,
    );
    const summary = entries.length
      ? `Found ${result.total} entr${result.total === 1 ? 'y' : 'ies'}; showing ${entries.length}:\n${lines.join('\n')}${moreHint(result.nextCursor)}`
      : 'No audit entries match.';
    return { structured: { entries, total: result.total, nextCursor: result.nextCursor }, summary };
  },
});

export const auditTools: ToolDef[] = [searchAuditLogsTool];
