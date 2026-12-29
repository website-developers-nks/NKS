import { Types } from 'mongoose';
import { McpConfirmation } from '../db/models/mcp-confirmation.model';
import { ServiceError } from '../services/admin/actor';
import { McpContext } from './context';
import { randomToken, sha256 } from './auth/secrets';
import { mcpLog } from './log';
import { TIMEOUT_MESSAGE } from './tool-registry';

export const CONFIRMATION_TOKEN_PREFIX = 'nksc_';
export const CONFIRMATION_TTL_MS = 15 * 60_000;
export const CONFIRMATION_INVALID_MESSAGE = 'This preview has expired or does not belong to this action. Run the preview again.';
export const CONFIRMATION_IN_PROGRESS_MESSAGE =
  'This action is still being carried out. Wait a moment, then check the result before trying again.';
export const OUTCOME_UNKNOWN_MESSAGE = 'The action may have gone through. Check the sent emails before trying again.';

export interface ConsumeOptions {
  now?: Date;
}

export type ConfirmationRun<T, R> = (prepared: T, markSent: () => void) => Promise<R>;

interface UnknownOutcome {
  status: 'unknown';
  error: string;
}

function normalizeValue(value: unknown): unknown {
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Types.ObjectId) return value.toString();
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : normalizeValue(item)));
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : null;
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
        out[key] = normalizeValue(item);
      }
      return out;
    }
    default:
      return null;
  }
}

export function normalizePrepared<T>(value: T): T {
  return normalizeValue(value) as T;
}

export function canonicalJson(value: unknown): string {
  const normalized = normalizeValue(value);
  const write = (item: unknown): string => {
    if (Array.isArray(item)) return `[${item.map(write).join(',')}]`;
    if (item !== null && typeof item === 'object') {
      const entries = Object.keys(item as Record<string, unknown>)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${write((item as Record<string, unknown>)[key])}`);
      return `{${entries.join(',')}}`;
    }
    return JSON.stringify(item);
  };
  return write(normalized);
}

function invalid(): ServiceError {
  return new ServiceError(400, CONFIRMATION_INVALID_MESSAGE, 'confirmation_invalid');
}

function outcomeUnknown(): ServiceError {
  return new ServiceError(502, OUTCOME_UNKNOWN_MESSAGE, 'outcome_unknown');
}

function isUnknownOutcome(result: unknown): result is UnknownOutcome {
  return !!result && typeof result === 'object' && (result as { status?: unknown }).status === 'unknown';
}

function ownerFilter(ctx: McpContext, tool: string, tokenHash: string) {
  if (!Types.ObjectId.isValid(ctx.grantId)) return undefined;
  return { tokenHash, admin: ctx.admin._id, grant: new Types.ObjectId(ctx.grantId), tool };
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason instanceof ServiceError ? signal.reason : new ServiceError(504, TIMEOUT_MESSAGE, 'timeout');
}

export async function createConfirmation(
  ctx: McpContext,
  tool: string,
  prepared: unknown,
): Promise<{ confirmationToken: string; expiresAt: Date }> {
  const confirmationToken = randomToken(CONFIRMATION_TOKEN_PREFIX);
  const input = normalizePrepared(prepared);
  const expiresAt = new Date(Date.now() + CONFIRMATION_TTL_MS);
  await McpConfirmation.create({
    tokenHash: sha256(confirmationToken),
    admin: ctx.admin._id,
    grant: new Types.ObjectId(ctx.grantId),
    tool,
    input,
    inputHash: sha256(canonicalJson(input)),
    expiresAt,
  });
  return { confirmationToken, expiresAt };
}

export async function consumeConfirmation<T, R>(
  ctx: McpContext,
  tool: string,
  token: string,
  run: ConfirmationRun<T, R>,
  options: ConsumeOptions = {},
): Promise<R> {
  if (typeof token !== 'string' || !token.startsWith(CONFIRMATION_TOKEN_PREFIX)) throw invalid();
  const filter = ownerFilter(ctx, tool, sha256(token));
  if (!filter) throw invalid();
  const now = options.now ?? new Date();

  const claimed = await McpConfirmation.findOneAndUpdate(
    { ...filter, expiresAt: { $gt: now }, usedAt: { $exists: false } },
    { $set: { usedAt: now } },
    { returnDocument: 'after' },
  ).lean();

  if (!claimed) {
    const existing = await McpConfirmation.findOne(filter, { usedAt: 1, result: 1 }).lean();
    if (!existing?.usedAt) throw invalid();
    if (existing.result === undefined || existing.result === null) {
      throw new ServiceError(409, CONFIRMATION_IN_PROGRESS_MESSAGE, 'confirmation_in_progress');
    }
    if (isUnknownOutcome(existing.result)) throw outcomeUnknown();
    return existing.result as R;
  }

  let sent = false;
  const markSent = () => {
    if (ctx.signal?.aborted) throw abortError(ctx.signal);
    sent = true;
  };

  let result: R;
  try {
    result = normalizePrepared((await run(claimed.input as T, markSent)) ?? ({} as R));
  } catch (err) {
    if (!sent) {
      await McpConfirmation.updateOne({ _id: claimed._id }, { $unset: { usedAt: 1 } });
      throw err;
    }
    const outcome: UnknownOutcome = { status: 'unknown', error: err instanceof Error ? err.message : String(err) };
    await McpConfirmation.updateOne({ _id: claimed._id }, { $set: { result: outcome } }).catch((saveErr: Error) => {
      mcpLog(`[mcp] could not store confirmation outcome ${saveErr.message}`, 'error');
    });
    throw outcomeUnknown();
  }

  await McpConfirmation.updateOne({ _id: claimed._id }, { $set: { result } }).catch((saveErr: Error) => {
    mcpLog(`[mcp] could not store confirmation result ${saveErr.message}`, 'error');
  });
  return result;
}
