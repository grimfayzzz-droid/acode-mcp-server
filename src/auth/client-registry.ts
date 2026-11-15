import { createHash } from 'node:crypto';
import type { AuthenticatedClient, ClientDefinition, Permission } from '../types/index.js';
import { timingSafeHashEqual, tokenHashToBuffer } from './tokens.js';

interface ClientRecord {
  readonly id: string;
  readonly name?: string;
  readonly permissions: readonly Permission[];
  readonly workspaceIds: readonly string[];
  tokenDigest: Buffer;
  revoked: boolean;
}

function toIdentity(record: ClientRecord): AuthenticatedClient {
  return Object.freeze({
    id: record.id,
    name: record.name,
    permissions: Object.freeze([...record.permissions]),
    workspaceIds: Object.freeze([...record.workspaceIds])
  });
}

/**
 * Immutable-at-startup client identity registry with in-memory rotation and
 * revocation hooks. Only SHA-256 token digests are retained.
 */
export class ClientRegistry {
  private readonly records = new Map<string, ClientRecord>();

  constructor(definitions: readonly ClientDefinition[]) {
    for (const definition of definitions) {
      this.records.set(definition.id, {
        id: definition.id,
        name: definition.name,
        permissions: [...definition.permissions],
        workspaceIds: [...definition.workspaceIds],
        tokenDigest: tokenHashToBuffer(definition.tokenHash),
        revoked: definition.revoked
      });
    }
  }

  get size(): number {
    return this.records.size;
  }

  getClient(clientId: string): AuthenticatedClient | undefined {
    const record = this.records.get(clientId);
    if (!record || record.revoked) {
      return undefined;
    }
    return toIdentity(record);
  }

  /**
   * Resolves a raw bearer token to a client identity.
   * All candidate digests are compared without early exit.
   */
  authenticate(rawToken: string): AuthenticatedClient | undefined {
    const presentedDigest = createHash('sha256').update(rawToken, 'utf8').digest();
    let matched: ClientRecord | undefined;

    for (const record of this.records.values()) {
      if (timingSafeHashEqual(presentedDigest, record.tokenDigest)) {
        matched = record;
      }
    }

    if (!matched || matched.revoked) {
      return undefined;
    }

    return toIdentity(matched);
  }

  revokeClient(clientId: string): boolean {
    const record = this.records.get(clientId);
    if (!record) {
      return false;
    }
    record.revoked = true;
    return true;
  }

  rotateTokenHash(clientId: string, newTokenHash: string): boolean {
    const record = this.records.get(clientId);
    if (!record) {
      return false;
    }

    record.tokenDigest = tokenHashToBuffer(newTokenHash);
    record.revoked = false;
    return true;
  }
}
