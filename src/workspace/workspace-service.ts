import { spawn } from 'node:child_process';
import {
  lstat,
  open,
  readFile,
  readdir,
  realpath,
  stat,
  unlink,
  writeFile
} from 'node:fs/promises';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, parse, relative, resolve, sep } from 'node:path';
import type { AuthenticatedClient, Permission, WorkspaceRootConfig } from '../types/index.js';

const DEFAULT_READ_LIMIT_BYTES = 256 * 1024;
const MAX_READ_LIMIT_BYTES = 1024 * 1024;
const MAX_WRITE_BYTES = 256 * 1024;
const MAX_SEARCH_RESULTS = 100;
const MAX_SEARCH_FILES = 2000;
const MAX_SEARCH_DEPTH = 8;
const MAX_SEARCH_FILE_BYTES = 256 * 1024;
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules', 'dist', 'coverage', '.cache', '.vitest']);

export class WorkspaceError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
  }
}

export interface WorkspaceDefinition {
  readonly id: string;
  readonly rootPath: string;
}

export interface WorkspaceSummary {
  readonly id: string;
  readonly name: string;
}

export interface ReadFileResult {
  readonly workspace: string;
  readonly path: string;
  readonly bytes: number;
  readonly truncated: boolean;
  readonly content: string;
}

export interface DirectoryEntry {
  readonly name: string;
  readonly type: 'file' | 'directory' | 'symlink' | 'other';
}

export interface ListFilesResult {
  readonly workspace: string;
  readonly path: string;
  readonly entries: readonly DirectoryEntry[];
  readonly truncated: boolean;
}

export interface SearchMatch {
  readonly path: string;
  readonly line: number;
  readonly preview: string;
}

export interface SearchResult {
  readonly workspace: string;
  readonly query: string;
  readonly matches: readonly SearchMatch[];
  readonly scannedFiles: number;
  readonly truncated: boolean;
}

export interface ProjectInspection {
  readonly workspace: string;
  readonly name: string;
  readonly topLevel: readonly DirectoryEntry[];
  readonly package?: {
    readonly name?: string;
    readonly version?: string;
    readonly type?: string;
  };
}

export interface WriteFileResult {
  readonly workspace: string;
  readonly path: string;
  readonly bytes: number;
}

export interface GitStatusResult {
  readonly workspace: string;
  readonly status: string;
  readonly truncated: boolean;
}

export interface FileMetadataResult {
  readonly workspace: string;
  readonly path: string;
  readonly type: DirectoryEntry['type'];
  readonly sizeBytes: number;
  readonly modifiedAt: string;
  readonly mode: string;
}

export interface DirectoryInfoResult {
  readonly workspace: string;
  readonly path: string;
  readonly files: number;
  readonly directories: number;
  readonly symlinks: number;
  readonly totalBytes: number;
  readonly truncated: boolean;
}

export class WorkspaceRegistry {
  private readonly workspaces = new Map<string, WorkspaceDefinition>();

  constructor(configs: readonly WorkspaceRootConfig[]) {
    if (configs.length === 0) {
      throw new WorkspaceError('workspace_configuration', 'At least one workspace root is required');
    }

    for (const config of configs) {
      if (this.workspaces.has(config.id)) {
        throw new WorkspaceError('workspace_configuration', `Duplicate workspace id: ${config.id}`);
      }

      const resolvedPath = resolve(config.path);
      const canonicalPath = realpathSync(resolvedPath);
      const rootStats = statSync(canonicalPath);
      if (!rootStats.isDirectory()) {
        throw new WorkspaceError('workspace_configuration', `Workspace ${config.id} is not a directory`);
      }
      if (parse(canonicalPath).root === canonicalPath) {
        throw new WorkspaceError('workspace_configuration', 'Filesystem root cannot be used as a workspace');
      }

      this.workspaces.set(config.id, { id: config.id, rootPath: canonicalPath });
    }
  }

  get(workspaceId: string): WorkspaceDefinition | undefined {
    return this.workspaces.get(workspaceId);
  }

  list(): readonly WorkspaceDefinition[] {
    return [...this.workspaces.values()];
  }
}

function normalizeRelativePath(input: string): string {
  if (input.includes('\0')) {
    throw new WorkspaceError('path_invalid', 'Path contains an invalid character');
  }

  if (isAbsolute(input)) {
    throw new WorkspaceError('path_escape', 'Absolute paths are not allowed');
  }

  const normalized = normalize(input);
  if (normalized === '..' || normalized.startsWith(`..${sep}`)) {
    throw new WorkspaceError('path_escape', 'Path traversal is not allowed');
  }

  return normalized === '.' ? '' : normalized;
}

function isInside(rootPath: string, candidatePath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT';
}

function entryType(isFile: boolean, isDirectory: boolean, isSymbolicLink: boolean): DirectoryEntry['type'] {
  if (isSymbolicLink) return 'symlink';
  if (isDirectory) return 'directory';
  if (isFile) return 'file';
  return 'other';
}

export class WorkspaceService {
  constructor(
    private readonly registry: WorkspaceRegistry,
    private readonly client: AuthenticatedClient
  ) {}

  listAuthorizedWorkspaces(): readonly WorkspaceSummary[] {
    this.requirePermission('filesystem.read');
    return this.registry
      .list()
      .filter((workspace) => this.isWorkspaceAuthorized(workspace.id))
      .map((workspace) => ({ id: workspace.id, name: basename(workspace.rootPath) }));
  }

  async readTextFile(
    workspaceId: string,
    relativePath: string,
    maxBytes = DEFAULT_READ_LIMIT_BYTES
  ): Promise<ReadFileResult> {
    this.requirePermission('filesystem.read');
    const workspace = this.resolveWorkspace(workspaceId);
    const limit = Math.min(Math.max(Math.trunc(maxBytes), 1), MAX_READ_LIMIT_BYTES);
    const resolved = await this.resolveExistingPath(workspace, relativePath);
    const stats = await stat(resolved.absolutePath);

    if (!stats.isFile()) {
      throw new WorkspaceError('path_not_file', 'Requested path is not a regular file');
    }

    let content: string;
    let truncated = false;

    if (stats.size > limit) {
      const handle = await open(resolved.absolutePath, 'r');
      try {
        const buffer = Buffer.alloc(limit);
        const { bytesRead } = await handle.read(buffer, 0, limit, 0);
        content = buffer.subarray(0, bytesRead).toString('utf8');
        truncated = stats.size > bytesRead;
      } finally {
        await handle.close();
      }
    } else {
      content = await readFile(resolved.absolutePath, 'utf8');
    }

    return {
      workspace: workspace.id,
      path: resolved.relativePath,
      bytes: stats.size,
      truncated,
      content
    };
  }

  async listFiles(
    workspaceId: string,
    relativePath = '',
    maxEntries = 200
  ): Promise<ListFilesResult> {
    this.requirePermission('filesystem.read');
    const workspace = this.resolveWorkspace(workspaceId);
    const resolved = await this.resolveExistingPath(workspace, relativePath);
    const stats = await stat(resolved.absolutePath);

    if (!stats.isDirectory()) {
      throw new WorkspaceError('path_not_directory', 'Requested path is not a directory');
    }

    const limit = Math.min(Math.max(Math.trunc(maxEntries), 1), 500);
    const dirents = await readdir(resolved.absolutePath, { withFileTypes: true });
    const entries = dirents
      .map((entry) => ({
        name: entry.name,
        type: entryType(entry.isFile(), entry.isDirectory(), entry.isSymbolicLink())
      }))
      .sort((left, right) => left.name.localeCompare(right.name))
      .slice(0, limit);

    return {
      workspace: workspace.id,
      path: resolved.relativePath || '.',
      entries,
      truncated: dirents.length > limit
    };
  }

  async searchFiles(
    workspaceId: string,
    query: string,
    relativePath = '',
    maxResults = 50
  ): Promise<SearchResult> {
    this.requirePermission('filesystem.search');
    const workspace = this.resolveWorkspace(workspaceId);
    const resolved = await this.resolveExistingPath(workspace, relativePath);
    const rootStats = await stat(resolved.absolutePath);
    if (!rootStats.isDirectory()) {
      throw new WorkspaceError('path_not_directory', 'Search root is not a directory');
    }

    const trimmedQuery = query.trim();
    if (trimmedQuery.length === 0 || trimmedQuery.length > 200) {
      throw new WorkspaceError('query_invalid', 'Search query must be 1-200 characters');
    }

    const limit = Math.min(Math.max(Math.trunc(maxResults), 1), MAX_SEARCH_RESULTS);
    const loweredQuery = trimmedQuery.toLowerCase();
    const matches: SearchMatch[] = [];
    let scannedFiles = 0;
    let truncated = false;

    const walk = async (directoryPath: string, depth: number): Promise<void> => {
      if (depth > MAX_SEARCH_DEPTH || truncated) {
        truncated = true;
        return;
      }

      const dirents = await readdir(directoryPath, { withFileTypes: true });
      dirents.sort((left, right) => left.name.localeCompare(right.name));

      for (const entry of dirents) {
        if (matches.length >= limit) {
          truncated = true;
          return;
        }
        if (entry.isSymbolicLink()) {
          continue;
        }

        const fullPath = join(directoryPath, entry.name);
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRECTORIES.has(entry.name)) {
            await walk(fullPath, depth + 1);
          }
          continue;
        }
        if (!entry.isFile()) {
          continue;
        }

        scannedFiles += 1;
        if (scannedFiles > MAX_SEARCH_FILES) {
          truncated = true;
          return;
        }

        const fileStats = await stat(fullPath);
        if (fileStats.size > MAX_SEARCH_FILE_BYTES) {
          continue;
        }

        const buffer = await readFile(fullPath);
        if (buffer.includes(0)) {
          continue;
        }

        const relPath = relative(workspace.rootPath, fullPath);
        if (entry.name.toLowerCase().includes(loweredQuery)) {
          matches.push({ path: relPath, line: 0, preview: entry.name });
          if (matches.length >= limit) {
            truncated = true;
            return;
          }
        }

        const lines = buffer.toString('utf8').split(/\r?\n/);
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index] ?? '';
          if (line.toLowerCase().includes(loweredQuery)) {
            matches.push({
              path: relPath,
              line: index + 1,
              preview: line.length > 200 ? `${line.slice(0, 200)}…` : line
            });
            if (matches.length >= limit) {
              truncated = true;
              return;
            }
          }
        }
      }
    };

    await walk(resolved.absolutePath, 0);

    return {
      workspace: workspace.id,
      query: trimmedQuery,
      matches,
      scannedFiles,
      truncated
    };
  }

  async inspectProject(workspaceId: string): Promise<ProjectInspection> {
    this.requirePermission('project.inspect');
    const workspace = this.resolveWorkspace(workspaceId);
    const directory = await this.resolveExistingPath(workspace, '');
    const dirents = await readdir(directory.absolutePath, { withFileTypes: true });
    const topLevel = dirents
      .map((entry) => ({
        name: entry.name,
        type: entryType(entry.isFile(), entry.isDirectory(), entry.isSymbolicLink())
      }))
      .sort((left, right) => left.name.localeCompare(right.name))
      .slice(0, 100);

    let packageInfo: ProjectInspection['package'];
    const packageEntry = dirents.find((entry) => entry.isFile() && entry.name === 'package.json');
    if (packageEntry) {
      try {
        const packageFile = await this.resolveExistingPath(workspace, 'package.json');
        const stats = await stat(packageFile.absolutePath);
        if (stats.size <= 64 * 1024) {
          const raw = await readFile(packageFile.absolutePath, 'utf8');
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          packageInfo = {
            ...(typeof parsed.name === 'string' ? { name: parsed.name } : {}),
            ...(typeof parsed.version === 'string' ? { version: parsed.version } : {}),
            ...(typeof parsed.type === 'string' ? { type: parsed.type } : {})
          };
        }
      } catch {
        packageInfo = undefined;
      }
    }

    return {
      workspace: workspace.id,
      name: basename(workspace.rootPath),
      topLevel,
      ...(packageInfo ? { package: packageInfo } : {})
    };
  }

  async writeTextFile(
    workspaceId: string,
    relativePath: string,
    content: string
  ): Promise<WriteFileResult> {
    this.requirePermission('filesystem.write');
    const workspace = this.resolveWorkspace(workspaceId);
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_WRITE_BYTES) {
      throw new WorkspaceError('file_too_large', `Write exceeds ${MAX_WRITE_BYTES} byte limit`);
    }

    const resolved = await this.resolveWritablePath(workspace, relativePath);
    await writeFile(resolved.absolutePath, content, { encoding: 'utf8', mode: 0o600 });

    return {
      workspace: workspace.id,
      path: resolved.relativePath,
      bytes
    };
  }

  async gitStatus(workspaceId: string): Promise<GitStatusResult> {
    this.requirePermission('git.read');
    const workspace = this.resolveWorkspace(workspaceId);
    const result = await this.runGit(workspace.rootPath, ['status', '--porcelain=v1', '--branch', '--untracked-files=no']);

    return {
      workspace: workspace.id,
      status: result.output,
      truncated: result.truncated
    };
  }

  /** Safe read path resolver shared by project and developer services. */
  async resolveSafePath(workspaceId: string, relativePath: string): Promise<string> {
    const workspace = this.resolveWorkspace(workspaceId);
    return (await this.resolveExistingPath(workspace, relativePath)).absolutePath;
  }

  /** Safe write path resolver shared by project and developer services. */
  async resolveSafeWritablePath(workspaceId: string, relativePath: string): Promise<string> {
    const workspace = this.resolveWorkspace(workspaceId);
    return (await this.resolveWritablePath(workspace, relativePath)).absolutePath;
  }

  async createTextFile(workspaceId: string, relativePath: string, content: string): Promise<WriteFileResult> {
    this.requirePermission('filesystem.write');
    const workspace = this.resolveWorkspace(workspaceId);
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_WRITE_BYTES) {
      throw new WorkspaceError('file_too_large', `Write exceeds ${MAX_WRITE_BYTES} byte limit`);
    }
    const resolved = await this.resolveWritablePath(workspace, relativePath);
    try {
      await lstat(resolved.absolutePath);
      throw new WorkspaceError('file_exists', 'File already exists; use write to replace it');
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      if (!isMissing(error)) throw error;
    }
    await writeFile(resolved.absolutePath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return { workspace: workspace.id, path: resolved.relativePath, bytes };
  }

  async deleteFile(workspaceId: string, relativePath: string, confirmed: boolean): Promise<{ workspace: string; path: string; deleted: true }> {
    this.requirePermission('filesystem.write');
    if (confirmed !== true) {
      throw new WorkspaceError('confirmation_required', 'Deletion requires confirm: true');
    }
    const workspace = this.resolveWorkspace(workspaceId);
    const resolved = await this.resolveExistingPath(workspace, relativePath);
    const stats = await lstat(resolved.absolutePath);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new WorkspaceError('path_not_file', 'Only regular files can be deleted');
    }
    await unlink(resolved.absolutePath);
    return { workspace: workspace.id, path: resolved.relativePath, deleted: true };
  }

  async fileMetadata(workspaceId: string, relativePath: string): Promise<FileMetadataResult> {
    this.requirePermission('filesystem.read');
    const workspace = this.resolveWorkspace(workspaceId);
    const resolved = await this.resolveExistingPath(workspace, relativePath);
    const stats = await lstat(resolved.absolutePath);
    return {
      workspace: workspace.id,
      path: resolved.relativePath,
      type: entryType(stats.isFile(), stats.isDirectory(), stats.isSymbolicLink()),
      sizeBytes: stats.size,
      modifiedAt: stats.mtime.toISOString(),
      mode: (stats.mode & 0o777).toString(8).padStart(3, '0')
    };
  }

  async directoryInfo(workspaceId: string, relativePath = ''): Promise<DirectoryInfoResult> {
    this.requirePermission('filesystem.read');
    const workspace = this.resolveWorkspace(workspaceId);
    const resolved = await this.resolveExistingPath(workspace, relativePath);
    const dirents = await readdir(resolved.absolutePath, { withFileTypes: true });
    let files = 0;
    let directories = 0;
    let symlinks = 0;
    let totalBytes = 0;
    let truncated = false;

    for (const entry of dirents) {
      if (entry.isSymbolicLink()) {
        symlinks += 1;
      } else if (entry.isDirectory()) {
        directories += 1;
      } else if (entry.isFile()) {
        files += 1;
        try {
          totalBytes += (await stat(join(resolved.absolutePath, entry.name))).size;
        } catch {
          // A file removed during inspection is simply skipped.
        }
      }
      if (files + directories + symlinks > 5000) {
        truncated = true;
        break;
      }
    }

    return {
      workspace: workspace.id,
      path: resolved.relativePath || '.',
      files,
      directories,
      symlinks,
      totalBytes,
      truncated
    };
  }

  private requirePermission(permission: Permission): void {
    if (!this.client.permissions.includes(permission)) {
      throw new WorkspaceError('permission_denied', `Missing required permission: ${permission}`);
    }
  }

  private isWorkspaceAuthorized(workspaceId: string): boolean {
    return this.client.workspaceIds.length === 0 || this.client.workspaceIds.includes(workspaceId);
  }

  private resolveWorkspace(workspaceId: string): WorkspaceDefinition {
    const workspace = this.registry.get(workspaceId);
    if (!workspace) {
      throw new WorkspaceError('workspace_not_found', 'Workspace not found');
    }
    if (!this.isWorkspaceAuthorized(workspaceId)) {
      throw new WorkspaceError('workspace_forbidden', 'Client is not authorized for this workspace');
    }
    return workspace;
  }

  private async resolveExistingPath(
    workspace: WorkspaceDefinition,
    relativePath: string
  ): Promise<{ absolutePath: string; relativePath: string }> {
    const normalized = normalizeRelativePath(relativePath);
    const candidate = resolve(workspace.rootPath, normalized);
    if (!isInside(workspace.rootPath, candidate)) {
      throw new WorkspaceError('path_escape', 'Path escapes the workspace root');
    }

    let canonical: string;
    try {
      canonical = await realpath(candidate);
    } catch (error) {
      if (isMissing(error)) {
        throw new WorkspaceError('path_not_found', 'Path does not exist');
      }
      throw error;
    }

    if (!isInside(workspace.rootPath, canonical)) {
      throw new WorkspaceError('path_escape', 'Path escapes the workspace root through a symlink');
    }

    return {
      absolutePath: canonical,
      relativePath: normalized
    };
  }

  private async resolveWritablePath(
    workspace: WorkspaceDefinition,
    relativePath: string
  ): Promise<{ absolutePath: string; relativePath: string }> {
    const normalized = normalizeRelativePath(relativePath);
    if (normalized.length === 0) {
      throw new WorkspaceError('path_invalid', 'A file path is required');
    }

    const candidate = resolve(workspace.rootPath, normalized);
    if (!isInside(workspace.rootPath, candidate)) {
      throw new WorkspaceError('path_escape', 'Path escapes the workspace root');
    }

    try {
      const existing = await lstat(candidate);
      if (existing.isSymbolicLink()) {
        throw new WorkspaceError('path_escape', 'Writing through symbolic links is not allowed');
      }
      if (!existing.isFile()) {
        throw new WorkspaceError('path_not_file', 'Requested path is not a regular file');
      }
      const canonical = await realpath(candidate);
      if (!isInside(workspace.rootPath, canonical)) {
        throw new WorkspaceError('path_escape', 'Path escapes the workspace root through a symlink');
      }
      return { absolutePath: canonical, relativePath: normalized };
    } catch (error) {
      if (error instanceof WorkspaceError) {
        throw error;
      }
      if (!isMissing(error)) {
        throw error;
      }
    }

    const parent = dirname(candidate);
    let canonicalParent: string;
    try {
      canonicalParent = await realpath(parent);
    } catch (error) {
      if (isMissing(error)) {
        throw new WorkspaceError('path_not_found', 'Parent directory does not exist');
      }
      throw error;
    }

    if (!isInside(workspace.rootPath, canonicalParent)) {
      throw new WorkspaceError('path_escape', 'Path escapes the workspace root through a symlink');
    }

    const parentStats = await stat(canonicalParent);
    if (!parentStats.isDirectory()) {
      throw new WorkspaceError('path_not_directory', 'Parent path is not a directory');
    }

    return {
      absolutePath: join(canonicalParent, basename(candidate)),
      relativePath: normalized
    };
  }

  private runGit(cwd: string, args: readonly string[]): Promise<{ output: string; truncated: boolean }> {
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn('git', args, {
        cwd,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      let stdout = '';
      let stderr = '';
      let truncated = false;
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
      }, 5000);
      timer.unref();

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < 256 * 1024) {
          stdout += chunk.toString('utf8');
        } else {
          truncated = true;
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 8192) {
          stderr += chunk.toString('utf8');
        }
      });

      child.once('error', (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        if (error.code === 'ENOENT') {
          rejectPromise(new WorkspaceError('git_unavailable', 'git is not installed'));
          return;
        }
        rejectPromise(new WorkspaceError('git_failed', 'git command failed'));
      });

      child.once('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          rejectPromise(new WorkspaceError('git_failed', stderr.trim() || 'git command failed'));
          return;
        }
        resolvePromise({ output: stdout, truncated });
      });
    });
  }
}
