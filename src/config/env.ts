import dotenv from 'dotenv';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, parse, resolve } from 'node:path';
import { z } from 'zod';
import {
  LOOPBACK_HOSTS,
  MIN_BEARER_TOKEN_LENGTH,
  isStrongToken,
  parseByteSizeLimit
} from './security.js';
import { SERVICE_VERSION } from './version.js';
import { hashToken, normalizeTokenHash } from '../auth/tokens.js';
import {
  PERMISSIONS,
  READ_ONLY_PERMISSIONS,
  type AppConfig,
  type ClientDefinition,
  type LogFormat,
  type LogLevel,
  type NodeEnv,
  type Permission,
  type TuiMode,
  type WorkspaceRootConfig
} from '../types/index.js';
import { parseWebTargetsFile, resolveWebTargetsFile } from './web-targets.js';
import { isForbiddenHostname } from '../web/destination.js';

export const SERVICE_NAME = 'acode-mcp-server';
export { SERVICE_VERSION };

const NODE_ENV_VALUES = ['development', 'production', 'test'] as const;
const LOG_LEVEL_VALUES = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

const clientIdSchema = z.string().trim().min(1).max(64).regex(CLIENT_ID_PATTERN);
const workspaceIdSchema = z.string().trim().min(1).max(64).regex(WORKSPACE_ID_PATTERN);

const rawEnvSchema = z.object({
  NODE_ENV: z.enum(NODE_ENV_VALUES).default('development'),
  MCP_HOST: z.string().trim().min(1).default('127.0.0.1'),
  MCP_PORT: z.coerce.number().int().min(0).max(65535).default(3333),
  MCP_ENDPOINT: z.string().trim().min(2).default('/mcp'),
  MCP_BEARER_TOKEN: z.string().optional(),
  MCP_LEGACY_CLIENT_ID: clientIdSchema.default('codex-cli'),
  MCP_CLIENTS_FILE: z.string().trim().min(1).optional(),
  MCP_WEB_TARGETS_FILE: z.string().trim().min(1).optional(),
  MCP_WEB_ALLOWED_HOSTS: z.string().trim().default(''),
  MCP_GEOAPIFY_API_KEY: z.string().trim().max(256).default(''),
  MCP_PUBLIC_BASE_URL: z.string().trim().max(500).default(''),
  MCP_STDIO_CLIENT_ID: clientIdSchema.default('opencode'),
  MCP_STDIO_PERMISSIONS: z.string().trim().default(
    'filesystem.read,filesystem.search,project.inspect,web.inspect,web.diagnostics,security.assess,system.inspect,git.read'
  ),
  MCP_ACCOUNTS_FILE: z.string().trim().min(1).optional(),
  MCP_WORKSPACE_ROOTS: z.string().trim().default('.'),
  MCP_REQUEST_SIZE_LIMIT: z.string().trim().default('1mb'),
  MCP_SESSION_TTL_MS: z.coerce.number().int().min(1000).max(86_400_000).default(1_800_000),
  MCP_MAX_SESSIONS: z.coerce.number().int().min(1).max(256).default(32),
  LOG_LEVEL: z.enum(LOG_LEVEL_VALUES).default('info'),
  MCP_TUI: z.enum(['auto', 'on', 'off']).default('auto'),
  MCP_LOG_FORMAT: z.enum(['auto', 'json', 'pretty']).default('auto'),
  MCP_LOG_FILE: z.string().trim().min(1).default('.mcp/logs/server.ndjson'),
  MCP_AUDIT_FILE: z.string().trim().min(1).default('.mcp/logs/audit.ndjson'),
  MCP_TUI_LOG_LINES: z.coerce.number().int().min(3).max(20).default(8),
  MCP_TUI_REFRESH_MS: z.coerce.number().int().min(100).max(1000).default(150),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(5000)
});

const clientFileEntrySchema = z.object({
  id: clientIdSchema,
  name: z.string().trim().min(1).max(100).optional(),
  tokenHash: z.string().trim().regex(/^(?:sha256:)?[0-9a-fA-F]{64}$/),
  permissions: z.array(z.enum(PERMISSIONS)).default([...READ_ONLY_PERMISSIONS]),
  workspaces: z.array(workspaceIdSchema).default([]),
  revoked: z.boolean().default(false)
});

const clientFileSchema = z.object({
  version: z.literal(1).optional(),
  clients: z.array(clientFileEntrySchema).min(1)
});

export class EnvValidationError extends Error {
  readonly issues: ReadonlyArray<{ path: string; message: string }>;

  constructor(issues: ReadonlyArray<{ path: string; message: string }>) {
    const summary = issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ');
    super(`Environment configuration validation failed: ${summary}`);
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

function parseWorkspaceRoots(
  rawRoots: string,
  issues: Array<{ path: string; message: string }>
): WorkspaceRootConfig[] {
  const entries = rawRoots.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  const effectiveEntries = entries.length > 0 ? entries : ['.'];
  const workspaces: WorkspaceRootConfig[] = [];
  const seenIds = new Set<string>();

  for (let index = 0; index < effectiveEntries.length; index += 1) {
    const entry = effectiveEntries[index] ?? '';
    const separatorIndex = entry.indexOf('=');
    const id = separatorIndex > 0 ? entry.slice(0, separatorIndex).trim() : effectiveEntries.length === 1 ? 'default' : `workspace-${index + 1}`;
    const rawPath = separatorIndex > 0 ? entry.slice(separatorIndex + 1).trim() : entry;

    if (!WORKSPACE_ID_PATTERN.test(id)) {
      issues.push({ path: 'MCP_WORKSPACE_ROOTS', message: `Invalid workspace id at entry ${index + 1}` });
      continue;
    }
    if (seenIds.has(id)) {
      issues.push({ path: 'MCP_WORKSPACE_ROOTS', message: `Duplicate workspace id: ${id}` });
      continue;
    }
    if (rawPath.length === 0) {
      issues.push({ path: 'MCP_WORKSPACE_ROOTS', message: `Missing path for workspace ${id}` });
      continue;
    }

    try {
      const resolvedPath = resolve(process.cwd(), rawPath);
      const canonicalPath = realpathSync(resolvedPath);
      if (!statSync(canonicalPath).isDirectory()) {
        issues.push({ path: 'MCP_WORKSPACE_ROOTS', message: `Workspace ${id} is not a directory` });
        continue;
      }
      if (parse(canonicalPath).root === canonicalPath) {
        issues.push({ path: 'MCP_WORKSPACE_ROOTS', message: 'Filesystem root cannot be used as a workspace' });
        continue;
      }
      seenIds.add(id);
      workspaces.push({ id, path: canonicalPath });
    } catch {
      issues.push({ path: 'MCP_WORKSPACE_ROOTS', message: `Workspace ${id} path does not exist or is not accessible` });
    }
  }

  return workspaces;
}

function parseAllowedHosts(
  raw: string,
  issues: Array<{ path: string; message: string }>
): string[] {
  const hosts: string[] = [];
  for (const entry of raw.split(',').map((item) => item.trim()).filter(Boolean)) {
    const host = entry.toLowerCase().replace(/^https?:\/\//, '').split('/')[0]?.split(':')[0] ?? '';
    if (isForbiddenHostname(host)) {
      issues.push({ path: 'MCP_WEB_ALLOWED_HOSTS', message: `Invalid or private host skipped: ${host || '(empty)'}` });
      continue;
    }
    if (!hosts.includes(host)) {
      hosts.push(host);
    }
  }
  return hosts;
}

function parseStdioPermissions(
  raw: string,
  issues: Array<{ path: string; message: string }>
): Permission[] {
  const permissions: Permission[] = [];
  for (const entry of raw.split(',').map((item) => item.trim()).filter(Boolean)) {
    if (!(PERMISSIONS as readonly string[]).includes(entry)) {
      issues.push({ path: 'MCP_STDIO_PERMISSIONS', message: `Unknown permission: ${entry}` });
      continue;
    }
    const permission = entry as Permission;
    if (!permissions.includes(permission)) {
      permissions.push(permission);
    }
  }
  return permissions;
}

function resolveClientsFile(
  configuredPath: string | undefined
): { path?: string; exists: boolean } {
  if (configuredPath) {
    const targetPath = isAbsolute(configuredPath) ? configuredPath : resolve(process.cwd(), configuredPath);
    return { path: targetPath, exists: existsSync(targetPath) };
  }

  const defaultPath = resolve(process.cwd(), '.mcp-clients.json');
  return existsSync(defaultPath) ? { path: defaultPath, exists: true } : { exists: false };
}

function parseClientsFile(
  filePath: string,
  workspaceIds: ReadonlySet<string>,
  issues: Array<{ path: string; message: string }>
): ClientDefinition[] {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch {
    issues.push({ path: 'MCP_CLIENTS_FILE', message: 'Clients file could not be read' });
    return [];
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    issues.push({ path: 'MCP_CLIENTS_FILE', message: 'Clients file is not valid JSON' });
    return [];
  }

  const parsed = clientFileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const rawPath = issue.path.length > 0 ? issue.path.join('.') : 'clients';
      issues.push({ path: `MCP_CLIENTS_FILE.${rawPath}`, message: issue.message });
    }
    return [];
  }

  const clients: ClientDefinition[] = [];
  const seenIds = new Set<string>();
  const seenHashes = new Set<string>();

  for (const entry of parsed.data.clients) {
    const tokenHash = normalizeTokenHash(entry.tokenHash);
    if (seenIds.has(entry.id)) {
      issues.push({ path: 'MCP_CLIENTS_FILE', message: `Duplicate client id: ${entry.id}` });
      continue;
    }
    if (seenHashes.has(tokenHash)) {
      issues.push({ path: 'MCP_CLIENTS_FILE', message: `Duplicate token hash for client: ${entry.id}` });
      continue;
    }
    for (const workspaceId of entry.workspaces) {
      if (!workspaceIds.has(workspaceId)) {
        issues.push({ path: 'MCP_CLIENTS_FILE', message: `Client ${entry.id} references unknown workspace: ${workspaceId}` });
      }
    }

    seenIds.add(entry.id);
    seenHashes.add(tokenHash);
    clients.push({
      id: entry.id,
      ...(entry.name ? { name: entry.name } : {}),
      tokenHash,
      permissions: entry.permissions as readonly Permission[],
      workspaceIds: entry.workspaces,
      revoked: entry.revoked
    });
  }

  return clients;
}

/**
 * Validates raw environment variables into a strongly typed AppConfig.
 * Never includes secret values in thrown errors.
 */
export function parseEnv(rawEnv: Record<string, string | undefined>): AppConfig {
  const parsed = rawEnvSchema.safeParse(rawEnv);

  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.join('.') : 'env',
      message: issue.message
    }));
    throw new EnvValidationError(issues);
  }

  const data = parsed.data;
  const issues: Array<{ path: string; message: string }> = [];

  if (!LOOPBACK_HOSTS.has(data.MCP_HOST)) {
    issues.push({
      path: 'MCP_HOST',
      message: 'Phase 01 requires a loopback host (127.0.0.1, localhost, or ::1)'
    });
  }

  if (data.NODE_ENV !== 'test' && data.MCP_PORT === 0) {
    issues.push({
      path: 'MCP_PORT',
      message: 'Port 0 is only permitted when NODE_ENV=test'
    });
  }

  if (!data.MCP_ENDPOINT.startsWith('/') || data.MCP_ENDPOINT.endsWith('/') || /\s/.test(data.MCP_ENDPOINT)) {
    issues.push({
      path: 'MCP_ENDPOINT',
      message: 'Endpoint must start with "/", contain no whitespace, and not end with "/"'
    });
  }

  const sizeBytes = parseByteSizeLimit(data.MCP_REQUEST_SIZE_LIMIT);
  if (sizeBytes === null) {
    issues.push({
      path: 'MCP_REQUEST_SIZE_LIMIT',
      message: 'Must be a positive size like "256kb" or "1mb" up to 10mb'
    });
  }

  const workspaces = parseWorkspaceRoots(data.MCP_WORKSPACE_ROOTS, issues);
  const workspaceIds = new Set(workspaces.map((workspace) => workspace.id));

  const clientsFile = resolveClientsFile(data.MCP_CLIENTS_FILE);
  if (data.MCP_CLIENTS_FILE && !clientsFile.exists) {
    issues.push({ path: 'MCP_CLIENTS_FILE', message: 'Configured clients file does not exist' });
  }

  const webTargetsFile = resolveWebTargetsFile(data.MCP_WEB_TARGETS_FILE);
  if (data.MCP_WEB_TARGETS_FILE && !webTargetsFile.exists) {
    issues.push({ path: 'MCP_WEB_TARGETS_FILE', message: 'Configured web targets file does not exist' });
  }
  const webTargets = webTargetsFile.exists && webTargetsFile.path
    ? parseWebTargetsFile(webTargetsFile.path, issues)
    : [];
  const webAllowedHosts = parseAllowedHosts(data.MCP_WEB_ALLOWED_HOSTS, issues);
  const stdioPermissions = parseStdioPermissions(data.MCP_STDIO_PERMISSIONS, issues);
  let publicBaseUrl = data.MCP_PUBLIC_BASE_URL.replace(/\/+$/, '');
  if (publicBaseUrl.length > 0) {
    try {
      const parsedUrl = new URL(publicBaseUrl);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        issues.push({ path: 'MCP_PUBLIC_BASE_URL', message: 'Must be an http or https URL' });
        publicBaseUrl = '';
      } else if (parsedUrl.username || parsedUrl.password) {
        issues.push({ path: 'MCP_PUBLIC_BASE_URL', message: 'URL must not include credentials' });
        publicBaseUrl = '';
      } else {
        publicBaseUrl = parsedUrl.origin + parsedUrl.pathname.replace(/\/+$/, '');
      }
    } catch {
      issues.push({ path: 'MCP_PUBLIC_BASE_URL', message: 'Must be a valid http or https URL' });
      publicBaseUrl = '';
    }
  }
  const webAccountsFile = resolve(process.cwd(), data.MCP_ACCOUNTS_FILE ?? '.mcp-accounts.json');
  const logFile = resolve(process.cwd(), data.MCP_LOG_FILE);
  const auditFile = resolve(process.cwd(), data.MCP_AUDIT_FILE);

  const fileClients = clientsFile.exists && clientsFile.path
    ? parseClientsFile(clientsFile.path, workspaceIds, issues)
    : [];

  const clients: ClientDefinition[] = [...fileClients];
  const legacyToken = data.MCP_BEARER_TOKEN ?? '';

  if (legacyToken.length > 0) {
    if (!isStrongToken(legacyToken)) {
      issues.push({
        path: 'MCP_BEARER_TOKEN',
        message: `MCP_BEARER_TOKEN must be at least ${MIN_BEARER_TOKEN_LENGTH} non-whitespace characters with >= 8 unique characters and not a placeholder value`
      });
    } else if (clients.some((client) => client.id === data.MCP_LEGACY_CLIENT_ID)) {
      issues.push({
        path: 'MCP_LEGACY_CLIENT_ID',
        message: `Legacy client id conflicts with a client in the clients file: ${data.MCP_LEGACY_CLIENT_ID}`
      });
    } else {
      clients.push({
        id: data.MCP_LEGACY_CLIENT_ID,
        tokenHash: hashToken(legacyToken),
        permissions: [...READ_ONLY_PERMISSIONS],
        workspaceIds: [],
        revoked: false
      });
    }
  } else if (clients.length === 0) {
    issues.push({
      path: 'MCP_BEARER_TOKEN',
      message: 'MCP_BEARER_TOKEN is required unless a clients file defines at least one client'
    });
  }

  if (issues.length > 0) {
    throw new EnvValidationError(issues);
  }

  return {
    nodeEnv: data.NODE_ENV as NodeEnv,
    serviceName: SERVICE_NAME,
    serviceVersion: SERVICE_VERSION,
    host: data.MCP_HOST,
    port: data.MCP_PORT,
    endpoint: data.MCP_ENDPOINT,
    clients,
    workspaces,
    webTargets,
    webAllowedHosts,
    geoapifyApiKey: data.MCP_GEOAPIFY_API_KEY,
    publicBaseUrl,
    stdioClientId: data.MCP_STDIO_CLIENT_ID,
    stdioPermissions,
    webAccountsFile,
    requestSizeLimit: data.MCP_REQUEST_SIZE_LIMIT.toLowerCase(),
    requestSizeLimitBytes: sizeBytes!,
    sessionTtlMs: data.MCP_SESSION_TTL_MS,
    maxSessions: data.MCP_MAX_SESSIONS,
    logLevel: data.LOG_LEVEL as LogLevel,
    shutdownTimeoutMs: data.SHUTDOWN_TIMEOUT_MS,
    tuiMode: data.MCP_TUI as TuiMode,
    logFormat: data.MCP_LOG_FORMAT as LogFormat,
    logFile,
    auditFile,
    tuiLogLines: data.MCP_TUI_LOG_LINES,
    tuiRefreshMs: data.MCP_TUI_REFRESH_MS
  };
}

/**
 * Loads `.env` if present (without overriding already-exported shell env vars)
 * and returns a validated AppConfig.
 */
export function loadConfig(envFilePath?: string): AppConfig {
  const targetPath = envFilePath ?? resolve(process.cwd(), '.env');
  if (existsSync(targetPath)) {
    dotenv.config({ path: targetPath, override: false, quiet: true });
  }
  return parseEnv(process.env);
}


