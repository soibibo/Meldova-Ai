/**
 * Spawns the built sidecar the way the Rust shell does: a child process whose
 * stdin carries requests and whose stdout carries protocol frames.
 * Run `pnpm build` in apps/sidecar first (the root `dev` script does this).
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@meldova/shared';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.resolve(here, '..', 'dist', 'main.cjs');
const exists = existsSync(entry);

class Client {
  child: ChildProcessWithoutNullStreams;
  frames: Record<string, unknown>[] = [];
  stderr = '';
  #nextId = 1;
  #waiters = new Map<number | string, (frame: Record<string, unknown>) => void>();
  #buffer = '';

  constructor(dbPath: string) {
    // Same flags the shell uses: the Node experimental warning for node:sqlite
    // would otherwise put a non-JSON line on stderr ahead of our own logs.
    this.child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', entry], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, MELDOVA_LOG_LEVEL: 'debug' },
      windowsHide: true,
    });
    this.child.stdin.setDefaultEncoding('utf8');
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.#onData(chunk));
    this.child.stderr.on('data', (chunk: string) => (this.stderr += chunk));
    this.dbPath = dbPath;
  }

  dbPath: string;

  #onData(chunk: string): void {
    this.#buffer += chunk;
    let i = this.#buffer.indexOf('\n');
    while (i !== -1) {
      const line = this.#buffer.slice(0, i).trim();
      this.#buffer = this.#buffer.slice(i + 1);
      if (line) {
        const frame = JSON.parse(line);
        this.frames.push(frame);
        const waiter = frame.id !== undefined ? this.#waiters.get(frame.id) : undefined;
        if (waiter) {
          this.#waiters.delete(frame.id);
          waiter(frame);
        }
      }
      i = this.#buffer.indexOf('\n');
    }
  }

  waitForFrame(method: string, timeoutMs = 10_000): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const found = this.frames.find((f) => f.method === method);
        if (found) {
          clearInterval(timer);
          resolve(found);
        } else if (Date.now() - started > timeoutMs) {
          clearInterval(timer);
          reject(new Error(`timed out waiting for ${method}`));
        }
      }, 25);
    });
  }

  request(method: string, params?: unknown): Promise<Record<string, unknown>> {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 10_000);
      this.#waiters.set(id, (frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  handshake(): Promise<Record<string, unknown>> {
    return this.request('sidecar.handshake', {
      protocolVersion: PROTOCOL_VERSION,
      shellVersion: '0.1.0-test',
      databasePath: this.dbPath,
      logDir: path.dirname(this.dbPath),
    });
  }
}

describe.skipIf(!exists)('sidecar process over stdio', () => {
  let dir: string;
  const clients: Client[] = [];

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'meldova-e2e-'));
  });

  afterAll(async () => {
    // Wait for each child to actually exit: SQLite's WAL files stay locked on
    // Windows for a moment after the process is signalled, which makes the
    // directory removal fail.
    await Promise.all(
      clients.map(
        (c) =>
          new Promise<void>((resolve) => {
            // Killing an already-exited process throws; that is already success.
            if (c.child.exitCode !== null || c.child.signalCode !== null) return resolve();
            const done = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(done, 3000);
            c.child.once('exit', done);
            try {
              c.child.kill();
            } catch {
              done();
            }
          }),
      ),
    );

    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  });

  const connect = async (name = 'meldova.db') => {
    const client = new Client(path.join(dir, name));
    clients.push(client);
    await client.waitForFrame('sidecar.ready');
    return client;
  };

  it('announces readiness with its versions', async () => {
    const client = await connect();
    const ready = await client.waitForFrame('sidecar.ready');
    const params = ready.params as Record<string, unknown>;
    expect(params.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(params.nodeVersion).toBe(process.versions.node);
    client.child.kill();
  });

  it('handshakes, migrates and answers ping', async () => {
    const client = await connect();
    const hs = await client.handshake();
    expect(hs.error).toBeUndefined();
    expect(hs.result).toEqual({ protocolVersion: PROTOCOL_VERSION, sidecarVersion: expect.any(String) });
    await client.waitForFrame('db.migrated');

    const ping = await client.request('sidecar.ping');
    expect((ping.result as { pong: boolean }).pong).toBe(true);
    client.child.kill();
  });

  it('rejects a protocol mismatch', async () => {
    const client = await connect();
    const res = await client.request('sidecar.handshake', {
      protocolVersion: PROTOCOL_VERSION + 99,
      shellVersion: 'x',
      databasePath: path.join(dir, 'other.db'),
      logDir: dir,
    });
    expect((res.error as { code: number }).code).toBe(-32602);
    client.child.kill();
  });

  it('exits when stdin closes, leaving no process behind', async () => {
    const client = await connect();
    await client.handshake();
    const exited = new Promise<number | null>((resolve) => client.child.on('exit', (code) => resolve(code)));
    client.child.stdin.end();
    const code = await Promise.race([
      exited,
      new Promise<number | null>((_, reject) => setTimeout(() => reject(new Error('did not exit')), 5000)),
    ]);
    expect(code).toBe(0);
  });

  it('exits on an explicit shutdown request', async () => {
    const client = await connect();
    await client.handshake();
    const exited = new Promise<number | null>((resolve) => client.child.on('exit', (code) => resolve(code)));
    await client.request('sidecar.shutdown');
    expect(await exited).toBe(0);
  });

  it('writes logs to stderr only, with a JSON shape', async () => {
    const client = await connect();
    await client.handshake();
    await new Promise((r) => setTimeout(r, 100));
    expect(client.stderr.length).toBeGreaterThan(0);

    const lines = client.stderr
      .trim()
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    // Our own records are JSON. Anything Node itself prints (a runtime warning)
    // is allowed through as long as it is not mistaken for a log record - but
    // it must not appear at all now that warnings are disabled.
    const foreign = lines.filter((line) => !line.startsWith('{'));
    expect(foreign).toEqual([]);

    const records = lines.map((line) => JSON.parse(line));
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      expect(record).toHaveProperty('level');
      expect(record).toHaveProperty('msg');
      expect(record).toHaveProperty('t');
    }
    // Stdout carries protocol frames only, never log lines.
    expect(client.frames.every((f) => f.jsonrpc === '2.0')).toBe(true);
    client.child.kill();
  });
});

describe.skipIf(exists)('sidecar process over stdio (skipped)', () => {
  it('requires a build first', () => {
    expect(exists).toBe(false);
  });
});
