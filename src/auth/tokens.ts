import { createHash, timingSafeEqual } from 'node:crypto';

export const TOKEN_HASH_PATTERN = /^[a-f0-9]{64}$/;
export const TOKEN_HASH_PREFIX = 'sha256:';

/**
 * Hashes a bearer token with SHA-256. The raw token is never persisted in
 * client configuration; only this digest is stored.
 */
export function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function normalizeTokenHash(rawHash: string): string {
  const trimmed = rawHash.trim().toLowerCase();
  return trimmed.startsWith(TOKEN_HASH_PREFIX) ? trimmed.slice(TOKEN_HASH_PREFIX.length) : trimmed;
}

export function tokenHashToBuffer(tokenHash: string): Buffer {
  const normalized = normalizeTokenHash(tokenHash);
  if (!TOKEN_HASH_PATTERN.test(normalized)) {
    throw new Error('Invalid token hash');
  }
  return Buffer.from(normalized, 'hex');
}

/**
 * Constant-time comparison of fixed-length SHA-256 digests.
 */
export function timingSafeHashEqual(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}
