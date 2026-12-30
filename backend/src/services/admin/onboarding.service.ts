import { randomUUID } from 'crypto';
import { Types } from 'mongoose';
import sanitizeHtml from 'sanitize-html';
import { User, IUser } from '../../db/models/user.model';
import { UserGroup } from '../../db/models/user-group.model';
import {
  OnboardingAuth,
  IOnboardingAuth,
  OfficeLocation,
  Company,
  Department,
  EmploymentType,
  employmentTypeOf,
} from '../../db/models/onboarding-auth.model';
import { OnboardingData } from '../../db/models/onboarding-data.model';
import { SheetConfig } from '../../db/models/sheet-config.model';
import { DriveConfig } from '../../db/models/drive-config.model';
import { Permission } from '../../db/models/permission-group.model';
import { AuditAction } from '../../db/models/audit-log.model';
import { EmailAddress, getEmailEngineByCompany, getSenderByCompany } from '../../email';
import { getCompanyName } from '../../email/base.email';
import { OnboardingInviteEmail } from '../../email/emails/onboarding-invite.email';
import { buildCc, defaultOnboardingCc } from '../../lib/email-recipients';
import { EMAIL_SANITIZE_OPTIONS, renderEmailMarkdown } from '../../lib/email-markdown';
import { normalizeExtraFields, ExtraFieldDef } from '../../lib/extra-fields';
import { MAX_ADMIN_ATTACHMENTS_PER_EMAIL, loadAttachmentFiles, resolveAdminAttachments } from '../admin-attachment.service';
import { adminActor, recordAudit } from '../audit-log.service';
import { recordNotification } from '../notification.service';
import { notifyOnboardingRegistered } from '../slack-notify.service';
import { buildReminderEmail, onboardingUrlFor, sendReminderFor } from '../onboarding-reminder.service';
import { InviteThread, THREAD_MAILBOX, ThreadEmail, listThreadEmails, resolveInviteThread } from '../onboarding-thread.service';
import { AdminActor, ServiceError, assertPermission } from './actor';
import { OnboardingStatus, onboardingStatus } from './onboarding-status';
import { afterCursorFilter, decodeCursor, encodeCursor } from './pagination';
import { dateRangeCondition, lowerDateBound, upperDateBound } from './date-bounds';
import type { OnboardingBrief } from './users.service';
import type { RenderedEmail, SendMeta } from './emails.service';

export const ONBOARDING_LINK_PLACEHOLDER = '[personal onboarding link]';

export const DEFAULT_ONBOARDING_TTL_SECONDS = 10 * 60 * 60;

const MAX_LIST_LIMIT = 100;

const LIST_PERMISSIONS = [Permission.ViewOnboardingList, Permission.ViewOnboardingResults, Permission.ManageOnboardings];

const PROGRESS_PERMISSIONS = [Permission.ViewOnboardingList, Permission.ViewOnboardingResults];

const PROGRESS_IGNORED = new Set([
  '_id', '__v', 'userId', 'onboardingAuthId', 'fieldUpdateCounts',
  'createdAt', 'updatedAt', 'submittedAt',
  'extraFields',
]);

const PROGRESS_FIELD_LABELS: Record<string, string> = {
  welcomeAck: 'Welcome acknowledged', fullName: 'Full name', preferredName: 'Preferred name',
  personalEmail: 'Personal email', mobile: 'Mobile', dob: 'Date of birth', nationality: 'Nationality',
  gender: 'Gender', maritalStatus: 'Marital status', preferredDob: 'Preferred date of birth', bloodGroup: 'Blood group',
  emergencyContactName: 'Emergency contact name and relationship',
  emergencyContactNumber: 'Emergency contact number', passportNumber: 'Passport / Aadhar number', ssn: 'SSN',
  address: 'Permanent address', presentAddress: 'Present address', fathersName: "Father's name",
  fathersDob: "Father's DOB", mothersName: "Mother's name", mothersDob: "Mother's DOB",
  spouseName: 'Spouse name', spouseDob: 'Spouse DOB', childsInfo: 'Children', insuranceCoverage: 'Insurance coverage',
  campusName: 'Campus name', orgs: 'Employment history', bankName: 'Bank name', accountHolder: 'Account holder',
  accountNumber: 'Account number', ifsc: 'IFSC', introLine: 'Short intro',
  mealPreference: 'Meal preference', declaration: 'Declaration',
  consent: 'Consent', experienceRating: 'Experience rating', experienceFeedback: 'Feedback',
  panNumber: 'PAN card number', passportNo: 'Passport number', uanNumber: 'UAN number',
  panDoc: 'PAN card', passportDoc: 'Passport', idDoc: 'ID proof', addressDoc: 'Address proof', photoDoc: 'Personal photo',
  higherSecondaryDoc: 'Higher secondary certificate', highestDegreeDoc: 'Highest degree certificate',
  resumeDoc: 'Resume', offerLetterDoc: 'Offer letter', lastIncrementDoc: 'Last increment letter',
  salarySlipDoc: 'Salary slip', bonusLetterDoc: 'Bonus letter', experienceLetterDoc: 'Experience letter',
  relievingLetterDoc: 'Relieving letter', bankDoc: 'Bank document',
};

function progressFieldLabel(key: string): string {
  if (PROGRESS_FIELD_LABELS[key]) return PROGRESS_FIELD_LABELS[key];
  const spaced = key.replace(/([A-Z])/g, ' $1').toLowerCase().trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Date) return true;
  if (typeof value === 'object') return Object.keys(value as object).length > 0;
  return true;
}

export interface OnboardingProgressParts {
  filledKeys: string[];
  filled: string[];
  documents: string[];
  fieldUpdateCounts: Record<string, number>;
  totalEdits: number;
  extraAnswers: Array<{ label: string; type: string; required: boolean; answered: boolean }>;
}

export function onboardingProgressParts(
  auth: { extraFields?: ExtraFieldDef[] },
  data: Record<string, unknown> | null | undefined,
): OnboardingProgressParts {
  const filledKeys: string[] = [];
  const documents: string[] = [];

  if (data) {
    Object.keys(data).forEach((key) => {
      if (PROGRESS_IGNORED.has(key)) return;
      if (!hasValue(data[key])) return;
      filledKeys.push(key);
      if (key.endsWith('Doc')) documents.push(key);
    });
  }

  const rawCounts = (data?.fieldUpdateCounts ?? {}) as unknown;
  const fieldUpdateCounts = rawCounts instanceof Map
    ? Object.fromEntries(rawCounts)
    : (rawCounts as Record<string, number>);

  const totalEdits = Object.values(fieldUpdateCounts)
    .reduce((sum: number, n) => sum + (Number(n) || 0), 0);

  const extraDefs = (auth.extraFields ?? []) as ExtraFieldDef[];
  const extraStored = data?.extraFields as Map<string, unknown> | Record<string, unknown> | undefined;
  const readExtra = (key: string) =>
    extraStored instanceof Map
      ? extraStored.get(key)
      : (extraStored as Record<string, unknown> | undefined)?.[key];

  const extraAnswers = extraDefs.map((def) => ({
    label: def.label,
    type: def.type,
    required: def.required,
    answered: hasValue(readExtra(def.key)),
  }));

  const filled = [...filledKeys];
  extraAnswers.forEach((entry) => {
    if (entry.answered) filled.push(entry.label);
  });

  return { filledKeys, filled, documents, fieldUpdateCounts, totalEdits, extraAnswers };
}

function personOf(user: IUser | undefined | null): { id: string; name: string; email: string } | null {
  if (!user) return null;
  return {
    id: String(user._id),
    name: `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim(),
    email: user.email,
  };
}

function enumValue<T extends string>(value: string | undefined, allowed: readonly T[], name: string): T | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (!allowed.includes(value as T)) {
    throw new ServiceError(400, `Unknown ${name}. Use ${allowed.join(', ')}.`, 'invalid_filter');
  }
  return value as T;
}

export interface ListOnboardingsInput {
  status?: string;
  started?: boolean;
  department?: string;
  location?: string;
  employmentType?: string;
  groupId?: string;
  createdAfter?: string;
  createdBefore?: string;
  limit: number;
  cursor?: string;
}

export type OnboardingListItem = OnboardingBrief & {
  person: { id: string; name: string; email: string } | null;
  filledFields: number;
  lastActivityAt?: Date;
  reminderCount: number;
  lastReminderAt?: Date;
};

export interface ListOnboardingsResult {
  items: OnboardingListItem[];
  nextCursor?: string;
  total: number;
}

function statusCondition(status: OnboardingStatus, now: Date): Record<string, unknown> {
  if (status === 'completed') return { completed: true };
  if (status === 'expired') {
    return { completed: { $ne: true }, $or: [{ expired: true }, { expirationDate: { $lt: now } }] };
  }
  return {
    completed: { $ne: true },
    expired: { $ne: true },
    $or: [{ expirationDate: { $gte: now } }, { expirationDate: null }],
  };
}

export async function listOnboardings(actor: AdminActor, input: ListOnboardingsInput): Promise<ListOnboardingsResult> {
  assertPermission(actor, ...LIST_PERMISSIONS);

  const limit = Math.min(Math.max(Math.trunc(Number(input.limit) || 0), 1), MAX_LIST_LIMIT);
  const now = new Date();
  const conditions: Record<string, unknown>[] = [];

  const status = enumValue<OnboardingStatus>(input.status, ['pending', 'completed', 'expired'], 'status');
  if (status) conditions.push(statusCondition(status, now));

  if (input.started !== undefined && input.started !== null) {
    conditions.push(input.started ? { lastActivityAt: { $ne: null } } : { lastActivityAt: null });
  }

  const department = enumValue(input.department, Object.values(Department), 'department');
  if (department) conditions.push({ department });

  const location = enumValue(input.location, Object.values(OfficeLocation), 'location');
  if (location) conditions.push({ location });

  const employmentType = enumValue(input.employmentType, Object.values(EmploymentType), 'employmentType');
  if (employmentType) {
    conditions.push(
      employmentType === EmploymentType.FullTime
        ? { employmentType: { $in: [EmploymentType.FullTime, null] } }
        : { employmentType },
    );
  }

  const createdRange = dateRangeCondition(
    'createdAt',
    lowerDateBound(input.createdAfter, 'createdAfter'),
    upperDateBound(input.createdBefore, 'createdBefore'),
  );
  if (createdRange) conditions.push(createdRange);

  if (input.groupId !== undefined && input.groupId !== null && input.groupId !== '') {
    if (!Types.ObjectId.isValid(input.groupId)) throw new ServiceError(400, 'Invalid group id.', 'invalid_id');
    const group = await UserGroup.findById(input.groupId, { members: 1 }).lean();
    if (!group) throw new ServiceError(404, 'Group not found.', 'not_found');
    conditions.push({ user: { $in: group.members ?? [] } });
  }

  const filter = conditions.length ? { $and: conditions } : {};
  const pageFilter = input.cursor
    ? { $and: [...conditions, afterCursorFilter(decodeCursor(input.cursor))] }
    : filter;

  const [total, auths] = await Promise.all([
    OnboardingAuth.countDocuments(filter),
    OnboardingAuth.find(pageFilter, { onboardingKey: 0, authKey: 0 })
      .populate<{ user: IUser }>('user', 'firstName lastName email')
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean(),
  ]);

  const page = auths.slice(0, limit);
  const dataList = page.length
    ? await OnboardingData.find({ onboardingAuthId: { $in: page.map((auth) => auth._id) } }).lean()
    : [];
  const dataByAuth = new Map(dataList.map((data) => [String(data.onboardingAuthId), data]));

  const nowMs = now.getTime();
  const items = page.map((auth) => {
    const data = dataByAuth.get(String(auth._id)) as unknown as Record<string, unknown> | undefined;
    const parts = onboardingProgressParts(auth as { extraFields?: ExtraFieldDef[] }, data);
    const item: OnboardingListItem = {
      id: String(auth._id),
      status: onboardingStatus(auth, nowMs),
      started: !!auth.lastActivityAt,
      department: auth.department ?? null,
      location: auth.location,
      employmentType: employmentTypeOf(auth),
      createdAt: auth.createdAt,
      expiresAt: auth.expirationDate ?? null,
      person: personOf(auth.user as IUser | undefined),
      filledFields: parts.filled.length,
      reminderCount: auth.reminderCount ?? 0,
    };
    if (auth.lastReminderAt) item.lastReminderAt = auth.lastReminderAt;
    const submittedAt = data?.submittedAt as Date | undefined;
    if (submittedAt) item.submittedAt = submittedAt;
    if (auth.lastActivityAt) item.lastActivityAt = auth.lastActivityAt;
    return item;
  });

  const result: ListOnboardingsResult = { items, total };
  if (auths.length > limit) {
    const last = page[page.length - 1];
    result.nextCursor = encodeCursor({ createdAt: last.createdAt, id: String(last._id) });
  }
  return result;
}

export interface OnboardingProgress {
  id: string;
  person: { id: string; name: string; email: string } | null;
  status: OnboardingStatus;
  started: boolean;
  filled: string[];
  missing: string[];
  customFields: string[];
  lastActivityAt?: Date;
  expiresAt: Date | null;
  remindersSent: number;
  lastReminderAt?: Date;
}

export async function getOnboardingProgress(
  actor: AdminActor,
  input: { onboardingId: string },
): Promise<OnboardingProgress> {
  assertPermission(actor, ...PROGRESS_PERMISSIONS);

  if (!Types.ObjectId.isValid(input.onboardingId)) throw new ServiceError(400, 'Invalid onboarding id.');

  const auth = await OnboardingAuth.findById(input.onboardingId, { onboardingKey: 0, authKey: 0 })
    .populate<{ user: IUser }>('user', 'firstName lastName email')
    .lean();
  if (!auth) throw new ServiceError(404, 'Onboarding not found.');

  const data = await OnboardingData.findOne({ onboardingAuthId: auth._id }).lean();
  const parts = onboardingProgressParts(
    auth as { extraFields?: ExtraFieldDef[] },
    data as unknown as Record<string, unknown> | null,
  );

  const progress: OnboardingProgress = {
    id: String(auth._id),
    person: personOf(auth.user as IUser | undefined),
    status: onboardingStatus(auth),
    started: !!auth.lastActivityAt,
    filled: [
      ...parts.filledKeys.map(progressFieldLabel),
      ...parts.extraAnswers.filter((entry) => entry.answered).map((entry) => entry.label),
    ],
    missing: parts.extraAnswers.filter((entry) => !entry.answered).map((entry) => entry.label),
    customFields: parts.extraAnswers.map((entry) => entry.label),
    expiresAt: auth.expirationDate ?? null,
    remindersSent: auth.reminderCount ?? 0,
  };
  if (auth.lastActivityAt) progress.lastActivityAt = auth.lastActivityAt;
  if (auth.lastReminderAt) progress.lastReminderAt = auth.lastReminderAt;
  return progress;
}

export interface InviteInput {
  userId?: string;
  ttl?: number;
  company?: string;
  location?: string;
  department?: string;
  employmentType?: string;
  expirationDate?: string;
  title?: string;
  cc?: string | string[];
  bcc?: string | string[];
  extraContent?: string;
  extraContentMarkdown?: string;
  markdown?: string;
  sheetId?: string;
  driveId?: string;
  extraFields?: unknown;
  replyToEmailId?: string | null;
}

export interface PreparedInvite {
  kind: 'onboarding-invite';
  userId: string;
  recipient: { name: string; email: string };
  invite: {
    ttl: number;
    company: Company;
    location: OfficeLocation;
    department: Department;
    employmentType: EmploymentType;
    expirationDate: string;
    title?: string;
    cc?: string | string[];
    bcc?: string | string[];
    extraContentHtml?: string;
    extraContentMarkdown?: string;
    sheetId?: string;
    driveId?: string;
    extraFields?: ExtraFieldDef[];
    attachmentIds?: string[];
    thread?: InviteThread;
  };
  subject: string;
  rendered: RenderedEmail;
}

const toArray = (v: string | string[] | undefined | null) => (v ? (Array.isArray(v) ? v : [v]) : undefined);

const toAddr = (v: string) => ({ address: v });

function normalizeAddr(v: string | string[] | undefined | null): EmailAddress | EmailAddress[] | undefined {
  return v ? (Array.isArray(v) ? v.map(toAddr) : toAddr(v)) : undefined;
}

function addressStrings(value: EmailAddress | EmailAddress[] | undefined): string[] {
  if (!value) return [];
  return (Array.isArray(value) ? value : [value]).map((entry) => entry.address).filter(Boolean);
}

function inviteSubjectFor(
  user: { firstName: string; lastName: string },
  company: Company,
  title?: string | null,
  thread?: InviteThread,
): string {
  if (thread) return thread.subject;
  const invitee = `${user.firstName} ${user.lastName}`.trim();
  const customTitle = title?.trim();
  return customTitle
    ? `${invitee} | ${customTitle}`
    : `${invitee} | Complete your onboarding - ${getCompanyName(company)}`;
}

function buildInviteEmail(
  user: IUser,
  invite: PreparedInvite['invite'],
  subject: string,
  onboardingUrl: string,
  attachments?: Awaited<ReturnType<typeof resolveAdminAttachments>>,
): OnboardingInviteEmail {
  return new OnboardingInviteEmail(
    { name: `${user.firstName} ${user.lastName}`, address: user.email },
    {
      firstName: user.firstName,
      onboardingUrl,
      extraContent: invite.extraContentHtml || undefined,
    },
    {
      from: getSenderByCompany(invite.thread ? THREAD_MAILBOX : invite.company),
      cc: buildCc([invite.cc ?? undefined, defaultOnboardingCc()], user.email),
      bcc: normalizeAddr(invite.bcc),
      subject,
      attachments,
      ...(invite.thread ? { inReplyTo: invite.thread.inReplyTo, references: invite.thread.references } : {}),
    },
  );
}

async function prepareInvite(actor: AdminActor, input: InviteInput, attachmentIds: unknown): Promise<PreparedInvite> {
  assertPermission(actor, Permission.ManageOnboardings);

  const { userId, location, department, employmentType, company, cc, bcc, expirationDate, sheetId, driveId, extraFields, title } = input;
  const ttl = input.ttl === undefined ? DEFAULT_ONBOARDING_TTL_SECONDS : input.ttl;

  const validLocations = Object.values(OfficeLocation);
  const validCompanies = Object.values(Company);

  if (!userId || !ttl || typeof ttl !== 'number' || ttl <= 0) {
    throw new ServiceError(400, 'userId and a positive numeric ttl are required.');
  }

  if (attachmentIds !== undefined && (!Array.isArray(attachmentIds) || attachmentIds.length > MAX_ADMIN_ATTACHMENTS_PER_EMAIL)) {
    throw new ServiceError(400, `attachmentIds must be an array of at most ${MAX_ADMIN_ATTACHMENTS_PER_EMAIL} ids.`);
  }

  if (!company || !validCompanies.includes(company as Company)) {
    throw new ServiceError(400, 'company is required.', undefined, { validCompanies });
  }

  if (!location || !validLocations.includes(location as OfficeLocation)) {
    throw new ServiceError(400, 'location is required.', undefined, { validLocations });
  }

  const validDepartments = Object.values(Department);
  if (!department || !validDepartments.includes(department as Department)) {
    throw new ServiceError(400, 'department is required.', undefined, { validDepartments });
  }

  const validEmploymentTypes = Object.values(EmploymentType);
  if (!employmentType || !validEmploymentTypes.includes(employmentType as EmploymentType)) {
    throw new ServiceError(400, 'employmentType is required.', undefined, { validEmploymentTypes });
  }

  if (!expirationDate || Number.isNaN(Date.parse(expirationDate))) {
    throw new ServiceError(400, 'A valid expirationDate is required.');
  }

  const parsedExpirationDate = new Date(expirationDate);
  if (parsedExpirationDate.getTime() <= Date.now()) {
    throw new ServiceError(400, 'expirationDate must be in the future.');
  }

  if (!Types.ObjectId.isValid(userId)) {
    throw new ServiceError(400, 'Invalid userId format.');
  }

  const user = await User.findById(userId);
  if (!user) throw new ServiceError(404, 'User not found.');

  let normalizedExtraFields: ExtraFieldDef[];
  try {
    normalizedExtraFields = normalizeExtraFields(extraFields);
  } catch (err) {
    throw new ServiceError(400, (err as Error).message);
  }

  if (sheetId) {
    if (!Types.ObjectId.isValid(sheetId)) throw new ServiceError(400, 'Invalid sheet.');
    if (!(await SheetConfig.exists({ _id: sheetId }))) throw new ServiceError(404, 'That Google Sheet is no longer set up.');
  }
  if (driveId) {
    if (!Types.ObjectId.isValid(driveId)) throw new ServiceError(400, 'Invalid Drive sync.');
    if (!(await DriveConfig.exists({ _id: driveId }))) throw new ServiceError(404, 'That Drive sync is no longer set up.');
  }

  const thread = input.replyToEmailId
    ? await resolveInviteThread(user._id as Types.ObjectId, String(input.replyToEmailId), location)
    : undefined;

  let extraContentHtml: string | undefined;
  let extraContentMarkdown = input.extraContentMarkdown;
  if (input.extraContent) {
    extraContentHtml = sanitizeHtml(input.extraContent, EMAIL_SANITIZE_OPTIONS);
  } else if (!input.extraContent && typeof input.markdown === 'string' && input.markdown.trim()) {
    const rendered = renderEmailMarkdown(input.markdown);
    extraContentHtml = rendered.html;
    extraContentMarkdown = rendered.markdown;
  }

  const invite: PreparedInvite['invite'] = {
    ttl,
    company: company as Company,
    location: location as OfficeLocation,
    department: department as Department,
    employmentType: employmentType as EmploymentType,
    expirationDate: parsedExpirationDate.toISOString(),
    title: title?.trim() || undefined,
    cc,
    bcc,
    extraContentHtml,
    extraContentMarkdown,
    sheetId: sheetId || undefined,
    driveId: driveId || undefined,
    extraFields: normalizedExtraFields.length ? normalizedExtraFields : undefined,
    attachmentIds: Array.isArray(attachmentIds) && attachmentIds.length ? attachmentIds.map(String) : undefined,
    thread,
  };

  const subject = inviteSubjectFor(user, invite.company, invite.title, invite.thread);
  const email = buildInviteEmail(user, invite, subject, ONBOARDING_LINK_PLACEHOLDER);

  const prepared: PreparedInvite = {
    kind: 'onboarding-invite',
    userId: String(user._id),
    recipient: { name: `${user.firstName} ${user.lastName}`.trim(), email: user.email },
    invite,
    subject,
    rendered: {
      subject,
      text: email.buildText(invite.company),
      html: email.buildHtml(invite.company),
      to: [{ name: `${user.firstName} ${user.lastName}`, address: user.email }],
      cc: addressStrings(email.cc),
      bcc: addressStrings(email.bcc),
    },
  };

  return JSON.parse(JSON.stringify(prepared)) as PreparedInvite;
}

export async function listInviteThreads(actor: AdminActor, userId: string): Promise<{ threads: ThreadEmail[] }> {
  assertPermission(actor, Permission.ManageOnboardings);
  if (!Types.ObjectId.isValid(userId)) throw new ServiceError(400, 'Invalid user id.');
  if (!(await User.exists({ _id: userId }))) throw new ServiceError(404, 'User not found.');
  return { threads: await listThreadEmails(userId) };
}

export function prepareOnboardingInviteWithAttachments(
  actor: AdminActor,
  input: InviteInput,
  attachmentIds: unknown,
): Promise<PreparedInvite> {
  return prepareInvite(actor, input, attachmentIds);
}

export interface SendHooks {
  beforeIrreversible?: () => Promise<void>;
  onCreated?: (onboardingId: string) => void;
  attachmentsPreverified?: boolean;
}

function viaContext(meta: SendMeta): { via?: 'ai'; mcpClientName?: string } {
  if (meta.via !== 'ai') return {};
  return meta.mcpClientName ? { via: 'ai', mcpClientName: meta.mcpClientName } : { via: 'ai' };
}

export class InviteNotSentError extends ServiceError {
  readonly rolledBack: boolean;

  constructor(rolledBack: boolean) {
    super(502, 'The invite email could not be sent, so the onboarding was not created. Please try again.');
    this.name = 'InviteNotSentError';
    this.rolledBack = rolledBack;
  }
}

export async function createInvitedOnboarding(
  actor: AdminActor,
  prepared: PreparedInvite,
  meta: SendMeta = {},
  hooks: SendHooks = {},
): Promise<{ auth: IOnboardingAuth; user: IUser }> {
  assertPermission(actor, Permission.ManageOnboardings);
  const invite = prepared.invite;

  const user = await User.findById(prepared.userId);
  if (!user) throw new ServiceError(404, 'User not found.');

  const expirationDate = new Date(invite.expirationDate);
  if (Number.isNaN(expirationDate.getTime()) || expirationDate.getTime() <= Date.now()) {
    throw new ServiceError(400, 'expirationDate must be in the future.');
  }

  if (invite.sheetId && !(await SheetConfig.exists({ _id: invite.sheetId }))) {
    throw new ServiceError(404, 'That Google Sheet is no longer set up.');
  }
  if (invite.driveId && !(await DriveConfig.exists({ _id: invite.driveId }))) {
    throw new ServiceError(404, 'That Drive sync is no longer set up.');
  }

  const thread = invite.thread
    ? await resolveInviteThread(user._id as Types.ObjectId, invite.thread.emailId, invite.location)
    : undefined;
  const sending: PreparedInvite['invite'] = { ...invite, thread };
  const mailbox = thread ? THREAD_MAILBOX : invite.company;

  const attachmentIds = invite.attachmentIds ?? undefined;
  let attachments;
  if (attachmentIds?.length) {
    try {
      attachments = hooks.attachmentsPreverified
        ? await loadAttachmentFiles(attachmentIds)
        : await resolveAdminAttachments(attachmentIds, actor.admin._id as Types.ObjectId);
    } catch (err) {
      console.error('[admin/register-onboarding] attachment resolution failed', err);
      throw new ServiceError(400, 'One or more attachments could not be found. Please re-attach and try again.');
    }
  }

  await hooks.beforeIrreversible?.();

  const onboardingKey = randomUUID();

  const auth = await OnboardingAuth.create({
    onboardingKey,
    user: user._id,
    ttl: invite.ttl,
    location: invite.location,
    department: invite.department,
    employmentType: invite.employmentType,
    company: invite.company,
    expirationDate,
    cc: toArray(invite.cc),
    bcc: toArray(invite.bcc),
    extraContent: invite.extraContentMarkdown ?? undefined,
    sheetConfig: invite.sheetId || undefined,
    driveConfig: invite.driveId || undefined,
    extraFields: invite.extraFields?.length ? invite.extraFields : undefined,
    title: invite.title || undefined,
    attachmentIds: attachmentIds?.length ? attachmentIds : undefined,
    ...(thread ? { threadEmail: thread.emailId, inviteMailbox: mailbox } : {}),
  });
  hooks.onCreated?.(String(auth._id));

  const invitee = `${user.firstName} ${user.lastName}`.trim();
  const inviteSubject = inviteSubjectFor(user, auth.company, invite.title, thread);
  const onboardingUrl = onboardingUrlFor(auth.company, onboardingKey);

  let sent;
  try {
    sent = await getEmailEngineByCompany(mailbox).send(
      buildInviteEmail(user, sending, inviteSubject, onboardingUrl, attachments),
      {
        onboardingAuth: auth._id as Types.ObjectId,
        user: user._id as Types.ObjectId,
        createdBy: actor.admin._id as Types.ObjectId,
        ...viaContext(meta),
      },
    );
  } catch (sendErr) {
    const rolledBack = await OnboardingAuth.deleteOne({ _id: auth._id }).then(
      () => true,
      () => false,
    );
    await recordNotification({
      type: 'invite_failed',
      severity: 'error',
      title: 'Onboarding invite could not be sent',
      message: `The invite to ${invitee} (${user.email}) failed to send, so no onboarding was created. ${(sendErr as Error).message}`,
      user: user._id as Types.ObjectId,
    });
    console.error('[admin/register-onboarding] invite send failed, rolled back', sendErr);
    throw new InviteNotSentError(rolledBack);
  }

  await notifyOnboardingRegistered(auth._id as Types.ObjectId).catch((err) =>
    console.error('[admin/register-onboarding] slack notification failed after the invite was sent', err),
  );

  await recordAudit({
    action: AuditAction.OnboardingCreated,
    actor: adminActor(actor.admin, actor.via),
    target: { type: 'onboarding', id: (auth._id as object).toString(), label: `${invitee} (${user.email})` },
    ip: actor.context?.ip,
    userAgent: actor.context?.userAgent,
    meta: { company: auth.company, location: auth.location },
  });

  if (sent?.messageId) {
    await OnboardingAuth.updateOne(
      { _id: auth._id },
      { inviteMessageId: sent.messageId, inviteSubject, ...(thread ? { inviteReferences: thread.references } : {}) },
    ).catch((err) => console.error('[admin/register-onboarding] could not store invite message id', err));
  }

  return { auth, user };
}

export async function executeOnboardingInvite(
  actor: AdminActor,
  prepared: PreparedInvite,
  meta: SendMeta = {},
  hooks: SendHooks = {},
): Promise<{ onboardingId: string; sent: boolean }> {
  const { auth } = await createInvitedOnboarding(actor, prepared, meta, hooks);
  return { onboardingId: String(auth._id), sent: true };
}

export interface PreparedReminder {
  kind: 'onboarding-reminder';
  onboardingId: string;
  recipient: { name: string; email: string };
  rendered: RenderedEmail;
}

async function loadRemindable(onboardingId: string): Promise<IOnboardingAuth> {
  if (!Types.ObjectId.isValid(onboardingId)) throw new ServiceError(400, 'Invalid onboarding id.');

  const auth = await OnboardingAuth.findById(onboardingId).populate<{ user: IUser }>('user', 'firstName lastName email');
  if (!auth) throw new ServiceError(404, 'Onboarding not found.');

  if (auth.completed) throw new ServiceError(400, 'That onboarding is already complete.');

  if (onboardingStatus(auth) === 'expired') {
    throw new ServiceError(400, 'That onboarding has expired - send a new link instead.');
  }

  return auth as unknown as IOnboardingAuth;
}

export async function prepareReminder(actor: AdminActor, input: { onboardingId: string }): Promise<PreparedReminder> {
  assertPermission(actor, Permission.ManageOnboardings);
  const auth = await loadRemindable(input.onboardingId);

  let email;
  try {
    email = buildReminderEmail(auth, ONBOARDING_LINK_PLACEHOLDER);
  } catch (err) {
    throw new ServiceError(502, (err as Error).message);
  }

  const user = auth.user as IUser;
  const prepared: PreparedReminder = {
    kind: 'onboarding-reminder',
    onboardingId: String(auth._id),
    recipient: { name: `${user.firstName} ${user.lastName}`.trim(), email: user.email },
    rendered: {
      subject: email.subject,
      text: email.buildText(auth.company),
      html: email.buildHtml(auth.company),
      to: [{ name: `${user.firstName} ${user.lastName}`, address: user.email }],
      cc: addressStrings(email.cc),
      bcc: addressStrings(email.bcc),
      inReplyTo: email.inReplyTo,
    },
  };

  return JSON.parse(JSON.stringify(prepared)) as PreparedReminder;
}

export async function sendOnboardingReminder(
  actor: AdminActor,
  prepared: PreparedReminder,
): Promise<{ id: string; sent: boolean; lastReminderAt: Date | null; reminderCount: number }> {
  assertPermission(actor, Permission.ManageOnboardings);
  const auth = await loadRemindable(prepared.onboardingId);

  try {
    await sendReminderFor(auth, new Date());
  } catch (err) {
    console.error('[admin/onboardings/:id/remind] send failed', err);
    throw new ServiceError(502, (err as Error).message || "The reminder couldn't be sent.");
  }

  const updated = await OnboardingAuth.findById(auth._id, { lastReminderAt: 1, reminderCount: 1 }).lean();

  const remindUser = auth.user as IUser | undefined;
  await recordAudit({
    action: AuditAction.OnboardingReminded,
    actor: adminActor(actor.admin, actor.via),
    target: {
      type: 'onboarding',
      id: (auth._id as object).toString(),
      label: remindUser ? remindUser.email : (auth._id as object).toString(),
    },
    ip: actor.context?.ip,
    userAgent: actor.context?.userAgent,
  });

  return {
    id: (auth._id as object).toString(),
    sent: true,
    lastReminderAt: updated?.lastReminderAt ?? null,
    reminderCount: updated?.reminderCount ?? 0,
  };
}
