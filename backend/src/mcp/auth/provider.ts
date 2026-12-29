import { Response } from 'express';
import { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidGrantError,
  InvalidRequestError,
  InvalidScopeError,
  InvalidTargetError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { McpAuthRequest, IMcpAuthRequest } from '../../db/models/mcp-auth-request.model';
import { McpAuthCode } from '../../db/models/mcp-auth-code.model';
import { McpGrant, IMcpGrant } from '../../db/models/mcp-grant.model';
import { McpToken, IMcpToken } from '../../db/models/mcp-token.model';
import { McpClient } from '../../db/models/mcp-client.model';
import { User } from '../../db/models/user.model';
import { AuditAction } from '../../db/models/audit-log.model';
import { recordAudit, adminActor, AuditActor } from '../../services/audit-log.service';
import { McpConfig } from '../config';
import { errorSummary, mcpLog } from '../log';
import { MongoClientsStore, isRedirectAllowed } from './clients-store';
import { randomToken, sha256, sealWithSecret, openWithSecret } from './secrets';
import {
  ACCESS_TOKEN_PREFIX,
  REFRESH_TOKEN_PREFIX,
  McpAuthOptions,
  loadActiveAdmin,
  resolveConfig,
  resolveNow,
  grantExpired,
  resourceMatches,
  verifyToken,
} from './verify-token';

export const MCP_SCOPES = ['admin.read', 'admin.write'] as const;
export const ACCESS_TOKEN_TTL_SECONDS = 3600;
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600;
export const AUTH_CODE_TTL_SECONDS = 60;
export const AUTH_REQUEST_TTL_SECONDS = 10 * 60;
export const REFRESH_GRACE_SECONDS = 30;

export const CONNECTION_DURATIONS = {
  '1h': 3600,
  '1d': 24 * 3600,
  '7d': 7 * 24 * 3600,
  '30d': 30 * 24 * 3600,
} as const;
export type ConnectionDuration = keyof typeof CONNECTION_DURATIONS;
export const DEFAULT_CONNECTION_DURATION: ConnectionDuration = '1d';

export function isConnectionDuration(value: unknown): value is ConnectionDuration {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CONNECTION_DURATIONS, value);
}

const CONSENT_PAGE = '/mcp-authorize.html';

function addSeconds(date: Date, seconds: number): Date {
  return new Date(date.getTime() + seconds * 1000);
}

function capAt(date: Date, limit: Date | undefined): Date {
  return limit && limit.getTime() < date.getTime() ? new Date(limit.getTime()) : date;
}

export function normalizeScopes(scopes: readonly string[] | undefined): string[] {
  const requested = new Set((scopes ?? []).map((scope) => scope.trim()).filter(Boolean));
  const unknown = [...requested].filter((scope) => !(MCP_SCOPES as readonly string[]).includes(scope));
  if (unknown.length) {
    throw new InvalidScopeError(`Unsupported scope: ${unknown.join(', ')}`);
  }
  return MCP_SCOPES.filter((scope) => requested.has(scope));
}

function intersectScopes(a: readonly string[], b: readonly string[]): string[] {
  return MCP_SCOPES.filter((scope) => a.includes(scope) && b.includes(scope));
}

interface IssuedTokens {
  tokens: OAuthTokens;
  hashes: string[];
}

async function insertTokens(
  grant: IMcpGrant,
  scopes: string[],
  familyId: string,
  config: McpConfig,
  now: Date,
): Promise<IssuedTokens> {
  const accessToken = randomToken(ACCESS_TOKEN_PREFIX);
  const refreshToken = randomToken(REFRESH_TOKEN_PREFIX);
  const base = {
    grant: grant._id,
    admin: grant.admin,
    clientId: grant.clientId,
    scopes,
    resource: config.resourceUrl.href,
    familyId,
  };
  const accessHash = sha256(accessToken);
  const refreshHash = sha256(refreshToken);
  const accessExpiresAt = capAt(addSeconds(now, ACCESS_TOKEN_TTL_SECONDS), grant.expiresAt);
  const refreshExpiresAt = capAt(addSeconds(now, REFRESH_TOKEN_TTL_SECONDS), grant.expiresAt);
  await McpToken.insertMany([
    { ...base, hash: accessHash, kind: 'access', expiresAt: accessExpiresAt },
    { ...base, hash: refreshHash, kind: 'refresh', expiresAt: refreshExpiresAt },
  ]);
  return {
    tokens: {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.max(0, Math.floor((accessExpiresAt.getTime() - now.getTime()) / 1000)),
      refresh_token: refreshToken,
      scope: scopes.join(' '),
    },
    hashes: [accessHash, refreshHash],
  };
}

export async function issueTokens(
  grant: IMcpGrant,
  scopes: string[],
  familyId?: string,
  options: McpAuthOptions = {},
): Promise<OAuthTokens> {
  const normalized = normalizeScopes(scopes);
  if (!normalized.length) throw new InvalidScopeError('At least one scope is required');
  const issued = await insertTokens(
    grant,
    normalized,
    familyId ?? randomToken(''),
    resolveConfig(options),
    resolveNow(options),
  );
  return issued.tokens;
}

export async function createAuthCode(
  request: IMcpAuthRequest,
  grant: IMcpGrant,
  scopes: string[],
  options: McpAuthOptions = {},
): Promise<string> {
  if (request.clientId !== grant.clientId) {
    throw new InvalidRequestError('The authorization request does not belong to this connection');
  }
  const normalized = normalizeScopes(scopes);
  if (!normalized.length) throw new InvalidScopeError('At least one scope is required');
  const code = randomToken('');
  await McpAuthCode.create({
    codeHash: sha256(code),
    clientId: request.clientId,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    resource: request.resource,
    scopes: normalized,
    grant: grant._id,
    admin: grant.admin,
    expiresAt: addSeconds(resolveNow(options), AUTH_CODE_TTL_SECONDS),
  });
  return code;
}

async function revokeFamily(familyId: string, now: Date): Promise<void> {
  await McpToken.updateMany(
    { familyId, revokedAt: { $exists: false } },
    { $set: { revokedAt: now }, $unset: { graceResponse: 1, graceUntil: 1 } },
  );
}

async function auditTokenReuse(record: IMcpToken, client: OAuthClientInformationFull): Promise<void> {
  const grant = await McpGrant.findById(record.grant);
  const clientName = grant?.clientName ?? client.client_name ?? record.clientId;
  const grantId = String(record.grant);
  const admin = await User.findById(record.admin);
  const actor: AuditActor = admin
    ? adminActor(admin, { kind: 'mcp', clientName, grantId })
    : { userId: record.admin, label: `Unknown admin (via ${clientName})`, meta: { via: 'ai' } };
  await recordAudit({
    action: AuditAction.AiTokenReuseDetected,
    outcome: 'failure',
    actor,
    target: { type: 'mcp_grant', id: grantId, label: clientName },
    meta: { grantId, clientId: record.clientId, familyId: record.familyId },
  });
}

export interface McpOAuthProviderOptions extends McpAuthOptions {
  clientsStore?: OAuthRegisteredClientsStore;
}

export class McpOAuthProvider implements OAuthServerProvider {
  private readonly options: McpOAuthProviderOptions;
  private readonly store: OAuthRegisteredClientsStore;

  constructor(options: McpOAuthProviderOptions = {}) {
    this.options = options;
    this.store = options.clientsStore ?? new MongoClientsStore({ config: options.config });
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return this.store;
  }

  private authOptions(): McpAuthOptions {
    return { now: this.options.now, config: this.options.config };
  }

  private config(): McpConfig {
    return resolveConfig(this.options);
  }

  private now(): Date {
    return resolveNow(this.options);
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const config = this.config();
    if (!isRedirectAllowed(params.redirectUri, config)) {
      throw new InvalidRequestError('redirect_uri is not allowed');
    }
    const scopes = normalizeScopes(params.scopes);
    if (!resourceMatches(params.resource, config)) {
      throw new InvalidTargetError('The requested resource is not served by this authorization server');
    }

    const requestId = randomToken('');
    await McpAuthRequest.create({
      requestIdHash: sha256(requestId),
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      scopes,
      state: params.state,
      resource: params.resource ? config.resourceUrl.href : undefined,
      expiresAt: addSeconds(this.now(), AUTH_REQUEST_TTL_SECONDS),
    });

    res.redirect(`${CONSENT_PAGE}?request=${encodeURIComponent(requestId)}`);
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const code = await McpAuthCode.findOne({
      codeHash: sha256(String(authorizationCode)),
      clientId: client.client_id,
    }).lean();
    if (!code || code.expiresAt.getTime() <= this.now().getTime()) {
      throw new InvalidGrantError('Invalid or expired authorization code');
    }
    return code.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const config = this.config();
    const now = this.now();
    const code = await McpAuthCode.findOneAndDelete({ codeHash: sha256(String(authorizationCode)) });

    if (!code || code.clientId !== client.client_id || code.expiresAt.getTime() <= now.getTime()) {
      throw new InvalidGrantError('Invalid or expired authorization code');
    }
    if (redirectUri === undefined || redirectUri !== code.redirectUri) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    if (!resourceMatches(resource, config) || !resourceMatches(code.resource, config)) {
      throw new InvalidTargetError('The requested resource is not served by this authorization server');
    }

    const grant = await McpGrant.findById(code.grant);
    if (
      !grant ||
      grant.revokedAt ||
      String(grant.admin) !== String(code.admin) ||
      grant.clientId !== code.clientId
    ) {
      throw new InvalidGrantError('This AI connection is no longer active');
    }
    if (grantExpired(grant, now)) {
      throw new InvalidGrantError('This AI connection has expired. Reconnect from your AI app.');
    }
    if (!(await loadActiveAdmin(code.admin))) {
      throw new InvalidGrantError('This account can no longer use the AI connector');
    }

    const scopes = intersectScopes(code.scopes, grant.scopes);
    if (!scopes.length) throw new InvalidGrantError('No scopes remain on this AI connection');

    const issued = await insertTokens(grant, scopes, randomToken(''), config, now);
    await McpClient.updateOne({ clientId: client.client_id }, { $set: { hasGrant: true, lastUsedAt: now } });
    return issued.tokens;
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const config = this.config();
    const now = this.now();

    if (typeof refreshToken !== 'string' || !refreshToken.startsWith(REFRESH_TOKEN_PREFIX)) {
      throw new InvalidGrantError('Invalid refresh token');
    }
    if (!resourceMatches(resource, config)) {
      throw new InvalidTargetError('The requested resource is not served by this authorization server');
    }

    const record = await McpToken.findOne({ hash: sha256(refreshToken), kind: 'refresh' });
    if (!record || record.clientId !== client.client_id) throw new InvalidGrantError('Invalid refresh token');
    if (record.revokedAt) throw new InvalidGrantError('Refresh token has been revoked');
    if (record.rotatedAt) {
      await this.assertRefreshAllowed(record, now);
      return this.replayOrRevoke(record, refreshToken, client, now);
    }
    if (record.expiresAt.getTime() <= now.getTime()) throw new InvalidGrantError('Refresh token has expired');
    if (!resourceMatches(record.resource, config)) {
      throw new InvalidGrantError('Refresh token was issued for a different resource');
    }

    const grant = await this.assertRefreshAllowed(record, now);

    const allowed = intersectScopes(record.scopes, grant.scopes);
    let issueScopes = allowed;
    if (scopes !== undefined) {
      const requested = normalizeScopes(scopes);
      const wider = requested.filter((scope) => !allowed.includes(scope));
      if (wider.length) throw new InvalidScopeError(`Scope not granted: ${wider.join(', ')}`);
      if (requested.length) issueScopes = requested;
    }
    if (!issueScopes.length) throw new InvalidGrantError('No scopes remain on this AI connection');

    const issued = await insertTokens(grant, issueScopes, record.familyId, config, now);
    const claimed = await McpToken.findOneAndUpdate(
      { _id: record._id, rotatedAt: { $exists: false }, revokedAt: { $exists: false } },
      {
        $set: {
          rotatedAt: now,
          graceResponse: sealWithSecret(JSON.stringify(issued.tokens), refreshToken),
          graceUntil: addSeconds(now, REFRESH_GRACE_SECONDS),
        },
      },
      { returnDocument: 'after' },
    );

    if (!claimed) {
      await McpToken.deleteMany({ hash: { $in: issued.hashes } });
      const latest = await McpToken.findById(record._id);
      if (!latest || latest.revokedAt || !latest.rotatedAt) throw new InvalidGrantError('Invalid refresh token');
      return this.replayOrRevoke(latest, refreshToken, client, now);
    }

    return issued.tokens;
  }

  private async assertRefreshAllowed(record: IMcpToken, now: Date): Promise<IMcpGrant> {
    const grant = await McpGrant.findById(record.grant);
    if (!grant || grant.revokedAt) throw new InvalidGrantError('This AI connection is no longer active');
    if (grantExpired(grant, now)) {
      throw new InvalidGrantError('This AI connection has expired. Reconnect from your AI app.');
    }
    if (!(await loadActiveAdmin(record.admin))) {
      throw new InvalidGrantError('This account can no longer use the AI connector');
    }
    return grant;
  }

  private async replayOrRevoke(
    record: IMcpToken,
    refreshToken: string,
    client: OAuthClientInformationFull,
    now: Date,
  ): Promise<OAuthTokens> {
    if (record.graceResponse && record.graceUntil && record.graceUntil.getTime() > now.getTime()) {
      const opened = openWithSecret(record.graceResponse, refreshToken);
      if (opened) return JSON.parse(opened) as OAuthTokens;
    }
    await revokeFamily(record.familyId, now);
    try {
      await auditTokenReuse(record, client);
    } catch (err) {
      mcpLog(`[mcp] token reuse audit failed ${errorSummary(err)}`, 'error');
    }
    throw new InvalidGrantError('Refresh token has already been used');
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const context = await verifyToken(token, this.authOptions());
    return {
      token,
      clientId: context.clientId,
      scopes: context.scopes,
      expiresAt: Math.floor(context.expiresAt.getTime() / 1000),
      resource: new URL(this.config().resourceUrl.href),
      extra: {
        adminId: String(context.admin._id),
        grantId: context.grantId,
        clientName: context.clientName,
      },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    if (typeof request?.token !== 'string' || !request.token) return;
    const record = await McpToken.findOne({ hash: sha256(request.token) });
    if (!record || record.clientId !== client.client_id || record.revokedAt) return;
    const now = this.now();
    if (record.kind === 'refresh') {
      await revokeFamily(record.familyId, now);
      return;
    }
    await McpToken.updateOne({ _id: record._id, revokedAt: { $exists: false } }, { $set: { revokedAt: now } });
  }
}
