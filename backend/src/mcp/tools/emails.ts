import { z } from 'zod';
import { Types } from 'mongoose';
import { Permission } from '../../db/models/permission-group.model';
import { User } from '../../db/models/user.model';
import { ScheduledEmail, ScheduledEmailStatus } from '../../db/models/scheduled-email.model';
import { ServiceError } from '../../services/admin/actor';
import * as emailsService from '../../services/admin/emails.service';
import {
  EditableEmail,
  GroupHistoryItem,
  HistoryStatus,
  PreparedBatchUpdate,
  PreparedGroupEmail,
  PreparedGroupEmailUpdate,
  PreparedUserEmail,
  PreparedUserEmailUpdate,
  RenderedEmail,
  UserHistoryItem,
} from '../../services/admin/emails.service';
import * as templatesService from '../../services/admin/templates.service';
import { TEMPLATE_PERMISSIONS } from '../../services/admin/templates.service';
import { SettledFailure, consumeConfirmation, createConfirmation } from '../confirmations';
import { McpContext } from '../context';
import { consumeSendQuota } from '../limits';
import { ToolDef, ToolResult, defineTool } from '../tool-registry';
import { AiAttachmentFile } from '../../services/admin/ai-attachments.service';
import { NO_ATTACHMENTS_LINE, attachedFilesOutput, attachmentIdsInput, attachmentLines, checkAiAttachments } from './uploads';
import {
  CONFIRM_LINE,
  PREVIEW_ANNOTATIONS,
  READ_ONLY,
  SEND_ANNOTATIONS,
  askOptionalFirst,
  confirmationShape,
  notIncludedLines,
  notIncludedShape,
  confirmationTokenInput,
  cursor,
  dateIST,
  limit,
  maybeDateIST,
  moreHint,
  objectId,
  resolveUserId,
  sendMeta,
  sendRules,
  toDateIST,
  userRef,
} from './common';

export const emailToolDeps = {
  listTemplates: templatesService.listTemplates,
  threadsForUser: emailsService.threadsForUser,
  pageEmailsForUser: emailsService.pageEmailsForUser,
  pageEmailsForGroup: emailsService.pageEmailsForGroup,
  getEmailForUser: emailsService.getEmailForUser,
  getEmailForGroup: emailsService.getEmailForGroup,
  prepareUserEmail: emailsService.prepareUserEmail,
  executeUserEmail: emailsService.executeUserEmail,
  prepareGroupEmail: emailsService.prepareGroupEmail,
  executeGroupEmail: emailsService.executeGroupEmail,
  cancelForUser: emailsService.cancelForUser,
  cancelForGroup: emailsService.cancelForGroup,
  cancelBatch: emailsService.cancelBatch,
  getEditableUserEmail: emailsService.getEditableUserEmail,
  getEditableGroupEmail: emailsService.getEditableGroupEmail,
  getEditableBatch: emailsService.getEditableBatch,
  prepareUserEmailUpdate: emailsService.prepareUserEmailUpdate,
  executeUserEmailUpdate: emailsService.executeUserEmailUpdate,
  prepareGroupEmailUpdate: emailsService.prepareGroupEmailUpdate,
  executeGroupEmailUpdate: emailsService.executeGroupEmailUpdate,
  prepareBatchUpdate: emailsService.prepareBatchUpdate,
  executeBatchUpdate: emailsService.executeBatchUpdate,
  recoverForGroup: emailsService.recoverForGroup,
  consumeSendQuota,
};

const EMAIL = [Permission.EmailUsers];
const SEND_RULES = sendRules('list_sent_emails (or the Sent Emails page in the dashboard)');
const MAX_CC = 20;
const MAX_MEMBER_CC = 10;
const SEND_AT_EXAMPLE = '2027-01-05T10:00:00+05:30';
const TEXT_RECIPIENT_LINES = 50;

const groupId = objectId('group').describe('The user group\'s id (from list_user_groups).');
const statusEnum = z.enum(['scheduled', 'sent', 'failed', 'cancelled']);

const addressList = (what: string) =>
  z.array(z.email().max(254)).max(MAX_CC).optional().describe(`${what} email addresses (at most ${MAX_CC}).`);

const sendAt = z
  .string()
  .max(64)
  .optional()
  .describe(
    `When to send, as ISO 8601 with a timezone offset, e.g. ${SEND_AT_EXAMPLE} (India) or ...Z (UTC). A time without an offset is refused. Leave out to send right away.`,
  );

const composeInput = {
  title: z.string().trim().min(1).max(300).describe('Email title, shown as the heading and used as the subject (replies use "Re: <original subject>"). Placeholders like {{firstName}} work.'),
  body: z
    .string()
    .max(50000)
    .optional()
    .describe('The message in Markdown (bold, italics, lists, links, headings), like the dashboard composer. Placeholders like {{firstName}} work. Required unless templateId is given.'),
  subtitle: z.string().trim().max(300).optional().describe('Optional line shown under the title.'),
  templateId: objectId('template').optional().describe('Use a saved template (from list_email_templates) as the body. An explicit body overrides it.'),
  cc: addressList('CC'),
  bcc: addressList('BCC'),
  sendAt,
};

const addressOutput = z.object({ name: z.string(), email: z.string() });

const recipientsOutput = z.object({
  to: z.array(addressOutput),
  cc: z.array(z.string()),
  bcc: z.array(z.string()),
});

const previewOutput = z.object({
  subject: z.string(),
  text: z.string().describe('Plain-text part exactly as it will be sent.'),
  html: z.string().describe('HTML body exactly as it will be sent.'),
  inReplyTo: z.string().optional().describe('Message-ID of the email this one replies to, when it is threaded.'),
});

const scheduleOutput = dateIST
  .nullable()
  .describe('When it will be sent; null means right away after confirmation.');

function recipientsOf(rendered: RenderedEmail) {
  return {
    to: rendered.to.map((entry) => ({ name: entry.name ?? '', email: entry.address })),
    cc: rendered.cc,
    bcc: rendered.bcc,
  };
}

function previewOf(rendered: RenderedEmail) {
  const out: Record<string, unknown> = { subject: rendered.subject, text: rendered.text, html: rendered.html };
  if (rendered.inReplyTo) out.inReplyTo = rendered.inReplyTo;
  return out;
}

function addressText(entry: { name: string; email: string }): string {
  return entry.name ? `${entry.name} <${entry.email}>` : entry.email;
}

function scheduleLine(iso: string | undefined): string {
  return iso ? `Scheduled for: ${toDateIST(iso).ist}` : 'Sends right away after confirmation.';
}

function renderedLines(rendered: RenderedEmail): string[] {
  const recipients = recipientsOf(rendered);
  const lines = [`Subject: ${rendered.subject}`, `To: ${recipients.to.map(addressText).join(', ')}`];
  if (recipients.cc.length) lines.push(`Cc: ${recipients.cc.join(', ')}`);
  if (recipients.bcc.length) lines.push(`Bcc: ${recipients.bcc.join(', ')}`);
  if (rendered.inReplyTo) lines.push('Threaded as a reply to the earlier email.');
  return lines;
}

function emailTextBlock(rendered: RenderedEmail): string[] {
  return ['--- Email text ---', rendered.text.trim(), '--- End of email ---'];
}

function scheduleNotIncluded(scheduledAt: string | undefined): string[] {
  return scheduledAt ? [] : ['Sends right after confirmation (not scheduled)'];
}

function userEmailNotIncluded(prepared: PreparedUserEmail): string[] {
  const items = prepared.email.attachmentIds.length ? [] : [NO_ATTACHMENTS_LINE];
  if (!prepared.email.cc?.length) items.push('No CC');
  if (!prepared.email.bcc?.length) items.push('No BCC');
  if (!prepared.email.subtitle?.trim()) items.push('No subtitle');
  items.push(...scheduleNotIncluded(prepared.email.scheduledAt));
  return items;
}

function groupEmailNotIncluded(prepared: PreparedGroupEmail, memberCcGiven: boolean): string[] {
  const items = prepared.attachmentIds.length ? [] : [NO_ATTACHMENTS_LINE];
  if (!prepared.compose.cc?.length) items.push('No CC');
  if (!prepared.compose.bcc?.length) items.push(prepared.addressing === 'bcc' ? 'No extra BCC besides the members' : 'No BCC');
  if (prepared.mode === 'separate' && !memberCcGiven) items.push('No per-member CC');
  if (!prepared.compose.subtitle?.trim()) items.push('No subtitle');
  items.push(...scheduleNotIncluded(prepared.compose.scheduledAt));
  return items;
}

function bodyInput(input: { body?: string; templateId?: string }) {
  if (input.body !== undefined && input.body.trim()) return { markdown: input.body };
  if (input.templateId) return { templateId: input.templateId };
  throw new ServiceError(400, 'Give the message in body, or a templateId.', 'invalid_input');
}

function notEmpty<T>(list: T[] | undefined): T[] | undefined {
  return list?.length ? list : undefined;
}

async function resolveRefs(refs: string[], what: string): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  const emails = refs.filter((ref) => !Types.ObjectId.isValid(ref));
  for (const ref of refs) if (Types.ObjectId.isValid(ref)) resolved.set(ref, ref);
  if (!emails.length) return resolved;
  const users = await User.find({ email: { $in: emails.map((ref) => ref.trim().toLowerCase()) } }, { email: 1 }).lean();
  const byEmail = new Map(users.map((user) => [user.email.toLowerCase(), String(user._id)]));
  const unknown: string[] = [];
  for (const ref of emails) {
    const id = byEmail.get(ref.trim().toLowerCase());
    if (id) resolved.set(ref, id);
    else unknown.push(ref);
  }
  if (unknown.length) {
    throw new ServiceError(
      404,
      `No user has the email ${unknown.join(', ')} (${what}). Use search_users to find them, or create_user to add them.`,
      'not_found',
    );
  }
  return resolved;
}

async function peopleNames(ids: string[]): Promise<string[]> {
  const valid = ids.filter((id) => Types.ObjectId.isValid(id));
  const users = await User.find({ _id: { $in: valid } }, { firstName: 1, lastName: 1, email: 1 }).lean();
  const byId = new Map(users.map((user) => [String(user._id), user]));
  return ids.map((id) => {
    const user = byId.get(id);
    if (!user) return `unknown user ${id}`;
    const name = `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim();
    return name ? `${name} <${user.email}>` : user.email;
  });
}

async function recheckAttachments(ctx: McpContext, ids: string[] | undefined): Promise<AiAttachmentFile[]> {
  return ids?.length ? checkAiAttachments(ctx, ids) : [];
}

function sendQuotaHook(ctx: McpContext, markSent: () => Promise<void>) {
  return {
    beforeIrreversible: async () => {
      await emailToolDeps.consumeSendQuota(String(ctx.admin._id));
      await markSent();
    },
  };
}

export const listEmailTemplatesTool = defineTool({
  name: 'list_email_templates',
  title: 'List email templates',
  description: [
    'List the saved message templates (name and Markdown body) that admins reuse in emails and onboarding invites.',
    'Pass a template id as templateId to preview_email_to_user or preview_group_email to use its body; you still give the title.',
  ].join(' '),
  scope: 'admin.read',
  anyOf: TEMPLATE_PERMISSIONS,
  input: {},
  output: {
    templates: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        body: z.string().describe('Template body in Markdown, may contain placeholders like {{firstName}}.'),
        createdAt: dateIST,
      }),
    ),
  },
  annotations: READ_ONLY,
  audit: 'never',
  handler: async (_input: Record<string, never>, ctx: McpContext) => {
    const templates = await emailToolDeps.listTemplates(ctx.actor);
    const structured = {
      templates: templates.map((template) => ({
        id: template.id,
        name: template.name,
        body: template.content,
        createdAt: toDateIST(template.createdAt),
      })),
    };
    const summary = templates.length
      ? `${templates.length} template(s):\n${templates.map((template) => `- ${template.name} (id ${template.id})`).join('\n')}`
      : 'No templates are saved yet.';
    return { structured, summary };
  },
});

export const listConversationsTool = defineTool({
  name: 'list_conversations',
  title: 'List conversations with a person',
  description: [
    'List what an email to this person can reply to: earlier emails sent to them and their onboarding invites, newest first.',
    'canReply tells whether the thread can be continued. Pass an email id as replyToEmailId, or an onboarding id as replyToOnboardingId, to preview_email_to_user.',
  ].join(' '),
  scope: 'admin.read',
  anyOf: EMAIL,
  input: userRef,
  output: {
    conversations: z.array(
      z.object({
        kind: z.enum(['email', 'onboarding']),
        id: z.string(),
        subject: z.string().nullable(),
        date: dateIST.nullable(),
        canReply: z.boolean(),
      }),
    ),
  },
  annotations: READ_ONLY,
  audit: 'personal-data',
  handler: async (input: { userId?: string; email?: string }, ctx: McpContext) => {
    const userId = await resolveUserId(input);
    const threads = await emailToolDeps.threadsForUser(ctx.actor, userId);
    const conversations = threads.map((thread) => ({
      kind: thread.kind,
      id: thread.id,
      subject: thread.subject,
      date: maybeDateIST(thread.createdAt),
      canReply: thread.canReply,
    }));
    const summary = conversations.length
      ? conversations
          .map(
            (entry) =>
              `- ${entry.kind} "${entry.subject ?? '(no subject)'}" ${entry.date ? `on ${entry.date.ist}` : ''} (id ${entry.id})${entry.canReply ? '' : ' - cannot be replied to'}`,
          )
          .join('\n')
      : 'Nothing to reply to yet.';
    return { structured: { conversations }, summary, targetIds: [userId] };
  },
});

function userHistoryOut(item: UserHistoryItem) {
  return {
    id: item.id,
    subject: item.subject,
    status: item.status,
    recipients: item.combined ? `${item.recipientCount} people in one email` : 'this person',
    recipientCount: item.recipientCount,
    ccCount: item.ccCount,
    bccCount: item.bccCount,
    combined: item.combined,
    batchId: item.batchId,
    groupId: item.groupId,
    scheduledAt: toDateIST(item.scheduledAt),
    sentAt: maybeDateIST(item.sentAt),
    cancelledAt: maybeDateIST(item.cancelledAt),
    createdAt: toDateIST(item.createdAt),
    isReply: item.isReply,
    attachmentCount: item.attachmentCount,
    replyable: item.replyable,
    missingThread: item.missingThread,
    via: item.via,
    aiClient: item.mcpClientName,
    lastError: item.lastError,
  };
}

function groupHistoryOut(item: GroupHistoryItem) {
  return {
    id: item.id,
    kind: item.kind,
    subject: item.subject,
    status: item.status,
    recipients: item.kind === 'separate' ? `${item.recipients} separate emails` : `${item.recipients} people in one email`,
    recipientCount: item.recipients,
    addressing: item.addressing,
    sent: item.sent,
    pending: item.pending,
    failed: item.failed,
    cancelled: item.cancelled,
    scheduledAt: maybeDateIST(item.scheduledAt),
    lastSentAt: maybeDateIST(item.lastSentAt),
    createdAt: toDateIST(item.createdAt),
    sentBy: item.sentBy,
    isReply: item.isReply,
    attachmentCount: item.attachmentCount,
    replyable: item.replyable,
    missingThread: item.missingThread,
    via: item.via,
    aiClient: item.mcpClientName,
    lastError: item.lastError,
  };
}

interface ListSentInput {
  userId?: string;
  email?: string;
  groupId?: string;
  status?: HistoryStatus;
  limit: number;
  cursor?: string;
}

export const listSentEmailsTool = defineTool({
  name: 'list_sent_emails',
  title: 'List sent and scheduled emails',
  description: [
    'List emails sent or scheduled for one person (userId or email) or for one user group (groupId), newest first, paged with cursor.',
    'status filters by scheduled (waiting to be sent, including ones queued to go out within minutes), sent, failed or cancelled; for a group, an entry matches when any of its emails has that status.',
    'Returns id, subject, recipients summary, status, scheduled and sent time in UTC and IST, whether it is a reply, attachment count,',
    'replyable (can be replied to), missingThread (sent copies that cannot be replied to yet: run enable_replies) and via (ai or dashboard). Bodies are not included: use get_sent_email.',
    'For a group, id is the batch id of separate emails or the email id of a combined email; use it as replyToId in preview_group_email, or with cancel_scheduled_email or preview_scheduled_email_update.',
  ].join(' '),
  scope: 'admin.read',
  anyOf: EMAIL,
  input: {
    ...userRef,
    groupId: groupId.optional().describe('A user group\'s id, to list the group\'s emails instead of one person\'s.'),
    status: statusEnum.optional().describe('scheduled, sent, failed or cancelled. Leave out for all.'),
    limit,
    cursor,
  },
  output: {
    emails: z.array(
      z.object({
        id: z.string(),
        kind: z.enum(['separate', 'combined']).optional().describe('Group entries only: separate emails per member or one combined email.'),
        subject: z.string(),
        status: statusEnum.describe('For a group entry: scheduled while any email waits, else sent if any was sent, else failed, else cancelled.'),
        recipients: z.string().describe('Short description of who it went to.'),
        recipientCount: z.number().int(),
        ccCount: z.number().int().optional(),
        bccCount: z.number().int().optional(),
        combined: z.boolean().optional(),
        addressing: z.string().nullable().optional(),
        batchId: z.string().nullable().optional(),
        groupId: z.string().nullable().optional(),
        sent: z.number().int().optional(),
        pending: z.number().int().optional(),
        failed: z.number().int().optional(),
        cancelled: z.number().int().optional(),
        scheduledAt: dateIST.nullable(),
        sentAt: dateIST.nullable().optional(),
        lastSentAt: dateIST.nullable().optional(),
        cancelledAt: dateIST.nullable().optional(),
        createdAt: dateIST,
        sentBy: z.string().nullable().optional(),
        isReply: z.boolean(),
        attachmentCount: z.number().int(),
        replyable: z.boolean(),
        missingThread: z.union([z.boolean(), z.number().int()]).describe('Person: true when this sent email cannot be replied to yet. Group: how many sent copies cannot be replied to yet.'),
        via: z.enum(['ai', 'dashboard']),
        aiClient: z.string().nullable().describe('Name of the AI app that sent it, when via is ai.'),
        lastError: z.string().nullable(),
      }),
    ),
    total: z.number().int().describe('Matches across all pages.'),
    nextCursor: z.string().optional().describe('Pass as cursor to get the next page. Absent on the last page.'),
  },
  annotations: READ_ONLY,
  audit: 'personal-data',
  handler: async (input: ListSentInput, ctx: McpContext): Promise<ToolResult<Record<string, unknown>>> => {
    const page = { status: input.status, limit: input.limit, cursor: input.cursor };
    if (input.groupId) {
      if (input.userId || input.email) throw new ServiceError(400, 'Give a person or a groupId, not both.', 'invalid_input');
      const result = await emailToolDeps.pageEmailsForGroup(ctx.actor, input.groupId, page);
      const emails = result.items.map(groupHistoryOut);
      const lines = emails.map(
        (entry) =>
          `- "${entry.subject}" (${entry.kind}, ${entry.status}, ${entry.recipients}, ${entry.sent} sent, ${entry.pending} waiting, ${entry.failed} failed) created ${entry.createdAt.ist}, via ${entry.via} (id ${entry.id})`,
      );
      return {
        structured: { emails, total: result.total, nextCursor: result.nextCursor },
        summary: emails.length ? `${result.total} group email(s); showing ${emails.length}:\n${lines.join('\n')}${moreHint(result.nextCursor)}` : 'No emails match.',
        targetIds: [input.groupId],
        counts: { returned: emails.length },
      };
    }
    const userId = await resolveUserId(input);
    const result = await emailToolDeps.pageEmailsForUser(ctx.actor, userId, page);
    const emails = result.items.map(userHistoryOut);
    const lines = emails.map(
      (entry) =>
        `- "${entry.subject}" ${entry.status}${entry.sentAt ? ` ${entry.sentAt.ist}` : ` for ${entry.scheduledAt.ist}`}, via ${entry.via} (id ${entry.id})`,
    );
    return {
      structured: { emails, total: result.total, nextCursor: result.nextCursor },
      summary: emails.length ? `${result.total} email(s); showing ${emails.length}:\n${lines.join('\n')}${moreHint(result.nextCursor)}` : 'No emails match.',
      targetIds: [userId],
      counts: { returned: emails.length },
    };
  },
});

const personOutput = addressOutput.nullable();

export const getSentEmailTool = defineTool({
  name: 'get_sent_email',
  title: 'Get a sent email',
  description: [
    'Show one sent or scheduled email in full: subject, body (HTML and the Markdown it was written in), recipients, CC/BCC, attachment names,',
    'what it replies to, delivery result (accepted/refused addresses and the mail server reply), who sent it and via (ai or dashboard).',
    'Give emailId with the userId/email of a recipient, or with the groupId it was sent to. Use list_sent_emails to find the id.',
  ].join(' '),
  scope: 'admin.read',
  anyOf: EMAIL,
  input: {
    emailId: objectId('email').describe('The email id from list_sent_emails (for separate group emails, the id of one copy, not the batch id).'),
    ...userRef,
    groupId: groupId.optional().describe('The group the email was sent to. Give this or a person.'),
  },
  output: {
    id: z.string(),
    subject: z.string(),
    title: z.string(),
    subtitle: z.string().nullable(),
    status: statusEnum,
    to: personOutput,
    combined: z.boolean(),
    addressing: z.string().nullable(),
    recipients: z.array(addressOutput).nullable(),
    cc: z.array(z.string()),
    bcc: z.array(z.string()),
    bodyHtml: z.string(),
    bodyMarkdown: z.string().nullable(),
    attachments: z.array(z.object({ name: z.string(), sizeBytes: z.number() })),
    replyTo: z.object({ subject: z.string() }).nullable(),
    thread: z.object({ id: z.string(), subject: z.string().nullable() }).nullable().describe('The onboarding invite this replies to, if any.'),
    delivery: z
      .object({
        status: z.string(),
        accepted: z.array(z.string()),
        refused: z.array(z.string()),
        serverResponse: z.string().nullable(),
        error: z.string().nullable(),
        at: dateIST,
      })
      .nullable(),
    sentBy: personOutput,
    cancelledBy: personOutput,
    scheduledAt: dateIST,
    sentAt: dateIST.nullable(),
    cancelledAt: dateIST.nullable(),
    createdAt: dateIST,
    attempts: z.number().int(),
    lastError: z.string().nullable(),
    batch: z.object({ id: z.string(), total: z.number().int(), pending: z.number().int() }).nullable(),
    via: z.enum(['ai', 'dashboard']),
    aiClient: z.string().nullable(),
  },
  annotations: READ_ONLY,
  audit: 'personal-data',
  handler: async (input: { emailId: string; userId?: string; email?: string; groupId?: string }, ctx: McpContext) => {
    const detail = input.groupId && !input.userId && !input.email
      ? await emailToolDeps.getEmailForGroup(ctx.actor, input.groupId, input.emailId)
      : await emailToolDeps.getEmailForUser(ctx.actor, await resolveUserId(input), input.emailId);
    const structured = {
      id: detail.id,
      subject: detail.subject,
      title: detail.title,
      subtitle: detail.subtitle,
      status: detail.status === ScheduledEmailStatus.Pending ? 'scheduled' : detail.status,
      to: detail.to,
      combined: detail.combined,
      addressing: detail.addressing,
      recipients: detail.recipients as Array<{ name: string; email: string }> | null,
      cc: detail.cc,
      bcc: detail.bcc,
      bodyHtml: detail.contentHtml,
      bodyMarkdown: detail.contentMarkdown,
      attachments: detail.attachments,
      replyTo: detail.replyTo,
      thread: detail.thread ? { id: detail.thread.id, subject: detail.thread.subject } : null,
      delivery: detail.delivery
        ? {
            status: String(detail.delivery.status),
            accepted: (detail.delivery.accepted ?? []).map(String),
            refused: (detail.delivery.rejected ?? []).map(String),
            serverResponse: detail.delivery.serverResponse,
            error: detail.delivery.error,
            at: toDateIST(detail.delivery.at),
          }
        : null,
      sentBy: detail.sentBy,
      cancelledBy: detail.cancelledBy,
      scheduledAt: toDateIST(detail.scheduledAt),
      sentAt: maybeDateIST(detail.sentAt),
      cancelledAt: maybeDateIST(detail.cancelledAt),
      createdAt: toDateIST(detail.createdAt),
      attempts: detail.attempts,
      lastError: detail.lastError,
      batch: detail.batch,
      via: detail.createdVia === 'ai' ? 'ai' : 'dashboard',
      aiClient: detail.mcpClientName ?? null,
    };
    const lines = [
      `Subject: ${structured.subject}`,
      `Status: ${structured.status}${structured.sentAt ? ` (sent ${structured.sentAt.ist})` : ` (for ${structured.scheduledAt.ist})`}`,
      `To: ${structured.to ? addressText(structured.to) : (structured.recipients ?? []).map(addressText).join(', ')}`,
    ];
    if (structured.cc.length) lines.push(`Cc: ${structured.cc.join(', ')}`);
    if (structured.bcc.length) lines.push(`Bcc: ${structured.bcc.join(', ')}`);
    lines.push(`Via: ${structured.via}${structured.aiClient ? ` (${structured.aiClient})` : ''}`);
    if (structured.bodyMarkdown) lines.push('--- Body (Markdown) ---', structured.bodyMarkdown, '--- End ---');
    return { structured, summary: lines.join('\n'), targetIds: [detail.id] };
  },
});

interface PreviewUserInput {
  userId?: string;
  email?: string;
  title: string;
  body?: string;
  subtitle?: string;
  templateId?: string;
  cc?: string[];
  bcc?: string[];
  replyToEmailId?: string;
  replyToOnboardingId?: string;
  sendAt?: string;
  attachmentIds?: string[];
}

export const previewEmailToUserTool = defineTool({
  name: 'preview_email_to_user',
  title: 'Preview email to a person',
  description: [
    'Prepare an email to one person and show exactly how it will look, without sending it.',
    'body is Markdown, converted and cleaned exactly like the dashboard composer; placeholders like {{firstName}} are filled in.',
    'To continue a conversation, give replyToEmailId or replyToOnboardingId from list_conversations: the subject becomes "Re: ..." and the email is threaded.',
    `sendAt schedules it (ISO 8601 with an offset, e.g. ${SEND_AT_EXAMPLE}); the preview shows the time in IST.`,
    'To attach documents, call create_upload_link, let the user upload the files, then pass the attachmentIds from list_upload_link_files.',
    'Returns the rendered email, recipients, attachments, schedule, notIncluded and a confirmationToken valid for 15 minutes. Show the preview to the user, and only after they agree call send_email_to_user with the token.',
    askOptionalFirst('CC, BCC, subtitle, a scheduled send time, documents to attach'),
  ].join(' '),
  scope: 'admin.write',
  anyOf: EMAIL,
  input: {
    ...userRef,
    ...composeInput,
    replyToEmailId: objectId('email').optional().describe('Reply to this earlier email (id from list_conversations).'),
    replyToOnboardingId: objectId('onboarding').optional().describe('Reply in the thread of this onboarding invite (id from list_conversations).'),
    attachmentIds: attachmentIdsInput,
  },
  output: {
    preview: previewOutput,
    recipients: recipientsOutput,
    attachments: attachedFilesOutput,
    schedule: scheduleOutput,
    userId: z.string(),
    ...notIncludedShape,
    ...confirmationShape,
  },
  annotations: PREVIEW_ANNOTATIONS,
  audit: 'always',
  handler: async (input: PreviewUserInput, ctx: McpContext) => {
    const userId = await resolveUserId(input);
    const files = await checkAiAttachments(ctx, input.attachmentIds);
    const prepared = await emailToolDeps.prepareUserEmail(ctx.actor, {
      userId,
      title: input.title,
      subtitle: input.subtitle,
      ...bodyInput(input),
      cc: notEmpty(input.cc),
      bcc: notEmpty(input.bcc),
      sendAt: input.sendAt,
      replyToEmailId: input.replyToEmailId,
      onboardingId: input.replyToOnboardingId,
      attachmentIds: files.map((file) => file.attachmentId),
    });
    const { confirmationToken, expiresAt } = await createConfirmation(ctx, 'send_email_to_user', prepared);
    const notIncluded = userEmailNotIncluded(prepared);
    const structured = {
      preview: previewOf(prepared.rendered),
      recipients: recipientsOf(prepared.rendered),
      attachments: files,
      schedule: maybeDateIST(prepared.email.scheduledAt),
      userId: prepared.userId,
      notIncluded,
      confirmationToken,
      expiresAt: toDateIST(expiresAt),
    };
    const summary = [
      `Email preview for ${addressText(prepared.recipient)}. Nothing has been sent.`,
      ...renderedLines(prepared.rendered),
      ...attachmentLines(files),
      scheduleLine(prepared.email.scheduledAt),
      ...notIncludedLines(notIncluded),
      ...emailTextBlock(prepared.rendered),
      `The confirmation token expires at ${toDateIST(expiresAt).ist}.`,
      CONFIRM_LINE,
    ].join('\n');
    return { structured, summary, targetIds: [prepared.userId] };
  },
});

async function userSendStatus(result: emailsService.UserEmailResult): Promise<string> {
  if (result.scheduled) return 'scheduled';
  if (result.sent) return 'sent';
  if (result.queued) return 'queued';
  const record = await ScheduledEmail.findById(result.id, { status: 1 }).lean();
  return record?.status === ScheduledEmailStatus.Pending ? 'retrying' : 'failed';
}

export const sendEmailToUserTool = defineTool({
  name: 'send_email_to_user',
  title: 'Send email to a person',
  description: [
    'Send (or schedule) the email prepared by preview_email_to_user.',
    SEND_RULES,
    'Returns the email id and status: sent, scheduled (with the time in IST), queued (goes out within about 5 minutes),',
    'retrying (the mail server refused it this time; it is tried again automatically) or failed, with the error.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: EMAIL,
  input: { confirmationToken: confirmationTokenInput('preview_email_to_user') },
  output: {
    emailId: z.string(),
    status: z.enum(['sent', 'scheduled', 'queued', 'retrying', 'failed']),
    scheduledAt: dateIST.optional(),
    error: z.string().optional(),
    recipient: addressOutput,
    subject: z.string(),
  },
  annotations: SEND_ANNOTATIONS,
  audit: 'always',
  handler: async (input: { confirmationToken: string }, ctx: McpContext) => {
    const result = await consumeConfirmation(
      ctx,
      'send_email_to_user',
      input.confirmationToken,
      async (prepared: PreparedUserEmail, markSent) => {
        await recheckAttachments(ctx, prepared.email.attachmentIds);
        const sent = await emailToolDeps.executeUserEmail(ctx.actor, prepared, sendMeta(ctx), sendQuotaHook(ctx, markSent));
        const out: Record<string, unknown> = {
          emailId: sent.id,
          status: await userSendStatus(sent),
          recipient: prepared.recipient,
          subject: prepared.rendered.subject,
        };
        if (sent.scheduledAt) out.scheduledAt = toDateIST(sent.scheduledAt);
        if (sent.error) out.error = sent.error;
        return out;
      },
    );
    const who = addressText(result.recipient as { name: string; email: string });
    const status = result.status as string;
    const messages: Record<string, string> = {
      sent: `Email "${result.subject}" sent to ${who}.`,
      scheduled: `Email "${result.subject}" to ${who} is scheduled for ${(result.scheduledAt as { ist: string } | undefined)?.ist}.`,
      queued: `Email "${result.subject}" to ${who} is queued and goes out within about 5 minutes.`,
      retrying: `The mail server did not accept "${result.subject}" for ${who} this time (${result.error}). It will be tried again automatically.`,
      failed: `Email "${result.subject}" to ${who} failed: ${result.error}`,
    };
    return {
      structured: result,
      summary: `${messages[status]} Email id ${result.emailId}.`,
      targetIds: [String(result.emailId)],
    };
  },
});

interface PreviewGroupInput {
  groupId: string;
  mode: 'separate' | 'combined';
  addressing?: 'to' | 'bcc';
  title: string;
  body?: string;
  subtitle?: string;
  templateId?: string;
  cc?: string[];
  bcc?: string[];
  memberCc?: Record<string, string[]>;
  replyToId?: string;
  onlyMembers?: string[];
  sendAt?: string;
  attachmentIds?: string[];
}

async function resolveMemberCc(raw: Record<string, string[]> | undefined): Promise<Record<string, string[]> | undefined> {
  if (!raw || !Object.keys(raw).length) return undefined;
  const keys = Object.keys(raw);
  const values = [...new Set(Object.values(raw).flat())];
  const members = await resolveRefs(keys, 'member in memberCc');
  const people = await resolveRefs(values, 'person to CC');
  const out: Record<string, string[]> = {};
  for (const key of keys) {
    const memberId = members.get(key)!;
    const ids = (raw[key] ?? []).map((ref) => people.get(ref)!);
    out[memberId] = [...new Set([...(out[memberId] ?? []), ...ids])];
  }
  return out;
}

async function explainNotMembers(err: unknown): Promise<never> {
  if (err instanceof ServiceError && err.reason === 'not_members') {
    const ids = ((err.extra?.userIds as string[] | undefined) ?? []).map(String);
    const names = await peopleNames(ids);
    throw new ServiceError(
      400,
      `These people are not in this group: ${names.join(', ')}. Use get_user_group to see the members, or add_group_members first.`,
      'not_members',
    );
  }
  throw err;
}

export const previewGroupEmailTool = defineTool({
  name: 'preview_group_email',
  title: 'Preview group email',
  description: [
    'Prepare an email to a user group and show exactly how it will look, without sending it.',
    'mode separate sends each member their own email (placeholders like {{firstName}} and the group\'s custom fields work, memberCc adds people to CC per member);',
    'mode combined sends one email to everyone, with addressing to (everyone sees each other) or bcc (members hidden).',
    'onlyMembers limits it to some members (user ids or emails), e.g. only those who have not submitted their onboarding; people whose accounts no longer exist are listed in skippedMembers.',
    'replyToId (an id from list_sent_emails for this group) sends it as a reply in the earlier thread; members without a thread get a new email (unthreaded).',
    `sendAt schedules it (ISO 8601 with an offset, e.g. ${SEND_AT_EXAMPLE}); the preview shows the time in IST.`,
    'To attach documents (the same files for every member), call create_upload_link, let the user upload the files, then pass the attachmentIds from list_upload_link_files.',
    'Returns the recipient list with each one\'s CC, one rendered sample, attachments, thread counts, notIncluded and a confirmationToken valid for 15 minutes.',
    'Show the preview to the user, and only after they agree call send_group_email with the token.',
    askOptionalFirst('CC, BCC, per-member CC in separate mode, subtitle, a scheduled send time, documents to attach'),
  ].join(' '),
  scope: 'admin.write',
  anyOf: EMAIL,
  input: {
    groupId,
    mode: z.enum(['separate', 'combined']).describe('separate: one email per member. combined: one email to all members.'),
    addressing: z.enum(['to', 'bcc']).optional().describe('Combined mode only: to (members see each other, default) or bcc (members hidden).'),
    ...composeInput,
    memberCc: z
      .record(z.string().max(254), z.array(z.string().max(254)).max(MAX_MEMBER_CC))
      .optional()
      .describe(`Separate mode only: extra CC per member, as {member userId or email: [userIds or emails of people to CC]}. The people to CC must exist as users; at most ${MAX_MEMBER_CC} per member.`),
    replyToId: objectId('email or batch').optional().describe('Reply to this earlier group email (id from list_sent_emails with groupId).'),
    onlyMembers: z
      .array(z.string().max(254))
      .min(1)
      .max(300)
      .optional()
      .describe('Send only to these members (user ids or emails). Leave out to send to everyone in the group.'),
    attachmentIds: attachmentIdsInput,
  },
  output: {
    groupId: z.string(),
    groupName: z.string(),
    mode: z.enum(['separate', 'combined']),
    addressing: z.enum(['to', 'bcc']).optional(),
    recipientCount: z.number().int(),
    recipients: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string(), cc: z.array(z.string()) })),
    skippedMembers: z.array(z.string()).describe('User ids in onlyMembers whose accounts no longer exist; they get nothing.'),
    sample: z
      .object({
        subject: z.string(),
        text: z.string(),
        html: z.string(),
        inReplyTo: z.string().optional(),
        to: z.array(addressOutput),
        cc: z.array(z.string()),
        bcc: z.array(z.string()),
      })
      .describe('Separate mode: the first member\'s email. Combined mode: the one email.'),
    threaded: z.number().int().optional().describe('Replies only: members whose email continues the earlier thread.'),
    unthreaded: z.number().int().optional().describe('Replies only: members who get a new email because they have no thread.'),
    attachments: attachedFilesOutput,
    schedule: scheduleOutput,
    ...notIncludedShape,
    ...confirmationShape,
  },
  annotations: PREVIEW_ANNOTATIONS,
  audit: 'always',
  handler: async (input: PreviewGroupInput, ctx: McpContext) => {
    const memberCc = await resolveMemberCc(input.memberCc);
    const only = input.onlyMembers ? await resolveRefs(input.onlyMembers, 'member in onlyMembers') : undefined;
    const files = await checkAiAttachments(ctx, input.attachmentIds);
    const prepared = await emailToolDeps
      .prepareGroupEmail(ctx.actor, {
        groupId: input.groupId,
        mode: input.mode,
        addressing: input.mode === 'combined' ? input.addressing : undefined,
        title: input.title,
        subtitle: input.subtitle,
        ...bodyInput(input),
        cc: notEmpty(input.cc),
        bcc: notEmpty(input.bcc),
        sendAt: input.sendAt,
        memberCc,
        replyToId: input.replyToId,
        onlyMembers: only ? [...new Set(input.onlyMembers!.map((ref) => only.get(ref)!))] : undefined,
        attachmentIds: files.map((file) => file.attachmentId),
      })
      .catch(explainNotMembers);
    const { confirmationToken, expiresAt } = await createConfirmation(ctx, 'send_group_email', prepared);
    const skippedMembers = prepared.skippedMembers ?? [];
    const notIncluded = groupEmailNotIncluded(prepared, Boolean(memberCc && Object.keys(memberCc).length));
    const structured: Record<string, unknown> = {
      groupId: prepared.groupId,
      groupName: prepared.groupName,
      mode: prepared.mode,
      recipientCount: prepared.recipients.length,
      recipients: prepared.recipients,
      skippedMembers,
      sample: { ...previewOf(prepared.sample), ...recipientsOf(prepared.sample) },
      attachments: files,
      schedule: maybeDateIST(prepared.compose.scheduledAt),
      notIncluded,
      confirmationToken,
      expiresAt: toDateIST(expiresAt),
    };
    if (prepared.addressing) structured.addressing = prepared.addressing;
    if (prepared.threaded !== undefined) structured.threaded = prepared.threaded;
    if (prepared.unthreaded !== undefined) structured.unthreaded = prepared.unthreaded;

    const shown = prepared.recipients.slice(0, TEXT_RECIPIENT_LINES).map(
      (recipient) => `- ${addressText(recipient)}${recipient.cc.length ? ` (cc ${recipient.cc.join(', ')})` : ''}`,
    );
    const more = prepared.recipients.length - shown.length;
    const lines = [
      `Group email preview for "${prepared.groupName}": ${prepared.mode === 'separate' ? 'a separate email to each of' : prepared.addressing === 'bcc' ? 'one BCC email to' : 'one email to'} ${prepared.recipients.length} member(s). Nothing has been sent.`,
      'Recipients:',
      ...shown,
    ];
    if (more > 0) lines.push(`- and ${more} more (see recipients)`);
    if (skippedMembers.length) lines.push(`Skipped (account no longer exists): ${skippedMembers.join(', ')}`);
    if (prepared.replyToId) {
      lines.push(
        prepared.mode === 'separate'
          ? `Reply: ${prepared.threaded ?? 0} threaded, ${prepared.unthreaded ?? 0} get a new email (unthreaded).`
          : 'Reply: threaded as a reply to the earlier email.',
      );
    }
    lines.push(...attachmentLines(files));
    lines.push(scheduleLine(prepared.compose.scheduledAt));
    lines.push(...notIncludedLines(notIncluded));
    lines.push(prepared.mode === 'separate' ? 'Sample (first member):' : 'The email:');
    lines.push(...renderedLines(prepared.sample), ...emailTextBlock(prepared.sample));
    lines.push(`The confirmation token expires at ${toDateIST(expiresAt).ist}.`, CONFIRM_LINE);
    return {
      structured,
      summary: lines.join('\n'),
      targetIds: [prepared.groupId],
      counts: { recipients: prepared.recipients.length },
    };
  },
});

export const sendGroupEmailTool = defineTool({
  name: 'send_group_email',
  title: 'Send group email',
  description: [
    'Send (or schedule) the group email prepared by preview_group_email.',
    SEND_RULES,
    'If the group changed since the preview (someone removed or added), it refuses with reason recipients_changed naming them: run the preview again.',
    'Returns the batch id (separate) or email id (combined), sentNow, queued (the rest go out within about 5 minutes), failed, threaded/unthreaded counts for replies and skippedMembers.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: EMAIL,
  input: { confirmationToken: confirmationTokenInput('preview_group_email') },
  output: {
    mode: z.enum(['separate', 'combined']),
    groupId: z.string(),
    groupName: z.string(),
    batchId: z.string().optional(),
    emailId: z.string().optional(),
    total: z.number().int().describe('Recipients.'),
    scheduled: z.boolean(),
    scheduledAt: dateIST.optional(),
    sentNow: z.number().int().describe('Emails delivered during this call.'),
    queued: z.number().int().describe('Emails still waiting; they go out within about 5 minutes.'),
    failed: z.number().int(),
    threaded: z.number().int().optional(),
    unthreaded: z.number().int().optional(),
    skippedMembers: z.array(z.string()),
    error: z.string().optional(),
  },
  annotations: SEND_ANNOTATIONS,
  audit: 'always',
  handler: async (input: { confirmationToken: string }, ctx: McpContext) => {
    const result = await consumeConfirmation(
      ctx,
      'send_group_email',
      input.confirmationToken,
      async (prepared: PreparedGroupEmail, markSent) => {
        await recheckAttachments(ctx, prepared.attachmentIds);
        const sent = await emailToolDeps.executeGroupEmail(
          ctx.actor,
          prepared,
          { ...sendMeta(ctx), startedAt: ctx.startedAt ?? Date.now() },
          sendQuotaHook(ctx, markSent),
        );
        const out: Record<string, unknown> = {
          mode: sent.mode,
          groupId: prepared.groupId,
          groupName: prepared.groupName,
          total: sent.total,
          scheduled: sent.scheduled,
          sentNow: sent.sentNow,
          queued: sent.queued,
          failed: sent.failed,
          skippedMembers: prepared.skippedMembers ?? [],
        };
        if (sent.batchId) out.batchId = sent.batchId;
        if (sent.id) out.emailId = sent.id;
        if (sent.scheduledAt) out.scheduledAt = toDateIST(sent.scheduledAt);
        if (sent.threaded !== undefined) out.threaded = sent.threaded;
        if (sent.unthreaded !== undefined) out.unthreaded = sent.unthreaded;
        if (sent.error) out.error = sent.error;
        return out;
      },
    );
    const r = result as Record<string, any>;
    const lines: string[] = [];
    if (r.scheduled) {
      lines.push(`Group email to "${r.groupName}" scheduled for ${r.scheduledAt?.ist} (${r.total} recipient(s)).`);
    } else {
      const unit = r.mode === 'separate' ? 'email(s)' : 'email';
      lines.push(`Group email to "${r.groupName}": ${r.sentNow} ${unit} sent now.`);
      if (r.queued) lines.push(`${r.queued} ${unit} queued: the rest go out within about 5 minutes.`);
      if (r.failed) lines.push(`${r.failed} failed.${r.error ? ` ${r.error}` : ''}`);
    }
    if (r.threaded !== undefined) lines.push(`${r.threaded} threaded, ${r.unthreaded ?? 0} unthreaded.`);
    if (r.skippedMembers?.length) lines.push(`Skipped (account no longer exists): ${r.skippedMembers.join(', ')}`);
    lines.push(r.batchId ? `Batch id ${r.batchId}.` : `Email id ${r.emailId}.`);
    return {
      structured: result,
      summary: lines.join('\n'),
      targetIds: [String(r.batchId ?? r.emailId)],
      counts: { total: r.total, sentNow: r.sentNow, queued: r.queued, failed: r.failed },
    };
  },
});

interface CancelInput {
  emailId?: string;
  userId?: string;
  email?: string;
  batchId?: string;
  groupId?: string;
}

export const cancelScheduledEmailTool = defineTool({
  name: 'cancel_scheduled_email',
  title: 'Cancel a scheduled email',
  description: [
    'Cancel an email that has not been sent yet, so it never goes out. Ask the user first and cancel only after they agree.',
    'Give emailId with the person\'s userId or email; or batchId (separate group emails, cancels every copy still waiting); or groupId with emailId (a combined group email).',
    'Emails already sent, or being sent right now, cannot be cancelled. Returns how many emails were cancelled. Use list_sent_emails with status scheduled to find them.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: EMAIL,
  input: {
    emailId: objectId('email').optional().describe('The email id (from list_sent_emails).'),
    ...userRef,
    batchId: objectId('batch').optional().describe('Batch id of separate group emails (the id list_sent_emails shows for a separate group entry).'),
    groupId: groupId.optional().describe('The group a combined email was sent to; give with emailId.'),
  },
  output: {
    cancelled: z.number().int().describe('Emails cancelled by this call.'),
    total: z.number().int().optional().describe('Batch only: emails in the batch.'),
    stillSending: z.number().int().optional().describe('Batch only: emails being sent right now that could not be stopped.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  audit: 'always',
  handler: async (input: CancelInput, ctx: McpContext): Promise<ToolResult<Record<string, unknown>>> => {
    if (input.batchId) {
      const result = await emailToolDeps.cancelBatch(ctx.actor, input.batchId);
      return {
        structured: { cancelled: result.cancelled, total: result.total, stillSending: result.stillSending },
        summary: `Cancelled ${result.cancelled} of ${result.total} email(s) in the batch.${result.stillSending ? ` ${result.stillSending} could not be stopped (being sent now).` : ''}`,
        targetIds: [input.batchId],
        counts: { cancelled: result.cancelled },
      };
    }
    if (!input.emailId) throw new ServiceError(400, 'Give emailId (with a person or groupId) or batchId.', 'invalid_input');
    if (input.groupId && !input.userId && !input.email) {
      await emailToolDeps.cancelForGroup(ctx.actor, input.groupId, input.emailId);
    } else {
      await emailToolDeps.cancelForUser(ctx.actor, await resolveUserId(input), input.emailId);
    }
    return {
      structured: { cancelled: 1 },
      summary: `Cancelled the scheduled email ${input.emailId}. It will not be sent.`,
      targetIds: [input.emailId],
      counts: { cancelled: 1 },
    };
  },
});

type UpdateTarget =
  | { kind: 'user'; userId: string; emailId: string }
  | { kind: 'combined'; groupId: string; emailId: string }
  | { kind: 'batch'; batchId: string };

interface PreviewUpdateInput extends CancelInput {
  title?: string;
  body?: string;
  subtitle?: string;
  templateId?: string;
  cc?: string[];
  bcc?: string[];
  sendAt?: string;
  attachmentIds?: string[];
  addressing?: 'to' | 'bcc';
}

type StoredUpdate =
  | { kind: 'user'; aiAttachmentIds: string[]; update: PreparedUserEmailUpdate }
  | { kind: 'combined'; aiAttachmentIds: string[]; update: PreparedGroupEmailUpdate }
  | { kind: 'batch'; aiAttachmentIds: string[]; update: PreparedBatchUpdate };

async function resolveUpdateTarget(input: CancelInput): Promise<UpdateTarget> {
  if (input.batchId) return { kind: 'batch', batchId: input.batchId };
  if (!input.emailId) throw new ServiceError(400, 'Give emailId (with a person or groupId) or batchId.', 'invalid_input');
  if (input.groupId && !input.userId && !input.email) return { kind: 'combined', groupId: input.groupId, emailId: input.emailId };
  return { kind: 'user', userId: await resolveUserId(input), emailId: input.emailId };
}

function editableFor(ctx: McpContext, target: UpdateTarget): Promise<EditableEmail> {
  if (target.kind === 'batch') return emailToolDeps.getEditableBatch(ctx.actor, target.batchId);
  if (target.kind === 'combined') return emailToolDeps.getEditableGroupEmail(ctx.actor, target.groupId, target.emailId);
  return emailToolDeps.getEditableUserEmail(ctx.actor, target.userId, target.emailId);
}

async function updateAttachments(ctx: McpContext, input: PreviewUpdateInput, current: EditableEmail) {
  const onEmail = current.attachments.map((file) => ({ attachmentId: file.id, name: file.name, size: file.sizeBytes }));
  if (input.attachmentIds === undefined) return { ids: onEmail.map((file) => file.attachmentId), files: onEmail, added: [] as string[] };
  const ids = [...new Set(input.attachmentIds)];
  const kept = new Map(onEmail.map((file) => [file.attachmentId, file]));
  const added = ids.filter((id) => !kept.has(id));
  const addedFiles = new Map((await checkAiAttachments(ctx, added)).map((file) => [file.attachmentId, file]));
  return { ids, files: ids.map((id) => kept.get(id) ?? addedFiles.get(id)!), added };
}

function updateContent(input: PreviewUpdateInput, current: EditableEmail) {
  const body = input.body !== undefined && input.body.trim()
    ? { markdown: input.body }
    : input.templateId
      ? { templateId: input.templateId }
      : { markdown: current.contentMarkdown };
  const schedule = input.sendAt !== undefined ? { sendAt: input.sendAt } : { scheduledAt: new Date(current.scheduledAt).toISOString() };
  return {
    title: input.title ?? current.title,
    subtitle: input.subtitle !== undefined ? input.subtitle : current.subtitle ?? undefined,
    ...body,
    cc: notEmpty(input.cc ?? current.cc),
    bcc: notEmpty(input.bcc ?? current.bcc),
    ...schedule,
  };
}

function updateNotIncluded(files: unknown[], compose: { cc?: string[]; bcc?: string[]; subtitle?: string }): string[] {
  const items = files.length ? [] : [NO_ATTACHMENTS_LINE];
  if (!compose.cc?.length) items.push('No CC');
  if (!compose.bcc?.length) items.push('No BCC');
  if (!compose.subtitle?.trim()) items.push('No subtitle');
  return items;
}

export const previewScheduledEmailUpdateTool = defineTool({
  name: 'preview_scheduled_email_update',
  title: 'Preview changes to a scheduled email',
  description: [
    'Prepare changes to an email that is scheduled and not sent yet, and show exactly how it will look, without changing it.',
    'Give emailId with the person\'s userId or email; or batchId (separate group emails: changes every copy still waiting, re-filling placeholders such as {{firstName}} for each person and keeping each person\'s own CC, files and thread); or groupId with emailId (a combined group email).',
    'Only give what changes: anything left out stays as it is. cc, bcc or attachmentIds replace the whole list (an empty list removes them); an empty subtitle removes it.',
    `sendAt moves it (ISO 8601 with an offset, e.g. ${SEND_AT_EXAMPLE}); it must stay in the future. The recipients and the conversation it replies in stay the same.`,
    'New files must come from create_upload_link; files already on the email can be kept.',
    'Emails already sent, cancelled, failed or being sent right now cannot be changed (reason not_editable). Use list_sent_emails with status scheduled to find them.',
    'Returns the rendered email, recipients, attachments, schedule, notIncluded and a confirmationToken valid for 15 minutes. Show the preview to the user, and only after they agree call update_scheduled_email with the token.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: EMAIL,
  input: {
    emailId: objectId('email').optional().describe('The email id (from list_sent_emails).'),
    ...userRef,
    batchId: objectId('batch').optional().describe('Batch id of separate group emails (the id list_sent_emails shows for a separate group entry).'),
    groupId: groupId.optional().describe('The group a combined email was sent to; give with emailId.'),
    title: composeInput.title.optional(),
    body: composeInput.body,
    subtitle: composeInput.subtitle,
    templateId: composeInput.templateId,
    cc: composeInput.cc,
    bcc: composeInput.bcc,
    sendAt: z.string().max(64).optional().describe(`New send time, ISO 8601 with a timezone offset, e.g. ${SEND_AT_EXAMPLE}. Leave out to keep the current time.`),
    attachmentIds: attachmentIdsInput,
    addressing: z.enum(['to', 'bcc']).optional().describe('Combined group email only: to (members see each other) or bcc (members hidden).'),
  },
  output: {
    kind: z.enum(['user', 'combined', 'batch']),
    emailId: z.string().optional(),
    batchId: z.string().optional(),
    preview: previewOutput,
    recipients: recipientsOutput,
    recipientCount: z.number().int().describe('People who get the changed email.'),
    attachments: attachedFilesOutput,
    schedule: dateIST,
    ...notIncludedShape,
    ...confirmationShape,
  },
  annotations: PREVIEW_ANNOTATIONS,
  audit: 'always',
  handler: async (input: PreviewUpdateInput, ctx: McpContext) => {
    const target = await resolveUpdateTarget(input);
    if (input.addressing && target.kind !== 'combined') {
      throw new ServiceError(400, 'addressing only applies to a combined group email.', 'invalid_input');
    }
    const current = await editableFor(ctx, target);
    const files = await updateAttachments(ctx, input, current);
    const content = updateContent(input, current);

    let stored: StoredUpdate;
    let rendered: RenderedEmail;
    let recipientCount: number;
    let scheduledAt: string;
    let compose: { cc?: string[]; bcc?: string[]; subtitle?: string };
    if (target.kind === 'user') {
      const update = await emailToolDeps.prepareUserEmailUpdate(ctx.actor, {
        userId: target.userId,
        emailId: target.emailId,
        ...content,
        replyToEmailId: current.replyTo?.kind === 'email' ? current.replyTo.id : undefined,
        onboardingId: current.replyTo?.kind === 'onboarding' ? current.replyTo.id : undefined,
        attachmentIds: files.ids,
      });
      stored = { kind: 'user', aiAttachmentIds: files.added, update };
      rendered = update.prepared.rendered;
      recipientCount = 1;
      scheduledAt = update.prepared.email.scheduledAt!;
      compose = update.prepared.email;
    } else if (target.kind === 'combined') {
      const update = await emailToolDeps.prepareGroupEmailUpdate(ctx.actor, {
        groupId: target.groupId,
        emailId: target.emailId,
        addressing: input.addressing,
        ...content,
        attachmentIds: files.ids,
      });
      stored = { kind: 'combined', aiAttachmentIds: files.added, update };
      rendered = update.sample;
      recipientCount = update.recipients.length;
      scheduledAt = update.compose.scheduledAt;
      compose = update.compose;
    } else {
      const update = await emailToolDeps.prepareBatchUpdate(ctx.actor, { batchId: target.batchId, ...content, attachmentIds: files.ids });
      stored = { kind: 'batch', aiAttachmentIds: files.added, update };
      rendered = update.sample;
      recipientCount = update.recipients.length;
      scheduledAt = update.compose.scheduledAt;
      compose = update.compose;
    }

    const { confirmationToken, expiresAt } = await createConfirmation(ctx, 'update_scheduled_email', stored);
    const notIncluded = updateNotIncluded(files.files, compose);
    const structured: Record<string, unknown> = {
      kind: target.kind,
      preview: previewOf(rendered),
      recipients: recipientsOf(rendered),
      recipientCount,
      attachments: files.files,
      schedule: toDateIST(scheduledAt),
      notIncluded,
      confirmationToken,
      expiresAt: toDateIST(expiresAt),
    };
    if (target.kind === 'batch') structured.batchId = target.batchId;
    else structured.emailId = target.emailId;

    const who = target.kind === 'user'
      ? 'this email'
      : target.kind === 'combined'
        ? `this combined email to ${recipientCount} people`
        : `the ${recipientCount} email(s) in this batch that have not been sent yet`;
    const summary = [
      `Preview of the changes to ${who}. Nothing has been changed yet.`,
      ...(target.kind === 'batch' ? ['Sample (first person still waiting):'] : []),
      ...renderedLines(rendered),
      ...attachmentLines(files.files),
      `Scheduled for: ${toDateIST(scheduledAt).ist}`,
      ...notIncludedLines(notIncluded),
      ...emailTextBlock(rendered),
      `The confirmation token expires at ${toDateIST(expiresAt).ist}.`,
      'Show this preview to the user and save the changes only after they confirm.',
    ].join('\n');
    return {
      structured,
      summary,
      targetIds: [target.kind === 'batch' ? target.batchId : target.emailId],
      counts: { recipients: recipientCount },
    };
  },
});

export const updateScheduledEmailTool = defineTool({
  name: 'update_scheduled_email',
  title: 'Save changes to a scheduled email',
  description: [
    'Save the changes prepared by preview_scheduled_email_update. The email stays scheduled; nothing is sent now.',
    'Show the preview to the user first and call this only after they explicitly agree; never invent a token. The changes are taken from the preview; run the preview again to change anything.',
    'Calling again with the same token after a success returns the same result without changing anything more.',
    'If the email was sent, cancelled or started sending after the preview, nothing is changed and the result has reason not_editable.',
    'For a batch, returns how many copies were changed (updated) and how many were already being sent (notUpdated).',
  ].join(' '),
  scope: 'admin.write',
  anyOf: EMAIL,
  input: { confirmationToken: confirmationTokenInput('preview_scheduled_email_update') },
  output: {
    kind: z.enum(['user', 'combined', 'batch']),
    emailId: z.string().optional(),
    batchId: z.string().optional(),
    updated: z.number().int().describe('Emails changed by this call.'),
    notUpdated: z.number().int().optional().describe('Batch only: copies still waiting that could not be changed because they were being sent.'),
    scheduledAt: dateIST,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  audit: 'always',
  handler: async (input: { confirmationToken: string }, ctx: McpContext) => {
    const result = await consumeConfirmation(
      ctx,
      'update_scheduled_email',
      input.confirmationToken,
      async (stored: StoredUpdate, markSent) => {
        await recheckAttachments(ctx, stored.aiAttachmentIds);
        const hooks = { beforeIrreversible: markSent };
        const meta = sendMeta(ctx);
        try {
          if (stored.kind === 'batch') {
            const saved = await emailToolDeps.executeBatchUpdate(ctx.actor, stored.update, meta, hooks);
            return {
              kind: 'batch',
              batchId: saved.batchId,
              updated: saved.updated,
              notUpdated: saved.notUpdated,
              scheduledAt: toDateIST(saved.scheduledAt),
            };
          }
          const saved = stored.kind === 'combined'
            ? await emailToolDeps.executeGroupEmailUpdate(ctx.actor, stored.update, meta, hooks)
            : await emailToolDeps.executeUserEmailUpdate(ctx.actor, stored.update, meta, hooks);
          return { kind: stored.kind, emailId: saved.id, updated: 1, scheduledAt: toDateIST(saved.scheduledAt) };
        } catch (err) {
          if (err instanceof ServiceError && (err.status === 404 || err.status === 409)) throw new SettledFailure(err);
          throw err;
        }
      },
    );
    const r = result as Record<string, any>;
    const summary = r.kind === 'batch'
      ? `Updated ${r.updated} scheduled email(s) in the batch, now scheduled for ${r.scheduledAt?.ist}.${r.notUpdated ? ` ${r.notUpdated} could not be changed (being sent now).` : ''} Batch id ${r.batchId}.`
      : `Updated the scheduled email ${r.emailId}. It is scheduled for ${r.scheduledAt?.ist}.`;
    return {
      structured: result,
      summary,
      targetIds: [String(r.batchId ?? r.emailId)],
      counts: { updated: r.updated },
    };
  },
});

export const enableRepliesTool = defineTool({
  name: 'enable_replies',
  title: 'Enable replies to an old group email',
  description: [
    'Make an older group email replyable: looks up each sent copy in the sending mailbox\'s Sent folder (over IMAP) and saves its Message-ID.',
    'Use it when list_sent_emails shows missingThread for a group entry, before replying with preview_group_email replyToId. Running it again is harmless.',
    'Returns total copies checked, recovered and notFound (those members will get a new, unthreaded email), and which mailbox was searched.',
    'If the mailbox cannot be reached, the error says so (usually IMAP is not enabled for the account).',
  ].join(' '),
  scope: 'admin.write',
  anyOf: EMAIL,
  input: {
    groupId,
    entryId: objectId('email or batch').describe('The group email\'s id from list_sent_emails (batch id or combined email id).'),
  },
  output: {
    total: z.number().int(),
    recovered: z.number().int(),
    notFound: z.number().int(),
    mailbox: z.string(),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  audit: 'always',
  handler: async (input: { groupId: string; entryId: string }, ctx: McpContext) => {
    const result = await emailToolDeps.recoverForGroup(ctx.actor, input.groupId, input.entryId);
    return {
      structured: { total: result.total, recovered: result.recovered, notFound: result.notFound, mailbox: result.mailbox },
      summary: `Checked ${result.total} sent copy(ies) in ${result.mailbox}: ${result.recovered} can now be replied to, ${result.notFound} not found (those get a new email when you reply).`,
      targetIds: [input.entryId],
      counts: { total: result.total, recovered: result.recovered, notFound: result.notFound },
    };
  },
});

export const emailTools: ToolDef[] = [
  listEmailTemplatesTool,
  listConversationsTool,
  listSentEmailsTool,
  getSentEmailTool,
  previewEmailToUserTool,
  sendEmailToUserTool,
  previewGroupEmailTool,
  sendGroupEmailTool,
  cancelScheduledEmailTool,
  previewScheduledEmailUpdateTool,
  updateScheduledEmailTool,
  enableRepliesTool,
];
