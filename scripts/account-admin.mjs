#!/usr/bin/env node
/**
 * Local account helper for the Acode MCP Server.
 *
 * Inspects the .mcp-accounts.json file written by the web_register tool.
 * The file contains test passwords, so it is created with mode 0600 and this
 * helper never prints a password unless you explicitly run `show`.
 *
 * Usage:
 *   node scripts/account-admin.mjs list [--target <id>]
 *   node scripts/account-admin.mjs show <accountId|latest> [--target <id>]
 *   node scripts/account-admin.mjs remove <accountId>
 *
 * Common flag:
 *   --file <path>   Accounts file (default: MCP_ACCOUNTS_FILE or ./.mcp-accounts.json)
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs';
import { dirname, resolve } from 'node:path';

function fail(message) {
  process.stderr.write(`account-admin: ${message}\n`);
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

function resolveAccountsFile(flags) {
  const configured = flags.file ?? process.env.MCP_ACCOUNTS_FILE ?? './.mcp-accounts.json';
  return resolve(process.cwd(), configured);
}

function loadAccountsFile(filePath) {
  if (!existsSync(filePath)) {
    return { version: 1, accounts: [] };
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    fail(`accounts file is not valid JSON: ${filePath}`);
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.accounts)) {
    fail(`accounts file has an unexpected shape: ${filePath}`);
  }

  return { version: 1, accounts: parsed.accounts };
}

function saveAccountsFile(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  });
  chmodSync(temporaryPath, 0o600);
  renameSync(temporaryPath, filePath);
  chmodSync(filePath, 0o600);
}

function sortNewestFirst(accounts) {
  return [...accounts].sort((left, right) =>
    String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? ''))
  );
}

function findAccount(accounts, reference, target) {
  if (reference === 'latest') {
    return sortNewestFirst(accounts).find(
      (account) => target === undefined || account.target === target
    );
  }
  return accounts.find((account) => account.id === reference);
}

function commandList(data, filePath, target) {
  const accounts = sortNewestFirst(data.accounts).filter(
    (account) => target === undefined || account.target === target
  );

  if (accounts.length === 0) {
    process.stdout.write(`No stored accounts in ${filePath}\n`);
    return;
  }

  process.stdout.write(`Accounts in ${filePath}:\n`);
  for (const account of accounts) {
    const displayName = account.displayName ? ` displayName="${account.displayName}"` : '';
    const lastLogin = account.lastLoginAt ? ` lastLoginAt=${account.lastLoginAt}` : '';
    process.stdout.write(
      `  - ${account.id} target=${account.target} source=${account.source} ` +
        `username=${account.username}${displayName} createdAt=${account.createdAt}${lastLogin}\n`
    );
  }
}

function commandShow(data, reference, target) {
  const account = findAccount(data.accounts, reference, target);
  if (!account) {
    fail(`account "${reference}" not found`);
  }

  process.stdout.write(`id:          ${account.id}\n`);
  process.stdout.write(`target:      ${account.target}\n`);
  process.stdout.write(`source:      ${account.source}\n`);
  process.stdout.write(`username:    ${account.username}\n`);
  if (account.displayName) {
    process.stdout.write(`displayName: ${account.displayName}\n`);
  }
  process.stdout.write(`password:    ${account.password}\n`);
  process.stdout.write(`createdAt:   ${account.createdAt}\n`);
  if (account.lastLoginAt) {
    process.stdout.write(`lastLoginAt: ${account.lastLoginAt}\n`);
  }
}

function commandRemove(data, filePath, accountId) {
  const index = data.accounts.findIndex((account) => account.id === accountId);
  if (index === -1) {
    fail(`account "${accountId}" not found`);
  }
  data.accounts.splice(index, 1);
  saveAccountsFile(filePath, data);
  process.stdout.write(`Removed account "${accountId}"\n`);
}

function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0];

  if (!command) {
    fail('expected a command: list | show | remove');
  }

  const filePath = resolveAccountsFile(flags);
  const data = loadAccountsFile(filePath);

  switch (command) {
    case 'list':
      commandList(data, filePath, flags.target);
      return;
    case 'show': {
      const reference = positional[1];
      if (!reference) fail('show requires an account id or "latest"');
      commandShow(data, reference, flags.target);
      return;
    }
    case 'remove': {
      const accountId = positional[1];
      if (!accountId) fail('remove requires an account id');
      commandRemove(data, filePath, accountId);
      return;
    }
    default:
      fail(`unknown command "${command}" (expected list | show | remove)`);
  }
}

main();
