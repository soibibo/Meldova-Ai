/**
 * A provider adapter with no network, for tests and for `MELDOVA_STUB_PROVIDER`.
 * Deltas are produced on a short timer so batching and cancellation are
 * exercised the same way a real provider exercises them.
 */
import type {
  ModelSummary,
  ProviderAdapter,
  StreamFinish,
  StreamHandle,
  StreamOptions,
} from './types';

export interface StubAdapterOptions {
  /** Text produced, one delta per character unless `chunks` is given. */
  chunks?: string[];
  /** Delay between deltas. */
  delayMs?: number;
  /** Fail after this many deltas with this message. */
  failAfter?: number;
  failMessage?: string;
  defaultModel?: string;
  usage?: { inputTokens: number; outputTokens: number };
}

export class StubAdapter implements ProviderAdapter {
  readonly id = 'stub';
  readonly kind = 'openai-compatible' as const;
  readonly defaultModel: string | null;
  #options: StubAdapterOptions;

  constructor(options: StubAdapterOptions = {}) {
    this.#options = options;
    this.defaultModel = options.defaultModel ?? 'stub-1';
  }

  async listModels(): Promise<ModelSummary[]> {
    return [
      {
        id: this.defaultModel ?? 'stub-1',
        label: 'Stub model',
        capabilities: { tools: false, vision: false, contextLength: 8192, streaming: true },
      },
    ];
  }

  describe() {
    return { kind: this.kind, baseUrl: 'http://stub.invalid/v1', hasKey: false };
  }

  async stream(options: StreamOptions): Promise<StreamHandle> {
    const chunks = this.#options.chunks ?? ['Hello', ' ', 'world'];
    const delay = this.#options.delayMs ?? 2;
    const failAfter = this.#options.failAfter;
    const failed = options.signal;

    let produced = 0;

    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    const text = (async function* generate() {
      for (const chunk of chunks) {
        if (failed.aborted) return;
        if (failAfter !== undefined && produced >= failAfter) {
          throw new Error(options.signal.reason instanceof Error ? options.signal.reason.message : 'stub failure');
        }
        produced += 1;
        yield chunk;
        await sleep(delay);
      }
    })();

    return {
      text,
      result: async (): Promise<StreamFinish> => {
        // Drain if the consumer never did, so result() cannot hang.
        try {
          for await (const _ of text) void _;
        } catch {
          // A failure is reported through the thrown error below.
        }
        if (failAfter !== undefined && produced >= failAfter) {
          throw new Error(this.#options.failMessage ?? 'stub failure');
        }
        return {
          finishReason: options.signal.aborted ? 'cancelled' : 'stop',
          usage: this.#options.usage ?? { inputTokens: 3, outputTokens: produced },
        };
      },
      close: async () => undefined,
    };
  }
}
