import { Types } from 'mongoose';
import { User, IUser } from '../../db/models/user.model';
import { Permission } from '../../db/models/permission-group.model';
import { McpGrant } from '../../db/models/mcp-grant.model';
import { McpToken } from '../../db/models/mcp-token.model';
import { AuditAction } from '../../db/models/audit-log.model';
import { AuditActor, adminActor, recordAudit } from '../audit-log.service';
import { grantExpired } from '../../mcp/auth/verify-token';
import { AdminActor, ServiceError, assertPermission, hasAnyPermission } from './actor';

export interface AiGrantItem {
  id: string;
  clientName: string;
  scopes: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  expired: boolean;
}

export interface AiGrantWithAdmin extends AiGrantItem {
  admin: { id: string; name: string; email: string } | null;
}

export interface RevokeGrantResult {
  id: string;
  revoked: true;
  tokensRevoked: number;
}

interface GrantRow {
  _id: unknown;
  clientName: string;
  scopes?: string[];
  createdAt: Date;
  lastUsedAt?: Date;
  expiresAt?: Date;
}

function toItem(grant: GrantRow, now: Date): AiGrantItem {
  return {
    id: String(grant._id),
    clientName: grant.clientName,
    scopes: grant.scopes ?? [],
    createdAt: grant.createdAt,
    lastUsedAt: grant.lastUsedAt ?? null,
    expiresAt: grant.expiresAt ?? null,
    expired: grantExpired(grant, now),
  };
}

function fullName(user: Pick<IUser, 'firstName' | 'lastName' | 'email'>): string {
  return `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || user.email;
}

export async function listMyGrants(actor: AdminActor): Promise<AiGrantItem[]> {
  assertPermission(actor, Permission.UseAiConnector);
  const grants = await McpGrant.find({ admin: actor.admin._id, revokedAt: { $exists: false } })
    .sort({ createdAt: -1, _id: -1 })
    .lean();
  const now = new Date();
  return grants.map((grant) => toItem(grant, now));
}

export async function listAllGrants(actor: AdminActor): Promise<AiGrantWithAdmin[]> {
  assertPermission(actor, Permission.ManagePermissions);
  const grants = await McpGrant.find({ revokedAt: { $exists: false } })
    .populate<{ admin: IUser | null }>('admin', 'firstName lastName email')
    .sort({ createdAt: -1, _id: -1 })
    .lean();
  const now = new Date();
  return grants.map((grant) => {
    const owner = grant.admin as unknown as (IUser & { _id: unknown }) | null;
    return {
      ...toItem(grant as unknown as GrantRow, now),
      admin: owner ? { id: String(owner._id), name: fullName(owner), email: owner.email } : null,
    };
  });
}

export async function revokeGrant(actor: AdminActor, input: { grantId: string }): Promise<RevokeGrantResult> {
  assertPermission(actor, Permission.UseAiConnector, Permission.ManagePermissions);
  const grantId = String(input?.grantId ?? '');
  if (!Types.ObjectId.isValid(grantId)) throw new ServiceError(400, 'Invalid AI app id.');

  const grant = await McpGrant.findById(grantId).lean();
  if (!grant || grant.revokedAt) throw new ServiceError(404, 'That AI app is not connected.', 'not_found');

  const ownerId = String(grant.admin);
  const own = ownerId === String(actor.admin._id);
  if (!own && !hasAnyPermission(actor, Permission.ManagePermissions)) {
    throw new ServiceError(403, 'You can only disconnect your own AI apps.', 'missing_permission', {
      required: [Permission.ManagePermissions],
    });
  }

  const tokensRevoked = await revokeGrantCore(grant, {
    actor: adminActor(actor.admin, actor.via),
    revokedBy: actor.admin._id as Types.ObjectId,
    includeOwner: !own,
    context: actor.context,
  });
  if (tokensRevoked === null) throw new ServiceError(404, 'That AI app is not connected.', 'not_found');

  return { id: grantId, revoked: true, tokensRevoked };
}

interface RevokeCoreOptions {
  actor: AuditActor;
  revokedBy?: Types.ObjectId;
  includeOwner: boolean;
  reason?: string;
  context?: { ip?: string; userAgent?: string };
}

interface GrantToRevoke {
  _id: Types.ObjectId;
  admin: Types.ObjectId;
  clientId: string;
  clientName: string;
}

async function revokeGrantCore(grant: GrantToRevoke, options: RevokeCoreOptions): Promise<number | null> {
  const now = new Date();
  const set: Record<string, unknown> = { revokedAt: now };
  if (options.revokedBy) set.revokedBy = options.revokedBy;
  const claimed = await McpGrant.findOneAndUpdate(
    { _id: grant._id, revokedAt: { $exists: false } },
    { $set: set },
    { returnDocument: 'after' },
  );
  if (!claimed) return null;

  const tokens = await McpToken.updateMany(
    { grant: grant._id, revokedAt: { $exists: false } },
    { $set: { revokedAt: now }, $unset: { graceResponse: 1, graceUntil: 1 } },
  );

  const grantId = String(grant._id);
  const meta: Record<string, unknown> = {
    grantId,
    clientId: grant.clientId,
    clientName: grant.clientName,
    tokensRevoked: tokens.modifiedCount,
  };
  if (options.reason) meta.reason = options.reason;
  if (options.includeOwner) {
    meta.ownerId = String(grant.admin);
    const owner = await User.findById(grant.admin, { firstName: 1, lastName: 1, email: 1 }).lean();
    if (owner) {
      meta.ownerEmail = owner.email;
      meta.ownerName = fullName(owner);
    }
  }

  await recordAudit({
    action: AuditAction.AiRevoked,
    actor: options.actor,
    target: { type: 'mcp_grant', id: grantId, label: grant.clientName },
    meta,
    ip: options.context?.ip,
    userAgent: options.context?.userAgent,
  });

  return tokens.modifiedCount;
}

export type AdminAccessLossReason = 'admin_deleted' | 'admin_removed' | 'permission_removed';

export async function revokeAllGrantsForAdmin(
  adminId: Types.ObjectId | string,
  actor: AuditActor,
  reason: AdminAccessLossReason,
  context?: { ip?: string; userAgent?: string },
): Promise<number> {
  const ownerId = new Types.ObjectId(String(adminId));
  const grants = await McpGrant.find(
    { admin: ownerId, revokedAt: { $exists: false } },
    { _id: 1, admin: 1, clientId: 1, clientName: 1 },
  ).lean();
  const actorId = actor.userId ? new Types.ObjectId(String(actor.userId)) : undefined;
  let revoked = 0;
  for (const grant of grants) {
    const tokens = await revokeGrantCore(grant, {
      actor,
      revokedBy: actorId,
      includeOwner: String(actor.userId ?? '') !== String(ownerId),
      reason,
      context,
    });
    if (tokens !== null) revoked += 1;
  }
  await McpToken.updateMany(
    { admin: ownerId, revokedAt: { $exists: false } },
    { $set: { revokedAt: new Date() }, $unset: { graceResponse: 1, graceUntil: 1 } },
  );
  return revoked;
}
