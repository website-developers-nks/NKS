import { Types } from 'mongoose';
import { IUser } from '../../db/models/user.model';
import { Notification } from '../../db/models/notification.model';
import { Permission } from '../../db/models/permission-group.model';
import { AdminActor, ServiceError, assertPermission } from './actor';
import { afterCursorFilter, decodeCursor, encodeCursor } from './pagination';

const DEFAULT_LIMIT = 50;

const MAX_LIMIT = 200;

export interface NotificationItem {
  id: string;
  type: string;
  severity: string;
  title: string;
  message: string;
  read: boolean;
  createdAt: Date;
  person: { name: string; email: string } | null;
  onboardingId: string | null;
}

export interface ListNotificationsInput {
  unreadOnly?: boolean;
  limit?: number;
  cursor?: string;
}

export interface ListNotificationsResult {
  items: NotificationItem[];
  unread: number;
  nextCursor?: string;
}

export async function listNotifications(
  actor: AdminActor,
  input: ListNotificationsInput,
): Promise<ListNotificationsResult> {
  assertPermission(actor, Permission.ViewNotifications);

  const limit = Math.min(Math.max(Math.trunc(Number(input.limit)) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const conditions: Record<string, unknown>[] = [];
  if (input.unreadOnly) conditions.push({ read: false });
  if (input.cursor) conditions.push(afterCursorFilter(decodeCursor(input.cursor)));
  const filter = conditions.length ? { $and: conditions } : {};

  const [docs, unread] = await Promise.all([
    Notification.find(filter)
      .populate<{ user: IUser }>('user', 'firstName lastName email')
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean(),
    Notification.countDocuments({ read: false }),
  ]);

  const page = docs.slice(0, limit);
  const items = page.map((n) => {
    const user = n.user as unknown as IUser | undefined;
    return {
      id: (n._id as object).toString(),
      type: n.type,
      severity: n.severity,
      title: n.title,
      message: n.message,
      read: n.read,
      createdAt: n.createdAt,
      person: user ? { name: `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim(), email: user.email } : null,
      onboardingId: n.onboardingAuth ? (n.onboardingAuth as object).toString() : null,
    };
  });

  const result: ListNotificationsResult = { items, unread };
  if (docs.length > limit) {
    const last = page[page.length - 1];
    result.nextCursor = encodeCursor({ createdAt: last.createdAt, id: String(last._id) });
  }
  return result;
}

export async function markNotificationsRead(
  actor: AdminActor,
  input: { ids: string[] },
): Promise<{ count: number; unread: number }> {
  assertPermission(actor, Permission.ViewNotifications);

  if (!Array.isArray(input.ids) || !input.ids.length) {
    throw new ServiceError(400, 'Give the ids of the notifications to mark as read.', 'ids_required');
  }

  const valid = input.ids.filter((id) => Types.ObjectId.isValid(id));
  const update = await Notification.updateMany({ _id: { $in: valid }, read: false }, { read: true });
  const unread = await Notification.countDocuments({ read: false });
  return { count: update.modifiedCount, unread };
}

export async function markAllNotificationsRead(actor: AdminActor): Promise<{ unread: number }> {
  assertPermission(actor, Permission.ViewNotifications);
  await Notification.updateMany({ read: false }, { read: true });
  const unread = await Notification.countDocuments({ read: false });
  return { unread };
}
