import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  type WriteStream
} from 'node:fs';
import { dirname } from 'node:path';

export interface NdjsonFileSinkOptions {
  /** Rotate after this many bytes. Default: 5 MiB. */
  readonly maxBytes?: number;
  /** Number of rotated backups to keep (`path.1` … `path.N`). Default: 3. */
  readonly maxFiles?: number;
}

/**
 * Append-only NDJSON sink with size rotation and strict `0600` permissions.
 * Writes are asynchronous so a slow PRoot filesystem cannot stall MCP requests.
 */
export class NdjsonFileSink {
  private stream: WriteStream | null = null;
  private size = 0;
  private pendingFlushes: Promise<void>[] = [];
  private readonly maxBytes: number;
  private readonly maxFiles: number;

  constructor(readonly filePath: string, options: NdjsonFileSinkOptions = {}) {
    this.maxBytes = Math.max(1024, options.maxBytes ?? 5 * 1024 * 1024);
    this.maxFiles = Math.max(1, options.maxFiles ?? 3);
  }

  get bytesWritten(): number {
    return this.size;
  }

  writeLine(line: string): void {
    const trimmed = line.endsWith('\n') ? line.slice(0, -1) : line;
    if (trimmed.length === 0) {
      return;
    }
    const payload = `${trimmed}\n`;
    const bytes = Buffer.byteLength(payload, 'utf8');

    if (this.size > 0 && this.size + bytes > this.maxBytes) {
      this.rotate();
    }

    this.ensureStream();
    this.stream?.write(payload);
    this.size += bytes;
  }

  async flush(): Promise<void> {
    const stream = this.stream;
    this.stream = null;
    if (stream) {
      this.pendingFlushes.push(this.endStream(stream));
    }
    if (this.pendingFlushes.length > 0) {
      await Promise.all(this.pendingFlushes);
      this.pendingFlushes = [];
    }
  }

  private endStream(stream: WriteStream): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => resolve();
      stream.once('error', done);
      stream.end(done);
    });
  }

  private ensureStream(): void {
    if (this.stream) {
      return;
    }

    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    // Open the descriptor synchronously and hand it to the stream. This avoids
    // a create/open race where rotation could rename an empty file while the
    // first asynchronous open was still pending.
    const fd = openSync(this.filePath, 'a', 0o600);
    this.size = statSync(this.filePath).size;

    const stream = createWriteStream(this.filePath, {
      fd,
      flags: 'a',
      mode: 0o600,
      autoClose: true
    });
    stream.on('error', () => {
      // Disk-full/EPERM must not crash the server; the console sink still works.
      if (this.stream === stream) {
        this.stream = null;
      }
    });
    this.stream = stream;

    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Best effort on filesystems that do not support chmod.
    }
  }

  private rotate(): void {
    const stream = this.stream;
    this.stream = null;
    if (stream) {
      this.pendingFlushes.push(this.endStream(stream));
    }

    const oldest = `${this.filePath}.${this.maxFiles}`;
    try {
      rmSync(oldest, { force: true });
    } catch {
      // Ignore; a failed cleanup must not break logging.
    }

    for (let index = this.maxFiles - 1; index >= 1; index -= 1) {
      const source = `${this.filePath}.${index}`;
      if (existsSync(source)) {
        renameSync(source, `${this.filePath}.${index + 1}`);
      }
    }

    if (existsSync(this.filePath)) {
      renameSync(this.filePath, `${this.filePath}.1`);
    }

    this.size = 0;
  }
}
