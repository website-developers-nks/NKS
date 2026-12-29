import { AuditLog, AuditAction, AuditCategory, AuditOutcome, IAuditLog } from '../../db/models/audit-log.model';
import { Permission } from '../../db/models/permission-group.model';
import { AUDIT_ACTION_LABELS, AUDIT_CATEGORY_LABELS } from '../audit-log.service';
import { AdminActor, ServiceError, assertPermission } from './actor';
import { dateRangeCondition, lowerDateBound, upperDateBound } from './date-bounds';
import { afterCursorFilter, decodeCursor, encodeCursor } from './pagination';

const MAX_LIMIT = 100;

const LABELLED_ACTIONS = new Set<AuditAction>([
  AuditAction.LoginFailed,
  AuditAction.LoginPasswordOk,
  AuditAction.LoginOtpFailed,
  AuditAction.LoginSuccess,
  AuditAction.Logout,
  AuditAction.PasswordChanged,
  AuditAction.UserCreated,
  AuditAction.UserDeleted,
  AuditAction.UserPermissionGroupChanged,
  AuditAction.PermissionGroupCreated,
  AuditAction.PermissionGroupUpdated,
  AuditAction.PermissionGroupDeleted,
  AuditAction.OnboardingCreated,
  AuditAction.OnboardingReminded,
  AuditAction.OnboardingExported,
  AuditAction.ConfigSheetChanged,
  AuditAction.ConfigDriveChanged,
  AuditAction.ConfigSlackChanged,
  AuditAction.AiConnected,
  AuditAction.AiRevoked,
  AuditAction.AiTokenReuseDetected,
  AuditAction.AiToolCalled,
]);

export interface SearchAuditInput {
  category?: string;
  action?: string;
  actorEmail?: string;
  targetId?: string;
  outcome?: string;
  since?: string;
  until?: string;
  viaAi?: boolean;
  limit: number;
  cursor?: string;
}

export interface AuditEntry {
  id: string;
  action: AuditAction;
  actionLabel: string;
  category: AuditCategory;
  categoryLabel: string;
  outcome: AuditOutcome;
  actorLabel: string;
  actorEmail?: string;
  targetType?: string;
  targetId?: string;
  targetLabel?: string;
  ip?: string;
  viaAi: boolean;
  aiClient?: string;
  aiTool?: string;
  createdAt: Date;
}

export interface SearchAuditResult {
  items: AuditEntry[];
  total: number;
  nextCursor?: string;
}

function oneOf<T extends string>(value: string | undefined, allowed: T[], name: string): T | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (!allowed.includes(value as T)) {
    throw new ServiceError(400, `Unknown ${name}. Use ${allowed.join(', ')}.`, 'invalid_filter');
  }
  return value as T;
}

function metaString(meta: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = meta?.[key];
  return typeof value === 'string' ? value : undefined;
}

export async function searchAuditLogs(actor: AdminActor, input: SearchAuditInput): Promise<SearchAuditResult> {
  assertPermission(actor, Permission.ViewAuditLogs);

  const limit = Math.min(Math.max(Math.trunc(Number(input.limit) || 0), 1), MAX_LIMIT);
  const conditions: Record<string, unknown>[] = [];

  const category = oneOf(input.category, Object.values(AuditCategory), 'category');
  if (category) conditions.push({ category });
  const action = oneOf(input.action, Object.values(AuditAction), 'action');
  if (action) conditions.push({ action });
  const outcome = oneOf<AuditOutcome>(input.outcome, ['success', 'failure'], 'outcome');
  if (outcome) conditions.push({ outcome });
  if (input.actorEmail?.trim()) conditions.push({ actorEmail: input.actorEmail.trim().toLowerCase() });
  if (input.targetId?.trim()) conditions.push({ targetId: input.targetId.trim() });

  const range = dateRangeCondition('createdAt', lowerDateBound(input.since, 'since'), upperDateBound(input.until, 'until'));
  if (range) conditions.push(range);

  if (input.viaAi === true) conditions.push({ 'meta.via': 'ai' });
  else if (input.viaAi === false) conditions.push({ 'meta.via': { $ne: 'ai' } });

  const filter = conditions.length ? { $and: conditions } : {};
  const pageFilter = input.cursor ? { $and: [...conditions, afterCursorFilter(decodeCursor(input.cursor))] } : filter;

  const [docs, total] = await Promise.all([
    AuditLog.find(pageFilter).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).lean<IAuditLog[]>(),
    AuditLog.countDocuments(filter),
  ]);

  const page = docs.slice(0, limit);
  const items = page.map((doc) => {
    const meta = doc.meta as Record<string, unknown> | undefined;
    const entry: AuditEntry = {
      id: String(doc._id),
      action: doc.action,
      actionLabel: AUDIT_ACTION_LABELS[doc.action] ?? doc.action,
      category: doc.category,
      categoryLabel: AUDIT_CATEGORY_LABELS[doc.category] ?? doc.category,
      outcome: doc.outcome,
      actorLabel: doc.actorLabel,
      viaAi: meta?.via === 'ai',
      createdAt: doc.createdAt,
    };
    if (doc.actorEmail) entry.actorEmail = doc.actorEmail;
    if (doc.targetType) entry.targetType = doc.targetType;
    if (doc.targetId) entry.targetId = doc.targetId;
    const isDocument = doc.category === AuditCategory.Document || doc.targetType === 'document';
    if (isDocument) entry.targetLabel = 'document';
    else if (doc.targetLabel && LABELLED_ACTIONS.has(doc.action)) entry.targetLabel = doc.targetLabel;
    if (doc.ip) entry.ip = doc.ip;
    const aiClient = metaString(meta, 'clientName');
    if (aiClient) entry.aiClient = aiClient;
    const aiTool = metaString(meta, 'tool');
    if (aiTool) entry.aiTool = aiTool;
    return entry;
  });

  const result: SearchAuditResult = { items, total };
  if (docs.length > limit) {
    const last = page[page.length - 1];
    result.nextCursor = encodeCursor({ createdAt: last.createdAt, id: String(last._id) });
  }
  return result;
}
