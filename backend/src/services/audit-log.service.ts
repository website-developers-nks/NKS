import { Request } from 'express';
import { Types } from 'mongoose';
import {
  AuditLog,
  AuditAction,
  AuditCategory,
  AuditOutcome,
  IAuditLog,
} from '../db/models/audit-log.model';
import { IUser } from '../db/models/user.model';

const CATEGORY_BY_ACTION: Record<AuditAction, AuditCategory> = {
  [AuditAction.LoginFailed]: AuditCategory.Auth,
  [AuditAction.LoginPasswordOk]: AuditCategory.Auth,
  [AuditAction.LoginOtpFailed]: AuditCategory.Auth,
  [AuditAction.LoginSuccess]: AuditCategory.Auth,
  [AuditAction.Logout]: AuditCategory.Auth,
  [AuditAction.PasswordChanged]: AuditCategory.Auth,
  [AuditAction.UserCreated]: AuditCategory.User,
  [AuditAction.UserDeleted]: AuditCategory.User,
  [AuditAction.UserPermissionGroupChanged]: AuditCategory.User,
  [AuditAction.PermissionGroupCreated]: AuditCategory.Permission,
  [AuditAction.PermissionGroupUpdated]: AuditCategory.Permission,
  [AuditAction.PermissionGroupDeleted]: AuditCategory.Permission,
  [AuditAction.OnboardingCreated]: AuditCategory.Onboarding,
  [AuditAction.OnboardingExpired]: AuditCategory.Onboarding,
  [AuditAction.OnboardingReminded]: AuditCategory.Onboarding,
  [AuditAction.OnboardingExported]: AuditCategory.Onboarding,
  [AuditAction.OnboardingDraftCreated]: AuditCategory.Onboarding,
  [AuditAction.OnboardingDraftUpdated]: AuditCategory.Onboarding,
  [AuditAction.OnboardingDraftDeleted]: AuditCategory.Onboarding,
  [AuditAction.OnboardingDraftSent]: AuditCategory.Onboarding,
  [AuditAction.DocumentDownloaded]: AuditCategory.Document,
  [AuditAction.ConfigSheetChanged]: AuditCategory.Config,
  [AuditAction.ConfigDriveChanged]: AuditCategory.Config,
  [AuditAction.ConfigSlackChanged]: AuditCategory.Config,
  [AuditAction.AiConnected]: AuditCategory.Ai,
  [AuditAction.AiRevoked]: AuditCategory.Ai,
  [AuditAction.AiTokenReuseDetected]: AuditCategory.Ai,
  [AuditAction.AiToolCalled]: AuditCategory.Ai,
  [AuditAction.AiUploadLinkCreated]: AuditCategory.Ai,
  [AuditAction.AiFileUploaded]: AuditCategory.Ai,
  [AuditAction.CvDownloaded]: AuditCategory.Recruitment,
  [AuditAction.CvStatusChanged]: AuditCategory.Recruitment,
  [AuditAction.ScheduledEmailUpdated]: AuditCategory.Email,
};

export const AUDIT_ACTION_LABELS: Record<AuditAction, string> = {
  [AuditAction.LoginFailed]: 'Login failed (bad password)',
  [AuditAction.LoginPasswordOk]: 'Login password accepted',
  [AuditAction.LoginOtpFailed]: 'Login OTP incorrect',
  [AuditAction.LoginSuccess]: 'Logged in',
  [AuditAction.Logout]: 'Logged out',
  [AuditAction.PasswordChanged]: 'Changed password',
  [AuditAction.UserCreated]: 'Created user',
  [AuditAction.UserDeleted]: 'Deleted user',
  [AuditAction.UserPermissionGroupChanged]: 'Changed user permission group',
  [AuditAction.PermissionGroupCreated]: 'Created permission group',
  [AuditAction.PermissionGroupUpdated]: 'Updated permission group',
  [AuditAction.PermissionGroupDeleted]: 'Deleted permission group',
  [AuditAction.OnboardingCreated]: 'Registered onboarding',
  [AuditAction.OnboardingExpired]: 'Expired onboarding',
  [AuditAction.OnboardingReminded]: 'Sent onboarding reminder',
  [AuditAction.OnboardingExported]: 'Exported onboarding data',
  [AuditAction.OnboardingDraftCreated]: 'Saved onboarding draft',
  [AuditAction.OnboardingDraftUpdated]: 'Updated onboarding draft',
  [AuditAction.OnboardingDraftDeleted]: 'Deleted onboarding draft',
  [AuditAction.OnboardingDraftSent]: 'Sent onboarding draft',
  [AuditAction.DocumentDownloaded]: 'Downloaded document',
  [AuditAction.ConfigSheetChanged]: 'Changed Google Sheet config',
  [AuditAction.ConfigDriveChanged]: 'Changed Google Drive config',
  [AuditAction.ConfigSlackChanged]: 'Changed Slack config',
  [AuditAction.AiConnected]: 'AI app connected',
  [AuditAction.AiRevoked]: 'AI app disconnected',
  [AuditAction.AiTokenReuseDetected]: 'AI token reuse detected',
  [AuditAction.AiToolCalled]: 'AI tool used',
  [AuditAction.AiUploadLinkCreated]: 'AI upload link created',
  [AuditAction.AiFileUploaded]: 'File uploaded through AI link',
  [AuditAction.CvDownloaded]: 'Opened a CV',
  [AuditAction.CvStatusChanged]: 'Changed a CV submission status',
  [AuditAction.ScheduledEmailUpdated]: 'Edited a scheduled email',
};

export const AUDIT_CATEGORY_LABELS: Record<AuditCategory, string> = {
  [AuditCategory.Auth]: 'Authentication',
  [AuditCategory.User]: 'Users',
  [AuditCategory.Permission]: 'Permissions',
  [AuditCategory.Onboarding]: 'Onboarding',
  [AuditCategory.Document]: 'Documents',
  [AuditCategory.Config]: 'Integrations',
  [AuditCategory.Ai]: 'AI',
  [AuditCategory.Recruitment]: 'Recruitment',
  [AuditCategory.Email]: 'Emails',
};

export interface AuditActor {
  userId?: Types.ObjectId | string;
  email?: string;
  label: string;
  meta?: Record<string, unknown>;
}

export interface RecordAuditInput {
  action: AuditAction;
  outcome?: AuditOutcome;
  actor: AuditActor;
  target?: { type?: string; id?: string; label?: string };
  ip?: string;
  userAgent?: string;
  meta?: Record<string, unknown>;
}

function clientIp(req: Request): string | undefined {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.ip;
}

/** Build an actor descriptor from the authenticated admin on the request. */
export function adminActor(
  admin: IUser,
  via?: { kind: 'mcp'; clientName: string; grantId: string },
): AuditActor {
  const name = `${admin.firstName ?? ''} ${admin.lastName ?? ''}`.trim();
  const base = name || admin.email;
  const actor: AuditActor = {
    userId: admin._id as Types.ObjectId,
    email: admin.email,
    label: via ? `${base} (via ${via.clientName})` : base,
  };
  if (via) actor.meta = { via: 'ai' };
  return actor;
}

/** Pull the request's client IP and user-agent for audit context. */
export function requestContext(req: Request): { ip?: string; userAgent?: string } {
  const ua = req.headers['user-agent'];
  return {
    ip: clientIp(req),
    userAgent: typeof ua === 'string' ? ua.slice(0, 400) : undefined,
  };
}

/** Fire-and-forget: persists an audit entry. Never throws. */
export async function recordAudit(input: RecordAuditInput): Promise<void> {
  try {
    await AuditLog.create({
      action: input.action,
      category: CATEGORY_BY_ACTION[input.action],
      outcome: input.outcome ?? 'success',
      actorUserId:
        input.actor.userId && Types.ObjectId.isValid(String(input.actor.userId))
          ? new Types.ObjectId(String(input.actor.userId))
          : undefined,
      actorEmail: input.actor.email,
      actorLabel: input.actor.label,
      targetType: input.target?.type,
      targetId: input.target?.id,
      targetLabel: input.target?.label,
      ip: input.ip,
      userAgent: input.userAgent,
      meta: input.actor.meta || input.meta ? { ...input.meta, ...input.actor.meta } : undefined,
    });
  } catch (err) {
    console.error('[audit] persist failed', (err as Error).message);
  }
}

/**
 * Convenience wrapper that records an audit entry using the request's admin
 * and client context. Safe to await or fire-and-forget.
 */
export async function auditFromRequest(
  req: Request,
  action: AuditAction,
  opts: {
    outcome?: AuditOutcome;
    actor?: AuditActor;
    target?: { type?: string; id?: string; label?: string };
    meta?: Record<string, unknown>;
  } = {},
): Promise<void> {
  const ctx = requestContext(req);
  const actor = opts.actor ?? (req.admin ? adminActor(req.admin) : { label: 'unknown' });
  await recordAudit({
    action,
    outcome: opts.outcome,
    actor,
    target: opts.target,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
    meta: opts.meta,
  });
}

export interface ListAuditParams {
  page?: number;
  limit?: number;
  category?: string;
  action?: string;
  outcome?: string;
  actorEmail?: string;
  q?: string;
  from?: string;
  to?: string;
  viaAi?: boolean;
}

export interface ListAuditResult {
  entries: Array<{
    id: string;
    action: AuditAction;
    actionLabel: string;
    category: AuditCategory;
    categoryLabel: string;
    outcome: AuditOutcome;
    actorLabel: string;
    actorEmail?: string;
    targetType?: string;
    targetLabel?: string;
    ip?: string;
    userAgent?: string;
    meta?: Record<string, unknown>;
    createdAt: string;
  }>;
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

const MAX_LIMIT = 100;

export async function listAuditLogs(params: ListAuditParams): Promise<ListAuditResult> {
  const page = Math.max(1, Math.floor(Number(params.page) || 1));
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(params.limit) || 50)));

  const filter: Record<string, unknown> = {};

  if (typeof params.category === 'string'
      && (Object.values(AuditCategory) as string[]).includes(params.category)) {
    filter.category = params.category;
  }
  if (typeof params.action === 'string'
      && (Object.values(AuditAction) as string[]).includes(params.action)) {
    filter.action = params.action;
  }
  if (params.outcome === 'success' || params.outcome === 'failure') {
    filter.outcome = params.outcome;
  }
  if (typeof params.actorEmail === 'string' && params.actorEmail.trim()) {
    filter.actorEmail = params.actorEmail.trim().toLowerCase();
  }

  const created: Record<string, Date> = {};
  const fromDate = params.from ? new Date(params.from) : null;
  const toDate = params.to ? new Date(params.to) : null;
  if (fromDate && !Number.isNaN(fromDate.getTime())) created.$gte = fromDate;
  if (toDate && !Number.isNaN(toDate.getTime())) created.$lte = toDate;
  if (Object.keys(created).length) filter.createdAt = created;

  if (params.viaAi === true) filter['meta.via'] = 'ai';
  else if (params.viaAi === false) filter['meta.via'] = { $ne: 'ai' };

  if (typeof params.q === 'string' && params.q.trim()) {
    const escaped = params.q.trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(escaped, 'i');
    filter.$or = [
      { actorLabel: rx },
      { actorEmail: rx },
      { targetLabel: rx },
      { ip: rx },
    ];
  }

  const [docs, total] = await Promise.all([
    AuditLog.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean<IAuditLog[]>(),
    AuditLog.countDocuments(filter),
  ]);

  return {
    entries: docs.map((d) => ({
      id: String(d._id),
      action: d.action,
      actionLabel: AUDIT_ACTION_LABELS[d.action] ?? d.action,
      category: d.category,
      categoryLabel: AUDIT_CATEGORY_LABELS[d.category] ?? d.category,
      outcome: d.outcome,
      actorLabel: d.actorLabel,
      actorEmail: d.actorEmail,
      targetType: d.targetType,
      targetLabel: d.targetLabel,
      ip: d.ip,
      userAgent: d.userAgent,
      meta: d.meta,
      createdAt: d.createdAt.toISOString(),
    })),
    page,
    limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}
