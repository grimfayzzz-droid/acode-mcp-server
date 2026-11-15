import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export const LOOPBACK_HOSTS = new Set<string>(['127.0.0.1', 'localhost', '::1']);

export const MIN_BEARER_TOKEN_LENGTH = 32;
export const MAX_REQUEST_SIZE_LIMIT_BYTES = 10 * 1024 * 1024; // 10 MiB ceiling for mobile hardware

export const DISALLOWED_PLACEHOLDER_TOKENS = new Set<string>([
  'replace-with-a-strong-random-token-min-32-chars',
  'changeme',
  'changeme-changeme-changeme-changeme',
  'default-token',
  'test-token',
  'your-token-here',
  'secret',
  'password'
]);

/**
 * Parses a human-readable size string (e.g. "256kb", "1mb", "1024b") into bytes.
 */
export function parseByteSizeLimit(rawLimit: string): number | null {
  const match = /^(\d+)(b|kb|mb)$/i.exec(rawLimit.trim());
  if (!match) {
    return null;
  }

  const amount = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  if (!Number.isSafeInteger(amount) || amount <= 0 || !unit) {
    return null;
  }

  let multiplier = 1;
  if (unit === 'kb') {
    multiplier = 1024;
  } else if (unit === 'mb') {
    multiplier = 1024 * 1024;
  }

  const bytes = amount * multiplier;
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_REQUEST_SIZE_LIMIT_BYTES) {
    return null;
  }

  return bytes;
}

/**
 * Validates token strength beyond simple length checks.
 */
export function isStrongToken(token: string): boolean {
  if (token.length < MIN_BEARER_TOKEN_LENGTH) {
    return false;
  }

  if (/\s/.test(token)) {
    return false;
  }

  if (DISALLOWED_PLACEHOLDER_TOKENS.has(token.toLowerCase())) {
    return false;
  }

  // Reject trivial repeated-character tokens such as "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  const uniqueChars = new Set(token);
  if (uniqueChars.size < 8) {
    return false;
  }

  return true;
}

/**
 * Constant-time token comparison using fixed-length SHA-256 digests so
 * neither character mismatches nor token lengths leak via timing.
 */
export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Extracts a Bearer token from an Authorization header value.
 * Returns null if the header is missing, duplicated, malformed, or uses another scheme.
 */
export function extractBearerToken(authorizationHeader: string | string[] | undefined): string | null {
  if (typeof authorizationHeader !== 'string') {
    return null;
  }

  const trimmed = authorizationHeader.trim();
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  if (!match || !match[1]) {
    return null;
  }

  return match[1];
}

/**
 * Applies defensive HTTP security headers suitable for a local API/MCP service.
 */
export function securityHeadersMiddleware(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  next();
}
