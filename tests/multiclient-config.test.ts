import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EnvValidationError, parseEnv } from '../src/config/env.js';
import { SERVICE_VERSION } from '../src/config/version.js';
import { hashToken } from '../src/auth/tokens.js';
import { READ_ONLY_PERMISSIONS } from '../src/types/index.js';
import { createWorkspaceFixture, type WorkspaceFixture } from './support.js';

const LEGACY_TOKEN = '9f8e7d6c5b4a392817263544536271809f8e7d6c5b4a39281726354453627180';
const FILE_TOKEN = 'file-client-token-0123456789abcdef0123456789abcdef0123456789ab';

describe('Multi-client environment configuration', () => {
  let fixture: WorkspaceFixture;

  beforeAll(() => {
    fixture = createWorkspaceFixture([]);
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it('reports the service version from package.json', () => {
    const packageJson = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    ) as { version: string };
    expect(SERVICE_VERSION).toBe(packageJson.version);
    expect(
      parseEnv({ MCP_BEARER_TOKEN: LEGACY_TOKEN }).serviceVersion
    ).toBe(packageJson.version);
  });

  it('loads clients from a clients file with read-only defaults', () => {
    const clientsFile = join(fixture.root, 'clients-default.json');
    writeFileSync(
      clientsFile,
      JSON.stringify({
        version: 1,
        clients: [{ id: 'from-file', tokenHash: hashToken(FILE_TOKEN) }]
      }),
      { encoding: 'utf8', mode: 0o600 }
    );

    const config = parseEnv({
      NODE_ENV: 'test',
      MCP_CLIENTS_FILE: clientsFile,
      MCP_WORKSPACE_ROOTS: `alpha=${fixture.alpha}`
    });

    expect(config.clients).toHaveLength(1);
    const client = config.clients[0]!;
    expect(client.id).toBe('from-file');
    expect(client.permissions).toEqual([...READ_ONLY_PERMISSIONS]);
    expect(client.workspaceIds).toEqual([]);
    expect(client.revoked).toBe(false);
  });

  it('maps a legacy bearer token to a read-only client', () => {
    const config = parseEnv({
      NODE_ENV: 'test',
      MCP_BEARER_TOKEN: LEGACY_TOKEN,
      MCP_WORKSPACE_ROOTS: `alpha=${fixture.alpha}`
    });

    expect(config.clients).toHaveLength(1);
    expect(config.clients[0]!.id).toBe('codex-cli');
    expect(config.clients[0]!.permissions).toEqual([...READ_ONLY_PERMISSIONS]);
  });

  it('rejects a legacy client id that collides with the clients file', () => {
    const clientsFile = join(fixture.root, 'clients-collision.json');
    writeFileSync(
      clientsFile,
      JSON.stringify({
        version: 1,
        clients: [{ id: 'codex-cli', tokenHash: hashToken(FILE_TOKEN) }]
      }),
      { encoding: 'utf8', mode: 0o600 }
    );

    expect(() =>
      parseEnv({
        NODE_ENV: 'test',
        MCP_BEARER_TOKEN: LEGACY_TOKEN,
        MCP_CLIENTS_FILE: clientsFile,
        MCP_WORKSPACE_ROOTS: `alpha=${fixture.alpha}`
      })
    ).toThrow(EnvValidationError);
  });

  it('rejects duplicate token hashes and unknown workspaces in the clients file', () => {
    const duplicateHashFile = join(fixture.root, 'clients-duplicate.json');
    writeFileSync(
      duplicateHashFile,
      JSON.stringify({
        version: 1,
        clients: [
          { id: 'one', tokenHash: hashToken(FILE_TOKEN) },
          { id: 'two', tokenHash: hashToken(FILE_TOKEN) }
        ]
      }),
      { encoding: 'utf8', mode: 0o600 }
    );

    expect(() =>
      parseEnv({
        NODE_ENV: 'test',
        MCP_CLIENTS_FILE: duplicateHashFile,
        MCP_WORKSPACE_ROOTS: `alpha=${fixture.alpha}`
      })
    ).toThrow(EnvValidationError);

    const unknownWorkspaceFile = join(fixture.root, 'clients-unknown-workspace.json');
    writeFileSync(
      unknownWorkspaceFile,
      JSON.stringify({
        version: 1,
        clients: [{ id: 'one', tokenHash: hashToken(FILE_TOKEN), workspaces: ['ghost'] }]
      }),
      { encoding: 'utf8', mode: 0o600 }
    );

    expect(() =>
      parseEnv({
        NODE_ENV: 'test',
        MCP_CLIENTS_FILE: unknownWorkspaceFile,
        MCP_WORKSPACE_ROOTS: `alpha=${fixture.alpha}`
      })
    ).toThrow(EnvValidationError);
  });

  it('defaults a single unnamed workspace root and refuses the filesystem root', () => {
    const config = parseEnv({
      NODE_ENV: 'test',
      MCP_BEARER_TOKEN: LEGACY_TOKEN,
      MCP_WORKSPACE_ROOTS: fixture.alpha
    });
    expect(config.workspaces).toEqual([{ id: 'default', path: realpathSync(fixture.alpha) }]);

    expect(() =>
      parseEnv({
        NODE_ENV: 'test',
        MCP_BEARER_TOKEN: LEGACY_TOKEN,
        MCP_WORKSPACE_ROOTS: '/'
      })
    ).toThrow(EnvValidationError);
  });
});
