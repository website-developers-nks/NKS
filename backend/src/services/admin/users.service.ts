import { Types } from 'mongoose';
import { User } from '../../db/models/user.model';
import { UserGroup } from '../../db/models/user-group.model';
import { OnboardingAuth, employmentTypeOf } from '../../db/models/onboarding-auth.model';
import { OnboardingData } from '../../db/models/onboarding-data.model';
import { ScheduledEmail, ScheduledEmailStatus } from '../../db/models/scheduled-email.model';
import { Permission, IPermissionGroup } from '../../db/models/permission-group.model';
import { AuditAction } from '../../db/models/audit-log.model';
import { adminActor, recordAudit } from '../audit-log.service';
import { AdminActor, ServiceError, assertPermission, hasAnyPermission } from './actor';
import { OnboardingStatus, onboardingStatus } from './onboarding-status';
import { afterCursorFilter, decodeCursor, encodeCursor } from './pagination';

export interface OnboardingBrief {
  id: string;
  status: OnboardingStatus;
  started: boolean;
  department: string | null;
  location: string;
  employmentType: string;
  createdAt: Date;
  expiresAt: Date | null;
  submittedAt?: Date;
}

export interface UserSummary {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  isAdmin: boolean;
  groups: { id: string; name: string }[];
  latestOnboarding?: OnboardingBrief;
}

export interface UserDetail extends UserSummary {
  createdAt?: Date;
  permissionGroup?: { id: string; name: string } | null;
  onboardings?: OnboardingBrief[];
  emailCounts?: { sent: number; scheduled: number };
}

export interface SearchUsersInput {
  query?: string;
  isAdmin?: boolean;
  groupId?: string;
  limit: number;
  cursor?: string;
}

export interface SearchUsersResult {
  items: UserSummary[];
  nextCursor?: string;
  total: number;
}

const ONBOARDING_VIEW_PERMISSIONS = [
  Permission.ViewOnboardingList,
  Permission.ViewOnboardingResults,
  Permission.ManageOnboardings,
];

const MAX_SEARCH_LIMIT = 100;

type LeanUserBasics = {
  _id: Types.ObjectId;
  email: string;
  firstName: string;
  lastName: string;
  isAdmin?: boolean;
};

export function canSeeOnboarding(actor: AdminActor): boolean {
  return hasAnyPermission(actor, ...ONBOARDING_VIEW_PERMISSIONS);
}

export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function onboardingBriefsByUser(userIds: string[]): Promise<Map<string, OnboardingBrief[]>> {
  const byUser = new Map<string, OnboardingBrief[]>();
  if (!userIds.length) return byUser;

  const auths = await OnboardingAuth.find(
    { user: { $in: userIds.map((id) => new Types.ObjectId(id)) } },
    {
      user: 1,
      completed: 1,
      expired: 1,
      expirationDate: 1,
      lastActivityAt: 1,
      department: 1,
      location: 1,
      employmentType: 1,
      onboardingDataId: 1,
      createdAt: 1,
    },
  )
    .sort({ createdAt: -1, _id: -1 })
    .lean();

  const dataIds = auths.map((auth) => auth.onboardingDataId).filter((id): id is Types.ObjectId => !!id);
  const submittedById = new Map<string, Date>();
  if (dataIds.length) {
    const data = await OnboardingData.find({ _id: { $in: dataIds } }, { submittedAt: 1 }).lean();
    for (const entry of data) {
      if (entry.submittedAt) submittedById.set(String(entry._id), entry.submittedAt);
    }
  }

  const now = Date.now();
  for (const auth of auths) {
    const userId = String(auth.user);
    const brief: OnboardingBrief = {
      id: String(auth._id),
      status: onboardingStatus(auth, now),
      started: !!auth.lastActivityAt,
      department: auth.department ?? null,
      location: auth.location,
      employmentType: employmentTypeOf(auth),
      createdAt: auth.createdAt,
      expiresAt: auth.expirationDate ?? null,
    };
    const submittedAt = auth.onboardingDataId ? submittedById.get(String(auth.onboardingDataId)) : undefined;
    if (submittedAt) brief.submittedAt = submittedAt;
    const list = byUser.get(userId) ?? [];
    list.push(brief);
    byUser.set(userId, list);
  }
  return byUser;
}

export async function summarizeUsers(
  actor: AdminActor,
  users: LeanUserBasics[],
  onboardings?: Map<string, OnboardingBrief[]>,
): Promise<UserSummary[]> {
  const ids = users.map((user) => String(user._id));
  const groupsByUser = new Map<string, { id: string; name: string }[]>();
  if (ids.length) {
    const groups = await UserGroup.find({ members: { $in: users.map((user) => user._id) } }, { name: 1, members: 1 })
      .sort({ name: 1 })
      .collation({ locale: 'en' })
      .lean();
    const wanted = new Set(ids);
    for (const group of groups) {
      for (const member of group.members ?? []) {
        const memberId = String(member);
        if (!wanted.has(memberId)) continue;
        const list = groupsByUser.get(memberId) ?? [];
        list.push({ id: String(group._id), name: group.name });
        groupsByUser.set(memberId, list);
      }
    }
  }

  const showOnboarding = canSeeOnboarding(actor);
  const briefs = showOnboarding ? (onboardings ?? (await onboardingBriefsByUser(ids))) : new Map<string, OnboardingBrief[]>();

  return users.map((user) => {
    const id = String(user._id);
    const summary: UserSummary = {
      id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      isAdmin: !!user.isAdmin,
      groups: groupsByUser.get(id) ?? [],
    };
    const latest = briefs.get(id)?.[0];
    if (showOnboarding && latest) summary.latestOnboarding = latest;
    return summary;
  });
}

export async function searchUsers(actor: AdminActor, input: SearchUsersInput): Promise<SearchUsersResult> {
  assertPermission(actor, Permission.ManageUsers, Permission.EmailUsers);

  const limit = Math.min(Math.max(Math.trunc(Number(input.limit) || 0), 1), MAX_SEARCH_LIMIT);
  const conditions: Record<string, unknown>[] = [];

  const terms = (input.query ?? '').trim().split(/\s+/).filter(Boolean);
  for (const term of terms) {
    const pattern = new RegExp(escapeRegex(term), 'i');
    conditions.push({ $or: [{ firstName: pattern }, { lastName: pattern }, { email: pattern }] });
  }

  if (input.isAdmin !== undefined) {
    conditions.push(input.isAdmin ? { isAdmin: true } : { isAdmin: { $ne: true } });
  }

  if (input.groupId !== undefined) {
    if (!Types.ObjectId.isValid(input.groupId)) throw new ServiceError(400, 'Invalid group id.', 'invalid_id');
    const group = await UserGroup.findById(input.groupId, { members: 1 }).lean();
    if (!group) throw new ServiceError(404, 'Group not found.', 'not_found');
    conditions.push({ _id: { $in: group.members ?? [] } });
  }

  const filter = conditions.length ? { $and: conditions } : {};
  const pageFilter = input.cursor
    ? { $and: [...conditions, afterCursorFilter(decodeCursor(input.cursor))] }
    : filter;

  const [total, users] = await Promise.all([
    User.countDocuments(filter),
    User.find(pageFilter, { email: 1, firstName: 1, lastName: 1, isAdmin: 1, createdAt: 1 })
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean(),
  ]);

  const page = users.slice(0, limit);
  const items = await summarizeUsers(actor, page);
  const result: SearchUsersResult = { items, total };
  if (users.length > limit) {
    const last = page[page.length - 1];
    result.nextCursor = encodeCursor({ createdAt: last.createdAt, id: String(last._id) });
  }
  return result;
}

export async function getUser(actor: AdminActor, input: { userId?: string; email?: string }): Promise<UserDetail> {
  assertPermission(actor, Permission.ManageUsers, Permission.ManagePermissions, Permission.EmailUsers);

  let filter: Record<string, unknown>;
  if (input.userId) {
    if (!Types.ObjectId.isValid(input.userId)) throw new ServiceError(400, 'Invalid user id.', 'invalid_id');
    filter = { _id: new Types.ObjectId(input.userId) };
  } else if (input.email && input.email.trim()) {
    filter = { email: input.email.trim().toLowerCase() };
  } else {
    throw new ServiceError(400, 'Give a userId or an email.', 'invalid_input');
  }

  const user = await User.findOne(filter, { email: 1, firstName: 1, lastName: 1, isAdmin: 1, permissionGroup: 1, createdAt: 1 })
    .populate<{ permissionGroup: IPermissionGroup }>('permissionGroup', 'name')
    .lean();
  if (!user) throw new ServiceError(404, 'User not found.', 'not_found');

  const id = String(user._id);
  const showOnboarding = canSeeOnboarding(actor);
  const onboardings = showOnboarding ? await onboardingBriefsByUser([id]) : undefined;
  const [summary] = await summarizeUsers(actor, [user], onboardings);
  const detail: UserDetail = { ...summary };

  if (hasAnyPermission(actor, Permission.ManageUsers, Permission.ManagePermissions)) {
    const group = user.permissionGroup as IPermissionGroup | undefined;
    detail.createdAt = user.createdAt;
    detail.permissionGroup = group ? { id: String(group._id), name: group.name } : null;
  }

  if (showOnboarding) detail.onboardings = onboardings?.get(id) ?? [];

  if (hasAnyPermission(actor, Permission.EmailUsers)) {
    const mine = { $or: [{ user: user._id }, { recipients: user._id }] };
    const [sent, scheduled] = await Promise.all([
      ScheduledEmail.countDocuments({ ...mine, status: ScheduledEmailStatus.Sent }),
      ScheduledEmail.countDocuments({ ...mine, status: ScheduledEmailStatus.Pending }),
    ]);
    detail.emailCounts = { sent, scheduled };
  }

  return detail;
}

export async function listUserDirectory(actor: AdminActor) {
  assertPermission(actor, Permission.ManageUsers, Permission.EmailUsers);
  const users = await User.find({}, { email: 1, firstName: 1, lastName: 1, isAdmin: 1 })
    .sort({ firstName: 1, lastName: 1 })
    .collation({ locale: 'en' })
    .lean();
  return users.map((user) => ({
    id: user._id.toString(),
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    isAdmin: user.isAdmin,
  }));
}

export async function listUsers(actor: AdminActor) {
  assertPermission(actor, Permission.ManageUsers, Permission.ManagePermissions);
  const users = await User.find(
    {},
    { _id: 1, email: 1, firstName: 1, lastName: 1, isAdmin: 1, permissionGroup: 1, createdAt: 1 },
  )
    .populate<{ permissionGroup: IPermissionGroup }>('permissionGroup', 'name')
    .sort({ createdAt: -1 })
    .lean();

  return users.map((u) => {
    const group = u.permissionGroup as IPermissionGroup | undefined;
    return {
      id: u._id.toString(),
      email: u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      isAdmin: !!u.isAdmin,
      permissionGroup: group ? { id: (group._id as object).toString(), name: group.name } : null,
      createdAt: u.createdAt,
    };
  });
}

export async function createPlainUser(
  actor: AdminActor,
  input: { email: string; firstName: string; lastName: string },
): Promise<{ id: string; email: string; firstName: string; lastName: string; isAdmin: boolean }> {
  assertPermission(actor, Permission.ManageUsers);

  const { email, firstName, lastName } = input;
  if (!email || !firstName || !lastName) {
    throw new ServiceError(400, 'email, firstName and lastName are required.');
  }

  let user;
  try {
    user = await User.create({ email, firstName, lastName, isAdmin: false, mustChangePassword: false });
  } catch (err: unknown) {
    if ((err as { code?: number }).code === 11000) {
      const existing = await User.findOne({ email: String(email).trim().toLowerCase() }, { _id: 1 }).lean();
      throw new ServiceError(
        409,
        'A user with this email already exists.',
        'duplicate_email',
        existing ? { existingUserId: String(existing._id) } : undefined,
      );
    }
    throw err;
  }

  const id = (user._id as object).toString();
  await recordAudit({
    action: AuditAction.UserCreated,
    actor: adminActor(actor.admin, actor.via),
    target: { type: 'user', id, label: user.email },
    ip: actor.context?.ip,
    userAgent: actor.context?.userAgent,
    meta: { isAdmin: user.isAdmin },
  });

  return {
    id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    isAdmin: user.isAdmin,
  };
}
