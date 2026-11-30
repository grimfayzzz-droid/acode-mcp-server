import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type {
  WebCredentials,
  WebLoginConfig,
  WebRegistrationConfig,
  WebRegistrationProfile,
  WebTargetConfig
} from '../types/index.js';
import {
  resolveAccountsFile,
  WebAccountStore,
  type StoredWebAccount,
  type StoredWebAccountSummary
} from './account-store.js';

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_PREVIEW_BYTES = 8 * 1024;
const MAX_COOKIES_PER_TARGET = 50;
const SESSION_TTL_MS = 30 * 60_000;
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 10 * 60_000;
const MAX_EXPOSURE_PATHS = 32;
const EXPOSURE_BASELINE_PATH = '/.well-known/acode-mcp-probe-does-not-exist-9f2c1a';
const ACCOUNT_DAILY_WINDOW_MS = 24 * 60 * 60_000;
const USER_AGENT = 'acode-mcp-security-check/0.1 (authorized-assessment; non-destructive)';

export type WebToolErrorCode =
  | 'target_not_found'
  | 'permission_denied'
  | 'invalid_path'
  | 'host_not_allowed'
  | 'private_network_blocked'
  | 'rate_limited'
  | 'login_rate_limited'
  | 'registration_rate_limited'
  | 'registration_limit_reached'
  | 'registration_not_configured'
  | 'registration_input_invalid'
  | 'profile_not_found'
  | 'account_not_found'
  | 'invalid_redirect'
  | 'request_failed'
  | 'login_not_configured'
  | 'credentials_missing'
  | 'csrf_token_missing'
  | 'not_authenticated'
  | 'exposure_not_configured';

export class WebToolError extends Error {
  constructor(
    readonly code: WebToolErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'WebToolError';
  }
}

export interface WebResponseSnapshot {
  readonly status: number;
  readonly finalUrl: string;
  readonly redirects: readonly string[];
  readonly headers: Readonly<Record<string, string>>;
  readonly setCookies: readonly string[];
  readonly body: Buffer;
  readonly bodyTruncated: boolean;
  readonly method: string;
}

export interface TargetSummary {
  readonly id: string;
  readonly name?: string;
  readonly host: string;
  readonly https: boolean;
  readonly loginEnabled: boolean;
  readonly registrationEnabled: boolean;
  readonly exposureChecks: number;
  readonly maxRequestsPerMinute: number;
}

export interface ProbeResult {
  readonly target: string;
  readonly path: string;
  readonly method: string;
  readonly status: number;
  readonly finalUrl: string;
  readonly redirects: readonly string[];
  readonly contentType: string;
  readonly bodyBytes: number;
  readonly bodyTruncated: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly preview?: string;
  readonly previewTruncated: boolean;
}

export interface LoginResult {
  readonly target: string;
  readonly loginPath: string;
  readonly status: number;
  readonly success: boolean;
  readonly redirects: readonly string[];
  readonly cookiesReceived: number;
  readonly cookieNames: readonly string[];
  readonly sessionSaved: boolean;
  readonly authMode: 'cookie' | 'bearer' | 'none';
  readonly bearerTokenSaved: boolean;
  readonly accountId?: string;
  readonly note?: string;
}

export interface RegistrationInput {
  readonly profile?: string;
  readonly username?: string;
  readonly password?: string;
  readonly displayName?: string;
}

export interface RegistrationResult {
  readonly target: string;
  readonly registrationPath: string;
  readonly status: number;
  readonly success: boolean;
  readonly redirects: readonly string[];
  readonly cookiesReceived: number;
  readonly sessionSaved: boolean;
  readonly authMode: 'cookie' | 'bearer' | 'none';
  readonly bearerTokenSaved: boolean;
  readonly credentialsSaved: boolean;
  readonly accountId?: string;
  readonly username?: string;
  readonly displayName?: string;
  readonly accountSource?: 'generated' | 'provided' | 'profile';
  readonly note?: string;
}

export interface AccountListResult {
  readonly target: string;
  readonly accounts: readonly StoredWebAccountSummary[];
}

export interface AuthenticatedFetchResult extends ProbeResult {
  readonly authenticated: true;
}

export interface ExposureFinding {
  readonly path: string;
  readonly status: number;
  readonly contentType: string;
  readonly bodyBytes: number;
  readonly exposed: boolean;
  readonly ambiguous: boolean;
  readonly severity: 'high' | 'medium' | 'low' | 'info';
  readonly redirects?: readonly string[];
  readonly error?: string;
  readonly note?: string;
}

export interface ExposureReport {
  readonly target: string;
  readonly configured: boolean;
  readonly baselineStatus?: number;
  readonly results: readonly ExposureFinding[];
  readonly truncated: boolean;
}

export interface TlsCertificateInfo {
  readonly subject: string;
  readonly issuer: string;
  readonly validFrom: string;
  readonly validTo: string;
  readonly daysRemaining: number;
  readonly fingerprint256: string;
  readonly serialNumber: string;
  readonly subjectAltName: string;
}

export interface TlsInfo {
  readonly checked: boolean;
  readonly supported: boolean;
  readonly trusted: boolean;
  readonly protocol?: string;
  readonly cipher?: string;
  readonly errorCode?: string;
  readonly certificate?: TlsCertificateInfo;
  readonly reason?: string;
}

export interface SecurityReportResult {
  readonly target: string;
  readonly path: string;
  readonly status: number;
  readonly finalUrl: string;
  readonly isHttps: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly setCookies: readonly string[];
  readonly tls: TlsInfo;
}

interface WebSession {
  readonly cookies: Map<string, string>;
  bearerToken?: string;
  updatedAt: number;
}

interface SlidingWindow {
  readonly events: number[];
}

function normalizeHost(rawHost: string): string {
  return rawHost.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
}

/**
 * Blocks loopback, link-local, CGNAT, and RFC1918 destinations unless the
 * target explicitly opts into private network access (e.g. a LAN staging box).
 */
export function isPrivateIpAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) {
    return false;
  }

  if (family === 6) {
    const value = ip.toLowerCase();
    if (value === '::1' || value === '::') {
      return true;
    }
    if (value.startsWith('fe80') || value.startsWith('fc') || value.startsWith('fd')) {
      return true;
    }
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
    return mapped?.[1] ? isPrivateIpAddress(mapped[1]) : false;
  }

  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }

  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function sanitizeUrl(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

function headersToObject(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of headers.entries()) {
    if (name.toLowerCase() === 'set-cookie') {
      continue;
    }
    result[name.toLowerCase()] = value;
  }
  return result;
}

function isTextualContentType(contentType: string): boolean {
  const normalized = contentType.toLowerCase();
  return (
    normalized.startsWith('text/') ||
    normalized.includes('json') ||
    normalized.includes('xml') ||
    normalized.includes('javascript') ||
    normalized.includes('x-www-form-urlencoded')
  );
}

function decodePreview(body: Buffer): { preview?: string; previewTruncated: boolean } {
  if (body.length === 0) {
    return { preview: '', previewTruncated: false };
  }
  const slice = body.subarray(0, MAX_PREVIEW_BYTES);
  const preview = new TextDecoder('utf-8', { fatal: false }).decode(slice);
  return {
    preview,
    previewTruncated: body.length > MAX_PREVIEW_BYTES
  };
}

function parseCookiePair(rawCookie: string): [string, string] | null {
  const pair = (rawCookie.split(';', 1)[0] ?? '').trim();
  const separator = pair.indexOf('=');
  if (separator <= 0) {
    return null;
  }
  const name = pair.slice(0, separator).trim();
  const value = pair.slice(separator + 1).trim();
  if (name.length === 0 || /[\s;,]/.test(name) || value.length > 4096) {
    return null;
  }
  return [name, value];
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function readBoundedBody(response: Response): Promise<{ body: Buffer; truncated: boolean }> {
  if (!response.body) {
    return { body: Buffer.alloc(0), truncated: false };
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (!value) {
      continue;
    }
    if (total + value.byteLength > MAX_BODY_BYTES) {
      chunks.push(Buffer.from(value.subarray(0, MAX_BODY_BYTES - total)));
      total = MAX_BODY_BYTES;
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(Buffer.from(value));
    total += value.byteLength;
  }

  return { body: Buffer.concat(chunks), truncated };
}

interface RequestOptions {
  readonly method?: 'GET' | 'HEAD' | 'POST';
  readonly body?: string;
  readonly contentType?: string;
  readonly useSession?: boolean;
  readonly storeCookies?: boolean;
  readonly followRedirects?: boolean;
}

export interface WebSecurityServiceOptions {
  readonly accountStore?: WebAccountStore;
  readonly accountsFile?: string;
}

/**
 * Shared, guard-railed HTTP client for the web assessment tools.
 *
 * Safety properties:
 * - only hosts from the target allowlist are contacted (never arbitrary hosts);
 * - private/loopback destinations require an explicit opt-in per target;
 * - GET/HEAD are the only general methods; POST is used solely for the
 *   configured login and registration endpoints;
 * - bounded redirects, response size, timeout, and request rate;
 * - credentials are read from configuration/registration only, never logged or
 *   returned by a tool.
 */
export class WebSecurityService {
  private readonly targets = new Map<string, WebTargetConfig>();
  private readonly sessions = new Map<string, WebSession>();
  private readonly rateWindows = new Map<string, SlidingWindow>();
  private readonly loginWindows = new Map<string, SlidingWindow>();
  private readonly registrationWindows = new Map<string, SlidingWindow>();
  private readonly dnsCache = new Map<string, { expiresAt: number; addresses: string[] }>();
  private readonly accountStore: WebAccountStore;

  constructor(targets: readonly WebTargetConfig[], options: WebSecurityServiceOptions = {}) {
    for (const target of targets) {
      this.targets.set(target.id, target);
    }
    this.accountStore =
      options.accountStore ?? new WebAccountStore(resolveAccountsFile(options.accountsFile));
  }

  listTargets(): readonly TargetSummary[] {
    return Array.from(this.targets.values())
      .map((target) => {
        const url = new URL(target.baseUrl);
        return {
          id: target.id,
          ...(target.name ? { name: target.name } : {}),
          host: normalizeHost(url.hostname),
          https: url.protocol === 'https:',
          loginEnabled: Boolean(target.login && target.credentials),
          registrationEnabled: Boolean(target.registration),
          exposureChecks: Math.min(target.exposurePaths.length, MAX_EXPOSURE_PATHS),
          maxRequestsPerMinute: target.maxRequestsPerMinute
        };
      })
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  get targetCount(): number {
    return this.targets.size;
  }

  getTarget(targetId: string): WebTargetConfig {
    const target = this.targets.get(targetId);
    if (!target) {
      throw new WebToolError('target_not_found', 'Web target not found');
    }
    return target;
  }

  sessionStatus(
    clientId: string,
    targetId: string
  ): { authenticated: boolean; cookieCount: number; tokenBased: boolean } {
    const session = this.getSession(clientId, targetId);
    const tokenBased = Boolean(session?.bearerToken);
    return {
      authenticated: Boolean(session && (session.cookies.size > 0 || tokenBased)),
      cookieCount: session?.cookies.size ?? 0,
      tokenBased
    };
  }

  async probe(clientId: string, targetId: string, requestPath = '/'): Promise<ProbeResult> {
    const target = this.getTarget(targetId);
    const url = this.buildUrl(target, requestPath);
    this.consumeRate(target, clientId, targetId);

    const snapshot = await this.execute(target, clientId, url, { method: 'GET', followRedirects: true });
    const contentType = snapshot.headers['content-type'] ?? '';
    const { preview, previewTruncated } = isTextualContentType(contentType)
      ? decodePreview(snapshot.body)
      : { preview: undefined, previewTruncated: snapshot.bodyTruncated };

    return {
      target: target.id,
      path: requestPath,
      method: snapshot.method,
      status: snapshot.status,
      finalUrl: snapshot.finalUrl,
      redirects: snapshot.redirects,
      contentType,
      bodyBytes: snapshot.body.length,
      bodyTruncated: snapshot.bodyTruncated,
      headers: snapshot.headers,
      ...(preview !== undefined ? { preview } : {}),
      previewTruncated
    };
  }

  async securityReport(
    clientId: string,
    targetId: string,
    requestPath = '/'
  ): Promise<SecurityReportResult> {
    const target = this.getTarget(targetId);
    const url = this.buildUrl(target, requestPath);
    this.consumeRate(target, clientId, targetId);

    const snapshot = await this.execute(target, clientId, url, {
      method: 'GET',
      followRedirects: true
    });
    const tls = await this.inspectTls(targetId);

    return {
      target: target.id,
      path: requestPath,
      status: snapshot.status,
      finalUrl: snapshot.finalUrl,
      isHttps: new URL(snapshot.finalUrl).protocol === 'https:',
      headers: snapshot.headers,
      setCookies: snapshot.setCookies,
      tls
    };
  }

  async authenticatedFetch(
    clientId: string,
    targetId: string,
    requestPath: string
  ): Promise<AuthenticatedFetchResult> {
    const target = this.getTarget(targetId);
    const session = this.getSession(clientId, targetId);
    if (!session || (session.cookies.size === 0 && !session.bearerToken)) {
      throw new WebToolError('not_authenticated', 'No stored session for this target; call web_login first');
    }

    const url = this.buildUrl(target, requestPath);
    this.consumeRate(target, clientId, targetId);

    const snapshot = await this.execute(target, clientId, url, {
      method: 'GET',
      useSession: true,
      storeCookies: true,
      followRedirects: true
    });

    const contentType = snapshot.headers['content-type'] ?? '';
    const { preview, previewTruncated } = isTextualContentType(contentType)
      ? decodePreview(snapshot.body)
      : { preview: undefined, previewTruncated: snapshot.bodyTruncated };

    return {
      target: target.id,
      path: requestPath,
      method: snapshot.method,
      status: snapshot.status,
      finalUrl: snapshot.finalUrl,
      redirects: snapshot.redirects,
      contentType,
      bodyBytes: snapshot.body.length,
      bodyTruncated: snapshot.bodyTruncated,
      headers: snapshot.headers,
      ...(preview !== undefined ? { preview } : {}),
      previewTruncated,
      authenticated: true
    };
  }

  async login(
    clientId: string,
    targetId: string,
    options: { account?: string } = {}
  ): Promise<LoginResult> {
    const target = this.getTarget(targetId);
    const login = target.login;

    if (!login) {
      throw new WebToolError('login_not_configured', 'This target has no login configuration');
    }

    let credentials: WebCredentials | undefined = target.credentials;
    let account: StoredWebAccount | undefined;

    if (options.account) {
      account =
        options.account === 'latest'
          ? this.accountStore.latest(targetId)
          : this.accountStore.find(options.account);
      if (!account || account.target !== targetId) {
        throw new WebToolError(
          'account_not_found',
          'Stored account not found for this target; call web_accounts to list ids'
        );
      }
      credentials = { username: account.username, password: account.password };
    }

    if (!credentials) {
      throw new WebToolError('credentials_missing', 'This target has no stored credentials');
    }

    const result = await this.performLogin(clientId, target, login, credentials);
    if (result.success && account) {
      this.accountStore.markLogin(account.id);
      return { ...result, accountId: account.id };
    }
    return result;
  }

  /**
   * Creates exactly one account through the configured registration endpoint.
   * Credentials are stored in a local 0600 file and are never returned.
   */
  async register(
    clientId: string,
    targetId: string,
    input: RegistrationInput = {}
  ): Promise<RegistrationResult> {
    const target = this.getTarget(targetId);
    const registration = target.registration;
    if (!registration) {
      throw new WebToolError(
        'registration_not_configured',
        'This target has no registration configuration'
      );
    }

    this.consumeRegistrationAttempt(target, clientId);

    const createdToday = this.accountStore.countCreatedSince(
      target.id,
      Date.now() - ACCOUNT_DAILY_WINDOW_MS
    );
    if (createdToday >= registration.maxAccountsPerDay) {
      throw new WebToolError(
        'registration_limit_reached',
        `Daily account limit of ${registration.maxAccountsPerDay} reached for this target`
      );
    }

    const identity = resolveRegistrationIdentity(target, registration, input);
    const url = this.buildUrl(target, registration.path);
    const { body, contentType } = buildRegistrationBody(registration, identity);
    this.consumeRate(target, clientId, targetId);

    const snapshot = await this.execute(target, clientId, url, {
      method: 'POST',
      body,
      contentType,
      storeCookies: true,
      followRedirects: true
    });

    const bodyText = snapshot.body.toString('utf8');
    const success = isAuthSuccess(registration, snapshot.status, bodyText);
    const token = success ? extractBearerToken(registration, bodyText) : undefined;
    if (token) {
      this.storeBearerToken(clientId, target.id, token);
    }

    if (!success) {
      // A rejected registration must not leave a previous session usable.
      this.sessions.delete(`${clientId}:${targetId}`);
      return {
        target: target.id,
        registrationPath: registration.path,
        status: snapshot.status,
        success: false,
        redirects: snapshot.redirects,
        cookiesReceived: 0,
        sessionSaved: false,
        authMode: 'none',
        bearerTokenSaved: false,
        credentialsSaved: false,
        note: 'Registration was rejected by the target; the account was not stored.'
      };
    }

    let autoLoginNote: string | undefined;
    let sessionSaved = this.hasSession(clientId, targetId);

    if (!sessionSaved && registration.autoLogin && target.login) {
      try {
        const loginResult = await this.performLogin(
          clientId,
          target,
          target.login,
          identity.credentials
        );
        sessionSaved = loginResult.sessionSaved;
      } catch (error) {
        autoLoginNote =
          error instanceof WebToolError
            ? `Account created, but auto-login failed (${error.code}).`
            : 'Account created, but auto-login failed.';
      }
    }

    const account = this.accountStore.add({
      target: target.id,
      username: identity.credentials.username,
      password: identity.credentials.password,
      ...(identity.displayName ? { displayName: identity.displayName } : {}),
      source: identity.source
    });

    const session = this.getSession(clientId, targetId);
    const bearerTokenSaved = Boolean(session?.bearerToken);
    const authMode: RegistrationResult['authMode'] = bearerTokenSaved
      ? 'bearer'
      : session && session.cookies.size > 0
        ? 'cookie'
        : 'none';
    const note = sessionSaved
      ? autoLoginNote
      : `Account created and saved locally. Call web_login with account "${account.id}" to start a session.`;

    return {
      target: target.id,
      registrationPath: registration.path,
      status: snapshot.status,
      success: true,
      redirects: snapshot.redirects,
      cookiesReceived: session?.cookies.size ?? 0,
      sessionSaved,
      authMode,
      bearerTokenSaved,
      credentialsSaved: true,
      accountId: account.id,
      username: account.username,
      ...(account.displayName ? { displayName: account.displayName } : {}),
      accountSource: account.source,
      ...(note ? { note } : {})
    };
  }

  listAccounts(targetId?: string): readonly StoredWebAccountSummary[] {
    if (targetId) {
      this.getTarget(targetId);
    }
    return this.accountStore.list(targetId);
  }

  private async performLogin(
    clientId: string,
    target: WebTargetConfig,
    login: WebLoginConfig,
    credentials: WebCredentials
  ): Promise<LoginResult> {
    this.consumeLoginAttempt(target, clientId);

    const targetId = target.id;
    const url = this.buildUrl(target, login.path);
    let dynamicFields: Record<string, string> = {};

    if (login.csrf) {
      const csrfUrl = this.buildUrl(target, login.csrf.sourcePath ?? login.path);
      this.consumeRate(target, clientId, targetId);
      const page = await this.execute(target, clientId, csrfUrl, {
        method: 'GET',
        storeCookies: true,
        followRedirects: true
      });
      const token = extractFormToken(page.body.toString('utf8'), login.csrf.tokenField);
      if (!token) {
        this.sessions.delete(`${clientId}:${targetId}`);
        throw new WebToolError(
          'csrf_token_missing',
          `CSRF field "${login.csrf.tokenField}" was not found on the login form`
        );
      }
      dynamicFields = { [login.csrf.postField ?? login.csrf.tokenField]: token };
    }

    const { body, contentType } = buildLoginBody(login, credentials, dynamicFields);
    this.consumeRate(target, clientId, targetId);

    const snapshot = await this.execute(target, clientId, url, {
      method: 'POST',
      body,
      contentType,
      storeCookies: true,
      followRedirects: true
    });

    const bodyText = snapshot.body.toString('utf8');
    const success = isAuthSuccess(login, snapshot.status, bodyText);
    const token = success ? extractBearerToken(login, bodyText) : undefined;
    if (token) {
      this.storeBearerToken(clientId, targetId, token);
    } else if (!success) {
      // A failed login must not leave a previous session usable.
      this.sessions.delete(`${clientId}:${targetId}`);
    }

    const session = this.getSession(clientId, targetId);
    const cookieNames = session ? Array.from(session.cookies.keys()) : [];
    const bearerTokenSaved = Boolean(session?.bearerToken);
    const sessionSaved = Boolean(session && (session.cookies.size > 0 || bearerTokenSaved));
    const authMode: LoginResult['authMode'] = bearerTokenSaved
      ? 'bearer'
      : cookieNames.length > 0
        ? 'cookie'
        : 'none';

    return {
      target: targetId,
      loginPath: login.path,
      status: snapshot.status,
      success,
      redirects: snapshot.redirects,
      cookiesReceived: cookieNames.length,
      cookieNames,
      sessionSaved,
      authMode,
      bearerTokenSaved,
      ...(!sessionSaved
        ? {
            note:
              'Login did not yield cookies or a detectable JSON token. If the site returns a token under an ' +
              'unusual field, set login.tokenJsonPath in the targets file.'
          }
        : {})
    };
  }

  async exposureScan(clientId: string, targetId: string): Promise<ExposureReport> {
    const target = this.getTarget(targetId);
    const paths = target.exposurePaths.slice(0, MAX_EXPOSURE_PATHS);

    if (paths.length === 0) {
      return { target: target.id, configured: false, results: [], truncated: false };
    }

    this.consumeRate(target, clientId, targetId);
    const baselineUrl = this.buildUrl(target, EXPOSURE_BASELINE_PATH);
    const baseline = await this.execute(target, clientId, baselineUrl, {
      method: 'GET',
      followRedirects: true
    });
    const baselineLength = baseline.body.length;

    const results: ExposureFinding[] = [];
    for (const exposurePath of paths) {
      this.consumeRate(target, clientId, targetId);
      const url = this.buildUrl(target, exposurePath);

      let snapshot: WebResponseSnapshot;
      try {
        snapshot = await this.execute(target, clientId, url, {
          method: 'GET',
          followRedirects: true
        });
      } catch (error) {
        // A blocked cross-host redirect or transport failure must not abort the
        // whole scan; record it and continue with the next configured path.
        results.push({
          path: exposurePath,
          status: 0,
          contentType: '',
          bodyBytes: 0,
          exposed: false,
          ambiguous: false,
          severity: 'info',
          error: error instanceof WebToolError ? error.code : 'request_failed'
        });
        await delay(200);
        continue;
      }

      const contentType = snapshot.headers['content-type'] ?? '';
      const sameStatus = snapshot.status === baseline.status;
      const similarLength = Math.abs(snapshot.body.length - baselineLength) < 50;
      const ambiguous = snapshot.status === 200 && sameStatus && similarLength;
      const exposed = snapshot.status === 200 && snapshot.body.length > 0 && !ambiguous;

      results.push({
        path: exposurePath,
        status: snapshot.status,
        contentType,
        bodyBytes: snapshot.body.length,
        exposed,
        ambiguous,
        severity: exposed ? 'high' : 'info',
        ...(snapshot.redirects.length > 0 ? { redirects: snapshot.redirects } : {}),
        ...(ambiguous
          ? { note: 'Response resembles the soft-404 baseline; verify manually.' }
          : {})
      });

      await delay(200);
    }

    return {
      target: target.id,
      configured: true,
      baselineStatus: baseline.status,
      results,
      truncated: target.exposurePaths.length > paths.length
    };
  }

  async inspectTls(targetId: string): Promise<TlsInfo> {
    const target = this.getTarget(targetId);
    const url = new URL(target.baseUrl);
    if (url.protocol !== 'https:') {
      return { checked: false, supported: false, trusted: false, reason: 'Target is not served over HTTPS' };
    }

    const hostname = normalizeHost(url.hostname);
    const port = url.port ? Number(url.port) : 443;

    const verified = await tlsHandshake(hostname, port, true);
    if (verified.supported) {
      return verified;
    }

    // The verified handshake failed. Retry once without certificate
    // verification so we can still report protocol/cipher details, but keep
    // the trust verdict negative and surface the original error code.
    const unverified = await tlsHandshake(hostname, port, false);
    return {
      ...unverified,
      trusted: false,
      ...(verified.errorCode ? { errorCode: verified.errorCode } : {})
    };
  }

  logout(clientId: string, targetId: string): { cleared: boolean } {
    this.getTarget(targetId);
    const key = `${clientId}:${targetId}`;
    const existed = this.sessions.delete(key);
    this.rateWindows.delete(key);
    return { cleared: existed };
  }

  private buildUrl(target: WebTargetConfig, requestPath: string): URL {
    if (requestPath.length === 0 || requestPath.length > 2000) {
      throw new WebToolError('invalid_path', 'Path must be between 1 and 2000 characters');
    }
    if (!requestPath.startsWith('/')) {
      throw new WebToolError('invalid_path', 'Path must start with "/"');
    }
    if (/[\s\\]/.test(requestPath) || /[\u0000-\u001f]/.test(requestPath)) {
      throw new WebToolError('invalid_path', 'Path contains characters that are not allowed');
    }

    const base = new URL(`${target.baseUrl}/`);
    const relative = requestPath.replace(/^\/+/, '');
    const url = new URL(relative, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new WebToolError('invalid_path', 'Only http and https URLs are supported');
    }
    return url;
  }

  private async assertHostAllowed(target: WebTargetConfig, url: URL): Promise<void> {
    const hostname = normalizeHost(url.hostname);
    if (!target.allowedHosts.map(normalizeHost).includes(hostname)) {
      throw new WebToolError('host_not_allowed', 'Destination host is not in the target allowlist');
    }

    if (target.allowPrivateNetwork) {
      return;
    }

    if (hostname === 'localhost' || hostname.endsWith('.localhost') || isPrivateIpAddress(hostname)) {
      throw new WebToolError(
        'private_network_blocked',
        'Private/loopback destinations require allowPrivateNetwork: true in the targets file'
      );
    }

    const addresses = await this.resolveAddresses(hostname);
    if (addresses.length === 0 || addresses.some((address) => isPrivateIpAddress(address))) {
      throw new WebToolError(
        'private_network_blocked',
        'Host resolves to a private address; enable allowPrivateNetwork only for networks you control'
      );
    }
  }

  private async resolveAddresses(hostname: string): Promise<string[]> {
    const cached = this.dnsCache.get(hostname);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.addresses;
    }

    let addresses: string[];
    try {
      const resolved = await lookup(hostname, { all: true, verbatim: true });
      addresses = resolved.map((entry) => entry.address);
    } catch {
      throw new WebToolError('request_failed', 'DNS resolution failed for the target host');
    }

    this.dnsCache.set(hostname, { expiresAt: Date.now() + 30_000, addresses });
    return addresses;
  }

  private consumeRate(target: WebTargetConfig, clientId: string, targetId: string): void {
    const key = `${clientId}:${targetId}`;
    const window = this.rateWindows.get(key) ?? { events: [] };
    const now = Date.now();
    const recent = window.events.filter((timestamp) => now - timestamp < 60_000);
    if (recent.length >= target.maxRequestsPerMinute) {
      throw new WebToolError(
        'rate_limited',
        `Rate limit of ${target.maxRequestsPerMinute} requests/minute reached for this target`
      );
    }
    recent.push(now);
    this.rateWindows.set(key, { events: recent });
  }

  private consumeLoginAttempt(target: WebTargetConfig, clientId: string): void {
    const key = `${clientId}:${target.id}`;
    const window = this.loginWindows.get(key) ?? { events: [] };
    const now = Date.now();
    const recent = window.events.filter((timestamp) => now - timestamp < LOGIN_WINDOW_MS);
    if (recent.length >= MAX_LOGIN_ATTEMPTS) {
      throw new WebToolError(
        'login_rate_limited',
        `Login attempts are limited to ${MAX_LOGIN_ATTEMPTS} per 10 minutes per target`
      );
    }
    recent.push(now);
    this.loginWindows.set(key, { events: recent });
  }

  private consumeRegistrationAttempt(target: WebTargetConfig, clientId: string): void {
    const maxAttempts = target.registration?.maxAttemptsPerHour ?? 5;
    const key = `${clientId}:${target.id}`;
    const window = this.registrationWindows.get(key) ?? { events: [] };
    const now = Date.now();
    const recent = window.events.filter((timestamp) => now - timestamp < 60 * 60_000);
    if (recent.length >= maxAttempts) {
      throw new WebToolError(
        'registration_rate_limited',
        `Registration attempts are limited to ${maxAttempts} per hour per target`
      );
    }
    recent.push(now);
    this.registrationWindows.set(key, { events: recent });
  }

  private hasSession(clientId: string, targetId: string): boolean {
    const session = this.getSession(clientId, targetId);
    return Boolean(session && (session.cookies.size > 0 || session.bearerToken));
  }

  private getSession(clientId: string, targetId: string): WebSession | undefined {
    const key = `${clientId}:${targetId}`;
    const session = this.sessions.get(key);
    if (!session) {
      return undefined;
    }
    if (Date.now() - session.updatedAt > SESSION_TTL_MS) {
      this.sessions.delete(key);
      return undefined;
    }
    return session;
  }

  private storeCookies(clientId: string, targetId: string, rawCookies: readonly string[]): void {
    if (rawCookies.length === 0) {
      return;
    }
    const key = `${clientId}:${targetId}`;
    const session = this.sessions.get(key) ?? { cookies: new Map<string, string>(), updatedAt: Date.now() };

    for (const rawCookie of rawCookies) {
      const pair = parseCookiePair(rawCookie);
      if (!pair) {
        continue;
      }
      session.cookies.set(pair[0], pair[1]);
      if (session.cookies.size > MAX_COOKIES_PER_TARGET) {
        const oldest = session.cookies.keys().next().value;
        if (oldest !== undefined) {
          session.cookies.delete(oldest);
        }
      }
    }

    session.updatedAt = Date.now();
    this.sessions.set(key, session);
  }

  private storeBearerToken(clientId: string, targetId: string, token: string): void {
    const key = `${clientId}:${targetId}`;
    const session = this.sessions.get(key) ?? { cookies: new Map<string, string>(), updatedAt: Date.now() };
    session.bearerToken = token;
    session.updatedAt = Date.now();
    this.sessions.set(key, session);
  }

  private cookieHeader(clientId: string, targetId: string): string | undefined {
    const session = this.getSession(clientId, targetId);
    if (!session || session.cookies.size === 0) {
      return undefined;
    }
    return Array.from(session.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join('; ');
  }

  private bearerToken(clientId: string, targetId: string): string | undefined {
    return this.getSession(clientId, targetId)?.bearerToken;
  }

  private async execute(
    target: WebTargetConfig,
    clientId: string,
    initialUrl: URL,
    options: RequestOptions
  ): Promise<WebResponseSnapshot> {
    const method = options.method ?? 'GET';
    const followRedirects = options.followRedirects ?? true;
    const redirects: string[] = [];
    let currentUrl = initialUrl;
    let currentMethod: 'GET' | 'HEAD' | 'POST' = method;
    let currentBody = options.body;
    let currentContentType = options.contentType;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      await this.assertHostAllowed(target, currentUrl);

      const headers: Record<string, string> = {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8'
      };

      if (currentContentType) {
        headers['content-type'] = currentContentType;
      }

      if (options.useSession || options.storeCookies) {
        const cookie = this.cookieHeader(clientId, target.id);
        if (cookie) {
          headers.cookie = cookie;
        }
      }

      if (options.useSession) {
        const bearer = this.bearerToken(clientId, target.id);
        if (bearer) {
          headers.authorization = `Bearer ${bearer}`;
        }
      }

      let response: Response;
      try {
        response = await fetch(currentUrl, {
          method: currentMethod,
          headers,
          ...(currentBody !== undefined && currentMethod !== 'GET' && currentMethod !== 'HEAD'
            ? { body: currentBody }
            : {}),
          redirect: 'manual',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : 'Error';
        throw new WebToolError('request_failed', `Request failed (${name})`);
      }

      if (options.storeCookies) {
        this.storeCookies(clientId, target.id, response.headers.getSetCookie());
      }

      const location = response.headers.get('location');
      if (followRedirects && isRedirectStatus(response.status) && location) {
        if (hop === MAX_REDIRECTS) {
          throw new WebToolError('invalid_redirect', `Redirect limit of ${MAX_REDIRECTS} exceeded`);
        }

        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new WebToolError('invalid_redirect', 'Server returned an invalid redirect location');
        }

        if (currentUrl.protocol === 'https:' && nextUrl.protocol !== 'https:') {
          throw new WebToolError('invalid_redirect', 'Refusing to follow an HTTPS-to-HTTP redirect');
        }

        redirects.push(sanitizeUrl(nextUrl));
        currentUrl = nextUrl;

        if (
          response.status === 303 ||
          ((response.status === 301 || response.status === 302) &&
            (currentMethod === 'POST' || currentMethod === 'HEAD'))
        ) {
          currentMethod = currentMethod === 'HEAD' ? 'HEAD' : 'GET';
          currentBody = undefined;
          currentContentType = undefined;
        }

        await response.body?.cancel().catch(() => undefined);
        continue;
      }

      const { body, truncated } = await readBoundedBody(response);
      return {
        status: response.status,
        finalUrl: sanitizeUrl(currentUrl),
        redirects: redirects,
        headers: headersToObject(response.headers),
        setCookies: response.headers.getSetCookie(),
        body,
        bodyTruncated: truncated,
        method: currentMethod
      };
    }

    throw new WebToolError('invalid_redirect', 'Too many redirects');
  }
}

interface ResolvedRegistrationIdentity {
  readonly credentials: WebCredentials;
  readonly displayName?: string;
  readonly source: 'generated' | 'provided' | 'profile';
  readonly extraFields?: Readonly<Record<string, string>>;
}

function encodeBody(
  contentType: string,
  fields: Readonly<Record<string, string>>
): { body: string; contentType: string } {
  if (contentType === 'application/json') {
    return { contentType, body: JSON.stringify(fields) };
  }

  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    params.set(name, value);
  }
  return { contentType, body: params.toString() };
}

function buildLoginBody(
  login: WebLoginConfig,
  credentials: WebCredentials,
  dynamicFields: Readonly<Record<string, string>> = {}
): { body: string; contentType: string } {
  return encodeBody(login.contentType, {
    ...login.extraFields,
    ...dynamicFields,
    [login.usernameField]: credentials.username,
    [login.passwordField]: credentials.password
  });
}

function readAttribute(tag: string, attribute: string): string | undefined {
  const escaped = attribute.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`\\b${escaped}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i').exec(tag);
  return match?.[2];
}

/** Extracts one hidden form field from a bounded login page. Never returns script data. */
function extractFormToken(html: string, field: string): string | undefined {
  const tags = html.match(/<input\b[^>]*>/gi)?.slice(0, 500) ?? [];
  for (const tag of tags) {
    if (readAttribute(tag, 'name') !== field) {
      continue;
    }
    const value = readAttribute(tag, 'value');
    if (value && value.length > 0 && value.length <= 512) {
      return value;
    }
  }
  return undefined;
}

function buildRegistrationBody(
  registration: WebRegistrationConfig,
  identity: ResolvedRegistrationIdentity
): { body: string; contentType: string } {
  const fields: Record<string, string> = {
    ...registration.extraFields,
    ...identity.extraFields,
    [registration.usernameField]: identity.credentials.username,
    [registration.passwordField]: identity.credentials.password
  };

  if (registration.displayNameField && identity.displayName) {
    fields[registration.displayNameField] = identity.displayName;
  }
  if (registration.confirmPasswordField) {
    fields[registration.confirmPasswordField] = identity.credentials.password;
  }

  return encodeBody(registration.contentType, fields);
}

function emailDomainOf(username: string | undefined): string | undefined {
  if (!username) {
    return undefined;
  }
  const at = username.lastIndexOf('@');
  return at > 0 && at < username.length - 1 ? username.slice(at + 1).toLowerCase() : undefined;
}

function generatePassword(): string {
  return `Aa1!${randomBytes(9).toString('base64url')}`;
}

function resolveRegistrationIdentity(
  target: WebTargetConfig,
  registration: WebRegistrationConfig,
  input: RegistrationInput
): ResolvedRegistrationIdentity {
  if (input.profile && (input.username || input.password)) {
    throw new WebToolError(
      'registration_input_invalid',
      'Use either profile or username/password, not both'
    );
  }

  if (input.profile) {
    const profile = registration.profiles.find((entry) => entry.id === input.profile);
    if (!profile) {
      throw new WebToolError(
        'profile_not_found',
        'Registration profile not found in the targets file'
      );
    }
    return {
      credentials: { username: profile.username, password: profile.password },
      ...(input.displayName ?? profile.displayName
        ? { displayName: input.displayName ?? profile.displayName }
        : {}),
      source: 'profile',
      extraFields: profile.extraFields
    };
  }

  if (input.username || input.password) {
    if (!registration.allowProvidedCredentials) {
      throw new WebToolError(
        'registration_input_invalid',
        'This target only allows generated accounts or configured profiles'
      );
    }
    if (!input.username || !input.password) {
      throw new WebToolError(
        'registration_input_invalid',
        'Both username and password are required for a provided account'
      );
    }
    if (input.username.length > 200 || input.password.length > 500) {
      throw new WebToolError('registration_input_invalid', 'Provided credentials are too long');
    }
    return {
      credentials: { username: input.username.trim(), password: input.password },
      ...(input.displayName ? { displayName: input.displayName.trim() } : {}),
      source: 'provided'
    };
  }

  const domain = registration.emailDomain ?? emailDomainOf(target.credentials?.username);
  if (!domain) {
    throw new WebToolError(
      'registration_not_configured',
      'Generated accounts require registration.emailDomain or an email in login credentials'
    );
  }

  const prefix = (registration.emailPrefix ?? 'audit').replace(/[^A-Za-z0-9._-]/g, '');
  const tag = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
  const username = `${prefix}+${tag}@${domain}`;
  const displayName = input.displayName?.trim() || `Audit ${tag}`;

  return {
    credentials: { username, password: generatePassword() },
    displayName,
    source: 'generated'
  };
}

function parseJsonObject(bodyText: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    return parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function isAuthSuccess(
  config: { readonly successStatuses: readonly number[]; readonly successBodyIncludes?: string },
  status: number,
  bodyText: string
): boolean {
  if (!config.successStatuses.includes(status)) {
    return false;
  }
  const expectedBody = config.successBodyIncludes?.toLowerCase();
  if (expectedBody && !bodyText.toLowerCase().includes(expectedBody)) {
    return false;
  }

  const parsed = parseJsonObject(bodyText);
  if (parsed) {
    if (parsed.success === false) {
      return false;
    }
    if (
      typeof parsed.error === 'string' &&
      parsed.error.length > 0 &&
      parsed.data === undefined &&
      parsed.success !== true
    ) {
      return false;
    }
  }

  return true;
}

const TOKEN_FIELD_NAMES = new Set([
  'accesstoken',
  'access_token',
  'token',
  'jwt',
  'idtoken',
  'id_token',
  'authtoken',
  'auth_token'
]);

const MAX_BEARER_TOKEN_LENGTH = 8192;

function readJsonPath(root: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (current, key) =>
        current !== null && typeof current === 'object'
          ? (current as Record<string, unknown>)[key]
          : undefined,
      root
    );
}

/**
 * Searches a bounded JSON structure for a token-like string. Only used to
 * keep a session in memory; the value is never returned by a tool or logged.
 */
function findTokenInJson(value: unknown, depth = 0): string | undefined {
  if (depth > 3 || value === null || typeof value !== 'object') {
    return undefined;
  }

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (
      typeof entry === 'string' &&
      TOKEN_FIELD_NAMES.has(key.toLowerCase()) &&
      entry.length >= 8 &&
      entry.length <= MAX_BEARER_TOKEN_LENGTH
    ) {
      return entry;
    }
  }

  for (const entry of Object.values(value as Record<string, unknown>)) {
    const nested = findTokenInJson(entry, depth + 1);
    if (nested) {
      return nested;
    }
  }

  return undefined;
}

function extractBearerToken(
  config: { readonly tokenJsonPath?: string },
  bodyText: string
): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return undefined;
  }

  if (config.tokenJsonPath) {
    const value = readJsonPath(parsed, config.tokenJsonPath);
    return typeof value === 'string' && value.length >= 8 && value.length <= MAX_BEARER_TOKEN_LENGTH
      ? value
      : undefined;
  }

  return findTokenInJson(parsed);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function tlsHandshake(hostname: string, port: number, verify: boolean): Promise<TlsInfo> {
  return new Promise((resolve) => {
    const socket = tlsConnect(
      {
        host: hostname,
        port,
        ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
        rejectUnauthorized: verify,
        timeout: REQUEST_TIMEOUT_MS
      },
      () => {
        const certificate = socket.getPeerCertificate();
        const protocol = socket.getProtocol() ?? undefined;
        const cipher = socket.getCipher()?.name;
        const trusted = socket.authorized;
        const validTo = certificate.valid_to ? new Date(certificate.valid_to) : undefined;
        const daysRemaining = validTo
          ? Math.floor((validTo.getTime() - Date.now()) / 86_400_000)
          : -1;

        const info: TlsInfo = {
          checked: true,
          supported: true,
          trusted,
          ...(protocol ? { protocol } : {}),
          ...(cipher ? { cipher } : {}),
          ...(certificate.subject
            ? {
                certificate: {
                  subject: formatCertificateName(certificate.subject),
                  issuer: formatCertificateName(certificate.issuer),
                  validFrom: certificate.valid_from ?? '',
                  validTo: certificate.valid_to ?? '',
                  daysRemaining,
                  fingerprint256: certificate.fingerprint256 ?? '',
                  serialNumber: certificate.serialNumber ?? '',
                  subjectAltName: certificate.subjectaltname ?? ''
                }
              }
            : {})
        };
        socket.destroy();
        resolve(info);
      }
    );

    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.destroy();
      if (verify) {
        resolve({ checked: true, supported: false, trusted: false, errorCode: error.code ?? 'TLS_ERROR' });
        return;
      }
      resolve({ checked: true, supported: true, trusted: false, errorCode: error.code ?? 'TLS_ERROR' });
    });

    socket.once('timeout', () => {
      socket.destroy();
      resolve({ checked: true, supported: false, trusted: false, errorCode: 'TLS_TIMEOUT' });
    });
  });
}

function formatCertificateName(
  name: { CN?: string | string[]; O?: string | string[]; C?: string | string[] } | undefined
): string {
  if (!name) {
    return '';
  }
  const parts: string[] = [];
  if (typeof name.CN === 'string') {
    parts.push(`CN=${name.CN}`);
  }
  if (typeof name.O === 'string') {
    parts.push(`O=${name.O}`);
  }
  if (typeof name.C === 'string') {
    parts.push(`C=${name.C}`);
  }
  return parts.join(', ');
}
