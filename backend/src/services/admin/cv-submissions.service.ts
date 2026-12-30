import { randomUUID } from 'crypto';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Types } from 'mongoose';
import { r2, R2_BUCKET } from '../../lib/r2';
import { CvSubmission, CvStatus, ICvSubmission } from '../../db/models/cv-submission.model';
import { Permission } from '../../db/models/permission-group.model';
import { AuditAction } from '../../db/models/audit-log.model';
import { adminActor, recordAudit } from '../audit-log.service';
import { AdminActor, ServiceError, assertPermission } from './actor';
import { dateRangeCondition, lowerDateBound, upperDateBound } from './date-bounds';
import { escapeRegex } from './users.service';

export const CV_LINK_SECONDS = 300;
export const CV_PAGE_LIMIT = 100;

export interface NewCvSubmission {
  name: string;
  email: string;
  phone?: string;
  role?: string;
  college: string;
  cgpa: number;
  linkedin?: string;
  message?: string;
  belowCutoff: boolean;
  file: { buffer: Buffer; filename: string; mimeType: string };
}

export async function storeCvSubmission(input: NewCvSubmission): Promise<string> {
  const id = new Types.ObjectId();
  const path = `cv-submissions/${id.toString()}/${randomUUID()}-${input.file.filename}`;
  await r2.send(new PutObjectCommand({ Bucket: R2_BUCKET, Key: path, Body: input.file.buffer, ContentType: input.file.mimeType }));
  await CvSubmission.create({
    _id: id,
    name: input.name,
    email: input.email,
    phone: input.phone || undefined,
    role: input.role || undefined,
    college: input.college,
    cgpa: input.cgpa,
    linkedin: input.linkedin || undefined,
    message: input.message || undefined,
    belowCutoff: input.belowCutoff,
    file: { path, originalName: input.file.filename, mimeType: input.file.mimeType, sizeBytes: input.file.buffer.length },
  });
  return id.toString();
}

export async function markCvEmailed(id: string): Promise<void> {
  await CvSubmission.updateOne({ _id: id }, { $set: { emailed: true } });
}

export interface CvListInput {
  q?: string;
  status?: string;
  cutoff?: string;
  minCgpa?: string;
  from?: string;
  to?: string;
  page?: string | number;
  limit?: string | number;
}

export interface CvListItem {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  role: string | null;
  college: string;
  cgpa: number;
  linkedin: string | null;
  message: string | null;
  belowCutoff: boolean;
  emailed: boolean;
  status: CvStatus;
  statusChangedAt: Date | null;
  statusChangedBy: string | null;
  file: { originalName: string; mimeType: string; sizeBytes: number } | null;
  createdAt: Date;
}

const STATUS_LABELS: Record<CvStatus, string> = {
  [CvStatus.New]: 'New',
  [CvStatus.Reviewed]: 'Reviewed',
  [CvStatus.Shortlisted]: 'Shortlisted',
  [CvStatus.Rejected]: 'Rejected',
};

function positiveInt(value: unknown, fallback: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), max);
}

function personName(user: unknown): string | null {
  if (!user || typeof user !== 'object' || !('email' in user)) return null;
  const u = user as { firstName?: string; lastName?: string; email: string };
  return `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || u.email;
}

function itemOf(doc: ICvSubmission): CvListItem {
  return {
    id: String(doc._id),
    name: doc.name,
    email: doc.email,
    phone: doc.phone ?? null,
    role: doc.role ?? null,
    college: doc.college,
    cgpa: doc.cgpa,
    linkedin: doc.linkedin ?? null,
    message: doc.message ?? null,
    belowCutoff: doc.belowCutoff === true,
    emailed: doc.emailed === true,
    status: doc.status,
    statusChangedAt: doc.statusChangedAt ?? null,
    statusChangedBy: personName(doc.statusChangedBy),
    file: doc.file ? { originalName: doc.file.originalName, mimeType: doc.file.mimeType, sizeBytes: doc.file.sizeBytes } : null,
    createdAt: doc.createdAt,
  };
}

export async function listCvSubmissions(actor: AdminActor, input: CvListInput) {
  assertPermission(actor, Permission.ViewCvSubmissions);
  const filter: Record<string, unknown>[] = [];

  const q = String(input.q ?? '').trim().slice(0, 200);
  if (q) {
    const pattern = new RegExp(escapeRegex(q), 'i');
    filter.push({ $or: [{ name: pattern }, { email: pattern }, { college: pattern }, { role: pattern }, { phone: pattern }] });
  }

  if (input.status) {
    if (!Object.values(CvStatus).includes(input.status as CvStatus)) throw new ServiceError(400, 'Unknown status.', 'invalid_filter');
    filter.push({ status: input.status });
  }

  const cutoff = input.cutoff || 'above';
  if (cutoff === 'above') filter.push({ belowCutoff: { $ne: true } });
  else if (cutoff === 'below') filter.push({ belowCutoff: true });
  else if (cutoff !== 'all') throw new ServiceError(400, 'Unknown cut-off filter.', 'invalid_filter');

  if (input.minCgpa !== undefined && String(input.minCgpa).trim() !== '') {
    const min = Number(input.minCgpa);
    if (!Number.isFinite(min) || min < 0 || min > 10) throw new ServiceError(400, 'Minimum CGPA must be between 0 and 10.', 'invalid_filter');
    filter.push({ cgpa: { $gte: min } });
  }

  const range = dateRangeCondition('createdAt', lowerDateBound(input.from, 'from'), upperDateBound(input.to, 'to'));
  if (range) filter.push(range);

  const where = filter.length ? { $and: filter } : {};
  const limit = positiveInt(input.limit, 25, CV_PAGE_LIMIT);
  const total = await CvSubmission.countDocuments(where);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(positiveInt(input.page, 1, Number.MAX_SAFE_INTEGER), totalPages);
  const docs = await CvSubmission.find(where)
    .sort({ createdAt: -1, _id: -1 })
    .skip((page - 1) * limit)
    .limit(limit)
    .populate('statusChangedBy', 'firstName lastName email')
    .lean();
  const counts = await CvSubmission.aggregate<{ _id: CvStatus; n: number }>([
    { $match: { belowCutoff: { $ne: true } } },
    { $group: { _id: '$status', n: { $sum: 1 } } },
  ]);

  return {
    submissions: (docs as unknown as ICvSubmission[]).map(itemOf),
    page,
    limit,
    total,
    totalPages,
    statuses: Object.values(CvStatus).map((value) => ({
      value,
      label: STATUS_LABELS[value],
      count: counts.find((entry) => entry._id === value)?.n ?? 0,
    })),
  };
}

async function loadSubmission(id: string): Promise<ICvSubmission> {
  if (!Types.ObjectId.isValid(id)) throw new ServiceError(400, 'Invalid submission id.', 'invalid_input');
  const doc = await CvSubmission.findById(id).populate('statusChangedBy', 'firstName lastName email');
  if (!doc) throw new ServiceError(404, 'CV submission not found.', 'not_found');
  return doc;
}

function label(doc: ICvSubmission): string {
  return `${doc.name} (${doc.email})`;
}

export async function setCvStatus(actor: AdminActor, id: string, status: unknown): Promise<CvListItem> {
  assertPermission(actor, Permission.ViewCvSubmissions);
  if (!Object.values(CvStatus).includes(status as CvStatus)) throw new ServiceError(400, 'Unknown status.', 'invalid_input');
  const doc = await loadSubmission(id);
  const previous = doc.status;
  if (previous !== status) {
    await CvSubmission.updateOne(
      { _id: doc._id },
      { $set: { status, statusChangedBy: actor.admin._id, statusChangedAt: new Date() } },
    );
    await recordAudit({
      action: AuditAction.CvStatusChanged,
      actor: adminActor(actor.admin, actor.via),
      target: { type: 'cv_submission', id: String(doc._id), label: label(doc) },
      ip: actor.context?.ip,
      userAgent: actor.context?.userAgent,
      meta: { from: previous, to: status },
    });
  }
  return itemOf(await loadSubmission(id));
}

export async function cvFileLink(actor: AdminActor, id: string, download: boolean) {
  assertPermission(actor, Permission.ViewCvSubmissions);
  const doc = await loadSubmission(id);
  if (!doc.file) throw new ServiceError(404, 'This submission has no CV file.', 'not_found');
  const filename = doc.file.originalName.replace(/["\\\r\n]/g, '');
  const url = await getSignedUrl(
    r2,
    new GetObjectCommand({
      Bucket: R2_BUCKET,
      Key: doc.file.path,
      ResponseContentDisposition: `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
      ResponseContentType: doc.file.mimeType,
    }),
    { expiresIn: CV_LINK_SECONDS },
  );
  await recordAudit({
    action: AuditAction.CvDownloaded,
    actor: adminActor(actor.admin, actor.via),
    target: { type: 'cv_submission', id: String(doc._id), label: label(doc) },
    ip: actor.context?.ip,
    userAgent: actor.context?.userAgent,
    meta: { download },
  });
  return { url, expiresIn: CV_LINK_SECONDS, originalName: doc.file.originalName, mimeType: doc.file.mimeType };
}
