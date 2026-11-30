import { randomUUID } from 'node:crypto';

/**
 * Canonical lifecycle event names shared by every transport (Streamable HTTP,
 * stdio) and the terminal UI. The UI never invents activity: it only renders
 * events emitted here by real tool executions and server state transitions.
 */
export const LIFECYCLE_EVENTS = {
  SYSTEM_INITIALIZING: 'SYSTEM_INITIALIZING',
  SYSTEM_READY: 'SYSTEM_READY',
  TOOL_REGISTERED: 'TOOL_REGISTERED',
  TOOL_INVOKED: 'TOOL_INVOKED',
  TOOL_RUNNING: 'TOOL_RUNNING',
  TOOL_PROGRESS: 'TOOL_PROGRESS',
  TOOL_COMPLETED: 'TOOL_COMPLETED',
  TOOL_FAILED: 'TOOL_FAILED',
  CLIENT_CONNECTED: 'CLIENT_CONNECTED',
  CLIENT_DISCONNECTED: 'CLIENT_DISCONNECTED',
  SYSTEM_SHUTDOWN: 'SYSTEM_SHUTDOWN'
} as const;

export type LifecycleEventType = (typeof LIFECYCLE_EVENTS)[keyof typeof LIFECYCLE_EVENTS];

export type ToolCategory =
  | 'workspace'
  | 'filesystem'
  | 'developer'
  | 'git'
  | 'web'
  | 'security'
  | 'diagnostics'
  | 'system'
  | 'pentest';

export type OperationStatus = 'invoked' | 'running' | 'completed' | 'failed';

/** Sanitized, bounded progress/result detail. Never pass tool arguments here. */
export interface MonitorEvent {
  readonly id: string;
  readonly type: LifecycleEventType;
  readonly timestamp: number;
  readonly operationId?: string;
  readonly tool?: string;
  readonly category?: ToolCategory;
  readonly clientId?: string;
  readonly sessionId?: string;
  readonly status?: OperationStatus;
  readonly durationMs?: number;
  readonly errorCode?: string;
  readonly detail?: string;
}

export interface OperationSnapshot {
  readonly operationId: string;
  readonly tool: string;
  readonly category: ToolCategory;
  readonly clientId: string;
  readonly sessionId?: string;
  status: OperationStatus;
  readonly startedAt: number;
  endedAt?: number;
  durationMs?: number;
  errorCode?: string;
  detail?: string;
}

export interface MonitorSnapshot {
  readonly active: readonly OperationSnapshot[];
  readonly recent: readonly OperationSnapshot[];
  readonly events: readonly MonitorEvent[];
  readonly counters: Readonly<Record<string, number>>;
}

export interface OperationHandle {
  readonly operationId: string;
  progress(message: string, percent?: number): void;
}

export interface RunOptions<T> {
  readonly tool: string;
  readonly category: ToolCategory;
  readonly clientId: string;
  readonly sessionId?: string;
  /** Hard upper bound for one tool invocation. */
  readonly timeoutMs?: number;
  readonly execute: (handle: OperationHandle) => Promise<T> | T;
}

const MAX_EVENTS = 400;
const MAX_RECENT_OPERATIONS = 80;
const MAX_DETAIL_LENGTH = 220;
const DEFAULT_TIMEOUT_MS = 120_000;

/** Strips control characters and ANSI escapes from operator-facing detail. */
export function sanitizeDetail(input: string): string {
  // Drop complete ANSI escape sequences before removing any remaining controls.
  const withoutAnsi = input.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g, ' ');
  // eslint-disable-next-line no-control-regex
  const cleaned = withoutAnsi.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > MAX_DETAIL_LENGTH ? `${cleaned.slice(0, MAX_DETAIL_LENGTH)}…` : cleaned;
}

export class ExecutionTimeoutError extends Error {
  readonly code = 'tool_timeout';

  constructor(readonly timeoutMs: number) {
    super(`Tool execution exceeded the ${timeoutMs}ms deadline`);
    this.name = 'ExecutionTimeoutError';
  }
}

function errorCodeOf(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0 && code.length <= 80) {
      return sanitizeDetail(code);
    }
  }
  return error instanceof ExecutionTimeoutError ? 'tool_timeout' : 'tool_error';
}

/**
 * Single execution monitoring system. Every registered tool is wrapped here,
 * so MCP calls from OpenCode/Codex and any terminal-launched operation produce
 * the same operation identity and lifecycle stream.
 */
export class ExecutionMonitor {
  private readonly listeners = new Set<(event: MonitorEvent) => void>();
  private readonly active = new Map<string, OperationSnapshot>();
  private readonly recent: OperationSnapshot[] = [];
  private readonly events: MonitorEvent[] = [];
  private readonly counters: Record<string, number> = {};

  subscribe(listener: (event: MonitorEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(input: Omit<MonitorEvent, 'id' | 'timestamp'>, now = Date.now()): MonitorEvent {
    const event: MonitorEvent = { ...input, id: randomUUID(), timestamp: now };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) {
      this.events.splice(0, this.events.length - MAX_EVENTS);
    }
    this.counters[event.type] = (this.counters[event.type] ?? 0) + 1;

    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken UI subscriber must never break tool execution.
      }
    }
    return event;
  }

  async run<T>(options: RunOptions<T>): Promise<T> {
    const operationId = randomUUID();
    const startedAt = Date.now();
    const operation: OperationSnapshot = {
      operationId,
      tool: options.tool,
      category: options.category,
      clientId: options.clientId,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      status: 'invoked',
      startedAt
    };
    this.active.set(operationId, operation);

    this.emit({
      type: LIFECYCLE_EVENTS.TOOL_INVOKED,
      operationId,
      tool: options.tool,
      category: options.category,
      clientId: options.clientId,
      ...(options.sessionId ? { sessionId: options.sessionId } : {})
    });
    operation.status = 'running';
    this.emit({
      type: LIFECYCLE_EVENTS.TOOL_RUNNING,
      operationId,
      tool: options.tool,
      category: options.category,
      clientId: options.clientId,
      ...(options.sessionId ? { sessionId: options.sessionId } : {})
    });

    const emit = (input: Omit<MonitorEvent, 'id' | 'timestamp'>): void => {
      this.emit(input);
    };

    const handle: OperationHandle = {
      operationId,
      progress(message, percent) {
        const detail = sanitizeDetail(message);
        operation.detail = detail;
        emit({
          type: LIFECYCLE_EVENTS.TOOL_PROGRESS,
          operationId,
          tool: options.tool,
          category: options.category,
          clientId: options.clientId,
          ...(options.sessionId ? { sessionId: options.sessionId } : {}),
          detail: percent === undefined ? detail : `${Math.trunc(percent)}% · ${detail}`
        });
      }
    };

    const timeoutMs = Math.max(1000, Math.trunc(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new ExecutionTimeoutError(timeoutMs)), timeoutMs);
      timer.unref();
    });

    try {
      const result = await Promise.race([Promise.resolve().then(() => options.execute(handle)), timeout]);
      const endedAt = Date.now();
      operation.endedAt = endedAt;
      operation.durationMs = endedAt - startedAt;
      operation.status = 'completed';
      this.emit({
        type: LIFECYCLE_EVENTS.TOOL_COMPLETED,
        operationId,
        tool: options.tool,
        category: options.category,
        clientId: options.clientId,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        status: 'completed',
        durationMs: operation.durationMs
      });
      return result;
    } catch (error) {
      const endedAt = Date.now();
      const code = errorCodeOf(error);
      operation.endedAt = endedAt;
      operation.durationMs = endedAt - startedAt;
      operation.status = 'failed';
      operation.errorCode = code;
      this.emit({
        type: LIFECYCLE_EVENTS.TOOL_FAILED,
        operationId,
        tool: options.tool,
        category: options.category,
        clientId: options.clientId,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        status: 'failed',
        durationMs: operation.durationMs,
        errorCode: code
      });
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      this.active.delete(operationId);
      this.recent.push(operation);
      if (this.recent.length > MAX_RECENT_OPERATIONS) {
        this.recent.splice(0, this.recent.length - MAX_RECENT_OPERATIONS);
      }
    }
  }

  snapshot(): MonitorSnapshot {
    return {
      active: Array.from(this.active.values()).map((operation) => ({ ...operation })),
      recent: this.recent.slice().reverse().map((operation) => ({ ...operation })),
      events: this.events.slice(),
      counters: { ...this.counters }
    };
  }
}
