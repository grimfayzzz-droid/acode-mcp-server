import type { AuthInfo, McpServer } from '@modelcontextprotocol/server';
import type { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import type { Express } from 'express';
import type { Server as HttpServer } from 'node:http';
import type { Logger } from 'pino';

export const PERMISSIONS = [
  'filesystem.read',
  'filesystem.search',
  'filesystem.write',
  'project.inspect',
  'git.read',
  'database.inspect',
  'web.inspect',
  'web.session',
  'web.register'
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
  readonly webAccountsFile: string;
  readonly requestSizeLimit: string;
  readonly requestSizeLimitBytes: number;
  readonly sessionTtlMs: number;
  readonly maxSessions: number;
  readonly logLevel: LogLevel;
  readonly shutdownTimeoutMs: number;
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

export interface AuthenticatedRequestContext {
  readonly authInfo: AuthInfo;
  readonly client: AuthenticatedClient;
}

export interface McpAppContext {
  readonly app: Express;
  readonly close: () => Promise<void>;
  readonly getActiveSessionCount: () => number;
}

export interface RunningMcpServer {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly httpServer: HttpServer;
  readonly address: {
    readonly host: string;
    readonly port: number;
    readonly url: string;
    readonly healthUrl: string;
  };
  readonly shutdown: (reason?: string) => Promise<void>;
}
