/**
 * Newline-delimited JSON-RPC 2.0 over a pair of byte streams.
 *
 * Frames are separated by one LF. A frame larger than MAX_FRAME_BYTES fails the
 * request and the connection is closed: a broken stream cannot be resynchronised
 * safely, and the shell will restart us.
 */
import { MAX_FRAME_BYTES, RPC_ERRORS, type JsonRpcId } from '@meldova/shared';
import { createLogger, errorFields } from './log';

const log = createLogger({ component: 'transport' });

export type Handler = (params: unknown) => Promise<unknown> | unknown;

export class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}

type Incoming =
  | { kind: 'request'; id: JsonRpcId; method: string; params: unknown }
  | { kind: 'notification'; method: string; params: unknown }
  | { kind: 'invalid'; id: JsonRpcId | null; code: number; message: string };

function parseLine(line: string): Incoming | null {
  if (line.trim() === '') return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { kind: 'invalid', id: null, code: RPC_ERRORS.PARSE, message: 'Parse error' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { kind: 'invalid', id: null, code: RPC_ERRORS.INVALID_REQUEST, message: 'Invalid Request' };
  }
  const frame = value as Record<string, unknown>;
  if (frame.jsonrpc !== '2.0' || typeof frame.method !== 'string') {
    const rawId = frame.id;
    const id = typeof rawId === 'number' || typeof rawId === 'string' ? rawId : null;
    return { kind: 'invalid', id, code: RPC_ERRORS.INVALID_REQUEST, message: 'Invalid Request' };
  }
  const rawId = frame.id;
  const params = frame.params;
  if (rawId === undefined) {
    return { kind: 'notification', method: frame.method, params };
  }
  if (typeof rawId !== 'number' && typeof rawId !== 'string') {
    return { kind: 'invalid', id: null, code: RPC_ERRORS.INVALID_REQUEST, message: 'Invalid Request id' };
  }
  return { kind: 'request', id: rawId, method: frame.method, params };
}

export interface TransportOptions {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  handlers: Map<string, Handler>;
  onExit: (reason: string, code?: number) => void;
}

export class RpcTransport {
  #buffer = '';
  #closed = false;
  #options: TransportOptions;

  constructor(options: TransportOptions) {
    this.#options = options;
  }

  start(): void {
    this.#options.input.setEncoding('utf8');
    this.#options.input.on('data', (chunk: string) => this.#onData(chunk));
    this.#options.input.on('end', () => {
      // The shell closed our stdin: it is shutting down or we were orphaned.
      log.info('stdin closed');
      this.#options.onExit('stdin_closed', 0);
    });
    this.#options.input.on('error', (err) => {
      log.error('stdin error', errorFields(err));
      this.#options.onExit('stdin_error', 1);
    });
  }

  /** Send a notification. Never throws: a dead pipe is handled by onExit. */
  notify(method: string, params?: unknown): void {
    this.#write({ jsonrpc: '2.0', method, params });
  }

  #write(frame: unknown): void {
    if (this.#closed) return;
    const line = JSON.stringify(frame) + '\n';
    try {
      this.#options.output.write(line);
    } catch (err) {
      log.error('stdout write failed', errorFields(err));
      this.#options.onExit('stdout_error', 1);
    }
  }

  #reply(id: JsonRpcId, result: unknown): void {
    this.#write({ jsonrpc: '2.0', id, result: result ?? null });
  }

  #fail(id: JsonRpcId | null, code: number, message: string, data?: unknown): void {
    this.#write({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  }

  #onData(chunk: string): void {
    if (this.#closed) return;
    this.#buffer += chunk;
    let newline = this.#buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      void this.#dispatch(line);
      newline = this.#buffer.indexOf('\n');
    }
    if (this.#buffer.length > MAX_FRAME_BYTES) {
      log.error('frame too large; closing connection', { bytes: this.#buffer.length });
      this.#fail(null, RPC_ERRORS.INVALID_REQUEST, 'Frame too large');
      this.#closed = true;
      this.#options.onExit('frame_too_large', 1);
    }
  }

  async #dispatch(line: string): Promise<void> {
    const incoming = parseLine(line);
    if (incoming === null) return;
    if (incoming.kind === 'invalid') {
      this.#fail(incoming.id, incoming.code, incoming.message);
      return;
    }

    const handler = this.#options.handlers.get(incoming.method);
    if (!handler) {
      if (incoming.kind === 'request') {
        this.#fail(incoming.id, RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${incoming.method}`);
      } else {
        log.debug('ignoring unknown notification', { method: incoming.method });
      }
      return;
    }

    try {
      const result = await handler(incoming.params);
      if (incoming.kind === 'request') this.#reply(incoming.id, result);
    } catch (err) {
      const code = err instanceof RpcError ? err.code : RPC_ERRORS.INTERNAL;
      const message = err instanceof Error ? err.message : 'Internal error';
      if (!(err instanceof RpcError)) log.error('handler failed', { method: incoming.method, ...errorFields(err) });
      if (incoming.kind === 'request') {
        this.#fail(incoming.id, code, message, err instanceof RpcError ? err.data : undefined);
      }
    }
  }
}
