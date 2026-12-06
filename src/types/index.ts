import type { AuthInfo, McpServer } from '@modelcontextprotocol/server';
import type { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import type { Express } from 'express';
import type { Server as HttpServer } from 'node:http';
import type { Logger } from 'pino';
import type { ExecutionMonitor } from '../core/monitor.js';
import type { ToolRegistry } from '../core/registry.js';

export const PERMISSIONS = [
  'filesystem.read',
  'filesystem.search',
  'filesystem.write',
  'project.inspect',
  'git.read',
  'git.write',
  'database.inspect',
  'web.inspect',
  'web.session',
  'web.register',
  'web.diagnostics',
  'security.assess',
  'pentest.self',
  'terminal.execute',
  'system.inspect'
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const READ_ONLY_PERMISSIONS: readonly Permission[] = [
  'filesystem.read',
  'filesystem.search',
  'project.inspect'
];

export type NodeEnv = 'development' | 'production' | 'test';

export type LogLevel =
  | 'fatal'
  | 'error'
  | 'warn'
  | 'info'
  | 'debug'
  | 'trace'
  | 'silent';

/** Interactive terminal dashboard mode. */
export type TuiMode = 'auto' | 'on' | 'off';

/** Human-readable console formatting when the TUI is disabled. */
export type LogFormat = 'auto' | 'json' | 'pretty';

export interface WorkspaceRootConfig {
  readonly id: string;
  readonly path: string;
}

export interface ClientDefinition {
  readonly id: string;
  readonly name?: string;
  readonly tokenHash: string;
  readonly permissions: readonly Permission[];
  readonly workspaceIds: readonly string[];
  readonly revoked: boolean;
}

export interface AuthenticatedClient {
  readonly id: string;
  readonly name?: string;
  readonly permissions: readonly Permission[];
  readonly workspaceIds: readonly string[];
}

export type WebLoginContentType =
  | 'application/x-www-form-urlencoded'
  | 'application/json';

/**
 * Optional CSRF handshake performed before a form login. The server gets the
 * login page first, stores its cookies, extracts one hidden field, and includes
 * that value in the fixed login POST. No values are accepted from tool input.
 */
export interface WebLoginCsrfConfig {
  readonly tokenField: string;
  readonly sourcePath?: string;
  readonly postField?: string;
}

export interface WebLoginConfig {
  readonly path: string;
  readonly contentType: WebLoginContentType;
  readonly usernameField: string;
  readonly passwordField: string;
  readonly extraFields: Readonly<Record<string, string>>;
  readonly successStatuses: readonly number[];
  readonly successBodyIncludes?: string;
  /**
   * Dot path to a token inside a JSON login response (e.g. "data.accessToken").
   * When omitted, common token field names are auto-detected. The token is
   * kept in memory only and is never returned by a tool.
   */
  readonly tokenJsonPath?: string;
  readonly csrf?: WebLoginCsrfConfig;
}

export interface WebCredentials {
  readonly username: string;
  readonly password: string;
}

export interface WebRegistrationProfile extends WebCredentials {
  readonly id: string;
  readonly displayName?: string;
  readonly extraFields: Readonly<Record<string, string>>;
}

/**
 * Optional account-registration endpoint for a single authorized target.
 * Account creation is deliberately narrow: one account per call, hard caps,
 * and credentials are stored only in a local 0600 file.
 */
export interface WebRegistrationConfig {
  readonly path: string;
  readonly contentType: WebLoginContentType;
  readonly usernameField: string;
  readonly passwordField: string;
  readonly displayNameField?: string;
  readonly confirmPasswordField?: string;
  readonly extraFields: Readonly<Record<string, string>>;
  readonly successStatuses: readonly number[];
  readonly successBodyIncludes?: string;
  readonly tokenJsonPath?: string;
  readonly emailDomain?: string;
  readonly emailPrefix?: string;
  readonly allowProvidedCredentials: boolean;
  readonly autoLogin: boolean;
  readonly maxAccountsPerDay: number;
  readonly maxAttemptsPerHour: number;
  readonly profiles: readonly WebRegistrationProfile[];
}

/**
 * A single authorized website target for the non-destructive security
 * assessment tools. Only hosts listed here can ever be contacted.
 */
export interface WebTargetConfig {
  readonly id: string;
  readonly name?: string;
  readonly baseUrl: string;
  readonly allowedHosts: readonly string[];
  readonly allowPrivateNetwork: boolean;
  readonly maxRequestsPerMinute: number;
  readonly exposurePaths: readonly string[];
  readonly login?: WebLoginConfig;
  readonly credentials?: WebCredentials;
  readonly registration?: WebRegistrationConfig;
}

export interface AppConfig {
  readonly nodeEnv: NodeEnv;
  readonly serviceName: string;
  readonly serviceVersion: string;
  readonly host: string;
  readonly port: number;
  readonly endpoint: string;
  readonly clients: readonly ClientDefinition[];
  readonly workspaces: readonly WorkspaceRootConfig[];
  readonly webTargets: readonly WebTargetConfig[];
  /** Additional public hosts permitted for read-only web diagnostics. */
  readonly webAllowedHosts: readonly string[];
  /** Server-side Geoapify Geocoding key. Never exposed through tools or logs. */
  readonly geoapifyApiKey: string;
  /** Optional public base URL for shareable seeker links (for example an HTTPS tunnel). */
  readonly publicBaseUrl: string;
  readonly stdioClientId: string;
  readonly stdioPermissions: readonly Permission[];
  readonly webAccountsFile: string;
  readonly requestSizeLimit: string;
  readonly requestSizeLimitBytes: number;
  readonly sessionTtlMs: number;
  readonly maxSessions: number;
  readonly logLevel: LogLevel;
  readonly shutdownTimeoutMs: number;
  readonly tuiMode: TuiMode;
  readonly logFormat: LogFormat;
  readonly logFile: string;
  readonly auditFile: string;
  readonly tuiLogLines: number;
  readonly tuiRefreshMs: number;
}

export interface HealthResponse {
  readonly status: 'ok';
  readonly service: string;
  readonly version: string;
  readonly transport: 'streamable-http';
  readonly endpoint: string;
  readonly uptimeSeconds: number;
  readonly activeSessions: number;
  readonly timestamp: string;
}

export interface SessionRecord {
  readonly id: string;
  readonly clientId: string;
  readonly server: McpServer;
  readonly transport: NodeStreamableHTTPServerTransport;
  readonly createdAt: number;
  lastActivityAt: number;
}

/** Read-only session projection safe for terminal display. */
export interface SessionSummary {
  readonly id: string;
  readonly clientId: string;
  readonly createdAt: number;
  readonly lastActivityAt: number;
}

export type ServerUiStatus = 'starting' | 'running' | 'stopping' | 'stopped';

/** Optional terminal dashboard handle attached by the CLI entrypoint. */
export interface RunningServerUi {
  setStatus(status: ServerUiStatus): void;
  stop(): Promise<void>;
}

export interface AuthenticatedRequestContext {
  readonly authInfo: AuthInfo;
  readonly client: AuthenticatedClient;
}

export interface McpAppContext {
  readonly app: Express;
  readonly close: () => Promise<void>;
  readonly getActiveSessionCount: () => number;
  readonly getSessionSnapshot: () => readonly SessionSummary[];
  readonly monitor: ExecutionMonitor;
  readonly registry: ToolRegistry;
}

export interface RunningMcpServer {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly httpServer: HttpServer;
  readonly monitor: ExecutionMonitor;
  readonly registry: ToolRegistry;
  readonly address: {
    readonly host: string;
    readonly port: number;
    readonly url: string;
    readonly healthUrl: string;
  };
  readonly getSessionSnapshot: () => readonly SessionSummary[];
  readonly shutdown: (reason?: string) => Promise<void>;
  readonly startedAt: number;
  readonly ui?: RunningServerUi;
}
