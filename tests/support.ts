import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { parseEnv } from '../src/config/env.js';
import { startServer } from '../src/server.js';
import { hashToken } from '../src/auth/tokens.js';
import { READ_ONLY_PERMISSIONS, type Permission, type RunningMcpServer } from '../src/types/index.js';
import { createLogger } from '../src/utils/logger.js';

export const CODEX_TOKEN = 'codex-token-0123456789abcdef0123456789abcdef0123456789abcdef';
export const OPENCODE_TOKEN = 'opencode-token-fedcba9876543210fedcba9876543210fedcba9876543210';

export interface TestClientSpec {
  readonly id: string;
  readonly token: string;
  readonly permissions?: readonly Permission[];
  readonly workspaces?: readonly string[];
  readonly revoked?: boolean;
  readonly name?: string;
}

export interface WorkspaceFixture {
  readonly root: string;
  readonly alpha: string;
  readonly beta: string;
  readonly outside: string;
  readonly clientsFile: string;
  cleanup: () => void;
}

export function createWorkspaceFixture(clients: readonly TestClientSpec[]): WorkspaceFixture {
  const root = mkdtempSync(join(tmpdir(), 'acode-mcp-test-'));
  const alpha = join(root, 'alpha');
  const beta = join(root, 'beta');
  const outside = join(root, 'outside');

  for (const directory of [alpha, beta, outside]) {
    mkdirSync(directory, { recursive: true });
  }

  writeFileSync(join(alpha, 'README.md'), '# Alpha\nhello workspace\n', 'utf8');
  writeFileSync(join(alpha, 'app.ts'), 'export const value = "alpha";\n// searchable line\n', 'utf8');
  writeFileSync(join(beta, 'secret.txt'), 'beta-only secret\n', 'utf8');
  writeFileSync(join(outside, 'outside.txt'), 'outside root secret\n', 'utf8');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'fixture-project', version: '9.9.9', type: 'module' }),
    'utf8'
  );

  const clientsFile = join(root, 'clients.json');
  writeFileSync(
    clientsFile,
    JSON.stringify({
      version: 1,
      clients: clients.map((client) => ({
        id: client.id,
        ...(client.name ? { name: client.name } : {}),
        tokenHash: hashToken(client.token),
        permissions: client.permissions ?? READ_ONLY_PERMISSIONS,
        workspaces: client.workspaces ?? [],
        revoked: client.revoked ?? false
      }))
    }),
    { encoding: 'utf8', mode: 0o600 }
  );

  return {
    root,
    alpha,
    beta,
    outside,
    clientsFile,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  };
}

export interface BootOptions {
  readonly workspaceRoots: ReadonlyArray<{ id: string; path: string }>;
  readonly clientsFile?: string;
  readonly webTargetsFile?: string;
  readonly accountsFile?: string;
  readonly legacyToken?: string;
  readonly geoapifyApiKey?: string;
  readonly publicBaseUrl?: string;
  readonly sessionTtlMs?: number;
  readonly logLines?: string[];
}

const EMPTY_WEB_TARGETS_DIR = mkdtempSync(join(tmpdir(), 'acode-mcp-webtargets-'));
const EMPTY_WEB_TARGETS_FILE = join(EMPTY_WEB_TARGETS_DIR, 'web-targets.json');
writeFileSync(EMPTY_WEB_TARGETS_FILE, JSON.stringify({ version: 1, targets: [] }), {
  encoding: 'utf8',
  mode: 0o600
});

export async function bootServer(options: BootOptions): Promise<RunningMcpServer> {
  const config = parseEnv({
    NODE_ENV: 'test',
    MCP_HOST: '127.0.0.1',
    MCP_PORT: '0',
    MCP_ENDPOINT: '/mcp',
    ...(options.legacyToken ? { MCP_BEARER_TOKEN: options.legacyToken } : {}),
    ...(options.geoapifyApiKey ? { MCP_GEOAPIFY_API_KEY: options.geoapifyApiKey } : {}),
    ...(options.publicBaseUrl ? { MCP_PUBLIC_BASE_URL: options.publicBaseUrl } : {}),
    ...(options.clientsFile ? { MCP_CLIENTS_FILE: options.clientsFile } : {}),
    MCP_WEB_TARGETS_FILE: options.webTargetsFile ?? EMPTY_WEB_TARGETS_FILE,
    ...(options.accountsFile ? { MCP_ACCOUNTS_FILE: options.accountsFile } : {}),
    MCP_WORKSPACE_ROOTS: options.workspaceRoots.map((workspace) => `${workspace.id}=${workspace.path}`).join(','),
    MCP_SESSION_TTL_MS: String(options.sessionTtlMs ?? 1_800_000),
    LOG_LEVEL: options.logLines ? 'info' : 'silent'
  });

  if (options.logLines) {
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        options.logLines!.push(chunk.toString('utf8'));
        callback();
      }
    });
    return startServer(config, createLogger({ level: 'info', nodeEnv: 'test', destination }));
  }

  return startServer(config, createLogger({ level: 'silent', nodeEnv: 'test' }));
}

export async function parseMcpResponse(response: Response): Promise<Record<string, unknown>> {
  const contentType = response.headers.get('content-type') ?? '';
  const bodyText = await response.text();

  if (contentType.includes('application/json')) {
    return JSON.parse(bodyText) as Record<string, unknown>;
  }

  if (contentType.includes('text/event-stream')) {
    const dataLines = bodyText
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter((line) => line.length > 0);
    const last = dataLines.at(-1);
    if (!last) {
      throw new Error(`No data frame in SSE response: ${bodyText}`);
    }
    return JSON.parse(last) as Record<string, unknown>;
  }

  throw new Error(`Unexpected response content-type "${contentType}": ${bodyText}`);
}

export async function initializeSession(
  server: RunningMcpServer,
  token: string,
  protocolVersion = '2025-11-25',
  clientName = 'test-client'
): Promise<{ status: number; sessionId: string | null; body: Record<string, unknown> }> {
  const response = await fetch(server.address.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: clientName, version: '1.0.0' }
      }
    })
  });

  const body = response.status === 200 ? await parseMcpResponse(response) : {};
  return {
    status: response.status,
    sessionId: response.headers.get('mcp-session-id'),
    body
  };
}

export async function sendInitialized(
  server: RunningMcpServer,
  token: string,
  sessionId: string
): Promise<Response> {
  return fetch(server.address.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Session-Id': sessionId
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized'
    })
  });
}

export async function sendMcpRequest(
  server: RunningMcpServer,
  token: string,
  sessionId: string,
  id: number,
  method: string,
  params?: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(server.address.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Session-Id': sessionId
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params ? { params } : {})
    })
  });

  return {
    status: response.status,
    body: response.status === 200 ? await parseMcpResponse(response) : {}
  };
}

export async function listTools(
  server: RunningMcpServer,
  token: string,
  sessionId: string
): Promise<ReadonlyArray<{ name: string }>> {
  const response = await sendMcpRequest(server, token, sessionId, 10, 'tools/list');
  const result = response.body.result as { tools?: Array<{ name: string }> } | undefined;
  return result?.tools ?? [];
}

export async function callTool(
  server: RunningMcpServer,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
  id = 20
): Promise<{ status: number; body: Record<string, unknown> }> {
  return sendMcpRequest(server, token, sessionId, id, 'tools/call', {
    name,
    arguments: args
  });
}

export async function getHealth(server: RunningMcpServer): Promise<Record<string, unknown>> {
  const response = await fetch(server.address.healthUrl);
  return (await response.json()) as Record<string, unknown>;
}

export async function deleteSession(
  server: RunningMcpServer,
  token: string,
  sessionId: string
): Promise<number> {
  const response = await fetch(server.address.url, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
      'Mcp-Session-Id': sessionId
    }
  });
  return response.status;
}
