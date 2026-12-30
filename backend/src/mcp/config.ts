export interface McpConfig {
  enabled: boolean;
  publicBaseUrl: URL;
  resourceUrl: URL;
  redirectAllowlist: string[];
  allowLocalhostRedirects: boolean;
}

function isTrue(value: string | undefined): boolean {
  return (value ?? '').trim().toLowerCase() === 'true';
}

export function getMcpConfig(): McpConfig {
  const enabled = isTrue(process.env.MCP_ENABLED);
  const rawBase = (process.env.PUBLIC_BASE_URL ?? '').trim();
  let publicBaseUrl: URL | undefined;

  if (rawBase) {
    try {
      publicBaseUrl = new URL(rawBase);
    } catch {
      publicBaseUrl = undefined;
    }
  }

  if (enabled && !publicBaseUrl) {
    throw new Error('PUBLIC_BASE_URL must be set to a valid absolute URL when MCP_ENABLED is true.');
  }

  const base = publicBaseUrl ?? new URL('http://localhost');

  return {
    enabled,
    publicBaseUrl: base,
    resourceUrl: new URL('/api/mcp', base),
    redirectAllowlist: (process.env.MCP_REDIRECT_ALLOWLIST ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
    allowLocalhostRedirects: isTrue(process.env.MCP_ALLOW_LOCALHOST_REDIRECTS),
  };
}

export function isPublicBaseUrlSet(): boolean {
  const raw = (process.env.PUBLIC_BASE_URL ?? '').trim();
  if (!raw) return false;
  try {
    new URL(raw);
    return true;
  } catch {
    return false;
  }
}
