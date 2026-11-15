import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { AuditLogger, AuditResult } from '../audit/audit-logger.js';
import type { AuthenticatedClient, Permission } from '../types/index.js';
import {
  WebSecurityService,
  WebToolError,
  type AuthenticatedFetchResult,
  type LoginResult,
  type ProbeResult,
  type RegistrationResult
} from '../web/security-client.js';
import {
  analyzeSecurityHeaders,
  analyzeTls,
  summarizeFindings,
  type SecurityFinding
} from '../web/security-analysis.js';

export interface WebToolRuntimeContext {
  readonly client: AuthenticatedClient;
  readonly web: WebSecurityService;
  readonly audit: AuditLogger;
  readonly logger: Logger;
}

interface AuditedWebToolOptions<T> {
  readonly name: string;
  readonly target?: string;
  readonly context: ServerContext;
  readonly runtime: WebToolRuntimeContext;
  readonly execute: () => Promise<T>;
}

function errorResult(message: string, code: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: code, message }) }]
  };
}

function successResult(data: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }]
  };
}

async function runAuditedWebTool<T>(options: AuditedWebToolOptions<T>): Promise<CallToolResult> {
  const startedAt = Date.now();
  try {
    const data = await options.execute();
    options.runtime.audit.record({
      clientId: options.runtime.client.id,
      ...(options.context.sessionId ? { sessionId: options.context.sessionId } : {}),
      operation: options.name,
      ...(options.target ? { target: options.target } : {}),
      result: 'success',
      durationMs: Date.now() - startedAt
    });
    return successResult(data);
  } catch (error) {
    const isWebError = error instanceof WebToolError;
    const code = isWebError ? error.code : 'tool_error';
    const message = isWebError ? error.message : 'Web tool execution failed';
    const result: AuditResult = isWebError &&
      [
        'permission_denied',
        'host_not_allowed',
        'private_network_blocked',
        'not_authenticated',
        'registration_rate_limited',
        'registration_limit_reached',
        'account_not_found',
        'profile_not_found'
      ].includes(code)
      ? 'denied'
      : 'error';

    if (!isWebError) {
      options.runtime.logger.error({ err: error, tool: options.name }, 'MCP web tool execution failed');
    }

    options.runtime.audit.record({
      clientId: options.runtime.client.id,
      ...(options.context.sessionId ? { sessionId: options.context.sessionId } : {}),
      operation: options.name,
      ...(options.target ? { target: options.target } : {}),
      result,
      durationMs: Date.now() - startedAt,
      errorCode: code
    });

    return errorResult(message, code);
  }
}

function hasPermission(client: AuthenticatedClient, permission: Permission): boolean {
  return client.permissions.includes(permission);
}

function stripPreview<T extends { preview?: string }>(result: T): Omit<T, 'preview'> {
  const { preview: _preview, ...rest } = result;
  return rest;
}

/**
 * Registers the non-destructive web security assessment tools granted to this
 * client. No tool is registered when no web targets are configured, and write
 * or arbitrary-request capabilities are intentionally absent.
 */
export function registerWebTools(
  server: McpServer,
  runtime: WebToolRuntimeContext
): readonly string[] {
  const registered: string[] = [];
  const canInspect = hasPermission(runtime.client, 'web.inspect');
  const canSession = hasPermission(runtime.client, 'web.session');
  const canRegister = hasPermission(runtime.client, 'web.register');

  if (!canInspect && !canSession && !canRegister) {
    return registered;
  }

  if (runtime.web.targetCount === 0) {
    return registered;
  }

  if (canInspect) {
    server.registerTool(
      'web_targets',
      {
        title: 'List authorized website targets',
        description:
          'Lists the website targets this client may assess, including whether a login is configured and whether a session is active.',
        inputSchema: z.object({})
      },
      async (_args, context) =>
        runAuditedWebTool({
          name: 'web_targets',
          context,
          runtime,
          execute: async () => ({
            targets: runtime.web.listTargets().map((target) => ({
              ...target,
              ...runtime.web.sessionStatus(runtime.client.id, target.id)
            }))
          })
        })
    );
    registered.push('web_targets');

    server.registerTool(
      'web_probe',
      {
        title: 'Fetch a page without side effects',
        description:
          'Performs a single GET request to a path on an authorized target and returns status, headers, redirects, and a bounded text preview. Read-only.',
        inputSchema: z.object({
          target: z.string().min(1),
          path: z.string().default('/')
        })
      },
      async ({ target, path }, context) =>
        runAuditedWebTool({
          name: 'web_probe',
          target,
          context,
          runtime,
          execute: () => runtime.web.probe(runtime.client.id, target, path)
        })
    );
    registered.push('web_probe');

    server.registerTool(
      'web_security_headers',
      {
        title: 'Analyze security headers and TLS',
        description:
          'Reviews HTTPS/TLS, security headers, cookie flags, CORS, and information disclosure for a target path, and returns findings with a heuristic score. Non-destructive.',
        inputSchema: z.object({
          target: z.string().min(1),
          path: z.string().default('/')
        })
      },
      async ({ target, path }, context) =>
        runAuditedWebTool({
          name: 'web_security_headers',
          target,
          context,
          runtime,
          execute: async () => {
            const report = await runtime.web.securityReport(runtime.client.id, target, path);
            const findings: SecurityFinding[] = [
              ...analyzeSecurityHeaders({
                headers: report.headers,
                setCookies: report.setCookies,
                isHttps: report.isHttps
              }),
              ...analyzeTls(report.tls)
            ];
            const analysis = summarizeFindings(findings);
            return {
              target: report.target,
              path: report.path,
              status: report.status,
              finalUrl: report.finalUrl,
              tls: report.tls,
              ...analysis
            };
          }
        })
    );
    registered.push('web_security_headers');

    server.registerTool(
      'web_check_exposure',
      {
        title: 'Check configured sensitive paths',
        description:
          'Requests only the fixed set of sensitive paths configured for the target (max 32) and reports status/size. Never returns response bodies. No brute force or path discovery.',
        inputSchema: z.object({
          target: z.string().min(1)
        })
      },
      async ({ target }, context) =>
        runAuditedWebTool({
          name: 'web_check_exposure',
          target,
          context,
          runtime,
          execute: () => runtime.web.exposureScan(runtime.client.id, target)
        })
    );
    registered.push('web_check_exposure');
  }

  if (canSession) {
    server.registerTool(
      'web_login',
      {
        title: 'Authenticate to a configured target',
        description:
          'Submits stored credentials to the target login endpoint and keeps any resulting cookies or JSON bearer/JWT token in memory. Optionally use an account id saved by web_register (or "latest"). Credentials and token values are never accepted from arbitrary input or returned. Limited to 5 attempts per 10 minutes.',
        inputSchema: z.object({
          target: z.string().min(1),
          account: z.string().min(1).max(128).optional()
        })
      },
      async ({ target, account }, context) =>
        runAuditedWebTool({
          name: 'web_login',
          target,
          context,
          runtime,
          execute: (): Promise<LoginResult> =>
            runtime.web.login(runtime.client.id, target, account ? { account } : {})
        })
    );
    registered.push('web_login');

    server.registerTool(
      'web_fetch',
      {
        title: 'Fetch a page using the stored session',
        description:
          'Performs a single authenticated GET request using cookies and/or a bearer token stored by web_login. Returns status, headers, and a bounded text preview. Read-only.',
        inputSchema: z.object({
          target: z.string().min(1),
          path: z.string().min(1),
          includeBody: z.boolean().default(true)
        })
      },
      async ({ target, path, includeBody }, context) =>
        runAuditedWebTool({
          name: 'web_fetch',
          target,
          context,
          runtime,
          execute: async (): Promise<AuthenticatedFetchResult | Omit<AuthenticatedFetchResult, 'preview'>> => {
            const result = await runtime.web.authenticatedFetch(runtime.client.id, target, path);
            return includeBody ? result : stripPreview(result);
          }
        })
    );
    registered.push('web_fetch');

    server.registerTool(
      'web_logout',
      {
        title: 'Clear the stored web session',
        description: 'Discards cookies stored for the target and resets its request rate window.',
        inputSchema: z.object({
          target: z.string().min(1)
        })
      },
      async ({ target }, context) =>
        runAuditedWebTool({
          name: 'web_logout',
          target,
          context,
          runtime,
          execute: async () => runtime.web.logout(runtime.client.id, target)
        })
    );
    registered.push('web_logout');
  }

  if (canRegister) {
    server.registerTool(
      'web_register',
      {
        title: 'Create one test account on a configured target',
        description:
          'Creates exactly ONE account through the registration endpoint configured in the targets file. Omit profile/username/password to generate a unique account, pass profile to use a configured profile, or pass username+password when the target allows provided credentials. Credentials are stored locally in a 0600 file and are never returned; passwords appear in tool arguments only if you supply them. Hard caps: per-target daily account limit and hourly attempt limit.',
        inputSchema: z
          .object({
            target: z.string().min(1),
            profile: z.string().min(1).max(64).optional(),
            username: z.string().min(1).max(200).optional(),
            password: z.string().min(1).max(500).optional(),
            displayName: z.string().min(1).max(200).optional()
          })
          .refine(
            (value) =>
              (!value.username && !value.password) ||
              (Boolean(value.username) && Boolean(value.password)),
            { message: 'Provide both username and password, or neither' }
          )
      },
      async ({ target, profile, username, password, displayName }, context) =>
        runAuditedWebTool({
          name: 'web_register',
          target,
          context,
          runtime,
          execute: (): Promise<RegistrationResult> =>
            runtime.web.register(runtime.client.id, target, {
              ...(profile ? { profile } : {}),
              ...(username ? { username } : {}),
              ...(password ? { password } : {}),
              ...(displayName ? { displayName } : {})
            })
        })
    );
    registered.push('web_register');

    server.registerTool(
      'web_accounts',
      {
        title: 'List locally stored test accounts',
        description:
          'Lists accounts created by web_register for this machine, without passwords. Use an id with the web_login account parameter to authenticate later.',
        inputSchema: z.object({
          target: z.string().min(1).optional()
        })
      },
      async ({ target }, context) =>
        runAuditedWebTool({
          name: 'web_accounts',
          target,
          context,
          runtime,
          execute: async () => ({ accounts: runtime.web.listAccounts(target) })
        })
    );
    registered.push('web_accounts');
  }

  return registered;
}

export type { ProbeResult };
