import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { READ_ONLY_PERMISSIONS, type AuthenticatedClient } from '../src/types/index.js';
import { WorkspaceError, WorkspaceRegistry, WorkspaceService } from '../src/workspace/workspace-service.js';
import { createWorkspaceFixture, type WorkspaceFixture } from './support.js';

const reader: AuthenticatedClient = {
  id: 'reader',
  permissions: READ_ONLY_PERMISSIONS,
  workspaceIds: ['alpha']
};

const writer: AuthenticatedClient = {
  id: 'writer',
  permissions: [...READ_ONLY_PERMISSIONS, 'filesystem.write'],
  workspaceIds: ['alpha']
};

const globalReader: AuthenticatedClient = {
  id: 'global-reader',
  permissions: READ_ONLY_PERMISSIONS,
  workspaceIds: []
};

describe('Workspace service authorization and path safety', () => {
  let fixture: WorkspaceFixture;
  let registry: WorkspaceRegistry;

  beforeAll(() => {
    fixture = createWorkspaceFixture([]);
    symlinkSync(fixture.outside, join(fixture.alpha, 'link-out'), 'dir');
    symlinkSync(join(fixture.outside, 'outside.txt'), join(fixture.alpha, 'file-link'), 'file');
    registry = new WorkspaceRegistry([
      { id: 'alpha', path: fixture.alpha },
      { id: 'beta', path: fixture.beta }
    ]);
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it('reads and lists only authorized workspaces', async () => {
    const service = new WorkspaceService(registry, reader);

    const readme = await service.readTextFile('alpha', 'README.md');
    expect(readme.content).toContain('hello workspace');

    const listing = await service.listFiles('alpha');
    expect(listing.entries.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(['README.md', 'app.ts'])
    );

    await expect(service.readTextFile('beta', 'secret.txt')).rejects.toMatchObject({
      code: 'workspace_forbidden'
    });
    await expect(service.listFiles('missing')).rejects.toMatchObject({
      code: 'workspace_not_found'
    });

    expect(service.listAuthorizedWorkspaces().map((workspace) => workspace.id)).toEqual(['alpha']);
  });

  it('lists every workspace when the client is not restricted', () => {
    const service = new WorkspaceService(registry, globalReader);
    expect(service.listAuthorizedWorkspaces().map((workspace) => workspace.id).sort()).toEqual([
      'alpha',
      'beta'
    ]);
  });

  it('rejects absolute paths, traversal, and missing paths', async () => {
    const service = new WorkspaceService(registry, reader);

    await expect(service.readTextFile('alpha', '../beta/secret.txt')).rejects.toMatchObject({
      code: 'path_escape'
    });
    await expect(service.readTextFile('alpha', '/etc/passwd')).rejects.toMatchObject({
      code: 'path_escape'
    });
    await expect(service.readTextFile('alpha', 'does-not-exist.txt')).rejects.toMatchObject({
      code: 'path_not_found'
    });
  });

  it('rejects reads that escape the workspace through symlinks', async () => {
    const service = new WorkspaceService(registry, reader);

    await expect(service.readTextFile('alpha', 'file-link')).rejects.toMatchObject({
      code: 'path_escape'
    });
    await expect(service.readTextFile('alpha', 'link-out/outside.txt')).rejects.toMatchObject({
      code: 'path_escape'
    });
  });

  it('enforces the filesystem.write permission', async () => {
    const service = new WorkspaceService(registry, reader);
    await expect(service.writeTextFile('alpha', 'nope.txt', 'x')).rejects.toMatchObject({
      code: 'permission_denied'
    });
  });

  it('writes inside an authorized workspace but refuses symlink escapes', async () => {
    const service = new WorkspaceService(registry, writer);

    const result = await service.writeTextFile('alpha', 'written.txt', 'hello write');
    expect(result.path).toBe('written.txt');
    expect(result.bytes).toBe(Buffer.byteLength('hello write', 'utf8'));

    const readBack = await service.readTextFile('alpha', 'written.txt');
    expect(readBack.content).toBe('hello write');

    await expect(service.writeTextFile('alpha', 'file-link', 'escape')).rejects.toMatchObject({
      code: 'path_escape'
    });
    await expect(service.writeTextFile('alpha', 'link-out/new.txt', 'escape')).rejects.toMatchObject({
      code: 'path_escape'
    });
    await expect(service.writeTextFile('alpha', '../beta/new.txt', 'escape')).rejects.toMatchObject({
      code: 'path_escape'
    });
  });

  it('searches only within the authorized workspace', async () => {
    const service = new WorkspaceService(registry, reader);

    const result = await service.searchFiles('alpha', 'searchable');
    expect(result.matches.length).toBeGreaterThan(0);
    expect(result.matches.every((match) => !match.path.includes('secret'))).toBe(true);

    await expect(service.searchFiles('beta', 'secret')).rejects.toMatchObject({
      code: 'workspace_forbidden'
    });
  });

  it('inspects project metadata', async () => {
    const service = new WorkspaceService(registry, reader);
    const inspection = await service.inspectProject('alpha');
    expect(inspection.workspace).toBe('alpha');
    expect(inspection.topLevel.map((entry) => entry.name)).toContain('README.md');
  });

  it('refuses to use the filesystem root as a workspace', () => {
    expect(() => new WorkspaceRegistry([{ id: 'root', path: '/' }])).toThrowError(WorkspaceError);
  });
});
