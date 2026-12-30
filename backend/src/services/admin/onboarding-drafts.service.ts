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
import { ScheduledEmail, ScheduledEmailStatus } from '../../db/models/scheduled-email.model';
import { THREAD_NOT_ALLOWED, THREAD_NOT_FOUND, findThreadEmail, threadAllowedFor } from '../onboarding-thread.service';

export const MAX_DRAFT_ADDRESSES = 20;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const MAX_TITLE = 200;
const MAX_CONTENT = 50_000;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 23 * 3600 + 59 * 60;
const TTL_PROBLEM = 'Session length must be between 00:01 and 23:59 (HH:MM)';
const EXPIRY_PASSED = 'Link expiry date has passed';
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
  replyToEmailId?: string | null;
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

export interface DraftThread {
  id: string;
  subject: string;
  sentAt: Date | null;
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
  replyToEmailId: string | null;
  thread: DraftThread | null;
  createdVia: 'dashboard' | 'ai';
  mcpClientName: string | null;
  createdBy: DraftPerson | null;
  updatedBy: DraftPerson | null;
  sentOnboardingId: string | null;
  sentAt: Date | null;
  sentBy: DraftPerson | null;
  missing: string[];
  problems: string[];
  ready: boolean;
  needsAttention: boolean;
  attention: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const DASHBOARD_ONLY_KEYS = ['extraFields', 'extraContent', 'ttl'] as const;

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
  const problem = addressProblem(list, label);
  if (problem) throw new ServiceError(400, `${problem}.`, 'invalid_input');
  const seen = new Set<string>();
  return list.filter((entry) => {
    const key = entry.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function addressProblem(list: string[], label: string): string | undefined {
  if (list.length > MAX_DRAFT_ADDRESSES) return `${label} has more than ${MAX_DRAFT_ADDRESSES} addresses`;
  const bad = list.find((entry) => typeof entry !== 'string' || entry.length > 254 || !EMAIL_PATTERN.test(entry));
  return bad === undefined ? undefined : `${label} has an invalid email: ${bad}`;
}

function textOrUndefined(value: unknown, max: number, label: string): string | undefined {
  if (blank(value)) return undefined;
  if (typeof value !== 'string') throw new ServiceError(400, `${label} must be text.`, 'invalid_input');
  if (value.length > max) throw new ServiceError(400, `${label} is too long.`, 'invalid_input');
  return value;
}

function dateOrUndefined(value: unknown, stored: Date | undefined): Date | undefined {
  if (blank(value)) return undefined;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new ServiceError(400, 'Link expiry date must be a valid date.', 'invalid_input');
  const unchanged = stored && new Date(stored).getTime() === date.getTime();
  if (!unchanged && date.getTime() <= Date.now()) throw new ServiceError(400, 'Link expiry date must be in the future.', 'invalid_input');
  return date;
}

function validTtl(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value % 60 === 0 && value >= MIN_TTL_SECONDS && value <= MAX_TTL_SECONDS;
}

function ttlOrUndefined(value: unknown): number | undefined {
  if (blank(value)) return undefined;
  if (!validTtl(value)) throw new ServiceError(400, `${TTL_PROBLEM}.`, 'invalid_input');
  return value as number;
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

async function threadOrUndefined(value: unknown, owner: Types.ObjectId | undefined, location: string | undefined): Promise<Types.ObjectId | undefined> {
  if (blank(value)) return undefined;
  const id = String(value);
  if (!Types.ObjectId.isValid(id)) throw new ServiceError(400, 'Invalid email thread.', 'invalid_input');
  if (!threadAllowedFor(location)) throw new ServiceError(400, THREAD_NOT_ALLOWED, 'thread_not_allowed');
  if (!owner || !(await findThreadEmail(owner, id))) throw new ServiceError(404, THREAD_NOT_FOUND, 'thread_not_found');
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
      'Custom questions and the session length can only be set by an admin when opening the draft in the dashboard.',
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
    | 'replyToEmailId'
  >
>;

async function fieldsFrom(actor: AdminActor, input: DraftInput, mode: DraftUpdateMode, current?: IOnboardingDraft): Promise<{ set: DraftFields; unset: string[] }> {
  const kept = (current?.attachments ?? []).map(String);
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
  if (want('expirationDate')) apply('expirationDate', dateOrUndefined(input.expirationDate, current?.expirationDate));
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
  if (want('replyToEmailId')) {
    const owner = (set.user as Types.ObjectId | undefined) ?? current?.user;
    const location = 'location' in set ? set.location : unset.includes('location') ? undefined : current?.location;
    apply('replyToEmailId', await threadOrUndefined(input.replyToEmailId, owner, location as string | undefined));
  }
  return { set: set as DraftFields, unset };
}

type ReadinessFields = Pick<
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
  | 'replyToEmailId'
>;

export interface ReadinessLookups {
  person: { exists: boolean; isAdmin: boolean };
  foundAttachments: number;
  sheetExists: boolean;
  driveExists: boolean;
  threadUsable?: boolean;
}

export interface DraftReadiness {
  missing: string[];
  problems: string[];
}

function enumProblem(value: unknown, allowed: readonly string[], label: string): string | undefined {
  return value && !allowed.includes(String(value)) ? `${label} has an unknown value: ${String(value)}` : undefined;
}

export const DRAFT_THREAD_DUBAI = 'Dubai onboardings are always sent as a new email; change Send in thread to New email';
export const DRAFT_THREAD_GONE = 'The email thread chosen for this draft was not sent to this person or can no longer be replied to; choose another thread or New email';

export function draftReadiness(draft: ReadinessFields, lookups: ReadinessLookups, now = Date.now()): DraftReadiness {
  const missing: string[] = [];
  const problems: string[] = [];
  const problem = (entry: string | undefined) => {
    if (entry) problems.push(entry);
  };
  if (!draft.company) missing.push('Company');
  if (!draft.location) missing.push('Office location');
  if (!draft.department) missing.push('Department');
  if (!draft.employmentType) missing.push('Employment type');
  if (!draft.expirationDate) missing.push('Link expiry date');

  if (!lookups.person.exists) problem('The person this draft is for no longer exists');
  else if (lookups.person.isAdmin) problem('The person is an admin; onboardings are only for new joiners');
  problem(enumProblem(draft.company, Object.values(Company), 'Company'));
  problem(enumProblem(draft.location, Object.values(OfficeLocation), 'Office location'));
  problem(enumProblem(draft.department, Object.values(Department), 'Department'));
  problem(enumProblem(draft.employmentType, Object.values(EmploymentType), 'Employment type'));
  if (draft.expirationDate) {
    const expires = new Date(draft.expirationDate).getTime();
    if (Number.isNaN(expires)) problem('Link expiry date is not a valid date');
    else if (expires <= now) problem(EXPIRY_PASSED);
  }
  if (draft.ttl !== undefined && draft.ttl !== null && !validTtl(draft.ttl)) problem(TTL_PROBLEM);
  if (draft.title && draft.title.length > MAX_TITLE) problem(`Title is longer than ${MAX_TITLE} characters`);
  const message = draft.extraContentMarkdown ?? '';
  const html = draft.extraContent ?? '';
  if (message.length > MAX_CONTENT || html.length > MAX_CONTENT) problem(`Extra message is longer than ${MAX_CONTENT} characters`);
  problem(addressProblem(draft.cc ?? [], 'CC'));
  problem(addressProblem(draft.bcc ?? [], 'BCC'));
  const attached = (draft.attachments ?? []).length;
  if (attached > MAX_ADMIN_ATTACHMENTS_PER_EMAIL) problem(`More than ${MAX_ADMIN_ATTACHMENTS_PER_EMAIL} attachments`);
  const gone = attached - lookups.foundAttachments;
  if (gone > 0) {
    problem(`${gone} ${gone === 1 ? 'attachment is' : 'attachments are'} no longer available; open the draft, save it and attach the file again`);
  }
  if (draft.extraFields !== undefined && draft.extraFields !== null) {
    try {
      normalizeExtraFields(draft.extraFields);
    } catch (err) {
      problem(`Custom questions: ${(err as Error).message}`);
    }
  }
  if (draft.sheetId && !lookups.sheetExists) problem('The Google Sheet chosen for this draft is no longer set up');
  if (draft.driveId && !lookups.driveExists) problem('The Drive sync chosen for this draft is no longer set up');
  if (draft.replyToEmailId) {
    if (!threadAllowedFor(draft.location)) problem(DRAFT_THREAD_DUBAI);
    else if (!lookups.threadUsable) problem(DRAFT_THREAD_GONE);
  }
  return { missing, problems };
}

function sendInterrupted(doc: Pick<IOnboardingDraft, 'status' | 'sentOnboardingId' | 'sentAt'>, now = Date.now()): boolean {
  if (doc.status !== 'sent' || doc.sentOnboardingId) return false;
  return !doc.sentAt || new Date(doc.sentAt).getTime() <= now - SEND_INTERRUPTED_AFTER_MS;
}

function missingMessage(missing: string[]): string {
  if (!missing.length) return '';
  if (missing.length === 1) return `${missing[0]} is missing.`;
  const list = `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}`;
  return `${list} are missing.`;
}

function readinessMessage({ missing, problems }: DraftReadiness): string {
  return [missingMessage(missing), ...problems.map((entry) => `${entry}.`)].filter(Boolean).join(' ');
}

function personOf(user: unknown): DraftPerson | null {
  if (!user || typeof user !== 'object' || !('email' in user)) return null;
  const entry = user as IUser;
  return { id: String(entry._id), name: `${entry.firstName ?? ''} ${entry.lastName ?? ''}`.trim(), email: entry.email };
}

const PERSON_FIELDS = 'firstName lastName email';
const DRAFT_PERSON_FIELDS = 'firstName lastName email isAdmin';

async function loadView(id: Types.ObjectId | string): Promise<DraftView> {
  const doc = await OnboardingDraft.findById(id)
    .populate('user', DRAFT_PERSON_FIELDS)
    .populate('createdBy', PERSON_FIELDS)
    .populate('updatedBy', PERSON_FIELDS)
    .populate('sentBy', PERSON_FIELDS)
    .lean();
  if (!doc) throw draftNotFound();
  const [view] = await viewsOf([doc as unknown as IOnboardingDraft]);
  return view;
}

async function existingIds(model: typeof SheetConfig | typeof DriveConfig, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const found = await (model as typeof SheetConfig).find({ _id: { $in: ids } }, { _id: 1 }).lean();
  return new Set(found.map((entry) => String(entry._id)));
}

function personLookup(user: unknown): ReadinessLookups['person'] {
  if (!user || typeof user !== 'object' || !('email' in user)) return { exists: false, isAdmin: false };
  return { exists: true, isAdmin: (user as IUser).isAdmin === true };
}

async function viewsOf(docs: IOnboardingDraft[]): Promise<DraftView[]> {
  const ids = [...new Set(docs.flatMap((doc) => (doc.attachments ?? []).map(String)))];
  const waiting = docs.filter((doc) => doc.status === 'draft');
  const threadIds = [...new Set(docs.filter((doc) => doc.replyToEmailId).map((doc) => String(doc.replyToEmailId)))];
  const [files, sheets, drives, threadEmails] = await Promise.all([
    ids.length ? AdminAttachment.find({ _id: { $in: ids } }, { originalName: 1, mimeType: 1, sizeBytes: 1 }).lean() : Promise.resolve([]),
    existingIds(SheetConfig, [...new Set(waiting.filter((doc) => doc.sheetId).map((doc) => String(doc.sheetId)))]),
    existingIds(DriveConfig, [...new Set(waiting.filter((doc) => doc.driveId).map((doc) => String(doc.driveId)))]),
    threadIds.length
      ? ScheduledEmail.find({ _id: { $in: threadIds } }, { user: 1, recipients: 1, status: 1, messageId: 1, subject: 1, title: 1, sentAt: 1 }).lean()
      : Promise.resolve([]),
  ]);
  const threadById = new Map(threadEmails.map((email) => [String(email._id), email]));
  const threadOf = (doc: IOnboardingDraft): { view: DraftThread | null; usable: boolean } => {
    const email = doc.replyToEmailId ? threadById.get(String(doc.replyToEmailId)) : undefined;
    if (!email) return { view: null, usable: false };
    const person = String((doc.user as unknown as { _id?: unknown })?._id ?? doc.user);
    const sentTo = String(email.user) === person || (email.recipients ?? []).some((recipient) => String(recipient) === person);
    return {
      view: { id: String(email._id), subject: email.subject || email.title, sentAt: email.sentAt ?? null },
      usable: sentTo && email.status === ScheduledEmailStatus.Sent && !!email.messageId,
    };
  };
  const fileById = new Map(files.map((file) => [String(file._id), file]));
  return docs.map((doc) => {
    const thread = threadOf(doc);
    const readiness: DraftReadiness =
      doc.status === 'draft'
        ? draftReadiness(doc, {
            person: personLookup(doc.user),
            foundAttachments: (doc.attachments ?? []).filter((attachmentId) => fileById.has(String(attachmentId))).length,
            sheetExists: !doc.sheetId || sheets.has(String(doc.sheetId)),
            driveExists: !doc.driveId || drives.has(String(doc.driveId)),
            threadUsable: thread.usable,
          })
        : { missing: [], problems: [] };
    const interrupted = sendInterrupted(doc);
    return {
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
    replyToEmailId: doc.replyToEmailId ? String(doc.replyToEmailId) : null,
    thread: thread.view,
    createdVia: doc.createdVia,
    mcpClientName: doc.mcpClientName ?? null,
    createdBy: personOf(doc.createdBy),
    updatedBy: personOf(doc.updatedBy),
    sentOnboardingId: doc.sentOnboardingId ? String(doc.sentOnboardingId) : null,
    sentAt: doc.sentAt ?? null,
    sentBy: personOf(doc.sentBy),
    missing: readiness.missing,
    problems: readiness.problems,
    ready: doc.status === 'draft' && !readiness.missing.length && !readiness.problems.length,
    needsAttention: interrupted,
    attention: interrupted ? SEND_INTERRUPTED_MESSAGE : null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    };
  });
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
      'The AI can only change or delete drafts it created for you. Ask an admin to change this draft from View Onboardings in the dashboard.',
      'draft_not_editable',
    );
  }
  if (draft.status !== 'draft') throw draftSent();
  return draft;
}

export async function createDraft(actor: AdminActor, input: DraftInput): Promise<DraftView> {
  assertPermission(actor, ...MANAGE);
  refuseDashboardOnly(actor, input);
  const { set } = await fieldsFrom(actor, input, 'replace');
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
  const { set, unset } = await fieldsFrom(actor, input, mode, draft);
  const update: Record<string, unknown> = { $set: { ...set, updatedBy: actor.admin._id } };
  if (unset.length) update.$unset = Object.fromEntries(unset.map((key) => [key, 1]));
  const saved = await OnboardingDraft.findOneAndUpdate({ _id: draft._id, status: 'draft' }, update, { returnDocument: 'after' });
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
      .populate('user', DRAFT_PERSON_FIELDS)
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
  const view = await loadView(draft._id as Types.ObjectId);
  if (view.status !== 'draft') throw draftSent();
  if (new Date(view.updatedAt).getTime() !== new Date(draft.updatedAt).getTime()) {
    throw draftChanged();
  }
  if (!view.ready) {
    const readiness = { missing: view.missing, problems: view.problems };
    throw new ServiceError(400, readinessMessage(readiness), 'draft_incomplete', readiness);
  }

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
      replyToEmailId: draft.replyToEmailId ? String(draft.replyToEmailId) : undefined,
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
          { _id: draft._id, status: 'draft', updatedAt: draft.updatedAt },
          { $set: { status: 'sent', sentAt: new Date(), sentBy: actor.admin._id } },
        );
        if (!won) {
          const current = await OnboardingDraft.findById(draft._id, { status: 1 }).lean();
          if (current && current.status === 'draft') throw draftChanged();
          throw draftSent();
        }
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

function draftChanged(): ServiceError {
  return new ServiceError(409, 'This draft was changed while sending. Open it again and send.', 'draft_changed');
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

export interface IntegrationTargets {
  sheets: { id: string; name: string; tabName: string; spreadsheetTitle: string | null }[];
  drives: { id: string; name: string }[];
}

export async function integrationTargets(): Promise<IntegrationTargets> {
  const [sheets, drives] = await Promise.all([
    SheetConfig.find().sort({ name: 1 }).select('name tabName spreadsheetTitle').lean(),
    DriveConfig.find().sort({ name: 1 }).select('name').lean(),
  ]);
  return {
    sheets: sheets.map((sheet) => ({ id: String(sheet._id), name: sheet.name, tabName: sheet.tabName, spreadsheetTitle: sheet.spreadsheetTitle ?? null })),
    drives: drives.map((drive) => ({ id: String(drive._id), name: drive.name })),
  };
}
