import type { Logger } from 'pino';

export type AuditResult = 'success' | 'denied' | 'error';

export interface AuditEvent {
  readonly clientId: string;
  readonly sessionId?: string;
  readonly operation: string;
  readonly workspace?: string;
  readonly target?: string;
  readonly result: AuditResult;
  readonly durationMs: number;
  readonly errorCode?: string;
}

export interface AuditField {
  readonly audit: true;
  readonly timestamp: string;
  readonly clientId: string;
  readonly sessionId?: string;
  readonly operation: string;
  readonly workspace?: string;
  readonly target?: string;
  readonly result: AuditResult;
  readonly durationMs: number;
  readonly errorCode?: string;
}

/**
 * Structured audit trail. Callers pass only identity/operation metadata;
 * bearer tokens, token hashes, file contents, and conversation data must not
 * be supplied to this logger.
 */
export class AuditLogger {
  constructor(private readonly logger: Logger) {}

  record(event: AuditEvent): void {
    const field: AuditField = {
      audit: true,
      timestamp: new Date().toISOString(),
      clientId: event.clientId,
      ...(event.sessionId ? { sessionId: event.sessionId } : {}),
      operation: event.operation,
      ...(event.workspace ? { workspace: event.workspace } : {}),
      ...(event.target ? { target: event.target } : {}),
      result: event.result,
      durationMs: event.durationMs,
      ...(event.errorCode ? { errorCode: event.errorCode } : {})
    };

    this.logger.info(field, 'audit event');
  }
}
