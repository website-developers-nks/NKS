import { Router, Request, Response, NextFunction } from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { Types } from 'mongoose';
import { AuditAction } from '../db/models/audit-log.model';
import { MongoRateLimitStore } from '../lib/mongo-rate-limit-store';
import { uploadAdminAttachment } from '../services/admin-attachment.service';
import { adminActor, recordAudit, requestContext } from '../services/audit-log.service';
import { ServiceError } from '../services/admin/actor';
import { handleServiceError } from '../routes/service-response';
import { getMcpConfig } from './config';
import { mcpLog } from './log';
import {
  ActiveUploadLink,
  UPLOAD_LINK_MAX_FILES,
  UPLOAD_MAX_BYTES,
  activeUploadLink,
  adminDisplayName,
  releaseSlot,
  reserveSlot,
} from './uploads';

export const UPLOADS_PER_IP_PER_MINUTE = 30;
export const UPLOADS_PER_LINK_PER_MINUTE = 20;
export const INFO_PER_IP_PER_MINUTE = 60;
export const UPLOAD_REQUEST_LIMIT_BYTES = 4_500_000;
const TURNED_OFF = { error: 'AI connector is turned off' };

interface UploadLocals {
  upload?: ActiveUploadLink;
}

function locals(res: Response): UploadLocals {
  return res.locals as UploadLocals;
}

function requireEnabled(_req: Request, res: Response, next: NextFunction): void {
  try {
    if (!getMcpConfig().enabled) {
      res.status(503).json(TURNED_OFF);
      return;
    }
  } catch (err) {
    mcpLog(`[mcp/upload] configuration error ${(err as Error).message}`, 'error');
    res.status(503).json(TURNED_OFF);
    return;
  }
  next();
}

function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  next();
}

const tooMany = { error: 'Too many uploads. Wait a minute and try again.', reason: 'rate_limited' };

const uploadIpLimiter = rateLimit({
  store: new MongoRateLimitStore('mcp-upload-ip'),
  passOnStoreError: true,
  windowMs: 60_000,
  max: UPLOADS_PER_IP_PER_MINUTE,
  standardHeaders: true,
  legacyHeaders: false,
  message: tooMany,
});

const infoIpLimiter = rateLimit({
  store: new MongoRateLimitStore('mcp-upload-info'),
  passOnStoreError: true,
  windowMs: 60_000,
  max: INFO_PER_IP_PER_MINUTE,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Wait a minute and try again.', reason: 'rate_limited' },
});

const uploadLinkLimiter = rateLimit({
  store: new MongoRateLimitStore('mcp-upload-link'),
  passOnStoreError: true,
  windowMs: 60_000,
  max: UPLOADS_PER_LINK_PER_MINUTE,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (_req: Request, res: Response) => `link:${String(locals(res).upload?.link._id ?? 'unknown')}`,
  message: tooMany,
});

const fileParser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: UPLOAD_MAX_BYTES, files: 1 },
});

function parseOneFile(req: Request, res: Response, next: NextFunction): void {
  fileParser.single('file')(req, res, (err: unknown) => {
    if (!err) {
      next();
      return;
    }
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: `Each file must be ${UPLOAD_MAX_BYTES / (1024 * 1024)} MB or smaller.`, reason: 'file_too_large' });
        return;
      }
      res.status(400).json({ error: 'Send one file per upload, in the "file" field.', reason: 'invalid_upload' });
      return;
    }
    next(err);
  });
}

function bearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : undefined;
}

async function loadLink(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    locals(res).upload = await activeUploadLink(bearerToken(req));
    next();
  } catch (err) {
    handleServiceError(res, err, 'mcp/upload', 'Could not check this upload link.');
  }
}

function linkFull(): ServiceError {
  return new ServiceError(409, `This link already has ${UPLOAD_LINK_MAX_FILES} files, the most it accepts. Ask your AI app for a new link.`, 'link_full');
}

function rejectWhenFull(_req: Request, res: Response, next: NextFunction): void {
  const link = locals(res).upload!.link;
  if ((link.filesUploaded ?? 0) >= UPLOAD_LINK_MAX_FILES) {
    handleServiceError(res, linkFull(), 'mcp/upload', 'Upload failed.');
    return;
  }
  next();
}

const router = Router();

router.use(requireEnabled, noStore);

router.get('/info', infoIpLimiter, loadLink, (_req: Request, res: Response) => {
  const { link, admin } = locals(res).upload!;
  res.json({
    adminName: adminDisplayName(admin),
    clientName: link.clientName,
    purpose: link.purpose ?? null,
    expiresAt: link.expiresAt.toISOString(),
    filesUploaded: link.filesUploaded ?? 0,
    maxFiles: UPLOAD_LINK_MAX_FILES,
    maxBytes: UPLOAD_MAX_BYTES,
    requestLimitBytes: UPLOAD_REQUEST_LIMIT_BYTES,
  });
});

router.post('/', uploadIpLimiter, loadLink, uploadLinkLimiter, rejectWhenFull, parseOneFile, async (req: Request, res: Response) => {
  const { link, admin, grantId } = locals(res).upload!;
  const file = req.file;
  if (!file) {
    res.status(400).json({ error: 'Choose a file to upload.', reason: 'invalid_upload' });
    return;
  }
  const linkId = link._id as Types.ObjectId;
  try {
    if (!(await reserveSlot(linkId))) throw linkFull();
    let stored;
    try {
      stored = await uploadAdminAttachment(file, admin._id as Types.ObjectId, { source: 'mcp_link', uploadLink: linkId });
    } catch (err) {
      await releaseSlot(linkId).catch(() => undefined);
      throw err;
    }
    const context = requestContext(req);
    await recordAudit({
      action: AuditAction.AiFileUploaded,
      actor: adminActor(admin, { kind: 'mcp', clientName: link.clientName, grantId }),
      target: { type: 'admin_attachment', id: stored.id, label: stored.originalName },
      ip: context.ip,
      userAgent: context.userAgent,
      meta: { fileName: stored.originalName, size: stored.sizeBytes, uploadLinkId: String(linkId), grantId },
    });
    res.status(201).json({ attachmentId: stored.id, name: stored.originalName, size: stored.sizeBytes });
  } catch (err) {
    handleServiceError(res, err, 'mcp/upload', 'Upload failed. Please try again.');
  }
});

export default router;
