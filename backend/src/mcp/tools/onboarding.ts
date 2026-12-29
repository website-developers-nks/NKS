import { z } from 'zod';
import { Permission } from '../../db/models/permission-group.model';
import { User } from '../../db/models/user.model';
import { Company, Department, EmploymentType, OfficeLocation } from '../../db/models/onboarding-auth.model';
import { ServiceError } from '../../services/admin/actor';
import { RenderedEmail, SendMeta } from '../../services/admin/emails.service';
import * as onboardingService from '../../services/admin/onboarding.service';
import {
  ONBOARDING_LINK_PLACEHOLDER,
  OnboardingListItem,
  PreparedInvite,
  PreparedReminder,
} from '../../services/admin/onboarding.service';
import { consumeConfirmation, createConfirmation } from '../confirmations';
import { McpContext } from '../context';
import { consumeSendQuota } from '../limits';
import { ToolDef, defineTool } from '../tool-registry';
import {
  DATE_FILTER,
  READ_ONLY,
  cursor,
  dateFilter,
  dateIST,
  limit,
  maybeDateIST,
  moreHint,
  objectId,
  toDateIST,
  userRef,
} from './common';

export const onboardingToolDeps = {
  listOnboardings: onboardingService.listOnboardings,
  getOnboardingProgress: onboardingService.getOnboardingProgress,
  prepareOnboardingInvite: onboardingService.prepareOnboardingInvite,
  executeOnboardingInvite: onboardingService.executeOnboardingInvite,
  prepareReminder: onboardingService.prepareReminder,
  executeReminder: onboardingService.executeReminder,
  consumeSendQuota,
};

export const CONFIRM_LINE = 'Show this preview to the user and send only after they confirm.';

const LIST_PERMISSIONS = [Permission.ViewOnboardingList, Permission.ViewOnboardingResults, Permission.ManageOnboardings];
const PROGRESS_PERMISSIONS = [Permission.ViewOnboardingList, Permission.ViewOnboardingResults];
const MANAGE = [Permission.ManageOnboardings];

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const onboardingId = objectId('onboarding').describe('The onboarding\'s id (from list_onboardings or get_user).');

const statusEnum = z.enum(['pending', 'completed', 'expired']);

const person = z.object({ id: z.string(), name: z.string(), email: z.string() });

const recipientsOutput = z.object({
  to: z.array(z.object({ name: z.string(), email: z.string() })),
  cc: z.array(z.string()),
  bcc: z.array(z.string()),
});

const previewOutput = z.object({
  subject: z.string(),
  text: z.string().describe('Plain-text part exactly as it will be sent. The link itself is in the HTML part (a button).'),
  html: z.string().describe('HTML body exactly as it will be sent, with the link shown as [personal onboarding link].'),
  inReplyTo: z.string().optional().describe('Message-ID of the invite this reminder replies to, when it is threaded.'),
});

const confirmationShape = {
  confirmationToken: z.string().describe('Pass to the matching send tool after the user confirms. Valid once, for 15 minutes.'),
  expiresAt: dateIST.describe('When the confirmation token stops working.'),
};

const SEND_RULES = [
  'Show the preview to the user first and call this only after they explicitly agree; never invent a token.',
  'The content is taken from the preview, so nothing can be changed here; run the preview again to change anything.',
  'Calling again with the same token after a success returns the same result without sending again.',
  'If the result has reason confirmation_in_progress, the first attempt is still running: wait a few seconds and retry with the same token.',
  'If the result has reason outcome_unknown, do NOT run the preview again: tell the user it may have gone out and ask them to check the onboardings list and sent emails in the dashboard first.',
  'If the result has reason confirmation_invalid, the token expired or was already used for something else: run the preview again.',
  'If the result has reason send_quota, the hourly limit of 20 AI sends is reached: the token stays valid until it expires, so try again later with the same token.',
].join(' ');

const sendAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const previewAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

function sendMeta(ctx: McpContext): SendMeta {
  return { via: 'ai', mcpClientName: ctx.clientName };
}

function personText(entry: { name: string; email: string } | null): string {
  if (!entry) return '(person deleted)';
  return entry.name ? `${entry.name} <${entry.email}>` : entry.email;
}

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

function previewSummary(heading: string, rendered: RenderedEmail, expiresAt: Date, extra: string[] = []): string {
  const recipients = recipientsOf(rendered);
  const lines = [
    heading,
    `Subject: ${rendered.subject}`,
    `To: ${recipients.to.map((entry) => (entry.name ? `${entry.name} <${entry.email}>` : entry.email)).join(', ')}`,
  ];
  if (recipients.cc.length) lines.push(`Cc: ${recipients.cc.join(', ')}`);
  if (recipients.bcc.length) lines.push(`Bcc: ${recipients.bcc.join(', ')}`);
  lines.push(...extra);
  lines.push(`The personal onboarding link is shown as ${ONBOARDING_LINK_PLACEHOLDER}; the real link is put in only when it is sent.`);
  lines.push('--- Email text ---', rendered.text.trim(), '--- End of email ---');
  lines.push(`The confirmation token expires at ${toDateIST(expiresAt).ist}.`);
  lines.push(CONFIRM_LINE);
  return lines.join('\n');
}

function onboardingItemOut(item: OnboardingListItem) {
  const out: Record<string, unknown> = {
    id: item.id,
    person: item.person,
    status: item.status,
    started: item.started,
    department: item.department,
    location: item.location,
    employmentType: item.employmentType,
    filledFields: item.filledFields,
    createdAt: toDateIST(item.createdAt),
    expiresAt: maybeDateIST(item.expiresAt),
  };
  if (item.lastActivityAt) out.lastActivityAt = toDateIST(item.lastActivityAt);
  if (item.submittedAt) out.submittedAt = toDateIST(item.submittedAt);
  return out;
}

async function resolveUserId(input: { userId?: string; email?: string }): Promise<string> {
  if (input.userId) return input.userId;
  if (!input.email) throw new ServiceError(400, 'Give a userId or an email.', 'invalid_input');
  const user = await User.findOne({ email: input.email.trim().toLowerCase() }, { _id: 1 }).lean();
  if (!user) throw new ServiceError(404, `No user has the email ${input.email.trim()}. Use search_users or create_user first.`, 'not_found');
  return String(user._id);
}

function expirationFor(value: string): string {
  return DATE_ONLY.test(value) ? `${value}T23:59:59+05:30` : value;
}

interface ListOnboardingsInput {
  status?: 'pending' | 'completed' | 'expired';
  started?: boolean;
  department?: Department;
  location?: OfficeLocation;
  employmentType?: EmploymentType;
  groupId?: string;
  createdAfter?: string;
  createdBefore?: string;
  limit: number;
  cursor?: string;
}

export const listOnboardingsTool = defineTool({
  name: 'list_onboardings',
  title: 'List onboardings',
  description: [
    'List onboarding invites (the personal forms new joiners fill in) newest first, with filters.',
    'status is pending (open, not submitted), completed (submitted) or expired (past its expiry or expired by an admin), as in the dashboard.',
    'started tells whether the person has opened and begun the form; use status pending with started false to find people who have not begun, e.g. before sending reminders.',
    'createdAfter and createdBefore take a date (YYYY-MM-DD, read as a whole day in India Standard Time (IST): createdAfter from 00:00 IST, createdBefore up to the end of that day IST)',
    'or a date-time with an offset (Z or +05:30).',
    'Returns id, person, status, started, department, location, employment type, number of filled fields, created, last activity, expiry and submitted time. Answers and documents are never returned.',
    'Related: get_onboarding_progress for which fields are done, preview_onboarding_reminder to nudge someone.',
  ].join(' '),
  scope: 'admin.read',
  anyOf: LIST_PERMISSIONS,
  input: {
    status: statusEnum.optional().describe('pending, completed or expired. Leave out for all.'),
    started: z.boolean().optional().describe('true: the person has begun the form; false: they have not opened it yet.'),
    department: z.enum(Department).optional().describe('tech or business.'),
    location: z.enum(OfficeLocation).optional().describe('Office: gurugram, gift_city, dubai or singapore.'),
    employmentType: z.enum(EmploymentType).optional().describe('full_time or intern.'),
    groupId: objectId('group').optional().describe('Only onboardings of members of this user group (id from list_user_groups).'),
    createdAfter: dateFilter('Only onboardings created on or after this. A plain date means from 00:00 IST that day.'),
    createdBefore: dateFilter('Only onboardings created on or before this. A plain date includes that whole day (up to 23:59:59 IST).'),
    limit,
    cursor,
  },
  output: {
    onboardings: z.array(
      z.object({
        id: z.string(),
        person: person.nullable().describe('The invited person; null if their account was deleted.'),
        status: statusEnum,
        started: z.boolean(),
        department: z.string().nullable(),
        location: z.string(),
        employmentType: z.string(),
        filledFields: z.number().int().describe('How many form fields have an answer.'),
        createdAt: dateIST,
        expiresAt: dateIST.nullable(),
        lastActivityAt: dateIST.optional().describe('Last time the person worked on the form. Absent if not started.'),
        submittedAt: dateIST.optional().describe('When the form was submitted. Absent if not submitted.'),
      }),
    ),
    total: z.number().int().describe('Matches across all pages.'),
    nextCursor: z.string().optional().describe('Pass as cursor to get the next page. Absent on the last page.'),
  },
  annotations: READ_ONLY,
  audit: 'personal-data',
  handler: async (input: ListOnboardingsInput, ctx: McpContext) => {
    const result = await onboardingToolDeps.listOnboardings(ctx.actor, input);
    const lines = result.items.map(
      (item) =>
        `- ${personText(item.person)}: ${item.status}${item.status === 'pending' ? (item.started ? ', started' : ', not started') : ''}, ${item.filledFields} field(s) filled (id ${item.id})`,
    );
    const summary = result.items.length
      ? `Found ${result.total} onboarding(s); showing ${result.items.length}:\n${lines.join('\n')}${moreHint(result.nextCursor)}`
      : 'No onboardings match.';
    return {
      structured: { onboardings: result.items.map(onboardingItemOut), total: result.total, nextCursor: result.nextCursor },
      summary,
      counts: { returned: result.items.length },
    };
  },
});

export const getOnboardingProgressTool = defineTool({
  name: 'get_onboarding_progress',
  title: 'Get onboarding progress',
  description: [
    'Show how far one person has got with their onboarding form: the labels of the fields they have filled, the custom questions still missing,',
    'status, whether they started, last activity, expiry and how many reminders were sent. The answers themselves are never returned; send the user to the dashboard for those.',
    'Use list_onboardings to find the onboarding id. Related: preview_onboarding_reminder.',
  ].join(' '),
  scope: 'admin.read',
  anyOf: PROGRESS_PERMISSIONS,
  input: { onboardingId },
  output: {
    id: z.string(),
    person: person.nullable(),
    status: statusEnum,
    started: z.boolean(),
    filled: z.array(z.string()).describe('Labels of fields that have an answer.'),
    missing: z.array(z.string()).describe('Labels of custom questions not answered yet.'),
    customFields: z.array(z.string()).describe('Labels of all custom questions on this onboarding.'),
    lastActivityAt: dateIST.optional(),
    expiresAt: dateIST.nullable(),
    remindersSent: z.number().int(),
  },
  annotations: READ_ONLY,
  audit: 'personal-data',
  handler: async (input: { onboardingId: string }, ctx: McpContext) => {
    const progress = await onboardingToolDeps.getOnboardingProgress(ctx.actor, input);
    const structured: Record<string, unknown> = {
      id: progress.id,
      person: progress.person,
      status: progress.status,
      started: progress.started,
      filled: progress.filled,
      missing: progress.missing,
      customFields: progress.customFields,
      expiresAt: maybeDateIST(progress.expiresAt),
      remindersSent: progress.remindersSent,
    };
    if (progress.lastActivityAt) structured.lastActivityAt = toDateIST(progress.lastActivityAt);
    const lines = [
      `${personText(progress.person)}: ${progress.status}, ${progress.started ? 'started' : 'not started'}.`,
      `Filled (${progress.filled.length}): ${progress.filled.join(', ') || 'nothing yet'}`,
      `Missing custom questions: ${progress.missing.join(', ') || 'none'}`,
      `Reminders sent: ${progress.remindersSent}`,
    ];
    if (progress.expiresAt) lines.push(`Expires: ${toDateIST(progress.expiresAt).ist}`);
    return { structured, summary: lines.join('\n'), targetIds: [progress.id] };
  },
});

interface PreviewInviteInput {
  userId?: string;
  email?: string;
  company: Company;
  location: OfficeLocation;
  department: Department;
  employmentType: EmploymentType;
  expirationDate: string;
  title?: string;
  extraContent?: string;
  cc?: string[];
  bcc?: string[];
}

const addressList = (what: string) =>
  z.array(z.email().max(254)).max(20).optional().describe(`${what} email addresses (at most 20).`);

export const previewOnboardingInviteTool = defineTool({
  name: 'preview_onboarding_invite',
  title: 'Preview onboarding invite',
  description: [
    'Prepare an onboarding invite email for one person and show exactly how it will look, without sending anything or creating the onboarding.',
    'The personal link is shown as [personal onboarding link]: the real link is created only when send_onboarding_invite is called.',
    'extraContent is optional Markdown added to the email (like the dashboard composer). Attachments, Google Sheet/Drive sync and custom questions must be set up in the dashboard.',
    'Returns the rendered email, recipients and a confirmationToken valid for 15 minutes. Show the preview to the user, and only after they agree call send_onboarding_invite with the token.',
    'Use search_users to find the person, or create_user if they do not exist yet.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: MANAGE,
  input: {
    ...userRef,
    company: z
      .enum(Company)
      .describe('Hiring company: "nksecurities" (NK Securities Research, India) or "nk securities research & tech" (Dubai).'),
    location: z.enum(OfficeLocation).describe('Office: gurugram, gift_city, dubai or singapore.'),
    department: z.enum(Department).describe('tech or business.'),
    employmentType: z.enum(EmploymentType).describe('full_time or intern.'),
    expirationDate: z
      .string()
      .regex(DATE_FILTER, 'Use a date like 2027-01-15 or a date-time with an offset like 2027-01-15T18:00:00+05:30.')
      .describe('When the link stops working. A plain date means the end of that day in IST (23:59:59). Must be in the future.'),
    title: z.string().trim().max(200).optional().describe('Custom subject after the person\'s name. Default "Complete your onboarding - <company>".'),
    extraContent: z
      .string()
      .max(20000)
      .optional()
      .describe('Optional extra message in Markdown, shown in the email above the link. Leave out or empty for none.'),
    cc: addressList('Extra CC'),
    bcc: addressList('BCC'),
  },
  output: {
    preview: previewOutput,
    recipients: recipientsOutput,
    invite: z.object({
      userId: z.string(),
      company: z.string(),
      location: z.string(),
      department: z.string(),
      employmentType: z.string(),
      expiresAt: dateIST,
      title: z.string().optional(),
    }),
    ...confirmationShape,
  },
  annotations: previewAnnotations,
  audit: 'personal-data',
  handler: async (input: PreviewInviteInput, ctx: McpContext) => {
    const userId = await resolveUserId(input);
    const prepared = await onboardingToolDeps.prepareOnboardingInvite(ctx.actor, {
      userId,
      company: input.company,
      location: input.location,
      department: input.department,
      employmentType: input.employmentType,
      expirationDate: expirationFor(input.expirationDate),
      title: input.title,
      markdown: input.extraContent ? input.extraContent : undefined,
      cc: input.cc?.length ? input.cc : undefined,
      bcc: input.bcc?.length ? input.bcc : undefined,
    });
    const { confirmationToken, expiresAt } = await createConfirmation(ctx, 'send_onboarding_invite', prepared);
    const invite: Record<string, unknown> = {
      userId: prepared.userId,
      company: prepared.invite.company,
      location: prepared.invite.location,
      department: prepared.invite.department,
      employmentType: prepared.invite.employmentType,
      expiresAt: toDateIST(prepared.invite.expirationDate),
    };
    if (prepared.invite.title) invite.title = prepared.invite.title;
    const structured = {
      preview: previewOf(prepared.rendered),
      recipients: recipientsOf(prepared.rendered),
      invite,
      confirmationToken,
      expiresAt: toDateIST(expiresAt),
    };
    const summary = previewSummary(
      `Onboarding invite preview for ${personText(prepared.recipient)}. Nothing has been sent and no onboarding exists yet.`,
      prepared.rendered,
      expiresAt,
      [
        `Company: ${prepared.invite.company}, location: ${prepared.invite.location}, department: ${prepared.invite.department}, type: ${prepared.invite.employmentType}`,
        `Link expires: ${toDateIST(prepared.invite.expirationDate).ist}`,
      ],
    );
    return { structured, summary, targetIds: [prepared.userId] };
  },
});

export const sendOnboardingInviteTool = defineTool({
  name: 'send_onboarding_invite',
  title: 'Send onboarding invite',
  description: [
    'Send the onboarding invite prepared by preview_onboarding_invite: creates the onboarding with a new personal link and emails it to the person.',
    SEND_RULES,
    'If the mail server refuses the invite, no onboarding is kept and the result is outcome_unknown: the user should check the onboardings list, and if nothing is there, run the preview again.',
    'Returns the new onboarding id.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: MANAGE,
  input: {
    confirmationToken: z.string().min(1).max(200).describe('The confirmationToken from preview_onboarding_invite, after the user confirmed.'),
  },
  output: {
    onboardingId: z.string(),
    sent: z.boolean(),
    recipient: z.object({ name: z.string(), email: z.string() }),
  },
  annotations: sendAnnotations,
  audit: 'always',
  handler: async (input: { confirmationToken: string }, ctx: McpContext) => {
    const result = await consumeConfirmation(
      ctx,
      'send_onboarding_invite',
      input.confirmationToken,
      async (prepared: PreparedInvite, markSent) => {
        const sent = await onboardingToolDeps.executeOnboardingInvite(ctx.actor, prepared, sendMeta(ctx), {
          beforeIrreversible: async () => {
            await onboardingToolDeps.consumeSendQuota(String(ctx.admin._id));
            await markSent();
          },
        });
        return { onboardingId: sent.onboardingId, sent: sent.sent, recipient: prepared.recipient };
      },
    );
    return {
      structured: result,
      summary: `Onboarding invite sent to ${personText(result.recipient)}. Onboarding id ${result.onboardingId}.`,
      targetIds: [result.onboardingId],
    };
  },
});

export const previewOnboardingReminderTool = defineTool({
  name: 'preview_onboarding_reminder',
  title: 'Preview onboarding reminder',
  description: [
    'Prepare a reminder email for a pending onboarding and show exactly how it will look, without sending it.',
    'The reminder replies in the thread of the original invite when possible. Completed or expired onboardings cannot be reminded (for expired ones, send a new invite).',
    'Returns the rendered email, recipients and a confirmationToken valid for 15 minutes. Show the preview to the user, and only after they agree call send_onboarding_reminder with the token.',
    'Use list_onboardings with status pending to find who needs a reminder.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: MANAGE,
  input: { onboardingId },
  output: {
    preview: previewOutput,
    recipients: recipientsOutput,
    onboardingId: z.string(),
    ...confirmationShape,
  },
  annotations: previewAnnotations,
  audit: 'personal-data',
  handler: async (input: { onboardingId: string }, ctx: McpContext) => {
    const prepared = await onboardingToolDeps.prepareReminder(ctx.actor, input);
    const { confirmationToken, expiresAt } = await createConfirmation(ctx, 'send_onboarding_reminder', prepared);
    const structured = {
      preview: previewOf(prepared.rendered),
      recipients: recipientsOf(prepared.rendered),
      onboardingId: prepared.onboardingId,
      confirmationToken,
      expiresAt: toDateIST(expiresAt),
    };
    const summary = previewSummary(
      `Onboarding reminder preview for ${personText(prepared.recipient)}. Nothing has been sent.`,
      prepared.rendered,
      expiresAt,
    );
    return { structured, summary, targetIds: [prepared.onboardingId] };
  },
});

export const sendOnboardingReminderTool = defineTool({
  name: 'send_onboarding_reminder',
  title: 'Send onboarding reminder',
  description: [
    'Send the onboarding reminder prepared by preview_onboarding_reminder, with the person\'s existing personal link.',
    SEND_RULES,
    'Returns whether it was sent and how many reminders this onboarding has had in total.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: MANAGE,
  input: {
    confirmationToken: z.string().min(1).max(200).describe('The confirmationToken from preview_onboarding_reminder, after the user confirmed.'),
  },
  output: {
    onboardingId: z.string(),
    sent: z.boolean(),
    remindersSent: z.number().int().describe('Reminders sent for this onboarding so far, including this one.'),
    recipient: z.object({ name: z.string(), email: z.string() }),
  },
  annotations: sendAnnotations,
  audit: 'always',
  handler: async (input: { confirmationToken: string }, ctx: McpContext) => {
    const result = await consumeConfirmation(
      ctx,
      'send_onboarding_reminder',
      input.confirmationToken,
      async (prepared: PreparedReminder, markSent) => {
        const sent = await onboardingToolDeps.executeReminder(ctx.actor, prepared, sendMeta(ctx), {
          beforeIrreversible: async () => {
            await onboardingToolDeps.consumeSendQuota(String(ctx.admin._id));
            await markSent();
          },
        });
        return { ...sent, recipient: prepared.recipient };
      },
    );
    return {
      structured: result,
      summary: `Reminder sent to ${personText(result.recipient)} (reminder ${result.remindersSent} for onboarding ${result.onboardingId}).`,
      targetIds: [result.onboardingId],
    };
  },
});

export const onboardingTools: ToolDef[] = [
  listOnboardingsTool,
  getOnboardingProgressTool,
  previewOnboardingInviteTool,
  sendOnboardingInviteTool,
  previewOnboardingReminderTool,
  sendOnboardingReminderTool,
];
