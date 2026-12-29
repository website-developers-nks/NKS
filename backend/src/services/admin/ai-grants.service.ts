import { Types } from 'mongoose';
import { User, IUser } from '../../db/models/user.model';
import { Permission } from '../../db/models/permission-group.model';
import { McpGrant } from '../../db/models/mcp-grant.model';
import { McpToken } from '../../db/models/mcp-token.model';
import { AuditAction } from '../../db/models/audit-log.model';
import { adminActor, recordAudit } from '../audit-log.service';
import { AdminActor, ServiceError, assertPermission, hasAnyPermission } from './actor';

export interface AiGrantItem {
  id: string;
  clientName: string;
  scopes: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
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
}

function toItem(grant: GrantRow): AiGrantItem {
  return {
    id: String(grant._id),
    clientName: grant.clientName,
    scopes: grant.scopes ?? [],
    createdAt: grant.createdAt,
    lastUsedAt: grant.lastUsedAt ?? null,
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
  return grants.map(toItem);
}

export async function listAllGrants(actor: AdminActor): Promise<AiGrantWithAdmin[]> {
  assertPermission(actor, Permission.ManagePermissions);
  const grants = await McpGrant.find({ revokedAt: { $exists: false } })
    .populate<{ admin: IUser | null }>('admin', 'firstName lastName email')
    .sort({ createdAt: -1, _id: -1 })
    .lean();
  return grants.map((grant) => {
    const owner = grant.admin as unknown as (IUser & { _id: unknown }) | null;
    return {
      ...toItem(grant as unknown as GrantRow),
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

  const now = new Date();
  const claimed = await McpGrant.findOneAndUpdate(
    { _id: grant._id, revokedAt: { $exists: false } },
    { $set: { revokedAt: now, revokedBy: actor.admin._id } },
    { returnDocument: 'after' },
  );
  if (!claimed) throw new ServiceError(404, 'That AI app is not connected.', 'not_found');

  const tokens = await McpToken.updateMany(
    { grant: grant._id, revokedAt: { $exists: false } },
    { $set: { revokedAt: now }, $unset: { graceResponse: 1, graceUntil: 1 } },
  );

  const meta: Record<string, unknown> = {
    grantId,
    clientId: grant.clientId,
    clientName: grant.clientName,
    tokensRevoked: tokens.modifiedCount,
  };
  if (!own) {
    meta.ownerId = ownerId;
    const owner = await User.findById(grant.admin, { firstName: 1, lastName: 1, email: 1 }).lean();
    if (owner) {
      meta.ownerEmail = owner.email;
      meta.ownerName = fullName(owner);
    }
  }

  await recordAudit({
    action: AuditAction.AiRevoked,
    actor: adminActor(actor.admin, actor.via),
    target: { type: 'mcp_grant', id: grantId, label: grant.clientName },
    meta,
    ip: actor.context?.ip,
    userAgent: actor.context?.userAgent,
  });

  return { id: grantId, revoked: true, tokensRevoked: tokens.modifiedCount };
}
