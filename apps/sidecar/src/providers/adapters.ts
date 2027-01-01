/**
 * Provider adapters over the Vercel AI SDK.
 *
 * Covered kinds:
 * - openai / openai-compatible: createOpenAICompatible (covers OpenAI, Groq,
 *   OpenRouter, DeepSeek, Ollama, LM Studio and any mirror of the chat API)
 * - anthropic
 * - google
 *
 * The adapter is deliberately thin. It maps our messages to the SDK's, streams
 * text deltas, and reports usage and finish reason. Provider-specific quirks
 * are the SDK's problem; our problem is cancellation and never leaking a key.
 */
import { streamText } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import type {
  Capabilities,
  ModelSummary,
  ProviderAdapter,
  StreamFinish,
  StreamHandle,
  StreamOptions,
} from './types';

export interface AdapterConfig {
  id: string;
  kind: 'openai' | 'openai-compatible' | 'anthropic' | 'google';
  label: string;
  baseUrl: string | null;
  defaultModel: string | null;
  /** Read from Credential Manager by the shell, held only for this turn. */
  apiKey: string | null;
  /** Extra headers a user configured; never logged. */
  headers?: Record<string, string>;
  /** Vision capability, read from provider config. */
  vision?: boolean;
  /** Tools capability, read from provider config. */
  tools?: boolean;
}

const DEFAULT_BASE: Record<AdapterConfig['kind'], string | null> = {
  openai: 'https://api.openai.com/v1',
  'openai-compatible': null,
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
};

/** Conservative offsets so the UI can warn before a context overflow. */
const CONSERVATIVE_CONTEXT = 128_000;

function capabilitiesFor(
  kind: AdapterConfig['kind'],
  config?: { vision?: boolean; tools?: boolean }
): Capabilities {
  return {
    // Phase 1 does not send tools yet; the flag is honest about that.
    tools: config?.tools ?? false,
    vision: config?.vision ?? kind !== 'openai-compatible',
    contextLength: CONSERVATIVE_CONTEXT,
    streaming: true,
  };
}

export class SdkAdapter implements ProviderAdapter {
  readonly id: string;
  readonly kind: AdapterConfig['kind'];
  readonly defaultModel: string | null;
  #config: AdapterConfig;

  constructor(config: AdapterConfig) {
    this.#config = config;
    this.id = config.id;
    this.kind = config.kind;
    this.defaultModel = config.defaultModel;
  }

  describe() {
    return {
      kind: this.kind,
      baseUrl: this.baseUrl(),
      hasKey: this.#config.apiKey !== null && this.#config.apiKey !== '',
    };
  }

  baseUrl(): string | null {
    return this.#config.baseUrl ?? DEFAULT_BASE[this.kind];
  }

  /** Build the SDK model object for a model id. */
  #model(modelId: string) {
    const baseURL = this.baseUrl() ?? undefined;
    const apiKey = this.#config.apiKey ?? undefined;
    const headers = this.#config.headers;

    switch (this.kind) {
      case 'anthropic': {
        const provider = createAnthropic({
          ...(baseURL ? { baseURL } : {}),
          ...(apiKey ? { apiKey } : {}),
          ...(headers ? { headers } : {}),
        });
        return provider(modelId);
      }
      case 'google': {
        const provider = createGoogle({
          ...(baseURL ? { baseURL } : {}),
          ...(apiKey ? { apiKey } : {}),
          ...(headers ? { headers } : {}),
        } as Parameters<typeof createGoogle>[0]);
        return provider(modelId);
      }
      case 'openai':
      case 'openai-compatible':
      default: {
        const provider = createOpenAICompatible({
          name: 'meldova',
          baseURL: baseURL ?? 'https://api.openai.com/v1',
          ...(apiKey ? { apiKey } : {}),
          ...(headers ? { headers } : {}),
        });
        return provider(modelId);
      }
    }
  }

  /**
   * Ask the provider for its model catalogue. Only OpenAI-style endpoints
   * expose /models reliably; for the others we return the configured default so
   * the picker is never empty, and the user can type a model id directly.
   */
  async listModels(): Promise<ModelSummary[]> {
    const fallback: ModelSummary[] = this.defaultModel
      ? [{ id: this.defaultModel, label: null, capabilities: capabilitiesFor(this.kind) }]
      : [];

    if (this.kind === 'anthropic' || this.kind === 'google') return fallback;

    const base = this.baseUrl();
    if (!base) return fallback;

    try {
      const response = await fetch(`${base.replace(/\/$/, '')}/models`, {
        headers: {
          ...(this.#config.apiKey ? { Authorization: `Bearer ${this.#config.apiKey}` } : null),
          ...this.#config.headers,
        },
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) return fallback;
      const body = (await response.json()) as { data?: Array<{ id?: string; name?: string; pricing?: { prompt?: string | number; completion?: string | number } }> };
      const isFree = (entry: { id?: string; name?: string; pricing?: { prompt?: string | number; completion?: string | number } }) => {
        const id = (entry.id ?? entry.name ?? '').toLowerCase();
        if (id.includes(':free') || id.endsWith('-free') || id.includes('/free')) return true;
        const p = entry.pricing;
        if (p && (p.prompt === 0 || p.prompt === '0') && (p.completion === 0 || p.completion === '0')) return true;
        return false;
      };
      const models = (body.data ?? [])
        .map((entry) => {
          const id = entry.id ?? entry.name;
          if (typeof id !== 'string' || id.length === 0) return null;
          return { id, label: typeof entry.name === 'string' && entry.name !== id ? entry.name : null, free: isFree(entry) };
        })
        .filter((m): m is { id: string; label: string | null; free: boolean } => !!m)
        .sort((a, b) => {
          if (a.free !== b.free) return a.free ? -1 : 1;
          return a.id.localeCompare(b.id);
        })
        .slice(0, 2000)
        .map<ModelSummary>((m) => ({ id: m.id, label: m.label, capabilities: capabilitiesFor(this.kind) }));
      return models.length > 0 ? models : fallback;
    } catch {
      // A model list is a convenience; failing it must not break the chat.
      return fallback;
    }
  }

  async stream(options: StreamOptions): Promise<StreamHandle> {
    const model = this.#model(options.model);

    const _caps = capabilitiesFor(this.kind, {
      vision: this.#config.vision,
      tools: this.#config.tools,
    });

    const reasoning = options.reasoning && options.reasoning !== 'off' ? options.reasoning : undefined;
    const providerOptions = reasoning
      ? ({
          openai: { reasoningEffort: reasoning },
          anthropic: { thinking: { type: 'enabled', budgetTokens: reasoning === 'max' ? 16000 : reasoning === 'high' ? 8000 : reasoning === 'medium' ? 4000 : 1024 } },
          google: { thinkingConfig: { thinkingBudget: reasoning === 'max' ? 8192 : reasoning === 'high' ? 4096 : reasoning === 'medium' ? 2048 : 1024 } },
        } as any)
      : undefined;

    const result = streamText({
      model,
      messages: options.messages.map((message) => {
        const attachments = (message.attachments ?? []).filter((a) => typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:image/'));
        if (message.role === 'user' && attachments.length > 0) {
          return {
            role: 'user' as const,
            content: [
              { type: 'text' as const, text: message.content },
              ...attachments.map((a) => ({ type: 'image' as const, image: a.dataUrl })),
            ],
          };
        }
        return {
          role: message.role,
          content: message.content,
        };
      }) as any,
      abortSignal: options.signal,
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.maxTokens !== undefined ? { maxOutputTokens: options.maxTokens } : {}),
      ...(providerOptions ? { providerOptions } : {}),
      // Surface provider failures as thrown errors we can classify, rather than
      // silent retries that make a broken key look like a slow provider.
      maxRetries: 0,
    });

    const toAsync = (src: any): AsyncIterable<string> => ({
      async *[Symbol.asyncIterator]() {
        if (!src) return;
        for await (const part of src) {
          if (typeof part === 'string') { yield part; continue; }
          const t = (part?.type || '').toString();
          if (t === 'text-delta' || t === 'text') {
            const delta = part.textDelta ?? part.text ?? part.delta ?? '';
            if (typeof delta === 'string' && delta) yield delta;
          }
        }
      },
    });

    const splitFull = (full: any): { text: AsyncIterable<string>; reasoning: AsyncIterable<string> } => {
      const textQ: string[] = [];
      const reasonQ: string[] = [];
      let done = false;
      let err: any = null;
      const waiters = new Set<() => void>();
      const wake = () => { for (const w of waiters) w(); waiters.clear(); };
      const push = (q: string[], v: string) => { if (v) { q.push(v); wake(); } };

      (async () => {
        try {
          for await (const part of full as any) {
            const t = (part?.type || '').toString();
            if (t === 'text-delta' || t === 'text') {
              const delta = (part as any).textDelta ?? (part as any).text ?? (part as any).delta ?? '';
              if (typeof delta === 'string') push(textQ, delta);
            } else if (t === 'reasoning-delta' || t === 'reasoning' || t === 'reasoning-start' || t === 'reasoning-end') {
              const delta = (part as any).textDelta ?? (part as any).text ?? (part as any).delta ?? (part as any).reasoning ?? '';
              if (typeof delta === 'string') push(reasonQ, delta);
            }
          }
        } catch (e) {
          err = e;
        } finally {
          done = true;
          wake();
        }
      })();

      const mk = (q: string[]): AsyncIterable<string> => ({
        async *[Symbol.asyncIterator]() {
          for (;;) {
            if (q.length > 0) { yield q.shift() as string; continue; }
            if (err) throw err;
            if (done) return;
            await new Promise<void>((r) => { waiters.add(r); });
          }
        },
      });

      return { text: mk(textQ), reasoning: mk(reasonQ) };
    };

    const anyResult = result as any;
    const full = anyResult.fullStream;
    const split = full ? splitFull(full) : null;

    return {
      text: split ? split.text : (anyResult.textStream ?? toAsync(anyResult.textStream)),
      reasoning: split ? split.reasoning : (anyResult.reasoningText ? toAsync(anyResult.reasoningText) : undefined),
      result: async (): Promise<StreamFinish> => {
        // The SDK exposes these as PromiseLike; settle each independently so a
        // failure in one does not lose the other.
        const [usage, finishReason] = await Promise.all([
          Promise.resolve(result.usage).catch(() => null),
          Promise.resolve(result.finishReason).catch(() => null),
        ]);
        return {
          finishReason: finishReason ?? null,
          usage: usage
            ? {
                inputTokens: usage.inputTokens ?? null,
                outputTokens: usage.outputTokens ?? null,
              }
            : null,
        };
      },
      close: async () => {
        try {
          (result as any).consumeStream?.();
        } catch {
          // ignore
        }
      },
    };
  }
}
