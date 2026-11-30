import { basename, dirname, extname, join, relative } from 'node:path';
import type { AuthenticatedClient } from '../types/index.js';
import { WorkspaceError, WorkspaceService } from '../workspace/workspace-service.js';

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const MAX_FILES = 600;
const MAX_FILE_BYTES = 256 * 1024;

function stripJsonComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
}

interface PackageData {
  readonly name?: string;
  readonly version?: string;
  readonly type?: string;
  readonly scripts: Readonly<Record<string, string>>;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly devDependencies: Readonly<Record<string, string>>;
}

/**
 * Read-only project inspection built exclusively on workspace-safe paths.
 * Environment values are never returned: only key names and presence.
 */
export class ProjectInspector {
  constructor(
    private readonly workspaces: WorkspaceService,
    private readonly client: AuthenticatedClient
  ) {}

  private requirePermission(permission: 'project.inspect' | 'filesystem.read'): void {
    if (!this.client.permissions.includes(permission)) {
      throw new WorkspaceError('permission_denied', `Missing required permission: ${permission}`);
    }
  }

  private async readJson(workspace: string, path: string): Promise<Record<string, unknown>> {
    const absolute = await this.workspaces.resolveSafePath(workspace, path);
    const result = await this.workspaces.readTextFile(workspace, path, MAX_FILE_BYTES);
    void absolute;
    return JSON.parse(stripJsonComments(result.content)) as Record<string, unknown>;
  }

  private stringRecord(value: unknown): Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const output: Record<string, string> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === 'string') output[key] = entry;
    }
    return output;
  }

  async packageData(workspace: string): Promise<PackageData> {
    this.requirePermission('project.inspect');
    try {
      const parsed = await this.readJson(workspace, 'package.json');
      return {
        ...(typeof parsed.name === 'string' ? { name: parsed.name } : {}),
        ...(typeof parsed.version === 'string' ? { version: parsed.version } : {}),
        ...(typeof parsed.type === 'string' ? { type: parsed.type } : {}),
        scripts: this.stringRecord(parsed.scripts),
        dependencies: this.stringRecord(parsed.dependencies),
        devDependencies: this.stringRecord(parsed.devDependencies)
      };
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === 'path_not_found') {
        return { scripts: {}, dependencies: {}, devDependencies: {} };
      }
      throw error;
    }
  }

  async structure(workspace: string): Promise<{ workspace: string; files: string[]; truncated: boolean }> {
    this.requirePermission('project.inspect');
    const root = await this.workspaces.resolveSafePath(workspace, '');
    const files: string[] = [];
    let truncated = false;

    const walk = async (directory: string, depth: number): Promise<void> => {
      if (depth > 6 || files.length >= MAX_FILES) {
        truncated = true;
        return;
      }
      const listing = await this.workspaces.listFiles(
        workspace,
        relative(root, directory) || '',
        500
      );
      for (const entry of listing.entries) {
        if (entry.type === 'symlink' || entry.name === '.git' || entry.name === 'node_modules') continue;
        const rel = relative(root, join(directory, entry.name));
        if (entry.type === 'directory') {
          files.push(`${rel}/`);
          await walk(join(directory, entry.name), depth + 1);
        } else if (entry.type === 'file') {
          files.push(rel);
        }
        if (files.length >= MAX_FILES) {
          truncated = true;
          return;
        }
      }
      if (listing.truncated) truncated = true;
    };

    await walk(root, 0);
    return { workspace, files, truncated };
  }

  async dependencies(workspace: string): Promise<{
    workspace: string;
    runtime: readonly { name: string; range: string }[];
    development: readonly { name: string; range: string }[];
    total: number;
  }> {
    const pkg = await this.packageData(workspace);
    const runtime = Object.entries(pkg.dependencies).map(([name, range]) => ({ name, range }));
    const development = Object.entries(pkg.devDependencies).map(([name, range]) => ({ name, range }));
    return { workspace, runtime, development, total: runtime.length + development.length };
  }

  async tsconfig(workspace: string): Promise<{
    workspace: string;
    present: boolean;
    compilerOptions: Record<string, unknown>;
    extends?: string;
    include?: readonly string[];
    exclude?: readonly string[];
  }> {
    this.requirePermission('project.inspect');
    try {
      const parsed = await this.readJson(workspace, 'tsconfig.json');
      const options = parsed.compilerOptions;
      return {
        workspace,
        present: true,
        compilerOptions: options && typeof options === 'object' && !Array.isArray(options)
          ? (options as Record<string, unknown>)
          : {},
        ...(typeof parsed.extends === 'string' ? { extends: parsed.extends } : {}),
        ...(Array.isArray(parsed.include) ? { include: parsed.include.filter((v): v is string => typeof v === 'string') } : {}),
        ...(Array.isArray(parsed.exclude) ? { exclude: parsed.exclude.filter((v): v is string => typeof v === 'string') } : {})
      };
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === 'path_not_found') {
        return { workspace, present: false, compilerOptions: {} };
      }
      throw error;
    }
  }

  async environment(workspace: string): Promise<{
    workspace: string;
    files: readonly string[];
    keys: readonly { file: string; key: string; configured: boolean }[];
  }> {
    this.requirePermission('project.inspect');
    const root = await this.workspaces.resolveSafePath(workspace, '');
    const listing = await this.workspaces.listFiles(workspace, '', 200);
    const envFiles = listing.entries
      .filter((entry) => entry.type === 'file' && (entry.name === '.env' || entry.name.startsWith('.env.')))
      .map((entry) => entry.name);
    void root;

    const keys: { file: string; key: string; configured: boolean }[] = [];
    for (const file of envFiles) {
      try {
        const content = await this.workspaces.readTextFile(workspace, file, 64 * 1024);
        for (const line of content.content.split(/\r?\n/)) {
          const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
          if (!match?.[1]) continue;
          keys.push({ file, key: match[1], configured: (match[2] ?? '').trim().length > 0 });
        }
      } catch {
        // Unreadable env file is reported as present with no keys.
      }
    }
    return { workspace, files: envFiles, keys };
  }

  async importReferences(workspace: string): Promise<{
    workspace: string;
    scannedFiles: number;
    references: readonly { file: string; specifier: string; resolved: boolean }[];
    truncated: boolean;
  }> {
    this.requirePermission('project.inspect');
    const structure = await this.structure(workspace);
    const sources = structure.files.filter((file) => SOURCE_EXTENSIONS.has(extname(file)));
    const references: { file: string; specifier: string; resolved: boolean }[] = [];
    let scannedFiles = 0;
    let truncated = structure.truncated;

    for (const file of sources) {
      let content: string;
      try {
        content = (await this.workspaces.readTextFile(workspace, file, MAX_FILE_BYTES)).content;
      } catch {
        continue;
      }
      scannedFiles += 1;
      const importPattern = /(?:from\s+|import\s*\(|require\s*\()\s*['"]([^'"]+)['"]/g;
      for (const match of content.matchAll(importPattern)) {
        const specifier = match[1] ?? '';
        if (!specifier.startsWith('.')) continue;
        const target = join(dirname(file), specifier);
        let resolved = false;
        for (const extension of ['', '.ts', '.tsx', '.js', '.jsx', '/index.ts', '/index.js']) {
          try {
            await this.workspaces.fileMetadata(workspace, `${target}${extension}`);
            resolved = true;
            break;
          } catch {
            // Try the next candidate.
          }
        }
        references.push({ file, specifier, resolved });
        if (references.length >= 300) {
          truncated = true;
          break;
        }
      }
      if (truncated) break;
    }

    return { workspace, scannedFiles, references, truncated };
  }

  async buildConfig(workspace: string): Promise<{
    workspace: string;
    scripts: Readonly<Record<string, string>>;
    tsconfigPresent: boolean;
    configFiles: readonly string[];
  }> {
    const pkg = await this.packageData(workspace);
    const tsconfig = await this.tsconfig(workspace);
    const listing = await this.workspaces.listFiles(workspace, '', 200);
    const known = new Set([
      'vite.config.ts', 'vite.config.js', 'esbuild.config.js', 'webpack.config.js',
      'rollup.config.js', 'tsup.config.ts', 'jest.config.js', 'vitest.config.ts',
      'Dockerfile', 'Makefile', 'bunfig.toml'
    ]);
    return {
      workspace,
      scripts: pkg.scripts,
      tsconfigPresent: tsconfig.present,
      configFiles: listing.entries.filter((entry) => known.has(entry.name)).map((entry) => entry.name)
    };
  }

  async health(workspace: string): Promise<{
    workspace: string;
    name: string;
    hasPackage: boolean;
    scriptNames: readonly string[];
    dependencyCount: number;
    tsconfigPresent: boolean;
    envFiles: readonly string[];
    warnings: readonly string[];
  }> {
    const pkg = await this.packageData(workspace);
    const deps = await this.dependencies(workspace);
    const tsconfig = await this.tsconfig(workspace);
    const environment = await this.environment(workspace);
    const warnings: string[] = [];
    if (!pkg.name) warnings.push('package.json is missing or has no name');
    if (!Object.keys(pkg.scripts).includes('test')) warnings.push('No test script defined');
    if (!tsconfig.present) warnings.push('No tsconfig.json found');
    if (environment.files.length > 1) warnings.push('Multiple .env files present; verify precedence');

    return {
      workspace,
      name: basename(await this.workspaces.resolveSafePath(workspace, '')) || workspace,
      hasPackage: Boolean(pkg.name),
      scriptNames: Object.keys(pkg.scripts),
      dependencyCount: deps.total,
      tsconfigPresent: tsconfig.present,
      envFiles: environment.files,
      warnings
    };
  }
}
