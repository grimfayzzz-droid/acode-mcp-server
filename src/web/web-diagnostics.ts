import { connect as netConnect } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as tlsConnect, type PeerCertificate } from 'node:tls';
import { resolve4, resolve6, resolveMx, resolveNs, resolveTxt, lookup as dnsLookup } from 'node:dns/promises';
import { DestinationError, DestinationPolicy, isPrivateAddress } from './destination.js';

const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const SAFE_HEADERS = new Set([
  'accept', 'accept-language', 'user-agent', 'content-type', 'cache-control', 'origin', 'referer', 'x-requested-with'
]);

export interface HttpObservation {
  readonly url: string;
  readonly method: string;
  readonly status: number | null;
  readonly statusText?: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly bodyBytes: number;
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly redirectLocation?: string;
}

export interface RedirectHop {
  readonly from: string;
  readonly to: string;
  readonly status: number;
}

export interface FetchResult {
  readonly observation: HttpObservation;
  readonly finalUrl: string;
  readonly redirects: readonly RedirectHop[];
}

export class WebDiagnosticsError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'WebDiagnosticsError';
    this.code = code;
  }
}

function normalizeHeaders(raw: Record<string, string>): Record<string, string> {
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = key.toLowerCase();
    if (!SAFE_HEADERS.has(name)) {
      throw new WebDiagnosticsError('header_not_allowed', `Header is not allowed: ${name}`);
    }
    if (typeof value !== 'string' || value.length > 500 || /[\r\n\u0000-\u001f]/.test(value)) {
      throw new WebDiagnosticsError('invalid_header', 'Header value is invalid');
    }
    output[name] = value;
  }
  return output;
}

/**
 * All web checking primitives. Destination validation is applied before a
 * request and again to every redirect target; DNS resolution rejects private
 * addresses to prevent DNS rebinding/SSRF.
 */
export class WebDiagnostics {
  constructor(private readonly policy: DestinationPolicy) {}

  assertTarget(rawUrl: string): URL {
    try {
      return this.policy.assertUrl(rawUrl);
    } catch (error) {
      if (error instanceof DestinationError) {
        throw new WebDiagnosticsError(error.code, error.message);
      }
      throw error;
    }
  }

  async requestOnce(
    rawUrl: string,
    method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' = 'GET',
    headers: Record<string, string> = {},
    body?: string,
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<HttpObservation> {
    const url = this.assertTarget(rawUrl);
    if (body !== undefined && Buffer.byteLength(body, 'utf8') > 64 * 1024) {
      throw new WebDiagnosticsError('body_too_large', 'Request body exceeds 64 KiB');
    }

    const startedAt = Date.now();
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const safeHeaders = normalizeHeaders(headers);

    return await new Promise<HttpObservation>((resolvePromise, rejectPromise) => {
      let settled = false;
      const finish = (error?: Error, observation?: HttpObservation): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) rejectPromise(error);
        else if (observation) resolvePromise(observation);
      };

      const req = transport(
        url,
        {
          method,
          headers: {
            'user-agent': 'acode-cyber-command-center/1.0',
            accept: '*/*',
            ...safeHeaders,
            ...(body !== undefined ? { 'content-length': String(Buffer.byteLength(body, 'utf8')) } : {})
          },
          lookup: this.policy.lookup as never,
          timeout: Math.min(Math.max(timeoutMs, 1000), 30_000)
        },
        (response) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          let truncated = false;
          response.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes <= MAX_BODY_BYTES) chunks.push(chunk);
            else truncated = true;
          });
          response.on('end', () => {
            const headerMap: Record<string, string> = {};
            for (const [key, value] of Object.entries(response.headers)) {
              if (typeof value === 'string') headerMap[key] = value;
              else if (Array.isArray(value)) headerMap[key] = value.join(', ');
            }
            finish(undefined, {
              url: url.toString(),
              method,
              status: response.statusCode ?? null,
              ...(response.statusMessage ? { statusText: response.statusMessage } : {}),
              headers: headerMap,
              body: Buffer.concat(chunks).toString('utf8'),
              bodyBytes: bytes,
              truncated,
              durationMs: Date.now() - startedAt,
              ...(response.headers.location ? { redirectLocation: String(response.headers.location) } : {})
            });
          });
          response.on('error', (error) => finish(error));
        }
      );

      const timer = setTimeout(() => {
        req.destroy(new WebDiagnosticsError('timeout', `Request exceeded ${timeoutMs}ms`));
      }, Math.min(Math.max(timeoutMs, 1000), 30_000));
      timer.unref();

      req.once('timeout', () => {
        req.destroy(new WebDiagnosticsError('timeout', `Request exceeded ${timeoutMs}ms`));
      });
      req.once('error', (error) => {
        if (error instanceof WebDiagnosticsError) {
          finish(error);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        finish(new WebDiagnosticsError('request_failed', message.slice(0, 200)));
      });
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  async fetch(
    rawUrl: string,
    options: {
      method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';
      headers?: Record<string, string>;
      body?: string;
      maxRedirects?: number;
      timeoutMs?: number;
    } = {}
  ): Promise<FetchResult> {
    let current = rawUrl;
    const redirects: RedirectHop[] = [];
    const limit = Math.min(this.policy.redirectLimit, options.maxRedirects ?? this.policy.redirectLimit);

    for (let hop = 0; hop <= limit; hop += 1) {
      const observation = await this.requestOnce(
        current,
        options.method ?? 'GET',
        options.headers ?? {},
        options.body,
        options.timeoutMs ?? DEFAULT_TIMEOUT_MS
      );
      const status = observation.status ?? 0;
      if (observation.redirectLocation && status >= 300 && status < 400) {
        // Validate the redirect target before following it (no unvalidated hops).
        const next = new URL(observation.redirectLocation, current);
        this.assertTarget(next.toString());
        if (hop === limit) {
          return { observation, finalUrl: current, redirects };
        }
        redirects.push({ from: current, to: next.toString(), status });
        current = next.toString();
        continue;
      }
      return { observation, finalUrl: current, redirects };
    }
    throw new WebDiagnosticsError('too_many_redirects', 'Redirect limit reached');
  }

  async dns(host: string): Promise<{
    host: string;
    a: readonly string[];
    aaaa: readonly string[];
    mx: readonly { exchange: string; priority: number }[];
    ns: readonly string[];
    txt: readonly string[];
  }> {
    const normalized = host.toLowerCase().replace(/^https?:\/\//, '').split('/')[0] ?? '';
    if (this.policy.isHostAllowed(normalized) === false) {
      throw new WebDiagnosticsError('host_not_allowed', `Host is not authorized: ${normalized}`);
    }
    const safeResolve = async <T>(fn: () => Promise<T>): Promise<T[]> => {
      try {
        return [await fn()];
      } catch {
        return [];
      }
    };
    const aResults = await safeResolve(() => resolve4(normalized));
    const aaaaResults = await safeResolve(() => resolve6(normalized));
    const a = aResults.flat().filter((address) => !isPrivateAddress(address));
    const aaaa = aaaaResults.flat().filter((address) => !isPrivateAddress(address));

    return {
      host: normalized,
      a,
      aaaa,
      mx: (await safeResolve(() => resolveMx(normalized))).flat().map((entry) => ({ exchange: entry.exchange, priority: entry.priority })),
      ns: (await safeResolve(() => resolveNs(normalized))).flat(),
      txt: (await safeResolve(() => resolveTxt(normalized))).flat().map((parts) => parts.join(''))
    };
  }

  async tls(hostInput: string): Promise<{
    host: string;
    port: number;
    authorized: boolean;
    protocol?: string;
    subject?: string;
    issuer?: string;
    validFrom?: string;
    validTo?: string;
    fingerprint?: string;
    error?: string;
  }> {
    const raw = hostInput.toLowerCase().replace(/^https?:\/\//, '').split('/')[0] ?? '';
    const host = raw.split(':')[0] ?? '';
    const port = Number(raw.split(':')[1] ?? '443');
    if (!this.policy.isHostAllowed(host)) {
      throw new WebDiagnosticsError('host_not_allowed', `Host is not authorized: ${host}`);
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new WebDiagnosticsError('invalid_port', 'Invalid port');
    }

    return await new Promise((resolvePromise) => {
      const socket = tlsConnect(
        {
          host,
          port,
          servername: host,
          rejectUnauthorized: false,
          lookup: this.policy.lookup as never,
          timeout: DEFAULT_TIMEOUT_MS
        },
        () => {
          const certificate: PeerCertificate = socket.getPeerCertificate();
          const protocol = socket.getProtocol();
          const result = {
            host,
            port,
            authorized: socket.authorized === true,
            ...(protocol ? { protocol } : {}),
            ...(certificate.subject ? { subject: JSON.stringify(certificate.subject) } : {}),
            ...(certificate.issuer ? { issuer: JSON.stringify(certificate.issuer) } : {}),
            ...(certificate.valid_from ? { validFrom: certificate.valid_from } : {}),
            ...(certificate.valid_to ? { validTo: certificate.valid_to } : {}),
            ...(certificate.fingerprint ? { fingerprint: certificate.fingerprint } : {})
          };
          socket.end();
          resolvePromise(result);
        }
      );
      socket.once('timeout', () => {
        socket.destroy();
        resolvePromise({ host, port, authorized: false, error: 'TLS handshake timed out' });
      });
      socket.once('error', (error) => {
        resolvePromise({ host, port, authorized: false, error: error.message.slice(0, 200) });
      });
    });
  }

  async tcpConnect(host: string, port: number, timeoutMs = 5000): Promise<{
    host: string;
    port: number;
    connected: boolean;
    durationMs: number;
    error?: string;
  }> {
    const normalized = host.toLowerCase();
    if (!this.policy.isHostAllowed(normalized)) {
      throw new WebDiagnosticsError('host_not_allowed', `Host is not authorized: ${normalized}`);
    }
    const startedAt = Date.now();
    return await new Promise((resolvePromise) => {
      const socket = netConnect({ host: normalized, port, lookup: this.policy.lookup as never });
      const finish = (connected: boolean, error?: string): void => {
        socket.destroy();
        resolvePromise({
          host: normalized,
          port,
          connected,
          durationMs: Date.now() - startedAt,
          ...(error ? { error: error.slice(0, 200) } : {})
        });
      };
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false, 'Connection timed out'));
      socket.once('error', (error) => finish(false, error.message));
    });
  }

  async resolveIps(host: string): Promise<readonly string[]> {
    const normalized = host.toLowerCase();
    if (!this.policy.isHostAllowed(normalized)) {
      throw new WebDiagnosticsError('host_not_allowed', `Host is not authorized: ${normalized}`);
    }
    const addresses = await dnsLookup(normalized, { all: true });
    const publicAddresses = addresses.map((entry) => entry.address).filter((address) => !isPrivateAddress(address));
    if (publicAddresses.length === 0) {
      throw new WebDiagnosticsError('private_network_blocked', 'Host resolves only to private or reserved addresses');
    }
    return publicAddresses;
  }
}
