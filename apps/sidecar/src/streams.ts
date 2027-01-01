/**
 * Streaming turns.
 *
 * One registry per sidecar process. A turn starts, replies with an id
 * immediately, then emits batched deltas and exactly one terminal frame
 * (finish or error). Cancelling aborts the adapter, which stops the network
 * read and settles the turn as `cancelled`.
 *
 * Design notes:
 * - Deltas are batched on a short timer. One frame per token floods the pipe
 *   and the UI; a 30 ms window keeps text smooth without churn.
 * - Every stream ends with exactly one terminal frame. A consumer that stops
 *   reading must still see the stream close, or the Rust side waits forever.
 * - Errors are reported by code and message only. Provider headers, request
 *   bodies and keys never reach this module.
 */
import { randomUUID } from 'node:crypto';
import type {
  ChatStartParams,
  StreamDeltaParams,
  StreamErrorParams,
  StreamFinishParams,
  StreamReasoningDeltaParams,
} from '@meldova/shared';

/**
 * What the registry knows about a new turn. The conversation id belongs to the
 * caller, which is why this is not ChatStartResult.
 */
export interface StreamStarted {
  streamId: string;
  providerId: string;
  model: string;
}
import type { ProviderAdapter, StreamHandle } from './providers/types';
import { createLogger, errorFields } from './log';

const log = createLogger({ component: 'streams' });

/** How long deltas accumulate before a frame is emitted. */
const BATCH_MS = 30;
/** Turns that outlive this are cancelled, so a hung provider cannot leak. */
const MAX_STREAM_MS = 10 * 60 * 1000;
/** Cap concurrent turns; a runaway client must not spawn unbounded calls. */
const MAX_CONCURRENT = 4;

export interface StreamEvents {
  delta(params: StreamDeltaParams): void;
  reasoningDelta(params: StreamReasoningDeltaParams): void;
  finish(params: StreamFinishParams): void;
  error(params: StreamErrorParams): void;
}

export interface StreamRegistryOptions {
  events: StreamEvents;
  /** `apiKey` is the per-turn key supplied by the shell, never stored here. */
  resolveAdapter(providerId: string, apiKey: string | null): Promise<ProviderAdapter>;
  batchMs?: number;
  maxDurationMs?: number;
}

interface ActiveStream {
  id: string;
  controller: AbortController;
  timer: NodeJS.Timeout;
  cancelled: boolean;
}

export class StreamRegistry {
  #active = new Map<string, ActiveStream>();
  #options: StreamRegistryOptions;

  constructor(options: StreamRegistryOptions) {
    this.#options = options;
  }

  /** Number of turns in flight. Exposed for tests and diagnostics. */
  get size(): number {
    return this.#active.size;
  }

  /**
   * Begin a turn. Resolves as soon as the stream is registered, not when it
   * ends; the caller (chat.start) replies with the id straight away.
   */
  async start(
    params: ChatStartParams,
    /**
     * Called synchronously once the turn has an id but before any frame is
     * emitted, so the caller can record the stream before the first delta.
     */
    onStarted?: (started: StreamStarted) => void,
  ): Promise<StreamStarted> {
    if (this.#active.size >= MAX_CONCURRENT) {
      throw new Error('too many streams running; wait for one to finish');
    }

    const adapter = await this.#options.resolveAdapter(params.providerId, params.apiKey ?? null);
    const model = params.model ?? adapter.defaultModel;
    if (!model) {
      throw new Error(`provider ${params.providerId} has no model and none was given`);
    }

    const id = randomUUID();
    const controller = new AbortController();
    const stream: ActiveStream = {
      id,
      controller,
      cancelled: false,
      // Hard stop for a provider that never finishes.
      timer: setTimeout(() => {
        log.warn('stream exceeded its maximum duration', { streamId: id });
        controller.abort(new Error('timeout'));
      }, this.#options.maxDurationMs ?? MAX_STREAM_MS),
    };
    this.#active.set(id, stream);

    const started: StreamStarted = { streamId: id, providerId: params.providerId, model };
    onStarted?.(started);

    // Run detached: the caller gets the id now, the turn reports by event.
    void this.#run(stream, adapter, model, params);

    return started;
  }

  /** Stop a turn. Unknown ids are ignored: cancelling twice is not an error. */
  cancel(streamId: string): { cancelled: boolean } {
    const stream = this.#active.get(streamId);
    if (!stream) return { cancelled: false };
    stream.cancelled = true;
    stream.controller.abort(new Error('cancelled by user'));
    return { cancelled: true };
  }

  /** Abort everything, used on shutdown so no turn outlives the app. */
  cancelAll(): void {
    for (const stream of this.#active.values()) {
      stream.cancelled = true;
      stream.controller.abort(new Error('shutting down'));
    }
  }

  async #run(
    stream: ActiveStream,
    adapter: ProviderAdapter,
    model: string,
    params: ChatStartParams,
  ): Promise<void> {
    let handle: StreamHandle | null = null;
    try {
      handle = await adapter.stream({
        model,
        messages: params.messages,
        signal: stream.controller.signal,
        reasoning: params.reasoning,
      });

      let buffer = '';
      let lastFlush = Date.now();
      const flush = (force: boolean) => {
        if (!buffer) return;
        const now = Date.now();
        if (!force && now - lastFlush < (this.#options.batchMs ?? BATCH_MS)) return;
        this.#emitDelta(stream, buffer);
        buffer = '';
        lastFlush = now;
      };

      const reasoningTask = (async () => {
        if (!handle?.reasoning) return;
        let rbuf = '';
        let rlast = Date.now();
        const rflush = (force: boolean) => {
          if (!rbuf) return;
          const now = Date.now();
          if (!force && now - rlast < (this.#options.batchMs ?? BATCH_MS)) return;
          this.#emitReasoningDelta(stream, rbuf);
          rbuf = '';
          rlast = now;
        };
        try {
          for await (const d of handle.reasoning) {
            if (stream.cancelled) break;
            rbuf += d;
            rflush(false);
          }
          rflush(true);
        } catch {
          // reasoning stream errors must not kill the main text stream
        }
      })();

      for await (const delta of handle.text) {
        if (stream.cancelled) break;
        buffer += delta;
        flush(false);
      }
      flush(true);
      await reasoningTask;

      const result = await handle.result();
      this.#settle(stream, {
        streamId: stream.id,
        finishReason: result.finishReason,
        usage: result.usage,
        cancelled: stream.cancelled,
      });
    } catch (err) {
      this.#fail(stream, err);
    } finally {
      try {
        await handle?.close();
      } catch (closeErr) {
        log.warn('stream close failed', { streamId: stream.id, ...errorFields(closeErr) });
      }
      this.#release(stream.id);
    }
  }

  #emitDelta(stream: ActiveStream, text: string): void {
    try {
      this.#options.events.delta({ streamId: stream.id, text });
    } catch (err) {
      log.error('delta emission failed', errorFields(err));
    }
  }

  #emitReasoningDelta(stream: ActiveStream, text: string): void {
    try {
      this.#options.events.reasoningDelta({ streamId: stream.id, text });
    } catch (err) {
      log.error('reasoning delta emission failed', errorFields(err));
    }
  }

  /** Exactly one terminal frame per stream. */
  #settle(stream: ActiveStream, params: StreamFinishParams): void {
    if (!this.#active.has(stream.id)) return;
    try {
      this.#options.events.finish(params);
    } catch (err) {
      log.error('finish emission failed', errorFields(err));
    }
  }

  #fail(stream: ActiveStream, err: unknown): void {
    if (!this.#active.has(stream.id)) return;

    if (stream.cancelled) {
      // A cancel surfaces as an abort inside the adapter; that is a normal
      // finish, not a failure to show the user.
      this.#settle(stream, {
        streamId: stream.id,
        finishReason: null,
        usage: null,
        cancelled: true,
      });
      return;
    }

    const classified = classifyError(err);
    log.warn('stream failed', { streamId: stream.id, code: classified.code });
    try {
      this.#options.events.error({ streamId: stream.id, ...classified });
    } catch (emitErr) {
      log.error('error emission failed', errorFields(emitErr));
    }
  }

  #release(id: string): void {
    const stream = this.#active.get(id);
    if (!stream) return;
    clearTimeout(stream.timer);
    this.#active.delete(id);
  }
}

/**
 * Turn a provider or network failure into a code and a message that is safe
 * to display. Never includes headers, request bodies or credentials.
 */
export function classifyError(err: unknown): {
  code: string;
  message: string;
  retryAfterMs: number | null;
} {
  const text = err instanceof Error ? err.message : String(err);
  const status = /(\d{3})/.exec(text)?.[1];
  const retry = /retry after (\d+)\s*s/i.exec(text);

  if (err instanceof Error && err.name === 'AbortError') {
    return { code: 'cancelled', message: 'The request was cancelled.', retryAfterMs: null };
  }
  if (status === '401' || status === '403') {
    return { code: 'auth_failed', message: 'The provider rejected the API key.', retryAfterMs: null };
  }
  if (status === '429') {
    return {
      code: 'rate_limited',
      message: 'The provider is rate limiting requests. Try again shortly.',
      retryAfterMs: retry ? Number(retry[1]) * 1000 : 15_000,
    };
  }
  if (status === '404') {
    return { code: 'model_not_found', message: 'The provider has no such model at this endpoint.', retryAfterMs: null };
  }
  if (status && Number(status) >= 500) {
    return { code: 'provider_unavailable', message: 'The provider is having trouble. Try again.', retryAfterMs: 5_000 };
  }
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network/i.test(text)) {
    return { code: 'network_error', message: 'Could not reach the provider. Check the base URL and your connection.', retryAfterMs: 2_000 };
  }
  return { code: 'provider_error', message: text.slice(0, 300) || 'The request failed.', retryAfterMs: null };
}
