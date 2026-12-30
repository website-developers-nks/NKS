import { z } from 'zod';
import { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { formatIST } from '../../lib/send-at';
import { User } from '../../db/models/user.model';
import { ServiceError } from '../../services/admin/actor';
import { OnboardingBrief, UserSummary } from '../../services/admin/users.service';
import { SendMeta } from '../../services/admin/emails.service';
import { McpContext } from '../context';

export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;

export const limit = z
  .number()
  .int()
  .min(1)
  .max(MAX_LIMIT)
  .default(DEFAULT_LIMIT)
  .describe(`How many results to return in this page (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}).`);

export const cursor = z
  .string()
  .max(500)
  .optional()
  .describe('Opaque cursor from the previous page\'s nextCursor. Leave out to get the first page.');

export const objectId = (what: string) =>
  z.string().regex(/^[a-f0-9]{24}$/i, `Must be a ${what} id (24 hex characters).`);

export const userRef = {
  userId: objectId('user').optional().describe('The user\'s id (from search_users). Give this or email.'),
  email: z.string().trim().min(3).max(254).optional().describe('The user\'s email address. Give this or userId.'),
};

export const DATE_FILTER = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;

export const dateFilter = (description: string) =>
  z
    .string()
    .regex(DATE_FILTER, 'Use a date like 2026-12-29 or a date-time with an offset like 2026-12-29T09:30:00+05:30.')
    .optional()
    .describe(description);

export const dateIST = z.object({
  iso: z.string().describe('ISO 8601 date-time in UTC.'),
  ist: z.string().describe('The same moment written for India Standard Time, e.g. "2 Jan 2027, 9:30 AM IST".'),
});

export type DateIST = z.infer<typeof dateIST>;

export function toDateIST(value: Date | string): DateIST {
  const date = value instanceof Date ? value : new Date(value);
  return { iso: date.toISOString(), ist: formatIST(date) };
}

export function maybeDateIST(value: Date | string | null | undefined): DateIST | null {
  return value ? toDateIST(value) : null;
}

export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const groupRef = z.object({ id: z.string(), name: z.string() });

export const onboardingBriefOutput = z.object({
  id: z.string(),
  status: z.enum(['pending', 'completed', 'expired']),
  started: z.boolean(),
  department: z.string().nullable(),
  location: z.string(),
  employmentType: z.string(),
  createdAt: dateIST,
  expiresAt: dateIST.nullable(),
  submittedAt: dateIST.optional(),
});

export const userSummaryShape = {
  id: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  email: z.string(),
  isAdmin: z.boolean(),
  groups: z.array(groupRef),
  latestOnboarding: onboardingBriefOutput
    .optional()
    .describe('Latest onboarding. Present only when your permissions allow seeing onboardings.'),
};

export const userSummaryOutput = z.object(userSummaryShape);

export function onboardingBriefOut(brief: OnboardingBrief) {
  const out: Record<string, unknown> = {
    ...brief,
    createdAt: toDateIST(brief.createdAt),
    expiresAt: maybeDateIST(brief.expiresAt),
  };
  if (brief.submittedAt) out.submittedAt = toDateIST(brief.submittedAt);
  else delete out.submittedAt;
  return out;
}

export function userSummaryOut<U extends UserSummary>(user: U): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(user as object) };
  if (user.latestOnboarding) out.latestOnboarding = onboardingBriefOut(user.latestOnboarding);
  else delete out.latestOnboarding;
  return out;
}

export function fullName(user: { firstName?: string; lastName?: string; email: string }): string {
  return `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || user.email;
}

export function personLine(user: { id: string; firstName?: string; lastName?: string; email: string }): string {
  return `${fullName(user)} <${user.email}> (id ${user.id})`;
}

export function requireUserRef(input: { userId?: string; email?: string }): { userId?: string; email?: string } {
  if (input.userId) return { userId: input.userId };
  if (input.email) return { email: input.email };
  throw new ServiceError(400, 'Give a userId or an email.', 'invalid_input');
}

export function moreHint(nextCursor: string | undefined): string {
  return nextCursor ? '\nMore results exist: call again with cursor set to nextCursor.' : '';
}

export const CONFIRM_LINE = 'Show this preview to the user and send only after they confirm.';

export function sendRules(checkWhere: string): string {
  return [
    'Show the preview to the user first and call this only after they explicitly agree; never invent a token.',
    'The content is taken from the preview, so nothing can be changed here; run the preview again to change anything.',
    'Calling again with the same token after a success returns the same result without sending again.',
    'If the result has reason confirmation_in_progress, the first attempt is still running: wait a few seconds and retry with the same token.',
    `If the result has reason outcome_unknown, do NOT run the preview again: tell the user it may have gone out and ask them to check ${checkWhere} first.`,
    'If the result has reason timeout, call this same send tool again with the same confirmationToken: it returns the stored result, or confirmation_in_progress while the first attempt is still running. Never run the preview again after a timeout.',
    'If the result has reason confirmation_invalid, the token expired or was already used for something else: run the preview again.',
    'If the result has reason send_quota, the hourly limit of 20 AI sends is reached: the token stays valid until it expires, so try again later with the same token.',
  ].join(' ');
}

export const SEND_ANNOTATIONS: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
export const PREVIEW_ANNOTATIONS: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

export const notIncludedShape = {
  notIncluded: z
    .array(z.string())
    .describe('Plain sentences naming what this email will NOT include. Read them out to the user and get an explicit yes that this is fine before calling the send tool.'),
};

export function notIncludedLines(items: string[]): string[] {
  if (!items.length) return [];
  return ['Not included (point these out and ask the user to confirm this is fine):', ...items.map((item) => `- ${item}`)];
}

export function askOptionalFirst(fields: string): string {
  return [
    `Before calling this, ask the user about the optional items (${fields}) unless they already said what they want; do not silently leave them out.`,
    'When showing the preview, read out notIncluded and ask the user to confirm that is fine before calling the send tool.',
  ].join(' ');
}

export const confirmationShape = {
  confirmationToken: z.string().describe('Pass to the matching send tool after the user confirms. Valid once, for 15 minutes.'),
  expiresAt: dateIST.describe('When the confirmation token stops working.'),
};

export function confirmationTokenInput(previewTool: string) {
  return z.string().min(1).max(200).describe(`The confirmationToken from ${previewTool}, after the user confirmed.`);
}

export function sendMeta(ctx: McpContext): SendMeta {
  return { via: 'ai', mcpClientName: ctx.clientName };
}

export async function resolveUserId(input: { userId?: string; email?: string }): Promise<string> {
  if (input.userId) return input.userId;
  if (!input.email) throw new ServiceError(400, 'Give a userId or an email.', 'invalid_input');
  const user = await User.findOne({ email: input.email.trim().toLowerCase() }, { _id: 1 }).lean();
  if (!user) throw new ServiceError(404, `No user has the email ${input.email.trim()}. Use search_users or create_user first.`, 'not_found');
  return String(user._id);
}
