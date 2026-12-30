import { z } from 'zod';
import { aiAttachmentFiles, AiAttachmentFile } from '../../services/admin/ai-attachments.service';
import { getMcpConfig } from '../config';
import { McpContext } from '../context';
import { ToolDef, defineTool } from '../tool-registry';
import {
  UPLOAD_LINK_MAX_FILES,
  UPLOAD_LINK_TTL_MS,
  UPLOAD_MAX_BYTES,
  UPLOAD_PERMISSIONS,
  createUploadLink,
  linkFiles,
  ownLink,
} from '../uploads';
import { dateIST, objectId, toDateIST } from './common';

export const MAX_AI_ATTACHMENTS = UPLOAD_LINK_MAX_FILES;

export const attachmentIdsInput = z
  .array(objectId('attachment'))
  .max(MAX_AI_ATTACHMENTS)
  .optional()
  .describe(
    `Files to attach (at most ${MAX_AI_ATTACHMENTS}): attachmentIds from list_upload_link_files. Only files the user uploaded through a link from create_upload_link in this connection can be attached; anything else is refused with attachment_not_allowed.`,
  );

export const attachedFilesOutput = z
  .array(z.object({ attachmentId: z.string(), name: z.string(), size: z.number().int().describe('Size in bytes.') }))
  .describe('Files that will be attached.');

export const NO_ATTACHMENTS_LINE = 'No attachments (use create_upload_link to add files)';

export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function attachmentLines(files: AiAttachmentFile[]): string[] {
  if (!files.length) return [];
  return [`Attachments (${files.length}): ${files.map((file) => `${file.name} (${sizeText(file.size)})`).join(', ')}`];
}

export function checkAiAttachments(ctx: McpContext, ids: unknown): Promise<AiAttachmentFile[]> {
  return aiAttachmentFiles(String(ctx.admin._id), ctx.grantId, ids);
}

const LINK_MINUTES = UPLOAD_LINK_TTL_MS / 60_000;
const MAX_MB = UPLOAD_MAX_BYTES / (1024 * 1024);

export const createUploadLinkTool = defineTool({
  name: 'create_upload_link',
  title: 'Create file upload link',
  description: [
    'Create a short-lived web link where the user can upload documents for you to attach, because files cannot be passed through this chat.',
    `The link works for ${LINK_MINUTES} minutes and accepts up to ${UPLOAD_LINK_MAX_FILES} files (each at most ${MAX_MB} MB; on the live site uploads above about 4.5 MB are refused).`,
    'Give the url to the user and ask them to open it and drop the files, then tell you when they are done. Do not open the link yourself.',
    'Then call list_upload_link_files with the uploadLinkId to get the attachmentIds, and pass them as attachmentIds to preview_email_to_user, preview_group_email, create_onboarding_draft or update_onboarding_draft.',
    'purpose is a short note shown on the upload page, e.g. "Offer letter for Ada Lovelace". Do not put sensitive data in it.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: UPLOAD_PERMISSIONS,
  input: {
    purpose: z.string().trim().max(200).optional().describe('Short note shown on the upload page, e.g. "Documents for the onboarding of Ada Lovelace".'),
  },
  output: {
    uploadLinkId: z.string().describe('Pass to list_upload_link_files.'),
    url: z.string().describe('Give this to the user to open in their browser.'),
    expiresAt: dateIST,
    maxFiles: z.number().int(),
    maxBytes: z.number().int().describe('Largest file size in bytes.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  audit: 'always',
  handler: async (input: { purpose?: string }, ctx: McpContext) => {
    const created = await createUploadLink(ctx, getMcpConfig(), input.purpose);
    const expiresAt = toDateIST(created.expiresAt);
    return {
      structured: { uploadLinkId: created.uploadLinkId, url: created.url, expiresAt, maxFiles: UPLOAD_LINK_MAX_FILES, maxBytes: UPLOAD_MAX_BYTES },
      summary: [
        `Upload link ready (works until ${expiresAt.ist}, up to ${UPLOAD_LINK_MAX_FILES} files):`,
        created.url,
        'Ask the user to open it, upload the files and tell you when done. Then call list_upload_link_files with uploadLinkId ' + created.uploadLinkId + '.',
      ].join('\n'),
      targetIds: [created.uploadLinkId],
    };
  },
});

export const listUploadLinkFilesTool = defineTool({
  name: 'list_upload_link_files',
  title: 'List files uploaded through a link',
  description: [
    'List the files the user has uploaded through a link from create_upload_link: attachmentId, file name, size in bytes and upload time.',
    'Pass the attachmentIds to preview_email_to_user, preview_group_email, create_onboarding_draft or update_onboarding_draft. File contents are never shown here.',
    'If the list is empty, the user has not uploaded yet: ask them to finish on the upload page.',
    'Name the files to the user and carry on straight away (for an onboarding draft, create or update it now); do not ask them to confirm the files.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: UPLOAD_PERMISSIONS,
  input: { uploadLinkId: objectId('upload link').describe('The uploadLinkId from create_upload_link.') },
  output: {
    uploadLinkId: z.string(),
    files: z.array(z.object({ attachmentId: z.string(), name: z.string(), size: z.number().int(), uploadedAt: dateIST })),
    expiresAt: dateIST,
    open: z.boolean().describe('Whether the link still accepts uploads.'),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  audit: 'personal-data',
  handler: async (input: { uploadLinkId: string }, ctx: McpContext) => {
    const link = await ownLink(ctx, input.uploadLinkId);
    const files = await linkFiles(String(link._id));
    const open = link.expiresAt.getTime() > Date.now() && (link.filesUploaded ?? 0) < UPLOAD_LINK_MAX_FILES;
    const lines = files.length
      ? [`${files.length} file(s) uploaded:`, ...files.map((file) => `- ${file.name} (${sizeText(file.size)}), attachmentId ${file.attachmentId}`)]
      : ['No files uploaded yet.'];
    lines.push(open ? `The link accepts uploads until ${toDateIST(link.expiresAt).ist}.` : 'The link no longer accepts uploads.');
    return {
      structured: {
        uploadLinkId: String(link._id),
        files: files.map((file) => ({ ...file, uploadedAt: toDateIST(file.uploadedAt) })),
        expiresAt: toDateIST(link.expiresAt),
        open,
      },
      summary: lines.join('\n'),
    };
  },
});

export const uploadTools: ToolDef[] = [createUploadLinkTool, listUploadLinkFilesTool];
