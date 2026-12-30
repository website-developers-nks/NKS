import { Types } from 'mongoose';
import { ServiceError } from './actor';

export interface Cursor {
  createdAt: Date;
  id: string;
}

export function encodeCursor(cursor: { createdAt: Date | string; id: string }): string {
  const createdAt = new Date(cursor.createdAt).toISOString();
  return Buffer.from(JSON.stringify({ createdAt, id: cursor.id }), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string): Cursor {
  const invalid = () => new ServiceError(400, 'Invalid cursor.', 'invalid_cursor');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (!parsed || typeof parsed !== 'object') throw invalid();
  const { createdAt, id } = parsed as { createdAt?: unknown; id?: unknown };
  if (typeof createdAt !== 'string' || typeof id !== 'string' || !Types.ObjectId.isValid(id)) throw invalid();
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) throw invalid();
  return { createdAt: date, id };
}

export function afterCursorFilter(cursor: Cursor): Record<string, unknown> {
  const id = new Types.ObjectId(cursor.id);
  return {
    $or: [
      { createdAt: { $lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, _id: { $lt: id } },
    ],
  };
}
