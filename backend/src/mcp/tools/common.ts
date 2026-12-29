import { z } from 'zod';
import { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { formatIST } from '../../lib/send-at';
import { ServiceError } from '../../services/admin/actor';
import { OnboardingBrief, UserSummary } from '../../services/admin/users.service';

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
