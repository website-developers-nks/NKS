import { z } from 'zod';
import { Types } from 'mongoose';
import { PERMISSION_LABELS, PermissionGroup } from '../../db/models/permission-group.model';
import { hasAnyPermission } from '../../services/admin/actor';
import { McpContext } from '../context';
import { ToolDef, defineTool, toolVisible } from '../tool-registry';
import { READ_ONLY, dateIST, fullName, maybeDateIST, toDateIST } from './common';

function unavailableReason(def: ToolDef, ctx: McpContext): string {
  const reasons: string[] = [];
  if (!ctx.scopes.includes(def.scope)) {
    reasons.push(`this connection lacks the ${def.scope} scope (reconnect and allow read and actions)`);
  }
  if (def.anyOf !== 'none' && !hasAnyPermission(ctx.actor, ...def.anyOf)) {
    reasons.push(`needs permission ${def.anyOf.map((permission) => PERMISSION_LABELS[permission]).join(' or ')}`);
  }
  return reasons.join('; ');
}

export function createWhoamiTool(catalog: () => ToolDef[]): ToolDef {
  return defineTool({
    name: 'whoami',
    title: 'Who am I',
    description: [
      'Show which dashboard admin this AI connection acts for, their permission group and permissions, the scopes granted to this connection,',
      'and which tools are available now and why the others are not (missing admin.write scope or a missing permission).',
      'Call it when unsure whether an action is allowed, or when a tool you expect is missing. Every action is logged under this admin\'s name.',
    ].join(' '),
    scope: 'admin.read',
    anyOf: 'none',
    input: {},
    output: {
      admin: z.object({ id: z.string(), name: z.string(), email: z.string() }),
      permissionGroup: z.object({ id: z.string(), name: z.string() }).nullable(),
      permissions: z.array(z.object({ key: z.string(), label: z.string() })),
      scopes: z.array(z.string()).describe('admin.read allows reading; admin.write allows changes and sending.'),
      client: z.string().describe('Name of the AI client this connection belongs to.'),
      connectionExpiresAt: dateIST
        .nullable()
        .describe('When this connection ends. After that the admin must reconnect from the AI app. Null means no end time is set.'),
      tools: z.object({
        available: z.array(z.object({ name: z.string(), title: z.string() })),
        unavailable: z.array(z.object({ name: z.string(), title: z.string(), reason: z.string() })),
      }),
    },
    annotations: READ_ONLY,
    audit: 'never',
    handler: async (_input: Record<string, never>, ctx: McpContext) => {
      const assigned = ctx.admin.permissionGroup;
      const groupId = assigned instanceof Types.ObjectId ? assigned : assigned?._id;
      const group = groupId ? await PermissionGroup.findById(groupId, { name: 1 }).lean() : null;
      const available: { name: string; title: string }[] = [];
      const unavailable: { name: string; title: string; reason: string }[] = [];
      for (const def of catalog()) {
        if (toolVisible(def, ctx)) available.push({ name: def.name, title: def.title });
        else unavailable.push({ name: def.name, title: def.title, reason: unavailableReason(def, ctx) });
      }
      const name = fullName(ctx.admin);
      const permissions = ctx.permissions.map((key) => ({ key, label: PERMISSION_LABELS[key] ?? key }));
      const structured = {
        admin: { id: String(ctx.admin._id), name, email: ctx.admin.email },
        permissionGroup: group ? { id: String(group._id), name: group.name } : null,
        permissions,
        scopes: ctx.scopes,
        client: ctx.clientName,
        connectionExpiresAt: maybeDateIST(ctx.connectionExpiresAt),
        tools: { available, unavailable },
      };
      const lines = [
        `Acting for ${name} <${ctx.admin.email}> through ${ctx.clientName}.`,
        `Permission group: ${group?.name ?? 'none'}. Permissions: ${permissions.map((p) => p.label).join(', ') || 'none'}.`,
        `Scopes: ${ctx.scopes.join(', ')}.`,
        ctx.connectionExpiresAt
          ? `Connection expires: ${toDateIST(ctx.connectionExpiresAt).ist}. After that, ask the admin to reconnect.`
          : 'Connection expires: no end time set.',
        `Available tools: ${available.map((tool) => tool.name).join(', ')}.`,
      ];
      if (unavailable.length) {
        lines.push(`Not available: ${unavailable.map((tool) => `${tool.name} (${tool.reason})`).join('; ')}.`);
      }
      return { structured, summary: lines.join('\n') };
    },
  });
}
