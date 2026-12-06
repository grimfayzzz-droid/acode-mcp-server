import { lookup as dnsLookup } from 'node:dns';
import { isIP } from 'node:net';
import type { WebTargetConfig } from '../types/index.js';

export class DestinationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'DestinationError';
    this.code = code;
  }
}

export interface DestinationPolicyOptions {
  /** Exact public hostnames allowed in addition to authorized web targets. */
  readonly allowedHosts?: readonly string[];
  /** Configured authorized targets; their hosts are implicitly allowed. */
  readonly webTargets?: readonly WebTargetConfig[];
  /** Explicit opt-in for loopback/private destinations (trusted local testing only). */
  readonly allowPrivateNetwork?: boolean;
  readonly maxRedirects?: number;
}

function normalizedHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

/** Conservative private/reserved address detection without external packages. */
export function isPrivateAddress(address: string): boolean {
  const ipVersion = isIP(address);
  if (ipVersion === 4) {
    const parts = address.split('.').map((part) => Number(part));
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      return true;
    }
    const [a = 0, b = 0] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    // Documentation/test ranges are not legitimate public destinations.
    if ((a === 192 && b === 0 && parts[2] === 2) || (a === 198 && b === 51 && parts[2] === 100) || (a === 203 && b === 0 && parts[2] === 113)) {
      return true;
    }
    return false;
  }

  if (ipVersion === 6) {
    const lower = address.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped?.[1]) {
      return isPrivateAddress(mapped[1]);
    }
    const firstGroup = Number.parseInt(lower.split(':')[0] || '0', 16);
    if (Number.isFinite(firstGroup)) {
      // fc00::/7 unique local; fe80::/10 link local.
      if ((firstGroup & 0xfe00) === 0xfc00 || (firstGroup & 0xffc0) === 0xfe80) return true;
    }
    if (lower.startsWith('2001:db8:') || lower.startsWith('2001:0:')) return true;
    return false;
  }

  return true;
}

/** Rejects hostnames that are obviously local/metadata endpoints before DNS. */
export function isForbiddenHostname(hostname: string): boolean {
  const host = normalizedHost(hostname);
  if (host.length === 0 || host.length > 253) return true;
  if (/[^a-z0-9.-]/.test(host)) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (host === 'metadata.google.internal' || host === 'metadata' || host === 'instance-data') {
    return true;
  }
  if (isIP(host) !== 0) {
    return isPrivateAddress(host);
  }
  return false;
}

/**
 * Destination validation and safe DNS resolution shared by web diagnostics and
 * security assessments. Only explicitly authorized public hosts can be used.
 */
/** Fixed public read-only services used by dedicated tools. */
export const TRUSTED_SERVICE_HOSTS: ReadonlySet<string> = new Set([
  'api.osv.dev',
  'api.geoapify.com'
]);

export class DestinationPolicy {
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly allowPrivateNetwork: boolean;
  private readonly maxRedirects: number;

  constructor(options: DestinationPolicyOptions = {}) {
    const hosts = new Set<string>();
    for (const host of options.allowedHosts ?? []) {
      const normalized = normalizedHost(host);
      if (normalized.length > 0 && !isForbiddenHostname(normalized)) {
        hosts.add(normalized);
      }
    }
    for (const target of options.webTargets ?? []) {
      try {
        hosts.add(normalizedHost(new URL(target.baseUrl).hostname));
      } catch {
        // Invalid configured targets are ignored; config validation reports them.
      }
      for (const host of target.allowedHosts) {
        const normalized = normalizedHost(host);
        if (normalized.length > 0 && !isForbiddenHostname(normalized)) {
          hosts.add(normalized);
        }
      }
    }
    this.allowedHosts = hosts;
    this.allowPrivateNetwork = options.allowPrivateNetwork === true;
    this.maxRedirects = Math.min(5, Math.max(0, options.maxRedirects ?? 3));
  }

  get authorizedHosts(): readonly string[] {
    return Array.from(this.allowedHosts).sort();
  }

  isHostAllowed(hostname: string): boolean {
    const host = normalizedHost(hostname);
    if (TRUSTED_SERVICE_HOSTS.has(host)) {
      return true;
    }
    if (isForbiddenHostname(host)) {
      return this.allowPrivateNetwork && isIP(host) !== 0;
    }
    return this.allowedHosts.has(host);
  }

  /** Validates an absolute URL and returns a normalized URL object. */
  assertUrl(rawUrl: string): URL {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new DestinationError('invalid_url', 'A valid absolute URL is required');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new DestinationError('invalid_scheme', 'Only http and https destinations are supported');
    }
    if (url.username || url.password) {
      throw new DestinationError('credentials_in_url', 'Credentials in URLs are not allowed');
    }
    if (!this.isHostAllowed(url.hostname)) {
      throw new DestinationError('host_not_allowed', `Destination host is not authorized: ${url.hostname}`);
    }
    if (!this.allowPrivateNetwork && isIP(url.hostname) !== 0 && isPrivateAddress(url.hostname)) {
      throw new DestinationError('private_network_blocked', 'Private or reserved network destinations are blocked');
    }
    return url;
  }

  get redirectLimit(): number {
    return this.maxRedirects;
  }

  /** Resolves a hostname and rejects any private/resolved address (DNS rebinding defense). */
  lookup: (
    hostname: string,
    options: unknown,
    callback: (error: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void
  ) => void = (hostname, options, callback) => {
    const wantsAll = typeof options === 'object' && options !== null && (options as { all?: boolean }).all === true;
    dnsLookup(hostname, { all: true }, (error, addresses) => {
      if (error) {
        callback(error, wantsAll ? [] : '0.0.0.0');
        return;
      }
      if (!Array.isArray(addresses) || addresses.length === 0) {
        callback(new Error('No DNS addresses'), wantsAll ? [] : '0.0.0.0');
        return;
      }
      if (this.allowPrivateNetwork !== true) {
        for (const entry of addresses) {
          if (isPrivateAddress(entry.address)) {
            callback(
              new Error('Destination resolves to a private or reserved address'),
              wantsAll ? [] : '0.0.0.0'
            );
            return;
          }
        }
      }
      if (wantsAll) {
        callback(null, addresses);
        return;
      }
      const first = addresses[0];
      if (!first) {
        callback(new Error('No DNS addresses'), '0.0.0.0');
        return;
      }
      callback(null, first.address, first.family);
    });
  };
}
