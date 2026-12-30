import { Request, Response, NextFunction, RequestHandler } from 'express';
import rateLimit, { Options } from 'express-rate-limit';
import { McpUsage } from '../db/models/mcp-usage.model';
import { MongoRateLimitStore } from '../lib/mongo-rate-limit-store';
import { ServiceError } from '../services/admin/actor';
import { jsonRpcError } from './errors';
import { McpContext } from './context';
import { errorSummary, mcpLog } from './log';

export const GRANT_PER_MINUTE = 120;
export const GRANT_PER_DAY = 2000;
export const IP_PER_MINUTE = 600;
export const SENDS_PER_HOUR = 20;
export const DAILY_LIMIT_MESSAGE = 'Daily AI request limit reached.';
export const SEND_QUOTA_MESSAGE = 'You have reached 20 AI sends this hour. Try again later or use the dashboard.';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function isDuplicateKey(err: unknown): boolean {
  return (err as { code?: number })?.code === 11000;
}

function mcpContext(res: Response): McpContext | undefined {
  return (res.locals as { mcp?: McpContext }).mcp;
}

function rpcTooMany(message: string) {
  return (_req: Request, res: Response) => {
    res.status(429).json(jsonRpcError(-32000, message));
  };
}

export const mcpIpLimiter: RequestHandler = rateLimit({
  store: new MongoRateLimitStore('mcp-ip'),
  passOnStoreError: true,
  windowMs: MINUTE_MS,
  max: IP_PER_MINUTE,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rpcTooMany('Too many requests from this network. Try again in a minute.'),
});

export const mcpGrantLimiter: RequestHandler = rateLimit({
  store: new MongoRateLimitStore('mcp-grant'),
  passOnStoreError: true,
  windowMs: MINUTE_MS,
  max: GRANT_PER_MINUTE,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (_req: Request, res: Response) => `grant:${mcpContext(res)?.grantId ?? 'unknown'}`,
  handler: rpcTooMany('Too many AI requests. Try again in a minute.'),
});

function dayKey(grantId: string, now: Date): string {
  return `grant:${grantId}:${now.toISOString().slice(0, 10)}`;
}

async function incrementUsage(key: string, ttlMs: number, now: Date): Promise<number> {
  const run = () =>
    McpUsage.findOneAndUpdate(
      { key },
      { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(now.getTime() + ttlMs) } },
      { upsert: true, returnDocument: 'after', lean: true },
    );
  let doc;
  try {
    doc = await run();
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    doc = await run();
  }
  return doc?.count ?? 1;
}

export async function mcpDailyLimit(_req: Request, res: Response, next: NextFunction): Promise<void> {
  const ctx = mcpContext(res);
  if (!ctx) {
    next();
    return;
  }
  let count: number;
  try {
    count = await incrementUsage(dayKey(ctx.grantId, new Date()), 2 * DAY_MS, new Date());
  } catch (err) {
    mcpLog(`[mcp] daily usage count failed ${errorSummary(err)}`, 'error');
    next();
    return;
  }
  if (count > GRANT_PER_DAY) {
    res.status(429).json(jsonRpcError(-32000, DAILY_LIMIT_MESSAGE));
    return;
  }
  next();
}

export async function consumeSendQuota(adminId: string): Promise<void> {
  const now = new Date();
  const key = `sends:${adminId}:${now.toISOString().slice(0, 13)}`;
  const quotaError = () => new ServiceError(429, SEND_QUOTA_MESSAGE, 'send_quota');
  const update = { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(now.getTime() + 2 * HOUR_MS) } };
  try {
    await McpUsage.findOneAndUpdate({ key, count: { $lt: SENDS_PER_HOUR } }, update, { upsert: true });
    return;
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
  }
  const retried = await McpUsage.findOneAndUpdate({ key, count: { $lt: SENDS_PER_HOUR } }, { $inc: { count: 1 } });
  if (!retried) throw quotaError();
}

function oauthLimit(prefix: string, windowMs: number, max: number): Partial<Options> {
  return {
    store: new MongoRateLimitStore(prefix),
    passOnStoreError: true,
    windowMs,
    max,
  };
}

export function oauthRateLimits() {
  return {
    authorize: oauthLimit('mcp-authorize', MINUTE_MS, 30),
    token: oauthLimit('mcp-token', MINUTE_MS, 60),
    register: oauthLimit('mcp-register', HOUR_MS, 10),
    revoke: oauthLimit('mcp-revoke', MINUTE_MS, 60),
  };
}
