import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { registerProcessHandlers } from '../src/server.js';
import type { RunningMcpServer } from '../src/types/index.js';
import { createLogger } from '../src/utils/logger.js';

function makeRunningServer() {
  const logger = createLogger({ level: 'silent', nodeEnv: 'test' });
  const shutdown = vi.fn().mockResolvedValue(undefined);
  const stop = vi.fn().mockResolvedValue(undefined);
  const setStatus = vi.fn();
  const running = {
    logger,
    shutdown,
    ui: { stop, setStatus }
  } as unknown as RunningMcpServer;
  const processTarget = new EventEmitter() as EventEmitter & { exitCode?: number };
  return { running, shutdown, stop, setStatus, processTarget };
}

describe('process shutdown exit codes', () => {
  it('uses exit code 0 after a normal SIGTERM shutdown', async () => {
    const { running, shutdown, stop, processTarget } = makeRunningServer();
    const unregister = registerProcessHandlers(running, processTarget as unknown as NodeJS.Process);

    processTarget.emit('SIGTERM');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(shutdown).toHaveBeenCalledWith('SIGTERM');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(processTarget.exitCode).toBe(0);
    unregister();
  });

  it('preserves exit code 1 after an unhandled rejection shutdown', async () => {
    const { running, shutdown, stop, processTarget } = makeRunningServer();
    const unregister = registerProcessHandlers(running, processTarget as unknown as NodeJS.Process);

    processTarget.emit('unhandledRejection', new Error('test fatal rejection'));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(shutdown).toHaveBeenCalledWith('SIGTERM');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(processTarget.exitCode).toBe(1);
    unregister();
  });

  it('preserves fatal exit status if a signal started shutdown first', async () => {
    const { running, processTarget } = makeRunningServer();
    const unregister = registerProcessHandlers(running, processTarget as unknown as NodeJS.Process);

    processTarget.emit('SIGINT');
    processTarget.emit('uncaughtException', new Error('test fatal exception'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(processTarget.exitCode).toBe(1);
    unregister();
  });
});
