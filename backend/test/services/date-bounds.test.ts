import test from 'node:test';
import assert from 'node:assert/strict';
import { ServiceError } from '../../src/services/admin/actor';
import { lowerDateBound, upperDateBound } from '../../src/services/admin/date-bounds';

function invalidFilter(err: unknown) {
  assert.ok(err instanceof ServiceError, String(err));
  assert.equal(err.status, 400);
  assert.equal(err.reason, 'invalid_filter');
  return true;
}

test('an out-of-range calendar date is an invalid_filter error, not a RangeError', () => {
  for (const value of ['2026-13-01', '2026-00-10', '2026-02-30', '2026-12-32']) {
    assert.throws(() => lowerDateBound(value, 'from'), invalidFilter);
    assert.throws(() => upperDateBound(value, 'to'), invalidFilter);
  }
});

test('garbage is an invalid_filter error', () => {
  assert.throws(() => lowerDateBound('not a date', 'from'), invalidFilter);
  assert.throws(() => upperDateBound('2026-99-99T00:00:00Z', 'to'), invalidFilter);
});

test('date-only values are IST days and full timestamps are trimmed before parsing', () => {
  assert.deepEqual(lowerDateBound(' 2026-12-29 ', 'from'), { op: '$gte', date: new Date('2026-12-28T18:30:00.000Z') });
  assert.deepEqual(upperDateBound('2026-12-29', 'to'), { op: '$lt', date: new Date('2026-12-29T18:30:00.000Z') });
  assert.deepEqual(lowerDateBound(' 2026-12-29T10:00:00Z ', 'from'), { op: '$gte', date: new Date('2026-12-29T10:00:00Z') });
  assert.deepEqual(upperDateBound(' 2026-12-29T10:00:00+05:30 ', 'to'), { op: '$lte', date: new Date('2026-12-29T04:30:00Z') });
  assert.equal(lowerDateBound('', 'from'), undefined);
  assert.equal(upperDateBound(null, 'to'), undefined);
  assert.equal(upperDateBound('   ', 'to'), undefined);
});
