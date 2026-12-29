import { Types } from 'mongoose';
import { AdminAttachment } from '../../db/models/admin-attachment.model';
import { McpUploadLink } from '../../db/models/mcp-upload-link.model';
import { MAX_ADMIN_ATTACHMENTS_PER_EMAIL } from '../admin-attachment.service';
import { ServiceError } from './actor';

export const ATTACHMENT_NOT_ALLOWED_MESSAGE =
  'Only files uploaded through an upload link created in this AI connection can be attached. Call create_upload_link, let the user upload the files, then use the attachmentIds from list_upload_link_files.';

export interface AiAttachmentFile {
  attachmentId: string;
  name: string;
  size: number;
}

export function uniqueIds(ids: unknown): string[] {
  if (ids === undefined || ids === null) return [];
  if (!Array.isArray(ids)) throw new ServiceError(400, 'attachmentIds must be a list of ids.', 'invalid_input');
  return [...new Set(ids.map(String))];
}

export async function aiAttachmentFiles(
  adminId: Types.ObjectId | string,
  grantId: string,
  ids: unknown,
): Promise<AiAttachmentFile[]> {
  const unique = uniqueIds(ids);
  if (!unique.length) return [];
  if (unique.length > MAX_ADMIN_ATTACHMENTS_PER_EMAIL) {
    throw new ServiceError(400, `Attach at most ${MAX_ADMIN_ATTACHMENTS_PER_EMAIL} files.`, 'invalid_input');
  }
  const refuse = () => new ServiceError(400, ATTACHMENT_NOT_ALLOWED_MESSAGE, 'attachment_not_allowed');
  if (unique.some((id) => !Types.ObjectId.isValid(id)) || !Types.ObjectId.isValid(grantId)) throw refuse();
  const docs = await AdminAttachment.find(
    { _id: { $in: unique }, source: 'mcp_link', uploadedBy: adminId },
    { originalName: 1, sizeBytes: 1, uploadLink: 1 },
  ).lean();
  if (docs.length !== unique.length) throw refuse();
  const linkIds = [...new Set(docs.map((doc) => String(doc.uploadLink ?? '')))].filter((id) => Types.ObjectId.isValid(id));
  const links = await McpUploadLink.find({ _id: { $in: linkIds }, admin: adminId, grant: grantId }, { _id: 1 }).lean();
  const allowed = new Set(links.map((link) => String(link._id)));
  if (docs.some((doc) => !allowed.has(String(doc.uploadLink)))) throw refuse();
  const byId = new Map(docs.map((doc) => [String(doc._id), doc]));
  return unique.map((id) => {
    const doc = byId.get(id)!;
    return { attachmentId: id, name: doc.originalName, size: doc.sizeBytes };
  });
}
