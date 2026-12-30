import express, { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import cors from 'cors';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createOAuthMetadata, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { authorizationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { revocationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/revoke.js';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { OAuthMetadata, OAuthProtectedResourceMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';
import { McpConfig, getMcpConfig, isPublicBaseUrlSet } from './config';
import { MCP_SCOPES, McpOAuthProvider } from './auth/provider';
import { verifyToken, McpContextBase } from './auth/verify-token';
import { McpContext, buildContext } from './context';
import { jsonRpcError } from './errors';
import { errorSummary, mcpLog } from './log';
import { mcpDailyLimit, mcpGrantLimiter, mcpIpLimiter, oauthRateLimits } from './limits';
import { createMcpServer, SERVER_TITLE } from './server';

export const MCP_PATH = '/api/mcp';
const OAUTH_BASE = '/api/mcp/oauth';
const OAUTH_ENDPOINT_NAMES = ['authorize', 'token', 'register', 'revoke'] as const;
const OAUTH_ENDPOINTS = OAUTH_ENDPOINT_NAMES.map((name) => `${OAUTH_BASE}/${name}`);
const PROTECTED_RESOURCE_PATHS = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/api/mcp'];
const AUTHORIZATION_SERVER_PATH = '/.well-known/oauth-authorization-server';
const TURNED_OFF = { error: 'AI connector is turned off' };
const MAX_BODY = '1mb';
const SAFE_LABEL = /^[A-Za-z0-9_./-]{1,64}$/;

interface McpLocals {
  mcpConfig?: McpConfig;
  mcp?: McpContext;
  rejection?: string;
  oauthError?: string;
}

function locals(res: Response): McpLocals {
  return res.locals as McpLocals;
}

function normalizePath(path: string): string {
  return path.replace(/\/+$/, '') || '/';
}

export function isMcpPublicPath(path: string): boolean {
  const normalized = normalizePath(path);
  return (
    normalized === MCP_PATH ||
    OAUTH_ENDPOINTS.includes(normalized) ||
    normalized.startsWith('/.well-known/oauth-')
  );
}

const mcpCors = cors({
  origin: '*',
  credentials: false,
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Authorization', 'Content-Type', 'Mcp-Protocol-Version', 'Mcp-Session-Id', 'Last-Event-ID'],
  exposedHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'],
  maxAge: 86400,
});

function corsForMcpPaths(req: Request, res: Response, next: NextFunction): void {
  if (!isMcpPublicPath(req.path)) {
    next();
    return;
  }
  mcpCors(req, res, next);
}

function requireMcpEnabled(_req: Request, res: Response, next: NextFunction): void {
  let config: McpConfig;
  try {
    config = getMcpConfig();
  } catch (err) {
    mcpLog(`[mcp] configuration error ${(err as Error).message}`, 'error');
    res.status(503).json(TURNED_OFF);
    return;
  }
  if (!config.enabled) {
    res.status(503).json(TURNED_OFF);
    return;
  }
  locals(res).mcpConfig = config;
  next();
}

const provider = new McpOAuthProvider();

function oauthEndpoint(config: McpConfig, name: (typeof OAUTH_ENDPOINT_NAMES)[number]): string {
  return new URL(`${OAUTH_BASE}/${name}`, config.publicBaseUrl).href;
}

export function authorizationServerMetadata(config: McpConfig): OAuthMetadata {
  const generated = createOAuthMetadata({
    provider,
    issuerUrl: config.publicBaseUrl,
    baseUrl: config.publicBaseUrl,
    scopesSupported: [...MCP_SCOPES],
  });
  return {
    ...generated,
    authorization_endpoint: oauthEndpoint(config, 'authorize'),
    token_endpoint: oauthEndpoint(config, 'token'),
    registration_endpoint: oauthEndpoint(config, 'register'),
    revocation_endpoint: oauthEndpoint(config, 'revoke'),
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...MCP_SCOPES],
  };
}

export function protectedResourceMetadata(config: McpConfig): OAuthProtectedResourceMetadata {
  return {
    resource: config.resourceUrl.href,
    authorization_servers: [config.publicBaseUrl.href],
    scopes_supported: [...MCP_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: SERVER_TITLE,
  };
}

function wellKnown(build: (config: McpConfig) => object): RequestHandler {
  return (_req: Request, res: Response) => {
    if (!isPublicBaseUrlSet()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    try {
      res.json(build(getMcpConfig()));
    } catch (err) {
      mcpLog(`[mcp] discovery unavailable ${(err as Error).message}`, 'error');
      res.status(404).json({ error: 'Not found' });
    }
  };
}

function rpcLabel(body: unknown): string | undefined {
  if (Array.isArray(body)) return 'batch';
  const method = (body as { method?: unknown } | undefined)?.method;
  if (typeof method !== 'string') return undefined;
  return SAFE_LABEL.test(method) ? method : 'unknown';
}

function requestLog(req: Request, res: Response, next: NextFunction): void {
  const started = Date.now();
  res.on('finish', () => {
    const ctx = locals(res).mcp;
    const label = ctx?.stats?.tool ?? rpcLabel(req.body) ?? '-';
    const adminId = ctx ? String(ctx.admin._id) : '-';
    const ok = res.statusCode < 400 && ctx?.stats?.toolOutcome !== 'error';
    const rejection = locals(res).rejection;
    mcpLog(`[mcp] ${label} ${adminId} ${ok ? 'ok' : 'error'} ${res.statusCode} ${Date.now() - started}ms${rejection ? ` (${rejection})` : ''}`);
  });
  next();
}

const SAFE_OAUTH_ERROR = /^[a-z_]{1,40}$/;

function oauthLog(req: Request, res: Response, next: NextFunction): void {
  const started = Date.now();
  const json = res.json.bind(res);
  res.json = (body?: unknown) => {
    const code = (body as { error?: unknown } | undefined)?.error;
    if (typeof code === 'string' && SAFE_OAUTH_ERROR.test(code)) locals(res).oauthError = code;
    return json(body);
  };
  res.on('finish', () => {
    const step = normalizePath(req.originalUrl.split('?')[0]).split('/').pop() || '-';
    const error = locals(res).oauthError;
    mcpLog(`[mcp/oauth] ${step} ${res.statusCode} ${Date.now() - started}ms${error ? ` (${error})` : ''}`);
  });
  next();
}

function postOnly(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'POST') {
    next();
    return;
  }
  res.set('Allow', 'POST');
  res.status(405).json(jsonRpcError(-32000, 'Method not allowed.'));
}

const CHALLENGE_SCOPE = 'admin.read admin.write';

function challenge(config: McpConfig, error?: { code: string; description: string }): string {
  const metadataUrl = getOAuthProtectedResourceMetadataUrl(config.resourceUrl);
  if (!error) return `Bearer resource_metadata="${metadataUrl}", scope="${CHALLENGE_SCOPE}"`;
  return `Bearer error="${error.code}", error_description="${error.description}", resource_metadata="${metadataUrl}", scope="${CHALLENGE_SCOPE}"`;
}

function unauthorized(res: Response, config: McpConfig, description: string, withError: boolean): void {
  res.set('WWW-Authenticate', challenge(config, withError ? { code: 'invalid_token', description } : undefined));
  res.status(401).json({ error: 'invalid_token', error_description: description });
}

async function bearer(req: Request, res: Response, next: NextFunction): Promise<void> {
  const config = locals(res).mcpConfig!;
  const header = req.headers.authorization;
  if (!header) {
    unauthorized(res, config, 'Missing Authorization header', false);
    return;
  }
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match) {
    unauthorized(res, config, "Invalid Authorization header format, expected 'Bearer TOKEN'", true);
    return;
  }
  let base: McpContextBase;
  try {
    base = await verifyToken(match[1], { config });
  } catch (err) {
    if (err instanceof InvalidTokenError) {
      locals(res).rejection = err.message;
      unauthorized(res, config, err.message, true);
      return;
    }
    mcpLog(`[mcp] token check failed ${errorSummary(err)}`, 'error');
    res.status(500).json(jsonRpcError(-32603, 'Internal error'));
    return;
  }
  locals(res).mcp = buildContext(base, req);
  next();
}

async function handleMcpPost(req: Request, res: Response): Promise<void> {
  const ctx = locals(res).mcp!;
  const server = createMcpServer(ctx);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    mcpLog(`[mcp] request failed ${errorSummary(err)}`, 'error');
    if (!res.headersSent) res.status(500).json(jsonRpcError(-32603, 'Internal error'));
  }
}

function mcpErrors(err: unknown, req: Request, res: Response, next: NextFunction): void {
  if (normalizePath(req.path) !== MCP_PATH || res.headersSent) {
    next(err);
    return;
  }
  const failure = err as { type?: string; status?: number; message?: string };
  if (failure?.type === 'entity.too.large' || failure?.status === 413) {
    res.status(413).json(jsonRpcError(-32000, 'Request body is larger than 1 MB.'));
    return;
  }
  if (failure?.type === 'entity.parse.failed') {
    res.status(400).json(jsonRpcError(-32700, 'Parse error'));
    return;
  }
  mcpLog(`[mcp] request error ${errorSummary(err)}`, 'error');
  res.status(500).json(jsonRpcError(-32603, 'Internal error'));
}

const limits = oauthRateLimits();

const router = Router();

router.use(corsForMcpPaths);

router.get(PROTECTED_RESOURCE_PATHS, wellKnown(protectedResourceMetadata));
router.get(AUTHORIZATION_SERVER_PATH, wellKnown(authorizationServerMetadata));

router.use(OAUTH_ENDPOINTS, oauthLog, requireMcpEnabled);
router.use(`${OAUTH_BASE}/authorize`, authorizationHandler({ provider, rateLimit: limits.authorize }));
router.use(`${OAUTH_BASE}/token`, tokenHandler({ provider, rateLimit: limits.token }));
router.use(
  `${OAUTH_BASE}/register`,
  clientRegistrationHandler({ clientsStore: provider.clientsStore, rateLimit: limits.register }),
);
router.use(`${OAUTH_BASE}/revoke`, revocationHandler({ provider, rateLimit: limits.revoke }));

router.all(
  MCP_PATH,
  requestLog,
  requireMcpEnabled,
  postOnly,
  mcpIpLimiter,
  bearer,
  mcpGrantLimiter,
  mcpDailyLimit,
  express.json({ limit: MAX_BODY }),
  handleMcpPost,
);
router.use(mcpErrors);

export default router;
