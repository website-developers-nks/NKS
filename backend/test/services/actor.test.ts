import test from 'node:test';
import assert from 'node:assert/strict';
import { Permission } from '../../src/db/models/permission-group.model';
import {
  AdminActor,
  ServiceError,
  assertPermission,
  hasAnyPermission,
  actorFromRequest,
} from '../../src/services/admin/actor';
import { handleServiceError, sendServiceResult } from '../../src/routes/service-response';
import { adminActor } from '../../src/services/audit-log.service';
import { IUser } from '../../src/db/models/user.model';

const admin = { _id: '507f1f77bcf86cd799439011', email: 'a@x.com', firstName: 'Ada', lastName: 'Lovelace' } as unknown as IUser;

function actor(permissions: Permission[]): AdminActor {
  return { admin, permissions };
}

function fakeRes() {
  const state: { status?: number; body?: unknown } = {};
  const res = {
    status(code: number) {
      state.status = code;
      return res;
    },
    json(body: unknown) {
      state.body = body;
      return res;
    },
  };
  return { res: res as never, state };
}

test('assertPermission passes when any one permission matches', () => {
  const all = Object.values(Permission);
  assert.ok(all.length >= 2);
  assert.doesNotThrow(() => assertPermission(actor([all[1]]), all[0], all[1]));
});

test('assertPermission throws 403 missing_permission with required', () => {
  const all = Object.values(Permission);
  assert.throws(
    () => assertPermission(actor([all[0]]), all[1]),
    (err: unknown) => {
      assert.ok(err instanceof ServiceError);
      assert.equal(err.status, 403);
      assert.equal(err.reason, 'missing_permission');
      assert.equal(err.message, 'You do not have permission to do this.');
      assert.deepEqual(err.extra, { required: [all[1]] });
      return true;
    },
  );
});

test('assertPermission with empty permissions gives no_permission_group', () => {
  assert.throws(
    () => assertPermission(actor([]), Object.values(Permission)[0]),
    (err: unknown) => {
      assert.ok(err instanceof ServiceError);
      assert.equal(err.status, 403);
      assert.equal(err.reason, 'no_permission_group');
      assert.equal(err.message, 'No permission group is assigned to your account. Ask another admin to assign one.');
      return true;
    },
  );
});

test('hasAnyPermission', () => {
  const all = Object.values(Permission);
  assert.equal(hasAnyPermission(actor([all[0]]), all[0], all[1]), true);
  assert.equal(hasAnyPermission(actor([all[0]]), all[1]), false);
  assert.equal(hasAnyPermission(actor([]), all[0]), false);
});

test('actorFromRequest reuses req.adminPermissions and rejects missing admin', async () => {
  const all = Object.values(Permission);
  const got = await actorFromRequest({ admin, adminPermissions: [all[0]], headers: { 'user-agent': 'ua' }, ip: '9.9.9.9' } as never);
  assert.equal(got.admin, admin);
  assert.deepEqual(got.permissions, [all[0]]);
  assert.deepEqual(got.context, { ip: '9.9.9.9', userAgent: 'ua' });
  await assert.rejects(
    () => actorFromRequest({} as never),
    (err: unknown) => err instanceof ServiceError && err.status === 401 && err.reason === 'no_cookie' && err.message === 'Unauthorized.',
  );
});

test('handleServiceError writes error, reason and extra with status', () => {
  const { res, state } = fakeRes();
  handleServiceError(res, new ServiceError(403, 'nope', 'missing_permission', { required: ['x'] }), 'tag', 'fallback');
  assert.equal(state.status, 403);
  assert.deepEqual(state.body, { error: 'nope', reason: 'missing_permission', required: ['x'] });
});

test('handleServiceError omits reason when absent', () => {
  const { res, state } = fakeRes();
  handleServiceError(res, new ServiceError(404, 'Not found.'), 'tag', 'fallback');
  assert.equal(state.status, 404);
  assert.deepEqual(state.body, { error: 'Not found.' });
});

test('handleServiceError maps unknown errors to 500 fallback', () => {
  const { res, state } = fakeRes();
  const original = console.error;
  console.error = () => {};
  try {
    handleServiceError(res, new Error('boom'), 'tag', 'Something failed.');
  } finally {
    console.error = original;
  }
  assert.equal(state.status, 500);
  assert.deepEqual(state.body, { error: 'Something failed.' });
});

test('sendServiceResult sends status and body', () => {
  const { res, state } = fakeRes();
  sendServiceResult(res, 201, { ok: true });
  assert.equal(state.status, 201);
  assert.deepEqual(state.body, { ok: true });
});

test('adminActor label and meta without via are unchanged', () => {
  const a = adminActor(admin);
  assert.equal(a.label, 'Ada Lovelace');
  assert.equal(a.meta, undefined);
});

test('adminActor with via adds client name and ai meta', () => {
  const a = adminActor(admin, { kind: 'mcp', clientName: 'Claude', grantId: 'g1' });
  assert.equal(a.label, 'Ada Lovelace (via Claude)');
  assert.deepEqual(a.meta, { via: 'ai' });
});
