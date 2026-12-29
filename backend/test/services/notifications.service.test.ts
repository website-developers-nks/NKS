import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestDb } from '../helpers/db';
import { User, IUser } from '../../src/db/models/user.model';
import { Notification } from '../../src/db/models/notification.model';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { Permission } from '../../src/db/models/permission-group.model';
import { AdminActor, ServiceError } from '../../src/services/admin/actor';
import { adminActor, listAuditLogs, recordAudit } from '../../src/services/audit-log.service';

type NotificationsService = typeof import('../../src/services/admin/notifications.service');

let notifications: NotificationsService;
let stopDb: () => Promise<void>;
let admin: IUser;
let ada: IUser;

const watcher = (): AdminActor => ({ admin, permissions: [Permission.ViewNotifications] });
const outsider = (): AdminActor => ({ admin, permissions: [Permission.EmailUsers] });

before(async () => {
  const db = await startTestDb();
  stopDb = db.stop;
  await User.init();
  await Notification.init();
  await AuditLog.init();
  notifications = await import('../../src/services/admin/notifications.service');
  admin = await User.create({ email: 'root@x.com', firstName: 'Root', lastName: 'Admin', isAdmin: true });
  ada = await User.create({ email: 'ada@x.com', firstName: 'Ada', lastName: 'Lovelace' });
});

after(async () => {
  await stopDb();
});

test('markNotificationsRead only touches the given ids and markAll marks the rest', async () => {
  const created: Array<{ _id: unknown }> = [];
  for (let i = 0; i < 4; i++) {
    created.push(await Notification.create({ type: 'invite_failed', severity: 'error', title: `T${i}`, message: `M${i}`, user: ada._id }));
  }

  const result = await notifications.markNotificationsRead(watcher(), { ids: [String(created[0]._id), String(created[2]._id)] });
  assert.equal(result.count, 2);
  assert.equal(result.unread, 2);

  const states = await Notification.find({}, { read: 1 }).sort({ createdAt: 1, _id: 1 }).lean();
  assert.deepEqual(states.map((n) => n.read), [true, false, true, false]);

  await assert.rejects(
    () => notifications.markNotificationsRead(watcher(), { ids: [] }),
    (err: unknown) => err instanceof ServiceError && err.status === 400,
  );
  await assert.rejects(
    () => notifications.markNotificationsRead(outsider(), { ids: [String(created[1]._id)] }),
    (err: unknown) => err instanceof ServiceError && err.status === 403,
  );

  const all = await notifications.markAllNotificationsRead(watcher());
  assert.equal(all.unread, 0);
  assert.equal(await Notification.countDocuments({ read: false }), 0);
});

test('listNotifications pages with a cursor and filters unread', async () => {
  await Notification.deleteMany({});
  for (let i = 0; i < 5; i++) {
    await Notification.create({ type: 'sheet_sync_failed', title: `N${i}`, message: `message ${i}`, read: i % 2 === 0, user: ada._id });
  }

  const page1 = await notifications.listNotifications(watcher(), { limit: 2 });
  assert.equal(page1.items.length, 2);
  assert.equal(page1.unread, 2);
  assert.ok(page1.nextCursor);
  assert.equal(page1.items[0].title, 'N4');
  assert.deepEqual(page1.items[0].person, { name: 'Ada Lovelace', email: 'ada@x.com' });
  const page2 = await notifications.listNotifications(watcher(), { limit: 2, cursor: page1.nextCursor });
  assert.deepEqual(page2.items.map((n) => n.title), ['N2', 'N1']);

  const unread = await notifications.listNotifications(watcher(), { limit: 10, unreadOnly: true });
  assert.deepEqual(unread.items.map((n) => n.title), ['N3', 'N1']);
  assert.equal(unread.nextCursor, undefined);

  await assert.rejects(
    () => notifications.listNotifications(outsider(), { limit: 10 }),
    (err: unknown) => err instanceof ServiceError && err.status === 403,
  );
});

test('listAuditLogs filters entries made via the AI', async () => {
  await recordAudit({ action: AuditAction.OnboardingCreated, actor: adminActor(admin), target: { id: 'dash' } });
  await recordAudit({
    action: AuditAction.OnboardingCreated,
    actor: adminActor(admin, { kind: 'mcp', clientName: 'Claude', grantId: 'g' }),
    target: { id: 'ai' },
  });

  const viaAi = await listAuditLogs({ viaAi: true });
  assert.deepEqual(viaAi.entries.map((e) => e.actorLabel), ['Root Admin (via Claude)']);
  const notAi = await listAuditLogs({ viaAi: false });
  assert.deepEqual(notAi.entries.map((e) => e.actorLabel), ['Root Admin']);
  const both = await listAuditLogs({});
  assert.equal(both.total, 2);
});
