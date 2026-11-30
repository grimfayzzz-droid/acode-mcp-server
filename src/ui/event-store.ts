import type { FormattedLogEvent } from './log-format.js';

export interface StoredLogEvent {
  readonly key: string;
  event: FormattedLogEvent;
  count: number;
  firstAt: number;
  lastAt: number;
}

/**
 * Bounded in-memory log history for the dashboard. Consecutive identical events
 * inside `aggregateWindowMs` collapse into a single row with a `×N` counter so
 * bursts (health checks, 20-session shutdowns) cannot flood the viewport.
 */
export class EventStore {
  private readonly entries: StoredLogEvent[] = [];

  constructor(
    private readonly maxEntries = 200,
    private readonly aggregateWindowMs = 1500
  ) {}

  add(event: FormattedLogEvent): void {
    const last = this.entries.at(-1);
    if (
      last &&
      last.key === event.aggregateKey &&
      event.timestamp - last.lastAt <= this.aggregateWindowMs
    ) {
      last.count += 1;
      last.lastAt = event.timestamp;
      last.event = event;
      return;
    }

    this.entries.push({
      key: event.aggregateKey,
      event,
      count: 1,
      firstAt: event.timestamp,
      lastAt: event.timestamp
    });

    while (this.entries.length > this.maxEntries) {
      this.entries.shift();
    }
  }

  clear(): void {
    this.entries.length = 0;
  }

  get size(): number {
    return this.entries.length;
  }

  snapshot(limit?: number): readonly StoredLogEvent[] {
    if (limit === undefined || limit >= this.entries.length) {
      return this.entries.slice();
    }
    return this.entries.slice(Math.max(0, this.entries.length - limit));
  }

  countsByLevel(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const entry of this.entries) {
      counts[entry.event.level] = (counts[entry.event.level] ?? 0) + entry.count;
    }
    return counts;
  }

  errorCount(): number {
    let count = 0;
    for (const entry of this.entries) {
      if (entry.event.level === 'error' || entry.event.level === 'fatal') {
        count += entry.count;
      }
    }
    return count;
  }
}
