import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ToolServices } from '../core/services.js';
import { ActivePentest } from '../pentest/active.js';
import { SecurityAssessments } from '../pentest/assessments.js';
import { audited } from './tool-helpers.js';

const urlArg = z.string().min(8).max(2048);
const hostArg = z.string().min(2).max(253);
const workspaceArg = z.string().min(1).max(128);

/**
 * Authorized, non-destructive security assessment surface. Every tool returns
 * real findings with severity and never accepts exploit payloads, credentials,
 * or arbitrary paths.
 */
export function registerSecurityTools(server: McpServer, runtime: ToolServices): readonly string[] {
  if (!runtime.client.permissions.includes('security.assess')) return [];
  const registered: string[] = [];
  const assessments = new SecurityAssessments(runtime);

  const add = (
    name: string,
    title: string,
    description: string,
    inputSchema: z.ZodType,
    handler: (args: Record<string, unknown>, context: ServerContext) => Promise<unknown>
  ): void => {
    server.registerTool(
      name,
      { title, description, inputSchema, _meta: { category: 'security', permission: 'security.assess' } } as never,
      handler as never
    );
    registered.push(name);
  };

  const meta = (context: ServerContext, operation: string, target?: string, workspace?: string) => ({
    client: runtime.client,
    audit: runtime.audit,
    context,
    operation,
    ...(target ? { target } : {}),
    ...(workspace ? { workspace } : {})
  });

  const urlTools = [
    ['security_http_assess', 'HTTP security assessment', 'Performs a read-only HTTP assessment of an authorized URL and classifies findings.'],
    ['security_headers_inspect', 'Security headers inspection', 'Checks HSTS, CSP, sniffing, framing, and referrer headers on an authorized URL.'],
    ['security_web_config', 'Web configuration assessment', 'Reviews transport, content type, and framework disclosure on an authorized URL.'],
    ['security_exposed_config', 'Exposed configuration detection', 'Requests only the exposurePaths explicitly configured for the authorized target.'],
    ['security_sensitive_files', 'Sensitive file exposure check', 'Checks only configured sensitive paths; never guesses or brute-forces paths.'],
    ['security_cookies_inspect', 'Cookie security inspection', 'Inspects Set-Cookie attributes without using or storing cookie values.'],
    ['security_cors_inspect', 'CORS configuration inspection', 'Sends one safe cross-origin probe and reports the CORS policy.'],
    ['security_endpoints_assess', 'Basic endpoint assessment', 'Checks the root, robots.txt, and sitemap.xml endpoints with read-only requests.'],
    ['security_findings_report', 'Security findings reporter', 'Combines header, cookie, CORS, and configuration findings into one severity-ranked report.']
  ] as const;

  for (const [name, title, description] of urlTools) {
    add(name, title, description, z.object({ url: urlArg }), async (args, ctx) => {
      const { url } = args as { url: string };
      return audited(meta(ctx, name, url), async () => {
        switch (name) {
          case 'security_http_assess': return assessments.http(url);
          case 'security_headers_inspect': return assessments.headers(url);
          case 'security_web_config': return assessments.webConfig(url);
          case 'security_exposed_config': return assessments.exposedConfig(url);
          case 'security_sensitive_files': return assessments.sensitiveFiles(url);
          case 'security_cookies_inspect': return assessments.cookies(url);
          case 'security_cors_inspect': return assessments.cors(url);
          case 'security_endpoints_assess': return assessments.endpoints(url);
          case 'security_findings_report': return assessments.reportFindings(url);
        }
      });
    });
  }

  add('security_tls_check', 'TLS/SSL configuration check', 'Connects to an authorized host and reports certificate trust, protocol, and validity.', z.object({ host: hostArg }), async (args, ctx) => {
    const { host } = args as { host: string };
    return audited(meta(ctx, 'security_tls_check', host), () => assessments.tls(host));
  });

  add('security_dns_inspect', 'DNS security inspection', 'Inspects DNS records for an authorized host and flags SPF policy characteristics.', z.object({ host: hostArg }), async (args, ctx) => {
    const { host } = args as { host: string };
    return audited(meta(ctx, 'security_dns_inspect', host), () => assessments.dns(host));
  });

  add('security_dependencies_check', 'Dependency vulnerability check', 'Queries the OSV API with actual installed npm package versions from an authorized workspace.', z.object({ workspace: workspaceArg }), async (args, ctx) => {
    const { workspace } = args as { workspace: string };
    return audited(meta(ctx, 'security_dependencies_check', undefined, workspace), () => assessments.dependencies(workspace));
  });

  add(
    'security_active_pentest',
    'Active pentest (authorized, capped)',
    'Runs an AUTHORIZED, CAPPED active test against your own allowlisted target. Modules: stress (controlled load), fuzz (non-destructive reflection/error-pattern probes), auth_rate (invalid-credential rate-limit probe). Requires confirmOwnership=true and an allowlisted target. No exploit payloads, no data corruption.',
    z.object({
      url: urlArg,
      confirmOwnership: z.literal(true),
      modules: z.array(z.enum(['stress', 'fuzz', 'auth_rate'])).min(1).max(3).optional(),
      profile: z.enum(['light', 'balanced']).optional(),
      loginPath: z.string().min(1).max(512).optional(),
      usernameField: z.string().min(1).max(64).optional(),
      passwordField: z.string().min(1).max(64).optional()
    }),
    async (args, ctx) => {
      const input = args as {
        url: string;
        confirmOwnership: true;
        modules?: Array<'stress' | 'fuzz' | 'auth_rate'>;
        profile?: 'light' | 'balanced';
        loginPath?: string;
        usernameField?: string;
        passwordField?: string;
      };
      return audited(meta(ctx, 'security_active_pentest', input.url), async () => {
        const active = new ActivePentest(runtime);
        return active.run({
          url: input.url,
          confirmOwnership: input.confirmOwnership,
          ...(input.modules ? { modules: input.modules } : {}),
          ...(input.profile ? { profile: input.profile } : {}),
          ...(input.loginPath ? { loginPath: input.loginPath } : {}),
          ...(input.usernameField ? { usernameField: input.usernameField } : {}),
          ...(input.passwordField ? { passwordField: input.passwordField } : {})
        });
      });
    }
  );

  return registered;
}
