import { randomBytes } from 'node:crypto';

/**
 * Lab-only in-memory store for two related learning surfaces:
 *
 * 1. Fingerprint lab: a page that reports what a browser exposes about itself.
 * 2. Phishing simulation: a generic login page that records *events only*
 *    (opened / clicked / submitted) plus field lengths. Credential values are
 *    never accepted or stored by design.
 *
 * Records are intentionally short-lived, client-scoped, and cleared on
 * restart. This module is separate from the seeker store so lab experiments
 * cannot mix with consent-based seeker links.
 */

export type LabTier = 'tier1' | 'tier2' | 'tier3';

export type LabJson =
  | string
  | number
  | boolean
  | null
  | LabJson[]
  | { [key: string]: LabJson };

export interface LabServerMeta {
  readonly ip: string | null;
  readonly userAgent: string | null;
  readonly acceptLanguage: string | null;
  readonly secChUa: string | null;
  readonly secChUaMobile: string | null;
  readonly secChUaPlatform: string | null;
  readonly referer: string | null;
  readonly capturedAt: string;
}

export interface LabFingerprintTiers {
  tier1: LabJson | null;
  tier2: LabJson | null;
  tier3: LabJson | null;
}

export interface LabFingerprintRecord {
  readonly token: string;
  readonly clientId: string;
  readonly label: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  openedAt: string | null;
  lastSeenAt: string;
  server: LabServerMeta | null;
  tiers: LabFingerprintTiers;
}

export type LabPhishTheme = 'dark' | 'light';

export interface LabPhishPageConfig {
  readonly brand: string;
  readonly headline: string;
  readonly subheadline: string;
  readonly emailLabel: string;
  readonly passwordLabel: string;
  readonly buttonLabel: string;
  readonly successHeadline: string;
  readonly successMessage: string;
  readonly accentColor: string;
  readonly theme: LabPhishTheme;
}

export type LabPhishEventType = 'opened' | 'clicked' | 'submitted';

export interface LabPhishInputSummary {
  readonly usernameLength: number | null;
  readonly passwordLength: number | null;
  readonly filledFields: readonly string[];
}

export interface LabPhishEvent {
  readonly type: LabPhishEventType;
  readonly at: string;
  readonly server: LabServerMeta | null;
  readonly device: LabJson | null;
  readonly input: LabPhishInputSummary | null;
}

export interface LabPhishRecord {
  readonly token: string;
  readonly clientId: string;
  readonly label: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly page: LabPhishPageConfig;
  lastSeenAt: string;
  events: LabPhishEvent[];
}

export interface CreateLabFingerprintOptions {
  readonly label?: string;
  readonly ttlMs?: number;
}

export interface CreateLabPhishOptions {
  readonly label?: string;
  readonly ttlMs?: number;
  readonly page?: Partial<LabPhishPageConfig>;
}

export class LabError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'LabError';
    this.code = code;
  }
}

export const DEFAULT_LAB_PHISH_PAGE: LabPhishPageConfig = {
  brand: 'Nexa Cloud',
  headline: 'Masuk ke akun',
  subheadline: 'Gunakan email dan kata sandi akun kamu untuk melanjutkan.',
  emailLabel: 'Email',
  passwordLabel: 'Kata sandi',
  buttonLabel: 'Masuk',
  successHeadline: 'Verifikasi berhasil',
  successMessage: 'Akun kamu berhasil diverifikasi. Kamu bisa menutup halaman ini.',
  accentColor: '#2563eb',
  theme: 'light'
};

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const MIN_TTL_MS = 60_000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MAX_EVENTS_PER_RECORD = 200;

function clampTtl(requested: number | undefined): number {
  const value = requested ?? DEFAULT_TTL_MS;
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Math.trunc(value)));
}

function fingerprintSnapshot(record: LabFingerprintRecord): LabFingerprintRecord {
  return structuredClone(record);
}

function phishSnapshot(record: LabPhishRecord): LabPhishRecord {
  return structuredClone(record);
}

export class LabStore {
  private readonly fingerprints = new Map<string, LabFingerprintRecord>();
  private readonly phish = new Map<string, LabPhishRecord>();

  constructor(private readonly maxRecords = 64) {}

  createFingerprint(clientId: string, options: CreateLabFingerprintOptions = {}): LabFingerprintRecord {
    this.prune();
    this.enforceCapacity(this.fingerprints);
    const now = Date.now();
    const token = randomBytes(18).toString('base64url');
    const record: LabFingerprintRecord = {
      token,
      clientId,
      label: options.label ?? null,
      createdAt: now,
      expiresAt: now + clampTtl(options.ttlMs),
      openedAt: null,
      lastSeenAt: new Date(now).toISOString(),
      server: null,
      tiers: { tier1: null, tier2: null, tier3: null }
    };
    this.fingerprints.set(token, record);
    return fingerprintSnapshot(record);
  }

  createPhish(clientId: string, options: CreateLabPhishOptions = {}): LabPhishRecord {
    this.prune();
    this.enforceCapacity(this.phish);
    const now = Date.now();
    const token = randomBytes(18).toString('base64url');
    const record: LabPhishRecord = {
      token,
      clientId,
      label: options.label ?? null,
      createdAt: now,
      expiresAt: now + clampTtl(options.ttlMs),
      page: { ...DEFAULT_LAB_PHISH_PAGE, ...(options.page ?? {}) },
      lastSeenAt: new Date(now).toISOString(),
      events: []
    };
    this.phish.set(token, record);
    return phishSnapshot(record);
  }

  getFingerprint(token: string): LabFingerprintRecord | null {
    const record = this.findFingerprint(token);
    return record ? fingerprintSnapshot(record) : null;
  }

  getFingerprintForClient(token: string, clientId: string): LabFingerprintRecord | null {
    const record = this.findFingerprint(token);
    return record && record.clientId === clientId ? fingerprintSnapshot(record) : null;
  }

  listFingerprints(clientId: string): readonly LabFingerprintRecord[] {
    this.prune();
    return Array.from(this.fingerprints.values())
      .filter((record) => record.clientId === clientId)
      .sort((left, right) => right.createdAt - left.createdAt)
      .map(fingerprintSnapshot);
  }

  recordFingerprint(
    token: string,
    tier: LabTier,
    data: LabJson,
    server: LabServerMeta
  ): LabFingerprintRecord {
    const record = this.findFingerprint(token);
    if (!record) {
      throw new LabError('lab_not_found', 'Lab fingerprint link not found or expired');
    }
    record.tiers[tier] = data;
    record.server = server;
    record.lastSeenAt = new Date().toISOString();
    if (!record.openedAt) {
      record.openedAt = record.lastSeenAt;
    }
    return fingerprintSnapshot(record);
  }

  getPhish(token: string): LabPhishRecord | null {
    const record = this.findPhish(token);
    return record ? phishSnapshot(record) : null;
  }

  getPhishForClient(token: string, clientId: string): LabPhishRecord | null {
    const record = this.findPhish(token);
    return record && record.clientId === clientId ? phishSnapshot(record) : null;
  }

  listPhish(clientId: string): readonly LabPhishRecord[] {
    this.prune();
    return Array.from(this.phish.values())
      .filter((record) => record.clientId === clientId)
      .sort((left, right) => right.createdAt - left.createdAt)
      .map(phishSnapshot);
  }

  recordPhishEvent(
    token: string,
    event: Omit<LabPhishEvent, 'at' | 'server'>,
    server: LabServerMeta
  ): LabPhishRecord {
    const record = this.findPhish(token);
    if (!record) {
      throw new LabError('lab_not_found', 'Lab phish link not found or expired');
    }
    const at = new Date().toISOString();
    record.events.push({ ...event, at, server });
    if (record.events.length > MAX_EVENTS_PER_RECORD) {
      record.events.splice(0, record.events.length - MAX_EVENTS_PER_RECORD);
    }
    record.lastSeenAt = at;
    return phishSnapshot(record);
  }

  close(): void {
    this.fingerprints.clear();
    this.phish.clear();
  }

  private enforceCapacity<T extends { createdAt: number; token: string }>(records: Map<string, T>): void {
    if (records.size < this.maxRecords) {
      return;
    }
    const oldest = Array.from(records.values()).sort((left, right) => left.createdAt - right.createdAt)[0];
    if (oldest) {
      records.delete(oldest.token);
    }
  }

  private findFingerprint(token: string): LabFingerprintRecord | null {
    if (!TOKEN_PATTERN.test(token)) return null;
    this.prune();
    return this.fingerprints.get(token) ?? null;
  }

  private findPhish(token: string): LabPhishRecord | null {
    if (!TOKEN_PATTERN.test(token)) return null;
    this.prune();
    return this.phish.get(token) ?? null;
  }

  private prune(): void {
    const now = Date.now();
    for (const [token, record] of this.fingerprints) {
      if (record.expiresAt <= now) this.fingerprints.delete(token);
    }
    for (const [token, record] of this.phish) {
      if (record.expiresAt <= now) this.phish.delete(token);
    }
  }
}
