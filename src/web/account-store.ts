import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, isAbsolute, resolve } from 'node:path';

export type WebAccountSource = 'generated' | 'provided' | 'profile';

export interface StoredWebAccount {
  readonly id: string;
  readonly target: string;
  readonly username: string;
  readonly password: string;
  readonly displayName?: string;
  readonly source: WebAccountSource;
  readonly createdAt: string;
  lastLoginAt?: string;
}

export interface StoredWebAccountSummary {
  readonly id: string;
  readonly target: string;
  readonly username: string;
  readonly displayName?: string;
  readonly source: WebAccountSource;
  readonly createdAt: string;
  readonly lastLoginAt?: string;
}

interface AccountsFile {
  readonly version: 1;
  readonly accounts: StoredWebAccount[];
}

export function resolveAccountsFile(configuredPath?: string): string {
  const value = configuredPath?.trim() || '.mcp-accounts.json';
  return isAbsolute(value) ? value : resolve(process.cwd(), value);
}

function toSummary(account: StoredWebAccount): StoredWebAccountSummary {
  return {
    id: account.id,
    target: account.target,
    username: account.username,
    ...(account.displayName ? { displayName: account.displayName } : {}),
    source: account.source,
    createdAt: account.createdAt,
    ...(account.lastLoginAt ? { lastLoginAt: account.lastLoginAt } : {})
  };
}

/**
 * Local, permission-restricted store for test accounts created by web_register.
 *
 * The file contains passwords so that web_login can reuse an account later, and
 * is therefore written with mode 0600. It is never returned by a tool: tools
 * only expose the summary shape above.
 */
export class WebAccountStore {
  private loaded = false;
  private accounts: StoredWebAccount[] = [];

  constructor(readonly filePath: string) {}

  list(targetId?: string): StoredWebAccountSummary[] {
    return this.load()
      .filter((account) => targetId === undefined || account.target === targetId)
      .map(toSummary)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  find(accountId: string): StoredWebAccount | undefined {
    return this.load().find((account) => account.id === accountId);
  }

  latest(targetId: string): StoredWebAccount | undefined {
    return this.load()
      .filter((account) => account.target === targetId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
  }

  countCreatedSince(targetId: string, sinceMs: number): number {
    const since = new Date(sinceMs).toISOString();
    return this.load().filter(
      (account) => account.target === targetId && account.createdAt >= since
    ).length;
  }

  add(input: Omit<StoredWebAccount, 'id' | 'createdAt'>): StoredWebAccount {
    const accounts = this.load();
    const account: StoredWebAccount = {
      ...input,
      id: `${input.target}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      createdAt: new Date().toISOString()
    };
    this.accounts = [...accounts, account];
    this.persist();
    return account;
  }

  markLogin(accountId: string): void {
    const accounts = this.load();
    const index = accounts.findIndex((account) => account.id === accountId);
    if (index === -1) {
      return;
    }
    const updated = { ...accounts[index]!, lastLoginAt: new Date().toISOString() };
    const next = [...accounts];
    next[index] = updated;
    this.accounts = next;
    this.persist();
  }

  remove(accountId: string): boolean {
    const accounts = this.load();
    const next = accounts.filter((account) => account.id !== accountId);
    if (next.length === accounts.length) {
      return false;
    }
    this.accounts = next;
    this.persist();
    return true;
  }

  private load(): StoredWebAccount[] {
    if (this.loaded) {
      return this.accounts;
    }
    this.loaded = true;

    if (!existsSync(this.filePath)) {
      this.accounts = [];
      return this.accounts;
    }

    const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<AccountsFile>;
    if (!Array.isArray(parsed.accounts)) {
      throw new Error('Accounts file has an unexpected shape');
    }

    this.accounts = parsed.accounts.filter(
      (account): account is StoredWebAccount =>
        Boolean(
          account &&
            typeof account.id === 'string' &&
            typeof account.target === 'string' &&
            typeof account.username === 'string' &&
            typeof account.password === 'string' &&
            typeof account.createdAt === 'string'
        )
    );
    return this.accounts;
  }

  private persist(): void {
    const directory = dirname(this.filePath);
    mkdirSync(directory, { recursive: true });
    const temporaryPath = `${this.filePath}.${process.pid}.tmp`;
    const payload: AccountsFile = { version: 1, accounts: this.accounts };
    writeFileSync(temporaryPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    });
    chmodSync(temporaryPath, 0o600);
    renameSync(temporaryPath, this.filePath);
    chmodSync(this.filePath, 0o600);
  }
}
