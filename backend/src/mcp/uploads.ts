import { Types } from 'mongoose';
import { IUser } from '../db/models/user.model';
import { Permission } from '../db/models/permission-group.model';
import { McpGrant } from '../db/models/mcp-grant.model';
import { McpUploadLink, IMcpUploadLink } from '../db/models/mcp-upload-link.model';
import { AdminAttachment } from '../db/models/admin-attachment.model';
import { AuditAction } from '../db/models/audit-log.model';
import { MAX_ADMIN_ATTACHMENT_BYTES, MAX_ADMIN_ATTACHMENTS_PER_EMAIL } from '../services/admin-attachment.service';
import { adminActor, recordAudit } from '../services/audit-log.service';
import { ServiceError } from '../services/admin/actor';
import { McpConfig } from './config';
import { McpContext } from './context';
import { grantExpired, loadActiveAdmin } from './auth/verify-token';
import { randomToken, sha256 } from './auth/secrets';

export const UPLOAD_TOKEN_PREFIX = 'nksu_';
export const UPLOAD_LINK_TTL_MS = 30 * 60_000;
export const UPLOAD_LINK_MAX_FILES = MAX_ADMIN_ATTACHMENTS_PER_EMAIL;
export const UPLOAD_MAX_BYTES = MAX_ADMIN_ATTACHMENT_BYTES;
export const UPLOAD_PAGE_PATH = '/mcp-upload.html';
export const UPLOAD_PERMISSIONS = [Permission.ManageOnboardings, Permission.EmailUsers];
const MAX_PURPOSE = 200;

export interface UploadLinkFile {
  attachmentId: string;
  name: string;
  size: number;
  uploadedAt: Date;
}

export interface ActiveUploadLink {
  link: IMcpUploadLink;
  admin: IUser;
  grantId: string;
}

export async function createUploadLink(
  ctx: McpContext,
  config: McpConfig,
  purpose: string | undefined,
  now = new Date(),
): Promise<{ uploadLinkId: string; url: string; expiresAt: Date }> {
  const token = randomToken(UPLOAD_TOKEN_PREFIX);
  const cleanPurpose = purpose?.trim().slice(0, MAX_PURPOSE) || undefined;
  const link = await McpUploadLink.create({
    admin: ctx.admin._id,
    grant: new Types.ObjectId(ctx.grantId),
    clientName: ctx.clientName,
    purpose: cleanPurpose,
    tokenHash: sha256(token),
    expiresAt: new Date(now.getTime() + UPLOAD_LINK_TTL_MS),
  });
  const url = `${new URL(UPLOAD_PAGE_PATH, config.publicBaseUrl).href}#${token}`;
  await recordAudit({
    action: AuditAction.AiUploadLinkCreated,
    actor: adminActor(ctx.admin, { kind: 'mcp', clientName: ctx.clientName, grantId: ctx.grantId }),
    target: { type: 'mcp_upload_link', id: String(link._id) },
    ip: ctx.actor.context?.ip,
    userAgent: ctx.actor.context?.userAgent,
    meta: { uploadLinkId: String(link._id), grantId: ctx.grantId, expiresAt: link.expiresAt.toISOString() },
  });
  return { uploadLinkId: String(link._id), url, expiresAt: link.expiresAt };
}

export async function ownLink(ctx: McpContext, uploadLinkId: string): Promise<IMcpUploadLink> {
  const link = Types.ObjectId.isValid(uploadLinkId)
    ? await McpUploadLink.findOne({ _id: uploadLinkId, admin: ctx.admin._id, grant: ctx.grantId })
    : null;
  if (!link) {
    throw new ServiceError(404, 'Upload link not found. Links are removed a day after they expire; create a new one with create_upload_link.', 'not_found');
  }
  return link;
}

export async function linkFiles(linkId: Types.ObjectId | string): Promise<UploadLinkFile[]> {
  const files = await AdminAttachment.find({ uploadLink: linkId, source: 'mcp_link' }, { originalName: 1, sizeBytes: 1, createdAt: 1 })
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  return files.map((file) => ({ attachmentId: String(file._id), name: file.originalName, size: file.sizeBytes, uploadedAt: file.createdAt }));
}

function linkNotFound(): ServiceError {
  return new ServiceError(404, 'This upload link is not valid. Ask your AI app for a new link.', 'link_not_found');
}

export async function findUploadLink(token: unknown): Promise<IMcpUploadLink> {
  if (typeof token !== 'string' || !token.startsWith(UPLOAD_TOKEN_PREFIX) || token.length > 200) throw linkNotFound();
  const link = await McpUploadLink.findOne({ tokenHash: sha256(token) });
  if (!link) throw linkNotFound();
  return link;
}

export async function activeUploadLink(token: unknown, now = new Date()): Promise<ActiveUploadLink> {
  const link = await findUploadLink(token);
  if (link.expiresAt.getTime() <= now.getTime()) {
    throw new ServiceError(410, 'This upload link has expired. Ask your AI app for a new link.', 'link_expired');
  }
  const ended = () => new ServiceError(410, 'The AI connection that made this link has ended, so it no longer accepts files.', 'connection_ended');
  const grant = await McpGrant.findById(link.grant);
  if (!grant || grant.revokedAt || grantExpired(grant, now) || String(grant.admin) !== String(link.admin)) throw ended();
  const active = await loadActiveAdmin(link.admin);
  if (!active) throw ended();
  if (!UPLOAD_PERMISSIONS.some((permission) => active.permissions.includes(permission))) throw ended();
  return { link, admin: active.admin, grantId: String(grant._id) };
}

export async function reserveSlot(linkId: Types.ObjectId): Promise<boolean> {
  const updated = await McpUploadLink.findOneAndUpdate(
    { _id: linkId, filesUploaded: { $lt: UPLOAD_LINK_MAX_FILES } },
    { $inc: { filesUploaded: 1 } },
  );
  return !!updated;
}

export async function releaseSlot(linkId: Types.ObjectId): Promise<void> {
  await McpUploadLink.updateOne({ _id: linkId, filesUploaded: { $gt: 0 } }, { $inc: { filesUploaded: -1 } });
}

export function adminDisplayName(admin: IUser): string {
  return `${admin.firstName ?? ''} ${admin.lastName ?? ''}`.trim() || admin.email;
}
