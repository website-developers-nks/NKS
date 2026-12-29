import { z } from 'zod';
import { Permission } from '../../db/models/permission-group.model';
import * as notificationsService from '../../services/admin/notifications.service';
import { NotificationItem } from '../../services/admin/notifications.service';
import { McpContext } from '../context';
import { ToolDef, defineTool } from '../tool-registry';
import { READ_ONLY, cursor, dateIST, limit, moreHint, objectId, toDateIST } from './common';

export const MAX_NOTIFICATION_MESSAGE = 500;

const VIEW = [Permission.ViewNotifications];

function capMessage(message: string): string {
  return message.length > MAX_NOTIFICATION_MESSAGE ? `${message.slice(0, MAX_NOTIFICATION_MESSAGE - 1)}…` : message;
}

const SYNC_TYPES = new Set(['sheet_sync_failed', 'drive_sync_failed']);
const SYNC_DETAIL_HIDDEN = 'The error details are shown only in the dashboard notifications.';

function safeMessage(item: NotificationItem): string {
  if (!SYNC_TYPES.has(item.type)) return item.message;
  const fixed = /^.*?after \d+ attempts\./.exec(item.message);
  if (fixed && fixed[0].length === item.message.length) return item.message;
  return fixed ? `${fixed[0]} ${SYNC_DETAIL_HIDDEN}` : `${item.title}. ${SYNC_DETAIL_HIDDEN}`;
}

function notificationOut(item: NotificationItem) {
  return {
    id: item.id,
    type: item.type,
    severity: item.severity,
    title: item.title,
    message: capMessage(safeMessage(item)),
    read: item.read,
    createdAt: toDateIST(item.createdAt),
    person: item.person,
    onboardingId: item.onboardingId,
  };
}

export const listNotificationsTool = defineTool({
  name: 'list_notifications',
  title: 'List notifications',
  description: [
    'List the dashboard notifications: problems the system reports to admins, such as an onboarding invite that could not be sent',
    'or a Google Sheet / Drive sync that failed. Newest first, paged with cursor; set unreadOnly to see only new ones.',
    `Returns id, type, severity, title, message (cut to ${MAX_NOTIFICATION_MESSAGE} characters), read, created time, the person involved and the related onboarding id`,
    '(use it with get_onboarding_progress), plus the total number of unread notifications.',
    'The technical error text of Sheet / Drive sync failures is left out because it can contain document names or answers; the dashboard shows it.',
    'Notifications are shared by all admins. Related: mark_notifications_read.',
  ].join(' '),
  scope: 'admin.read',
  anyOf: VIEW,
  input: {
    unreadOnly: z.boolean().optional().describe('true to list only unread notifications.'),
    limit,
    cursor,
  },
  output: {
    notifications: z.array(
      z.object({
        id: z.string(),
        type: z.string().describe('invite_failed, sheet_sync_failed, drive_sync_failed or sync_stranded.'),
        severity: z.string().describe('info, warning or error.'),
        title: z.string(),
        message: z.string(),
        read: z.boolean(),
        createdAt: dateIST,
        person: z.object({ name: z.string(), email: z.string() }).nullable(),
        onboardingId: z.string().nullable().describe('The related onboarding, if any (link to get_onboarding_progress).'),
      }),
    ),
    unread: z.number().int().describe('Unread notifications in total.'),
    nextCursor: z.string().optional().describe('Pass as cursor to get the next page. Absent on the last page.'),
  },
  annotations: READ_ONLY,
  audit: 'personal-data',
  handler: async (input: { unreadOnly?: boolean; limit: number; cursor?: string }, ctx: McpContext) => {
    const result = await notificationsService.listNotifications(ctx.actor, input);
    const notifications = result.items.map(notificationOut);
    const lines = notifications.map(
      (item) => `- [${item.read ? 'read' : 'unread'}] ${item.createdAt.ist} ${item.title}: ${item.message} (id ${item.id})`,
    );
    const summary = notifications.length
      ? `${result.unread} unread in total. Showing ${notifications.length}:\n${lines.join('\n')}${moreHint(result.nextCursor)}`
      : `No notifications to show. ${result.unread} unread in total.`;
    return { structured: { notifications, unread: result.unread, nextCursor: result.nextCursor }, summary };
  },
});

export const markNotificationsReadTool = defineTool({
  name: 'mark_notifications_read',
  title: 'Mark notifications read',
  description: [
    'Mark specific dashboard notifications as read, by id (from list_notifications). Give 1 to 100 ids.',
    'Notifications are shared by all admins, so marking one read hides it as new for everyone; there is no "mark all" here. Ask the user before marking ones they have not seen.',
    'Returns how many were changed and how many unread remain.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: VIEW,
  input: {
    ids: z
      .array(objectId('notification'))
      .min(1)
      .max(100)
      .describe('Ids of the notifications to mark as read (1-100, from list_notifications).'),
  },
  output: {
    count: z.number().int().describe('Notifications changed from unread to read.'),
    unread: z.number().int().describe('Unread notifications left in total.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  audit: 'always',
  handler: async (input: { ids: string[] }, ctx: McpContext) => {
    const result = await notificationsService.markNotificationsRead(ctx.actor, input);
    return {
      structured: result,
      summary: `Marked ${result.count} notification(s) as read. ${result.unread} unread left.`,
      targetIds: input.ids,
      counts: { marked: result.count },
    };
  },
});

export const notificationTools: ToolDef[] = [listNotificationsTool, markNotificationsReadTool];
