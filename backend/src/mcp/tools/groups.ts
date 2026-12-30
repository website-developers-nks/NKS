import { z } from 'zod';
import { Types } from 'mongoose';
import { Permission } from '../../db/models/permission-group.model';
import { User } from '../../db/models/user.model';
import { UserGroup } from '../../db/models/user-group.model';
import { ServiceError } from '../../services/admin/actor';
import * as groupsService from '../../services/admin/groups.service';
import { GroupSummary, MAX_FIELD_VALUE_LENGTH, MAX_GROUP_FIELDS } from '../../services/admin/groups.service';
import { McpContext } from '../context';
import { ToolDef, defineTool } from '../tool-registry';
import {
  READ_ONLY,
  cursor,
  dateIST,
  fullName,
  limit,
  moreHint,
  objectId,
  personLine,
  requireUserRef,
  toDateIST,
  userSummaryOut,
  userSummaryShape,
} from './common';

const GROUP_READ = [Permission.ManageUsers, Permission.EmailUsers];
const GROUP_MANAGE = [Permission.ManageUsers];

const groupId = objectId('group').describe('The user group\'s id (from list_user_groups).');

const groupSummaryShape = {
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  memberCount: z.number().int(),
  createdAt: dateIST,
  updatedAt: dateIST,
};

const groupSummaryOutput = z.object(groupSummaryShape);

const fieldOutput = z.object({
  key: z.string().describe('Placeholder key, used as {{key}} in group emails.'),
  label: z.string().describe('Name shown in the dashboard.'),
});

function groupOut(group: GroupSummary) {
  return { ...group, createdAt: toDateIST(group.createdAt), updatedAt: toDateIST(group.updatedAt) };
}

function groupLine(group: GroupSummary): string {
  return `${group.name} (id ${group.id}, ${group.memberCount} member${group.memberCount === 1 ? '' : 's'})`;
}

const writeAnnotations = (destructive: boolean, idempotent: boolean) => ({
  readOnlyHint: false,
  destructiveHint: destructive,
  idempotentHint: idempotent,
  openWorldHint: false,
});

export const listUserGroupsTool = defineTool({
  name: 'list_user_groups',
  title: 'List user groups',
  description: [
    'List the user groups (named lists of people such as a joining batch or a team) used for group emails.',
    'Optionally filter by words in the name or description. Returns id, name, description, member count and dates, newest first, paged with cursor.',
    'Use get_user_group to see the members and custom fields of one group. Related: create_user_group, preview_group_email.',
  ].join(' '),
  scope: 'admin.read',
  anyOf: GROUP_READ,
  input: {
    query: z.string().max(200).optional().describe('Words to look for in the group name or description. Leave out to list all groups.'),
    limit,
    cursor,
  },
  output: {
    groups: z.array(groupSummaryOutput),
    total: z.number().int().describe('Matches across all pages.'),
    nextCursor: z.string().optional().describe('Pass as cursor to get the next page. Absent on the last page.'),
  },
  annotations: READ_ONLY,
  audit: 'never',
  handler: async (input: { query?: string; limit: number; cursor?: string }, ctx: McpContext) => {
    const result = await groupsService.listGroupsPage(ctx.actor, input);
    const lines = result.items.map((group) => `- ${groupLine(group)}`);
    const summary = result.items.length
      ? `Found ${result.total} group(s); showing ${result.items.length}:\n${lines.join('\n')}${moreHint(result.nextCursor)}`
      : 'No user groups match.';
    return { structured: { groups: result.items.map(groupOut), total: result.total, nextCursor: result.nextCursor }, summary };
  },
});

export const getUserGroupTool = defineTool({
  name: 'get_user_group',
  title: 'Get user group',
  description: [
    'Show one user group with all its members and its custom fields.',
    'Custom fields are per-member values typed by admins (for example "Joining date" or "Desk"), used as {{key}} placeholders in group emails.',
    'Each member comes with id, name, email, their groups, onboarding status when you may see onboardings, and values: their value for every field key (empty string when not set).',
    'Use it to resolve member names to ids, or to check values before preview_group_email. Related: set_member_values, set_group_fields, add_group_members.',
  ].join(' '),
  scope: 'admin.read',
  anyOf: GROUP_READ,
  input: { groupId },
  output: {
    ...groupSummaryShape,
    createdBy: z.object({ name: z.string(), email: z.string() }).nullable(),
    fields: z.array(fieldOutput),
    members: z.array(
      z.object({
        ...userSummaryShape,
        values: z.record(z.string(), z.string()).describe('This member\'s value for each field key; empty string when not set.'),
      }),
    ),
  },
  annotations: READ_ONLY,
  audit: 'personal-data',
  handler: async (input: { groupId: string }, ctx: McpContext) => {
    const group = await groupsService.getGroup(ctx.actor, { groupId: input.groupId });
    const members = group.members.map((member) => ({
      ...userSummaryOut(member),
      values: group.memberValues[member.id] ?? {},
    }));
    const structured = { ...groupOut(group), createdBy: group.createdBy, fields: group.fields, members };
    const fieldText = group.fields.length ? group.fields.map((field) => `${field.label} {{${field.key}}}`).join(', ') : 'none';
    const memberText = group.members.map((member) => `- ${personLine(member)}`).join('\n');
    const summary = `${groupLine(group)}\nFields: ${fieldText}\nMembers:\n${memberText || '(none)'}`;
    return { structured, summary, targetIds: [group.id], counts: { members: group.members.length } };
  },
});

const memberIds = z
  .array(objectId('user'))
  .max(1000)
  .optional()
  .describe('User ids to add (from search_users).');

const memberEmails = z
  .array(z.string().trim().min(3).max(254))
  .max(1000)
  .optional()
  .describe('Email addresses of existing users to add.');

export const createUserGroupTool = defineTool({
  name: 'create_user_group',
  title: 'Create user group',
  description: [
    'Create a new user group, optionally with its first members given by user id and/or email.',
    'Every given person must already exist (create_user first); if any is unknown nothing is created and the error lists them.',
    'Group names must be unique. Returns the new group. Related: add_group_members, set_group_fields.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: GROUP_MANAGE,
  input: {
    name: z.string().trim().min(1).max(groupsService.MAX_GROUP_NAME_LENGTH).describe('Unique group name, e.g. "Jan 2027 joiners".'),
    description: z
      .string()
      .max(groupsService.MAX_GROUP_DESCRIPTION_LENGTH)
      .optional()
      .describe('Short note on what the group is for.'),
    memberIds,
    memberEmails,
  },
  output: { group: groupSummaryOutput },
  annotations: writeAnnotations(false, false),
  audit: 'always',
  handler: async (
    input: { name: string; description?: string; memberIds?: string[]; memberEmails?: string[] },
    ctx: McpContext,
  ) => {
    const group = await groupsService.createGroup(ctx.actor, input);
    return { structured: { group: groupOut(group) }, summary: `Created group ${groupLine(group)}.`, targetIds: [group.id] };
  },
});

export const updateUserGroupTool = defineTool({
  name: 'update_user_group',
  title: 'Rename or describe a user group',
  description: [
    'Change a user group\'s name and/or description. Give only what should change; an empty description clears it.',
    'Members and fields are not touched (use add_group_members, remove_group_member, set_group_fields). Returns the updated group.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: GROUP_MANAGE,
  input: {
    groupId,
    name: z.string().trim().min(1).max(groupsService.MAX_GROUP_NAME_LENGTH).optional().describe('New unique name.'),
    description: z
      .string()
      .max(groupsService.MAX_GROUP_DESCRIPTION_LENGTH)
      .optional()
      .describe('New description. An empty string removes it.'),
  },
  output: { group: groupSummaryOutput },
  annotations: writeAnnotations(false, true),
  audit: 'always',
  handler: async (input: { groupId: string; name?: string; description?: string }, ctx: McpContext) => {
    if (input.name === undefined && input.description === undefined) {
      throw new ServiceError(400, 'Give a new name or description.', 'invalid_input');
    }
    const group = await groupsService.updateGroup(ctx.actor, input);
    return { structured: { group: groupOut(group) }, summary: `Updated group ${groupLine(group)}.`, targetIds: [group.id] };
  },
});

async function alreadyMembersAsGiven(ids: string[], emails: string[] | undefined): Promise<string[]> {
  if (!ids.length || !emails?.length) return ids;
  const given = new Map(emails.map((email) => [email.trim().toLowerCase(), email.trim()]));
  const users = await User.find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) } }, { email: 1 }).lean();
  const emailById = new Map(users.map((user) => [String(user._id), user.email.toLowerCase()]));
  return ids.map((id) => {
    const email = emailById.get(id);
    return email && given.has(email) ? given.get(email)! : id;
  });
}

export const addGroupMembersTool = defineTool({
  name: 'add_group_members',
  title: 'Add people to a user group',
  description: [
    'Add existing users to a user group by user id and/or email. People already in the group are left as they are.',
    'Returns added (how many joined now), alreadyMembers and notFound. alreadyMembers and notFound use the identifiers you passed:',
    'an email when you gave that person by email, otherwise the user id. Unknown people are skipped, not created: use create_user for them.',
    'Related: remove_group_member, get_user_group.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: GROUP_MANAGE,
  input: {
    groupId,
    userIds: memberIds,
    emails: memberEmails,
  },
  output: {
    group: groupSummaryOutput,
    added: z.number().int().describe('How many people joined the group in this call.'),
    alreadyMembers: z.array(z.string()).describe('People who were already members, as you identified them (email or id).'),
    notFound: z.array(z.string()).describe('Ids or emails that match no user.'),
  },
  annotations: writeAnnotations(false, true),
  audit: 'always',
  handler: async (input: { groupId: string; userIds?: string[]; emails?: string[] }, ctx: McpContext) => {
    if (!input.userIds?.length && !input.emails?.length) {
      throw new ServiceError(400, 'Give at least one userId or email to add.', 'invalid_input');
    }
    const result = await groupsService.addMembers(ctx.actor, input);
    const alreadyMembers = await alreadyMembersAsGiven(result.alreadyMembers, input.emails);
    const { added, notFound, ...group } = result;
    const parts = [`Added ${added} to ${groupLine(group)}.`];
    if (alreadyMembers.length) parts.push(`Already members: ${alreadyMembers.join(', ')}.`);
    if (notFound.length) parts.push(`Not found: ${notFound.join(', ')}.`);
    return {
      structured: { group: groupOut(group), added, alreadyMembers, notFound },
      summary: parts.join(' '),
      targetIds: [group.id],
      counts: { added, alreadyMembers: alreadyMembers.length, notFound: notFound.length },
    };
  },
});

async function resolveMemberId(input: { userId?: string; email?: string }): Promise<{ id: string; label: string }> {
  const ref = requireUserRef(input);
  const user = await User.findOne(
    ref.userId ? { _id: new Types.ObjectId(ref.userId) } : { email: ref.email!.trim().toLowerCase() },
    { email: 1, firstName: 1, lastName: 1 },
  ).lean();
  if (!user) throw new ServiceError(404, 'User not found.', 'not_found');
  return { id: String(user._id), label: `${fullName(user)} <${user.email}>` };
}

export const removeGroupMemberTool = defineTool({
  name: 'remove_group_member',
  title: 'Remove a person from a user group',
  description: [
    'Take one person out of a user group, given by userId or email. Their custom field values in this group are deleted too.',
    'The user account itself stays. Reversible by add_group_members, but deleted field values are not restored. Ask the user before removing.',
    'Fails if the person is not a member. Returns the updated group.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: GROUP_MANAGE,
  input: {
    groupId,
    userId: objectId('user').optional().describe('Id of the member to remove. Give this or email.'),
    email: z.string().trim().min(3).max(254).optional().describe('Email of the member to remove. Give this or userId.'),
  },
  output: { ok: z.literal(true), group: groupSummaryOutput },
  annotations: writeAnnotations(true, true),
  audit: 'always',
  handler: async (input: { groupId: string; userId?: string; email?: string }, ctx: McpContext) => {
    const member = await resolveMemberId(input);
    const current = await UserGroup.findById(input.groupId, { members: 1 }).lean();
    if (!current) throw new ServiceError(404, 'Group not found.', 'not_found');
    if (!(current.members ?? []).some((id) => String(id) === member.id)) {
      throw new ServiceError(404, `${member.label} is not a member of this group.`, 'not_member');
    }
    const group = await groupsService.removeMember(ctx.actor, { groupId: input.groupId, userId: member.id });
    return {
      structured: { ok: true as const, group: groupOut(group) },
      summary: `Removed ${member.label} from ${groupLine(group)}.`,
      targetIds: [group.id, member.id],
    };
  },
});

export const setGroupFieldsTool = defineTool({
  name: 'set_group_fields',
  title: 'Set a group\'s custom fields',
  description: [
    'Replace the full list of custom fields of a user group. Each field has a label (shown in the dashboard) and a key used as {{key}} in group emails;',
    'leave key out to keep the key of an existing field with the same label, or to derive one from the label (e.g. "Joining date" becomes joiningDate).',
    `Send every field that should remain: fields missing from the list are removed together with all their values. At most ${MAX_GROUP_FIELDS} fields;`,
    'labels up to 60 characters, unique, and not clashing with built-in placeholders like firstName. Values of kept fields stay as they are.',
    'Call get_user_group first to see current fields. Returns the resulting fields and which were removed. Related: set_member_values.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: GROUP_READ,
  input: {
    groupId,
    fields: z
      .array(
        z.object({
          key: z
            .string()
            .max(40)
            .optional()
            .describe('Existing or new placeholder key (letters and digits, starting with a letter). Usually leave out.'),
          label: z.string().max(60).describe('Field name shown in the dashboard, e.g. "Joining date".'),
        }),
      )
      .max(MAX_GROUP_FIELDS)
      .describe('The complete list of fields the group should have, in display order.'),
  },
  output: {
    fields: z.array(fieldOutput),
    removedFields: z.array(fieldOutput).describe('Fields that existed before and were removed with their values.'),
  },
  annotations: writeAnnotations(true, true),
  audit: 'always',
  handler: async (input: { groupId: string; fields: { key?: string; label: string }[] }, ctx: McpContext) => {
    const before = await UserGroup.findById(input.groupId, { fields: 1 }).lean();
    const result = await groupsService.setFields(ctx.actor, {
      groupId: input.groupId,
      fields: input.fields,
      keepExistingValues: true,
    });
    const keptKeys = new Set(result.fields.map((field) => field.key));
    const removedFields = (before?.fields ?? [])
      .filter((field) => !keptKeys.has(field.key))
      .map((field) => ({ key: field.key, label: field.label }));
    const fieldText = result.fields.length ? result.fields.map((field) => `${field.label} {{${field.key}}}`).join(', ') : 'none';
    const removedText = removedFields.length ? ` Removed: ${removedFields.map((field) => field.label).join(', ')}.` : '';
    return {
      structured: { fields: result.fields, removedFields },
      summary: `Fields now: ${fieldText}.${removedText}`,
      targetIds: [input.groupId],
      counts: { fields: result.fields.length, removed: removedFields.length },
    };
  },
});

export const setMemberValuesTool = defineTool({
  name: 'set_member_values',
  title: 'Set members\' custom field values',
  description: [
    'Fill in or change custom field values for members of a user group (the per-person values behind {{key}} placeholders in group emails).',
    'values maps each member (user id or email) to the cells to change, each cell named by field key or label: {"a@x.com": {"Joining date": "2 Jan"}}.',
    'Only the given cells change; everything else stays. An empty string clears a cell.',
    `Each value up to ${MAX_FIELD_VALUE_LENGTH} characters. People who are not members and fields that do not exist are skipped and reported back.`,
    'Returns updated (cells changed), unknownMembers and unknownFields. Use set_group_fields to add fields first. Related: get_user_group.',
  ].join(' '),
  scope: 'admin.write',
  anyOf: GROUP_READ,
  input: {
    groupId,
    values: z
      .record(
        z.string().min(1).max(254).describe('Member user id or email.'),
        z
          .record(z.string().min(1).max(60).describe('Field key or label.'), z.string().max(MAX_FIELD_VALUE_LENGTH).describe('New value; empty string clears it.'))
          .describe('Cells to change for this member.'),
      )
      .describe('Map of member (id or email) to {field key or label: value}.'),
  },
  output: {
    updated: z.number().int().describe('How many cells were set or cleared.'),
    unknownMembers: z.array(z.string()).describe('Ids or emails that are not members of this group.'),
    unknownFields: z.array(z.string()).describe('Field keys or labels that do not exist in this group.'),
  },
  annotations: writeAnnotations(true, true),
  audit: 'always',
  handler: async (input: { groupId: string; values: Record<string, Record<string, string>> }, ctx: McpContext) => {
    if (!Object.keys(input.values).length) throw new ServiceError(400, 'Give at least one member and value.', 'invalid_input');
    const result = await groupsService.setMemberValues(ctx.actor, input);
    const parts = [`Updated ${result.updated} cell${result.updated === 1 ? '' : 's'}.`];
    if (result.unknownMembers.length) parts.push(`Not members: ${result.unknownMembers.join(', ')}.`);
    if (result.unknownFields.length) parts.push(`Unknown fields: ${result.unknownFields.join(', ')}.`);
    return {
      structured: result,
      summary: parts.join(' '),
      targetIds: [input.groupId],
      counts: { updated: result.updated, unknownMembers: result.unknownMembers.length, unknownFields: result.unknownFields.length },
    };
  },
});

export const groupTools: ToolDef[] = [
  listUserGroupsTool,
  getUserGroupTool,
  createUserGroupTool,
  updateUserGroupTool,
  addGroupMembersTool,
  removeGroupMemberTool,
  setGroupFieldsTool,
  setMemberValuesTool,
];
