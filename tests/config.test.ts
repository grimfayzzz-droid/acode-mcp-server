import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EnvValidationError, parseEnv } from '../src/config/env.js';
import { isStrongToken, parseByteSizeLimit, timingSafeTokenEqual } from '../src/config/security.js';

const VALID_TOKEN = '9f8e7d6c5b4a392817263544536271809f8e7d6c5b4a39281726354453627180';

function writeTargetsFile(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'acode-mcp-webconfig-test-'));
  const file = join(dir, 'targets.json');
  writeFileSync(file, JSON.stringify(content), { encoding: 'utf8', mode: 0o600 });
  return file;
}

describe('Environment & Security Configuration', () => {
  it('applies secure Phase 01 defaults when only required MCP_BEARER_TOKEN is set', () => {
    const config = parseEnv({
      MCP_BEARER_TOKEN: VALID_TOKEN
    });

    expect(config.nodeEnv).toBe('development');
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(3333);
    expect(config.endpoint).toBe('/mcp');
    expect(config.requestSizeLimit).toBe('1mb');
    expect(config.requestSizeLimitBytes).toBe(1024 * 1024);
    expect(config.sessionTtlMs).toBe(1_800_000);
    expect(config.maxSessions).toBe(32);
    expect(config.logLevel).toBe('info');
    expect(config.shutdownTimeoutMs).toBe(5000);
    expect(config.tuiMode).toBe('auto');
    expect(config.logFormat).toBe('auto');
    expect(config.logFile.endsWith('/.mcp/logs/server.ndjson')).toBe(true);
    expect(config.auditFile.endsWith('/.mcp/logs/audit.ndjson')).toBe(true);
    expect(config.tuiLogLines).toBe(8);
    expect(config.tuiRefreshMs).toBe(150);
  });

  it('validates TUI and log formatting options', () => {
    const config = parseEnv({
      MCP_BEARER_TOKEN: VALID_TOKEN,
      MCP_TUI: 'on',
      MCP_LOG_FORMAT: 'pretty',
      MCP_LOG_FILE: 'custom/server.log',
      MCP_AUDIT_FILE: 'custom/audit.log',
      MCP_TUI_LOG_LINES: '12',
      MCP_TUI_REFRESH_MS: '250'
    });

    expect(config.tuiMode).toBe('on');
    expect(config.logFormat).toBe('pretty');
    expect(config.logFile.endsWith('/custom/server.log')).toBe(true);
    expect(config.auditFile.endsWith('/custom/audit.log')).toBe(true);
    expect(config.tuiLogLines).toBe(12);
    expect(config.tuiRefreshMs).toBe(250);

    expect(() =>
      parseEnv({ MCP_BEARER_TOKEN: VALID_TOKEN, MCP_TUI: 'maybe' })
    ).toThrow(EnvValidationError);
    expect(() =>
      parseEnv({ MCP_BEARER_TOKEN: VALID_TOKEN, MCP_TUI_LOG_LINES: '2' })
    ).toThrow(EnvValidationError);
    expect(() =>
      parseEnv({ MCP_BEARER_TOKEN: VALID_TOKEN, MCP_TUI_REFRESH_MS: '99' })
    ).toThrow(EnvValidationError);
  });

  it('rejects missing MCP_BEARER_TOKEN', () => {
    expect(() => parseEnv({})).toThrow(EnvValidationError);
  });

  it('rejects short, placeholder, or low-diversity bearer tokens', () => {
    expect(() => parseEnv({ MCP_BEARER_TOKEN: 'short-token' })).toThrow(EnvValidationError);
    expect(() =>
      parseEnv({ MCP_BEARER_TOKEN: 'replace-with-a-strong-random-token-min-32-chars' })
    ).toThrow(EnvValidationError);
    expect(() => parseEnv({ MCP_BEARER_TOKEN: 'a'.repeat(40) })).toThrow(EnvValidationError);
    expect(isStrongToken('token with spaces inside 1234567890')).toBe(false);
  });

  it('never leaks the token value in EnvValidationError messages', () => {
    const badSecret = 'secret with space 1234567890 abcdef';
    let caughtError: unknown;
    try {
      parseEnv({ MCP_BEARER_TOKEN: badSecret });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(EnvValidationError);
    expect((caughtError as Error).message).not.toContain(badSecret);
  });

  it('enforces loopback-only host binding in Phase 01', () => {
    expect(() =>
      parseEnv({
        MCP_HOST: '0.0.0.0',
        MCP_BEARER_TOKEN: VALID_TOKEN
      })
    ).toThrow(EnvValidationError);

    expect(
      parseEnv({
        MCP_HOST: 'localhost',
        MCP_BEARER_TOKEN: VALID_TOKEN
      }).host
    ).toBe('localhost');
  });

  it('rejects port 0 outside test environment and rejects out-of-range ports', () => {
    expect(() =>
      parseEnv({
        NODE_ENV: 'production',
        MCP_PORT: '0',
        MCP_BEARER_TOKEN: VALID_TOKEN
      })
    ).toThrow(EnvValidationError);

    expect(() =>
      parseEnv({
        NODE_ENV: 'test',
        MCP_PORT: '70000',
        MCP_BEARER_TOKEN: VALID_TOKEN
      })
    ).toThrow(EnvValidationError);

    expect(
      parseEnv({
        NODE_ENV: 'test',
        MCP_PORT: '0',
        MCP_BEARER_TOKEN: VALID_TOKEN
      }).port
    ).toBe(0);
  });

  it('validates endpoint format and request size limits', () => {
    expect(() =>
      parseEnv({
        MCP_ENDPOINT: 'mcp',
        MCP_BEARER_TOKEN: VALID_TOKEN
      })
    ).toThrow(EnvValidationError);

    expect(() =>
      parseEnv({
        MCP_REQUEST_SIZE_LIMIT: '50mb',
        MCP_BEARER_TOKEN: VALID_TOKEN
      })
    ).toThrow(EnvValidationError);

    expect(parseByteSizeLimit('256kb')).toBe(256 * 1024);
    expect(parseByteSizeLimit('invalid')).toBeNull();
  });

  it('performs constant-time comparison across equal and unequal length tokens', () => {
    expect(timingSafeTokenEqual(VALID_TOKEN, VALID_TOKEN)).toBe(true);
    expect(timingSafeTokenEqual(`${VALID_TOKEN}x`, VALID_TOKEN)).toBe(false);
    expect(timingSafeTokenEqual('short', VALID_TOKEN)).toBe(false);
  });

  it('loads web targets with safe defaults and no credentials in the result surface', () => {
    const file = writeTargetsFile({
      version: 1,
      targets: [
        {
          id: 'site',
          baseUrl: 'https://example.com',
          login: {
            path: '/login',
            usernameField: 'user',
            passwordField: 'pass',
            csrf: { tokenField: '_csrf', sourcePath: '/login', postField: '_csrf' }
          },
          credentials: { username: 'alice', password: 'correct-horse' }
        }
      ]
    });

    const config = parseEnv({ MCP_BEARER_TOKEN: VALID_TOKEN, MCP_WEB_TARGETS_FILE: file });
    expect(config.webTargets).toHaveLength(1);
    expect(config.webTargets[0]).toMatchObject({
      id: 'site',
      baseUrl: 'https://example.com',
      allowedHosts: ['example.com'],
      allowPrivateNetwork: false,
      maxRequestsPerMinute: 20,
      exposurePaths: []
    });
    expect(config.webTargets[0]?.login?.csrf).toEqual({
      tokenField: '_csrf',
      sourcePath: '/login',
      postField: '_csrf'
    });
    expect(config.webTargets[0]?.credentials?.password).toBe('correct-horse');
  });

  it('accepts an empty web targets file and rejects missing configured files', () => {
    const empty = writeTargetsFile({ version: 1, targets: [] });
    expect(parseEnv({ MCP_BEARER_TOKEN: VALID_TOKEN, MCP_WEB_TARGETS_FILE: empty }).webTargets).toHaveLength(0);
    expect(() =>
      parseEnv({ MCP_BEARER_TOKEN: VALID_TOKEN, MCP_WEB_TARGETS_FILE: '/nonexistent/targets.json' })
    ).toThrow(EnvValidationError);
  });

  it('rejects unsafe web target definitions without echoing credentials', () => {
    const password = 'super-secret-password-value';
    const invalidTargets = [
      { id: 'bad-scheme', baseUrl: 'ftp://example.com' },
      { id: 'userinfo', baseUrl: 'https://user:pass@example.com' },
      { id: 'query', baseUrl: 'https://example.com/?a=1' },
      {
        id: 'login-without-credentials',
        baseUrl: 'https://example.com',
        login: { path: '/login', usernameField: 'u', passwordField: 'p' }
      },
      {
        id: 'bad-path',
        baseUrl: 'https://example.com',
        exposurePaths: ['no-leading-slash']
      },
      {
        id: 'bad-csrf-path',
        baseUrl: 'https://example.com',
        login: {
          path: '/login',
          usernameField: 'u',
          passwordField: 'p',
          csrf: { tokenField: '_csrf', sourcePath: 'no-leading-slash' }
        },
        credentials: { username: 'alice', password }
      }
    ];

    for (const target of invalidTargets) {
      const file = writeTargetsFile({ version: 1, targets: [target] });
      let caught: unknown;
      try {
        parseEnv({ MCP_BEARER_TOKEN: VALID_TOKEN, MCP_WEB_TARGETS_FILE: file });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(EnvValidationError);
    }

    const credentialsFile = writeTargetsFile({
      version: 1,
      targets: [
        {
          id: 'leaky',
          baseUrl: 'not-a-url',
          credentials: { username: 'alice', password }
        }
      ]
    });
    let caught: unknown;
    try {
      parseEnv({ MCP_BEARER_TOKEN: VALID_TOKEN, MCP_WEB_TARGETS_FILE: credentialsFile });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EnvValidationError);
    expect((caught as Error).message).not.toContain(password);
  });
});
