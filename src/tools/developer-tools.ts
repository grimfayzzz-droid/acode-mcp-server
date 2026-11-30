import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { z } from 'zod';
import type { ToolServices } from '../core/services.js';
import { ProjectInspector } from '../developer/project-inspector.js';
import { WorkspaceError, WorkspaceService } from '../workspace/workspace-service.js';
import { audited } from './tool-helpers.js';

const workspaceArg = z.string().min(1).max(128);
const safePath = z.string().max(500).default('');

function meta(category: string, permission: string, requireConfirmation = false): Record<string, unknown> {
  return { _meta: { category, permission, requireConfirmation } };
}

function context(runtime: ToolServices, context: ServerContext, operation: string, workspace?: string) {
  return { client: runtime.client, audit: runtime.audit, context, operation, ...(workspace ? { workspace } : {}) };
}

function commandText(result: { stdout: string; stderr: string; truncated: boolean }): string {
  const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
  return result.truncated ? `${output}\n[output truncated]` : output;
}

/**
 * Acode developer toolkit. Every tool is permission-gated and delegates file
 * access to the workspace sandbox and command execution to the allowlist.
 */
export function registerDeveloperTools(server: McpServer, runtime: ToolServices): readonly string[] {
  const registered: string[] = [];
  const files = new WorkspaceService(runtime.workspaces, runtime.client);
  const inspector = new ProjectInspector(files, runtime.client);
  const can = (permission: string): boolean => runtime.client.permissions.includes(permission as never);

  const add = (
    name: string,
    config: { title: string; description: string; inputSchema: z.ZodType; _meta?: Record<string, unknown> },
    handler: (args: Record<string, unknown>, context: ServerContext) => Promise<unknown>
  ): void => {
    // The SDK accepts any Standard Schema input; narrow the public signature here.
    server.registerTool(name, config as never, handler as never);
    registered.push(name);
  };

  if (can('filesystem.read')) {
    add('file_metadata', {
      title: 'Inspect file metadata',
      description: 'Returns type, size, mode, and modification time for a workspace-relative path. Does not return file contents.',
      inputSchema: z.object({ workspace: workspaceArg, path: z.string().min(1).max(500) }),
      ...meta('filesystem', 'filesystem.read')
    }, async (args, ctx) => {
      const { workspace, path } = args as { workspace: string; path: string };
      return audited(context(runtime, ctx, 'file_metadata', workspace), () => files.fileMetadata(workspace, path));
    });

    add('dir_inspect', {
      title: 'Inspect directory',
      description: 'Counts files, directories, symlinks, and bytes directly inside a workspace directory.',
      inputSchema: z.object({ workspace: workspaceArg, path: safePath }),
      ...meta('filesystem', 'filesystem.read')
    }, async (args, ctx) => {
      const { workspace, path } = args as { workspace: string; path: string };
      return audited(context(runtime, ctx, 'dir_inspect', workspace), () => files.directoryInfo(workspace, path));
    });
  }

  if (can('filesystem.write')) {
    add('file_create', {
      title: 'Create a new file',
      description: 'Creates a new UTF-8 file inside an authorized workspace. Fails if the file already exists.',
      inputSchema: z.object({ workspace: workspaceArg, path: z.string().min(1).max(500), content: z.string().max(262144) }),
      ...meta('filesystem', 'filesystem.write')
    }, async (args, ctx) => {
      const { workspace, path, content } = args as { workspace: string; path: string; content: string };
      return audited(context(runtime, ctx, 'file_create', workspace), () => files.createTextFile(workspace, path, content));
    });

    add('file_delete', {
      title: 'Delete a file (requires confirmation)',
      description: 'Deletes one regular file inside an authorized workspace. Requires confirm: true; symlinks and directories are refused.',
      inputSchema: z.object({ workspace: workspaceArg, path: z.string().min(1).max(500), confirm: z.literal(true) }),
      ...meta('filesystem', 'filesystem.write', true)
    }, async (args, ctx) => {
      const { workspace, path, confirm } = args as { workspace: string; path: string; confirm: true };
      return audited(context(runtime, ctx, 'file_delete', workspace), () => files.deleteFile(workspace, path, confirm));
    });
  }

  if (can('project.inspect')) {
    const projectTools = [
      ['project_structure', 'Analyze project structure', 'Lists a bounded project tree while skipping node_modules, .git, and symlinks.', z.object({ workspace: workspaceArg })],
      ['project_package', 'Inspect package.json', 'Returns package name, version, type, scripts, and dependency declarations.', z.object({ workspace: workspaceArg })],
      ['project_dependencies', 'Inspect project dependencies', 'Lists runtime and development dependencies declared in package.json.', z.object({ workspace: workspaceArg })],
      ['project_tsconfig', 'Check TypeScript configuration', 'Parses tsconfig.json (including comments) and reports compiler options.', z.object({ workspace: workspaceArg })],
      ['project_env_validate', 'Validate environment configuration', 'Lists .env files and key names with configured flags. Values are never returned.', z.object({ workspace: workspaceArg })],
      ['project_imports', 'Check relative import references', 'Scans source files for relative imports and reports which targets resolve.', z.object({ workspace: workspaceArg })],
      ['project_build_config', 'Inspect build configuration', 'Reports package scripts, tsconfig presence, and recognized build config files.', z.object({ workspace: workspaceArg })],
      ['project_health', 'Project health report', 'Combines package, dependency, TypeScript, and environment checks into warnings and summary.', z.object({ workspace: workspaceArg })]
    ] as const;

    for (const [name, title, description, inputSchema] of projectTools) {
      add(name, { title, description, inputSchema, ...meta('filesystem', 'project.inspect') }, async (args, ctx) => {
        const { workspace } = args as { workspace: string };
        return audited(context(runtime, ctx, name, workspace), async () => {
          switch (name) {
            case 'project_structure': return inspector.structure(workspace);
            case 'project_package': return inspector.packageData(workspace);
            case 'project_dependencies': return inspector.dependencies(workspace);
            case 'project_tsconfig': return inspector.tsconfig(workspace);
            case 'project_env_validate': return inspector.environment(workspace);
            case 'project_imports': return inspector.importReferences(workspace);
            case 'project_build_config': return inspector.buildConfig(workspace);
            case 'project_health': return inspector.health(workspace);
          }
        });
      });
    }
  }

  if (can('terminal.execute')) {
    add('terminal_exec', {
      title: 'Run an allowlisted command',
      description: 'Executes one allowlisted command (git, npm, bun, node, tsc, vitest) in a workspace using a fixed argument policy, timeout, and bounded output. No shell is used.',
      inputSchema: z.object({
        workspace: workspaceArg,
        command: z.enum(['git', 'npm', 'bun', 'node', 'tsc', 'vitest']),
        args: z.array(z.string().max(200)).min(1).max(24),
        timeoutMs: z.number().int().min(1000).max(180000).optional()
      }),
      ...meta('developer', 'terminal.execute')
    }, async (args, ctx) => {
      const request = args as { workspace: string; command: 'git' | 'npm' | 'bun' | 'node' | 'tsc' | 'vitest'; args: string[]; timeoutMs?: number };
      return audited(context(runtime, ctx, 'terminal_exec', request.workspace), async () => {
        const result = await runtime.commands.run(request);
        return { ...result, stdout: commandText(result), stderr: result.stderr };
      });
    });

    const scriptTools = [
      ['npm_run', 'npm', 'npm'],
      ['bun_run', 'Bun', 'bun']
    ] as const;
    for (const [name, label, command] of scriptTools) {
      add(name, {
        title: `Run ${label} script`,
        description: `Runs one package script through ${label} inside an authorized workspace.`,
        inputSchema: z.object({ workspace: workspaceArg, script: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/), timeoutMs: z.number().int().min(1000).max(180000).optional() }),
        ...meta('developer', 'terminal.execute')
      }, async (args, ctx) => {
        const { workspace, script, timeoutMs } = args as { workspace: string; script: string; timeoutMs?: number };
        return audited(context(runtime, ctx, name, workspace), async () => {
          const result = await runtime.commands.run({ workspace, command, args: ['run', script], ...(timeoutMs ? { timeoutMs } : {}) });
          return { workspace, command, script, exitCode: result.exitCode, durationMs: result.durationMs, truncated: result.truncated, output: commandText(result) };
        });
      });
    }

    add('tsc_run', {
      title: 'Run TypeScript compiler',
      description: 'Runs the workspace TypeScript compiler with an allowlisted argument set.',
      inputSchema: z.object({ workspace: workspaceArg, args: z.array(z.string()).max(2).default(['--noEmit']) }),
      ...meta('developer', 'terminal.execute')
    }, async (args, ctx) => {
      const { workspace, args: compilerArgs } = args as { workspace: string; args: string[] };
      return audited(context(runtime, ctx, 'tsc_run', workspace), async () => {
        const result = await runtime.commands.run({ workspace, command: 'tsc', args: compilerArgs });
        return { workspace, exitCode: result.exitCode, durationMs: result.durationMs, output: commandText(result) };
      });
    });

    const runnerTools = [
      ['test_run', 'test', 'Run the package test script through the available runner.'],
      ['build_run', 'build', 'Run the package build script through the available runner.']
    ] as const;
    for (const [name, script, description] of runnerTools) {
      add(name, {
        title: `${script} runner`,
        description,
        inputSchema: z.object({ workspace: workspaceArg, runner: z.enum(['auto', 'npm', 'bun']).default('auto') }),
        ...meta('developer', 'terminal.execute')
      }, async (args, ctx) => {
        const { workspace, runner } = args as { workspace: string; runner: 'auto' | 'npm' | 'bun' };
        return audited(context(runtime, ctx, name, workspace), async () => {
          const pkg = await inspector.packageData(workspace);
          if (!Object.keys(pkg.scripts).includes(script)) {
            throw new WorkspaceError('script_missing', `No "${script}" script is defined in package.json`);
          }
          const bunAvailable = runner === 'auto'
            ? Boolean(await (await import('../core/command-runner.js')).findBinary('bun'))
            : false;
          const selected = runner === 'auto' ? (bunAvailable ? 'bun' as const : 'npm' as const) : runner;
          const result = await runtime.commands.run({ workspace, command: selected, args: ['run', script] });
          return { workspace, runner: selected, script, exitCode: result.exitCode, durationMs: result.durationMs, output: commandText(result) };
        });
      });
    }

    add('devserver_start', {
      title: 'Start a development server',
      description: 'Starts a package dev script as a managed background process with an operation id for status and stop.',
      inputSchema: z.object({ workspace: workspaceArg, script: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).default('dev'), runner: z.enum(['npm', 'bun']).default('npm') }),
      ...meta('developer', 'terminal.execute')
    }, async (args, ctx) => {
      const { workspace, script, runner } = args as { workspace: string; script: string; runner: 'npm' | 'bun' };
      return audited(context(runtime, ctx, 'devserver_start', workspace), () => runtime.background.start(workspace, runner, script));
    });

    add('devserver_status', {
      title: 'Inspect managed development servers',
      description: 'Lists background processes started by this client with status and bounded output tail.',
      inputSchema: z.object({ id: z.string().uuid().optional() }),
      ...meta('developer', 'terminal.execute')
    }, async (args, ctx) => {
      const { id } = args as { id?: string };
      return audited(context(runtime, ctx, 'devserver_status'), () => ({ processes: id ? [runtime.background.status(id)] : runtime.background.list() }));
    });

    add('devserver_stop', {
      title: 'Stop a managed development server',
      description: 'Terminates one background process started by this client.',
      inputSchema: z.object({ id: z.string().uuid() }),
      ...meta('developer', 'terminal.execute')
    }, async (args, ctx) => {
      const { id } = args as { id: string };
      return audited(context(runtime, ctx, 'devserver_stop'), () => runtime.background.stop(id));
    });

    add('process_status', {
      title: 'Inspect managed processes',
      description: 'Reports the number of active foreground command processes spawned by the server.',
      inputSchema: z.object({}),
      ...meta('developer', 'terminal.execute')
    }, async (_args, ctx) => audited(context(runtime, ctx, 'process_status'), () => ({
      activeCommands: runtime.processes.size,
      pids: runtime.processes.pids(),
      note: 'Only server-managed child processes are reported.'
    })));
  }

  if (can('system.inspect')) {
    add('node_runtime', {
      title: 'Node.js runtime information',
      description: 'Returns actual Node.js, npm, Bun, platform, architecture, and memory information.',
      inputSchema: z.object({}),
      ...meta('system', 'system.inspect')
    }, async (_args, ctx) => audited(context(runtime, ctx, 'node_runtime'), async () => {
      const { findBinary } = await import('../core/command-runner.js');
      const memory = process.memoryUsage();
      return {
        node: process.version,
        nodeMajor: Number(process.versions.node.split('.')[0]),
        npm: (await findBinary('npm')) ? 'available' : 'unavailable',
        bun: (await findBinary('bun')) ? 'available' : 'unavailable',
        platform: platform(),
        arch: arch(),
        kernel: release(),
        cpuCount: cpus().length,
        memory: {
          rssBytes: memory.rss,
          heapUsedBytes: memory.heapUsed,
          heapTotalBytes: memory.heapTotal,
          externalBytes: memory.external
        }
      };
    }));
  }

  if (can('git.read')) {
    const simpleSchema = z.object({ workspace: workspaceArg });

    add('git_diff', {
      title: 'Read git diff',
      description: 'Shows the working tree diff with an allowlisted flag.',
      inputSchema: z.object({ workspace: workspaceArg, stat: z.boolean().default(false) }),
      ...meta('git', 'git.read')
    }, async (args, ctx) => {
      const { workspace, stat } = args as { workspace: string; stat: boolean };
      return audited(context(runtime, ctx, 'git_diff', workspace), async () => {
        const result = await runtime.commands.run({ workspace, command: 'git', args: ['diff', ...(stat ? ['--stat'] : [])] });
        return { workspace, output: commandText(result) };
      });
    });

    add('git_log', {
      title: 'Read git log',
      description: 'Shows recent commits with an allowlisted limit.',
      inputSchema: z.object({ workspace: workspaceArg, limit: z.number().int().min(1).max(20).default(5) }),
      ...meta('git', 'git.read')
    }, async (args, ctx) => {
      const { workspace, limit } = args as { workspace: string; limit: number };
      return audited(context(runtime, ctx, 'git_log', workspace), async () => {
        const result = await runtime.commands.run({ workspace, command: 'git', args: ['log', '--oneline', '-n', String(limit)] });
        return { workspace, output: commandText(result) };
      });
    });

    add('git_branches', {
      title: 'Inspect git branches',
      description: 'Shows local and remote branches.',
      inputSchema: simpleSchema,
      ...meta('git', 'git.read')
    }, async (args, ctx) => {
      const { workspace } = args as { workspace: string };
      return audited(context(runtime, ctx, 'git_branches', workspace), async () => {
        const result = await runtime.commands.run({ workspace, command: 'git', args: ['branch', '--no-pager'] });
        return { workspace, output: commandText(result) };
      });
    });

    add('git_diagnostics', {
      title: 'Git repository diagnostics',
      description: 'Checks repository presence, current branch, and configured remotes.',
      inputSchema: simpleSchema,
      ...meta('git', 'git.read')
    }, async (args, ctx) => {
      const { workspace } = args as { workspace: string };
      return audited(context(runtime, ctx, 'git_diagnostics', workspace), async () => {
        const rev = await runtime.commands.run({ workspace, command: 'git', args: ['rev-parse', '--is-inside-work-tree'] });
        const branch = await runtime.commands.run({ workspace, command: 'git', args: ['branch', '--show-current'] });
        const remotes = await runtime.commands.run({ workspace, command: 'git', args: ['remote'] });
        return {
          workspace,
          repository: rev.stdout.trim() === 'true',
          branch: branch.stdout.trim(),
          remotes: remotes.stdout.split(/\r?\n/).filter(Boolean)
        };
      });
    });
  }

  if (can('git.write')) {
    add('git_commit', {
      title: 'Create a git commit',
      description: 'Commits staged changes with a fixed message. Requires explicit git.write permission.',
      inputSchema: z.object({ workspace: workspaceArg, message: z.string().min(1).max(200) }),
      ...meta('git', 'git.write')
    }, async (args, ctx) => {
      const { workspace, message } = args as { workspace: string; message: string };
      return audited(context(runtime, ctx, 'git_commit', workspace), async () => {
        const result = await runtime.commands.run({ workspace, command: 'git', args: ['commit', '-m', message] });
        return { workspace, output: commandText(result), exitCode: result.exitCode };
      });
    });

    const syncTools = [
      ['git_pull', 'pull'],
      ['git_push', 'push']
    ] as const;
    for (const [name, operation] of syncTools) {
      add(name, {
        title: `Git ${operation}`,
        description: `Runs git ${operation} in an authorized workspace. Requires explicit git.write permission.`,
        inputSchema: z.object({ workspace: workspaceArg }),
        ...meta('git', 'git.write')
      }, async (args, ctx) => {
        const { workspace } = args as { workspace: string };
        return audited(context(runtime, ctx, name, workspace), async () => {
          const result = await runtime.commands.run({ workspace, command: 'git', args: [operation] });
          return { workspace, output: commandText(result), exitCode: result.exitCode };
        });
      });
    }
  }

  return registered;
}
