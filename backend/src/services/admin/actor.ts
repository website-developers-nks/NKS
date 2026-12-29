import { Request } from 'express';
import { IUser } from '../../db/models/user.model';
import { Permission } from '../../db/models/permission-group.model';
import { getAdminPermissions } from '../../middleware/admin-auth.middleware';
import { requestContext } from '../audit-log.service';

export interface AdminActor {
  admin: IUser;
  permissions: Permission[];
  via?: { kind: 'mcp'; clientName: string; grantId: string };
  context?: { ip?: string; userAgent?: string };
}

export class ServiceError extends Error {
  status: number;
  reason?: string;
  extra?: Record<string, unknown>;

  constructor(status: number, message: string, reason?: string, extra?: Record<string, unknown>) {
    super(message);
    this.name = 'ServiceError';
    this.status = status;
    this.reason = reason;
    this.extra = extra;
  }
}

export function hasAnyPermission(actor: AdminActor, ...anyOf: Permission[]): boolean {
  return anyOf.some((permission) => actor.permissions.includes(permission));
}

export function assertPermission(actor: AdminActor, ...anyOf: Permission[]): void {
  if (!actor.permissions.length) {
    throw new ServiceError(
      403,
      'No permission group is assigned to your account. Ask another admin to assign one.',
      'no_permission_group',
    );
  }
  if (!hasAnyPermission(actor, ...anyOf)) {
    throw new ServiceError(403, 'You do not have permission to do this.', 'missing_permission', {
      required: anyOf,
    });
  }
}

export async function actorFromRequest(req: Request): Promise<AdminActor> {
  const admin = req.admin;
  if (!admin) throw new ServiceError(401, 'Unauthorized.', 'no_cookie');
  const permissions = req.adminPermissions ?? (await getAdminPermissions(admin));
  req.adminPermissions = permissions;
  return { admin, permissions, context: requestContext(req) };
}
