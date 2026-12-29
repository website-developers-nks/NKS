import { Types } from 'mongoose';
import sanitizeHtml from 'sanitize-html';
import { User, IUser } from '../../db/models/user.model';
import { Company, Department, EmploymentType, OfficeLocation } from '../../db/models/onboarding-auth.model';
import { OnboardingDraft, IOnboardingDraft } from '../../db/models/onboarding-draft.model';
import { AdminAttachment } from '../../db/models/admin-attachment.model';
import { SheetConfig } from '../../db/models/sheet-config.model';
import { DriveConfig } from '../../db/models/drive-config.model';
import { Permission } from '../../db/models/permission-group.model';
import { AuditAction } from '../../db/models/audit-log.model';
import { ExtraFieldDef, normalizeExtraFields } from '../../lib/extra-fields';
import { EMAIL_SANITIZE_OPTIONS } from '../../lib/email-markdown';
import { MAX_ADMIN_ATTACHMENTS_PER_EMAIL, findOwnedAttachmentIds } from '../admin-attachment.service';
import { adminActor, recordAudit } from '../audit-log.service';
import { AdminActor, ServiceError, assertPermission } from './actor';
import { aiAttachmentFiles, uniqueIds } from './ai-attachments.service';
import { InviteNotSentError, executeOnboardingInvite, prepareOnboardingInviteWithAttachments } from './onboarding.service';
import { afterCursorFilter, decodeCursor, encodeCursor } from './pagination';

export const MAX_DRAFT_BATCH = 50;
export const DRAFT_BATCH_BUDGET_MS = 20_000;
export const MAX_DRAFT_ADDRESSES = 20;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const MAX_TITLE = 200;
const MAX_CONTENT = 50_000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const SEND_INTERRUPTED_AFTER_MS = 2 * 60_000;
export const SEND_INTERRUPTED_MESSAGE = 'Sending was interrupted; check the onboardings list before sending again.';

const MANAGE = [Permission.ManageOnboardings];
const READ = [Permission.ManageOnboardings, Permission.ViewOnboardingList];

export type DraftStatus = 'draft' | 'sent';

export interface DraftInput {
  userId?: string | null;
  company?: string | null;
  location?: string | null;
  department?: string | null;
  employmentType?: string | null;
  expirationDate?: string | null;
  ttl?: number | null;
  title?: string | null;
  extraContent?: string | null;
  extraContentMarkdown?: string | null;
  cc?: string | string[] | null;
  bcc?: string | string[] | null;
  attachmentIds?: unknown;
  extraFields?: unknown;
  sheetId?: string | null;
  driveId?: string | null;
}

export type DraftUpdateMode = 'replace' | 'merge';

export interface DraftPerson {
  id: string;
  name: string;
  email: string;
}

export interface DraftAttachment {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
}

export interface DraftView {
  id: string;
  status: DraftStatus;
  person: DraftPerson | null;
  company: string | null;
  location: string | null;
  department: string | null;
  employmentType: string | null;
  ttl: number | null;
  expirationDate: Date | null;
  title: string | null;
  extraContent: string | null;
  extraContentMarkdown: string | null;
  cc: string[];
  bcc: string[];
  attachments: DraftAttachment[];
  extraFields: ExtraFieldDef[];
  sheetId: string | null;
  driveId: string | null;
  createdVia: 'dashboard' | 'ai';
  mcpClientName: string | null;
  createdBy: DraftPerson | null;
  updatedBy: DraftPerson | null;
  sentOnboardingId: string | null;
  sentAt: Date | null;
  sentBy: DraftPerson | null;
  missing: string[];
  needsAttention: boolean;
  attention: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DraftSendResult {
  id: string;
  status: 'sent' | 'failed' | 'not_reached';
  person?: DraftPerson | null;
  onboardingId?: string;
  error?: string;
}

export interface DraftBatchResult {
  results: DraftSendResult[];
  sent: number;
  failed: number;
  notReached: number;
}

export interface DraftBatchOptions {
  budgetMs?: number;
  now?: () => number;
}

const DASHBOARD_ONLY_KEYS = ['extraFields', 'sheetId', 'driveId', 'extraContent', 'ttl'] as const;

function isAi(actor: AdminActor): boolean {
  return actor.via?.kind === 'mcp';
}

function given(input: DraftInput, key: keyof DraftInput): boolean {
  return Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined;
}

function blank(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'string' && !value.trim());
}

function draftNotFound(): ServiceError {
  return new ServiceError(404, 'Draft not found.', 'not_found');
}

function draftSent(): ServiceError {
  return new ServiceError(409, 'This draft was already sent, so it can no longer be changed.', 'draft_sent');
}

function enumOrUndefined<T extends string>(value: unknown, allowed: readonly T[], label: string): T | undefined {
  if (blank(value)) return undefined;
  if (!allowed.includes(value as T)) throw new ServiceError(400, `Unknown ${label}. Use ${allowed.join(', ')}.`, 'invalid_input');
  return value as T;
}

function addressList(value: unknown, label: string): string[] {
  if (blank(value)) return [];
  const list = (Array.isArray(value) ? value : String(value).split(/[,;]+/)).map((entry) => String(entry).trim()).filter(Boolean);
  if (list.length > MAX_DRAFT_ADDRESSES) throw new ServiceError(400, `${label} can have at most ${MAX_DRAFT_ADDRESSES} addresses.`, 'invalid_input');
  const bad = list.find((entry) => entry.length > 254 || !EMAIL_PATTERN.test(entry));
  if (bad) throw new ServiceError(400, `${label} has an invalid email address: ${bad}`, 'invalid_input');
  return [...new Set(list)];
}

function textOrUndefined(value: unknown, max: number, label: string): string | undefined {
  if (blank(value)) return undefined;
  if (typeof value !== 'string') throw new ServiceError(400, `${label} must be text.`, 'invalid_input');
  if (value.length > max) throw new ServiceError(400, `${label} is too long.`, 'invalid_input');
  return value;
}

function dateOrUndefined(value: unknown): Date | undefined {
  if (blank(value)) return undefined;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new ServiceError(400, 'expirationDate must be a valid date.', 'invalid_input');
  return date;
}

function ttlOrUndefined(value: unknown): number | undefined {
  if (blank(value)) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ServiceError(400, 'ttl must be a positive number of seconds.', 'invalid_input');
  }
  return Math.trunc(value);
}

async function configOrUndefined(value: unknown, kind: 'sheet' | 'drive'): Promise<Types.ObjectId | undefined> {
  if (blank(value)) return undefined;
  const id = String(value);
  if (!Types.ObjectId.isValid(id)) throw new ServiceError(400, kind === 'sheet' ? 'Invalid sheet.' : 'Invalid Drive sync.', 'invalid_input');
  const exists = kind === 'sheet' ? await SheetConfig.exists({ _id: id }) : await DriveConfig.exists({ _id: id });
  if (!exists) {
    throw new ServiceError(404, kind === 'sheet' ? 'That Google Sheet is no longer set up.' : 'That Drive sync is no longer set up.', 'not_found');
  }
  return new Types.ObjectId(id);
}

async function personFor(userId: unknown): Promise<Types.ObjectId> {
  if (blank(userId) || !Types.ObjectId.isValid(String(userId))) throw new ServiceError(400, 'Choose the person this onboarding is for.', 'invalid_input');
  const user = await User.findById(String(userId), { isAdmin: 1 }).lean();
  if (!user) throw new ServiceError(404, 'User not found.', 'not_found');
  if (user.isAdmin) throw new ServiceError(400, 'Onboardings are for new joiners, not admins.', 'invalid_input');
  return user._id as Types.ObjectId;
}

function refuseDashboardOnly(actor: AdminActor, input: DraftInput): void {
  if (!isAi(actor)) return;
  const used = DASHBOARD_ONLY_KEYS.filter((key) => given(input, key));
  if (used.length) {
    throw new ServiceError(
      400,
      'Custom questions, Google Sheet/Drive sync and the session length can only be set by an admin when opening the draft in the dashboard.',
      'dashboard_only',
    );
  }
}

async function checkedAttachments(actor: AdminActor, raw: unknown, kept: string[]): Promise<Types.ObjectId[]> {
  const ids = uniqueIds(raw);
  if (ids.length > MAX_ADMIN_ATTACHMENTS_PER_EMAIL) {
    throw new ServiceError(400, `Attach at most ${MAX_ADMIN_ATTACHMENTS_PER_EMAIL} files.`, 'invalid_input');
  }
  const keptSet = new Set(kept);
  const added = ids.filter((id) => !keptSet.has(id));
  if (added.length) {
    if (isAi(actor)) {
      await aiAttachmentFiles(actor.admin._id as Types.ObjectId, actor.via!.grantId, added);
    } else {
      const owned = await findOwnedAttachmentIds(added, actor.admin._id as Types.ObjectId);
      if (!owned) throw new ServiceError(400, 'One or more attachments could not be found. Please re-attach and try again.', 'invalid_input');
    }
  }
  return ids.map((id) => new Types.ObjectId(id));
}

function extraFieldsOf(value: unknown): ExtraFieldDef[] | undefined {
  if (blank(value)) return undefined;
  try {
    const normalized = normalizeExtraFields(value);
    return normalized.length ? normalized : undefined;
  } catch (err) {
    throw new ServiceError(400, (err as Error).message, 'invalid_input');
  }
}

function safeHtml(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const clean = sanitizeHtml(value, EMAIL_SANITIZE_OPTIONS);
  return clean.trim() ? clean : undefined;
}

type DraftFields = Partial<
  Pick<
    IOnboardingDraft,
    | 'user'
    | 'company'
    | 'location'
    | 'department'
    | 'employmentType'
    | 'expirationDate'
    | 'ttl'
    | 'title'
    | 'extraContent'
    | 'extraContentMarkdown'
    | 'cc'
    | 'bcc'
    | 'attachments'
    | 'extraFields'
    | 'sheetId'
    | 'driveId'
  >
>;

async function fieldsFrom(actor: AdminActor, input: DraftInput, mode: DraftUpdateMode, kept: string[]): Promise<{ set: DraftFields; unset: string[] }> {
  const set: Record<string, unknown> = {};
  const unset: string[] = [];
  const apply = (key: string, value: unknown) => {
    if (value === undefined) unset.push(key);
    else set[key] = value;
  };
  const want = (key: keyof DraftInput) => mode === 'replace' || given(input, key);

  if (want('userId')) set.user = await personFor(input.userId);
  if (want('company')) apply('company', enumOrUndefined(input.company, Object.values(Company), 'company'));
  if (want('location')) apply('location', enumOrUndefined(input.location, Object.values(OfficeLocation), 'location'));
  if (want('department')) apply('department', enumOrUndefined(input.department, Object.values(Department), 'department'));
  if (want('employmentType')) apply('employmentType', enumOrUndefined(input.employmentType, Object.values(EmploymentType), 'employment type'));
  if (want('expirationDate')) apply('expirationDate', dateOrUndefined(input.expirationDate));
  if (want('ttl')) apply('ttl', ttlOrUndefined(input.ttl));
  if (want('title')) apply('title', textOrUndefined(input.title, MAX_TITLE, 'title')?.trim());
  if (want('extraContent')) apply('extraContent', safeHtml(textOrUndefined(input.extraContent, MAX_CONTENT, 'extraContent')));
  if (want('extraContentMarkdown')) apply('extraContentMarkdown', textOrUndefined(input.extraContentMarkdown, MAX_CONTENT, 'extraContentMarkdown'));
  if (want('cc')) set.cc = addressList(input.cc, 'CC');
  if (want('bcc')) set.bcc = addressList(input.bcc, 'BCC');
  if (want('attachmentIds')) set.attachments = await checkedAttachments(actor, input.attachmentIds, kept);
  if (want('extraFields')) apply('extraFields', extraFieldsOf(input.extraFields));
  if (want('sheetId')) apply('sheetId', await configOrUndefined(input.sheetId, 'sheet'));
  if (want('driveId')) apply('driveId', await configOrUndefined(input.driveId, 'drive'));
  return { set: set as DraftFields, unset };
}

export function draftMissing(draft: Pick<IOnboardingDraft, 'company' | 'location' | 'department' | 'employmentType' | 'expirationDate'>, now = Date.now()): string[] {
  const missing: string[] = [];
  if (!draft.company) missing.push('Company');
  if (!draft.location) missing.push('Office location');
  if (!draft.department) missing.push('Department');
  if (!draft.employmentType) missing.push('Employment type');
  if (!draft.expirationDate) missing.push('Link expiry date');
  else if (new Date(draft.expirationDate).getTime() <= now) missing.push('Link expiry date (the saved date has passed)');
  return missing;
}

function sendInterrupted(doc: Pick<IOnboardingDraft, 'status' | 'sentOnboardingId' | 'sentAt'>, now = Date.now()): boolean {
  if (doc.status !== 'sent' || doc.sentOnboardingId) return false;
  return !doc.sentAt || new Date(doc.sentAt).getTime() <= now - SEND_INTERRUPTED_AFTER_MS;
}

function missingMessage(missing: string[]): string {
  if (missing.length === 1) return missing[0].includes('passed') ? 'The link expiry date has passed.' : `${missing[0]} is missing.`;
  const list = `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}`;
  return `${list} are missing.`;
}

function personOf(user: unknown): DraftPerson | null {
  if (!user || typeof user !== 'object' || !('email' in user)) return null;
  const entry = user as IUser;
  return { id: String(entry._id), name: `${entry.firstName ?? ''} ${entry.lastName ?? ''}`.trim(), email: entry.email };
}

const PERSON_FIELDS = 'firstName lastName email';

async function loadView(id: Types.ObjectId | string): Promise<DraftView> {
  const doc = await OnboardingDraft.findById(id)
    .populate('user', PERSON_FIELDS)
    .populate('createdBy', PERSON_FIELDS)
    .populate('updatedBy', PERSON_FIELDS)
    .populate('sentBy', PERSON_FIELDS)
    .lean();
  if (!doc) throw draftNotFound();
  const [view] = await viewsOf([doc as unknown as IOnboardingDraft]);
  return view;
}

async function viewsOf(docs: IOnboardingDraft[]): Promise<DraftView[]> {
  const ids = [...new Set(docs.flatMap((doc) => (doc.attachments ?? []).map(String)))];
  const files = ids.length
    ? await AdminAttachment.find({ _id: { $in: ids } }, { originalName: 1, mimeType: 1, sizeBytes: 1 }).lean()
    : [];
  const fileById = new Map(files.map((file) => [String(file._id), file]));
  return docs.map((doc) => ({
    id: String(doc._id),
    status: doc.status,
    person: personOf(doc.user),
    company: doc.company ?? null,
    location: doc.location ?? null,
    department: doc.department ?? null,
    employmentType: doc.employmentType ?? null,
    ttl: doc.ttl ?? null,
    expirationDate: doc.expirationDate ?? null,
    title: doc.title ?? null,
    extraContent: doc.extraContent ?? null,
    extraContentMarkdown: doc.extraContentMarkdown ?? null,
    cc: doc.cc ?? [],
    bcc: doc.bcc ?? [],
    attachments: (doc.attachments ?? [])
      .map((attachmentId) => fileById.get(String(attachmentId)))
      .filter((file): file is NonNullable<typeof file> => !!file)
      .map((file) => ({ id: String(file._id), originalName: file.originalName, mimeType: file.mimeType, sizeBytes: file.sizeBytes })),
    extraFields: (doc.extraFields ?? []) as ExtraFieldDef[],
    sheetId: doc.sheetId ? String(doc.sheetId) : null,
    driveId: doc.driveId ? String(doc.driveId) : null,
    createdVia: doc.createdVia,
    mcpClientName: doc.mcpClientName ?? null,
    createdBy: personOf(doc.createdBy),
    updatedBy: personOf(doc.updatedBy),
    sentOnboardingId: doc.sentOnboardingId ? String(doc.sentOnboardingId) : null,
    sentAt: doc.sentAt ?? null,
    sentBy: personOf(doc.sentBy),
    missing: doc.status === 'draft' ? draftMissing(doc) : [],
    needsAttention: sendInterrupted(doc),
    attention: sendInterrupted(doc) ? SEND_INTERRUPTED_MESSAGE : null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  }));
}

function draftLabel(view: DraftView): string {
  return view.person ? `${view.person.name || view.person.email} (${view.person.email})` : view.id;
}

async function audit(actor: AdminActor, action: AuditAction, view: DraftView, meta?: Record<string, unknown>): Promise<void> {
  await recordAudit({
    action,
    actor: adminActor(actor.admin, actor.via),
    target: { type: 'onboarding_draft', id: view.id, label: draftLabel(view) },
    ip: actor.context?.ip,
    userAgent: actor.context?.userAgent,
    meta,
  });
}

function assertId(id: string): void {
  if (!Types.ObjectId.isValid(id)) throw new ServiceError(400, 'Invalid draft id.', 'invalid_id');
}

async function loadEditable(actor: AdminActor, id: string): Promise<IOnboardingDraft> {
  assertId(id);
  const draft = await OnboardingDraft.findById(id);
  if (!draft) throw draftNotFound();
  if (isAi(actor) && (draft.createdVia !== 'ai' || String(draft.createdBy) !== String(actor.admin._id))) {
    throw new ServiceError(
      403,
      'The AI can only change or delete drafts it created for you. Ask an admin to change this draft on the Register Onboarding page.',
      'draft_not_editable',
    );
  }
  if (draft.status !== 'draft') throw draftSent();
  return draft;
}

export async function createDraft(actor: AdminActor, input: DraftInput): Promise<DraftView> {
  assertPermission(actor, ...MANAGE);
  refuseDashboardOnly(actor, input);
  const { set } = await fieldsFrom(actor, input, 'replace', []);
  const via = actor.via;
  const doc = await OnboardingDraft.create({
    ...set,
    createdBy: actor.admin._id,
    updatedBy: actor.admin._id,
    createdVia: via ? 'ai' : 'dashboard',
    mcpClientName: via?.clientName,
    mcpGrant: via && Types.ObjectId.isValid(via.grantId) ? new Types.ObjectId(via.grantId) : undefined,
    status: 'draft',
  });
  const view = await loadView(doc._id as Types.ObjectId);
  await audit(actor, AuditAction.OnboardingDraftCreated, view, { attachments: view.attachments.length });
  return view;
}

export async function updateDraft(actor: AdminActor, id: string, input: DraftInput, mode: DraftUpdateMode): Promise<DraftView> {
  assertPermission(actor, ...MANAGE);
  refuseDashboardOnly(actor, input);
  const draft = await loadEditable(actor, id);
  const { set, unset } = await fieldsFrom(actor, input, mode, (draft.attachments ?? []).map(String));
  const update: Record<string, unknown> = { $set: { ...set, updatedBy: actor.admin._id } };
  if (unset.length) update.$unset = Object.fromEntries(unset.map((key) => [key, 1]));
  const saved = await OnboardingDraft.findOneAndUpdate({ _id: draft._id, status: 'draft' }, update, { new: true });
  if (!saved) throw draftSent();
  const view = await loadView(draft._id as Types.ObjectId);
  await audit(actor, AuditAction.OnboardingDraftUpdated, view);
  return view;
}

export async function deleteDraft(actor: AdminActor, id: string): Promise<{ id: string; deleted: true }> {
  assertPermission(actor, ...MANAGE);
  const draft = await loadEditable(actor, id);
  const view = await loadView(draft._id as Types.ObjectId);
  const removed = await OnboardingDraft.deleteOne({ _id: draft._id, status: 'draft' });
  if (!removed.deletedCount) throw draftSent();
  await audit(actor, AuditAction.OnboardingDraftDeleted, view);
  return { id: view.id, deleted: true };
}

export async function getDraft(actor: AdminActor, id: string): Promise<DraftView> {
  assertPermission(actor, ...READ);
  assertId(id);
  return loadView(id);
}

export interface ListDraftsInput {
  status?: string;
  limit?: number | string;
  cursor?: string;
}

export async function listDrafts(
  actor: AdminActor,
  input: ListDraftsInput,
): Promise<{ drafts: DraftView[]; total: number; nextCursor?: string }> {
  assertPermission(actor, ...READ);
  const defaulted = input.status === undefined || input.status === '';
  const requested = defaulted ? 'draft' : input.status;
  if (requested !== 'draft' && requested !== 'sent') throw new ServiceError(400, 'status must be draft or sent.', 'invalid_filter');
  const rawLimit = input.limit === undefined || input.limit === '' ? DEFAULT_LIST_LIMIT : Math.trunc(Number(input.limit) || 0);
  const limit = Math.min(Math.max(rawLimit, 1), MAX_LIST_LIMIT);
  const interruptedBefore = new Date(Date.now() - SEND_INTERRUPTED_AFTER_MS);
  const filter: Record<string, unknown> = defaulted
    ? {
        $or: [
          { status: 'draft' },
          { status: 'sent', sentOnboardingId: { $exists: false }, $or: [{ sentAt: { $exists: false } }, { sentAt: { $lte: interruptedBefore } }] },
        ],
      }
    : { status: requested as DraftStatus };
  const pageFilter = input.cursor ? { $and: [filter, afterCursorFilter(decodeCursor(input.cursor))] } : filter;
  const [total, docs] = await Promise.all([
    OnboardingDraft.countDocuments(filter),
    OnboardingDraft.find(pageFilter)
      .populate('user', PERSON_FIELDS)
      .populate('createdBy', PERSON_FIELDS)
      .populate('updatedBy', PERSON_FIELDS)
      .populate('sentBy', PERSON_FIELDS)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean(),
  ]);
  const page = docs.slice(0, limit) as unknown as IOnboardingDraft[];
  const result: { drafts: DraftView[]; total: number; nextCursor?: string } = { drafts: await viewsOf(page), total };
  if (docs.length > limit) {
    const last = page[page.length - 1];
    result.nextCursor = encodeCursor({ createdAt: last.createdAt, id: String(last._id) });
  }
  return result;
}

export async function sendDraft(actor: AdminActor, id: string): Promise<{ id: string; status: 'sent'; onboardingId: string; person: DraftPerson | null }> {
  assertPermission(actor, ...MANAGE);
  assertId(id);
  const draft = await OnboardingDraft.findById(id);
  if (!draft) throw draftNotFound();
  if (draft.status !== 'draft') throw draftSent();
  const missing = draftMissing(draft);
  if (missing.length) throw new ServiceError(400, missingMessage(missing), 'draft_incomplete', { missing });

  const markdown = draft.extraContent ? undefined : draft.extraContentMarkdown;
  const prepared = await prepareOnboardingInviteWithAttachments(
    actor,
    {
      userId: String(draft.user),
      ttl: draft.ttl ?? undefined,
      company: draft.company,
      location: draft.location,
      department: draft.department,
      employmentType: draft.employmentType,
      expirationDate: draft.expirationDate!.toISOString(),
      title: draft.title ?? undefined,
      cc: draft.cc?.length ? draft.cc : undefined,
      bcc: draft.bcc?.length ? draft.bcc : undefined,
      extraContent: draft.extraContent ?? undefined,
      extraContentMarkdown: draft.extraContent ? draft.extraContentMarkdown ?? undefined : undefined,
      markdown: markdown ?? undefined,
      sheetId: draft.sheetId ? String(draft.sheetId) : undefined,
      driveId: draft.driveId ? String(draft.driveId) : undefined,
      extraFields: draft.extraFields?.length ? draft.extraFields : undefined,
    },
    (draft.attachments ?? []).map(String),
  );

  let claimed = false;
  let createdOnboardingId: string | undefined;
  let onboardingId: string;
  try {
    const sent = await executeOnboardingInvite(actor, prepared, {}, {
      attachmentsPreverified: true,
      beforeIrreversible: async () => {
        const won = await OnboardingDraft.findOneAndUpdate(
          { _id: draft._id, status: 'draft' },
          { $set: { status: 'sent', sentAt: new Date(), sentBy: actor.admin._id } },
        );
        if (!won) throw draftSent();
        claimed = true;
      },
      onCreated: (createdId) => {
        createdOnboardingId = createdId;
      },
    });
    onboardingId = sent.onboardingId;
  } catch (err) {
    if (!claimed) throw err;
    const notSent = err instanceof InviteNotSentError;
    if (!createdOnboardingId || (notSent && err.rolledBack)) {
      await OnboardingDraft.updateOne(
        { _id: draft._id, status: 'sent', sentOnboardingId: { $exists: false } },
        { $set: { status: 'draft' }, $unset: { sentAt: 1, sentBy: 1 } },
      ).catch((revertErr) => console.error('[onboarding-drafts] could not reopen draft after a failed send', revertErr));
      throw err;
    }
    if (notSent) {
      console.error('[onboarding-drafts] invite not sent and its onboarding could not be removed; draft left as sent', err);
      throw err;
    }
    console.error('[onboarding-drafts] a step after the invite email failed; draft left as sent', err);
    await recordSent(draft._id as Types.ObjectId, createdOnboardingId);
    throw new DraftInviteSentError(createdOnboardingId);
  }

  const recorded = await recordSent(draft._id as Types.ObjectId, onboardingId);
  let person: DraftPerson | null = null;
  try {
    const view = await loadView(draft._id as Types.ObjectId);
    person = view.person;
    if (recorded) await audit(actor, AuditAction.OnboardingDraftSent, view, { onboardingId });
  } catch (err) {
    console.error('[onboarding-drafts] invite sent but the draft could not be reloaded', err);
  }
  return { id: String(draft._id), status: 'sent', onboardingId, person };
}

export class DraftInviteSentError extends ServiceError {
  readonly onboardingId: string;

  constructor(onboardingId: string) {
    super(500, `The invite was sent (onboarding ${onboardingId}), but a later step failed. Check the onboardings list before sending again.`, 'sent_with_errors', { onboardingId });
    this.name = 'DraftInviteSentError';
    this.onboardingId = onboardingId;
  }
}

async function recordSent(draftId: Types.ObjectId, onboardingId: string): Promise<boolean> {
  try {
    await OnboardingDraft.updateOne({ _id: draftId }, { $set: { sentOnboardingId: new Types.ObjectId(onboardingId) } });
    return true;
  } catch (err) {
    console.error('[onboarding-drafts] invite sent but the onboarding id could not be saved on the draft', err);
    return false;
  }
}

async function personOfDraft(id: string): Promise<DraftPerson | null> {
  if (!Types.ObjectId.isValid(id)) return null;
  const doc = await OnboardingDraft.findById(id, { user: 1 }).populate('user', PERSON_FIELDS).lean();
  return doc ? personOf(doc.user) : null;
}

export async function sendDrafts(actor: AdminActor, ids: unknown, options: DraftBatchOptions = {}): Promise<DraftBatchResult> {
  assertPermission(actor, ...MANAGE);
  if (!Array.isArray(ids) || !ids.length) throw new ServiceError(400, 'Choose at least one draft to send.', 'invalid_input');
  const unique = [...new Set(ids.map(String))];
  if (unique.length > MAX_DRAFT_BATCH) throw new ServiceError(400, `Send at most ${MAX_DRAFT_BATCH} drafts at a time.`, 'invalid_input');
  const now = options.now ?? Date.now;
  const budget = options.budgetMs ?? DRAFT_BATCH_BUDGET_MS;
  const started = now();
  const results: DraftSendResult[] = [];
  for (const id of unique) {
    if (now() - started >= budget) {
      results.push({ id, status: 'not_reached', person: await personOfDraft(id) });
      continue;
    }
    try {
      const sent = await sendDraft(actor, id);
      results.push({ id, status: 'sent', person: sent.person ?? (await personOfDraft(id).catch(() => null)), onboardingId: sent.onboardingId });
    } catch (err) {
      if (err instanceof DraftInviteSentError) {
        results.push({ id, status: 'sent', person: await personOfDraft(id).catch(() => null), onboardingId: err.onboardingId, error: err.message });
        continue;
      }
      const message = err instanceof ServiceError ? err.message : 'The invite could not be sent.';
      if (!(err instanceof ServiceError)) console.error('[onboarding-drafts] send failed', err);
      results.push({ id, status: 'failed', person: await personOfDraft(id), error: message });
    }
  }
  return {
    results,
    sent: results.filter((entry) => entry.status === 'sent').length,
    failed: results.filter((entry) => entry.status === 'failed').length,
    notReached: results.filter((entry) => entry.status === 'not_reached').length,
  };
}
