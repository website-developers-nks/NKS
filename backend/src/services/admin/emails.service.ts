import { Types } from 'mongoose';
import sanitizeHtml from 'sanitize-html';
import { User, IUser } from '../../db/models/user.model';
import { OnboardingAuth, IOnboardingAuth, Company } from '../../db/models/onboarding-auth.model';
import { Permission } from '../../db/models/permission-group.model';
import {
  ScheduledEmail,
  IScheduledEmail,
  ScheduledEmailStatus,
  CombinedAddressing,
  ScheduledEmailCreatedVia,
} from '../../db/models/scheduled-email.model';
import { UserGroup } from '../../db/models/user-group.model';
import { EmailLog } from '../../db/models/email-log.model';
import { getSenderByCompany, EmailAddress } from '../../email';
import { AdminMessageEmail } from '../../email/emails/admin-message.email';
import {
  createScheduledEmail,
  createScheduledEmails,
  deliverScheduledEmail,
  deliverScheduledEmails,
  notLockedFilter,
  replyThread,
} from '../scheduled-email.service';
import { recoverMessageIds, sentMailboxAccount, MailboxAccessError, RecoveryResult } from '../email-recovery.service';
import { findOwnedAttachmentIds, MAX_ADMIN_ATTACHMENTS_PER_EMAIL } from '../admin-attachment.service';
import { AdminAttachment } from '../../db/models/admin-attachment.model';
import { AuditAction } from '../../db/models/audit-log.model';
import { adminActor, recordAudit } from '../audit-log.service';
import {
  EMAIL_PLACEHOLDERS,
  PlaceholderValues,
  checkTemplate,
  fillText,
  hasBlocks,
  hasTemplateTokens,
  placeholderValues,
  renderHtml,
  renderText,
} from '../../lib/email-placeholders';
import { EMAIL_SANITIZE_OPTIONS, renderEmailMarkdown } from '../../lib/email-markdown';
import { parseSendAt, SEND_AT_PAST_TOLERANCE_MS } from '../../lib/send-at';
import { AdminActor, ServiceError, assertPermission } from './actor';
import { groupFieldValues } from './groups.service';
import { findTemplate } from './templates.service';
import { followUpThread } from '../onboarding-thread.service';
import { afterCursorFilter, decodeCursor, encodeCursor } from './pagination';

export const MAX_BULK_EMAIL_RECIPIENTS = 300;

export const BULK_SEND_BUDGET_MS = 15_000;

const MAX_CC_PER_MEMBER = 10;

const NO_THREAD_USER_EMAIL =
  'That email was sent before replies were supported (or has not been sent yet), so it cannot be replied to. Send a separate email instead.';
const NO_THREAD_ONBOARDING =
  "That onboarding's invite predates email threading, so it can't be replied to. Send it as a separate email instead.";
const NO_THREAD_GROUP =
  'That email cannot be replied to: it was sent before replies were supported, or has not been sent yet.';

export interface SendMeta {
  via?: 'ai';
  mcpClientName?: string;
  startedAt?: number;
}

export interface EmailSendHooks {
  beforeIrreversible?: () => Promise<void>;
}

export interface EmailContentInput {
  content?: string;
  contentMarkdown?: string;
  markdown?: string;
  templateId?: string;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
  to: EmailAddress[];
  cc: string[];
  bcc: string[];
  inReplyTo?: string;
  sendAt?: string;
}

function unknownPlaceholderMessage(names: string[], allowedKeys: readonly string[] = EMAIL_PLACEHOLDERS): string {
  const listed = names.map((name) => `{{${name}}}`).join(', ');
  const allowed = allowedKeys.map((name) => `{{${name}}}`).join(', ');
  return `${listed} ${names.length === 1 ? 'is not a placeholder' : 'are not placeholders'}. Use ${allowed}.`;
}

function templateError(texts: Array<string | undefined>, allowedKeys: readonly string[] = EMAIL_PLACEHOLDERS) {
  const check = checkTemplate(texts, allowedKeys);
  if (check.syntaxError) return { error: check.syntaxError, reason: 'template_syntax' };
  if (check.unknown.length) return { error: unknownPlaceholderMessage(check.unknown, allowedKeys), reason: 'unknown_placeholder' };
  return null;
}

function fillContentHtml(html: string, values: PlaceholderValues) {
  const rendered = renderHtml(html, values);
  if (!hasBlocks(html)) return rendered;
  const repaired = sanitizeHtml(rendered.text, EMAIL_SANITIZE_OPTIONS).replace(/<p>\s*<\/p>\s*/g, '');
  return { text: repaired, missing: rendered.missing };
}

const toArray = (v: string | string[] | undefined) => (v ? (Array.isArray(v) ? v : [v]) : undefined);

function viaFields(meta: SendMeta): { createdVia?: ScheduledEmailCreatedVia; mcpClientName?: string } {
  if (meta.via !== 'ai') return {};
  return { createdVia: 'ai', mcpClientName: meta.mcpClientName };
}

function personName(user: { firstName?: string; lastName?: string; email?: string }, fallback = ''): string {
  return [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || user.email || fallback;
}

function addressOf(user: { firstName?: string; lastName?: string; email?: string }): EmailAddress {
  return { name: `${user.firstName} ${user.lastName}`, address: user.email ?? '' };
}

async function resolveContent(input: EmailContentInput): Promise<{ content?: string; contentMarkdown?: string }> {
  let markdown = input.markdown;
  if (input.content === undefined && markdown === undefined && input.templateId !== undefined) {
    markdown = (await findTemplate(input.templateId)).content;
  }
  if (input.content === undefined && typeof markdown === 'string') {
    if (!markdown.trim()) return { content: '', contentMarkdown: markdown };
    const rendered = renderEmailMarkdown(markdown);
    return { content: rendered.html, contentMarkdown: rendered.markdown };
  }
  return { content: input.content, contentMarkdown: input.contentMarkdown };
}

function scheduleFrom(input: { scheduledAt?: string; sendAt?: string }): Date | undefined {
  if (input.sendAt !== undefined && input.sendAt !== null && input.sendAt !== '') {
    const at = parseSendAt(input.sendAt);
    return at && at.getTime() > Date.now() ? at : undefined;
  }
  const { scheduledAt } = input;
  if (!scheduledAt) return undefined;
  if (Number.isNaN(Date.parse(scheduledAt))) throw new ServiceError(400, 'Invalid schedule date.');
  const when = new Date(scheduledAt);
  if (when.getTime() <= Date.now()) throw new ServiceError(400, 'The scheduled time must be in the future.');
  return when;
}

function scheduledFor(iso: string | undefined): Date | undefined {
  if (!iso) return undefined;
  const when = new Date(iso);
  if (when.getTime() < Date.now() - SEND_AT_PAST_TOLERANCE_MS) {
    throw new ServiceError(
      400,
      'The scheduled time has passed since the preview. Preview the email again with a new time.',
      'send_at_past',
    );
  }
  return when;
}

function renderMessage(
  to: EmailAddress[],
  hiddenTo: EmailAddress | undefined,
  email: { title: string; subtitle?: string; contentHtml: string; subject?: string; cc?: string[]; bcc?: string[]; inReplyTo?: string },
  when: Date | undefined,
): RenderedEmail {
  const sender = getSenderByCompany(Company.NKSR);
  const subject = email.subject || email.title;
  const message = new AdminMessageEmail(
    hiddenTo ?? (to.length === 1 ? to[0] : to),
    { title: email.title, subtitle: email.subtitle, contentHtml: email.contentHtml },
    { from: sender, subject },
  );
  return {
    subject,
    text: message.buildText(Company.NKSR),
    html: message.buildHtml(Company.NKSR),
    to: hiddenTo ? [hiddenTo] : to,
    cc: email.cc ?? [],
    bcc: hiddenTo ? [...to.map((person) => person.address), ...(email.bcc ?? [])] : email.bcc ?? [],
    inReplyTo: email.inReplyTo,
    sendAt: when?.toISOString(),
  };
}

export interface UserEmailInput extends EmailContentInput {
  userId: string;
  title?: string;
  subtitle?: string;
  cc?: string | string[];
  bcc?: string | string[];
  scheduledAt?: string;
  sendAt?: string;
  onboardingId?: string;
  replyToEmailId?: string;
  attachmentIds?: unknown;
}

export interface PreparedUserEmail {
  kind: 'user';
  userId: string;
  recipient: { name: string; email: string };
  email: {
    title: string;
    subject?: string;
    subtitle?: string;
    contentHtml: string;
    contentMarkdown?: string;
    cc?: string[];
    bcc?: string[];
    onboardingId?: string;
    inReplyTo?: string;
    references?: string[];
    replyToEmailId?: string;
    attachmentIds: string[];
    scheduledAt?: string;
  };
  rendered: RenderedEmail;
}

export interface UserEmailResult {
  id: string;
  sent: boolean;
  scheduled: boolean;
  queued: boolean;
  scheduledAt?: Date;
  error?: string;
}

const ATTACHMENTS_NOT_FOUND = 'One or more attachments could not be found. Please re-attach and try again.';

async function attachmentIdsFor(
  raw: unknown,
  adminId: Types.ObjectId,
  onEmail: Array<Types.ObjectId | string> = [],
): Promise<Types.ObjectId[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ServiceError(400, ATTACHMENTS_NOT_FOUND);
  const unique = [...new Set(raw.map(String))];
  if (unique.some((id) => !Types.ObjectId.isValid(id))) throw new ServiceError(400, ATTACHMENTS_NOT_FOUND);
  const existing = new Set(onEmail.map(String));
  const kept = unique.filter((id) => existing.has(id));
  const added = await findOwnedAttachmentIds(unique.filter((id) => !existing.has(id)), adminId);
  if (!added) throw new ServiceError(400, ATTACHMENTS_NOT_FOUND);
  if (kept.length && (await AdminAttachment.countDocuments({ _id: { $in: kept } })) !== kept.length) {
    throw new ServiceError(400, ATTACHMENTS_NOT_FOUND);
  }
  if (unique.length > MAX_ADMIN_ATTACHMENTS_PER_EMAIL) {
    throw new ServiceError(400, `Attach at most ${MAX_ADMIN_ATTACHMENTS_PER_EMAIL} files.`);
  }
  return unique.map((id) => new Types.ObjectId(id));
}

export async function prepareUserEmail(
  actor: AdminActor,
  input: UserEmailInput,
  options: { attachmentsOnEmail?: Types.ObjectId[] } = {},
): Promise<PreparedUserEmail> {
  assertPermission(actor, Permission.EmailUsers);
  const { userId: id, title, subtitle, cc, bcc, onboardingId, replyToEmailId, attachmentIds } = input;

  if (!Types.ObjectId.isValid(id)) throw new ServiceError(400, 'Invalid user id.');

  const { content, contentMarkdown } = await resolveContent(input);

  if (!title || !title.trim()) throw new ServiceError(400, 'A title is required.');
  if (!content || !content.trim()) throw new ServiceError(400, 'A message is required.');

  const invalidTemplate = templateError([title, subtitle, content, contentMarkdown]);
  if (invalidTemplate) throw new ServiceError(400, invalidTemplate.error, invalidTemplate.reason);

  const when = scheduleFrom(input);

  const user = await User.findById(id);
  if (!user) throw new ServiceError(404, 'User not found.');

  if (onboardingId && replyToEmailId) {
    throw new ServiceError(400, 'Reply in either an onboarding thread or an earlier email, not both.');
  }

  const attachments = await attachmentIdsFor(attachmentIds, actor.admin._id as Types.ObjectId, options.attachmentsOnEmail);

  let emailThread: ReturnType<typeof replyThread> = null;
  let replyTo: Types.ObjectId | undefined;
  if (replyToEmailId) {
    if (!Types.ObjectId.isValid(replyToEmailId)) throw new ServiceError(400, 'Invalid email to reply to.');
    const parent = await ScheduledEmail.findOne({
      _id: replyToEmailId,
      $or: [{ user: user._id }, { recipients: user._id }],
    }).lean();
    if (!parent) throw new ServiceError(404, 'That email was not sent to this user.');
    emailThread = parent.status === ScheduledEmailStatus.Sent ? replyThread(parent) : null;
    if (!emailThread) throw new ServiceError(409, NO_THREAD_USER_EMAIL, 'no_thread');
    replyTo = parent._id as Types.ObjectId;
  }

  let thread: { auth: IOnboardingAuth; subject: string } | undefined;

  if (onboardingId) {
    if (!Types.ObjectId.isValid(onboardingId)) throw new ServiceError(400, 'Invalid onboarding.');

    const auth = await OnboardingAuth.findById(onboardingId);
    if (!auth || String(auth.user) !== String(user._id)) {
      throw new ServiceError(404, 'That onboarding does not belong to this user.');
    }

    if (!auth.inviteMessageId) throw new ServiceError(409, NO_THREAD_ONBOARDING, 'no_thread');

    const base = auth.inviteSubject || title.trim();
    thread = { auth, subject: /^re:/i.test(base) ? base : `Re: ${base}` };
  }

  const values = placeholderValues(user);

  const email: PreparedUserEmail['email'] = {
    title: fillText(title.trim(), values),
    subject: thread?.subject ?? emailThread?.subject,
    subtitle: subtitle?.trim() ? fillText(subtitle.trim(), values) : undefined,
    contentHtml: fillContentHtml(sanitizeHtml(content, EMAIL_SANITIZE_OPTIONS), values).text,
    contentMarkdown: contentMarkdown ? fillText(contentMarkdown, values) : contentMarkdown,
    cc: toArray(cc),
    bcc: toArray(bcc),
    onboardingId: thread ? String(thread.auth._id) : undefined,
    inReplyTo: thread?.auth.inviteMessageId ?? emailThread?.inReplyTo,
    references: thread?.auth.inviteMessageId ? followUpThread(thread.auth).references : emailThread?.references,
    replyToEmailId: replyTo ? String(replyTo) : undefined,
    attachmentIds: attachments.map(String),
    scheduledAt: when?.toISOString(),
  };

  return {
    kind: 'user',
    userId: String(user._id),
    recipient: { name: personName(user), email: user.email },
    email,
    rendered: renderMessage([addressOf(user)], undefined, email, when),
  };
}

async function recheckUserThread(prepared: PreparedUserEmail) {
  const email = prepared.email;
  const user = await User.findById(prepared.userId, { _id: 1, email: 1 }).lean();
  if (!user) throw new ServiceError(404, 'User not found.');

  if (email.replyToEmailId) {
    const parent = await ScheduledEmail.findOne({
      _id: email.replyToEmailId,
      $or: [{ user: user._id }, { recipients: user._id }],
    }).lean();
    if (!parent) throw new ServiceError(404, 'That email was not sent to this user.');
    if (parent.status !== ScheduledEmailStatus.Sent || !replyThread(parent)) {
      throw new ServiceError(409, NO_THREAD_USER_EMAIL, 'no_thread');
    }
  }

  if (email.onboardingId) {
    const auth = await OnboardingAuth.findById(email.onboardingId, { user: 1, inviteMessageId: 1 }).lean();
    if (!auth || String(auth.user) !== String(user._id)) {
      throw new ServiceError(404, 'That onboarding does not belong to this user.');
    }
    if (!auth.inviteMessageId) throw new ServiceError(409, NO_THREAD_ONBOARDING, 'no_thread');
  }

  return user;
}

export async function executeUserEmail(
  actor: AdminActor,
  prepared: PreparedUserEmail,
  meta: SendMeta = {},
  hooks: EmailSendHooks = {},
): Promise<UserEmailResult> {
  assertPermission(actor, Permission.EmailUsers);
  const email = prepared.email;

  const user = await recheckUserThread(prepared);

  const when = scheduledFor(email.scheduledAt);

  await hooks.beforeIrreversible?.();

  const record = await createScheduledEmail({
    userId: user._id as Types.ObjectId,
    title: email.title,
    subject: email.subject,
    subtitle: email.subtitle,
    contentHtml: email.contentHtml,
    contentMarkdown: email.contentMarkdown,
    cc: email.cc,
    bcc: email.bcc,
    onboardingAuth: email.onboardingId ? new Types.ObjectId(email.onboardingId) : undefined,
    inReplyTo: email.inReplyTo,
    references: email.references,
    replyTo: email.replyToEmailId ? new Types.ObjectId(email.replyToEmailId) : undefined,
    attachments: email.attachmentIds.map((attachmentId) => new Types.ObjectId(attachmentId)),
    scheduledAt: when,
    createdBy: actor.admin._id as Types.ObjectId,
    ...viaFields(meta),
  });

  const id = (record._id as object).toString();

  if (when) return { id, sent: false, scheduled: true, queued: false, scheduledAt: record.scheduledAt };

  const outcome = await deliverScheduledEmail(record);

  if (outcome === 'failed') {
    const saved = await ScheduledEmail.findById(record._id);
    return { id, sent: false, scheduled: false, queued: false, error: saved?.lastError || "The email couldn't be sent." };
  }

  return { id, sent: outcome === 'sent', scheduled: false, queued: outcome === 'skipped' };
}

export interface ComposeInput {
  title: string;
  subtitle?: string;
  contentHtml: string;
  contentMarkdown?: string;
  cc?: string[];
  bcc?: string[];
  when?: Date;
}

export type ComposeResult = { input: ComposeInput } | { error: string; reason?: string };

export function parseCompose(
  body: Record<string, unknown>,
  personalized: boolean,
  allowedKeys: readonly string[] = EMAIL_PLACEHOLDERS,
): ComposeResult {
  const { title, subtitle, content, contentMarkdown, cc, bcc, scheduledAt } = body as {
    title?: string;
    subtitle?: string;
    content?: string;
    contentMarkdown?: string;
    cc?: string | string[];
    bcc?: string | string[];
    scheduledAt?: string;
  };

  if (!title || typeof title !== 'string' || !title.trim()) return { error: 'A title is required.' };
  if (!content || typeof content !== 'string' || !content.trim()) return { error: 'A message is required.' };

  if (!personalized && hasTemplateTokens(title, subtitle, content, contentMarkdown)) {
    return {
      error: 'Placeholders like {{firstName}} only work when each member gets a separate email.',
      reason: 'placeholder_in_combined',
    };
  }

  const invalidTemplate = templateError([title, subtitle, content, contentMarkdown], allowedKeys);
  if (invalidTemplate) return invalidTemplate;

  let when: Date | undefined;
  if (scheduledAt) {
    if (Number.isNaN(Date.parse(scheduledAt))) return { error: 'Invalid schedule date.' };
    when = new Date(scheduledAt);
    if (when.getTime() <= Date.now()) return { error: 'The scheduled time must be in the future.' };
  }

  return {
    input: {
      title: title.trim(),
      subtitle: subtitle?.trim() || undefined,
      contentHtml: sanitizeHtml(content, EMAIL_SANITIZE_OPTIONS),
      contentMarkdown,
      cc: toArray(cc),
      bcc: toArray(bcc),
      when,
    },
  };
}

type Recipient = { _id: unknown; firstName?: string; lastName?: string; email?: string };

function mergeCc(common: string[] | undefined, extra: string[] | undefined, recipient?: string): string[] | undefined {
  const seen = new Set<string>();
  const own = recipient?.toLowerCase();
  const merged = [...(common ?? []), ...(extra ?? [])].filter((address) => {
    const key = address.trim().toLowerCase();
    if (!key || key === own || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return merged.length ? merged : undefined;
}

type ThreadInfo = { inReplyTo: string; references: string[]; subject: string; replyTo: Types.ObjectId };

export interface SeparateSendOptions {
  userGroup?: Types.ObjectId;
  memberCc?: Map<string, string[]>;
  attachments?: Types.ObjectId[];
  memberAttachments?: Map<string, Types.ObjectId[]>;
  threads?: Map<string, ThreadInfo>;
  fieldValues?: Map<string, Record<string, string>>;
  createdVia?: ScheduledEmailCreatedVia;
  mcpClientName?: string;
}

function recipientValues(user: Recipient, options: SeparateSendOptions): PlaceholderValues {
  return { ...(options.fieldValues?.get(String(user._id)) ?? {}), ...placeholderValues(user) };
}

function missingFieldValues(users: Recipient[], input: ComposeInput, options: SeparateSendOptions, labels: Map<string, string>) {
  const report: Array<{ id: string; name: string; fields: string[] }> = [];
  for (const user of users) {
    const values = recipientValues(user, options);
    const missing = new Set<string>([
      ...renderText(input.title, values).missing,
      ...(input.subtitle ? renderText(input.subtitle, values).missing : []),
      ...renderHtml(input.contentHtml, values).missing,
    ]);
    const fields = [...missing].filter((key) => labels.has(key)).map((key) => labels.get(key)!);
    if (fields.length) {
      report.push({
        id: String(user._id),
        name: [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || user.email || String(user._id),
        fields,
      });
    }
  }
  return report;
}

function missingValuesMessage(report: Array<{ name: string; fields: string[] }>): string {
  const shown = report.slice(0, 5).map((entry) => `${entry.name} (${entry.fields.join(', ')})`);
  const rest = report.length - shown.length;
  return `${report.length === 1 ? 'One person is' : `${report.length} people are`} missing details this email needs: ${shown.join('; ')}${rest ? `; and ${rest} more` : ''}. Fill them in on the group's Details tab, or put that text inside {{#if …}}…{{else}}…{{/if}} so it is skipped when empty.`;
}

function renderSeparate(user: Recipient, input: ComposeInput, options: SeparateSendOptions) {
  const values = recipientValues(user, options);
  const key = String(user._id);
  const thread = options.threads?.get(key);
  return {
    title: fillText(input.title, values),
    subject: thread?.subject,
    subtitle: input.subtitle ? fillText(input.subtitle, values) : undefined,
    contentHtml: fillContentHtml(input.contentHtml, values).text,
    contentMarkdown: input.contentMarkdown ? fillText(input.contentMarkdown, values) : input.contentMarkdown,
    cc: mergeCc(input.cc, options.memberCc?.get(key), user.email),
    bcc: input.bcc,
    inReplyTo: thread?.inReplyTo,
    references: thread?.references,
    replyTo: thread?.replyTo,
  };
}

export async function sendSeparately(
  users: Recipient[],
  input: ComposeInput,
  adminId: Types.ObjectId,
  startedAt: number,
  options: SeparateSendOptions = {},
) {
  const batchId = new Types.ObjectId();

  const records = await createScheduledEmails(users.map((user) => {
    const key = String(user._id);
    return {
      userId: user._id as Types.ObjectId,
      ...renderSeparate(user, input, options),
      attachments: [...(options.attachments ?? []), ...(options.memberAttachments?.get(key) ?? [])],
      scheduledAt: input.when,
      batchId,
      batchTitle: input.title,
      batchTemplate: {
        subtitle: input.subtitle,
        contentMarkdown: input.contentMarkdown,
        cc: input.cc,
        attachments: options.attachments?.length ? options.attachments : undefined,
      },
      userGroup: options.userGroup,
      createdBy: adminId,
      createdVia: options.createdVia,
      mcpClientName: options.mcpClientName,
    };
  }));

  if (input.when) {
    return { batchId: batchId.toString(), total: records.length, scheduled: true as const, scheduledAt: input.when };
  }

  const result = await deliverScheduledEmails(records, startedAt + BULK_SEND_BUDGET_MS);
  const failed = await ScheduledEmail.countDocuments({ batchId, status: ScheduledEmailStatus.Failed });

  return {
    batchId: batchId.toString(),
    total: records.length,
    scheduled: false as const,
    sent: result.sent,
    failed,
    queued: records.length - result.sent - failed,
  };
}

async function parseGroupAttachments(
  common: unknown,
  perMemberRaw: unknown,
  memberIds: Set<string>,
  adminId: Types.ObjectId,
): Promise<{ error: string; status: number } | { common: Types.ObjectId[]; perMember: Map<string, Types.ObjectId[]> }> {
  const commonIds = await findOwnedAttachmentIds(common, adminId);
  if (!commonIds) return { error: 'One or more attachments could not be found. Please re-attach and try again.', status: 400 };

  const perMember = new Map<string, Types.ObjectId[]>();
  if (perMemberRaw !== undefined && perMemberRaw !== null) {
    if (typeof perMemberRaw !== 'object' || Array.isArray(perMemberRaw)) {
      return { error: 'memberAttachments must map members to their files.', status: 400 };
    }
    for (const [memberId, ids] of Object.entries(perMemberRaw as Record<string, unknown>)) {
      if (!memberIds.has(memberId)) return { error: 'Files were attached for someone who is not in this group.', status: 400 };
      const owned = await findOwnedAttachmentIds(ids, adminId);
      if (!owned) return { error: 'One or more attachments could not be found. Please re-attach and try again.', status: 400 };
      if (owned.length) perMember.set(memberId, owned);
    }
  }

  const tooMany = commonIds.length > MAX_ADMIN_ATTACHMENTS_PER_EMAIL ||
    [...perMember.values()].some((ids) => commonIds.length + ids.length > MAX_ADMIN_ATTACHMENTS_PER_EMAIL);
  if (tooMany) return { error: `Each email can have at most ${MAX_ADMIN_ATTACHMENTS_PER_EMAIL} attachments.`, status: 400 };

  return { common: commonIds, perMember };
}

async function findGroupReplyParent(groupId: Types.ObjectId, replyToId: string) {
  if (!Types.ObjectId.isValid(replyToId)) return null;
  const sent = { userGroup: groupId, status: ScheduledEmailStatus.Sent, messageId: { $exists: true } };

  const batch = await ScheduledEmail.find({ ...sent, batchId: replyToId }).lean();
  if (batch.length) return { kind: 'separate' as const, parents: batch, recipientIds: new Set<string>() };

  const combined = await ScheduledEmail.findOne({ ...sent, _id: replyToId, recipients: { $exists: true } }).lean();
  if (combined) {
    return {
      kind: 'combined' as const,
      parents: [combined],
      recipientIds: new Set((combined.recipients ?? []).map(String)),
    };
  }
  return null;
}

function parseMemberCc(
  raw: unknown,
  memberIds: Set<string>,
): { error: string } | { entries: Map<string, string[]> } {
  const entries = new Map<string, string[]>();
  if (raw === undefined || raw === null) return { entries };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'memberCc must map members to the people to CC.' };

  for (const [memberId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!memberIds.has(memberId)) return { error: 'A CC was picked for someone who is not in this group.' };
    if (!Array.isArray(value)) return { error: 'memberCc must map members to the people to CC.' };
    const ids = [...new Set(value.map(String))];
    if (ids.some((id) => !Types.ObjectId.isValid(id))) return { error: 'Invalid user id in CC.' };
    if (ids.length > MAX_CC_PER_MEMBER) return { error: `Pick at most ${MAX_CC_PER_MEMBER} people to CC for each member.` };
    if (ids.length) entries.set(memberId, ids);
  }

  return { entries };
}

function onlyMembersFilter(raw: unknown, groupMembers: Set<string>): Set<string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || !raw.length) {
    throw new ServiceError(400, 'onlyMembers must list at least one member of the group.', 'invalid_only_members');
  }
  const ids = [...new Set(raw.map(String))];
  if (ids.some((id) => !Types.ObjectId.isValid(id))) throw new ServiceError(400, 'Invalid user id.');
  const outside = ids.filter((id) => !groupMembers.has(id));
  if (outside.length) {
    throw new ServiceError(400, 'Some of those people are not in this group.', 'not_members', { userIds: outside });
  }
  return new Set(ids);
}

export interface GroupEmailInput extends EmailContentInput {
  groupId: string;
  mode?: string;
  addressing?: string;
  title?: string;
  subtitle?: string;
  cc?: string | string[];
  bcc?: string | string[];
  scheduledAt?: string;
  sendAt?: string;
  memberCc?: unknown;
  attachmentIds?: unknown;
  memberAttachments?: unknown;
  replyToId?: string;
  onlyMembers?: string[];
}

export interface PreparedThread {
  inReplyTo: string;
  references: string[];
  subject: string;
  replyToId: string;
}

export interface PreparedGroupRecipient {
  userId: string;
  name: string;
  email: string;
  cc: string[];
}

export interface PreparedGroupDelivery {
  userId: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  memberCc: string[];
  attachmentIds: string[];
  fieldValues: Record<string, string>;
  thread?: PreparedThread;
}

export interface PreparedGroupEmail {
  kind: 'group';
  groupId: string;
  groupName: string;
  mode: 'separate' | 'combined';
  addressing?: CombinedAddressing;
  compose: {
    title: string;
    subtitle?: string;
    contentHtml: string;
    contentMarkdown?: string;
    cc?: string[];
    bcc?: string[];
    scheduledAt?: string;
  };
  attachmentIds: string[];
  replyToId?: string;
  onlyMembers?: boolean;
  skippedMembers?: string[];
  combinedThread?: PreparedThread;
  threaded?: number;
  unthreaded?: number;
  recipients: PreparedGroupRecipient[];
  delivery: PreparedGroupDelivery[];
  sample: RenderedEmail;
}

export interface GroupEmailResult {
  mode: 'separate' | 'combined';
  batchId?: string;
  id?: string;
  total: number;
  scheduled: boolean;
  scheduledAt?: Date;
  sentNow: number;
  queued: number;
  failed: number;
  threaded?: number;
  unthreaded?: number;
  error?: string;
}

function toThread(thread: ThreadInfo): PreparedThread {
  return { inReplyTo: thread.inReplyTo, references: thread.references, subject: thread.subject, replyToId: String(thread.replyTo) };
}

function fromThread(thread: PreparedThread): ThreadInfo {
  return { inReplyTo: thread.inReplyTo, references: thread.references, subject: thread.subject, replyTo: new Types.ObjectId(thread.replyToId) };
}

export async function prepareGroupEmail(actor: AdminActor, input: GroupEmailInput): Promise<PreparedGroupEmail> {
  assertPermission(actor, Permission.EmailUsers);
  const { groupId: id, mode, addressing, memberCc, attachmentIds, memberAttachments, replyToId } = input;

  if (!Types.ObjectId.isValid(id)) throw new ServiceError(400, 'Invalid group id.');

  if (mode !== 'combined' && mode !== 'separate') {
    throw new ServiceError(400, 'Choose whether to send one combined email or separate emails.');
  }

  if (mode === 'combined' && addressing !== undefined && addressing !== CombinedAddressing.To && addressing !== CombinedAddressing.Bcc) {
    throw new ServiceError(400, 'Invalid addressing option.');
  }

  const group = await UserGroup.findById(id);
  if (!group) throw new ServiceError(404, 'Group not found.');

  const { content, contentMarkdown } = await resolveContent(input);
  const fieldLabels = new Map(group.fields.map((field) => [field.key, field.label]));
  const parsed = parseCompose(
    { title: input.title, subtitle: input.subtitle, content, contentMarkdown, cc: input.cc, bcc: input.bcc, scheduledAt: input.scheduledAt },
    mode === 'separate',
    [...EMAIL_PLACEHOLDERS, ...fieldLabels.keys()],
  );
  if ('error' in parsed) throw new ServiceError(400, parsed.error, parsed.reason);
  if (input.sendAt !== undefined && input.sendAt !== null && input.sendAt !== '') {
    parsed.input.when = scheduleFrom({ sendAt: input.sendAt });
  }

  const only = onlyMembersFilter(input.onlyMembers, new Set(group.members.map(String)));

  const allMembers = await User.find({ _id: { $in: group.members } }, { firstName: 1, lastName: 1, email: 1 })
    .sort({ firstName: 1, lastName: 1 })
    .collation({ locale: 'en' })
    .lean();
  const members = only ? allMembers.filter((member) => only.has(String(member._id))) : allMembers;
  const found = new Set(allMembers.map((member) => String(member._id)));
  const skippedMembers = only ? [...only].filter((memberId) => !found.has(memberId)) : [];

  if (!members.length) throw new ServiceError(400, 'This group has no members yet.');

  if (members.length > MAX_BULK_EMAIL_RECIPIENTS) {
    throw new ServiceError(400, `A group email can go to at most ${MAX_BULK_EMAIL_RECIPIENTS} people at once.`);
  }

  const adminId = actor.admin._id as Types.ObjectId;
  const groupId = group._id as Types.ObjectId;

  const ccPicks = parseMemberCc(memberCc, new Set(members.map((member) => String(member._id))));
  if ('error' in ccPicks) throw new ServiceError(400, ccPicks.error);
  if (mode === 'combined' && ccPicks.entries.size) {
    throw new ServiceError(400, 'A different CC for each member only works when each member gets a separate email.');
  }

  const memberIds = new Set(members.map((member) => String(member._id)));
  const files = await parseGroupAttachments(attachmentIds, memberAttachments, memberIds, adminId);
  if ('error' in files) throw new ServiceError(files.status, files.error);
  if (mode === 'combined' && files.perMember.size) {
    throw new ServiceError(400, 'Different files for each member only work when each member gets a separate email.');
  }

  const reply = replyToId ? await findGroupReplyParent(groupId, replyToId) : null;
  if (replyToId && !reply) throw new ServiceError(409, NO_THREAD_GROUP, 'no_thread');
  if (reply && mode === 'combined' && reply.kind !== 'combined') {
    throw new ServiceError(400, 'Separate emails can only be replied to with separate emails.');
  }

  const compose = parsed.input;
  const base = {
    kind: 'group' as const,
    groupId: String(groupId),
    groupName: group.name,
    compose: {
      title: compose.title,
      subtitle: compose.subtitle,
      contentHtml: compose.contentHtml,
      contentMarkdown: compose.contentMarkdown,
      cc: compose.cc,
      bcc: compose.bcc,
      scheduledAt: compose.when?.toISOString(),
    },
    attachmentIds: files.common.map(String),
    replyToId: reply ? replyToId : undefined,
    onlyMembers: only ? true : undefined,
    skippedMembers: only ? skippedMembers : undefined,
  };

  if (mode === 'separate') {
    const ccUserIds = [...new Set([...ccPicks.entries.values()].flat())];
    const ccUsers = ccUserIds.length
      ? await User.find({ _id: { $in: ccUserIds } }, { email: 1 }).lean()
      : [];
    if (ccUsers.length !== ccUserIds.length) {
      throw new ServiceError(404, 'Some of the people picked for CC no longer exist. Reload the page and try again.');
    }
    const emailById = new Map(ccUsers.map((user) => [String(user._id), user.email]));
    const ccByMember = new Map(
      [...ccPicks.entries].map(([memberId, ids]) => [memberId, ids.map((ccId) => emailById.get(ccId)!)]),
    );

    const threads = new Map<string, ThreadInfo>();
    if (reply) {
      for (const member of members) {
        const key = String(member._id);
        const parent = reply.kind === 'combined'
          ? (reply.recipientIds.has(key) ? reply.parents[0] : undefined)
          : reply.parents.find((record) => String(record.user) === key);
        const thread = parent ? replyThread(parent) : null;
        if (parent && thread) threads.set(key, { ...thread, replyTo: parent._id as Types.ObjectId });
      }
    }

    const options: SeparateSendOptions = {
      userGroup: groupId,
      memberCc: ccByMember,
      attachments: files.common,
      memberAttachments: files.perMember,
      threads,
      fieldValues: new Map(members.map((member) => [String(member._id), groupFieldValues(group, String(member._id))])),
    };
    const missing = missingFieldValues(members, compose, options, fieldLabels);
    if (missing.length) {
      throw new ServiceError(400, missingValuesMessage(missing), 'missing_values', { missing });
    }

    const first = renderSeparate(members[0], compose, options);

    return {
      ...base,
      mode: 'separate',
      threaded: reply ? threads.size : undefined,
      unthreaded: reply ? members.length - threads.size : undefined,
      recipients: members.map((member) => ({
        userId: String(member._id),
        name: personName(member, String(member._id)),
        email: member.email,
        cc: mergeCc(compose.cc, ccByMember.get(String(member._id)), member.email) ?? [],
      })),
      delivery: members.map((member) => {
        const key = String(member._id);
        const thread = threads.get(key);
        return {
          userId: key,
          firstName: member.firstName,
          lastName: member.lastName,
          email: member.email,
          memberCc: ccByMember.get(key) ?? [],
          attachmentIds: (files.perMember.get(key) ?? []).map(String),
          fieldValues: options.fieldValues!.get(key) ?? {},
          thread: thread ? toThread(thread) : undefined,
        };
      }),
      sample: renderMessage([addressOf(members[0])], undefined, first, compose.when),
    };
  }

  const combinedThread = reply ? replyThread(reply.parents[0]) : null;
  const resolvedAddressing = addressing === CombinedAddressing.Bcc ? CombinedAddressing.Bcc : CombinedAddressing.To;
  const people = members.map(addressOf);

  return {
    ...base,
    mode: 'combined',
    addressing: resolvedAddressing,
    combinedThread: reply && combinedThread
      ? { ...combinedThread, replyToId: String(reply.parents[0]._id) }
      : undefined,
    recipients: members.map((member) => ({
      userId: String(member._id),
      name: personName(member, String(member._id)),
      email: member.email,
      cc: compose.cc ?? [],
    })),
    delivery: members.map((member) => ({
      userId: String(member._id),
      firstName: member.firstName,
      lastName: member.lastName,
      email: member.email,
      memberCc: [],
      attachmentIds: [],
      fieldValues: {},
    })),
    sample: renderMessage(
      people,
      resolvedAddressing === CombinedAddressing.Bcc ? getSenderByCompany(Company.NKSR) : undefined,
      { ...compose, subject: combinedThread?.subject, inReplyTo: combinedThread?.inReplyTo },
      compose.when,
    ),
  };
}

export async function executeGroupEmail(
  actor: AdminActor,
  prepared: PreparedGroupEmail,
  meta: SendMeta = {},
  hooks: EmailSendHooks = {},
): Promise<GroupEmailResult> {
  assertPermission(actor, Permission.EmailUsers);
  const startedAt = meta.startedAt ?? Date.now();

  const group = await UserGroup.findById(prepared.groupId, { members: 1 }).lean();
  if (!group) throw new ServiceError(404, 'Group not found.');

  const memberSet = new Set((group.members ?? []).map(String));
  const ids = prepared.recipients.map((recipient) => recipient.userId);
  const existing = new Set((await User.find({ _id: { $in: ids } }, { _id: 1 }).lean()).map((user) => String(user._id)));
  const removed = prepared.recipients.filter((recipient) => !memberSet.has(recipient.userId) || !existing.has(recipient.userId));
  if (removed.length) {
    const names = removed.map((recipient) => recipient.name);
    throw new ServiceError(
      409,
      `Some recipients are no longer in this group: ${names.join(', ')}. Preview the email again to get an up-to-date list.`,
      'recipients_changed',
      { removed: names },
    );
  }
  if (!prepared.onlyMembers) {
    const planned = new Set(ids);
    const newcomers = await User.find(
      { _id: { $in: [...memberSet].filter((memberId) => !planned.has(memberId) && Types.ObjectId.isValid(memberId)) } },
      { firstName: 1, lastName: 1, email: 1 },
    ).lean();
    if (newcomers.length) {
      const names = newcomers.map((user) => personName(user, String(user._id)));
      throw new ServiceError(
        409,
        `Some people joined this group after the preview: ${names.join(', ')}. Preview the email again to get an up-to-date list.`,
        'recipients_changed',
        { added: names },
      );
    }
  }

  const groupId = new Types.ObjectId(prepared.groupId);
  if (prepared.replyToId && !(await findGroupReplyParent(groupId, prepared.replyToId))) {
    throw new ServiceError(409, NO_THREAD_GROUP, 'no_thread');
  }

  const adminId = actor.admin._id as Types.ObjectId;
  const compose = prepared.compose;
  const when = scheduledFor(compose.scheduledAt);
  const attachments = prepared.attachmentIds.map((attachmentId) => new Types.ObjectId(attachmentId));
  const via = viaFields(meta);

  await hooks.beforeIrreversible?.();

  if (prepared.mode === 'separate') {
    const users: Recipient[] = prepared.delivery.map((entry) => ({
      _id: new Types.ObjectId(entry.userId),
      firstName: entry.firstName,
      lastName: entry.lastName,
      email: entry.email,
    }));
    const options: SeparateSendOptions = {
      userGroup: groupId,
      memberCc: new Map(prepared.delivery.filter((entry) => entry.memberCc.length).map((entry) => [entry.userId, entry.memberCc])),
      attachments,
      memberAttachments: new Map(
        prepared.delivery
          .filter((entry) => entry.attachmentIds.length)
          .map((entry) => [entry.userId, entry.attachmentIds.map((attachmentId) => new Types.ObjectId(attachmentId))]),
      ),
      threads: new Map(
        prepared.delivery
          .filter((entry): entry is PreparedGroupDelivery & { thread: PreparedThread } => !!entry.thread)
          .map((entry) => [entry.userId, fromThread(entry.thread)]),
      ),
      fieldValues: new Map(prepared.delivery.map((entry) => [entry.userId, entry.fieldValues])),
      ...via,
    };

    const result = await sendSeparately(users, { ...compose, when }, adminId, startedAt, options);
    const replyCounts = prepared.replyToId ? { threaded: prepared.threaded ?? 0, unthreaded: prepared.unthreaded ?? 0 } : {};
    if (result.scheduled) {
      return {
        mode: 'separate',
        batchId: result.batchId,
        total: result.total,
        scheduled: true,
        scheduledAt: result.scheduledAt,
        sentNow: 0,
        queued: 0,
        failed: 0,
        ...replyCounts,
      };
    }
    return {
      mode: 'separate',
      batchId: result.batchId,
      total: result.total,
      scheduled: false,
      sentNow: result.sent,
      queued: result.queued,
      failed: result.failed,
      ...replyCounts,
    };
  }

  const thread = prepared.combinedThread;
  const record = await createScheduledEmail({
    recipients: prepared.recipients.map((recipient) => new Types.ObjectId(recipient.userId)),
    addressing: prepared.addressing === CombinedAddressing.Bcc ? CombinedAddressing.Bcc : CombinedAddressing.To,
    userGroup: groupId,
    title: compose.title,
    subtitle: compose.subtitle,
    contentHtml: compose.contentHtml,
    contentMarkdown: compose.contentMarkdown,
    cc: compose.cc,
    bcc: compose.bcc,
    subject: thread?.subject,
    inReplyTo: thread?.inReplyTo,
    references: thread?.references,
    replyTo: thread ? new Types.ObjectId(thread.replyToId) : undefined,
    attachments,
    scheduledAt: when,
    createdBy: adminId,
    ...via,
  });

  const recordId = (record._id as object).toString();
  const total = prepared.recipients.length;

  if (when) {
    return { mode: 'combined', id: recordId, total, scheduled: true, scheduledAt: record.scheduledAt, sentNow: 0, queued: 0, failed: 0 };
  }

  const outcome = await deliverScheduledEmail(record);
  if (outcome === 'failed') {
    const saved = await ScheduledEmail.findById(record._id);
    return {
      mode: 'combined',
      id: recordId,
      total,
      scheduled: false,
      sentNow: 0,
      queued: 0,
      failed: 1,
      error: saved?.lastError || "The email couldn't be sent.",
    };
  }

  return {
    mode: 'combined',
    id: recordId,
    total,
    scheduled: false,
    sentNow: outcome === 'sent' ? 1 : 0,
    queued: outcome === 'skipped' ? 1 : 0,
    failed: 0,
  };
}

function assertObjectId(...ids: string[]) {
  if (ids.some((value) => !Types.ObjectId.isValid(value))) throw new ServiceError(400, 'Invalid id.');
}

export async function listEmailsForUser(actor: AdminActor, userId: string) {
  assertPermission(actor, Permission.EmailUsers);
  if (!Types.ObjectId.isValid(userId)) throw new ServiceError(400, 'Invalid user id.');

  const emails = await ScheduledEmail.find({ $or: [{ user: userId }, { recipients: userId }] })
    .sort({ scheduledAt: -1 })
    .limit(100)
    .lean();

  return emails.map((email) => ({
    id: email._id.toString(),
    title: email.title,
    subject: email.subject ?? null,
    status: email.status,
    scheduledAt: email.scheduledAt,
    sentAt: email.sentAt ?? null,
    cancelledAt: email.cancelledAt ?? null,
    cc: email.cc ?? [],
    bcc: email.bcc ?? [],
    threaded: !!email.onboardingAuth,
    batchId: email.batchId ? email.batchId.toString() : null,
    combined: Array.isArray(email.recipients),
    recipientCount: Array.isArray(email.recipients) ? email.recipients.length : 1,
    attachmentCount: email.attachments?.length ?? 0,
    isReply: !!email.replyTo,
    attempts: email.attempts ?? 0,
    lastError: email.lastError ?? null,
    createdAt: email.createdAt,
  }));
}

export async function getEmailForUser(actor: AdminActor, userId: string, emailId: string) {
  assertPermission(actor, Permission.EmailUsers);
  assertObjectId(userId, emailId);

  const email = await ScheduledEmail.findOne({ _id: emailId, $or: [{ user: userId }, { recipients: userId }] })
    .populate<{ user: IUser }>('user', 'firstName lastName email')
    .populate<{ recipients: IUser[] }>('recipients', 'firstName lastName email')
    .populate<{ attachments: Array<{ originalName: string; sizeBytes: number }> }>('attachments', 'originalName sizeBytes')
    .populate<{ replyTo: { title: string; subject?: string } }>('replyTo', 'title subject')
    .populate<{ createdBy: IUser }>('createdBy', 'firstName lastName email')
    .populate<{ cancelledBy: IUser }>('cancelledBy', 'firstName lastName email')
    .populate<{ onboardingAuth: IOnboardingAuth }>('onboardingAuth', 'company location inviteSubject')
    .lean();

  if (!email) throw new ServiceError(404, 'Email not found.');

  const person = (value: unknown) => {
    const u = value as IUser | undefined;
    if (!u?.email) return null;
    return { name: `${u.firstName} ${u.lastName}`.trim(), email: u.email };
  };

  const thread = email.onboardingAuth as IOnboardingAuth | undefined;

  const lastLog = await EmailLog.findOne(
    { scheduledEmail: email._id },
    { status: 1, accepted: 1, rejected: 1, smtpResponse: 1, error: 1, durationMs: 1, createdAt: 1 },
  )
    .sort({ createdAt: -1 })
    .lean();

  let batch: { id: string; total: number; pending: number } | null = null;
  if (email.batchId) {
    const [total, pending] = await Promise.all([
      ScheduledEmail.countDocuments({ batchId: email.batchId }),
      ScheduledEmail.countDocuments({ batchId: email.batchId, status: ScheduledEmailStatus.Pending }),
    ]);
    batch = { id: email.batchId.toString(), total, pending };
  }

  return {
    id: email._id.toString(),
    title: email.title,
    subject: email.subject ?? email.title,
    subtitle: email.subtitle ?? null,
    contentHtml: email.contentHtml,
    contentMarkdown: email.contentMarkdown ?? null,
    status: email.status,
    to: person(email.user),
    combined: Array.isArray(email.recipients),
    addressing: email.addressing ?? null,
    attachments: (email.attachments ?? []).map((file) => ({ name: file.originalName, sizeBytes: file.sizeBytes })),
    replyTo: email.replyTo ? { subject: email.replyTo.subject || email.replyTo.title } : null,
    delivery: lastLog
      ? {
          status: lastLog.status,
          accepted: lastLog.accepted,
          rejected: lastLog.rejected,
          serverResponse: lastLog.smtpResponse ?? null,
          error: lastLog.error ?? null,
          at: lastLog.createdAt,
        }
      : null,
    recipients: Array.isArray(email.recipients) ? email.recipients.map(person).filter(Boolean) : null,
    cc: email.cc ?? [],
    bcc: email.bcc ?? [],
    sentBy: person(email.createdBy),
    cancelledBy: person(email.cancelledBy),
    thread: thread
      ? {
          id: (thread._id as object).toString(),
          company: thread.company,
          location: thread.location,
          subject: thread.inviteSubject ?? null,
        }
      : null,
    scheduledAt: email.scheduledAt,
    sentAt: email.sentAt ?? null,
    cancelledAt: email.cancelledAt ?? null,
    createdAt: email.createdAt,
    attempts: email.attempts ?? 0,
    lastError: email.lastError ?? null,
    batch,
    createdVia: email.createdVia,
    mcpClientName: email.mcpClientName,
  };
}

function cancelRefusal(status: ScheduledEmailStatus): ServiceError {
  return new ServiceError(
    409,
    status === ScheduledEmailStatus.Sent
      ? 'That email has already been sent.'
      : `That email is ${status} and cannot be cancelled.`,
  );
}

export async function cancelForUser(actor: AdminActor, userId: string, emailId: string) {
  assertPermission(actor, Permission.EmailUsers);
  assertObjectId(userId, emailId);

  const email = await ScheduledEmail.findOne({ _id: emailId, user: userId });
  if (!email) {
    const combined = await ScheduledEmail.exists({ _id: emailId, recipients: userId });
    throw new ServiceError(
      combined ? 409 : 404,
      combined
        ? "This email goes to a whole group in one message. Cancel it from the group's page."
        : 'Email not found.',
    );
  }

  if (email.status !== ScheduledEmailStatus.Pending) throw cancelRefusal(email.status);

  const updated = await ScheduledEmail.updateOne(
    { _id: email._id, status: ScheduledEmailStatus.Pending, ...notLockedFilter(new Date()) },
    {
      status: ScheduledEmailStatus.Cancelled,
      cancelledAt: new Date(),
      cancelledBy: actor.admin._id as Types.ObjectId,
    },
  );

  if (!updated.modifiedCount) {
    throw new ServiceError(409, 'That email is being sent right now and can no longer be cancelled.');
  }

  return { id: emailId, cancelled: true };
}

export async function threadsForUser(actor: AdminActor, userId: string) {
  assertPermission(actor, Permission.EmailUsers);
  if (!Types.ObjectId.isValid(userId)) throw new ServiceError(400, 'Invalid user id.');

  const auths = await OnboardingAuth.find(
    { user: userId },
    { _id: 1, company: 1, location: 1, createdAt: 1, inviteMessageId: 1, inviteSubject: 1 },
  )
    .sort({ createdAt: -1 })
    .lean();

  const emails = await ScheduledEmail.find(
    {
      $or: [{ user: userId }, { recipients: userId }],
      status: ScheduledEmailStatus.Sent,
      messageId: { $exists: true },
    },
    { _id: 1, title: 1, subject: 1, sentAt: 1 },
  )
    .sort({ sentAt: -1 })
    .limit(30)
    .lean();

  return [
    ...emails.map((email) => ({
      kind: 'email' as const,
      id: email._id.toString(),
      subject: email.subject || email.title,
      createdAt: email.sentAt ?? null,
      canReply: true,
    })),
    ...auths.map((auth) => ({
      kind: 'onboarding' as const,
      id: auth._id.toString(),
      company: auth.company,
      location: auth.location,
      subject: auth.inviteSubject ?? null,
      createdAt: auth.createdAt,
      canReply: !!auth.inviteMessageId,
    })),
  ];
}

export async function cancelBatch(actor: AdminActor, batchId: string) {
  assertPermission(actor, Permission.EmailUsers);
  if (!Types.ObjectId.isValid(batchId)) throw new ServiceError(400, 'Invalid group id.');

  const total = await ScheduledEmail.countDocuments({ batchId });
  if (!total) throw new ServiceError(404, 'Group email not found.');

  const now = new Date();
  const updated = await ScheduledEmail.updateMany(
    { batchId, status: ScheduledEmailStatus.Pending, ...notLockedFilter(now) },
    {
      status: ScheduledEmailStatus.Cancelled,
      cancelledAt: now,
      cancelledBy: actor.admin._id as Types.ObjectId,
    },
  );

  const remaining = await ScheduledEmail.countDocuments({ batchId, status: ScheduledEmailStatus.Pending });

  return { batchId, total, cancelled: updated.modifiedCount, stillSending: remaining };
}

function groupHistoryStage() {
  return {
    $group: {
      _id: { $ifNull: ['$batchId', '$_id'] },
      separate: { $max: { $cond: [{ $ifNull: ['$batchId', false] }, true, false] } },
      title: { $first: { $ifNull: ['$batchTitle', '$title'] } },
      addressing: { $first: '$addressing' },
      recipientCount: { $sum: { $cond: [{ $isArray: '$recipients' }, { $size: '$recipients' }, 1] } },
      emails: { $sum: 1 },
      sent: { $sum: { $cond: [{ $eq: ['$status', ScheduledEmailStatus.Sent] }, 1, 0] } },
      pending: { $sum: { $cond: [{ $eq: ['$status', ScheduledEmailStatus.Pending] }, 1, 0] } },
      failed: { $sum: { $cond: [{ $eq: ['$status', ScheduledEmailStatus.Failed] }, 1, 0] } },
      cancelled: { $sum: { $cond: [{ $eq: ['$status', ScheduledEmailStatus.Cancelled] }, 1, 0] } },
      scheduledAt: { $min: '$scheduledAt' },
      lastSentAt: { $max: '$sentAt' },
      createdAt: { $min: '$createdAt' },
      createdBy: { $first: '$createdBy' },
      lastError: { $max: '$lastError' },
      replyable: {
        $max: {
          $cond: [
            { $and: [{ $eq: ['$status', ScheduledEmailStatus.Sent] }, { $ifNull: ['$messageId', false] }] },
            true,
            false,
          ],
        },
      },
      isReply: { $max: { $cond: [{ $ifNull: ['$replyTo', false] }, true, false] } },
      missingThread: {
        $sum: {
          $cond: [
            { $and: [{ $eq: ['$status', ScheduledEmailStatus.Sent] }, { $not: [{ $ifNull: ['$messageId', false] }] }] },
            1,
            0,
          ],
        },
      },
      attachmentCount: { $max: { $size: { $ifNull: ['$attachments', []] } } },
      createdVia: { $first: '$createdVia' },
      mcpClientName: { $first: '$mcpClientName' },
    },
  };
}

export async function listEmailsForGroup(actor: AdminActor, groupId: string) {
  assertPermission(actor, Permission.EmailUsers);
  if (!Types.ObjectId.isValid(groupId)) throw new ServiceError(400, 'Invalid group id.');

  const rows = await ScheduledEmail.aggregate([
    { $match: { userGroup: new Types.ObjectId(groupId) } },
    groupHistoryStage(),
    { $sort: { createdAt: -1 } },
    { $limit: 50 },
  ]);

  const creatorIds = [...new Set(rows.map((row) => row.createdBy && String(row.createdBy)).filter(Boolean))];
  const creators = await User.find({ _id: { $in: creatorIds } }, { firstName: 1, lastName: 1 }).lean();
  const creatorNames = new Map(creators.map((user) => [String(user._id), `${user.firstName} ${user.lastName}`.trim()]));

  return rows.map((row) => ({
    id: String(row._id),
    kind: row.separate ? 'separate' : 'combined',
    title: row.title,
    addressing: row.addressing ?? null,
    recipients: row.recipientCount,
    emails: row.emails,
    sent: row.sent,
    pending: row.pending,
    failed: row.failed,
    cancelled: row.cancelled,
    scheduledAt: row.scheduledAt,
    lastSentAt: row.lastSentAt ?? null,
    createdAt: row.createdAt,
    sentBy: row.createdBy ? creatorNames.get(String(row.createdBy)) ?? null : null,
    lastError: row.lastError ?? null,
    replyable: !!row.replyable,
    isReply: !!row.isReply,
    missingThread: row.missingThread ?? 0,
    attachmentCount: row.attachmentCount ?? 0,
    ...(row.createdVia === 'ai' ? { createdVia: 'ai' as const, mcpClientName: row.mcpClientName ?? null } : {}),
  }));
}

export async function recoverForGroup(
  actor: AdminActor,
  groupId: string,
  entryId: string,
): Promise<RecoveryResult & { mailbox: string }> {
  assertPermission(actor, Permission.EmailUsers);
  assertObjectId(groupId, entryId);

  const records = await ScheduledEmail.find({
    userGroup: groupId,
    status: ScheduledEmailStatus.Sent,
    $or: [{ batchId: entryId }, { _id: entryId }],
  });
  if (!records.length) throw new ServiceError(404, 'No sent email found to enable replies for.');

  try {
    const result = await recoverMessageIds(records);
    return { ...result, mailbox: sentMailboxAccount() };
  } catch (err) {
    if (err instanceof MailboxAccessError) {
      throw new ServiceError(502, `${err.message}. Check that IMAP is enabled for this account.`, 'mailbox_unavailable');
    }
    throw err;
  }
}

export async function cancelForGroup(actor: AdminActor, groupId: string, emailId: string) {
  assertPermission(actor, Permission.EmailUsers);
  assertObjectId(groupId, emailId);

  const email = await ScheduledEmail.findOne({ _id: emailId, userGroup: groupId, recipients: { $exists: true } });
  if (!email) throw new ServiceError(404, 'Email not found.');

  if (email.status !== ScheduledEmailStatus.Pending) throw cancelRefusal(email.status);

  const updated = await ScheduledEmail.updateOne(
    { _id: email._id, status: ScheduledEmailStatus.Pending, ...notLockedFilter(new Date()) },
    { status: ScheduledEmailStatus.Cancelled, cancelledAt: new Date(), cancelledBy: actor.admin._id as Types.ObjectId },
  );

  if (!updated.modifiedCount) {
    throw new ServiceError(409, 'That email is being sent right now and can no longer be cancelled.');
  }

  return { id: emailId, cancelled: true };
}

export type HistoryStatus = 'scheduled' | 'sent' | 'failed' | 'cancelled';

export interface HistoryPageInput {
  status?: HistoryStatus;
  limit?: number;
  cursor?: string;
}

const HISTORY_STATUS: Record<HistoryStatus, ScheduledEmailStatus> = {
  scheduled: ScheduledEmailStatus.Pending,
  sent: ScheduledEmailStatus.Sent,
  failed: ScheduledEmailStatus.Failed,
  cancelled: ScheduledEmailStatus.Cancelled,
};

function historyStatus(status: ScheduledEmailStatus): HistoryStatus {
  return status === ScheduledEmailStatus.Pending ? 'scheduled' : (status as HistoryStatus);
}

function pageLimit(limit: number | undefined): number {
  const value = Math.floor(Number(limit ?? 25));
  if (!Number.isFinite(value) || value < 1) return 25;
  return Math.min(value, 100);
}

export interface UserHistoryItem {
  id: string;
  subject: string;
  status: HistoryStatus;
  scheduledAt: Date;
  sentAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  combined: boolean;
  recipientCount: number;
  ccCount: number;
  bccCount: number;
  batchId: string | null;
  groupId: string | null;
  isReply: boolean;
  attachmentCount: number;
  replyable: boolean;
  missingThread: boolean;
  via: 'ai' | 'dashboard';
  mcpClientName: string | null;
  lastError: string | null;
}

export async function pageEmailsForUser(
  actor: AdminActor,
  userId: string,
  input: HistoryPageInput = {},
): Promise<{ items: UserHistoryItem[]; total: number; nextCursor?: string }> {
  assertPermission(actor, Permission.EmailUsers);
  if (!Types.ObjectId.isValid(userId)) throw new ServiceError(400, 'Invalid user id.');
  const limit = pageLimit(input.limit);
  const and: Record<string, unknown>[] = [{ $or: [{ user: userId }, { recipients: userId }] }];
  if (input.status) and.push({ status: HISTORY_STATUS[input.status] });
  const filter = { $and: and };
  const pageFilter = input.cursor ? { $and: [...and, afterCursorFilter(decodeCursor(input.cursor))] } : filter;

  const [rows, total] = await Promise.all([
    ScheduledEmail.find(pageFilter).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).lean(),
    ScheduledEmail.countDocuments(filter),
  ]);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];

  return {
    items: page.map((email) => ({
      id: String(email._id),
      subject: email.subject || email.title,
      status: historyStatus(email.status),
      scheduledAt: email.scheduledAt,
      sentAt: email.sentAt ?? null,
      cancelledAt: email.cancelledAt ?? null,
      createdAt: email.createdAt,
      combined: Array.isArray(email.recipients),
      recipientCount: Array.isArray(email.recipients) ? email.recipients.length : 1,
      ccCount: email.cc?.length ?? 0,
      bccCount: email.bcc?.length ?? 0,
      batchId: email.batchId ? String(email.batchId) : null,
      groupId: email.userGroup ? String(email.userGroup) : null,
      isReply: !!email.replyTo,
      attachmentCount: email.attachments?.length ?? 0,
      replyable: email.status === ScheduledEmailStatus.Sent && !!email.messageId,
      missingThread: email.status === ScheduledEmailStatus.Sent && !email.messageId,
      via: email.createdVia === 'ai' ? 'ai' : 'dashboard',
      mcpClientName: email.mcpClientName ?? null,
      lastError: email.lastError ?? null,
    })),
    total,
    nextCursor: rows.length > limit && last ? encodeCursor({ createdAt: last.createdAt, id: String(last._id) }) : undefined,
  };
}

export interface GroupHistoryItem {
  id: string;
  kind: 'separate' | 'combined';
  subject: string;
  status: HistoryStatus;
  addressing: string | null;
  recipients: number;
  emails: number;
  sent: number;
  pending: number;
  failed: number;
  cancelled: number;
  scheduledAt: Date | null;
  lastSentAt: Date | null;
  createdAt: Date;
  sentBy: string | null;
  replyable: boolean;
  isReply: boolean;
  missingThread: number;
  attachmentCount: number;
  via: 'ai' | 'dashboard';
  mcpClientName: string | null;
  lastError: string | null;
}

function groupEntryStatus(row: { pending: number; sent: number; failed: number }): HistoryStatus {
  if (row.pending > 0) return 'scheduled';
  if (row.sent > 0) return 'sent';
  if (row.failed > 0) return 'failed';
  return 'cancelled';
}

export async function pageEmailsForGroup(
  actor: AdminActor,
  groupId: string,
  input: HistoryPageInput = {},
): Promise<{ items: GroupHistoryItem[]; total: number; nextCursor?: string }> {
  assertPermission(actor, Permission.EmailUsers);
  if (!Types.ObjectId.isValid(groupId)) throw new ServiceError(400, 'Invalid group id.');
  const limit = pageLimit(input.limit);
  const statusField = input.status ? ({ scheduled: 'pending', sent: 'sent', failed: 'failed', cancelled: 'cancelled' } as const)[input.status] : undefined;
  const statusMatch = statusField ? [{ $match: { [statusField]: { $gt: 0 } } }] : [];
  const cursorMatch = input.cursor ? [{ $match: afterCursorFilter(decodeCursor(input.cursor)) }] : [];

  const [result] = await ScheduledEmail.aggregate([
    { $match: { userGroup: new Types.ObjectId(groupId) } },
    groupHistoryStage(),
    ...statusMatch,
    {
      $facet: {
        total: [{ $count: 'count' }],
        page: [...cursorMatch, { $sort: { createdAt: -1, _id: -1 } }, { $limit: limit + 1 }],
      },
    },
  ]);
  const rows: Array<Record<string, any>> = result?.page ?? [];
  const total: number = result?.total?.[0]?.count ?? 0;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];

  const creatorIds = [...new Set(page.map((row) => row.createdBy && String(row.createdBy)).filter(Boolean))];
  const creators = await User.find({ _id: { $in: creatorIds } }, { firstName: 1, lastName: 1 }).lean();
  const creatorNames = new Map(creators.map((user) => [String(user._id), `${user.firstName} ${user.lastName}`.trim()]));

  return {
    items: page.map((row) => ({
      id: String(row._id),
      kind: row.separate ? 'separate' : 'combined',
      subject: row.title,
      status: groupEntryStatus(row as { pending: number; sent: number; failed: number }),
      addressing: row.addressing ?? null,
      recipients: row.recipientCount,
      emails: row.emails,
      sent: row.sent,
      pending: row.pending,
      failed: row.failed,
      cancelled: row.cancelled,
      scheduledAt: row.scheduledAt ?? null,
      lastSentAt: row.lastSentAt ?? null,
      createdAt: row.createdAt,
      sentBy: row.createdBy ? creatorNames.get(String(row.createdBy)) ?? null : null,
      replyable: !!row.replyable,
      isReply: !!row.isReply,
      missingThread: row.missingThread ?? 0,
      attachmentCount: row.attachmentCount ?? 0,
      via: row.createdVia === 'ai' ? 'ai' : 'dashboard',
      mcpClientName: row.mcpClientName ?? null,
      lastError: row.lastError ?? null,
    })),
    total,
    nextCursor: rows.length > limit && last ? encodeCursor({ createdAt: last.createdAt, id: String(last._id) }) : undefined,
  };
}

export async function getEmailForGroup(actor: AdminActor, groupId: string, emailId: string) {
  assertPermission(actor, Permission.EmailUsers);
  assertObjectId(groupId, emailId);
  const email = await ScheduledEmail.findOne({ _id: emailId, userGroup: groupId }, { user: 1, recipients: 1 }).lean();
  const owner = email?.user ?? email?.recipients?.[0];
  if (!email || !owner) throw new ServiceError(404, 'Email not found.');
  return getEmailForUser(actor, String(owner), emailId);
}

const EDIT_SENT_OR_CANCELLED = 'This email has already been sent or cancelled and can no longer be edited.';
const EDIT_BEING_SENT = 'This email is being sent right now and can no longer be edited.';
const EDIT_FAILED = 'This email could not be sent and can no longer be edited. Send it again as a new email.';
const EDIT_NO_MARKDOWN =
  'This email was written before editing was possible, so it cannot be edited. Cancel it and send a new one.';
const EDIT_PERSONALISED_LEGACY =
  'This group email was personalised for each person before editing was possible, so it cannot be edited. Cancel it and send a new one.';
const EDIT_SCHEDULE_REQUIRED = 'Choose when to send it. A scheduled email needs a time in the future.';

export interface EditableAttachment {
  id: string;
  name: string;
  sizeBytes: number;
}

export interface EditableEmail {
  kind: 'user' | 'combined' | 'batch';
  id: string;
  userId: string | null;
  groupId: string | null;
  title: string;
  subtitle: string | null;
  contentMarkdown: string;
  cc: string[];
  bcc: string[];
  attachments: EditableAttachment[];
  scheduledAt: Date;
  replyTo: { kind: 'email' | 'onboarding'; id: string; subject: string | null } | null;
  addressing: CombinedAddressing | null;
  recipients: number;
  pending: number;
  people: EditablePerson[];
  fields: Array<{ key: string; label: string }>;
}

export interface EditablePerson {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  values: Record<string, string>;
}

function editablePerson(user: Recipient, values: Record<string, string> = {}): EditablePerson {
  return { id: String(user._id), firstName: user.firstName ?? '', lastName: user.lastName ?? '', email: user.email ?? '', values };
}

export interface EmailUpdateResult {
  id: string;
  updated: true;
  scheduledAt: Date;
}

export interface BatchUpdateResult {
  batchId: string;
  total: number;
  updated: number;
  notUpdated: number;
  scheduledAt: Date;
}

type EditState = { status: ScheduledEmailStatus; lockedUntil?: Date | null };

function editRefusal(email: EditState, now = new Date()): ServiceError | null {
  if (email.status === ScheduledEmailStatus.Pending) {
    return email.lockedUntil && email.lockedUntil.getTime() > now.getTime()
      ? new ServiceError(409, EDIT_BEING_SENT, 'not_editable')
      : null;
  }
  return new ServiceError(409, email.status === ScheduledEmailStatus.Failed ? EDIT_FAILED : EDIT_SENT_OR_CANCELLED, 'not_editable');
}

function assertEditable(email: EditState): void {
  const refusal = editRefusal(email);
  if (refusal) throw refusal;
}

async function editConflict(filter: Record<string, unknown>): Promise<ServiceError> {
  const current = await ScheduledEmail.findOne(filter, { status: 1, lockedUntil: 1 }).lean();
  if (!current) return new ServiceError(404, 'Email not found.');
  return editRefusal(current) ?? new ServiceError(409, EDIT_BEING_SENT, 'not_editable');
}

function requireSchedule(iso: string | undefined): void {
  if (!iso) throw new ServiceError(400, EDIT_SCHEDULE_REQUIRED, 'schedule_required');
}

function requiredWhen(iso: string | undefined): Date {
  const when = scheduledFor(iso);
  if (!when) throw new ServiceError(400, EDIT_SCHEDULE_REQUIRED, 'schedule_required');
  return when;
}

async function attachmentSummaries(ids: Array<Types.ObjectId | string> | undefined): Promise<EditableAttachment[]> {
  if (!ids?.length) return [];
  const docs = await AdminAttachment.find({ _id: { $in: ids } }, { originalName: 1, sizeBytes: 1 }).lean();
  const byId = new Map(docs.map((doc) => [String(doc._id), doc]));
  return ids
    .map(String)
    .filter((id) => byId.has(id))
    .map((id) => ({ id, name: byId.get(id)!.originalName, sizeBytes: byId.get(id)!.sizeBytes }));
}

function updateOps(fields: Record<string, unknown>): { $set: Record<string, unknown>; $unset?: Record<string, 1> } {
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, 1> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || (Array.isArray(value) && !value.length)) $unset[key] = 1;
    else $set[key] = value;
  }
  return Object.keys($unset).length ? { $set, $unset } : { $set };
}

function comparable(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.length ? JSON.stringify(value.map(String)) : 'null';
  if (value === undefined || value === null || value === '') return 'null';
  return JSON.stringify(String(value));
}

interface EditSnapshot {
  title?: string;
  subtitle?: string;
  content?: string;
  cc?: string[];
  bcc?: string[];
  attachments?: Array<Types.ObjectId | string>;
  scheduledAt?: Date;
  thread?: unknown;
  addressing?: string;
}

function changedFields(previous: EditSnapshot, next: EditSnapshot): string[] {
  return (['title', 'subtitle', 'content', 'cc', 'bcc', 'attachments', 'scheduledAt', 'thread', 'addressing'] as const).filter(
    (key) => comparable(previous[key]) !== comparable(next[key]),
  );
}

function attachmentDelta(previous: Array<Types.ObjectId | string> | undefined, next: Array<Types.ObjectId | string>) {
  const before = new Set((previous ?? []).map(String));
  const after = new Set(next.map(String));
  return {
    attachmentsAdded: [...after].filter((id) => !before.has(id)).length,
    attachmentsRemoved: [...before].filter((id) => !after.has(id)).length,
  };
}

async function auditEmailEdit(
  actor: AdminActor,
  target: { type: string; id: string; label?: string },
  meta: Record<string, unknown>,
): Promise<void> {
  await recordAudit({
    action: AuditAction.ScheduledEmailUpdated,
    actor: adminActor(actor.admin, actor.via),
    target,
    ip: actor.context?.ip,
    userAgent: actor.context?.userAgent,
    meta,
  });
}

function threadKey(email: { replyTo?: unknown; onboardingAuth?: unknown; inReplyTo?: string }): string | undefined {
  if (email.onboardingAuth) return `onboarding:${String(email.onboardingAuth)}`;
  if (email.replyTo) return `email:${String(email.replyTo)}`;
  return email.inReplyTo;
}

async function findUserEmailForEdit(userId: string, emailId: string) {
  const email = await ScheduledEmail.findOne({ _id: emailId, user: userId }).lean();
  if (email) return email;
  const combined = await ScheduledEmail.exists({ _id: emailId, recipients: userId });
  throw new ServiceError(
    combined ? 409 : 404,
    combined ? "This email goes to a whole group in one message. Edit it from the group's page." : 'Email not found.',
  );
}

export async function getEditableUserEmail(actor: AdminActor, userId: string, emailId: string): Promise<EditableEmail> {
  assertPermission(actor, Permission.EmailUsers);
  assertObjectId(userId, emailId);

  const email = await findUserEmailForEdit(userId, emailId);
  assertEditable(email);
  if (typeof email.contentMarkdown !== 'string') throw new ServiceError(409, EDIT_NO_MARKDOWN, 'not_editable');

  let replyTo: EditableEmail['replyTo'] = null;
  if (email.onboardingAuth) {
    const auth = await OnboardingAuth.findById(email.onboardingAuth, { inviteSubject: 1 }).lean();
    replyTo = { kind: 'onboarding', id: String(email.onboardingAuth), subject: auth?.inviteSubject ?? null };
  } else if (email.replyTo) {
    const parent = await ScheduledEmail.findById(email.replyTo, { title: 1, subject: 1 }).lean();
    replyTo = { kind: 'email', id: String(email.replyTo), subject: parent ? parent.subject || parent.title : null };
  }

  const person = await User.findById(email.user, { firstName: 1, lastName: 1, email: 1 }).lean();

  return {
    kind: 'user',
    id: String(email._id),
    userId: String(email.user),
    groupId: email.userGroup ? String(email.userGroup) : null,
    title: email.title,
    subtitle: email.subtitle ?? null,
    contentMarkdown: email.contentMarkdown,
    cc: email.cc ?? [],
    bcc: email.bcc ?? [],
    attachments: await attachmentSummaries(email.attachments),
    scheduledAt: email.scheduledAt,
    replyTo,
    addressing: null,
    recipients: 1,
    pending: 1,
    people: person ? [editablePerson(person)] : [],
    fields: [],
  };
}

export interface UserEmailUpdateInput extends UserEmailInput {
  emailId: string;
}

export interface PreparedUserEmailUpdate {
  kind: 'user_update';
  emailId: string;
  prepared: PreparedUserEmail;
}

export async function prepareUserEmailUpdate(actor: AdminActor, input: UserEmailUpdateInput): Promise<PreparedUserEmailUpdate> {
  assertPermission(actor, Permission.EmailUsers);
  assertObjectId(input.userId, input.emailId);

  const email = await findUserEmailForEdit(input.userId, input.emailId);
  assertEditable(email);

  const prepared = await prepareUserEmail(actor, input, { attachmentsOnEmail: email.attachments ?? [] });
  requireSchedule(prepared.email.scheduledAt);

  return { kind: 'user_update', emailId: String(email._id), prepared };
}

export async function executeUserEmailUpdate(
  actor: AdminActor,
  update: PreparedUserEmailUpdate,
  meta: SendMeta = {},
  hooks: EmailSendHooks = {},
): Promise<EmailUpdateResult> {
  assertPermission(actor, Permission.EmailUsers);
  const prepared = update.prepared;
  const email = prepared.email;

  const user = await recheckUserThread(prepared);
  const when = requiredWhen(email.scheduledAt);
  const attachments = email.attachmentIds.map((attachmentId) => new Types.ObjectId(attachmentId));
  const replyTo = email.replyToEmailId ? new Types.ObjectId(email.replyToEmailId) : undefined;
  const onboardingAuth = email.onboardingId ? new Types.ObjectId(email.onboardingId) : undefined;

  await hooks.beforeIrreversible?.();

  const filter = { _id: update.emailId, user: user._id };
  const previous = await ScheduledEmail.findOneAndUpdate(
    { ...filter, status: ScheduledEmailStatus.Pending, ...notLockedFilter(new Date()) },
    updateOps({
      title: email.title,
      subject: email.subject,
      subtitle: email.subtitle,
      contentHtml: email.contentHtml,
      contentMarkdown: email.contentMarkdown,
      cc: email.cc,
      bcc: email.bcc,
      onboardingAuth,
      inReplyTo: email.inReplyTo,
      references: email.references,
      replyTo,
      attachments,
      scheduledAt: when,
      attempts: 0,
      lastError: undefined,
    }),
    { returnDocument: 'before' },
  ).lean();
  if (!previous) throw await editConflict(filter);

  await auditEmailEdit(actor, { type: 'scheduled_email', id: update.emailId, label: user.email }, {
    kind: 'user',
    userId: prepared.userId,
    changed: changedFields(
      {
        title: previous.title,
        subtitle: previous.subtitle,
        content: previous.contentMarkdown ?? previous.contentHtml,
        cc: previous.cc,
        bcc: previous.bcc,
        attachments: previous.attachments,
        scheduledAt: previous.scheduledAt,
        thread: threadKey(previous),
      },
      {
        title: email.title,
        subtitle: email.subtitle,
        content: email.contentMarkdown ?? email.contentHtml,
        cc: email.cc,
        bcc: email.bcc,
        attachments,
        scheduledAt: when,
        thread: threadKey({ replyTo, onboardingAuth, inReplyTo: email.inReplyTo }),
      },
    ),
    scheduledAt: when.toISOString(),
    ...attachmentDelta(previous.attachments, attachments),
    ...(meta.via === 'ai' ? { via: 'ai' } : {}),
  });

  return { id: update.emailId, updated: true, scheduledAt: when };
}

async function findGroupEmailForEdit(groupId: string, emailId: string) {
  const email = await ScheduledEmail.findOne({ _id: emailId, userGroup: groupId, recipients: { $exists: true } })
    .populate<{ recipients: IUser[] }>('recipients', 'firstName lastName email')
    .lean();
  if (!email) throw new ServiceError(404, 'Email not found.');
  return email;
}

export async function getEditableGroupEmail(actor: AdminActor, groupId: string, emailId: string): Promise<EditableEmail> {
  assertPermission(actor, Permission.EmailUsers);
  assertObjectId(groupId, emailId);

  const email = await findGroupEmailForEdit(groupId, emailId);
  assertEditable(email);
  if (typeof email.contentMarkdown !== 'string') throw new ServiceError(409, EDIT_NO_MARKDOWN, 'not_editable');

  return {
    kind: 'combined',
    id: String(email._id),
    userId: null,
    groupId,
    title: email.title,
    subtitle: email.subtitle ?? null,
    contentMarkdown: email.contentMarkdown,
    cc: email.cc ?? [],
    bcc: email.bcc ?? [],
    attachments: await attachmentSummaries(email.attachments),
    scheduledAt: email.scheduledAt,
    replyTo: email.replyTo ? { kind: 'email', id: String(email.replyTo), subject: email.subject ?? null } : null,
    addressing: email.addressing === CombinedAddressing.Bcc ? CombinedAddressing.Bcc : CombinedAddressing.To,
    recipients: email.recipients?.length ?? 0,
    pending: 1,
    people: (email.recipients ?? []).filter((person) => person?.email).map((person) => editablePerson(person)),
    fields: [],
  };
}

export interface GroupEmailUpdateInput extends EmailContentInput {
  groupId: string;
  emailId: string;
  addressing?: string;
  title?: string;
  subtitle?: string;
  cc?: string | string[];
  bcc?: string | string[];
  scheduledAt?: string;
  sendAt?: string;
  attachmentIds?: unknown;
}

export interface PreparedGroupEmailUpdate {
  kind: 'combined_update';
  groupId: string;
  groupName: string;
  emailId: string;
  addressing: CombinedAddressing;
  compose: {
    title: string;
    subtitle?: string;
    contentHtml: string;
    contentMarkdown?: string;
    cc?: string[];
    bcc?: string[];
    scheduledAt: string;
  };
  attachmentIds: string[];
  recipients: PreparedGroupRecipient[];
  sample: RenderedEmail;
}

export async function prepareGroupEmailUpdate(actor: AdminActor, input: GroupEmailUpdateInput): Promise<PreparedGroupEmailUpdate> {
  assertPermission(actor, Permission.EmailUsers);
  assertObjectId(input.groupId, input.emailId);

  const email = await findGroupEmailForEdit(input.groupId, input.emailId);
  assertEditable(email);

  if (input.addressing !== undefined && input.addressing !== CombinedAddressing.To && input.addressing !== CombinedAddressing.Bcc) {
    throw new ServiceError(400, 'Invalid addressing option.');
  }
  const addressing = (input.addressing ?? email.addressing) === CombinedAddressing.Bcc ? CombinedAddressing.Bcc : CombinedAddressing.To;

  const group = await UserGroup.findById(input.groupId, { name: 1 }).lean();
  if (!group) throw new ServiceError(404, 'Group not found.');

  const { content, contentMarkdown } = await resolveContent(input);
  const parsed = parseCompose(
    { title: input.title, subtitle: input.subtitle, content, contentMarkdown, cc: input.cc, bcc: input.bcc, scheduledAt: input.scheduledAt },
    false,
  );
  if ('error' in parsed) throw new ServiceError(400, parsed.error, parsed.reason);
  if (input.sendAt !== undefined && input.sendAt !== null && input.sendAt !== '') {
    parsed.input.when = scheduleFrom({ sendAt: input.sendAt });
  }
  const compose = parsed.input;
  requireSchedule(compose.when?.toISOString());

  const attachments = await attachmentIdsFor(input.attachmentIds, actor.admin._id as Types.ObjectId, email.attachments ?? []);

  const members = (email.recipients ?? []).filter((person) => person?.email);
  const people = members.map(addressOf);

  return {
    kind: 'combined_update',
    groupId: input.groupId,
    groupName: group.name,
    emailId: String(email._id),
    addressing,
    compose: {
      title: compose.title,
      subtitle: compose.subtitle,
      contentHtml: compose.contentHtml,
      contentMarkdown: compose.contentMarkdown,
      cc: compose.cc,
      bcc: compose.bcc,
      scheduledAt: compose.when!.toISOString(),
    },
    attachmentIds: attachments.map(String),
    recipients: members.map((member) => ({
      userId: String(member._id),
      name: personName(member, String(member._id)),
      email: member.email,
      cc: compose.cc ?? [],
    })),
    sample: renderMessage(
      people,
      addressing === CombinedAddressing.Bcc ? getSenderByCompany(Company.NKSR) : undefined,
      { ...compose, subject: email.subject, inReplyTo: email.inReplyTo },
      compose.when,
    ),
  };
}

export async function executeGroupEmailUpdate(
  actor: AdminActor,
  update: PreparedGroupEmailUpdate,
  meta: SendMeta = {},
  hooks: EmailSendHooks = {},
): Promise<EmailUpdateResult> {
  assertPermission(actor, Permission.EmailUsers);
  const compose = update.compose;
  const when = requiredWhen(compose.scheduledAt);
  const attachments = update.attachmentIds.map((attachmentId) => new Types.ObjectId(attachmentId));

  await hooks.beforeIrreversible?.();

  const filter = { _id: update.emailId, userGroup: update.groupId, recipients: { $exists: true } };
  const previous = await ScheduledEmail.findOneAndUpdate(
    { ...filter, status: ScheduledEmailStatus.Pending, ...notLockedFilter(new Date()) },
    updateOps({
      title: compose.title,
      subtitle: compose.subtitle,
      contentHtml: compose.contentHtml,
      contentMarkdown: compose.contentMarkdown,
      cc: compose.cc,
      bcc: compose.bcc,
      addressing: update.addressing,
      attachments,
      scheduledAt: when,
      attempts: 0,
      lastError: undefined,
    }),
    { returnDocument: 'before' },
  ).lean();
  if (!previous) throw await editConflict(filter);

  await auditEmailEdit(actor, { type: 'scheduled_email', id: update.emailId, label: update.groupName }, {
    kind: 'combined',
    groupId: update.groupId,
    recipients: previous.recipients?.length ?? 0,
    changed: changedFields(
      {
        title: previous.title,
        subtitle: previous.subtitle,
        content: previous.contentMarkdown ?? previous.contentHtml,
        cc: previous.cc,
        bcc: previous.bcc,
        attachments: previous.attachments,
        scheduledAt: previous.scheduledAt,
        addressing: previous.addressing ?? CombinedAddressing.To,
      },
      {
        title: compose.title,
        subtitle: compose.subtitle,
        content: compose.contentMarkdown ?? compose.contentHtml,
        cc: compose.cc,
        bcc: compose.bcc,
        attachments,
        scheduledAt: when,
        addressing: update.addressing,
      },
    ),
    scheduledAt: when.toISOString(),
    ...attachmentDelta(previous.attachments, attachments),
    ...(meta.via === 'ai' ? { via: 'ai' } : {}),
  });

  return { id: update.emailId, updated: true, scheduledAt: when };
}

type BatchCopy = IScheduledEmail & { _id: Types.ObjectId };

interface BatchTemplateView {
  title: string;
  subtitle?: string;
  contentMarkdown?: string;
  cc: string[];
  attachments: string[];
}

function intersect(lists: string[][], key: (value: string) => string = (value) => value): string[] {
  if (!lists.length) return [];
  const [first, ...rest] = lists;
  const sets = rest.map((list) => new Set(list.map(key)));
  return first.filter((value) => sets.every((set) => set.has(key(value))));
}

const addressKey = (address: string) => address.trim().toLowerCase();

function legacyCommon(copies: BatchCopy[]): { cc: string[]; attachments: string[] } {
  return {
    cc: intersect(copies.map((copy) => copy.cc ?? []), addressKey),
    attachments: intersect(copies.map((copy) => (copy.attachments ?? []).map(String))),
  };
}

function batchTemplateOf(copies: BatchCopy[]): BatchTemplateView | null {
  const withTemplate = copies
    .filter((copy) => copy.batchTemplate)
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  const latest = withTemplate[0];
  if (latest?.batchTemplate) {
    return {
      title: latest.batchTitle ?? latest.title,
      subtitle: latest.batchTemplate.subtitle || undefined,
      contentMarkdown: latest.batchTemplate.contentMarkdown,
      cc: latest.batchTemplate.cc ?? [],
      attachments: (latest.batchTemplate.attachments ?? []).map(String),
    };
  }
  const first = copies[0];
  const identical = copies.every(
    (copy) => copy.title === first.title && (copy.subtitle ?? '') === (first.subtitle ?? '') && copy.contentMarkdown === first.contentMarkdown,
  );
  if (!identical) return null;
  return { title: first.title, subtitle: first.subtitle || undefined, contentMarkdown: first.contentMarkdown, ...legacyCommon(copies) };
}

function copyExtras(copy: BatchCopy, fallback: { cc: string[]; attachments: string[] }) {
  const common = copy.batchTemplate
    ? { cc: copy.batchTemplate.cc ?? [], attachments: (copy.batchTemplate.attachments ?? []).map(String) }
    : fallback;
  const commonCc = new Set(common.cc.map(addressKey));
  const commonFiles = new Set(common.attachments);
  return {
    cc: (copy.cc ?? []).filter((address) => !commonCc.has(addressKey(address))),
    attachments: (copy.attachments ?? []).map(String).filter((id) => !commonFiles.has(id)),
  };
}

function assertBatchEditable(copies: BatchCopy[], editable: BatchCopy[]): void {
  if (editable.length) return;
  const pending = copies.some((copy) => copy.status === ScheduledEmailStatus.Pending);
  throw new ServiceError(409, pending ? EDIT_BEING_SENT : EDIT_SENT_OR_CANCELLED, 'not_editable');
}

async function loadBatch(batchId: string) {
  if (!Types.ObjectId.isValid(batchId)) throw new ServiceError(400, 'Invalid group email id.');
  const copies = (await ScheduledEmail.find({ batchId }).lean()) as unknown as BatchCopy[];
  if (!copies.length) throw new ServiceError(404, 'Group email not found.');
  const now = new Date();
  const editable = copies.filter((copy) => !editRefusal(copy, now));
  assertBatchEditable(copies, editable);
  const template = batchTemplateOf(editable);
  if (!template) throw new ServiceError(409, EDIT_PERSONALISED_LEGACY, 'not_editable');
  if (typeof template.contentMarkdown !== 'string') throw new ServiceError(409, EDIT_NO_MARKDOWN, 'not_editable');
  return { copies, editable, template };
}

export async function getEditableBatch(actor: AdminActor, batchId: string): Promise<EditableEmail> {
  assertPermission(actor, Permission.EmailUsers);
  const { copies, editable, template } = await loadBatch(batchId);
  const first = editable[0];
  const threaded = editable.find((copy) => copy.replyTo);
  const context = await batchContext(editable);
  const people = editable
    .map((copy) => context.byId.get(String(copy.user)))
    .filter((user): user is Recipient => !!user)
    .map((user) => editablePerson(user, context.fieldValues.get(String(user._id)) ?? {}));

  return {
    kind: 'batch',
    id: batchId,
    userId: null,
    groupId: first.userGroup ? String(first.userGroup) : null,
    title: template.title,
    subtitle: template.subtitle ?? null,
    contentMarkdown: template.contentMarkdown!,
    cc: template.cc,
    bcc: first.bcc ?? [],
    attachments: await attachmentSummaries(template.attachments),
    scheduledAt: new Date(Math.min(...editable.map((copy) => new Date(copy.scheduledAt).getTime()))),
    replyTo: threaded ? { kind: 'email', id: String(threaded.replyTo), subject: threaded.subject ?? null } : null,
    addressing: null,
    recipients: copies.length,
    pending: editable.length,
    people,
    fields: (context.group?.fields ?? []).map((field) => ({ key: field.key, label: field.label })),
  };
}

export interface BatchUpdateInput extends EmailContentInput {
  batchId: string;
  title?: string;
  subtitle?: string;
  cc?: string | string[];
  bcc?: string | string[];
  scheduledAt?: string;
  sendAt?: string;
  attachmentIds?: unknown;
}

export interface PreparedBatchUpdate {
  kind: 'batch_update';
  batchId: string;
  groupId: string | null;
  groupName: string | null;
  compose: {
    title: string;
    subtitle?: string;
    contentHtml: string;
    contentMarkdown?: string;
    cc?: string[];
    bcc?: string[];
    scheduledAt: string;
  };
  attachmentIds: string[];
  total: number;
  pending: number;
  recipients: PreparedGroupRecipient[];
  sample: RenderedEmail;
}

type BatchGroup = { _id: unknown; name: string; fields: Array<{ key: string; label: string }>; memberValues?: Map<string, Map<string, string>> };

async function batchContext(copies: BatchCopy[]) {
  const groupId = copies.find((copy) => copy.userGroup)?.userGroup;
  const group = groupId ? ((await UserGroup.findById(groupId).lean()) as unknown as BatchGroup | null) : null;
  const userIds = copies.map((copy) => copy.user).filter(Boolean).map((id) => String(id));
  const users = await User.find({ _id: { $in: userIds } }, { firstName: 1, lastName: 1, email: 1 }).lean();
  const byId = new Map(users.map((user) => [String(user._id), user as Recipient]));
  const fieldValues = new Map(users.map((user) => [String(user._id), group ? groupFieldValues(group, String(user._id)) : {}]));
  return { groupId: groupId ? String(groupId) : null, group, byId, fieldValues };
}

function renderCopy(
  copy: BatchCopy,
  user: Recipient,
  compose: ComposeInput,
  attachments: string[],
  fieldValues: Map<string, Record<string, string>>,
  fallback: { cc: string[]; attachments: string[] },
) {
  const extras = copyExtras(copy, fallback);
  const values = recipientValues(user, { fieldValues });
  return {
    title: fillText(compose.title, values),
    subtitle: compose.subtitle ? fillText(compose.subtitle, values) : undefined,
    contentHtml: fillContentHtml(compose.contentHtml, values).text,
    contentMarkdown: compose.contentMarkdown ? fillText(compose.contentMarkdown, values) : compose.contentMarkdown,
    cc: mergeCc(compose.cc, extras.cc, user.email),
    attachments: [...attachments, ...extras.attachments.filter((id) => !attachments.includes(id))],
  };
}

export async function prepareBatchUpdate(actor: AdminActor, input: BatchUpdateInput): Promise<PreparedBatchUpdate> {
  assertPermission(actor, Permission.EmailUsers);
  const { copies, editable, template } = await loadBatch(input.batchId);
  const context = await batchContext(editable);
  const fieldLabels = new Map((context.group?.fields ?? []).map((field) => [field.key, field.label]));

  const { content, contentMarkdown } = await resolveContent(input);
  const parsed = parseCompose(
    { title: input.title, subtitle: input.subtitle, content, contentMarkdown, cc: input.cc, bcc: input.bcc, scheduledAt: input.scheduledAt },
    true,
    [...EMAIL_PLACEHOLDERS, ...fieldLabels.keys()],
  );
  if ('error' in parsed) throw new ServiceError(400, parsed.error, parsed.reason);
  if (input.sendAt !== undefined && input.sendAt !== null && input.sendAt !== '') {
    parsed.input.when = scheduleFrom({ sendAt: input.sendAt });
  }
  const compose = parsed.input;
  requireSchedule(compose.when?.toISOString());

  const onEmails = [...new Set([...template.attachments, ...editable.flatMap((copy) => (copy.attachments ?? []).map(String))])];
  const attachments = (await attachmentIdsFor(input.attachmentIds, actor.admin._id as Types.ObjectId, onEmails)).map(String);

  const fallback = legacyCommon(editable);
  const people = editable
    .map((copy) => ({ copy, user: context.byId.get(String(copy.user)) }))
    .filter((entry): entry is { copy: BatchCopy; user: Recipient } => !!entry.user);

  const tooMany = people.some(
    ({ copy }) => attachments.length + copyExtras(copy, fallback).attachments.filter((id) => !attachments.includes(id)).length > MAX_ADMIN_ATTACHMENTS_PER_EMAIL,
  );
  if (tooMany) throw new ServiceError(400, `Each email can have at most ${MAX_ADMIN_ATTACHMENTS_PER_EMAIL} attachments.`);

  const missing = missingFieldValues(people.map((entry) => entry.user), compose, { fieldValues: context.fieldValues }, fieldLabels);
  if (missing.length) throw new ServiceError(400, missingValuesMessage(missing), 'missing_values', { missing });

  const rendered = people.map(({ copy, user }) => ({ copy, user, email: renderCopy(copy, user, compose, attachments, context.fieldValues, fallback) }));
  const first = rendered[0];

  return {
    kind: 'batch_update',
    batchId: input.batchId,
    groupId: context.groupId,
    groupName: context.group?.name ?? null,
    compose: {
      title: compose.title,
      subtitle: compose.subtitle,
      contentHtml: compose.contentHtml,
      contentMarkdown: compose.contentMarkdown,
      cc: compose.cc,
      bcc: compose.bcc,
      scheduledAt: compose.when!.toISOString(),
    },
    attachmentIds: attachments,
    total: copies.length,
    pending: editable.length,
    recipients: rendered.map(({ user, email }) => ({
      userId: String(user._id),
      name: personName(user, String(user._id)),
      email: user.email ?? '',
      cc: email.cc ?? [],
    })),
    sample: first
      ? renderMessage(
          [addressOf(first.user)],
          undefined,
          { ...first.email, bcc: compose.bcc, subject: first.copy.subject, inReplyTo: first.copy.inReplyTo },
          compose.when,
        )
      : renderMessage([], undefined, { ...compose }, compose.when),
  };
}

export async function executeBatchUpdate(
  actor: AdminActor,
  update: PreparedBatchUpdate,
  meta: SendMeta = {},
  hooks: EmailSendHooks = {},
): Promise<BatchUpdateResult> {
  assertPermission(actor, Permission.EmailUsers);
  if (!Types.ObjectId.isValid(update.batchId)) throw new ServiceError(400, 'Invalid group email id.');
  const batchId = new Types.ObjectId(update.batchId);
  const when = requiredWhen(update.compose.scheduledAt);
  const compose: ComposeInput = { ...update.compose, when };

  const copies = (await ScheduledEmail.find({ batchId }).lean()) as unknown as BatchCopy[];
  if (!copies.length) throw new ServiceError(404, 'Group email not found.');
  const now = new Date();
  const editable = copies.filter((copy) => !editRefusal(copy, now));
  assertBatchEditable(copies, editable);
  const context = await batchContext(editable);
  const fallback = legacyCommon(editable);
  const template = batchTemplateOf(editable);

  await hooks.beforeIrreversible?.();

  let updated = 0;
  let previousScheduledAt: Date | undefined;
  for (const copy of editable) {
    const user = context.byId.get(String(copy.user));
    if (!user) continue;
    const email = renderCopy(copy, user, compose, update.attachmentIds, context.fieldValues, fallback);
    const previous = await ScheduledEmail.findOneAndUpdate(
      { _id: copy._id, batchId, status: ScheduledEmailStatus.Pending, ...notLockedFilter(new Date()) },
      updateOps({
        title: email.title,
        subtitle: email.subtitle,
        contentHtml: email.contentHtml,
        contentMarkdown: email.contentMarkdown,
        cc: email.cc,
        bcc: compose.bcc,
        attachments: email.attachments.map((id) => new Types.ObjectId(id)),
        scheduledAt: when,
        batchTitle: compose.title,
        batchTemplate: {
          subtitle: compose.subtitle,
          contentMarkdown: compose.contentMarkdown,
          cc: compose.cc?.length ? compose.cc : undefined,
          attachments: update.attachmentIds.length ? update.attachmentIds.map((id) => new Types.ObjectId(id)) : undefined,
        },
        attempts: 0,
        lastError: undefined,
      }),
      { returnDocument: 'before', projection: { scheduledAt: 1 } },
    ).lean();
    if (previous) {
      updated += 1;
      previousScheduledAt = previousScheduledAt ?? previous.scheduledAt;
    }
  }

  const pending = await ScheduledEmail.countDocuments({ batchId, status: ScheduledEmailStatus.Pending });
  if (!updated) {
    throw new ServiceError(409, pending ? EDIT_BEING_SENT : EDIT_SENT_OR_CANCELLED, 'not_editable');
  }

  await auditEmailEdit(actor, { type: 'email_batch', id: update.batchId, label: update.groupName ?? undefined }, {
    kind: 'batch',
    groupId: update.groupId,
    updated,
    notUpdated: pending - updated,
    changed: template
      ? changedFields(
          {
            title: template.title,
            subtitle: template.subtitle,
            content: template.contentMarkdown,
            cc: template.cc,
            bcc: editable[0]?.bcc,
            attachments: template.attachments,
            scheduledAt: previousScheduledAt,
          },
          {
            title: compose.title,
            subtitle: compose.subtitle,
            content: compose.contentMarkdown ?? compose.contentHtml,
            cc: compose.cc,
            bcc: compose.bcc,
            attachments: update.attachmentIds,
            scheduledAt: when,
          },
        )
      : undefined,
    scheduledAt: when.toISOString(),
    ...(template ? attachmentDelta(template.attachments, update.attachmentIds) : {}),
    ...(meta.via === 'ai' ? { via: 'ai' } : {}),
  });

  return { batchId: update.batchId, total: copies.length, updated, notUpdated: pending - updated, scheduledAt: when };
}
