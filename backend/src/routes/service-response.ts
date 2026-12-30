import { Response } from 'express';
import { ServiceError } from '../services/admin/actor';

export function sendServiceResult(res: Response, status: number, body: unknown): void {
  res.status(status).json(body);
}

export function handleServiceError(
  res: Response,
  err: unknown,
  logTag: string,
  fallbackMessage: string,
): void {
  if (err instanceof ServiceError) {
    const body: Record<string, unknown> = { error: err.message };
    if (err.reason !== undefined) body.reason = err.reason;
    res.status(err.status).json({ ...body, ...(err.extra ?? {}) });
    return;
  }
  console.error(`[${logTag}]`, err);
  res.status(500).json({ error: fallbackMessage });
}
