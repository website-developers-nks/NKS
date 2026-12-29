import { Types } from 'mongoose';
import { User } from '../../db/models/user.model';
import { UserGroup, IUserGroup } from '../../db/models/user-group.model';
import { Permission } from '../../db/models/permission-group.model';
import { EMAIL_PLACEHOLDERS } from '../../lib/email-placeholders';
import { AdminActor, ServiceError, assertPermission } from './actor';
import { UserSummary, escapeRegex, summarizeUsers } from './users.service';
import { afterCursorFilter, decodeCursor, encodeCursor } from './pagination';

export const MAX_GROUP_NAME_LENGTH = 80;
export const MAX_GROUP_DESCRIPTION_LENGTH = 300;
export const MAX_GROUP_FIELDS = 30;
export const MAX_FIELD_VALUE_LENGTH = 1000;
const MAX_GROUP_PAGE = 100;
const RESERVED_FIELD_KEYS = new Set([...EMAIL_PLACEHOLDERS.map((key) => key.toLowerCase()), 'if', 'else']);

export interface GroupSummary {
  id: string;
  name: string;
  description: string | null;
  memberCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface GroupMember extends UserSummary {
  createdAt: Date;
}

export interface GroupDetail extends GroupSummary {
  fields: { key: string; label: string }[];
  createdBy: { name: string; email: string } | null;
  members: GroupMember[];
  memberValues: Record<string, Record<string, string>>;
}

export interface GroupFieldInput {
  key?: unknown;
  label?: unknown;
}

export function fieldKeyFromLabel(label: string): string {
  const words = label.normalize('NFKD').replace(/[^A-Za-z0-9 ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const key = words
    .map((word, index) => (index === 0 ? word.charAt(0).toLowerCase() : word.charAt(0).toUpperCase()) + word.slice(1))
    .join('');
  return /^[0-9]/.test(key) ? `field${key}` : key;
}

export function groupFieldValues(group: { fields?: { key: string }[]; memberValues?: Map<string, Map<string, string>> | Record<string, Record<string, string>> }, userId: string): Record<string, string> {
  const raw = group.memberValues instanceof Map ? group.memberValues.get(userId) : group.memberValues?.[userId];
  const own: Record<string, string> = {};
  for (const field of group.fields ?? []) {
    const value = raw instanceof Map ? raw.get(field.key) : raw?.[field.key];
    own[field.key] = typeof value === 'string' ? value : '';
  }
  return own;
}

export function serializeUserGroup(group: IUserGroup): GroupSummary {
  return {
    id: (group._id as object).toString(),
    name: group.name,
    description: group.description ?? null,
    memberCount: group.members?.length ?? 0,
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
  };
}

function parseGroupFields(body: { name?: unknown; description?: unknown }, requireName: boolean) {
  const fields: { name?: string; description?: string } = {};

  if (body.name !== undefined || requireName) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return { error: 'A group name is required.' };
    if (name.length > MAX_GROUP_NAME_LENGTH) return { error: `Group names can be at most ${MAX_GROUP_NAME_LENGTH} characters.` };
    fields.name = name;
  }

  if (body.description !== undefined) {
    const description = typeof body.description === 'string' ? body.description.trim() : '';
    if (description.length > MAX_GROUP_DESCRIPTION_LENGTH) {
      return { error: `Descriptions can be at most ${MAX_GROUP_DESCRIPTION_LENGTH} characters.` };
    }
    fields.description = description;
  }

  return { fields };
}

async function findUsersByIds(raw: unknown): Promise<Types.ObjectId[]> {
  if (!Array.isArray(raw)) throw new ServiceError(400, 'userIds must be a list.');
  const ids = [...new Set(raw.map(String))];
  if (ids.some((id) => !Types.ObjectId.isValid(id))) throw new ServiceError(400, 'Invalid user id.');
  const found = await User.find({ _id: { $in: ids } }, { _id: 1 }).lean();
  if (found.length !== ids.length) {
    throw new ServiceError(404, 'Some of those users no longer exist. Reload the list and try again.');
  }
  return ids.map((id) => new Types.ObjectId(id));
}

async function resolveUsers(userIds: unknown, emails: unknown): Promise<{ ids: Types.ObjectId[]; notFound: string[] }> {
  if (userIds !== undefined && !Array.isArray(userIds)) throw new ServiceError(400, 'userIds must be a list.');
  if (emails !== undefined && !Array.isArray(emails)) throw new ServiceError(400, 'emails must be a list.');

  const rawIds = [...new Set(((userIds as unknown[] | undefined) ?? []).map(String))];
  if (rawIds.some((id) => !Types.ObjectId.isValid(id))) throw new ServiceError(400, 'Invalid user id.');
  const rawEmails = [...new Set(((emails as unknown[] | undefined) ?? []).map((email) => String(email).trim()).filter(Boolean))];

  const [byId, byEmail] = await Promise.all([
    rawIds.length ? User.find({ _id: { $in: rawIds } }, { _id: 1 }).lean() : Promise.resolve([]),
    rawEmails.length
      ? User.find({ email: { $in: rawEmails.map((email) => email.toLowerCase()) } }, { _id: 1, email: 1 }).lean()
      : Promise.resolve([]),
  ]);

  const foundIds = new Set(byId.map((user) => String(user._id)));
  const foundEmails = new Map(byEmail.map((user) => [user.email.toLowerCase(), String(user._id)]));
  const notFound = [
    ...rawIds.filter((id) => !foundIds.has(id)),
    ...rawEmails.filter((email) => !foundEmails.has(email.toLowerCase())),
  ];
  const ids = [...new Set([...foundIds, ...foundEmails.values()])].map((id) => new Types.ObjectId(id));
  return { ids, notFound };
}

function isDuplicateKey(err: unknown) {
  return (err as { code?: number })?.code === 11000;
}

function assertGroupId(groupId: string) {
  if (!Types.ObjectId.isValid(groupId)) throw new ServiceError(400, 'Invalid group id.');
}

export function normalizeFieldValue(field: { label: string }, value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  if (value.length > MAX_FIELD_VALUE_LENGTH) {
    throw new ServiceError(400, `A value for "${field.label}" is too long. Keep each value under ${MAX_FIELD_VALUE_LENGTH} characters.`);
  }
  return value.trim();
}

export async function listGroups(actor: AdminActor): Promise<GroupSummary[]> {
  assertPermission(actor, Permission.ManageUsers, Permission.EmailUsers);
  const groups = await UserGroup.find().sort({ name: 1 }).collation({ locale: 'en' });
  return groups.map(serializeUserGroup);
}

export interface ListGroupsPageInput {
  query?: string;
  limit: number;
  cursor?: string;
}

export interface ListGroupsPageResult {
  items: GroupSummary[];
  total: number;
  nextCursor?: string;
}

export async function listGroupsPage(actor: AdminActor, input: ListGroupsPageInput): Promise<ListGroupsPageResult> {
  assertPermission(actor, Permission.ManageUsers, Permission.EmailUsers);

  const limit = Math.min(Math.max(Math.trunc(Number(input.limit) || 0), 1), MAX_GROUP_PAGE);
  const conditions: Record<string, unknown>[] = [];
  const terms = (input.query ?? '').trim().split(/\s+/).filter(Boolean);
  for (const term of terms) {
    const pattern = new RegExp(escapeRegex(term), 'i');
    conditions.push({ $or: [{ name: pattern }, { description: pattern }] });
  }

  const filter = conditions.length ? { $and: conditions } : {};
  const pageFilter = input.cursor ? { $and: [...conditions, afterCursorFilter(decodeCursor(input.cursor))] } : filter;

  const [total, groups] = await Promise.all([
    UserGroup.countDocuments(filter),
    UserGroup.find(pageFilter).sort({ createdAt: -1, _id: -1 }).limit(limit + 1),
  ]);

  const page = groups.slice(0, limit);
  const result: ListGroupsPageResult = { items: page.map(serializeUserGroup), total };
  if (groups.length > limit) {
    const last = page[page.length - 1];
    result.nextCursor = encodeCursor({ createdAt: last.createdAt, id: String(last._id) });
  }
  return result;
}

export async function getGroup(actor: AdminActor, input: { groupId: string }): Promise<GroupDetail> {
  assertPermission(actor, Permission.ManageUsers, Permission.EmailUsers);
  assertGroupId(input.groupId);

  const group = await UserGroup.findById(input.groupId);
  if (!group) throw new ServiceError(404, 'Group not found.');

  const members = await User.find(
    { _id: { $in: group.members } },
    { email: 1, firstName: 1, lastName: 1, isAdmin: 1, createdAt: 1 },
  )
    .sort({ firstName: 1, lastName: 1 })
    .collation({ locale: 'en' })
    .lean();

  const creator = group.createdBy
    ? await User.findById(group.createdBy, { firstName: 1, lastName: 1, email: 1 }).lean()
    : null;

  const summaries = await summarizeUsers(actor, members);

  return {
    ...serializeUserGroup(group),
    fields: group.fields.map((field) => ({ key: field.key, label: field.label })),
    memberCount: members.length,
    createdBy: creator?.email ? { name: `${creator.firstName} ${creator.lastName}`.trim(), email: creator.email } : null,
    members: summaries.map((summary, index) => ({ ...summary, createdAt: members[index].createdAt })),
    memberValues: Object.fromEntries(members.map((user) => [user._id.toString(), groupFieldValues(group, user._id.toString())])),
  };
}

export async function createGroup(
  actor: AdminActor,
  input: { name?: unknown; description?: unknown; memberIds?: unknown; memberEmails?: unknown },
): Promise<GroupSummary> {
  assertPermission(actor, Permission.ManageUsers);

  const parsed = parseGroupFields(input, true);
  if ('error' in parsed) throw new ServiceError(400, parsed.error!);

  let members: Types.ObjectId[] = [];
  if (input.memberIds !== undefined) members = await findUsersByIds(input.memberIds);
  if (input.memberEmails !== undefined) {
    const resolved = await resolveUsers(undefined, input.memberEmails);
    if (resolved.notFound.length) {
      throw new ServiceError(404, `No user found for ${resolved.notFound.join(', ')}.`, 'not_found', { notFound: resolved.notFound });
    }
    const seen = new Set(members.map(String));
    members = [...members, ...resolved.ids.filter((id) => !seen.has(String(id)))];
  }

  try {
    const group = await UserGroup.create({
      ...parsed.fields,
      members,
      createdBy: actor.admin._id,
    });
    return serializeUserGroup(group);
  } catch (err) {
    if (isDuplicateKey(err)) throw new ServiceError(409, 'A group with that name already exists.');
    throw err;
  }
}

export async function updateGroup(
  actor: AdminActor,
  input: { groupId: string; name?: unknown; description?: unknown },
): Promise<GroupSummary> {
  assertPermission(actor, Permission.ManageUsers);
  assertGroupId(input.groupId);

  const parsed = parseGroupFields({ name: input.name, description: input.description }, false);
  if ('error' in parsed) throw new ServiceError(400, parsed.error!);

  const update: Record<string, unknown> = {};
  if (parsed.fields.name !== undefined) update.name = parsed.fields.name;
  if (parsed.fields.description !== undefined) {
    if (parsed.fields.description) update.description = parsed.fields.description;
    else update.$unset = { description: 1 };
  }

  try {
    const group = await UserGroup.findByIdAndUpdate(input.groupId, update, { returnDocument: 'after', runValidators: true });
    if (!group) throw new ServiceError(404, 'Group not found.');
    return serializeUserGroup(group);
  } catch (err) {
    if (isDuplicateKey(err)) throw new ServiceError(409, 'A group with that name already exists.');
    throw err;
  }
}

export async function deleteGroup(actor: AdminActor, input: { groupId: string }): Promise<{ id: string; deleted: true }> {
  assertPermission(actor, Permission.ManageUsers);
  assertGroupId(input.groupId);
  const deleted = await UserGroup.findByIdAndDelete(input.groupId);
  if (!deleted) throw new ServiceError(404, 'Group not found.');
  return { id: input.groupId, deleted: true };
}

export async function addMembers(
  actor: AdminActor,
  input: { groupId: string; userIds?: unknown; emails?: unknown; failOnMissing?: boolean },
): Promise<GroupSummary & { added: number; alreadyMembers: string[]; notFound: string[] }> {
  assertPermission(actor, Permission.ManageUsers);
  assertGroupId(input.groupId);

  let ids: Types.ObjectId[];
  let notFound: string[] = [];
  if (input.failOnMissing) {
    ids = await findUsersByIds(input.userIds);
  } else {
    const resolved = await resolveUsers(input.userIds, input.emails);
    ids = resolved.ids;
    notFound = resolved.notFound;
  }
  if (!ids.length && (input.failOnMissing || !notFound.length)) {
    throw new ServiceError(400, 'Choose at least one user to add.');
  }

  const before = await UserGroup.findById(input.groupId, { members: 1 }).lean();
  if (!before) throw new ServiceError(404, 'Group not found.');

  const existing = new Set((before.members ?? []).map(String));
  const alreadyMembers = ids.map(String).filter((id) => existing.has(id));

  const group = ids.length
    ? await UserGroup.findByIdAndUpdate(input.groupId, { $addToSet: { members: { $each: ids } } }, { returnDocument: 'after' })
    : await UserGroup.findById(input.groupId);
  if (!group) throw new ServiceError(404, 'Group not found.');

  return {
    ...serializeUserGroup(group),
    added: group.members.length - (before.members?.length ?? 0),
    alreadyMembers,
    notFound,
  };
}

export async function removeMember(actor: AdminActor, input: { groupId: string; userId: string }): Promise<GroupSummary> {
  assertPermission(actor, Permission.ManageUsers);
  if (!Types.ObjectId.isValid(input.groupId) || !Types.ObjectId.isValid(input.userId)) {
    throw new ServiceError(400, 'Invalid id.');
  }

  const group = await UserGroup.findByIdAndUpdate(
    input.groupId,
    { $pull: { members: new Types.ObjectId(input.userId) }, $unset: { [`memberValues.${input.userId}`]: 1 } },
    { returnDocument: 'after' },
  );
  if (!group) throw new ServiceError(404, 'Group not found.');
  return serializeUserGroup(group);
}

function cleanGroupFields(fields: GroupFieldInput[]): Array<{ key: string; label: string }> {
  const cleanFields: Array<{ key: string; label: string }> = [];
  const seenKeys = new Set<string>();
  const seenLabels = new Set<string>();
  for (const entry of fields) {
    const label = typeof entry?.label === 'string' ? entry.label.trim() : '';
    if (!label) throw new ServiceError(400, 'Every field needs a name.');
    if (label.length > 60) {
      throw new ServiceError(400, `"${label.slice(0, 20)}…" is too long. Keep field names under 60 characters.`);
    }
    const key = typeof entry.key === 'string' && entry.key.trim() ? entry.key.trim() : fieldKeyFromLabel(label);
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key) || key.length > 40) {
      throw new ServiceError(400, `"${label}" needs at least one letter or number in its name.`);
    }
    if (RESERVED_FIELD_KEYS.has(key.toLowerCase())) {
      throw new ServiceError(400, `"${label}" is already available as {{${key}}}, so it cannot be a field. Pick another name.`);
    }
    if (seenKeys.has(key.toLowerCase()) || seenLabels.has(label.toLowerCase())) {
      throw new ServiceError(400, `There are two fields called "${label}". Give each field a different name.`);
    }
    seenKeys.add(key.toLowerCase());
    seenLabels.add(label.toLowerCase());
    cleanFields.push({ key, label });
  }
  return cleanFields;
}

function plainMemberValues(raw: unknown): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  const entries = raw instanceof Map ? [...raw.entries()] : Object.entries((raw ?? {}) as Record<string, unknown>);
  for (const [memberId, cells] of entries) {
    const cellEntries = cells instanceof Map ? [...cells.entries()] : Object.entries((cells ?? {}) as Record<string, unknown>);
    out[String(memberId)] = Object.fromEntries(cellEntries.filter(([, value]) => typeof value === 'string')) as Record<string, string>;
  }
  return out;
}

export async function setFields(
  actor: AdminActor,
  input: { groupId: string; fields: GroupFieldInput[]; values?: unknown; keepExistingValues?: boolean },
): Promise<{ fields: { key: string; label: string }[]; values: Record<string, Record<string, string>> }> {
  assertPermission(actor, Permission.ManageUsers, Permission.EmailUsers);
  assertGroupId(input.groupId);

  const { values } = input;
  if (!Array.isArray(input.fields)) throw new ServiceError(400, 'Fields must be a list.');
  if (input.fields.length > MAX_GROUP_FIELDS) throw new ServiceError(400, `A group can have at most ${MAX_GROUP_FIELDS} fields.`);
  if (values !== undefined && (typeof values !== 'object' || values === null || Array.isArray(values))) {
    throw new ServiceError(400, 'Invalid field values.');
  }

  const keepExisting = input.keepExistingValues === true && values === undefined;
  const group = await UserGroup.findById(
    input.groupId,
    keepExisting ? { members: 1, fields: 1, memberValues: 1 } : { members: 1 },
  ).lean();

  let requested = input.fields;
  if (keepExisting && group) {
    const keyByLabel = new Map((group.fields ?? []).map((field) => [field.label.trim().toLowerCase(), field.key]));
    requested = input.fields.map((entry) => {
      const hasKey = typeof entry?.key === 'string' && entry.key.trim();
      const label = typeof entry?.label === 'string' ? entry.label.trim().toLowerCase() : '';
      const existingKey = keyByLabel.get(label);
      return hasKey || !existingKey ? entry : { ...entry, key: existingKey };
    });
  }
  const cleanFields = cleanGroupFields(requested);

  if (!group) throw new ServiceError(404, 'Group not found.');

  const memberIds = new Set((group.members ?? []).map(String));

  if (keepExisting) {
    const keptKeys = new Set(cleanFields.map((field) => field.key));
    const removedKeys = (group.fields ?? []).map((field) => field.key).filter((key) => !keptKeys.has(key));
    const holders = new Set([...memberIds, ...Object.keys(plainMemberValues(group.memberValues))]);
    const unset: Record<string, 1> = {};
    for (const memberId of holders) {
      for (const key of removedKeys) unset[`memberValues.${memberId}.${key}`] = 1;
    }
    const update: Record<string, unknown> = { $set: { fields: cleanFields } };
    if (Object.keys(unset).length) update.$unset = unset;
    const result = await UserGroup.updateOne({ _id: input.groupId }, update);
    if (!result.matchedCount) throw new ServiceError(404, 'Group not found.');
  } else {
    const cleanValues: Record<string, Record<string, string>> = {};
    for (const [memberId, raw] of Object.entries((values ?? {}) as Record<string, unknown>)) {
      if (!memberIds.has(memberId) || typeof raw !== 'object' || raw === null) continue;
      const own: Record<string, string> = {};
      for (const field of cleanFields) {
        const value = normalizeFieldValue(field, (raw as Record<string, unknown>)[field.key]);
        if (value) own[field.key] = value;
      }
      if (Object.keys(own).length) cleanValues[memberId] = own;
    }
    await UserGroup.updateOne({ _id: input.groupId }, { $set: { fields: cleanFields, memberValues: cleanValues } });
  }

  const saved = await UserGroup.findById(input.groupId);
  if (!saved) throw new ServiceError(404, 'Group not found.');
  const savedMembers = keepExisting ? (saved.members ?? []).map(String) : [...memberIds];
  return {
    fields: saved.fields.map((field) => ({ key: field.key, label: field.label })),
    values: Object.fromEntries(savedMembers.map((memberId) => [memberId, groupFieldValues(saved, memberId)])),
  };
}

export async function setMemberValues(
  actor: AdminActor,
  input: { groupId: string; values: Record<string, Record<string, string>> },
): Promise<{ updated: number; unknownMembers: string[]; unknownFields: string[] }> {
  assertPermission(actor, Permission.ManageUsers, Permission.EmailUsers);
  assertGroupId(input.groupId);

  const { values } = input;
  if (typeof values !== 'object' || values === null || Array.isArray(values)) {
    throw new ServiceError(400, 'Invalid field values.');
  }

  const group = await UserGroup.findById(input.groupId, { members: 1, fields: 1 }).lean();
  if (!group) throw new ServiceError(404, 'Group not found.');

  const memberIds = new Set((group.members ?? []).map(String));
  const fields = group.fields ?? [];
  const fieldsByKey = new Map(fields.map((field) => [field.key, field]));
  const fieldsByName = new Map<string, { key: string; label: string }>();
  for (const field of fields) {
    fieldsByName.set(field.label.trim().toLowerCase(), field);
    fieldsByName.set(field.key.toLowerCase(), field);
  }

  const emailKeys = Object.keys(values).filter((ref) => !Types.ObjectId.isValid(ref) || !memberIds.has(ref));
  const byEmail = new Map<string, string>();
  if (emailKeys.length && memberIds.size) {
    const users = await User.find(
      { _id: { $in: [...memberIds].map((id) => new Types.ObjectId(id)) }, email: { $in: emailKeys.map((ref) => ref.trim().toLowerCase()) } },
      { _id: 1, email: 1 },
    ).lean();
    for (const user of users) byEmail.set(user.email.toLowerCase(), String(user._id));
  }

  const unknownMembers: string[] = [];
  const unknownFields = new Set<string>();
  const set: Record<string, string> = {};
  const unset: Record<string, 1> = {};

  for (const [ref, cells] of Object.entries(values)) {
    const memberId = memberIds.has(ref) ? ref : byEmail.get(ref.trim().toLowerCase());
    if (!memberId) {
      unknownMembers.push(ref);
      continue;
    }
    if (typeof cells !== 'object' || cells === null || Array.isArray(cells)) {
      throw new ServiceError(400, 'Invalid field values.');
    }
    for (const [fieldRef, value] of Object.entries(cells)) {
      const field = fieldsByKey.get(fieldRef) ?? fieldsByName.get(fieldRef.trim().toLowerCase());
      if (!field) {
        unknownFields.add(fieldRef);
        continue;
      }
      if (typeof value !== 'string') throw new ServiceError(400, 'Invalid field values.');
      const path = `memberValues.${memberId}.${field.key}`;
      const clean = normalizeFieldValue(field, value);
      delete set[path];
      delete unset[path];
      if (clean) set[path] = clean;
      else unset[path] = 1;
    }
  }

  const update: Record<string, unknown> = {};
  if (Object.keys(set).length) update.$set = set;
  if (Object.keys(unset).length) update.$unset = unset;
  if (Object.keys(update).length) await UserGroup.updateOne({ _id: input.groupId }, update);

  return {
    updated: Object.keys(set).length + Object.keys(unset).length,
    unknownMembers,
    unknownFields: [...unknownFields],
  };
}
