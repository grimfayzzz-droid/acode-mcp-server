import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { resolve } from 'node:path';
import type { AuthenticatedClient, Permission } from '../types/index.js';
import { WorkspaceError, WorkspaceRegistry } from '../workspace/workspace-service.js';

export type AllowedCommand = 'git' | 'npm' | 'bun' | 'node' | 'tsc' | 'vitest';

export interface CommandRequest {
  readonly workspace: string;
  readonly command: AllowedCommand;
  readonly args: readonly string[];
  readonly timeoutMs?: number;
}

export interface CommandResult {
  readonly command: AllowedCommand;
  readonly args: readonly string[];
  readonly workspace: string;
  readonly cwd: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly binaryPath: string;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const SAFE_ARG = /^[A-Za-z0-9._/@:=,+~-]+$/;

/** Read-only checks for command availability; never assumes a Linux package exists. */
export async function findBinary(name: string, cwd?: string): Promise<string | null> {
  if (cwd) {
    const local = resolve(cwd, 'node_modules', '.bin', name);
    try {
      await access(local, fsConstants.X_OK);
      return local;
    } catch {
      // Fall through to PATH.
    }
  }

  const pathValue = process.env.PATH ?? '';
  for (const directory of pathValue.split(':')) {
    if (!directory) continue;
    const candidate = resolve(directory, name);
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Continue scanning.
    }
  }
  return null;
}

/** Tracks spawned children so shutdown can terminate them deterministically. */
export class ProcessManager {
  private readonly active = new Map<number, ReturnType<typeof spawn>>();

  add(child: ReturnType<typeof spawn>): void {
    if (child.pid) this.active.set(child.pid, child);
  }

  remove(child: ReturnType<typeof spawn>): void {
    if (child.pid) this.active.delete(child.pid);
  }

  get size(): number {
    return this.active.size;
  }

  pids(): readonly number[] {
    return Array.from(this.active.keys());
  }

  terminateAll(): void {
    for (const child of this.active.values()) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Already exited.
      }
    }
  }
}

const SAFE_FLAGS = new Set([
  '--stat',
  '--shortstat',
  '--oneline',
  '--porcelain=v1',
  '--branch',
  '--show-current',
  '--untracked-files=no',
  '--no-pager',
  '--is-inside-work-tree',
  '-n',
  '-5',
  '-10',
  '-20',
  '--max-count',
  '--no-merges',
  '--name-only',
  '--staged',
  '--cached',
  '--first-parent',
  '-m',
  '--noEmit'
]);

function validateArgs(command: AllowedCommand, args: readonly string[]): void {
  if (args.length > 24) {
    throw new WorkspaceError('command_policy', 'Too many command arguments');
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg.length === 0 || arg.length > 200) {
      throw new WorkspaceError('command_policy', 'Argument rejected by execution policy');
    }
    if (args[index - 1] === '-m') {
      // Commit messages may contain spaces but no control characters.
      if (/[\u0000-\u001f\u007f]/.test(arg)) {
        throw new WorkspaceError('command_policy', 'Commit message contains invalid characters');
      }
      continue;
    }
    if (arg.startsWith('-')) {
      if (!SAFE_FLAGS.has(arg)) {
        throw new WorkspaceError('command_policy', 'Flag rejected by execution policy');
      }
      continue;
    }
    if (!SAFE_ARG.test(arg)) {
      throw new WorkspaceError('command_policy', 'Argument rejected by execution policy');
    }
  }

  if (command === 'git') {
    const allowed = new Set([
      'status', 'diff', 'log', 'branch', 'show', 'rev-parse', 'remote', 'tag', 'blame', 'add', 'commit', 'pull', 'push'
    ]);
    if (!allowed.has(args[0] ?? '')) {
      throw new WorkspaceError('command_policy', 'Git subcommand is not allowed');
    }
  }

  if (command === 'npm' || command === 'bun') {
    if (args[0] !== 'run' && args[0] !== 'test') {
      throw new WorkspaceError('command_policy', 'Only run/test package scripts are allowed');
    }
    if (args.length > 2) {
      throw new WorkspaceError('command_policy', 'Package script arguments are not allowed');
    }
  }

  if (command === 'node') {
    if (args.length > 1 || !args[0]?.endsWith('.js')) {
      throw new WorkspaceError('command_policy', 'Only one workspace .js entrypoint is allowed');
    }
  }

  if (command === 'tsc' || command === 'vitest') {
    if (args.length > 2) {
      throw new WorkspaceError('command_policy', 'Too many compiler/test arguments');
    }
  }
}

/**
 * Executes a narrow set of developer commands inside an authorized workspace.
 * No shell is ever used, paths cannot escape the workspace, output is bounded,
 * and every process is registered for lifecycle cleanup.
 */
export class CommandRunner {
  constructor(
    private readonly workspaces: WorkspaceRegistry,
    private readonly client: AuthenticatedClient,
    private readonly processes: ProcessManager
  ) {}

  async run(request: CommandRequest): Promise<CommandResult> {
    this.requirePermission('terminal.execute');
    validateArgs(request.command, request.args);

    const workspace = this.workspaces.get(request.workspace);
    if (!workspace) {
      throw new WorkspaceError('workspace_not_found', 'Workspace not found');
    }
    if (this.client.workspaceIds.length > 0 && !this.client.workspaceIds.includes(workspace.id)) {
      throw new WorkspaceError('workspace_forbidden', 'Client is not authorized for this workspace');
    }

    const binaryName = request.command === 'tsc' ? 'tsc' : request.command === 'vitest' ? 'vitest' : request.command;
    const binaryPath = await findBinary(binaryName, workspace.rootPath);
    if (!binaryPath) {
      throw new WorkspaceError(
        'binary_unavailable',
        `${binaryName} is not available. Install it or expose it on PATH / workspace node_modules/.bin`
      );
    }

    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.trunc(request.timeoutMs ?? DEFAULT_TIMEOUT_MS)));
    const startedAt = Date.now();

    return await new Promise<CommandResult>((resolvePromise, rejectPromise) => {
      const child = spawn(binaryPath, [...request.args], {
        cwd: workspace.rootPath,
        shell: false,
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      this.processes.add(child);

      let stdout = '';
      let stderr = '';
      let truncated = false;
      let settled = false;

      const finish = (error?: Error, exitCode = -1): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.processes.remove(child);
        if (error) {
          rejectPromise(error);
          return;
        }
        resolvePromise({
          command: request.command,
          args: request.args,
          workspace: workspace.id,
          cwd: workspace.id,
          exitCode,
          stdout,
          stderr,
          truncated,
          durationMs: Date.now() - startedAt,
          binaryPath
        });
      };

      const timer = setTimeout(() => {
        truncated = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // Already exited.
        }
        finish(new WorkspaceError('command_timeout', `Command exceeded ${timeoutMs}ms and was terminated`));
      }, timeoutMs);
      timer.unref();

      child.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        if (Buffer.byteLength(stdout, 'utf8') + Buffer.byteLength(text, 'utf8') <= MAX_OUTPUT_BYTES) {
          stdout += text;
        } else {
          truncated = true;
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        if (Buffer.byteLength(stderr, 'utf8') + Buffer.byteLength(text, 'utf8') <= MAX_ERROR_BYTES) {
          stderr += text;
        } else {
          truncated = true;
        }
      });

      child.once('error', (error: NodeJS.ErrnoException) => {
        finish(new WorkspaceError('command_failed', error.code === 'ENOENT' ? 'Command binary not found' : 'Command failed to start'));
      });
      child.once('close', (code) => {
        finish(undefined, code ?? -1);
      });
    });
  }

  private requirePermission(permission: Permission): void {
    if (!this.client.permissions.includes(permission)) {
      throw new WorkspaceError('permission_denied', `Missing required permission: ${permission}`);
    }
  }
}
