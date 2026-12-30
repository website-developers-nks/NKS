import { timingSafeEqual } from 'crypto';
import { Router, Request, Response, NextFunction, CookieOptions } from 'express';
import rateLimit from 'express-rate-limit';
import { Types } from 'mongoose';
import { User, IUser } from '../../db/models/user.model';
import { Permission, PermissionGroup } from '../../db/models/permission-group.model';
import { McpAuthRequest, IMcpAuthRequest } from '../../db/models/mcp-auth-request.model';
import { McpClient } from '../../db/models/mcp-client.model';
import { McpGrant, IMcpGrant } from '../../db/models/mcp-grant.model';
import { McpToken } from '../../db/models/mcp-token.model';
import { AuditAction } from '../../db/models/audit-log.model';
import { ADMIN_COOKIE, isAdminSessionExpired } from '../../lib/admin-session';
import { recordAudit, adminActor, requestContext } from '../../services/audit-log.service';
import { ServiceError } from '../../services/admin/actor';
import { checkAdminPassword, loginLimiter, sendLoginOtp, verifyLoginOtp } from '../../services/admin/login.service';
import { handleServiceError } from '../../routes/service-response';
import { MongoRateLimitStore } from '../../lib/mongo-rate-limit-store';
import { McpConfig, getMcpConfig } from '../config';
import { mcpLog } from '../log';
import {
  CONNECTION_DURATIONS,
  ConnectionDuration,
  DEFAULT_CONNECTION_DURATION,
  MCP_SCOPES,
  createAuthCode,
  isConnectionDuration,
} from './provider';
import { randomToken, sha256 } from './secrets';

export const CONSENT_COOKIE = 'mcp-consent';
const CONSENT_COOKIE_PATH = '/api/mcp/oauth';
const CONSENT_SESSION_MAX_MS = 10 * 60 * 1000;
const UNKNOWN_APP = 'Unknown app';

interface ConsentLocals {
  config: McpConfig;
  authRequest?: IMcpAuthRequest;
  admin?: IUser;
}

function locals(res: Response): ConsentLocals {
  return res.locals as ConsentLocals;
}

function consentCookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    secure: process.env.COOKIE_SECURE === 'true',
    sameSite: 'lax',
    path: CONSENT_COOKIE_PATH,
  };
}

function requestNotFound(): ServiceError {
  return new ServiceError(
    404,
    'This sign-in request has expired or was already used. Start the connection again from your AI app.',
    'request_not_found',
  );
}

function trustedOrigins(config: McpConfig): string[] {
  const origins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      try {
        return new URL(entry).origin;
      } catch {
        return entry;
      }
    });
  return [config.publicBaseUrl.origin, ...origins];
}

function originAllowed(req: Request, config: McpConfig): boolean {
  const header = req.headers.origin;
  if (typeof header !== 'string' || !header) return false;
  let origin: string;
  try {
    origin = new URL(header).origin;
  } catch {
    return false;
  }
  if (origin === 'null') return false;
  return trustedOrigins(config).includes(origin);
}

function requireEnabled(_req: Request, res: Response, next: NextFunction): void {
  let config: McpConfig;
  try {
    config = getMcpConfig();
  } catch (err) {
    mcpLog(`[mcp/consent] configuration error ${(err as Error).message}`, 'error');
    res.status(503).json({ error: 'AI connector is turned off' });
    return;
  }
  if (!config.enabled) {
    res.status(503).json({ error: 'AI connector is turned off' });
    return;
  }
  locals(res).config = config;
  next();
}

function requireTrustedOrigin(req: Request, res: Response, next: NextFunction): void {
  if (!originAllowed(req, locals(res).config)) {
    res.status(403).json({ error: 'This request did not come from the admin site.', reason: 'bad_origin' });
    return;
  }
  next();
}

async function findOpenRequest(requestId: unknown): Promise<IMcpAuthRequest | null> {
  if (typeof requestId !== 'string' || !requestId || requestId.length > 256) return null;
  return McpAuthRequest.findOne({
    requestIdHash: sha256(requestId),
    usedAt: { $exists: false },
    expiresAt: { $gt: new Date() },
  });
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

async function adminFromConsentSession(req: Request, authRequest: IMcpAuthRequest): Promise<IUser | null> {
  const token = req.cookies?.[CONSENT_COOKIE];
  if (typeof token !== 'string' || !token) return null;
  if (!authRequest.consentSessionHash || !authRequest.consentAdmin) return null;
  if (!sameHash(sha256(token), authRequest.consentSessionHash)) return null;
  const user = await User.findById(authRequest.consentAdmin);
  return user && user.isAdmin ? user : null;
}

async function adminFromDashboardCookie(req: Request): Promise<IUser | null> {
  const key = req.cookies?.[ADMIN_COOKIE];
  if (typeof key !== 'string' || !key) return null;
  const user = await User.findOne({ authKey: key });
  if (!user || !user.isAdmin || isAdminSessionExpired(user)) return null;
  return user;
}

async function resolveAdmin(req: Request, authRequest: IMcpAuthRequest): Promise<IUser | null> {
  return (await adminFromConsentSession(req, authRequest)) ?? (await adminFromDashboardCookie(req));
}

async function describeAdmin(user: IUser) {
  const group = user.permissionGroup ? await PermissionGroup.findById(user.permissionGroup).lean() : null;
  const permissions = (group?.permissions ?? []) as Permission[];
  return {
    name: `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || user.email,
    email: user.email,
    permissionGroup: group?.name ?? null,
    hasAiPermission: permissions.includes(Permission.UseAiConnector),
    permissions,
  };
}

async function clientNameFor(clientId: string): Promise<string> {
  const client = await McpClient.findOne({ clientId }).lean();
  return client?.clientName || UNKNOWN_APP;
}

function buildRedirect(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

function parseAllowedScopes(raw: unknown, authRequest: IMcpAuthRequest): string[] {
  const invalid = (message: string) => new ServiceError(400, message, 'invalid_scope');
  if (!Array.isArray(raw) || !raw.length || raw.some((scope) => typeof scope !== 'string')) {
    throw invalid('Choose what the AI app may do.');
  }
  const requested = new Set(raw as string[]);
  const unknown = [...requested].filter((scope) => !(MCP_SCOPES as readonly string[]).includes(scope));
  if (unknown.length) throw invalid(`Unsupported scope: ${unknown.join(', ')}`);
  if (!requested.has('admin.read')) throw invalid('Read access is always part of a connection.');
  if (
    requested.has('admin.write') &&
    authRequest.scopes.length > 0 &&
    !authRequest.scopes.includes('admin.write')
  ) {
    throw invalid('This app only asked for read access.');
  }
  return MCP_SCOPES.filter((scope) => requested.has(scope));
}

function parseDuration(raw: unknown): ConnectionDuration {
  if (raw === undefined) return DEFAULT_CONNECTION_DURATION;
  if (!isConnectionDuration(raw)) {
    throw new ServiceError(400, 'Choose how long to stay connected: 1 hour, 1 day, 7 days or 30 days.', 'invalid_duration');
  }
  return raw;
}

async function upsertGrant(
  admin: IUser,
  clientId: string,
  clientName: string,
  scopes: string[],
  duration: ConnectionDuration,
): Promise<IMcpGrant> {
  const existing = await McpGrant.findOne({ admin: admin._id, clientId }, { _id: 1, revokedAt: 1 }).lean();
  if (existing?.revokedAt) {
    await McpToken.updateMany(
      { grant: existing._id, revokedAt: { $exists: false } },
      { $set: { revokedAt: new Date() }, $unset: { graceResponse: 1, graceUntil: 1 } },
    );
  }
  const write = () =>
    McpGrant.findOneAndUpdate(
      { admin: admin._id, clientId },
      {
        $set: { scopes, clientName, duration, expiresAt: new Date(Date.now() + CONNECTION_DURATIONS[duration] * 1000) },
        $unset: { revokedAt: 1, revokedBy: 1 },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    );
  try {
    return (await write()) as IMcpGrant;
  } catch (err) {
    if ((err as { code?: number })?.code !== 11000) throw err;
    return (await write()) as IMcpGrant;
  }
}

async function loadRequestAndAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const authRequest = await findOpenRequest((req.body as { requestId?: unknown } | undefined)?.requestId);
    if (!authRequest) throw requestNotFound();
    const admin = await resolveAdmin(req, authRequest);
    const decision = (req.body as { decision?: unknown } | undefined)?.decision;
    if (!admin && decision !== 'deny') throw new ServiceError(401, 'Sign in to continue.', 'not_signed_in');
    locals(res).authRequest = authRequest;
    locals(res).admin = admin ?? undefined;
    next();
  } catch (err) {
    handleServiceError(res, err, 'mcp/consent/decision', 'Could not record your choice.');
  }
}

const decisionLimiter = rateLimit({
  store: new MongoRateLimitStore('mcp-decision'),
  passOnStoreError: true,
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (_req: Request, res: Response) => {
    const admin = locals(res).admin;
    return admin ? `admin:${String(admin._id)}` : `request:${String(locals(res).authRequest?._id)}`;
  },
  message: { error: 'Too many attempts. Wait a minute and try again.' },
});

const router = Router();

router.use(requireEnabled);

router.get('/requests/:id', async (req: Request, res: Response) => {
  try {
    const authRequest = await findOpenRequest(req.params.id);
    if (!authRequest) throw requestNotFound();
    const admin = await resolveAdmin(req, authRequest);
    const signedIn = admin ? await describeAdmin(admin) : null;
    res.set('Cache-Control', 'no-store');
    res.json({
      clientName: await clientNameFor(authRequest.clientId),
      redirectHost: new URL(authRequest.redirectUri).host,
      scopes: authRequest.scopes,
      expiresAt: authRequest.expiresAt.toISOString(),
      signedIn: signedIn
        ? {
            name: signedIn.name,
            email: signedIn.email,
            permissionGroup: signedIn.permissionGroup,
            hasAiPermission: signedIn.hasAiPermission,
          }
        : null,
    });
  } catch (err) {
    handleServiceError(res, err, 'mcp/consent/request', 'Could not load this sign-in request.');
  }
});

router.post('/login', requireTrustedOrigin, loginLimiter, async (req: Request, res: Response) => {
  const { requestId, email, password } = (req.body ?? {}) as { requestId?: unknown; email?: unknown; password?: unknown };
  if (typeof email !== 'string' || !email || typeof password !== 'string' || !password) {
    res.status(400).json({ error: 'email and password are required.' });
    return;
  }
  try {
    const authRequest = await findOpenRequest(requestId);
    if (!authRequest) throw requestNotFound();
    const user = await checkAdminPassword(email, password, requestContext(req));
    await sendLoginOtp(user);
    await McpAuthRequest.updateOne(
      { _id: authRequest._id, usedAt: { $exists: false } },
      { $set: { pendingLoginUser: user._id } },
    );
    res.json({ otpRequired: true });
  } catch (err) {
    handleServiceError(res, err, 'mcp/consent/login', 'Login failed.');
  }
});

router.post('/verify-otp', requireTrustedOrigin, loginLimiter, async (req: Request, res: Response) => {
  const { requestId, otp } = (req.body ?? {}) as { requestId?: unknown; otp?: unknown };
  if (typeof otp !== 'string' || !otp) {
    res.status(400).json({ error: 'otp is required.' });
    return;
  }
  try {
    const authRequest = await findOpenRequest(requestId);
    if (!authRequest) throw requestNotFound();
    if (!authRequest.pendingLoginUser) {
      throw new ServiceError(400, 'Sign in with your email and password first.', 'login_required');
    }
    const user = await verifyLoginOtp(String(authRequest.pendingLoginUser), otp, requestContext(req), {
      via: 'ai_consent',
    });
    const token = randomToken('');
    const saved = await McpAuthRequest.updateOne(
      { _id: authRequest._id, usedAt: { $exists: false }, pendingLoginUser: authRequest.pendingLoginUser },
      {
        $set: { consentSessionHash: sha256(token), consentAdmin: user._id as Types.ObjectId },
        $unset: { pendingLoginUser: 1 },
      },
    );
    if (!saved.modifiedCount) throw requestNotFound();
    const maxAge = Math.min(CONSENT_SESSION_MAX_MS, authRequest.expiresAt.getTime() - Date.now());
    res.cookie(CONSENT_COOKIE, token, { ...consentCookieOptions(), maxAge: Math.max(maxAge, 1000) });
    const signedIn = await describeAdmin(user);
    res.json({
      signedIn: {
        name: signedIn.name,
        email: signedIn.email,
        permissionGroup: signedIn.permissionGroup,
        hasAiPermission: signedIn.hasAiPermission,
      },
    });
  } catch (err) {
    handleServiceError(res, err, 'mcp/consent/verify-otp', 'OTP verification failed.');
  }
});

router.post('/decision', requireTrustedOrigin, loadRequestAndAdmin, decisionLimiter, async (req: Request, res: Response) => {
  const { decision, scopes, duration: rawDuration } = (req.body ?? {}) as {
    decision?: unknown;
    scopes?: unknown;
    duration?: unknown;
  };
  const authRequest = locals(res).authRequest!;
  const admin = locals(res).admin;
  try {
    if (decision !== 'allow' && decision !== 'deny') {
      throw new ServiceError(400, 'decision must be allow or deny.', 'invalid_decision');
    }

    let granted: string[] = [];
    let duration: ConnectionDuration = DEFAULT_CONNECTION_DURATION;
    if (decision === 'allow') {
      if (!admin) throw new ServiceError(401, 'Sign in to continue.', 'not_signed_in');
      const described = await describeAdmin(admin);
      if (!described.hasAiPermission) {
        throw new ServiceError(
          403,
          'Ask an admin with Manage Permissions to turn on Use AI connector for your group.',
          'missing_ai_permission',
        );
      }
      granted = parseAllowedScopes(scopes, authRequest);
      duration = parseDuration(rawDuration);
    }

    const claimed = await McpAuthRequest.findOneAndUpdate(
      { _id: authRequest._id, usedAt: { $exists: false }, expiresAt: { $gt: new Date() } },
      { $set: { usedAt: new Date() }, $unset: { consentSessionHash: 1, pendingLoginUser: 1 } },
      { returnDocument: 'after' },
    );
    if (!claimed) throw requestNotFound();

    res.clearCookie(CONSENT_COOKIE, consentCookieOptions());

    if (decision === 'deny') {
      res.json({ redirect: buildRedirect(claimed.redirectUri, { error: 'access_denied', state: claimed.state }) });
      return;
    }

    const clientName = await clientNameFor(claimed.clientId);
    const grant = await upsertGrant(admin!, claimed.clientId, clientName, granted, duration);
    await McpClient.updateOne({ clientId: claimed.clientId }, { $set: { hasGrant: true } });
    const code = await createAuthCode(claimed, grant, granted, { config: locals(res).config });
    const grantId = String(grant._id);

    await recordAudit({
      action: AuditAction.AiConnected,
      actor: adminActor(admin!),
      target: { type: 'mcp_grant', id: grantId, label: clientName },
      meta: { clientName, clientId: claimed.clientId, scopes: granted, grantId, duration },
      ...requestContext(req),
    });

    res.json({ redirect: buildRedirect(claimed.redirectUri, { code, state: claimed.state }) });
  } catch (err) {
    handleServiceError(res, err, 'mcp/consent/decision', 'Could not record your choice.');
  }
});

export default router;
