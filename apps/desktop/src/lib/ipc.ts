/**
 * The only place the UI is allowed to touch Tauri.
 *
 * Commands are named here once so their argument and result shapes can be
 * typed and checked against the Rust side. Outside a Tauri window (unit tests,
 * a plain browser for layout work) every call resolves through a mock backend
 * so the shell can be developed and tested without the native build.
 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { z } from 'zod';
import {
  BUILTIN_PROVIDER_IDS,
  ConversationDetail as ConversationDetailSchema,
  ConversationRecord as ConversationRecordSchema,
  ModelSummary as ModelSummarySchema,
  PROVIDER_PRESETS,
  SidecarReadyParams,
  deriveConversationTitle,
  type ConversationDetail,
  type ConversationRecord,
  type LogLevel,
  type MessageRecord,
  type ModelSummary,
  type ProviderConfig,
  type ProviderKind,
} from '@meldova/shared';

export const Command = {
  sidecarStatus: 'sidecar_status',
  sidecarRestart: 'sidecar_restart',
  sidecarPing: 'sidecar_ping',
  appInfo: 'app_info',
  secretStatus: 'secret_status',
  secretSet: 'secret_set',
  secretDelete: 'secret_delete',
  secretHas: 'secret_has',
  databasePath: 'database_path',
  openDataDir: 'open_data_dir',
  openNativeTerminal: 'open_native_terminal',
  providerList: 'provider_list',
  providerSave: 'provider_save',
  providerRemove: 'provider_remove',
  providerSetKey: 'provider_set_key',
  providerTestConnection: 'provider_test_connection',
  chatStart: 'chat_start',
  chatCancel: 'chat_cancel',
  modelsList: 'models_list',
  conversationsList: 'conversations_list',
  conversationsGet: 'conversations_get',
  conversationsRemove: 'conversations_remove',
} as const;

/** Tauri event name carrying stream frames from the shell to the window. */
export const STREAM_EVENT = 'meldova://stream';

export type SidecarState = 'starting' | 'ready' | 'offline' | 'restarting' | 'stopped';

export const SidecarStatusSchema = z.object({
  state: z.enum(['starting', 'ready', 'offline', 'restarting', 'stopped']),
  ready: SidecarReadyParams.nullable(),
  restarts: z.number().int().nonnegative(),
  lastExit: z
    .object({
      code: z.number().int().nullable(),
      reason: z.string(),
      at: z.string(),
    })
    .nullable(),
  /** True once the sidecar has accepted the handshake. */
  handshaked: z.boolean(),
  error: z.string().nullable(),
});
export type SidecarStatus = z.infer<typeof SidecarStatusSchema>;

export const AppInfoSchema = z.object({
  version: z.string(),
  tauriVersion: z.string(),
  platform: z.string(),
  arch: z.string(),
  dataDir: z.string(),
  logDir: z.string(),
  databasePath: z.string(),
  sidecarResource: z.string().nullable(),
});
export type AppInfo = z.infer<typeof AppInfoSchema>;

export const SecretStatusSchema = z.object({
  account: z.string(),
  present: z.boolean(),
  storeAvailable: z.boolean(),
});
export type SecretStatus = z.infer<typeof SecretStatusSchema>;

export interface SecretRequest {
  provider: string;
  field?: string;
}

export interface IpcBackend {
  [Command.sidecarStatus](): Promise<SidecarStatus>;
  [Command.sidecarRestart](): Promise<SidecarStatus>;
  [Command.sidecarPing](): Promise<{ latencyMs: number }>;
  [Command.appInfo](): Promise<AppInfo>;
  [Command.secretStatus](req: SecretRequest): Promise<SecretStatus>;
  [Command.secretSet](req: SecretRequest & { value: string }): Promise<SecretStatus>;
  [Command.secretDelete](req: SecretRequest): Promise<SecretStatus>;
  [Command.secretHas](req: SecretRequest): Promise<boolean>;
  [Command.databasePath](): Promise<string>;
  [Command.openDataDir](): Promise<void>;
  [Command.openNativeTerminal](cwd?: string | null): Promise<void>;
  [Command.providerList](): Promise<ProviderConfig[]>;
  [Command.providerSave](req: ProviderSaveRequest): Promise<ProviderConfig>;
  [Command.providerRemove](id: string): Promise<{ removed: boolean }>;
  [Command.providerSetKey](req: ProviderKeyRequest): Promise<ProviderConfig>;
  [Command.providerTestConnection](req: ProviderTestConnectionRequest): Promise<ProviderTestConnectionResult>;
  [Command.chatStart](req: ChatStartRequest): Promise<ChatStarted>;
  [Command.chatCancel](streamId: string): Promise<{ cancelled: boolean }>;
  [Command.modelsList](req: { providerId: string; apiKey?: string | null; kind?: string; baseUrl?: string | null }): Promise<ModelSummary[]>;
  [Command.conversationsList](): Promise<ConversationRecord[]>;
  [Command.conversationsGet](id: string): Promise<ConversationDetail>;
  [Command.conversationsRemove](id: string): Promise<{ removed: boolean }>;
}

export interface ChatStartRequest {
  providerId: string;
  model: string | null;
  conversationId: string | null;
  reasoning?: 'off' | 'low' | 'medium' | 'high' | 'max';
  messages: { role: 'system' | 'user' | 'assistant'; content: string; attachments?: { name: string; dataUrl: string; type: string }[] }[];
}

export interface ChatStarted {
  streamId: string;
  providerId: string;
  model: string;
  conversationId: string;
}

/** Frames the shell forwards from the sidecar to the window. */
export type StreamEvent =
  | { type: 'delta'; streamId: string; text: string }
  | { type: 'reasoning_delta'; streamId: string; text: string }
  | {
      type: 'finish';
      streamId: string;
      finishReason: string | null;
      usage: { inputTokens: number | null; outputTokens: number | null } | null;
      cancelled: boolean;
    }
  | { type: 'error'; streamId: string; code: string; message: string; retryAfterMs: number | null };

const StreamEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('delta'), streamId: z.string(), text: z.string() }),
  z.object({ type: z.literal('reasoning_delta'), streamId: z.string(), text: z.string() }),
  z.object({
    type: z.literal('finish'),
    streamId: z.string(),
    finishReason: z.string().nullable(),
    usage: z
      .object({
        inputTokens: z.number().int().nonnegative().nullable(),
        outputTokens: z.number().int().nonnegative().nullable(),
      })
      .nullable(),
    cancelled: z.boolean(),
  }),
  z.object({
    type: z.literal('error'),
    streamId: z.string(),
    code: z.string(),
    message: z.string(),
    retryAfterMs: z.number().int().nonnegative().nullable(),
  }),
]);

/** A provider as the sidecar stores it. Never contains a key value. */
export interface ProviderSaveRequest {
  id: string;
  kind: ProviderKind;
  label: string;
  baseUrl: string | null;
  defaultModel: string | null;
  enabled: boolean;
  vision?: boolean;
  tools?: boolean;
}

export interface ProviderKeyRequest {
  id: string;
  /** A new key to store, or null to leave it alone. Empty string clears it. */
  value: string | null;
}

export interface ProviderTestConnectionRequest {
  /** Saved provider id, used to fall back to a stored key. */
  id: string | null;
  kind: ProviderKind;
  baseUrl: string | null;
  defaultModel: string | null;
  /** Key typed into the form for this probe only; never stored. */
  apiKey: string | null;
}

export interface ProviderTestConnectionResult {
  success: boolean;
  message: string;
}

const ProviderTestConnectionResultSchema = z.object({
  success: z.boolean(),
  message: z.string(),
});

const ProviderSchema = z.object({
  id: z.string(),
  kind: z.enum(['openai', 'openai-compatible', 'anthropic', 'google']),
  label: z.string(),
  baseUrl: z.string().nullable(),
  defaultModel: z.string().nullable(),
  hasKey: z.boolean(),
  enabled: z.boolean(),
  builtin: z.boolean(),
  vision: z.boolean(),
  tools: z.boolean(),
  createdAt: z.string(),
});

const ProviderListSchema = z.array(ProviderSchema);

/** Validate what crossed the boundary, so a shape drift fails loudly here. */
export function parseProviders(value: unknown): ProviderConfig[] {
  return ProviderListSchema.parse(value);
}

export function parseProvider(value: unknown): ProviderConfig {
  return ProviderSchema.parse(value);
}

export class IpcError extends Error {
  readonly code: string;
  constructor(message: string, code = 'ipc_failed') {
    super(message);
    this.name = 'IpcError';
    this.code = code;
  }
}

export function isTauri(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== 'undefined'
  );
}

/**
 * Turn whatever Rust produced into a typed error. Rust commands reject with a
 * string code plus a message; Tauri may hand it back either way.
 */
export function toIpcError(err: unknown): IpcError {
  if (err instanceof IpcError) return err;
  if (typeof err === 'string') {
    const [code, ...rest] = err.split(':');
    return new IpcError(rest.join(':').trim() || err, (code ?? 'ipc_failed').trim());
  }
  if (err && typeof err === 'object' && 'message' in err) {
    const e = err as { message: unknown; code?: unknown };
    return new IpcError(String(e.message), typeof e.code === 'string' ? e.code : 'ipc_failed');
  }
  return new IpcError(String(err));
}

let backend: IpcBackend | null = null;

/** Replace the backend in tests. Pass null to fall back to automatic selection. */
export function setBackend(next: IpcBackend | null): void {
  backend = next;
}

export function getBackend(): IpcBackend {
  if (backend) return backend;
  backend = isTauri() ? tauriBackend() : mockBackend();
  return backend;
}

function tauriBackend(): IpcBackend {
  const invoke = <T>(cmd: string, args?: Record<string, unknown>): Promise<T> =>
    (tauriInvoke as unknown as (c: string, a?: Record<string, unknown>) => Promise<T>)(cmd, args).catch(
      (err) => {
        throw toIpcError(err);
      },
    );
  return {
    [Command.sidecarStatus]: () => invoke(Command.sidecarStatus),
    [Command.sidecarRestart]: () => invoke(Command.sidecarRestart),
    [Command.sidecarPing]: () => invoke(Command.sidecarPing),
    [Command.appInfo]: () => invoke(Command.appInfo),
    [Command.secretStatus]: (req) => invoke(Command.secretStatus, { req }),
    [Command.secretSet]: (req) => invoke(Command.secretSet, { req }),
    [Command.secretDelete]: (req) => invoke(Command.secretDelete, { req }),
    [Command.secretHas]: (req) => invoke(Command.secretHas, { req }),
    [Command.databasePath]: () => invoke(Command.databasePath),
    [Command.openDataDir]: () => invoke(Command.openDataDir),
    [Command.openNativeTerminal]: (cwd) => invoke(Command.openNativeTerminal, { cwd: cwd ?? null }),
    [Command.providerList]: async () => parseProviders(await invoke(Command.providerList)),
    [Command.providerSave]: async (req) =>
      parseProvider(await invoke(Command.providerSave, { req })),
    [Command.providerRemove]: (id) => invoke(Command.providerRemove, { id }),
    [Command.providerSetKey]: async (req) =>
      parseProvider(await invoke(Command.providerSetKey, { req })),
    [Command.providerTestConnection]: async (req) =>
      ProviderTestConnectionResultSchema.parse(
        await invoke(Command.providerTestConnection, { req }),
      ),
    [Command.chatStart]: async (req) => {
      const started = await invoke<{
        streamId: string;
        providerId: string;
        model: string;
        conversationId: string;
      }>(Command.chatStart, { req });
      return started;
    },
    [Command.chatCancel]: (streamId) =>
      invoke<{ cancelled: boolean }>(Command.chatCancel, { streamId }),
    [Command.modelsList]: async (req) => {
      const models = await invoke<ModelSummary[]>(Command.modelsList, { req });
      return z.array(ModelSummarySchema).parse(models);
    },
    [Command.conversationsList]: async () => {
      const list = await invoke<ConversationRecord[]>(Command.conversationsList);
      return z.array(ConversationRecordSchema).parse(list);
    },
    [Command.conversationsGet]: async (id) => {
      const detail = await invoke<ConversationDetail>(Command.conversationsGet, { id });
      return ConversationDetailSchema.parse(detail);
    },
    [Command.conversationsRemove]: (id) =>
      invoke<{ removed: boolean }>(Command.conversationsRemove, { id }),
  };
}

/** In-memory stand-in used by tests and when the page runs outside Tauri. */
export function mockBackend(overrides: Partial<IpcBackend> = {}): IpcBackend {
  const secrets = new Set<string>();
  const account = (req: SecretRequest) => `provider/${req.provider}/${req.field ?? 'api_key'}`;

  // In-memory providers so the Settings screen can be exercised without a
  // native build. Mirrors the sidecar's rules: presets seeded once, custom
  // entries deletable, presets only disabled.
  const providers = new Map<string, ProviderConfig>();
  for (const preset of PROVIDER_PRESETS) {
    providers.set(preset.id, {
      id: preset.id,
      kind: preset.kind,
      label: preset.label,
      baseUrl: preset.baseUrl,
      defaultModel: preset.model,
      hasKey: false,
      enabled: true,
      builtin: true,
      vision: preset.vision ?? true,
      tools: preset.tools ?? false,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  }
  const upsert = (req: ProviderSaveRequest): ProviderConfig => {
    const previous = providers.get(req.id);
    const next: ProviderConfig = {
      ...req,
      hasKey: previous?.hasKey ?? false,
      builtin: BUILTIN_PROVIDER_IDS.has(req.id),
      vision: req.vision ?? previous?.vision ?? true,
      tools: req.tools ?? previous?.tools ?? false,
      createdAt: previous?.createdAt ?? '2026-01-01T00:00:00.000Z',
    };
    providers.set(req.id, next);
    return next;
  };

  // Mock chat state: conversations, their messages, and the fake streams that
  // feed the UI when there is no native backend (tests, browser layout work).
  const conversations = new Map<string, ConversationRecord>();
  const messages = new Map<string, MessageRecord[]>();
  const activeStreams = new Map<string, { cancelled: boolean }>();
  const streamListeners = new Set<(event: StreamEvent) => void>();
  let streamSeq = 0;

  const emit = (event: StreamEvent) => {
    for (const listener of streamListeners) {
      try {
        listener(event);
      } catch {
        // A broken listener must not stop the others.
      }
    }
  };

  const mockChatStart = async (req: ChatStartRequest): Promise<ChatStarted> => {
    const now = new Date().toISOString();
    const conversationId = req.conversationId ?? `mock-${streamSeq + 1}`;
    const firstUser = req.messages.find((m) => m.role === 'user')?.content ?? '';

    const existing = conversations.get(conversationId);
    conversations.set(conversationId, {
      id: conversationId,
      title: existing?.title ?? deriveConversationTitle(firstUser),
      model: req.model ?? 'mock-model',
      providerId: req.providerId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    const list = messages.get(conversationId) ?? [];
    list.push({
      id: `msg-${list.length + 1}`,
      conversationId,
      role: 'user',
      content: firstUser,
      tokenCount: null,
      createdAt: now,
    });
    messages.set(conversationId, list);

    const streamId = `stream-${++streamSeq}`;
    activeStreams.set(streamId, { cancelled: false });

    // Emit deltas on a timer so batching and Stop behave like the real thing.
    const chunks = `Echo: ${firstUser}`.match(/.{1,6}/gs) ?? [];
    void (async () => {
      for (const chunk of chunks) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (activeStreams.get(streamId)?.cancelled) break;
        emit({ type: 'delta', streamId, text: chunk });
      }
      const cancelled = activeStreams.get(streamId)?.cancelled ?? false;
      activeStreams.delete(streamId);
      if (!cancelled) {
        const reply = (messages.get(conversationId) ?? []);
        reply.push({
          id: `msg-${reply.length + 1}`,
          conversationId,
          role: 'assistant',
          content: chunks.join(''),
          tokenCount: null,
          createdAt: new Date().toISOString(),
        });
      }
      emit({
        type: 'finish',
        streamId,
        finishReason: cancelled ? 'cancelled' : 'stop',
        usage: { inputTokens: firstUser.length, outputTokens: chunks.join('').length },
        cancelled,
      });
    })();

    return {
      streamId,
      providerId: req.providerId,
      model: req.model ?? 'mock-model',
      conversationId,
    };
  };

  const mockCancel = async (streamId: string) => {
    const active = activeStreams.get(streamId);
    if (!active) return { cancelled: false };
    active.cancelled = true;
    return { cancelled: true };
  };

  const base: IpcBackend = {
    [Command.sidecarStatus]: async () => ({
      state: 'ready',
      ready: {
        protocolVersion: 1,
        sidecarVersion: '0.1.0-mock',
        nodeVersion: '22.0.0',
        platform: 'win32',
        arch: 'x64',
        pid: 1,
      },
      restarts: 0,
      lastExit: null,
      handshaked: true,
      error: null,
    }),
    [Command.sidecarRestart]: async () => base[Command.sidecarStatus](),
    [Command.sidecarPing]: async () => ({ latencyMs: 1 }),
    [Command.appInfo]: async () => ({
      version: '0.1.0-mock',
      tauriVersion: '2.13.1',
      platform: 'win32',
      arch: 'x64',
      dataDir: 'C:\\Users\\mock\\AppData\\Roaming\\Meldova',
      logDir: 'C:\\Users\\mock\\AppData\\Local\\Meldova\\logs',
      databasePath: 'C:\\Users\\mock\\AppData\\Roaming\\Meldova\\meldova.db',
      sidecarResource: 'C:\\mock\\sidecar\\main.cjs',
    }),
    [Command.secretStatus]: async (req) => ({
      account: account(req),
      present: secrets.has(account(req)),
      storeAvailable: true,
    }),
    [Command.secretSet]: async (req) => {
      secrets.add(account(req));
      return { account: account(req), present: true, storeAvailable: true };
    },
    [Command.secretDelete]: async (req) => {
      secrets.delete(account(req));
      return { account: account(req), present: false, storeAvailable: true };
    },
    [Command.secretHas]: async (req) => secrets.has(account(req)),
    [Command.databasePath]: async () => 'C:\\mock\\meldova.db',
    [Command.openDataDir]: async () => undefined,
    [Command.openNativeTerminal]: async () => undefined,
    [Command.providerList]: async () => [...providers.values()],
    [Command.providerSave]: async (req) => upsert(req),
    [Command.providerRemove]: async (id) => {
      const existing = providers.get(id);
      if (!existing) return { removed: false };
      if (existing.builtin) {
        providers.set(id, { ...existing, enabled: false });
        return { removed: false };
      }
      providers.delete(id);
      return { removed: true };
    },
    [Command.providerSetKey]: async (req) => {
      const existing = providers.get(req.id);
      if (!existing) throw new IpcError(`unknown provider: ${req.id}`, 'provider_missing');
      const hasKey = req.value === null ? existing.hasKey : req.value.trim().length > 0;
      const next = { ...existing, hasKey };
      providers.set(req.id, next);
      return next;
    },
    [Command.providerTestConnection]: async (req) => {
      const model = req.defaultModel?.trim() || providers.get(req.id ?? '')?.defaultModel || 'mock-model';
      return { success: true, message: `Connected: ${model} streamed a reply.` };
    },
    [Command.modelsList]: async (req) => {
      const provider = providers.get(req.providerId);
      const model = provider?.defaultModel ?? 'mock-model';
      return [
        { id: model, label: `${model} (mock)`, capabilities: { tools: false, vision: false, contextLength: 128_000, streaming: true } },
      ];
    },
    [Command.conversationsList]: async () =>
      [...conversations.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)),
    [Command.conversationsGet]: async (id) => {
      const conversation = conversations.get(id);
      if (!conversation) throw new IpcError(`unknown conversation: ${id}`, 'conversation_missing');
      return { conversation, messages: messages.get(id) ?? [] };
    },
    [Command.conversationsRemove]: async (id) => {
      const existed = conversations.delete(id);
      messages.delete(id);
      return { removed: existed };
    },
    [Command.chatStart]: async (req) => mockChatStart(req),
    [Command.chatCancel]: async (streamId) => mockCancel(streamId),
  };
  // The mock keeps its listeners here so subscribeStream can reach them.
  mockStreamSink = (listener) => {
    streamListeners.add(listener);
    return () => streamListeners.delete(listener);
  };

  return { ...base, ...overrides };
}

/**
 * Where a mock backend publishes stream frames. Set by mockBackend so the
 * subscription helper does not need to know which backend is active.
 */
let mockStreamSink: ((listener: (event: StreamEvent) => void) => () => void) | null = null;

function normalizeStreamEvent(payload: unknown): StreamEvent | null {
  const direct = StreamEventSchema.safeParse(payload);
  if (direct.success) return direct.data;

  // Real Tauri frames are raw JSON-RPC notifications:
  // { jsonrpc, method: "stream.delta"|"stream.finish"|"stream.error", params: {...} }
  if (!payload || typeof payload !== 'object') return null;
  const frame = payload as { method?: unknown; params?: unknown };
  if (typeof frame.method !== 'string' || !frame.method.startsWith('stream.')) return null;
  const type = frame.method.slice('stream.'.length);
  const params = frame.params && typeof frame.params === 'object' ? (frame.params as Record<string, unknown>) : null;
  if (!params) return null;

  const normalized = StreamEventSchema.safeParse({ type, ...params });
  return normalized.success ? normalized.data : null;
}

/**
 * Subscribe to stream frames. Under Tauri these arrive as `meldova://stream`
 * events; outside it, the mock backend feeds this through an in-memory set.
 * Returns an unsubscribe function.
 */
export async function subscribeStream(listener: (event: StreamEvent) => void): Promise<() => void> {
  if (isTauri()) {
    const unlisten = await listen<unknown>(STREAM_EVENT, (event) => {
      const normalized = normalizeStreamEvent(event.payload);
      if (normalized) listener(normalized);
    });
    return unlisten;
  }
  return mockStreamSink ? mockStreamSink(listener) : () => undefined;
}

export const ipc = {
  sidecarStatus: () => getBackend()[Command.sidecarStatus](),
  sidecarRestart: () => getBackend()[Command.sidecarRestart](),
  sidecarPing: () => getBackend()[Command.sidecarPing](),
  appInfo: () => getBackend()[Command.appInfo](),
  secretStatus: (req: SecretRequest) => getBackend()[Command.secretStatus](req),
  secretSet: (req: SecretRequest & { value: string }) => getBackend()[Command.secretSet](req),
  secretDelete: (req: SecretRequest) => getBackend()[Command.secretDelete](req),
  secretHas: (req: SecretRequest) => getBackend()[Command.secretHas](req),
  databasePath: () => getBackend()[Command.databasePath](),
  openDataDir: () => getBackend()[Command.openDataDir](),
  openNativeTerminal: (cwd?: string | null) => getBackend()[Command.openNativeTerminal](cwd),
  providerList: () => getBackend()[Command.providerList](),
  providerSave: (req: ProviderSaveRequest) => getBackend()[Command.providerSave](req),
  providerRemove: (id: string) => getBackend()[Command.providerRemove](id),
  providerSetKey: (req: ProviderKeyRequest) => getBackend()[Command.providerSetKey](req),
  providerTestConnection: (req: ProviderTestConnectionRequest) =>
    getBackend()[Command.providerTestConnection](req),
  chatStart: (req: ChatStartRequest) => getBackend()[Command.chatStart](req),
  chatCancel: (streamId: string) => getBackend()[Command.chatCancel](streamId),
  modelsList: (providerId: string, options?: { apiKey?: string | null; kind?: string; baseUrl?: string | null }) => getBackend()[Command.modelsList]({ providerId, ...options }),
  conversationsList: () => getBackend()[Command.conversationsList](),
  conversationsGet: (id: string) => getBackend()[Command.conversationsGet](id),
  conversationsRemove: (id: string) => getBackend()[Command.conversationsRemove](id),
};

export type { LogLevel };


export type AgentEvent =
  | { type: 'status'; sessionId: string; state: string; message?: string; step?: number; phase?: string; detail?: string }
  | { type: 'todo'; sessionId: string; items: { id: string; title: string; status: 'pending' | 'active' | 'done' }[] }
  | { type: 'question'; sessionId: string; questionId: string; questions: { id: string; question: string; options: string[] }[] }
  | { type: 'delta'; sessionId: string; text: string }
  | { type: 'reasoning_delta'; sessionId: string; text: string }
  | { type: 'tool_request'; sessionId: string; toolCallId: string; name: string; args: Record<string, unknown>; summary: string; requiresApproval: boolean }
  | { type: 'tool_done'; sessionId: string; toolCallId: string; name: string; approved: boolean; ok: boolean }
  | { type: 'finish'; sessionId: string; conversationId: string; cancelled: boolean; finishReason: string | null }
  | { type: 'error'; sessionId: string; code: string; message: string };

function normalizeAgentEvent(payload: unknown): AgentEvent | null {
  if (!payload || typeof payload !== 'object') return null;
  const frame = payload as { method?: unknown; params?: unknown };
  if (typeof frame.method !== 'string' || !frame.method.startsWith('agent.')) return null;
  const type = frame.method.slice('agent.'.length);
  const params = frame.params && typeof frame.params === 'object' ? (frame.params as Record<string, unknown>) : null;
  if (!params) return null;
  return { type, ...(params as any) } as AgentEvent;
}

export async function subscribeAgent(listener: (event: AgentEvent) => void): Promise<() => void> {
  if (isTauri()) {
    const unlisten = await listen<unknown>(STREAM_EVENT, (event) => {
      const normalized = normalizeAgentEvent(event.payload);
      if (normalized) listener(normalized);
    });
    return unlisten;
  }
  return () => undefined;
}

export async function agentStart(req: { providerId: string; model?: string | null; conversationId?: string | null; reasoning?: string; projectPath: string; prompt: string; mode?: string; attachments?: { name: string; dataUrl: string; type: string }[] }): Promise<any> {
  if (!isTauri()) throw new Error('Agent is available in the desktop app only.');
  return await (tauriInvoke as any)('agent_start', { req });
}
export async function agentCancel(sessionId: string): Promise<any> {
  if (!isTauri()) return { cancelled: false };
  return await (tauriInvoke as any)('agent_cancel', { sessionId });
}
export async function agentToolResult(req: { sessionId: string; toolCallId: string; approved: boolean; result?: unknown; error?: string }): Promise<any> {
  if (!isTauri()) throw new Error('Agent tool result is available in the desktop app only.');
  return await (tauriInvoke as any)('agent_tool_result', { req });
}

export async function workspaceReadFile(projectPath: string, path: string): Promise<any> {
  if (!isTauri()) throw new Error('Workspace is available in the desktop app only.');
  return await (tauriInvoke as any)('workspace_read_file', { req: { projectPath, path } });
}
export async function workspaceListDir(projectPath: string, path: string): Promise<any> {
  if (!isTauri()) throw new Error('Workspace is available in the desktop app only.');
  return await (tauriInvoke as any)('workspace_list_dir', { req: { projectPath, path } });
}

export async function workspaceListFiles(projectPath: string, query = '', maxResults = 120): Promise<any> {
  if (!isTauri()) throw new Error('Workspace is available in the desktop app only.');
  return await (tauriInvoke as any)('workspace_list_files', { req: { projectPath, query, maxResults } });
}
export async function workspaceSearch(projectPath: string, query: string, maxResults = 100): Promise<any> {
  if (!isTauri()) throw new Error('Workspace is available in the desktop app only.');
  return await (tauriInvoke as any)('workspace_search', { req: { projectPath, query, maxResults } });
}
export async function workspaceWriteFile(req: { projectPath: string; path: string; content: string; approvedOutside?: boolean }): Promise<any> {
  if (!isTauri()) throw new Error('Workspace is available in the desktop app only.');
  return await (tauriInvoke as any)('workspace_write_file', { req });
}
export async function workspaceEditFile(req: { projectPath: string; path: string; oldString: string; newString: string; replaceAll?: boolean; approvedOutside?: boolean }): Promise<any> {
  if (!isTauri()) throw new Error('Workspace is available in the desktop app only.');
  return await (tauriInvoke as any)('workspace_edit_file', { req });
}
export async function workspaceRunCommand(projectPath: string, command: string, timeoutMs = 120000, background = false): Promise<any> {
  if (!isTauri()) throw new Error('Workspace is available in the desktop app only.');
  return await (tauriInvoke as any)('workspace_run_command', { req: { projectPath, command, timeoutMs, background } });
}
export async function workspaceUndo(): Promise<any> {
  if (!isTauri()) throw new Error('Workspace is available in the desktop app only.');
  return await (tauriInvoke as any)('workspace_undo');
}
export async function workspaceCheckpoint(projectPath: string, path: string): Promise<any> {
  if (!isTauri()) throw new Error('Workspace is available in the desktop app only.');
  return await (tauriInvoke as any)('workspace_checkpoint', { req: { projectPath, path } });
}

export async function ptyCreate(req: { cwd?: string; cols?: number; rows?: number }): Promise<string> {
  if (!isTauri()) throw new Error('Terminal is available in the desktop app only.');
  return await (tauriInvoke as any)('pty_create', { req }) as string;
}
export async function ptyWrite(id: string, data: string): Promise<void> {
  if (!isTauri()) return;
  await (tauriInvoke as any)('pty_write', { req: { id, data } });
}
export async function ptyResize(id: string, cols: number, rows: number): Promise<void> {
  if (!isTauri()) return;
  await (tauriInvoke as any)('pty_resize', { req: { id, cols, rows } });
}
export async function ptyKill(id: string): Promise<void> {
  if (!isTauri()) return;
  await (tauriInvoke as any)('pty_kill', { id });
}
export async function subscribePty(listener: (event: { type: string; id: string; data?: string; exitCode?: number | null }) => void): Promise<() => void> {
  if (!isTauri()) return () => undefined;
  const unlisten = await listen<any>('meldova://pty', (event) => { if (event.payload) listener(event.payload as any); });
  return unlisten;
}


export async function pickProjectFolder(): Promise<string | null> {
  if (!isTauri()) return null;
  return await (tauriInvoke as any)('pick_project_folder') as string | null;
}
