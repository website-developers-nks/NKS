import { z } from 'zod';
import { Permission } from '../../db/models/permission-group.model';
import { Company, Department, EmploymentType, OfficeLocation } from '../../db/models/onboarding-auth.model';
import * as onboardingService from '../../services/admin/onboarding.service';
import { OnboardingListItem } from '../../services/admin/onboarding.service';
import * as draftsService from '../../services/admin/onboarding-drafts.service';
import { DraftInput, DraftView, IntegrationTargets } from '../../services/admin/onboarding-drafts.service';
import { McpContext } from '../context';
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
  resolveUserId,
  toDateIST,
  userRef,
} from './common';
import { NO_ATTACHMENTS_LINE, attachedFilesOutput, attachmentIdsInput, sizeText } from './uploads';

export const onboardingToolDeps = {
  listOnboardings: onboardingService.listOnboardings,
  getOnboardingProgress: onboardingService.getOnboardingProgress,
  createDraft: draftsService.createDraft,
  updateDraft: draftsService.updateDraft,
  deleteDraft: draftsService.deleteDraft,
  listDrafts: draftsService.listDrafts,
  integrationTargets: draftsService.integrationTargets,
  listInviteThreads: onboardingService.listInviteThreads,
};

const LIST_PERMISSIONS = [Permission.ViewOnboardingList, Permission.ViewOnboardingResults, Permission.ManageOnboardings];
const PROGRESS_PERMISSIONS = [Permission.ViewOnboardingList, Permission.ViewOnboardingResults];
const MANAGE = [Permission.ManageOnboardings];
const DRAFT_READ = [Permission.ManageOnboardings, Permission.ViewOnboardingList];

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const onboardingId = objectId('onboarding').describe('The onboarding\'s id (from list_onboardings or get_user).');

const statusEnum = z.enum(['pending', 'completed', 'expired']);

const person = z.object({ id: z.string(), name: z.string(), email: z.string() });

function personText(entry: { name: string; email: string } | null): string {
  if (!entry) return '(person deleted)';
  return entry.name ? `${entry.name} <${entry.email}>` : entry.email;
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
    reminderCount: item.reminderCount,
  };
  if (item.lastActivityAt) out.lastActivityAt = toDateIST(item.lastActivityAt);
  if (item.lastReminderAt) out.lastReminderAt = toDateIST(item.lastReminderAt);
  if (item.submittedAt) out.submittedAt = toDateIST(item.submittedAt);
  return out;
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
    'started tells whether the person has opened and begun the form; use status pending with started false to find people who have not begun.',
    'createdAfter and createdBefore take a date (YYYY-MM-DD, read as a whole day in India Standard Time (IST): createdAfter from 00:00 IST, createdBefore up to the end of that day IST)',
    'or a date-time with an offset (Z or +05:30).',
    'Returns id, person, status, started, department, location, employment type, number of filled fields, created, last activity, expiry, submitted time, reminderCount and lastReminderAt. Answers and documents are never returned.',
    'Reminders are sent automatically every day at 9:30 AM IST to people who have been idle for a day, and admins can press Remind in the dashboard; you cannot send reminders.',
    'Related: get_onboarding_progress for which fields are done.',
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
        reminderCount: z.number().int().describe('Reminder emails sent so far (daily automatic job and dashboard Remind button).'),
        lastReminderAt: dateIST.optional().describe('When the last reminder went out. Absent if none was sent.'),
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
        `- ${personText(item.person)}: ${item.status}${item.status === 'pending' ? (item.started ? ', started' : ', not started') : ''}, ${item.filledFields} field(s) filled, ${item.reminderCount} reminder(s)${item.lastReminderAt ? `, last ${toDateIST(item.lastReminderAt).ist}` : ''} (id ${item.id})`,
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
    'status, whether they started, last activity, expiry, how many reminders were sent and when the last one went out. The answers themselves are never returned; send the user to the dashboard for those.',
    'Use list_onboardings to find the onboarding id. You cannot send reminders: the daily job does it automatically and admins can press Remind in the dashboard.',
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
    remindersSent: z.number().int().describe('Same as reminderCount.'),
    reminderCount: z.number().int().describe('Reminder emails sent so far.'),
    lastReminderAt: dateIST.optional().describe('When the last reminder went out. Absent if none was sent.'),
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
      reminderCount: progress.remindersSent,
    };
    if (progress.lastActivityAt) structured.lastActivityAt = toDateIST(progress.lastActivityAt);
    if (progress.lastReminderAt) structured.lastReminderAt = toDateIST(progress.lastReminderAt);
    const lines = [
      `${personText(progress.person)}: ${progress.status}, ${progress.started ? 'started' : 'not started'}.`,
      `Filled (${progress.filled.length}): ${progress.filled.join(', ') || 'nothing yet'}`,
      `Missing custom questions: ${progress.missing.join(', ') || 'none'}`,
      `Reminders sent: ${progress.remindersSent}${progress.lastReminderAt ? ` (last ${toDateIST(progress.lastReminderAt).ist})` : ''}`,
    ];
    if (progress.expiresAt) lines.push(`Expires: ${toDateIST(progress.expiresAt).ist}`);
    return { structured, summary: lines.join('\n'), targetIds: [progress.id] };
  },
});


const AI_CANNOT_SEND =
  'You cannot send onboarding invites: you only prepare drafts. An admin finds each draft under View Onboardings in the dashboard (marked Draft), opens it and sends it from the form, one draft at a time, only once nothing is missing and there are no problems.';

const DASHBOARD_EXTRAS = 'Session length (default 10:00) and custom questions can only be set by the admin when opening the draft in the dashboard';

const draftStatusEnum = z.enum(['draft', 'sent']);

const addressList = (what: string) =>
  z.array(z.email().max(254)).max(20).optional().describe(`${what} email addresses (at most 20). An empty list removes them.`);

const ASK_NEVER_GUESS = 'Ask the user for it; never guess or pick a default.';

const companyInput = z
  .enum(Company)
  .describe(`Hiring company: "nksecurities" (NK Securities Research, India) or "nk securities research & tech" (Dubai). ${ASK_NEVER_GUESS}`);
const locationInput = z.enum(OfficeLocation).describe(`Office: gurugram, gift_city, dubai or singapore. ${ASK_NEVER_GUESS}`);
const departmentInput = z.enum(Department).describe(`tech or business. ${ASK_NEVER_GUESS}`);
const employmentTypeInput = z.enum(EmploymentType).describe(`full_time or intern. ${ASK_NEVER_GUESS}`);
const expirationDateInput = z
  .string()
  .regex(DATE_FILTER, 'Use a date like 2027-01-15 or a date-time with an offset like 2027-01-15T18:00:00+05:30.')
  .describe(`When the onboarding link stops working. A plain date means the end of that day in IST (23:59:59). It must be in the future. ${ASK_NEVER_GUESS}`);

const sheetIdInput = objectId('Google Sheet')
  .nullable()
  .describe('Google Sheet that records this person\'s answers when they finish, from list_onboarding_integrations. null means do not record in a sheet. Ask the user; never pick one for them.');
const driveIdInput = objectId('Google Drive sync')
  .nullable()
  .describe('Google Drive sync that files this person\'s documents when they finish, from list_onboarding_integrations. null means do not file documents. Ask the user; never pick one for them.');

const replyToEmailIdInput = objectId('email thread')
  .nullable()
  .describe('Send the invite as a reply in this earlier email to the person (emailId from list_onboarding_threads), so it lands in the same conversation and the subject becomes "Re: <that subject>". null means a new email. Must be null when the office is Dubai: Dubai invites are always new emails.');

const optionalDraftFields = {
  title: z.string().trim().max(200).optional().describe('Custom subject after the person\'s name. Default "Complete your onboarding - <company>". Empty text removes it.'),
  extraContent: z.string().max(20000).optional().describe('Optional extra message in Markdown, shown in the email above the link. Empty text removes it.'),
  cc: addressList('Extra CC'),
  bcc: addressList('BCC'),
  attachmentIds: attachmentIdsInput,
};

const draftFields = {
  company: companyInput.optional(),
  location: locationInput.optional(),
  department: departmentInput.optional(),
  employmentType: employmentTypeInput.optional(),
  expirationDate: expirationDateInput.optional(),
  sheetId: sheetIdInput.optional(),
  driveId: driveIdInput.optional(),
  replyToEmailId: replyToEmailIdInput.optional(),
  ...optionalDraftFields,
};

const createDraftFields = {
  company: companyInput,
  location: locationInput,
  department: departmentInput,
  employmentType: employmentTypeInput,
  expirationDate: expirationDateInput,
  sheetId: sheetIdInput,
  driveId: driveIdInput,
  replyToEmailId: replyToEmailIdInput,
  ...optionalDraftFields,
  userAnsweredOptionalItems: z
    .literal(true)
    .describe('Set to true once the user has answered the "Add anything else?" question (picking some items, or none) or already said what they want. Items they did not pick are none: never ask about them again.'),
};

const draftOutput = z.object({
  id: z.string(),
  status: draftStatusEnum,
  person: person.nullable().describe('The new joiner; null if their account was deleted.'),
  company: z.string().nullable(),
  location: z.string().nullable(),
  department: z.string().nullable(),
  employmentType: z.string().nullable(),
  expiresAt: dateIST.nullable().describe('When the onboarding link would stop working.'),
  title: z.string().nullable(),
  extraContent: z.string().nullable().optional().describe('The extra message in Markdown, if any.'),
  hasExtraMessage: z.boolean(),
  cc: z.array(z.string()),
  bcc: z.array(z.string()),
  attachments: attachedFilesOutput,
  hasCustomQuestions: z.boolean(),
  hasSheetOrDriveSync: z.boolean(),
  sheet: z.object({ id: z.string(), name: z.string() }).nullable().describe('Google Sheet that records the answers, or null.'),
  drive: z.object({ id: z.string(), name: z.string() }).nullable().describe('Google Drive sync that files the documents, or null.'),
  thread: z
    .object({ emailId: z.string(), subject: z.string(), sentAt: dateIST.nullable() })
    .nullable()
    .describe('The earlier email the invite will be sent in as a reply, or null for a new email.'),
  preparedBy: z.string().describe('"<admin>" or "<admin> via AI (<client>)".'),
  createdVia: z.enum(['dashboard', 'ai']),
  createdAt: dateIST,
  sentAt: dateIST.nullable(),
  sentOnboardingId: z.string().nullable(),
  missing: z.array(z.string()).describe('Fields still needed before an admin can send it.'),
  problems: z.array(z.string()).describe('Values that are set but must be fixed before an admin can send it, in plain words (for example "Link expiry date has passed").'),
  ready: z.boolean().describe('True when nothing is missing and there are no problems, so an admin can send it from the dashboard.'),
  needsAttention: z.boolean().describe('True when sending was interrupted: the draft is marked sent but has no onboarding id.'),
  attention: z.string().nullable().describe('What to tell the user when needsAttention is true.'),
});

const draftMissingShape = {
  missing: z.array(z.string()).describe('Fields still needed before the draft can be sent. Ask the user for them or tell them the admin must fill them in.'),
  problems: z.array(z.string()).describe('Things that must be fixed before the draft can be sent. Read them out to the user.'),
  ready: z.boolean().describe('True when an admin can send the draft from the dashboard as it is.'),
};

const draftNotIncludedShape = {
  notIncluded: z.array(z.string()).describe('Plain sentences naming what this draft does not include. Read them out to the user.'),
};

function preparedBy(view: DraftView): string {
  const name = view.createdBy ? view.createdBy.name || view.createdBy.email : 'Unknown admin';
  return view.createdVia === 'ai' ? `${name} via AI (${view.mcpClientName ?? 'unknown app'})` : name;
}

function targetOf(id: string | null, list: { id: string; name: string }[]) {
  if (!id) return null;
  const found = list.find((item) => item.id === id);
  return { id, name: found ? found.name : 'No longer set up' };
}

function threadOut(view: DraftView) {
  if (!view.replyToEmailId) return null;
  return view.thread
    ? { emailId: view.thread.id, subject: view.thread.subject, sentAt: maybeDateIST(view.thread.sentAt) }
    : { emailId: view.replyToEmailId, subject: 'No longer available', sentAt: null };
}

function replySubject(subject: string): string {
  return /^re:/i.test(subject) ? subject : `Re: ${subject}`;
}

function draftOut(view: DraftView, withContent: boolean, targets: IntegrationTargets) {
  const out: Record<string, unknown> = {
    id: view.id,
    status: view.status,
    person: view.person,
    company: view.company,
    location: view.location,
    department: view.department,
    employmentType: view.employmentType,
    expiresAt: maybeDateIST(view.expirationDate),
    title: view.title,
    hasExtraMessage: Boolean(view.extraContentMarkdown?.trim() || view.extraContent?.trim()),
    cc: view.cc,
    bcc: view.bcc,
    attachments: view.attachments.map((file) => ({ attachmentId: file.id, name: file.originalName, size: file.sizeBytes })),
    hasCustomQuestions: view.extraFields.length > 0,
    hasSheetOrDriveSync: Boolean(view.sheetId || view.driveId),
    sheet: targetOf(view.sheetId, targets.sheets),
    drive: targetOf(view.driveId, targets.drives),
    thread: threadOut(view),
    preparedBy: preparedBy(view),
    createdVia: view.createdVia,
    createdAt: toDateIST(view.createdAt),
    sentAt: maybeDateIST(view.sentAt),
    sentOnboardingId: view.sentOnboardingId,
    missing: view.missing,
    problems: view.problems,
    ready: view.ready,
    needsAttention: view.needsAttention,
    attention: view.attention,
  };
  if (withContent) out.extraContent = view.extraContentMarkdown ?? null;
  return out;
}

function draftNotIncluded(view: DraftView): string[] {
  const items: string[] = [];
  if (!view.extraFields.length) items.push(DASHBOARD_EXTRAS);
  if (!view.sheetId) items.push('Not recorded in a Google Sheet');
  if (!view.driveId) items.push('Documents not filed to Google Drive');
  if (!view.attachments.length) items.push(NO_ATTACHMENTS_LINE);
  if (!view.extraContentMarkdown?.trim() && !view.extraContent?.trim()) items.push('No extra message');
  if (!view.replyToEmailId) items.push('Sent as a new email, not in an earlier email thread');
  if (!view.title && !view.replyToEmailId) items.push('Default subject ("<name> | Complete your onboarding - <company>")');
  if (!view.cc.length) items.push('No extra CC');
  if (!view.bcc.length) items.push('No BCC');
  return items;
}

function draftLines(view: DraftView, targets: IntegrationTargets): string[] {
  const lines = [
    `Person: ${personText(view.person)}`,
    `Company: ${view.company ?? '-'}, office: ${view.location ?? '-'}, department: ${view.department ?? '-'}, type: ${view.employmentType ?? '-'}`,
    `Link expires: ${view.expirationDate ? toDateIST(view.expirationDate).ist : '-'}`,
  ];
  const sheet = targetOf(view.sheetId, targets.sheets);
  const drive = targetOf(view.driveId, targets.drives);
  if (sheet) lines.push(`Google Sheet: ${sheet.name}`);
  if (drive) lines.push(`Google Drive: ${drive.name}`);
  if (view.replyToEmailId) {
    lines.push(view.thread ? `Sent in thread: ${replySubject(view.thread.subject)}` : 'Sent in thread: the chosen email is no longer available');
  } else if (view.title) lines.push(`Subject: ${view.title}`);
  if (view.cc.length) lines.push(`Cc: ${view.cc.join(', ')}`);
  if (view.bcc.length) lines.push(`Bcc: ${view.bcc.join(', ')}`);
  if (view.attachments.length) {
    lines.push(`Attachments: ${view.attachments.map((file) => `${file.originalName} (${sizeText(file.sizeBytes)})`).join(', ')}`);
  }
  if (view.extraContentMarkdown?.trim()) lines.push('--- Extra message ---', view.extraContentMarkdown.trim(), '--- End of message ---');
  if (view.missing.length) lines.push(`Still missing before it can be sent: ${view.missing.join(', ')}`);
  if (view.problems.length) lines.push(`Must be fixed before it can be sent: ${view.problems.join('; ')}`);
  if (view.ready) lines.push('Ready to send: an admin can open it from View Onboardings in the dashboard and send it.');
  return lines;
}

async function draftResult(heading: string, view: DraftView) {
  const targets = await onboardingToolDeps.integrationTargets();
  const notIncluded = draftNotIncluded(view);
  const lines = [heading, ...draftLines(view, targets)];
  if (notIncluded.length) lines.push('Not included:', ...notIncluded.map((item) => `- ${item}`));
  lines.push('Nothing was sent. Show this summary to the user. An admin opens the draft from View Onboardings in the dashboard and sends it.');
  return {
    structured: { draft: draftOut(view, true, targets), missing: view.missing, problems: view.problems, ready: view.ready, notIncluded },
    summary: lines.join('\n'),
    targetIds: [view.id],
  };
}

interface DraftToolInput {
  company?: Company;
  location?: OfficeLocation;
  department?: Department;
  employmentType?: EmploymentType;
  expirationDate?: string;
  title?: string;
  extraContent?: string;
  cc?: string[];
  bcc?: string[];
  attachmentIds?: string[];
  sheetId?: string | null;
  driveId?: string | null;
  replyToEmailId?: string | null;
}

function draftInputOf(input: DraftToolInput): DraftInput {
  const out: DraftInput = {};
  if (input.company !== undefined) out.company = input.company;
  if (input.location !== undefined) out.location = input.location;
  if (input.department !== undefined) out.department = input.department;
  if (input.employmentType !== undefined) out.employmentType = input.employmentType;
  if (input.expirationDate !== undefined) out.expirationDate = expirationFor(input.expirationDate);
  if (input.title !== undefined) out.title = input.title;
  if (input.extraContent !== undefined) out.extraContentMarkdown = input.extraContent;
  if (input.cc !== undefined) out.cc = input.cc;
  if (input.bcc !== undefined) out.bcc = input.bcc;
  if (input.attachmentIds !== undefined) out.attachmentIds = input.attachmentIds;
  if (input.sheetId !== undefined) out.sheetId = input.sheetId;
  if (input.driveId !== undefined) out.driveId = input.driveId;
  if (input.replyToEmailId !== undefined) out.replyToEmailId = input.replyToEmailId;
  return out;
}

const draftId = objectId('draft').describe('The draft\'s id (from create_onboarding_draft or list_onboarding_drafts).');

const DRAFT_QUESTIONS = [
  'Before calling create_onboarding_draft, call list_onboarding_integrations and list_onboarding_threads for the person, then ask the user only what they have not already said, in at most two rounds of multiple-choice questions.',
  'If your app has a tool for asking multiple-choice questions (for example AskUserQuestion in Claude Code), use it so the user can click options; otherwise ask in one numbered message with the options listed.',
  'Round 1: company (NK Securities Research, India / NK Securities Research & Tech, Dubai), office (Gurugram, GIFT City, Dubai, Singapore), department (Tech, Business), employment type (Full-time, Intern).',
  'Round 2: link expiry (for example 3 days, 7 days, 14 days, or a date), Google Sheet (the set-up names, plus None), Google Drive sync (the set-up names, plus None), send in thread (New email, plus the person\'s earlier emails from list_onboarding_threads as "subject, date"; skip this question and pass null when the office is Dubai or the person has no earlier emails), and one multi-select question "Add anything else?" with Documents, Extra message, Custom subject (leave it out when an earlier email thread was picked, because the subject becomes "Re: <that subject>") and CC/BCC, where picking nothing means none.',
  'Then ask only for the content of the items picked (for Documents, call create_upload_link and give the link). Never guess a required value, never ask about the same item twice, and do not ask the user to confirm before creating the draft, because nothing is sent.',
  'Create the draft as soon as you have the answers; if Documents was picked, as soon as the user says the upload is done.',
].join(' ');

const ASK_DRAFT_OPTIONAL = `${DRAFT_QUESTIONS} Afterwards show the user the draft summary, including notIncluded and anything listed as problems.`;

export const createOnboardingDraftTool = defineTool({
  name: 'create_onboarding_draft',
  title: 'Create onboarding draft',
  description: [
    'Prepare an onboarding invite for one new joiner as a draft. Nothing is sent and no onboarding link is created.',
    AI_CANNOT_SEND,
    'The person (userId or email), company, office, department, employment type and link expiry date are all required, so every draft you create is complete. problems lists values that must be fixed before it can be sent (for example a Google Sheet that was removed); ready is true when an admin can send it.',
    'Invalid values are refused: unknown company, office, department or employment type, bad or more than 20 CC/BCC emails, a title over 200 characters, a link expiry date that is not in the future, and more attachments than allowed. Relay the error to the user and ask for a correct value.',
    'Use search_users to find the person, or create_user if they do not exist yet. For a list of new joiners (for example a CSV), ask once for the values that are the same for everyone and which differ per person, create the users and one complete draft per person, then tell the user to review and send the drafts from View Onboardings in the dashboard.',
    ASK_DRAFT_OPTIONAL,
  ].join(' '),
  scope: 'admin.write',
  anyOf: MANAGE,
  input: { ...userRef, ...createDraftFields },
  output: { draft: draftOutput, ...draftMissingShape, ...draftNotIncludedShape },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  audit: 'always',
  handler: async (input: DraftToolInput & { userId?: string; email?: string }, ctx: McpContext) => {
    const userId = await resolveUserId(input);
    const view = await onboardingToolDeps.createDraft(ctx.actor, { ...draftInputOf(input), userId });
    return draftResult(`Onboarding draft saved for ${personText(view.person)} (draft id ${view.id}).`, view);
  },
});

export const updateOnboardingDraftTool = defineTool({
  name: 'update_onboarding_draft',
  title: 'Update onboarding draft',
  description: [
    'Change an onboarding draft you created earlier. Only the fields you give change; an empty text or empty list removes that value.',
    'You can only change drafts created through the AI for this same admin that have not been sent yet; others are refused with draft_not_editable, and sent drafts with draft_sent.',
    'attachmentIds replaces the attached files (keep the existing ids to keep them).',
    AI_CANNOT_SEND,
    'The same values are refused as in create_onboarding_draft (for example a link expiry date that is not in the future). Show the user the updated summary afterwards, including missing and problems.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: MANAGE,
  input: { draftId, ...userRef, ...draftFields },
  output: { draft: draftOutput, ...draftMissingShape, ...draftNotIncludedShape },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  audit: 'always',
  handler: async (input: DraftToolInput & { draftId: string; userId?: string; email?: string }, ctx: McpContext) => {
    const changes = draftInputOf(input);
    if (input.userId || input.email) changes.userId = await resolveUserId(input);
    const view = await onboardingToolDeps.updateDraft(ctx.actor, input.draftId, changes, 'merge');
    return draftResult(`Onboarding draft ${view.id} updated.`, view);
  },
});

export const deleteOnboardingDraftTool = defineTool({
  name: 'delete_onboarding_draft',
  title: 'Delete onboarding draft',
  description: [
    'Delete an onboarding draft for good. Ask the user first.',
    'You can only delete drafts created through the AI for this same admin that have not been sent yet; others are refused with draft_not_editable, and sent drafts with draft_sent.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: MANAGE,
  input: { draftId },
  output: { id: z.string(), deleted: z.boolean() },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  audit: 'always',
  handler: async (input: { draftId: string }, ctx: McpContext) => {
    const result = await onboardingToolDeps.deleteDraft(ctx.actor, input.draftId);
    return { structured: result, summary: `Onboarding draft ${result.id} deleted.`, targetIds: [result.id] };
  },
});

export const listOnboardingDraftsTool = defineTool({
  name: 'list_onboarding_drafts',
  title: 'List onboarding drafts',
  description: [
    'List onboarding drafts newest first: person, company, office, who prepared it (an admin, or an admin via AI), attachment count, what is still missing, what must be fixed (problems) and whether it is ready to send.',
    'Without status it shows drafts waiting for an admin to send them, plus sent drafts whose sending was interrupted (needsAttention); status draft shows only waiting drafts; status sent shows drafts already sent, with the onboarding id.',
    AI_CANNOT_SEND,
  ].join(' '),
  scope: 'admin.read',
  anyOf: DRAFT_READ,
  input: {
    status: draftStatusEnum.optional().describe('Leave out for waiting drafts plus interrupted sends; draft for waiting only; sent for sent drafts.'),
    limit,
    cursor,
  },
  output: {
    drafts: z.array(draftOutput),
    total: z.number().int(),
    nextCursor: z.string().optional(),
  },
  annotations: READ_ONLY,
  audit: 'personal-data',
  handler: async (input: { status?: 'draft' | 'sent'; limit: number; cursor?: string }, ctx: McpContext) => {
    const result = await onboardingToolDeps.listDrafts(ctx.actor, input);
    const targets = await onboardingToolDeps.integrationTargets();
    const lines = result.drafts.map(
      (view) =>
        `- ${personText(view.person)}: ${view.company ?? 'no company yet'}, prepared by ${preparedBy(view)}, ${view.attachments.length} attachment(s)${view.missing.length ? `, missing ${view.missing.join(', ')}` : ''}${view.problems.length ? `, to fix: ${view.problems.join('; ')}` : ''}${view.ready ? ', ready to send' : ''}${view.status === 'sent' ? `, sent ${view.sentAt ? toDateIST(view.sentAt).ist : ''}` : ''}${view.needsAttention ? `. ${view.attention}` : ''} (id ${view.id})`,
    );
    const summary = result.drafts.length
      ? `Found ${result.total} ${input.status === 'sent' ? 'sent ' : ''}draft(s); showing ${result.drafts.length}:\n${lines.join('\n')}${moreHint(result.nextCursor)}`
      : 'No drafts match.';
    return {
      structured: { drafts: result.drafts.map((view) => draftOut(view, false, targets)), total: result.total, nextCursor: result.nextCursor },
      summary,
      counts: { returned: result.drafts.length },
    };
  },
});

export const listOnboardingIntegrationsTool = defineTool({
  name: 'list_onboarding_integrations',
  title: 'List onboarding integrations',
  description: [
    'List the Google Sheets that can record a new joiner\'s answers and the Google Drive syncs that can file their documents, as set up under Integrations in the dashboard.',
    'Call this before create_onboarding_draft and ask the user which sheet and which Drive sync to use for the draft, or none. If none are set up, tell the user and pass null.',
  ].join(' '),
  scope: 'admin.read',
  anyOf: MANAGE,
  input: {},
  output: {
    sheets: z.array(z.object({ id: z.string(), name: z.string(), tabName: z.string(), spreadsheetTitle: z.string().nullable() })),
    drives: z.array(z.object({ id: z.string(), name: z.string() })),
  },
  annotations: READ_ONLY,
  audit: 'never',
  handler: async () => {
    const targets = await onboardingToolDeps.integrationTargets();
    const sheetLines = targets.sheets.map((sheet) => `- ${sheet.name} (tab ${sheet.tabName}${sheet.spreadsheetTitle ? ` in ${sheet.spreadsheetTitle}` : ''}) (id ${sheet.id})`);
    const driveLines = targets.drives.map((drive) => `- ${drive.name} (id ${drive.id})`);
    const summary = [
      targets.sheets.length ? 'Google Sheets:' : 'No Google Sheets are set up.',
      ...sheetLines,
      targets.drives.length ? 'Google Drive syncs:' : 'No Google Drive syncs are set up.',
      ...driveLines,
    ].join('\n');
    return { structured: targets, summary, counts: { returned: targets.sheets.length + targets.drives.length } };
  },
});

export const listOnboardingThreadsTool = defineTool({
  name: 'list_onboarding_threads',
  title: 'List email threads for an onboarding',
  description: [
    'List earlier emails already sent to a person (group emails and one-to-one emails), newest first, so an onboarding invite can be sent as a reply in one of them.',
    'Call this before create_onboarding_draft and offer the user "New email" plus these as "subject, date". Not for the Dubai office: Dubai invites are always new emails, so do not offer threads there and pass replyToEmailId null.',
  ].join(' '),
  scope: 'admin.read',
  anyOf: MANAGE,
  input: { ...userRef },
  output: {
    threads: z.array(z.object({ emailId: z.string(), subject: z.string(), sentAt: dateIST.nullable() })),
  },
  annotations: READ_ONLY,
  audit: 'personal-data',
  handler: async (input: { userId?: string; email?: string }, ctx: McpContext) => {
    const userId = await resolveUserId(input);
    const { threads } = await onboardingToolDeps.listInviteThreads(ctx.actor, userId);
    const out = threads.map((thread) => ({ emailId: thread.id, subject: thread.subject, sentAt: maybeDateIST(thread.sentAt) }));
    const summary = out.length
      ? [`${out.length} earlier email(s) to this person, newest first:`, ...out.map((thread) => `- ${thread.subject}${thread.sentAt ? `, ${thread.sentAt.ist}` : ''} (emailId ${thread.emailId})`)].join('\n')
      : 'No earlier emails were sent to this person, so the invite will be a new email.';
    return { structured: { threads: out }, summary, counts: { returned: out.length }, targetIds: [userId] };
  },
});

export const onboardingTools: ToolDef[] = [
  listOnboardingIntegrationsTool,
  listOnboardingThreadsTool,
  listOnboardingsTool,
  getOnboardingProgressTool,
  listOnboardingDraftsTool,
  createOnboardingDraftTool,
  updateOnboardingDraftTool,
  deleteOnboardingDraftTool,
];
