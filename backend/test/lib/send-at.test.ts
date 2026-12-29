import test from 'node:test';
import assert from 'node:assert/strict';
import { ServiceError } from '../../src/services/admin/actor';
import { parseSendAt, formatIST } from '../../src/lib/send-at';

function rejectsWith(reason: string) {
  return (err: unknown) => {
    assert.ok(err instanceof ServiceError, String(err));
    assert.equal(err.status, 400);
    assert.equal(err.reason, reason);
    return true;
  };
}

const now = new Date('2026-12-29T00:00:00Z');

test('parseSendAt returns undefined when nothing is given', () => {
  assert.equal(parseSendAt(undefined, now), undefined);
  assert.equal(parseSendAt('', now), undefined);
});

test('parseSendAt refuses a time without a timezone', () => {
  assert.throws(() => parseSendAt('2026-12-29T10:00:00', now), (err: unknown) => {
    rejectsWith('send_at_timezone')(err);
    assert.equal((err as Error).message, 'Give the time with a timezone, e.g. 2026-12-29T10:00:00+05:30.');
    return true;
  });
  assert.throws(() => parseSendAt('2026-12-29 10:00', now), rejectsWith('send_at_timezone'));
});

test('parseSendAt refuses a time in the past', () => {
  const hourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
  assert.throws(() => parseSendAt(hourAgo, now), rejectsWith('send_at_past'));
});

test('parseSendAt allows up to 60 seconds of clock skew', () => {
  const justNow = new Date(now.getTime() - 30 * 1000).toISOString();
  assert.equal(parseSendAt(justNow, now)?.getTime(), now.getTime() - 30 * 1000);
});

test('parseSendAt accepts ISO 8601 with an offset or Z', () => {
  const withOffset = parseSendAt('2026-12-29T10:00:00+05:30', now);
  assert.ok(withOffset instanceof Date);
  assert.equal(withOffset.toISOString(), '2026-12-29T04:30:00.000Z');
  assert.equal(parseSendAt('2026-12-29T04:30:00Z', now)?.toISOString(), '2026-12-29T04:30:00.000Z');
  assert.equal(parseSendAt('2026-12-29T10:00+0530', now)?.toISOString(), '2026-12-29T04:30:00.000Z');
});

test('parseSendAt refuses text that is not a date', () => {
  assert.throws(() => parseSendAt('tomorrow at 10', now), rejectsWith('send_at_invalid'));
  assert.throws(() => parseSendAt('2026-13-45T10:00:00Z', now), rejectsWith('send_at_invalid'));
});

test('formatIST shows the time in India Standard Time', () => {
  assert.equal(formatIST(new Date('2026-12-29T04:30:00Z')), '29 Dec 2026, 10:00 AM IST');
  assert.equal(formatIST(new Date('2027-01-04T19:05:00Z')), '5 Jan 2027, 12:35 AM IST');
  assert.equal(formatIST(new Date('2026-12-29T07:15:00Z')), '29 Dec 2026, 12:45 PM IST');
});
