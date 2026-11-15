import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { AuditLogger, AuditResult } from '../audit/audit-logger.js';
import type { AuthenticatedClient, Permission } from '../types/index.js';
import { WorkspaceError, WorkspaceRegistry, WorkspaceService } from '../workspace/workspace-service.js';

export interface ToolRuntimeContext {
  readonly client: AuthenticatedClient;
  readonly workspaces: WorkspaceRegistry;
  readonly audit: AuditLogger;
  readonly logger: Logger;
}

interface AuditedToolOptions<T> {
  readonly name: string;
  readonly workspace?: string;
  readonly context: ServerContext;
  readonly runtime: ToolRuntimeContext;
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

async function runAuditedTool<T>(options: AuditedToolOptions<T>): Promise<CallToolResult> {
  const startedAt = Date.now();
  try {
    const data = await options.execute();
    options.runtime.audit.record({
      clientId: options.runtime.client.id,
      ...(options.context.sessionId ? { sessionId: options.context.sessionId } : {}),
      operation: options.name,
      ...(options.workspace ? { workspace: options.workspace } : {}),
      result: 'success',
      durationMs: Date.now() - startedAt
    });
    return successResult(data);
  } catch (error) {
    const isWorkspaceError = error instanceof WorkspaceError;
    const code = isWorkspaceError ? error.code : 'tool_error';
    const message = isWorkspaceError ? error.message : 'Tool execution failed';
    const result: AuditResult = isWorkspaceError &&
      ['permission_denied', 'workspace_forbidden', 'path_escape', 'workspace_not_found'].includes(code)
      ? 'denied'
      : 'error';

    if (!isWorkspaceError) {
      options.runtime.logger.error({ err: error, tool: options.name }, 'MCP tool execution failed');
    }

    options.runtime.audit.record({
      clientId: options.runtime.client.id,
      ...(options.context.sessionId ? { sessionId: options.context.sessionId } : {}),
      operation: options.name,
      ...(options.workspace ? { workspace: options.workspace } : {}),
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

/**
 * Registers only the workspace tools granted to this client. A read-only
 * client never receives write/git tool definitions in `tools/list`.
 */
export function registerWorkspaceTools(server: McpServer, runtime: ToolRuntimeContext): readonly string[] {
  const service = new WorkspaceService(runtime.workspaces, runtime.client);
  const registered: string[] = [];

  if (hasPermission(runtime.client, 'filesystem.read')) {
    server.registerTool(
      'workspace_list',
      {
        title: 'List authorized workspaces',
        description: 'Lists workspace identifiers this client is authorized to access.',
        inputSchema: z.object({})
      },
      async (_args, context) => runAuditedTool({
        name: 'workspace_list',
        context,
        runtime,
        execute: async () => ({ workspaces: service.listAuthorizedWorkspaces() })
      })
    );
    registered.push('workspace_list');

    server.registerTool(
      'workspace_list_files',
      {
        title: 'List files in a workspace directory',
        description: 'Lists one directory inside an authorized workspace.',
        inputSchema: z.object({
          workspace: z.string().min(1),
          path: z.string().default(''),
          maxEntries: z.number().int().min(1).max(500).optional()
        })
      },
      async ({ workspace, path, maxEntries }, context) => runAuditedTool({
        name: 'workspace_list_files',
        workspace,
        context,
        runtime,
        execute: () => service.listFiles(workspace, path, maxEntries)
      })
    );
    registered.push('workspace_list_files');

    server.registerTool(
      'workspace_read_file',
      {
        title: 'Read a text file in a workspace',
        description: 'Reads a bounded UTF-8 text file inside an authorized workspace.',
        inputSchema: z.object({
          workspace: z.string().min(1),
          path: z.string().min(1),
          maxBytes: z.number().int().min(1).max(1024 * 1024).optional()
        })
      },
      async ({ workspace, path, maxBytes }, context) => runAuditedTool({
        name: 'workspace_read_file',
        workspace,
        context,
        runtime,
        execute: () => service.readTextFile(workspace, path, maxBytes)
      })
    );
    registered.push('workspace_read_file');
  }

  if (hasPermission(runtime.client, 'filesystem.search')) {
    server.registerTool(
      'workspace_search',
      {
        title: 'Search text inside a workspace',
        description: 'Searches file names and UTF-8 text content inside an authorized workspace.',
        inputSchema: z.object({
          workspace: z.string().min(1),
          query: z.string().min(1).max(200),
          path: z.string().default(''),
          maxResults: z.number().int().min(1).max(100).optional()
        })
      },
      async ({ workspace, query, path, maxResults }, context) => runAuditedTool({
        name: 'workspace_search',
        workspace,
        context,
        runtime,
        execute: () => service.searchFiles(workspace, query, path, maxResults)
      })
    );
    registered.push('workspace_search');
  }

  if (hasPermission(runtime.client, 'project.inspect')) {
    server.registerTool(
      'project_inspect',
      {
        title: 'Inspect a workspace project',
        description: 'Returns top-level entries and package metadata for an authorized workspace.',
        inputSchema: z.object({
          workspace: z.string().min(1)
        })
      },
      async ({ workspace }, context) => runAuditedTool({
        name: 'project_inspect',
        workspace,
        context,
        runtime,
        execute: () => service.inspectProject(workspace)
      })
    );
    registered.push('project_inspect');
  }

  if (hasPermission(runtime.client, 'filesystem.write')) {
    server.registerTool(
      'workspace_write_file',
      {
        title: 'Write a text file in a workspace',
        description: 'Writes a bounded UTF-8 file inside an authorized workspace. Disabled unless explicitly granted.',
        inputSchema: z.object({
          workspace: z.string().min(1),
          path: z.string().min(1),
          content: z.string()
        })
      },
      async ({ workspace, path, content }, context) => runAuditedTool({
        name: 'workspace_write_file',
        workspace,
        context,
        runtime,
        execute: () => service.writeTextFile(workspace, path, content)
      })
    );
    registered.push('workspace_write_file');
  }

  if (hasPermission(runtime.client, 'git.read')) {
    server.registerTool(
      'git_status',
      {
        title: 'Read git status',
        description: 'Runs a fixed, read-only git status command inside an authorized workspace.',
        inputSchema: z.object({
          workspace: z.string().min(1)
        })
      },
      async ({ workspace }, context) => runAuditedTool({
        name: 'git_status',
        workspace,
        context,
        runtime,
        execute: () => service.gitStatus(workspace)
      })
    );
    registered.push('git_status');
  }

  return registered;
}
