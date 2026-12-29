import { ServiceError } from '../services/admin/actor';

export const SEND_AT_PAST_TOLERANCE_MS = 60_000;

const EXAMPLE = '2026-12-29T10:00:00+05:30';
const WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
const WITHOUT_ZONE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)?$/i;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

function sameCalendarDate(raw: string, parsed: Date): boolean {
  const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw) ?? [];
  const zone = /(Z|[+-]\d{2}:?\d{2})$/i.exec(raw)?.[1] ?? 'Z';
  const offsetMinutes = zone.toUpperCase() === 'Z'
    ? 0
    : (zone.startsWith('-') ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(-2)));
  const local = new Date(parsed.getTime() + offsetMinutes * 60 * 1000);
  return local.getUTCFullYear() === Number(year)
    && local.getUTCMonth() + 1 === Number(month)
    && local.getUTCDate() === Number(day);
}

export function parseSendAt(value?: string, now: Date = new Date()): Date | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = String(value).trim();
  if (!raw) return undefined;

  if (!WITH_ZONE.test(raw)) {
    if (WITHOUT_ZONE.test(raw)) {
      throw new ServiceError(400, `Give the time with a timezone, e.g. ${EXAMPLE}.`, 'send_at_timezone');
    }
    throw new ServiceError(400, `That is not a valid time. Give it in ISO 8601 with a timezone, e.g. ${EXAMPLE}.`, 'send_at_invalid');
  }

  const normalized = raw.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime()) || !sameCalendarDate(raw, parsed)) {
    throw new ServiceError(400, `That is not a valid time. Give it in ISO 8601 with a timezone, e.g. ${EXAMPLE}.`, 'send_at_invalid');
  }

  if (parsed.getTime() < now.getTime() - SEND_AT_PAST_TOLERANCE_MS) {
    throw new ServiceError(
      400,
      `That time is in the past (${formatIST(parsed)}). Give a future time with a timezone, e.g. ${EXAMPLE}.`,
      'send_at_past',
    );
  }

  return parsed;
}

export function formatIST(date: Date): string {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  const hours = ist.getUTCHours();
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  const minutes = String(ist.getUTCMinutes()).padStart(2, '0');
  const period = hours < 12 ? 'AM' : 'PM';
  return `${ist.getUTCDate()} ${MONTHS[ist.getUTCMonth()]} ${ist.getUTCFullYear()}, ${hour12}:${minutes} ${period} IST`;
}
