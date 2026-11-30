import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import type { AuditLogger, AuditResult } from '../audit/audit-logger.js';
import type { AuthenticatedClient } from '../types/index.js';

export interface ToolAuditContext {
  readonly client: AuthenticatedClient;
  readonly audit: AuditLogger;
  readonly context: ServerContext;
  readonly operation: string;
  readonly workspace?: string;
  readonly target?: string;
}

export function toolSuccess(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

export function toolFailure(message: string, code: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: code, message }) }]
  };
}

function errorCodeOf(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0 && code.length <= 80) return code;
  }
  return 'tool_error';
}

function classify(code: string): AuditResult {
  return ['permission_denied', 'workspace_forbidden', 'path_escape', 'workspace_not_found',
    'confirmation_required', 'host_not_allowed', 'private_network_blocked', 'invalid_url',
    'destination_not_authorized', 'command_policy'].includes(code) ? 'denied' : 'error';
}

/** Consistent audit + error mapping for all new tool modules. */
export async function audited<T>(
  meta: ToolAuditContext,
  execute: () => Promise<T> | T
): Promise<CallToolResult> {
  const startedAt = Date.now();
  try {
    const data = await execute();
    meta.audit.record({
      clientId: meta.client.id,
      ...(meta.context.sessionId ? { sessionId: meta.context.sessionId } : {}),
      operation: meta.operation,
      ...(meta.workspace ? { workspace: meta.workspace } : {}),
      ...(meta.target ? { target: meta.target } : {}),
      result: 'success',
      durationMs: Date.now() - startedAt
    });
    return toolSuccess(data);
  } catch (error) {
    const code = errorCodeOf(error);
    meta.audit.record({
      clientId: meta.client.id,
      ...(meta.context.sessionId ? { sessionId: meta.context.sessionId } : {}),
      operation: meta.operation,
      ...(meta.workspace ? { workspace: meta.workspace } : {}),
      ...(meta.target ? { target: meta.target } : {}),
      result: classify(code),
      durationMs: Date.now() - startedAt,
      errorCode: code
    });
    return toolFailure(
      error instanceof Error ? error.message : 'Tool execution failed',
      code
    );
  }
}
