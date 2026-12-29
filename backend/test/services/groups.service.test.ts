import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { startTestDb } from '../helpers/db';
import { User, IUser } from '../../src/db/models/user.model';
import { UserGroup } from '../../src/db/models/user-group.model';
import { OnboardingAuth, Company, OfficeLocation } from '../../src/db/models/onboarding-auth.model';
import { Permission } from '../../src/db/models/permission-group.model';
import { AdminActor, ServiceError } from '../../src/services/admin/actor';
import {
  listGroups,
  getGroup,
  createGroup,
  updateGroup,
  deleteGroup,
  addMembers,
  removeMember,
  setFields,
  setMemberValues,
} from '../../src/services/admin/groups.service';

let stop: () => Promise<void>;
let admin: IUser;
let ada: IUser;
let bob: IUser;
let cat: IUser;

function actor(permissions: Permission[]): AdminActor {
  return { admin, permissions };
}

const manage = () => actor([Permission.ManageUsers]);
const emailer = () => actor([Permission.EmailUsers]);
const nobody = () => actor([Permission.ViewAuditLogs]);

function isServiceError(status: number, message?: string, reason?: string) {
  return (err: unknown) => {
    assert.ok(err instanceof ServiceError, String(err));
    assert.equal(err.status, status);
    if (message !== undefined) assert.equal(err.message, message);
    if (reason !== undefined) assert.equal(err.reason, reason);
    return true;
  };
}

async function valuesOf(groupId: string) {
  const group = await UserGroup.findById(groupId).lean();
  return JSON.parse(JSON.stringify(group?.memberValues ?? {}));
}

before(async () => {
  const db = await startTestDb();
  stop = db.stop;
  await User.init();
  await UserGroup.init();
  admin = await User.create({ email: 'root@x.com', firstName: 'Root', lastName: 'Admin', isAdmin: true });
  ada = await User.create({ email: 'ada@x.com', firstName: 'Ada', lastName: 'Lovelace' });
  bob = await User.create({ email: 'bob@x.com', firstName: 'Bob', lastName: 'Builder' });
  cat = await User.create({ email: 'cat@x.com', firstName: 'Cat', lastName: 'Stevens' });
  await OnboardingAuth.create({
    onboardingKey: 'k1',
    user: ada._id,
    ttl: 1,
    company: Object.values(Company)[0],
    location: Object.values(OfficeLocation)[0],
    completed: true,
  });
});

after(async () => {
  await stop();
});

test('createGroup, listGroups, updateGroup, deleteGroup', async () => {
  const created = await createGroup(manage(), { name: '  Alpha  ', description: 'first', memberIds: [String(ada._id)] });
  assert.equal(created.name, 'Alpha');
  assert.equal(created.memberCount, 1);
  assert.deepEqual(Object.keys(created), ['id', 'name', 'description', 'memberCount', 'createdAt', 'updatedAt']);
  await assert.rejects(() => createGroup(manage(), { name: 'alpha2', memberEmails: ['ghost@x.com'] }), isServiceError(404));
  const viaEmail = await createGroup(manage(), { name: 'ByEmail', memberEmails: ['BOB@x.com'] });
  assert.equal(viaEmail.memberCount, 1);
  await assert.rejects(() => createGroup(manage(), { name: 'Alpha' }), isServiceError(409, 'A group with that name already exists.'));
  await assert.rejects(() => createGroup(manage(), { name: '' }), isServiceError(400, 'A group name is required.'));
  await assert.rejects(() => createGroup(emailer(), { name: 'x' }), isServiceError(403));

  const list = await listGroups(emailer());
  assert.deepEqual(list.map((g) => g.name), ['Alpha', 'ByEmail']);

  const updated = await updateGroup(manage(), { groupId: created.id, description: '' });
  assert.equal(updated.description, null);
  await assert.rejects(() => updateGroup(manage(), { groupId: 'bad', name: 'x' }), isServiceError(400, 'Invalid group id.'));
  await assert.rejects(() => updateGroup(emailer(), { groupId: created.id, name: 'x' }), isServiceError(403));

  await assert.rejects(() => deleteGroup(emailer(), { groupId: viaEmail.id }), isServiceError(403));
  assert.deepEqual(await deleteGroup(manage(), { groupId: viaEmail.id }), { id: viaEmail.id, deleted: true });
  await assert.rejects(() => deleteGroup(manage(), { groupId: viaEmail.id }), isServiceError(404, 'Group not found.'));
});

test('addMembers reports added, alreadyMembers and notFound', async () => {
  const group = await createGroup(manage(), { name: 'Beta', memberIds: [String(ada._id)] });
  const ghost = new Types.ObjectId().toString();
  const result = await addMembers(manage(), {
    groupId: group.id,
    userIds: [String(ada._id), String(bob._id), ghost],
    emails: ['CAT@x.com', 'none@x.com'],
  });
  assert.equal(result.added, 2);
  assert.deepEqual(result.alreadyMembers, [String(ada._id)]);
  assert.deepEqual(result.notFound.sort(), [ghost, 'none@x.com'].sort());
  assert.equal(result.memberCount, 3);
  await assert.rejects(() => addMembers(emailer(), { groupId: group.id, userIds: [String(bob._id)] }), isServiceError(403));
});

test('addMembers strict mode keeps the REST errors', async () => {
  const group = await createGroup(manage(), { name: 'Gamma' });
  await assert.rejects(
    () => addMembers(manage(), { groupId: group.id, userIds: [new Types.ObjectId().toString()], failOnMissing: true }),
    isServiceError(404, 'Some of those users no longer exist. Reload the list and try again.'),
  );
  await assert.rejects(() => addMembers(manage(), { groupId: group.id, userIds: [], failOnMissing: true }), isServiceError(400, 'Choose at least one user to add.'));
  await assert.rejects(() => addMembers(manage(), { groupId: group.id, failOnMissing: true }), isServiceError(400, 'userIds must be a list.'));
  const ok = await addMembers(manage(), { groupId: group.id, userIds: [String(bob._id)], failOnMissing: true });
  assert.equal(ok.added, 1);
});

test('getGroup returns members, fields and memberValues with visibility rules', async () => {
  const group = await createGroup(manage(), { name: 'Delta', description: 'd', memberIds: [String(ada._id), String(bob._id)] });
  await setFields(emailer(), { groupId: group.id, fields: [{ label: 'Laptop tag' }], values: { [String(ada._id)]: { laptopTag: 'LT-1' } } });

  const plain = await getGroup(emailer(), { groupId: group.id });
  assert.equal(plain.name, 'Delta');
  assert.deepEqual(plain.fields, [{ key: 'laptopTag', label: 'Laptop tag' }]);
  assert.deepEqual(plain.memberValues, { [String(ada._id)]: { laptopTag: 'LT-1' }, [String(bob._id)]: { laptopTag: '' } });
  assert.deepEqual(plain.members.map((m) => m.email), ['ada@x.com', 'bob@x.com']);
  assert.equal('latestOnboarding' in plain.members[0], false);
  assert.ok(plain.members[0].groups.some((g) => g.name === 'Delta'));

  const withOnboarding = await getGroup(actor([Permission.EmailUsers, Permission.ViewOnboardingResults]), { groupId: group.id });
  assert.equal(withOnboarding.members[0].latestOnboarding?.status, 'completed');

  await assert.rejects(() => getGroup(emailer(), { groupId: new Types.ObjectId().toString() }), isServiceError(404, 'Group not found.'));
  await assert.rejects(() => getGroup(nobody(), { groupId: group.id }), isServiceError(403));
});

test('removeMember drops values too', async () => {
  const group = await createGroup(manage(), { name: 'Epsilon', memberIds: [String(ada._id), String(bob._id)] });
  await setFields(manage(), { groupId: group.id, fields: [{ label: 'Seat' }], values: { [String(bob._id)]: { seat: '4' } } });
  await assert.rejects(() => removeMember(emailer(), { groupId: group.id, userId: String(bob._id) }), isServiceError(403));
  await assert.rejects(() => removeMember(manage(), { groupId: 'x', userId: String(bob._id) }), isServiceError(400, 'Invalid id.'));
  const after = await removeMember(manage(), { groupId: group.id, userId: String(bob._id) });
  assert.equal(after.memberCount, 1);
  assert.deepEqual(await valuesOf(group.id), {});
});

test('setFields validates like the PUT route', async () => {
  const group = await createGroup(manage(), { name: 'Zeta', memberIds: [String(ada._id)] });
  await assert.rejects(() => setFields(manage(), { groupId: group.id, fields: 'x' as never }), isServiceError(400, 'Fields must be a list.'));
  await assert.rejects(() => setFields(manage(), { groupId: group.id, fields: [{ label: 'First name' }] }), isServiceError(400));
  await assert.rejects(() => setFields(manage(), { groupId: group.id, fields: [{ label: 'A' }, { label: 'a' }] }), isServiceError(400, 'There are two fields called "a". Give each field a different name.'));
  await assert.rejects(
    () => setFields(manage(), { groupId: group.id, fields: [{ label: 'Note' }], values: { [String(ada._id)]: { note: 'x'.repeat(1001) } } }),
    isServiceError(400, 'A value for "Note" is too long. Keep each value under 1000 characters.'),
  );
  await assert.rejects(() => setFields(nobody(), { groupId: group.id, fields: [] }), isServiceError(403));
  const saved = await setFields(manage(), { groupId: group.id, fields: [{ label: 'Note' }], values: { [String(ada._id)]: { note: '  hi ' }, [String(bob._id)]: { note: 'no' } } });
  assert.deepEqual(saved, { fields: [{ key: 'note', label: 'Note' }], values: { [String(ada._id)]: { note: 'hi' } } });
});

test('setMemberValues merges one cell without touching others', async () => {
  const group = await createGroup(manage(), { name: 'Eta', memberIds: [String(ada._id), String(bob._id)] });
  await setFields(manage(), {
    groupId: group.id,
    fields: [{ label: 'Laptop tag' }, { label: 'Desk' }],
    values: { [String(ada._id)]: { laptopTag: 'LT-1', desk: 'D1' }, [String(bob._id)]: { laptopTag: 'LT-2' } },
  });

  const result = await setMemberValues(emailer(), { groupId: group.id, values: { [String(ada._id)]: { desk: ' D9 ' } } });
  assert.deepEqual(result, { updated: 1, unknownMembers: [], unknownFields: [] });
  assert.deepEqual(await valuesOf(group.id), {
    [String(ada._id)]: { laptopTag: 'LT-1', desk: 'D9' },
    [String(bob._id)]: { laptopTag: 'LT-2' },
  });
});

test('setMemberValues clears with empty string, resolves emails and labels, reports unknowns', async () => {
  const group = await createGroup(manage(), { name: 'Theta', memberIds: [String(ada._id), String(bob._id)] });
  await setFields(manage(), {
    groupId: group.id,
    fields: [{ label: 'Laptop tag' }, { label: 'Desk' }],
    values: { [String(ada._id)]: { laptopTag: 'LT-1', desk: 'D1' } },
  });

  const result = await setMemberValues(manage(), {
    groupId: group.id,
    values: {
      'ADA@x.com': { 'laptop tag': '', Desk: 'D2' },
      [String(bob._id)]: { laptopTag: 'LT-7', colour: 'red' },
      'cat@x.com': { desk: 'D3' },
      'ghost@x.com': { desk: 'D4' },
    },
  });
  assert.equal(result.updated, 3);
  assert.deepEqual(result.unknownMembers, ['cat@x.com', 'ghost@x.com']);
  assert.deepEqual(result.unknownFields, ['colour']);
  assert.deepEqual(await valuesOf(group.id), {
    [String(ada._id)]: { desk: 'D2' },
    [String(bob._id)]: { laptopTag: 'LT-7' },
  });
});

test('setMemberValues enforces the value length limit and permissions', async () => {
  const group = await createGroup(manage(), { name: 'Iota', memberIds: [String(ada._id)] });
  await setFields(manage(), { groupId: group.id, fields: [{ label: 'Note' }] });
  await assert.rejects(
    () => setMemberValues(manage(), { groupId: group.id, values: { [String(ada._id)]: { note: 'x'.repeat(1001) } } }),
    isServiceError(400, 'A value for "Note" is too long. Keep each value under 1000 characters.'),
  );
  await assert.rejects(
    () => setMemberValues(manage(), { groupId: group.id, values: { [String(ada._id)]: { note: 5 as never } } }),
    isServiceError(400, 'Invalid field values.'),
  );
  assert.deepEqual(await valuesOf(group.id), {});
  await assert.rejects(() => setMemberValues(nobody(), { groupId: group.id, values: {} }), isServiceError(403));
  await assert.rejects(() => setMemberValues(manage(), { groupId: new Types.ObjectId().toString(), values: {} }), isServiceError(404, 'Group not found.'));
});

test('mutations without permission are 403', async () => {
  const group = await createGroup(manage(), { name: 'Kappa' });
  const noGroup: AdminActor = { admin, permissions: [] };
  await assert.rejects(() => addMembers(noGroup, { groupId: group.id, userIds: [String(cat._id)] }), isServiceError(403, undefined, 'no_permission_group'));
  await assert.rejects(() => setFields(noGroup, { groupId: group.id, fields: [] }), isServiceError(403, undefined, 'no_permission_group'));
});

test('setFields keepExistingValues keeps a cell written between its read and its write', async () => {
  const group = await createGroup(manage(), { name: 'Race', memberIds: [String(ada._id), String(bob._id)] });
  await setFields(manage(), {
    groupId: group.id,
    fields: [{ label: 'Desk' }, { label: 'Laptop' }],
    values: { [String(ada._id)]: { desk: 'D1', laptop: 'L1' }, [String(bob._id)]: { laptop: 'L2' } },
  });

  const realUpdateOne = UserGroup.updateOne.bind(UserGroup);
  let injected = false;
  (UserGroup as unknown as { updateOne: unknown }).updateOne = async (...args: unknown[]) => {
    if (!injected) {
      injected = true;
      await UserGroup.collection.updateOne(
        { _id: new Types.ObjectId(group.id) },
        { $set: { [`memberValues.${String(bob._id)}.desk`]: 'D7' } },
      );
    }
    return (realUpdateOne as (...a: unknown[]) => unknown)(...args);
  };
  let saved;
  try {
    saved = await setFields(emailer(), { groupId: group.id, fields: [{ label: 'Desk' }], keepExistingValues: true });
  } finally {
    (UserGroup as unknown as { updateOne: unknown }).updateOne = realUpdateOne;
  }

  assert.ok(injected);
  assert.deepEqual(saved.fields, [{ key: 'desk', label: 'Desk' }]);
  assert.deepEqual(saved.values, { [String(ada._id)]: { desk: 'D1' }, [String(bob._id)]: { desk: 'D7' } });
  assert.deepEqual(await valuesOf(group.id), {
    [String(ada._id)]: { desk: 'D1' },
    [String(bob._id)]: { desk: 'D7' },
  });
});

test('setFields keepExistingValues reuses keys by label and ignores the snapshot path', async () => {
  const group = await createGroup(manage(), { name: 'Keys', memberIds: [String(ada._id)] });
  await setFields(manage(), { groupId: group.id, fields: [{ key: 'seat', label: 'Desk' }], values: { [String(ada._id)]: { seat: 'S1' } } });
  const saved = await setFields(manage(), {
    groupId: group.id,
    fields: [{ label: 'desk' }, { label: 'Start time' }],
    keepExistingValues: true,
  });
  assert.deepEqual(saved, {
    fields: [{ key: 'seat', label: 'desk' }, { key: 'startTime', label: 'Start time' }],
    values: { [String(ada._id)]: { seat: 'S1', startTime: '' } },
  });
  await assert.rejects(
    () => setFields(manage(), { groupId: new Types.ObjectId().toString(), fields: [], keepExistingValues: true }),
    isServiceError(404, 'Group not found.'),
  );
});
