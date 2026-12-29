import { ServiceError } from './actor';

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface DateBound {
  op: '$gte' | '$lte' | '$lt';
  date: Date;
}

function invalid(name: string): ServiceError {
  return new ServiceError(400, `${name} is not a valid date. Use ISO 8601, e.g. 2026-12-29.`, 'invalid_filter');
}

function istDayStart(value: string, name: string): Date | undefined {
  const match = DATE_ONLY.exec(value);
  if (!match) return undefined;
  const start = new Date(`${value}T00:00:00.000+05:30`);
  const check = new Date(start.getTime() + (5 * 60 + 30) * 60 * 1000).toISOString().slice(0, 10);
  if (Number.isNaN(start.getTime()) || check !== value) throw invalid(name);
  return start;
}

function parsed(value: string, name: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw invalid(name);
  return date;
}

export function lowerDateBound(value: string | undefined | null, name: string): DateBound | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const dayStart = istDayStart(value.trim(), name);
  return { op: '$gte', date: dayStart ?? parsed(value, name) };
}

export function upperDateBound(value: string | undefined | null, name: string): DateBound | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const dayStart = istDayStart(value.trim(), name);
  if (dayStart) return { op: '$lt', date: new Date(dayStart.getTime() + DAY_MS) };
  return { op: '$lte', date: parsed(value, name) };
}

export function dateRangeCondition(
  field: string,
  lower: DateBound | undefined,
  upper: DateBound | undefined,
): Record<string, unknown> | undefined {
  const range: Record<string, Date> = {};
  if (lower) range[lower.op] = lower.date;
  if (upper) range[upper.op] = upper.date;
  return Object.keys(range).length ? { [field]: range } : undefined;
}
