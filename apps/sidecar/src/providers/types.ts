/**
 * What every provider must implement.
 *
 * The streaming registry only knows this interface, so a new provider kind is a
 * new file here and nothing else. Adapters receive an AbortSignal and must
 * honour it: cancelling is part of phase 1's acceptance, not an extra.
 */
import type { ProviderKind } from '@meldova/shared';

export interface ChatAttachment {
  name: string;
  dataUrl: string;
  type: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  attachments?: ChatAttachment[];
}

export interface Capabilities {
  tools: boolean;
  vision: boolean;
  /** Maximum context in tokens, when the provider reports it. */
  contextLength: number | null;
  streaming: boolean;
}

export interface ModelSummary {
  id: string;
  /** Human label when the provider gives one. */
  label: string | null;
  capabilities: Capabilities;
}

export interface StreamOptions {
  model: string;
  messages: ChatMessage[];
  signal: AbortSignal;
  temperature?: number;
  maxTokens?: number;
  reasoning?: 'off' | 'low' | 'medium' | 'high' | 'max';
}

export interface UsageSummary {
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface StreamFinish {
  finishReason: string | null;
  usage: UsageSummary | null;
}

/** An in-flight turn. `text` yields deltas; `result` resolves at the end. */
export interface StreamHandle {
  text: AsyncIterable<string>;
  /** Optional reasoning/thought deltas (when model/provider exposes them). */
  reasoning?: AsyncIterable<string>;
  result(): Promise<StreamFinish>;
  /** Release network resources. Safe to call after the stream settles. */
  close(): Promise<void>;
}

export interface ProviderAdapter {
  readonly id: string;
  readonly kind: ProviderKind;
  /** Model used when the caller does not name one. */
  readonly defaultModel: string | null;

  listModels(): Promise<ModelSummary[]>;
  stream(options: StreamOptions): Promise<StreamHandle>;
  /** Who this is, for the Test connection button. */
  describe(): { kind: ProviderKind; baseUrl: string | null; hasKey: boolean };
}

export class AdapterError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'AdapterError';
    this.code = code;
  }
}
