import crypto from 'node:crypto';
import { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import { CustomOAuthError, InvalidClientMetadataError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { McpClient, IMcpClient } from '../../db/models/mcp-client.model';
import { McpConfig, getMcpConfig } from '../config';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1']);
const DEFAULT_CLIENT_NAME = 'Unnamed AI app';
const MAX_CLIENT_NAME = 100;
const MAX_REDIRECT_URIS = 10;
const GRANT_TYPES = ['authorization_code', 'refresh_token'];
const RESPONSE_TYPES = ['code'];
const KEPT_METADATA = [
  'client_uri',
  'logo_uri',
  'scope',
  'contacts',
  'tos_uri',
  'policy_uri',
  'software_id',
  'software_version',
  'client_id_issued_at',
] as const;

export class InvalidRedirectUriError extends CustomOAuthError {
  constructor(message: string) {
    super('invalid_redirect_uri', message);
  }
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

export function isRedirectAllowed(uri: string, config: McpConfig): boolean {
  if (typeof uri !== 'string' || !uri || uri.includes('#')) return false;
  const url = parseUrl(uri);
  if (!url || url.username || url.password) return false;

  for (const entry of config.redirectAllowlist) {
    if (uri === entry) return true;
    if (entry.startsWith('https://') && entry.endsWith('/')) {
      const prefix = parseUrl(entry);
      if (
        prefix &&
        !prefix.username &&
        !prefix.password &&
        url.protocol === 'https:' &&
        url.host === prefix.host &&
        url.href.startsWith(prefix.href)
      ) {
        return true;
      }
    }
  }

  return config.allowLocalhostRedirects && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

function toClientInformation(doc: IMcpClient): OAuthClientInformationFull {
  const metadata = (doc.metadata ?? {}) as Record<string, unknown>;
  return {
    ...metadata,
    client_id: doc.clientId,
    client_name: doc.clientName,
    redirect_uris: [...doc.redirectUris],
    token_endpoint_auth_method: 'none',
    grant_types: [...GRANT_TYPES],
    response_types: [...RESPONSE_TYPES],
  } as OAuthClientInformationFull;
}

export interface ClientsStoreOptions {
  config?: McpConfig;
}

export class MongoClientsStore implements OAuthRegisteredClientsStore {
  private readonly options: ClientsStoreOptions;

  constructor(options: ClientsStoreOptions = {}) {
    this.options = options;
  }

  private config(): McpConfig {
    return this.options.config ?? getMcpConfig();
  }

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    if (typeof clientId !== 'string' || !clientId) return undefined;
    const doc = await McpClient.findOne({ clientId });
    return doc ? toClientInformation(doc) : undefined;
  }

  async registerClient(
    client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>,
  ): Promise<OAuthClientInformationFull> {
    const config = this.config();
    const input = client as Partial<OAuthClientInformationFull>;
    const redirectUris = Array.isArray(input.redirect_uris) ? input.redirect_uris.map(String) : [];

    if (!redirectUris.length) {
      throw new InvalidClientMetadataError('At least one redirect_uri is required');
    }
    if (redirectUris.length > MAX_REDIRECT_URIS) {
      throw new InvalidClientMetadataError(`At most ${MAX_REDIRECT_URIS} redirect_uris are allowed`);
    }
    const rejected = redirectUris.filter((uri) => !isRedirectAllowed(uri, config));
    if (rejected.length) {
      throw new InvalidRedirectUriError(`redirect_uri is not allowed: ${rejected.join(', ')}`);
    }

    const clientId = typeof input.client_id === 'string' && input.client_id ? input.client_id : crypto.randomUUID();
    const rawName = typeof input.client_name === 'string' ? input.client_name.trim() : '';
    const clientName = (rawName || DEFAULT_CLIENT_NAME).slice(0, MAX_CLIENT_NAME);

    const metadata: Record<string, unknown> = {};
    for (const key of KEPT_METADATA) {
      if (input[key] !== undefined) metadata[key] = input[key];
    }
    if (metadata.client_id_issued_at === undefined) {
      metadata.client_id_issued_at = Math.floor(Date.now() / 1000);
    }

    const doc = await McpClient.create({
      clientId,
      clientName,
      redirectUris,
      tokenEndpointAuthMethod: 'none',
      metadata,
      hasGrant: false,
    });

    return toClientInformation(doc);
  }
}
