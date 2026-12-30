import test from 'node:test';
import assert from 'node:assert/strict';
import { getMcpConfig } from '../../src/mcp/config';

const KEYS = ['MCP_ENABLED', 'PUBLIC_BASE_URL', 'MCP_REDIRECT_ALLOWLIST', 'MCP_ALLOW_LOCALHOST_REDIRECTS'];

function withEnv(values: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) process.env[key] = value;
  }
  try {
    fn();
  } finally {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('disabled by default', () => {
  withEnv({}, () => {
    const config = getMcpConfig();
    assert.equal(config.enabled, false);
    assert.equal(config.allowLocalhostRedirects, false);
    assert.deepEqual(config.redirectAllowlist, []);
  });
});

test('enabled without PUBLIC_BASE_URL throws', () => {
  withEnv({ MCP_ENABLED: 'true' }, () => {
    assert.throws(() => getMcpConfig(), /PUBLIC_BASE_URL/);
  });
});

test('enabled with invalid PUBLIC_BASE_URL throws', () => {
  withEnv({ MCP_ENABLED: 'true', PUBLIC_BASE_URL: 'not a url' }, () => {
    assert.throws(() => getMcpConfig(), /PUBLIC_BASE_URL/);
  });
});

test('resource url is derived from the public base url', () => {
  withEnv({ MCP_ENABLED: 'true', PUBLIC_BASE_URL: 'https://example.com' }, () => {
    const config = getMcpConfig();
    assert.equal(config.enabled, true);
    assert.equal(config.resourceUrl.href, 'https://example.com/api/mcp');
    assert.equal(config.publicBaseUrl.origin, 'https://example.com');
  });
});

test('redirect allowlist is split and trimmed', () => {
  withEnv(
    {
      MCP_ENABLED: 'true',
      PUBLIC_BASE_URL: 'https://example.com',
      MCP_REDIRECT_ALLOWLIST: ' https://claude.ai/api/mcp/auth_callback , https://chatgpt.com/connector_platform_oauth_redirect ,,',
      MCP_ALLOW_LOCALHOST_REDIRECTS: 'true',
    },
    () => {
      const config = getMcpConfig();
      assert.deepEqual(config.redirectAllowlist, [
        'https://claude.ai/api/mcp/auth_callback',
        'https://chatgpt.com/connector_platform_oauth_redirect',
      ]);
      assert.equal(config.allowLocalhostRedirects, true);
    },
  );
});

test('disabled does not require PUBLIC_BASE_URL', () => {
  withEnv({ MCP_ENABLED: 'false' }, () => {
    assert.doesNotThrow(() => getMcpConfig());
  });
});
