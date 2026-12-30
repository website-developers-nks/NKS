import { Types } from 'mongoose';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { User, IUser } from '../../db/models/user.model';
import { Permission } from '../../db/models/permission-group.model';
import { McpToken } from '../../db/models/mcp-token.model';
import { McpGrant } from '../../db/models/mcp-grant.model';
import { getAdminPermissions } from '../../middleware/admin-auth.middleware';
import { McpConfig, getMcpConfig } from '../config';
import { sha256 } from './secrets';

export const ACCESS_TOKEN_PREFIX = 'nksa_';
export const REFRESH_TOKEN_PREFIX = 'nksr_';
const LAST_USED_THROTTLE_MS = 60_000;

export interface McpAuthOptions {
  now?: () => Date;
  config?: McpConfig;
}

export interface McpContextBase {
  admin: IUser;
  permissions: Permission[];
  scopes: string[];
  grantId: string;
  clientId: string;
  clientName: string;
  expiresAt: Date;
  connectionExpiresAt?: Date;
}

export function grantExpired(grant: { expiresAt?: Date | null }, now: Date): boolean {
  return !!grant.expiresAt && grant.expiresAt.getTime() <= now.getTime();
}

export function resolveNow(options: McpAuthOptions): Date {
  return options.now ? options.now() : new Date();
}

export function resolveConfig(options: McpAuthOptions): McpConfig {
  return options.config ?? getMcpConfig();
}

export function resourceMatches(resource: URL | string | undefined, config: McpConfig): boolean {
  if (resource === undefined) return true;
  let url: URL;
  try {
    url = typeof resource === 'string' ? new URL(resource) : new URL(resource.href);
  } catch {
    return false;
  }
  url.hash = '';
  return url.href === config.resourceUrl.href;
}

export async function loadActiveAdmin(adminId: unknown): Promise<{ admin: IUser; permissions: Permission[] } | undefined> {
  const admin = await User.findById(adminId);
  if (!admin || !admin.isAdmin) return undefined;
  const permissions = await getAdminPermissions(admin);
  if (!permissions.includes(Permission.UseAiConnector)) return undefined;
  return { admin, permissions };
}

function throttledFilter(id: Types.ObjectId, now: Date) {
  return {
    _id: id,
    $or: [{ lastUsedAt: { $exists: false } }, { lastUsedAt: { $lt: new Date(now.getTime() - LAST_USED_THROTTLE_MS) } }],
  };
}

export async function verifyToken(token: string, options: McpAuthOptions = {}): Promise<McpContextBase> {
  const config = resolveConfig(options);
  const now = resolveNow(options);

  if (!config.enabled) throw new InvalidTokenError('The AI connector is turned off');
  if (typeof token !== 'string' || !token.startsWith(ACCESS_TOKEN_PREFIX)) {
    throw new InvalidTokenError('Invalid access token');
  }

  const record = await McpToken.findOne({ hash: sha256(token), kind: 'access' });
  if (!record) throw new InvalidTokenError('Invalid access token');
  if (record.revokedAt) throw new InvalidTokenError('Access token has been revoked');
  if (record.expiresAt.getTime() <= now.getTime()) throw new InvalidTokenError('Access token has expired');
  if (!resourceMatches(record.resource, config)) {
    throw new InvalidTokenError('Access token was issued for a different resource');
  }

  const grant = await McpGrant.findById(record.grant);
  if (!grant || grant.revokedAt) throw new InvalidTokenError('This AI connection has been revoked');
  if (grantExpired(grant, now)) throw new InvalidTokenError('This AI connection has expired. Reconnect from your AI app.');
  if (String(grant.admin) !== String(record.admin) || grant.clientId !== record.clientId) {
    throw new InvalidTokenError('Invalid access token');
  }

  const scopes = record.scopes.filter((scope) => grant.scopes.includes(scope));
  if (!scopes.length) throw new InvalidTokenError('No scopes remain on this AI connection');

  const active = await loadActiveAdmin(record.admin);
  if (!active) throw new InvalidTokenError('This account can no longer use the AI connector');

  await Promise.all([
    McpToken.updateOne(throttledFilter(record._id as Types.ObjectId, now), { $set: { lastUsedAt: now } }),
    McpGrant.updateOne(throttledFilter(grant._id as Types.ObjectId, now), { $set: { lastUsedAt: now } }),
  ]);

  return {
    admin: active.admin,
    permissions: active.permissions,
    scopes,
    grantId: String(grant._id),
    clientId: record.clientId,
    clientName: grant.clientName,
    expiresAt: record.expiresAt,
    connectionExpiresAt: grant.expiresAt ?? undefined,
  };
}
