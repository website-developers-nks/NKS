import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { startTestDb } from '../helpers/db';
import { User, IUser } from '../../src/db/models/user.model';
import { UserGroup } from '../../src/db/models/user-group.model';
import { OnboardingAuth, Company, OfficeLocation, Department } from '../../src/db/models/onboarding-auth.model';
import { ScheduledEmail, ScheduledEmailStatus } from '../../src/db/models/scheduled-email.model';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { Permission } from '../../src/db/models/permission-group.model';
import { AdminActor, ServiceError } from '../../src/services/admin/actor';
import {
  searchUsers,
  getUser,
  createPlainUser,
  listUserDirectory,
  listUsers,
} from '../../src/services/admin/users.service';
import { encodeCursor, decodeCursor } from '../../src/services/admin/pagination';
import { onboardingStatus } from '../../src/services/admin/onboarding-status';

let stop: () => Promise<void>;
let admin: IUser;
let ada: IUser;
let bob: IUser;
let groupId: string;

function actor(permissions: Permission[]): AdminActor {
  return { admin, permissions };
}

function isServiceError(status: number, reason?: string) {
  return (err: unknown) => {
    assert.ok(err instanceof ServiceError, String(err));
    assert.equal(err.status, status);
    if (reason !== undefined) assert.equal(err.reason, reason);
    return true;
  };
}

before(async () => {
  const db = await startTestDb();
  stop = db.stop;
  await User.init();
  admin = await User.create({ email: 'root@x.com', firstName: 'Root', lastName: 'Admin', isAdmin: true });
  ada = await User.create({ email: 'ada@x.com', firstName: 'Ada', lastName: 'Lovelace' });
  bob = await User.create({ email: 'bob@example.org', firstName: 'Bob', lastName: 'Builder' });
  const group = await UserGroup.create({ name: 'Engineers', members: [ada._id] });
  groupId = String(group._id);
  await OnboardingAuth.create({
    onboardingKey: 'k-old',
    user: ada._id,
    ttl: 1,
    company: Object.values(Company)[0],
    location: Object.values(OfficeLocation)[0],
    expirationDate: new Date(Date.now() - 86_400_000),
    createdAt: new Date(Date.now() - 10 * 86_400_000),
  });
  await OnboardingAuth.create({
    onboardingKey: 'k-new',
    user: ada._id,
    ttl: 1,
    company: Object.values(Company)[0],
    location: Object.values(OfficeLocation)[0],
    department: Object.values(Department)[0],
    expirationDate: new Date(Date.now() + 86_400_000),
    lastActivityAt: new Date(),
  });
  await ScheduledEmail.create([
    { user: ada._id, title: 'a', contentHtml: 'x', scheduledAt: new Date(), status: ScheduledEmailStatus.Sent },
    { recipients: [ada._id, bob._id], title: 'b', contentHtml: 'x', scheduledAt: new Date(), status: ScheduledEmailStatus.Sent },
    { user: ada._id, title: 'c', contentHtml: 'x', scheduledAt: new Date(), status: ScheduledEmailStatus.Pending },
    { user: ada._id, title: 'd', contentHtml: 'x', scheduledAt: new Date(), status: ScheduledEmailStatus.Cancelled },
  ]);
});

after(async () => {
  await stop();
});

test('searchUsers matches a name substring', async () => {
  const result = await searchUsers(actor([Permission.EmailUsers]), { query: 'lovel', limit: 10 });
  assert.equal(result.total, 1);
  assert.equal(result.items[0].email, 'ada@x.com');
  assert.deepEqual(result.items[0].groups, [{ id: groupId, name: 'Engineers' }]);
});

test('searchUsers matches email and full name', async () => {
  const byEmail = await searchUsers(actor([Permission.ManageUsers]), { query: 'EXAMPLE.org', limit: 10 });
  assert.deepEqual(byEmail.items.map((u) => u.email), ['bob@example.org']);
  const byName = await searchUsers(actor([Permission.ManageUsers]), { query: 'bob build', limit: 10 });
  assert.deepEqual(byName.items.map((u) => u.email), ['bob@example.org']);
});

test('searchUsers treats regex characters literally', async () => {
  const result = await searchUsers(actor([Permission.ManageUsers]), { query: '.*', limit: 10 });
  assert.equal(result.total, 0);
});

test('searchUsers filters by isAdmin and group', async () => {
  const admins = await searchUsers(actor([Permission.ManageUsers]), { isAdmin: true, limit: 10 });
  assert.deepEqual(admins.items.map((u) => u.email), ['root@x.com']);
  const members = await searchUsers(actor([Permission.ManageUsers]), { groupId, limit: 10 });
  assert.deepEqual(members.items.map((u) => u.email), ['ada@x.com']);
  await assert.rejects(() => searchUsers(actor([Permission.ManageUsers]), { groupId: 'nope', limit: 10 }), isServiceError(400));
});

test('EmailUsers-only actor gets no latestOnboarding key', async () => {
  const result = await searchUsers(actor([Permission.EmailUsers]), { query: 'ada', limit: 10 });
  assert.equal('latestOnboarding' in result.items[0], false);
});

test('ManageOnboardings actor gets latestOnboarding with started', async () => {
  const result = await searchUsers(actor([Permission.ManageOnboardings, Permission.EmailUsers]), { query: 'ada', limit: 10 });
  const brief = result.items[0].latestOnboarding;
  assert.ok(brief);
  assert.equal(brief.status, 'pending');
  assert.equal(brief.started, true);
  assert.equal(brief.department, Object.values(Department)[0]);
  assert.equal('onboardingKey' in brief, false);
  const bobResult = await searchUsers(actor([Permission.ViewOnboardingList, Permission.EmailUsers]), { query: 'bob', limit: 10 });
  assert.equal(bobResult.items[0].latestOnboarding, undefined);
});

test('searchUsers paginates with a cursor ordered by createdAt desc', async () => {
  const a = actor([Permission.ManageUsers]);
  const first = await searchUsers(a, { limit: 2 });
  assert.equal(first.total, 3);
  assert.equal(first.items.length, 2);
  assert.ok(first.nextCursor);
  const second = await searchUsers(a, { limit: 2, cursor: first.nextCursor });
  assert.equal(second.items.length, 1);
  assert.equal(second.nextCursor, undefined);
  const all = [...first.items, ...second.items].map((u) => u.email);
  assert.deepEqual(all, ['bob@example.org', 'ada@x.com', 'root@x.com']);
});

test('searchUsers rejects a bad cursor and missing permission', async () => {
  await assert.rejects(() => searchUsers(actor([Permission.ManageUsers]), { limit: 2, cursor: 'garbage' }), isServiceError(400, 'invalid_cursor'));
  await assert.rejects(() => searchUsers(actor([Permission.ViewAuditLogs]), { limit: 2 }), isServiceError(403, 'missing_permission'));
});

test('cursor round trip', () => {
  const id = new Types.ObjectId().toString();
  const createdAt = new Date('2026-01-02T03:04:05.000Z');
  const decoded = decodeCursor(encodeCursor({ createdAt, id }));
  assert.equal(decoded.id, id);
  assert.equal(decoded.createdAt.toISOString(), createdAt.toISOString());
  assert.throws(() => decodeCursor(Buffer.from('{"createdAt":"x","id":"y"}').toString('base64url')), isServiceError(400, 'invalid_cursor'));
});

test('getUser by email returns detail with counts and onboardings', async () => {
  const detail = await getUser(actor([Permission.EmailUsers, Permission.ViewOnboardingResults]), { email: 'ADA@x.com' });
  assert.equal(detail.id, String(ada._id));
  assert.deepEqual(detail.emailCounts, { sent: 2, scheduled: 1 });
  assert.equal(detail.onboardings?.length, 2);
  assert.deepEqual(detail.onboardings?.map((o) => o.status), ['pending', 'expired']);
  assert.equal(detail.onboardings?.[1].started, false);
  assert.equal(detail.latestOnboarding?.id, detail.onboardings?.[0].id);
});

test('getUser hides counts and onboardings without permission', async () => {
  const detail = await getUser(actor([Permission.ManageUsers]), { userId: String(ada._id) });
  assert.equal('emailCounts' in detail, false);
  assert.equal('onboardings' in detail, false);
  assert.equal('latestOnboarding' in detail, false);
});

test('getUser unknown is 404 not_found', async () => {
  await assert.rejects(() => getUser(actor([Permission.EmailUsers]), { email: 'nobody@x.com' }), isServiceError(404, 'not_found'));
  await assert.rejects(() => getUser(actor([Permission.EmailUsers]), { userId: new Types.ObjectId().toString() }), isServiceError(404, 'not_found'));
  await assert.rejects(() => getUser(actor([Permission.EmailUsers]), {}), isServiceError(400));
  await assert.rejects(() => getUser(actor([Permission.ViewAuditLogs]), { email: 'ada@x.com' }), isServiceError(403));
});

test('createPlainUser creates and audits a plain user', async () => {
  const created = await createPlainUser(
    { ...actor([Permission.ManageUsers]), context: { ip: '1.2.3.4', userAgent: 'ua' } },
    { email: 'new@x.com', firstName: 'New', lastName: 'Person' },
  );
  assert.equal(created.email, 'new@x.com');
  assert.equal(created.isAdmin, false);
  const log = await AuditLog.findOne({ action: AuditAction.UserCreated, targetId: created.id }).lean();
  assert.ok(log);
  assert.equal(log.ip, '1.2.3.4');
  assert.deepEqual(log.meta, { isAdmin: false });
});

test('createPlainUser duplicate is 409 with existingUserId', async () => {
  await assert.rejects(
    () => createPlainUser(actor([Permission.ManageUsers]), { email: 'Bob@Example.org', firstName: 'B', lastName: 'B' }),
    (err: unknown) => {
      assert.ok(err instanceof ServiceError);
      assert.equal(err.status, 409);
      assert.equal(err.reason, 'duplicate_email');
      assert.equal(err.message, 'A user with this email already exists.');
      assert.deepEqual(err.extra, { existingUserId: String(bob._id) });
      return true;
    },
  );
});

test('createPlainUser validates and checks permission', async () => {
  await assert.rejects(() => createPlainUser(actor([Permission.ManageUsers]), { email: '', firstName: 'a', lastName: 'b' }), isServiceError(400));
  await assert.rejects(() => createPlainUser(actor([Permission.EmailUsers]), { email: 'z@x.com', firstName: 'a', lastName: 'b' }), isServiceError(403));
});

test('listUserDirectory and listUsers keep route shapes', async () => {
  const dir = await listUserDirectory(actor([Permission.EmailUsers]));
  assert.deepEqual(Object.keys(dir[0]), ['id', 'email', 'firstName', 'lastName', 'isAdmin']);
  const users = await listUsers(actor([Permission.ManagePermissions]));
  assert.deepEqual(Object.keys(users[0]), ['id', 'email', 'firstName', 'lastName', 'isAdmin', 'permissionGroup', 'createdAt']);
  await assert.rejects(() => listUsers(actor([Permission.EmailUsers])), isServiceError(403));
});

test('onboardingStatus matches dashboard rules', () => {
  const now = Date.now();
  assert.equal(onboardingStatus({ completed: true, expired: true }, now), 'completed');
  assert.equal(onboardingStatus({ completed: false, expired: true }, now), 'expired');
  assert.equal(onboardingStatus({ completed: false, expired: false, expirationDate: new Date(now - 1) }, now), 'expired');
  assert.equal(onboardingStatus({ completed: false, expired: false, expirationDate: new Date(now + 1000) }, now), 'pending');
  assert.equal(onboardingStatus({ completed: false, expired: false }, now), 'pending');
});
