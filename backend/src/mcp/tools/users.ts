import { z } from 'zod';
import { Permission } from '../../db/models/permission-group.model';
import { ServiceError } from '../../services/admin/actor';
import * as usersService from '../../services/admin/users.service';
import { McpContext } from '../context';
import { ToolDef, defineTool } from '../tool-registry';
import {
  READ_ONLY,
  cursor,
  dateIST,
  groupRef,
  limit,
  moreHint,
  objectId,
  onboardingBriefOut,
  onboardingBriefOutput,
  personLine,
  requireUserRef,
  toDateIST,
  userRef,
  userSummaryOut,
  userSummaryOutput,
  userSummaryShape,
} from './common';

export const usersToolDeps = {
  searchUsers: usersService.searchUsers,
  getUser: usersService.getUser,
  createPlainUser: usersService.createPlainUser,
};

const USER_READ = [Permission.ManageUsers, Permission.EmailUsers];

interface SearchUsersInput {
  query?: string;
  isAdmin?: boolean;
  groupId?: string;
  limit: number;
  cursor?: string;
}

export const searchUsersTool = defineTool({
  name: 'search_users',
  title: 'Search users',
  description: [
    'Find people (employees, candidates and admins) in the NK Securities admin dashboard by name or email.',
    'Use it to turn a name the user mentions into a user id before calling get_user, add_group_members, set_member_values or any email tool.',
    'Every word in query must match the first name, last name or email (case-insensitive, substring). Filter by isAdmin or by groupId (from list_user_groups).',
    'Returns users newest first with id, name, email, isAdmin, the groups they belong to and, when you may see onboardings, their latest onboarding status.',
    'Results are paged: pass nextCursor back as cursor for more. total is the number of matches across all pages.',
  ].join(' '),
  scope: 'admin.read',
  anyOf: USER_READ,
  input: {
    query: z
      .string()
      .max(200)
      .optional()
      .describe('Words to look for in first name, last name or email, e.g. "priya" or "sharma@". Leave out to list everyone.'),
    isAdmin: z.boolean().optional().describe('true for dashboard admins only, false for non-admins only. Leave out for both.'),
    groupId: objectId('group').optional().describe('Only members of this user group (id from list_user_groups).'),
    limit,
    cursor,
  },
  output: {
    users: z.array(userSummaryOutput),
    total: z.number().int().describe('Matches across all pages.'),
    nextCursor: z.string().optional().describe('Pass as cursor to get the next page. Absent on the last page.'),
  },
  annotations: READ_ONLY,
  audit: 'personal-data',
  handler: async (input: SearchUsersInput, ctx: McpContext) => {
    const result = await usersToolDeps.searchUsers(ctx.actor, {
      query: input.query,
      isAdmin: input.isAdmin,
      groupId: input.groupId,
      limit: input.limit,
      cursor: input.cursor,
    });
    const structured = { ...result, users: result.items.map(userSummaryOut) };
    const lines = result.items.map((user) => `- ${personLine(user)}${user.isAdmin ? ' [admin]' : ''}`);
    const summary = result.items.length
      ? `Found ${result.total} user(s); showing ${result.items.length}:\n${lines.join('\n')}${moreHint(result.nextCursor)}`
      : 'No users match.';
    return { structured, summary, counts: { returned: result.items.length } };
  },
});

export const getUserTool = defineTool({
  name: 'get_user',
  title: 'Get user details',
  description: [
    'Show one person in detail by userId or email: profile, the user groups they are in and, depending on your permissions,',
    'their onboardings (status, started, department, location, employment type, created, expires, submitted), their permission group,',
    'and counts of emails already sent to them and still scheduled.',
    'Fields you may not see are left out, not null. Onboarding answers and documents are never available here; send the user to the dashboard for those.',
    'Use search_users first if you only have a name. Related: list_sent_emails for the emails themselves.',
  ].join(' '),
  scope: 'admin.read',
  anyOf: USER_READ,
  input: userRef,
  output: {
    ...userSummaryShape,
    createdAt: dateIST.optional().describe('When the account was created. Needs Manage Users or Manage Permissions.'),
    permissionGroup: groupRef
      .nullable()
      .optional()
      .describe('Dashboard permission group (admins). Needs Manage Users or Manage Permissions.'),
    onboardings: z
      .array(onboardingBriefOutput)
      .optional()
      .describe('All onboardings, newest first. Present only when you may see onboardings.'),
    emailCounts: z
      .object({ sent: z.number().int(), scheduled: z.number().int() })
      .optional()
      .describe('Emails sent and still scheduled for this person. Needs Email Users.'),
  },
  annotations: READ_ONLY,
  audit: 'personal-data',
  handler: async (input: { userId?: string; email?: string }, ctx: McpContext) => {
    const detail = await usersToolDeps.getUser(ctx.actor, requireUserRef(input));
    const structured: Record<string, unknown> = userSummaryOut(detail);
    if (detail.createdAt) structured.createdAt = toDateIST(detail.createdAt);
    if (detail.onboardings) structured.onboardings = detail.onboardings.map(onboardingBriefOut);
    const parts = [personLine(detail)];
    if (detail.groups.length) parts.push(`Groups: ${detail.groups.map((group) => group.name).join(', ')}`);
    if (detail.latestOnboarding) parts.push(`Latest onboarding: ${detail.latestOnboarding.status}`);
    if (detail.emailCounts) parts.push(`Emails: ${detail.emailCounts.sent} sent, ${detail.emailCounts.scheduled} scheduled`);
    return { structured, summary: parts.join('\n'), targetIds: [detail.id] };
  },
});

interface CreateUserInput {
  email: string;
  firstName: string;
  lastName: string;
}

export const createUserTool = defineTool({
  name: 'create_user',
  title: 'Create user',
  description: [
    'Add a new non-admin person (for example a new joiner) to the dashboard so they can be put in groups, emailed or invited to onboarding.',
    'No email is sent. Admin accounts cannot be created here; that stays in the dashboard.',
    'Check with search_users first: if the email already exists this fails and tells you the existing user id.',
    'Returns the new user with its id. Related: add_group_members, preview_onboarding_invite.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: [Permission.ManageUsers],
  input: {
    email: z.email().max(254).describe('Work or personal email address of the new person. Stored in lowercase.'),
    firstName: z.string().trim().min(1).max(100).describe('First name, as it should appear in emails.'),
    lastName: z.string().trim().min(1).max(100).describe('Last name.'),
  },
  output: {
    user: z.object({
      id: z.string(),
      email: z.string(),
      firstName: z.string(),
      lastName: z.string(),
      isAdmin: z.boolean(),
    }),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  audit: 'always',
  handler: async (input: CreateUserInput, ctx: McpContext) => {
    try {
      const user = await usersToolDeps.createPlainUser(ctx.actor, input);
      return { structured: { user }, summary: `Created ${personLine(user)}.`, targetIds: [user.id] };
    } catch (err) {
      if (err instanceof ServiceError && err.reason === 'duplicate_email' && err.extra?.existingUserId) {
        throw new ServiceError(
          409,
          `A user with this email already exists (user id ${String(err.extra.existingUserId)}). Use get_user to see them.`,
          'duplicate_email',
          err.extra,
        );
      }
      throw err;
    }
  },
});

export const userTools: ToolDef[] = [searchUsersTool, getUserTool, createUserTool];
