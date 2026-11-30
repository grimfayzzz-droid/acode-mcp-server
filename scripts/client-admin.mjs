#!/usr/bin/env node
/**
 * Client administration helper for the Acode MCP Server.
 *
 * Manages the JSON clients file used by the Hybrid Multi-Client foundation.
 * Only SHA-256 token hashes are persisted; the raw token is printed once at
 * creation/rotation time so it can be handed to a client.
 *
 * Usage:
 *   node scripts/client-admin.mjs list
 *   node scripts/client-admin.mjs add <id> [--name "Label"] [--permissions a,b] [--workspaces x,y]
 *   node scripts/client-admin.mjs update <id> [--name "Label"] [--permissions a,b] [--workspaces x,y]
 *   node scripts/client-admin.mjs rotate <id>
 *   node scripts/client-admin.mjs revoke <id>
 *   node scripts/client-admin.mjs remove <id>
 *
 * Common flag:
 *   --file <path>   Clients file (default: MCP_CLIENTS_FILE or ./.mcp-clients.json)
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const PERMISSIONS = [
  'filesystem.read',
  'filesystem.search',
  'filesystem.write',
  'project.inspect',
  'git.read',
  'git.write',
  'database.inspect',
  'web.inspect',
  'web.session',
  'web.register',
  'web.diagnostics',
  'security.assess',
  'pentest.self',
  'terminal.execute',
  'system.inspect'
];
const READ_ONLY_PERMISSIONS = ['filesystem.read', 'filesystem.search', 'project.inspect'];
const CLIENT_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

function fail(message) {
  process.stderr.write(`client-admin: ${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith('--')) {
      const name = arg.slice(2);
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        fail(`flag --${name} requires a value`);
      }
      flags[name] = value;
      index += 1;
    } else {
      positional.push(arg);
    }
  }

  return { positional, flags };
}

function resolveClientsFile(flags) {
  const configured = flags.file ?? process.env.MCP_CLIENTS_FILE ?? './.mcp-clients.json';
  return resolve(process.cwd(), configured);
}

function loadClientsFile(filePath) {
  if (!existsSync(filePath)) {
    return { version: 1, clients: [] };
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    fail(`clients file is not valid JSON: ${filePath}`);
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.clients)) {
    fail(`clients file has an unexpected shape: ${filePath}`);
  }

  return { version: 1, clients: parsed.clients };
}

function saveClientsFile(filePath, data) {
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

function hashToken(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function parseList(value, fallback) {
  if (value === undefined) {
    return [...fallback];
  }
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function validateId(id) {
  if (!CLIENT_ID_PATTERN.test(id)) {
    fail(`invalid client id "${id}" (allowed: letters, numbers, ".", "_", "-")`);
  }
}

function findClient(data, id) {
  return data.clients.find((client) => client.id === id);
}

function commandList(data, filePath) {
  if (data.clients.length === 0) {
    process.stdout.write(`No clients defined in ${filePath}\n`);
    return;
  }

  process.stdout.write(`Clients in ${filePath}:\n`);
  for (const client of data.clients) {
    const permissions = Array.isArray(client.permissions) ? client.permissions.join(',') : '';
    const workspaces = Array.isArray(client.workspaces) && client.workspaces.length > 0
      ? client.workspaces.join(',')
      : '(all)';
    const status = client.revoked ? 'revoked' : 'active';
    process.stdout.write(
      `  - ${client.id} [${status}] name=${client.name ?? '-'} permissions=${permissions} workspaces=${workspaces}\n`
    );
  }
}

function commandAdd(data, flags, id) {
  validateId(id);
  if (findClient(data, id)) {
    fail(`client "${id}" already exists; use rotate or remove first`);
  }

  const permissions = parseList(flags.permissions, READ_ONLY_PERMISSIONS);
  for (const permission of permissions) {
    if (!PERMISSIONS.includes(permission)) {
      fail(`unknown permission "${permission}"`);
    }
  }
  const workspaces = parseList(flags.workspaces, []);

  const token = randomBytes(32).toString('hex');
  data.clients.push({
    id,
    ...(flags.name ? { name: flags.name } : {}),
    tokenHash: hashToken(token),
    permissions,
    workspaces,
    revoked: false
  });

  return { token, summary: `Added client "${id}"` };
}

function commandUpdate(data, flags, id) {
  const client = findClient(data, id);
  if (!client) {
    fail(`client "${id}" not found`);
  }

  if (flags.name !== undefined) {
    client.name = flags.name;
  }
  if (flags.permissions !== undefined) {
    const permissions = parseList(flags.permissions, []);
    for (const permission of permissions) {
      if (!PERMISSIONS.includes(permission)) {
        fail(`unknown permission "${permission}"`);
      }
    }
    client.permissions = permissions;
  }
  if (flags.workspaces !== undefined) {
    client.workspaces = parseList(flags.workspaces, []);
  }

  return { summary: `Updated client "${id}"` };
}

function commandRotate(data, id) {
  const client = findClient(data, id);
  if (!client) {
    fail(`client "${id}" not found`);
  }

  const token = randomBytes(32).toString('hex');
  client.tokenHash = hashToken(token);
  client.revoked = false;

  return { token, summary: `Rotated token for client "${id}"` };
}

function commandRevoke(data, id) {
  const client = findClient(data, id);
  if (!client) {
    fail(`client "${id}" not found`);
  }
  client.revoked = true;
  return { summary: `Revoked client "${id}"` };
}

function commandRemove(data, id) {
  const index = data.clients.findIndex((client) => client.id === id);
  if (index === -1) {
    fail(`client "${id}" not found`);
  }
  data.clients.splice(index, 1);
  return { summary: `Removed client "${id}"` };
}

function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0];

  if (!command) {
    fail('expected a command: list | add | update | rotate | revoke | remove');
  }

  const filePath = resolveClientsFile(flags);
  const data = loadClientsFile(filePath);

  let result;

  switch (command) {
    case 'list':
      commandList(data, filePath);
      return;
    case 'add': {
      const id = positional[1];
      if (!id) fail('add requires a client id');
      result = commandAdd(data, flags, id);
      break;
    }
    case 'update': {
      const id = positional[1];
      if (!id) fail('update requires a client id');
      result = commandUpdate(data, flags, id);
      break;
    }
    case 'rotate': {
      const id = positional[1];
      if (!id) fail('rotate requires a client id');
      result = commandRotate(data, id);
      break;
    }
    case 'revoke': {
      const id = positional[1];
      if (!id) fail('revoke requires a client id');
      result = commandRevoke(data, id);
      break;
    }
    case 'remove': {
      const id = positional[1];
      if (!id) fail('remove requires a client id');
      result = commandRemove(data, id);
      break;
    }
    default:
      fail(`unknown command "${command}"`);
  }

  saveClientsFile(filePath, data);
  process.stdout.write(`${result.summary} in ${filePath}\n`);
  if (result.token) {
    process.stdout.write(`Token (store securely, shown once): ${result.token}\n`);
  }
}

main();
