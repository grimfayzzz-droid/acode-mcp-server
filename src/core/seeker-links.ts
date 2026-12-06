import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DEFAULT_SEEKER_SITE, type SeekerSiteConfig } from './seeker-site.js';

export interface SeekerLocation {
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyMeters: number | null;
  readonly altitudeMeters: number | null;
  readonly altitudeAccuracyMeters: number | null;
  readonly headingDegrees: number | null;
  readonly speedMps: number | null;
  readonly capturedAt: string;
  readonly source: 'browser-geolocation';
}

/**
 * Non-sensitive device summary sent by the browser only after the visitor
 * clicks the share button. No cookies, canvas fingerprints, or IP addresses.
 */
export interface SeekerDeviceInfo {
  readonly userAgent: string | null;
  readonly platform: string | null;
  readonly vendor: string | null;
  readonly language: string | null;
  readonly languages: readonly string[];
  readonly timezone: string | null;
  readonly screenWidth: number | null;
  readonly screenHeight: number | null;
  readonly screenAvailWidth: number | null;
  readonly screenAvailHeight: number | null;
  readonly innerWidth: number | null;
  readonly innerHeight: number | null;
  readonly pixelRatio: number | null;
  readonly screenOrientation: string | null;
  readonly colorDepth: number | null;
  readonly hardwareConcurrency: number | null;
  readonly deviceMemoryGb: number | null;
  readonly maxTouchPoints: number | null;
  readonly connectionType: string | null;
  readonly connectionDownlink: number | null;
  readonly connectionRtt: number | null;
  readonly saveData: boolean | null;
  readonly cookieEnabled: boolean | null;
  readonly online: boolean | null;
  readonly doNotTrack: string | null;
  readonly capturedAt: string;
}

export interface SeekerLinkRecord {
  readonly token: string;
  readonly clientId: string;
  readonly label: string | null;
  readonly pageTitle: string | null;
  readonly message: string | null;
  readonly buttonLabel: string | null;
  /** Capability secret for the web editor. Never returned on the public page. */
  readonly editKey: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  status: 'pending' | 'completed';
  location: SeekerLocation | null;
  site: SeekerSiteConfig | null;
  device: SeekerDeviceInfo | null;
}

export interface CreateSeekerLinkOptions {
  readonly label?: string;
  readonly pageTitle?: string;
  readonly message?: string;
  readonly buttonLabel?: string;
  readonly ttlMs?: number;
}

export interface CreateSeekerSiteOptions extends CreateSeekerLinkOptions {
  readonly site: SeekerSiteConfig;
}

export interface CreatedSeekerSite {
  readonly record: SeekerLinkRecord;
  readonly editKey: string;
}

export class SeekerLinkError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SeekerLinkError';
    this.code = code;
  }
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const MIN_TTL_MS = 60_000;
const MAX_TTL_MS = 3_600_000;
const MAX_SITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_SITE_TTL_MS = 24 * 60 * 60 * 1000;

function snapshot(record: SeekerLinkRecord): SeekerLinkRecord {
  return {
    ...record,
    ...(record.location ? { location: { ...record.location } } : {}),
    ...(record.device
      ? { device: { ...record.device, languages: [...record.device.languages] } }
      : {}),
    ...(record.site
      ? { site: { ...record.site, nav: record.site.nav.map((item) => ({ ...item })) } }
      : {})
  };
}

function safeEqual(left: string, right: string): boolean {
  const leftDigest = createHash('sha256').update(left, 'utf8').digest();
  const rightDigest = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function clampTtl(requested: number | undefined, fallback: number, maximum: number): number {
  const value = requested ?? fallback;
  return Math.min(maximum, Math.max(MIN_TTL_MS, Math.trunc(value)));
}

/**
 * In-memory capability links for consent-based location checks. The token is
 * the only credential needed by the browser; completion is single-use and the
 * owner client can read results through MCP tools.
 *
 * Site links additionally carry a separate edit key so a shared page cannot be
 * defaced by whoever receives the public link.
 */
export class SeekerLinkStore {
  private readonly records = new Map<string, SeekerLinkRecord>();

  constructor(
    private readonly maxRecords = 64,
    private readonly defaultTtlMs = 600_000
  ) {}

  create(clientId: string, options: CreateSeekerLinkOptions = {}): SeekerLinkRecord {
    return this.createInternal(clientId, options, null, null);
  }

  createSite(clientId: string, options: CreateSeekerSiteOptions): CreatedSeekerSite {
    const editKey = randomBytes(24).toString('base64url');
    const record = this.createInternal(
      clientId,
      options,
      options.site,
      editKey,
      clampTtl(options.ttlMs, DEFAULT_SITE_TTL_MS, MAX_SITE_TTL_MS)
    );
    return { record, editKey };
  }

  get(token: string): SeekerLinkRecord | null {
    const record = this.find(token);
    return record ? snapshot(record) : null;
  }

  getForClient(token: string, clientId: string): SeekerLinkRecord | null {
    const record = this.find(token);
    return record && record.clientId === clientId ? snapshot(record) : null;
  }

  getForEdit(token: string, editKey: string): SeekerLinkRecord | null {
    const record = this.find(token);
    if (!record || !record.editKey) return null;
    return safeEqual(record.editKey, editKey) ? snapshot(record) : null;
  }

  list(clientId: string): readonly SeekerLinkRecord[] {
    this.prune();
    return Array.from(this.records.values())
      .filter((record) => record.clientId === clientId)
      .sort((left, right) => right.createdAt - left.createdAt)
      .map(snapshot);
  }

  updateSite(token: string, editKey: string, site: SeekerSiteConfig): SeekerLinkRecord {
    const record = this.find(token);
    if (!record) {
      throw new SeekerLinkError('link_not_found', 'Seeker link not found or expired');
    }
    if (!record.editKey || !safeEqual(record.editKey, editKey)) {
      throw new SeekerLinkError('edit_forbidden', 'Edit key is invalid for this seeker link');
    }
    record.site = site;
    return snapshot(record);
  }

  updateSiteForClient(
    token: string,
    clientId: string,
    site: SeekerSiteConfig
  ): { record: SeekerLinkRecord; editKey: string } | null {
    const record = this.find(token);
    if (!record || record.clientId !== clientId || !record.editKey) return null;
    record.site = site;
    return { record: snapshot(record), editKey: record.editKey };
  }

  recordDevice(token: string, device: SeekerDeviceInfo): SeekerLinkRecord {
    const record = this.find(token);
    if (!record) {
      throw new SeekerLinkError('link_not_found', 'Seeker link not found or expired');
    }
    record.device = { ...device, languages: [...device.languages] };
    return snapshot(record);
  }

  complete(token: string, location: SeekerLocation): SeekerLinkRecord {
    const record = this.find(token);
    if (!record) {
      throw new SeekerLinkError('link_not_found', 'Seeker link not found or expired');
    }
    if (record.status === 'completed') {
      throw new SeekerLinkError('link_already_completed', 'This seeker link has already been used');
    }
    record.status = 'completed';
    record.location = { ...location };
    return snapshot(record);
  }

  close(): void {
    this.records.clear();
  }

  private createInternal(
    clientId: string,
    options: CreateSeekerLinkOptions,
    site: SeekerSiteConfig | null,
    editKey: string | null,
    ttlOverride?: number
  ): SeekerLinkRecord {
    this.prune();
    if (this.records.size >= this.maxRecords) {
      const oldest = Array.from(this.records.values()).sort((left, right) => left.createdAt - right.createdAt)[0];
      if (oldest) this.records.delete(oldest.token);
    }

    const token = randomBytes(18).toString('base64url');
    const now = Date.now();
    const ttlMs = ttlOverride ?? clampTtl(options.ttlMs, this.defaultTtlMs, MAX_TTL_MS);
    const record: SeekerLinkRecord = {
      token,
      clientId,
      label: options.label ?? null,
      pageTitle: options.pageTitle ?? null,
      message: options.message ?? null,
      buttonLabel: options.buttonLabel ?? null,
      editKey,
      createdAt: now,
      expiresAt: now + ttlMs,
      status: 'pending',
      location: null,
      site: site ? { ...DEFAULT_SEEKER_SITE, ...site } : null,
      device: null
    };
    this.records.set(token, record);
    return snapshot(record);
  }

  private find(token: string): SeekerLinkRecord | null {
    if (!TOKEN_PATTERN.test(token)) return null;
    this.prune();
    return this.records.get(token) ?? null;
  }

  private prune(): void {
    const now = Date.now();
    for (const [token, record] of this.records) {
      if (record.expiresAt <= now) this.records.delete(token);
    }
  }
}
