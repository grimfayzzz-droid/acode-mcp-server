import type { TlsInfo } from './security-client.js';

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type FindingStatus = 'pass' | 'warn' | 'fail' | 'info';

export interface SecurityFinding {
  readonly id: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly status: FindingStatus;
  readonly detail: string;
}

export interface SecuritySummary {
  readonly pass: number;
  readonly warn: number;
  readonly fail: number;
  readonly info: number;
}

export interface SecurityAnalysis {
  readonly findings: readonly SecurityFinding[];
  readonly summary: SecuritySummary;
  readonly score: number;
  readonly grade: 'A' | 'B' | 'C' | 'D' | 'E';
  readonly disclaimer: string;
}

const SEVERITY_WEIGHTS: Record<FindingSeverity, number> = {
  critical: 25,
  high: 15,
  medium: 8,
  low: 3,
  info: 0
};

export const SECURITY_DISCLAIMER =
  'Heuristic, non-destructive configuration review based on public response headers. ' +
  'It is not a penetration test and cannot prove the absence of vulnerabilities.';

function parseHstsMaxAge(value: string): number | null {
  const match = /max-age\s*=\s*"?(\d+)"?/i.exec(value);
  return match?.[1] ? Number(match[1]) : null;
}

function analyzeCookieFlags(setCookies: readonly string[], isHttps: boolean): SecurityFinding[] {
  if (setCookies.length === 0) {
    return [
      {
        id: 'cookies',
        title: 'Cookie attributes',
        severity: 'info',
        status: 'info',
        detail: 'No Set-Cookie headers observed in this response.'
      }
    ];
  }

  const insecure: string[] = [];
  const missingHttpOnly: string[] = [];
  const missingSameSite: string[] = [];
  const sameSiteNoneWithoutSecure: string[] = [];

  for (const rawCookie of setCookies) {
    const pair = (rawCookie.split(';', 1)[0] ?? '').trim();
    const name = pair.split('=', 1)[0]?.trim() ?? 'unknown';
    const lower = rawCookie.toLowerCase();

    if (isHttps && !/(^|;)\s*secure\s*(;|$)/i.test(rawCookie)) {
      insecure.push(name);
    }
    if (!/(^|;)\s*httponly\s*(;|$)/i.test(rawCookie)) {
      missingHttpOnly.push(name);
    }
    const sameSite = /samesite\s*=\s*([a-z]+)/i.exec(rawCookie)?.[1]?.toLowerCase();
    if (!sameSite) {
      missingSameSite.push(name);
    } else if (sameSite === 'none' && !lower.includes('secure')) {
      sameSiteNoneWithoutSecure.push(name);
    }
  }

  const findings: SecurityFinding[] = [];

  findings.push({
    id: 'cookie-secure',
    title: 'Cookies use the Secure flag',
    severity: 'medium',
    status: isHttps ? (insecure.length === 0 ? 'pass' : 'fail') : 'info',
    detail: isHttps
      ? insecure.length === 0
        ? 'All observed cookies set the Secure flag.'
        : `Cookies without Secure: ${insecure.join(', ')}`
      : 'Target is not HTTPS, so the Secure flag cannot protect cookies in transit.'
  });

  findings.push({
    id: 'cookie-httponly',
    title: 'Session cookies use HttpOnly',
    severity: 'medium',
    status: missingHttpOnly.length === 0 ? 'pass' : 'warn',
    detail:
      missingHttpOnly.length === 0
        ? 'All observed cookies set HttpOnly.'
        : `Cookies without HttpOnly: ${missingHttpOnly.join(', ')}`
  });

  findings.push({
    id: 'cookie-samesite',
    title: 'Cookies declare SameSite',
    severity: 'low',
    status:
      sameSiteNoneWithoutSecure.length > 0
        ? 'fail'
        : missingSameSite.length === 0
          ? 'pass'
          : 'warn',
    detail:
      sameSiteNoneWithoutSecure.length > 0
        ? `SameSite=None without Secure: ${sameSiteNoneWithoutSecure.join(', ')}`
        : missingSameSite.length === 0
          ? 'All observed cookies declare a SameSite policy.'
          : `Cookies without SameSite: ${missingSameSite.join(', ')}`
  });

  return findings;
}

export function analyzeSecurityHeaders(input: {
  readonly headers: Readonly<Record<string, string>>;
  readonly setCookies: readonly string[];
  readonly isHttps: boolean;
}): SecurityFinding[] {
  const { headers, setCookies, isHttps } = input;
  const get = (name: string): string | undefined => headers[name.toLowerCase()];
  const findings: SecurityFinding[] = [];

  findings.push({
    id: 'https',
    title: 'HTTPS transport',
    severity: 'high',
    status: isHttps ? 'pass' : 'fail',
    detail: isHttps ? 'The target is served over HTTPS.' : 'The target is served over plain HTTP; credentials and cookies can be intercepted.'
  });

  const hsts = get('strict-transport-security');
  if (!isHttps) {
    findings.push({
      id: 'hsts',
      title: 'HTTP Strict Transport Security',
      severity: 'high',
      status: 'info',
      detail: 'HSTS is only meaningful over HTTPS.'
    });
  } else if (!hsts) {
    findings.push({
      id: 'hsts',
      title: 'HTTP Strict Transport Security',
      severity: 'high',
      status: 'fail',
      detail: 'Missing Strict-Transport-Security header; browsers may downgrade to HTTP.'
    });
  } else {
    const maxAge = parseHstsMaxAge(hsts);
    const includesSubdomains = /includesubdomains/i.test(hsts);
    const weak = maxAge === null || maxAge < 15_552_000;
    findings.push({
      id: 'hsts',
      title: 'HTTP Strict Transport Security',
      severity: 'high',
      status: weak ? 'warn' : 'pass',
      detail: weak
        ? `HSTS max-age is missing or below 180 days${includesSubdomains ? ' (includeSubDomains set)' : ''}.`
        : `HSTS max-age is at least 180 days${includesSubdomains ? ' with includeSubDomains' : ''}.`
    });
  }

  const csp = get('content-security-policy');
  if (!csp) {
    findings.push({
      id: 'csp',
      title: 'Content Security Policy',
      severity: 'medium',
      status: 'fail',
      detail: 'Missing Content-Security-Policy header; no browser-level mitigation against injected scripts.'
    });
  } else {
    const weaknesses: string[] = [];
    if (csp.includes('unsafe-inline')) weaknesses.push("'unsafe-inline'");
    if (csp.includes('unsafe-eval')) weaknesses.push("'unsafe-eval'");
    if (/(^|[\s;])\*([\s;]|$)/.test(csp)) weaknesses.push('wildcard source');
    const hasFrameAncestors = /frame-ancestors/i.test(csp);
    findings.push({
      id: 'csp',
      title: 'Content Security Policy',
      severity: 'medium',
      status: weaknesses.length > 0 ? 'warn' : 'pass',
      detail:
        weaknesses.length > 0
          ? `CSP present but weak: ${weaknesses.join(', ')}${hasFrameAncestors ? '' : '; frame-ancestors missing'}.`
          : `CSP present${hasFrameAncestors ? ' with frame-ancestors' : ' (frame-ancestors not set)'}.`
    });
  }

  const xContentTypeOptions = get('x-content-type-options');
  findings.push({
    id: 'x-content-type-options',
    title: 'MIME sniffing protection',
    severity: 'low',
    status: xContentTypeOptions?.toLowerCase().includes('nosniff') ? 'pass' : xContentTypeOptions ? 'warn' : 'fail',
    detail: xContentTypeOptions
      ? `X-Content-Type-Options: ${xContentTypeOptions}`
      : 'Missing X-Content-Type-Options: nosniff.'
  });

  const cspFrameAncestors = Boolean(csp && /frame-ancestors/i.test(csp));
  const xFrameOptions = get('x-frame-options');
  if (cspFrameAncestors) {
    findings.push({
      id: 'clickjacking',
      title: 'Clickjacking protection',
      severity: 'medium',
      status: 'pass',
      detail: 'CSP frame-ancestors restricts embedding.'
    });
  } else if (!xFrameOptions) {
    findings.push({
      id: 'clickjacking',
      title: 'Clickjacking protection',
      severity: 'medium',
      status: 'fail',
      detail: 'Neither X-Frame-Options nor CSP frame-ancestors is set.'
    });
  } else if (!/(deny|sameorigin)/i.test(xFrameOptions)) {
    findings.push({
      id: 'clickjacking',
      title: 'Clickjacking protection',
      severity: 'medium',
      status: 'warn',
      detail: `X-Frame-Options uses a weak or obsolete value: ${xFrameOptions}`
    });
  } else {
    findings.push({
      id: 'clickjacking',
      title: 'Clickjacking protection',
      severity: 'medium',
      status: 'pass',
      detail: `X-Frame-Options: ${xFrameOptions}`
    });
  }

  const referrerPolicy = get('referrer-policy');
  findings.push({
    id: 'referrer-policy',
    title: 'Referrer policy',
    severity: 'low',
    status: !referrerPolicy
      ? 'warn'
      : /unsafe-url|no-referrer-when-downgrade/i.test(referrerPolicy)
        ? 'warn'
        : 'pass',
    detail: referrerPolicy
      ? `Referrer-Policy: ${referrerPolicy}`
      : 'Missing Referrer-Policy header.'
  });

  const permissionsPolicy = get('permissions-policy');
  findings.push({
    id: 'permissions-policy',
    title: 'Permissions policy',
    severity: 'info',
    status: permissionsPolicy ? 'pass' : 'info',
    detail: permissionsPolicy
      ? 'Permissions-Policy header is present.'
      : 'Permissions-Policy is not set (optional, limits powerful browser features).'
  });

  const disclosureHeaders = ['server', 'x-powered-by', 'x-aspnet-version', 'x-php-version', 'x-generator'].filter(
    (name) => Boolean(get(name))
  );
  findings.push({
    id: 'version-disclosure',
    title: 'Technology version disclosure',
    severity: 'low',
    status: disclosureHeaders.length === 0 ? 'pass' : 'warn',
    detail:
      disclosureHeaders.length === 0
        ? 'No obvious technology-disclosing response headers observed.'
        : `Headers revealing stack details: ${disclosureHeaders.join(', ')}`
  });

  const allowOrigin = get('access-control-allow-origin');
  const allowCredentials = get('access-control-allow-credentials');
  if (allowOrigin === '*' && allowCredentials?.toLowerCase() === 'true') {
    findings.push({
      id: 'cors',
      title: 'CORS configuration',
      severity: 'high',
      status: 'fail',
      detail: 'Wildcard Access-Control-Allow-Origin combined with credentials is unsafe.'
    });
  } else if (allowOrigin === '*') {
    findings.push({
      id: 'cors',
      title: 'CORS configuration',
      severity: 'low',
      status: 'info',
      detail: 'Wildcard Access-Control-Allow-Origin is set (expected for public read-only APIs).'
    });
  } else {
    findings.push({
      id: 'cors',
      title: 'CORS configuration',
      severity: 'low',
      status: allowOrigin ? 'pass' : 'info',
      detail: allowOrigin ? `Access-Control-Allow-Origin: ${allowOrigin}` : 'No CORS headers observed.'
    });
  }

  const coop = get('cross-origin-opener-policy');
  const corp = get('cross-origin-resource-policy');
  findings.push({
    id: 'cross-origin-isolation',
    title: 'Cross-origin isolation headers',
    severity: 'info',
    status: coop && corp ? 'pass' : 'info',
    detail: `COOP: ${coop ?? 'not set'}, CORP: ${corp ?? 'not set'}.`
  });

  const xssProtection = get('x-xss-protection');
  if (xssProtection) {
    findings.push({
      id: 'x-xss-protection',
      title: 'Legacy X-XSS-Protection header',
      severity: 'info',
      status: xssProtection.trim() === '0' ? 'pass' : 'info',
      detail: 'X-XSS-Protection is deprecated; CSP is the modern control.'
    });
  }

  findings.push(...analyzeCookieFlags(setCookies, isHttps));
  return findings;
}

export function analyzeTls(tls: TlsInfo): SecurityFinding[] {
  if (!tls.checked) {
    return [];
  }

  const findings: SecurityFinding[] = [];

  if (!tls.supported || !tls.trusted) {
    findings.push({
      id: 'tls-certificate',
      title: 'TLS certificate trust',
      severity: 'high',
      status: 'fail',
      detail: `TLS certificate could not be verified${tls.errorCode ? ` (${tls.errorCode})` : ''}.`
    });
  } else {
    findings.push({
      id: 'tls-certificate',
      title: 'TLS certificate trust',
      severity: 'high',
      status: 'pass',
      detail: 'TLS certificate is trusted by the system trust store.'
    });
  }

  if (tls.certificate) {
    const days = tls.certificate.daysRemaining;
    findings.push({
      id: 'tls-expiry',
      title: 'TLS certificate expiry',
      severity: 'high',
      status: days < 0 ? 'fail' : days < 14 ? 'warn' : 'pass',
      detail:
        days < 0
          ? 'TLS certificate is expired.'
          : `TLS certificate expires in ${days} day(s).`
    });
  }

  if (tls.protocol) {
    const weakProtocol = /TLSv1(\.1)?$/i.test(tls.protocol);
    findings.push({
      id: 'tls-protocol',
      title: 'TLS protocol version',
      severity: 'medium',
      status: weakProtocol ? 'fail' : 'pass',
      detail: `Negotiated ${tls.protocol}${tls.cipher ? ` with ${tls.cipher}` : ''}.`
    });
  }

  return findings;
}

export function summarizeFindings(findings: readonly SecurityFinding[]): SecurityAnalysis {
  const summary: SecuritySummary = {
    pass: findings.filter((finding) => finding.status === 'pass').length,
    warn: findings.filter((finding) => finding.status === 'warn').length,
    fail: findings.filter((finding) => finding.status === 'fail').length,
    info: findings.filter((finding) => finding.status === 'info').length
  };

  let penalty = 0;
  for (const finding of findings) {
    const weight = SEVERITY_WEIGHTS[finding.severity];
    if (finding.status === 'fail') {
      penalty += weight;
    } else if (finding.status === 'warn') {
      penalty += weight / 2;
    }
  }

  const score = Math.max(0, Math.min(100, Math.round(100 - penalty)));
  const grade: SecurityAnalysis['grade'] =
    score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : score >= 40 ? 'D' : 'E';

  return {
    findings,
    summary,
    score,
    grade,
    disclaimer: SECURITY_DISCLAIMER
  };
}
