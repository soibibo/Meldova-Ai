/**
 * Sidecar entry point.
 *
 * Lifecycle:
 *   start -> announce sidecar.ready -> wait for sidecar.handshake (Rust tells us
 *   where the database lives) -> serve requests until stdin closes or a shutdown
 *   request arrives -> exit.
 *
 * The process must never outlive the app: the Rust shell also places us in a
 * Windows Job Object, so even a crash of the shell takes this process with it.
 */
import { randomUUID } from 'node:crypto';
import {
  AgentStartParams,
  AgentToolResultParams,
  AgentNotifications,
  ChatStartParams,
  HandshakeParams,
  ModelsListParams,
  PROTOCOL_VERSION,
  ProviderUpsert,
  ProvidersTestConnectionParams,
  RPC_ERRORS,
  SidecarMethods,
  StreamNotifications,
  type ChatStartResult,
  type SidecarReadyParams,
} from '@meldova/shared';
import { RpcError, RpcTransport, type Handler } from './transport';
import { createLogger, errorFields } from './log';
import { addSecret, redactString } from './redact';
import { openDatabase } from './storage/db';
import { KeyValueStore } from './storage/kv';
import { ProviderStore } from './storage/providers';
import { ConversationStore } from './storage/conversations';
import { StreamRegistry } from './streams';
import { AgentRunner } from './agent';
import { AdapterRegistry } from './providers/registry';
import { SdkAdapter } from './providers/adapters';
import type { StreamHandle } from './providers/types';

const SIDECAR_VERSION = process.env.MELDOVA_SIDECAR_VERSION ?? '0.1.0';

const log = createLogger({ component: 'main' });

let shuttingDown = false;
let transport: RpcTransport | null = null;
let kv: KeyValueStore | null = null;
let providerStore: ProviderStore | null = null;
let conversations: ConversationStore | null = null;
let adapters: AdapterRegistry | null = null;
let streams: StreamRegistry | null = null;
let agent: AgentRunner | null = null;
let databaseHandle: { close(): void } | null = null;

function announceReady(): void {
  const params: SidecarReadyParams = {
    protocolVersion: PROTOCOL_VERSION,
    sidecarVersion: SIDECAR_VERSION,
    nodeVersion: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
  };
  transport?.notify('sidecar.ready', params);
}

function shutdown(reason: string, code = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutting down', { reason });

  // Let a final stdout frame flush before exiting.
  const finish = () => {
    try {
      databaseHandle?.close();
    } catch (err) {
      log.warn('database close failed', errorFields(err));
    }
    process.stderr.write('', () => process.exit(code));
    // If stderr is gone, exit anyway.
    setTimeout(() => process.exit(code), 50).unref();
  };
  setTimeout(finish, 10);
}

const handshake: Handler = (raw) => {
  const parsed = HandshakeParams.safeParse(raw);
  if (!parsed.success) {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Invalid handshake parameters', parsed.error.issues);
  }
  if (parsed.data.protocolVersion !== PROTOCOL_VERSION) {
    throw new RpcError(
      RPC_ERRORS.INVALID_PARAMS,
      `Protocol mismatch: shell speaks ${parsed.data.protocolVersion}, sidecar speaks ${PROTOCOL_VERSION}`,
    );
  }

  const opening = openDatabase(parsed.data.databasePath);
  databaseHandle = opening.db;
  kv = new KeyValueStore(opening.db);
  providerStore = new ProviderStore(opening.db);
  conversations = new ConversationStore(opening.db);
  // Presets exist so the app is useful before anything is configured, and so
  // the Providers screen never looks empty. Existing rows are left untouched.
  const seeded = providerStore.seedBuiltins();
  if (seeded > 0) log.info('seeded provider presets', { count: seeded });

  const store = providerStore;
  adapters = new AdapterRegistry({
    lookup: (id) => Promise.resolve(store.get(id)),
    stubMode: process.env.MELDOVA_STUB_PROVIDER === '1',
  });
  streams = new StreamRegistry({
    events: {
      delta: (params) => {
        // Accumulate here so the reply can be saved when the turn finishes.
        const pending = turnText.get(params.streamId);
        if (pending) pending.text += params.text;
        transport?.notify(StreamNotifications.DELTA, params);
      },
      reasoningDelta: (params) => {
        transport?.notify(StreamNotifications.REASONING_DELTA, params);
      },
      finish: (params) => {
        persistAssistant(params.streamId, params.cancelled);
        transport?.notify(StreamNotifications.FINISH, params);
      },
      error: (params) => {
        turnText.delete(params.streamId);
        transport?.notify(StreamNotifications.ERROR, params);
      },
    },
    resolveAdapter: (providerId, apiKey) => resolveAdapter(providerId, apiKey),
  });

  agent = new AgentRunner({
    events: {
      status: (params) => transport?.notify(AgentNotifications.STATUS, params),
      todo: (params) => transport?.notify(AgentNotifications.TODO, params),
      question: (params) => transport?.notify(AgentNotifications.QUESTION, params),
      delta: (params) => {
        const pending = turnText.get(params.sessionId);
        if (pending) pending.text += params.text;
        transport?.notify(AgentNotifications.DELTA, params);
      },
      reasoningDelta: (params) => {
        transport?.notify(AgentNotifications.REASONING_DELTA, params);
      },
      toolRequest: (params) => transport?.notify(AgentNotifications.TOOL_REQUEST, params),
      toolDone: (params) => transport?.notify(AgentNotifications.TOOL_DONE, params),
      finish: (params) => {
        persistAssistant(params.sessionId, params.cancelled);
        transport?.notify(AgentNotifications.FINISH, params);
      },
      error: (params) => {
        turnText.delete(params.sessionId);
        transport?.notify(AgentNotifications.ERROR, params);
      },
    },
    resolveAdapter: (providerId, apiKey) => resolveAdapter(providerId, apiKey),
  });
  log.info('database ready', {
    fromVersion: opening.fromVersion,
    toVersion: opening.toVersion,
  });
  if (opening.fromVersion !== opening.toVersion) {
    transport?.notify('db.migrated', {
      database: 'meldova',
      fromVersion: opening.fromVersion,
      toVersion: opening.toVersion,
    });
  }

  return { protocolVersion: PROTOCOL_VERSION, sidecarVersion: SIDECAR_VERSION };
};

const ping: Handler = () => ({ pong: true, at: new Date().toISOString() });

const requestShutdown: Handler = () => {
  shutdown('requested');
  return { ok: true };
};

/** Count of stored transcript rows, used by tests and the Settings screen. */
const storageStats: Handler = () => {
  if (!kv) throw new RpcError(RPC_ERRORS.INTERNAL, 'Sidecar not ready: handshake first');
  return { kvKeys: kv.get<number>('diag.stats.kvKeys', 0) };
};

function providers(): ProviderStore {
  if (!providerStore) throw new RpcError(RPC_ERRORS.INTERNAL, 'Sidecar not ready: handshake first');
  return providerStore;
}

/**
 * Per-turn state. A key arrives with chat.start and is handed straight to the
 * adapter; it is never written to the database, a log line or an event frame.
 */
/** Text produced per stream/agent session, so the assistant message can be saved on finish. */
const turnText = new Map<string, { conversationId: string; text: string }>();

async function resolveAdapter(providerId: string, apiKey: string | null) {
  if (!adapters) throw new RpcError(RPC_ERRORS.INTERNAL, 'Sidecar not ready: handshake first');
  try {
    return await adapters.resolve(providerId, apiKey);
  } catch (err) {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, errorFields(err).error as string);
  }
}

function persistAssistant(streamId: string, cancelled: boolean): void {
  const pending = turnText.get(streamId);
  turnText.delete(streamId);
  if (!pending || !conversations) return;
  const text = pending.text.trim();
  // A cancelled turn keeps whatever it produced; an empty one saves nothing.
  if (!text) return;
  try {
    conversations.append({
      conversationId: pending.conversationId,
      role: 'assistant',
      content: text,
    });
  } catch (err) {
    log.warn('could not save assistant message', { streamId, ...errorFields(err) });
  }
  if (cancelled) log.info('stream cancelled; partial reply saved', { streamId });
}

const chatStart: Handler = async (raw) => {
  const parsed = ChatStartParams.safeParse(raw);
  if (!parsed.success) {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Invalid chat request', parsed.error.issues);
  }
  if (!streams || !conversations) {
    throw new RpcError(RPC_ERRORS.INTERNAL, 'Sidecar not ready: handshake first');
  }
  const input = parsed.data;
  const provider = providers().get(input.providerId);
  if (!provider) throw new RpcError(RPC_ERRORS.INVALID_PARAMS, `Unknown provider: ${input.providerId}`);

  // Safety net: the key is masked if it ever reaches a log line.
  if (input.apiKey) addSecret(input.apiKey);

  // Deltas arrive through the registry and finish() saves the reply, so the
  // stream is registered before start() launches its first network read.
  const firstUser = input.messages.find((message) => message.role === 'user');
  const lastUser = [...input.messages].reverse().find((message) => message.role === 'user');
  let conversationId: string | null = null;
  const started = await streams.start(input, (registered) => {
    const conversation = conversations!.ensure({
      id: input.conversationId ?? randomUUID(),
      providerId: input.providerId,
      model: registered.model,
      titleFrom: firstUser?.content ?? '',
    });
    conversationId = conversation.id;
    turnText.set(registered.streamId, { conversationId: conversation.id, text: '' });
    if (lastUser) {
      const prior = conversations!.messages(conversation.id);
      const last = prior[prior.length - 1];
      // Avoid duplicate user rows when a previous attempt failed before assistant was saved.
      if (!(last && last.role === 'user' && last.content === lastUser.content)) {
        conversations!.append({
          conversationId: conversation.id,
          role: 'user',
          content: lastUser.content,
        });
      }
    }
  });
  if (!conversationId) throw new RpcError(RPC_ERRORS.INTERNAL, 'conversation was not registered');

  const result: ChatStartResult = {
    streamId: started.streamId,
    providerId: started.providerId,
    model: started.model,
    conversationId,
  };
  return result;
};

const chatCancel: Handler = (raw) => {
  const streamId = (raw as { streamId?: unknown } | null)?.streamId;
  if (typeof streamId !== 'string') {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Expected { streamId }');
  }
  if (!streams) throw new RpcError(RPC_ERRORS.INTERNAL, 'Sidecar not ready: handshake first');
  return streams.cancel(streamId);
};

/** Agent prompts wrap the user's request in context blocks; titles and saved
 *  user messages should use only the request itself. */
function requestTextFromPrompt(prompt: string): string {
  const marker = '[Current request]';
  const idx = prompt.lastIndexOf(marker);
  if (idx !== -1) {
    const request = prompt.slice(idx + marker.length).trim();
    if (request) return request;
  }
  return prompt;
}

const agentStart: Handler = async (raw) => {
  const parsed = AgentStartParams.safeParse(raw);
  if (!parsed.success) throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Invalid agent request', parsed.error.issues);
  if (!agent || !conversations) throw new RpcError(RPC_ERRORS.INTERNAL, 'Sidecar not ready: handshake first');
  const input = parsed.data;
  if (input.apiKey) addSecret(input.apiKey);
  let startedResult: any = null;
  await agent.start(input, (s) => { startedResult = s; });
  const requestText = requestTextFromPrompt(input.prompt);
  // ensure conversation exists
  const conv = conversations.ensure({
    id: input.conversationId ?? startedResult.conversationId,
    providerId: input.providerId,
    model: startedResult.model,
    titleFrom: requestText,
  });
  turnText.set(startedResult.sessionId, { conversationId: conv.id, text: '' });
  {
    const prior = conversations.messages(conv.id);
    const last = prior[prior.length - 1];
    if (!(last && last.role === 'user' && last.content === requestText)) {
      conversations.append({ conversationId: conv.id, role: 'user', content: requestText });
    }
  }
  return { ...startedResult, conversationId: conv.id };
};

const agentCancel: Handler = (raw) => {
  const sessionId = (raw as { sessionId?: unknown } | null)?.sessionId;
  if (typeof sessionId !== 'string') throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Expected { sessionId }');
  if (!agent) throw new RpcError(RPC_ERRORS.INTERNAL, 'Sidecar not ready: handshake first');
  return agent.cancel(sessionId);
};

const agentToolResult: Handler = (raw) => {
  const parsed = AgentToolResultParams.safeParse(raw);
  if (!parsed.success) throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Invalid tool result', parsed.error.issues);
  if (!agent) throw new RpcError(RPC_ERRORS.INTERNAL, 'Sidecar not ready: handshake first');
  return agent.provideToolResult(parsed.data.sessionId, parsed.data.toolCallId, { approved: parsed.data.approved, result: parsed.data.result ?? undefined, error: parsed.data.error ?? undefined });
};

const modelsList: Handler = async (raw) => {
  const parsed = ModelsListParams.safeParse(raw);
  if (!parsed.success) {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Expected { providerId }');
  }
  if (parsed.data.kind) {
    const adapter = new SdkAdapter({
      id: parsed.data.providerId,
      kind: parsed.data.kind,
      label: parsed.data.providerId,
      baseUrl: parsed.data.baseUrl?.trim() || null,
      defaultModel: null,
      apiKey: parsed.data.apiKey?.trim() || null,
    });
    return adapter.listModels();
  }
  const adapter = await resolveAdapter(parsed.data.providerId, parsed.data.apiKey ?? null);
  return adapter.listModels();
};

const conversationsList: Handler = () => {
  if (!conversations) throw new RpcError(RPC_ERRORS.INTERNAL, 'Sidecar not ready: handshake first');
  return conversations.list();
};

const conversationsGet: Handler = (raw) => {
  const id = (raw as { id?: unknown } | null)?.id;
  if (typeof id !== 'string') throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Expected { id }');
  if (!conversations) throw new RpcError(RPC_ERRORS.INTERNAL, 'Sidecar not ready: handshake first');
  const conversation = conversations.get(id);
  if (!conversation) throw new RpcError(RPC_ERRORS.INVALID_PARAMS, `Unknown conversation: ${id}`);
  return { conversation, messages: conversations.messages(id) };
};

const conversationsRemove: Handler = (raw) => {
  const id = (raw as { id?: unknown } | null)?.id;
  if (typeof id !== 'string') throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Expected { id }');
  if (!conversations) throw new RpcError(RPC_ERRORS.INTERNAL, 'Sidecar not ready: handshake first');
  return { removed: conversations.remove(id) };
};

const providersList: Handler = () => providers().list();

const providersUpsert: Handler = (raw) => {
  const parsed = ProviderUpsert.safeParse(raw);
  if (!parsed.success) {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Invalid provider', parsed.error.issues);
  }
  return providers().upsert(parsed.data);
};

const providersRemove: Handler = (raw) => {
  const id = (raw as { id?: unknown } | null)?.id;
  if (typeof id !== 'string') throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Missing provider id');
  return providers().remove(id);
};

/** The shell tells us whether it stored or removed a key. No value crosses. */
const providersMarkKey: Handler = (raw) => {
  const body = (raw ?? {}) as { id?: unknown; present?: unknown };
  if (typeof body.id !== 'string' || typeof body.present !== 'boolean') {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Expected { id, present }');
  }
  providers().markKeyPresent(body.id, body.present);
  return providers().get(body.id);
};

/**
 * Probe an endpoint with a tiny streaming turn so the user can confirm the
 * base URL, key and model work before saving. The key exists only for this
 * call; nothing is written to the database or a log.
 */
const providersTestConnection: Handler = async (raw) => {
  const parsed = ProvidersTestConnectionParams.safeParse(raw);
  if (!parsed.success) {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Invalid connection test request', parsed.error.issues);
  }
  const input = parsed.data;
  if (input.apiKey) addSecret(input.apiKey);
  if (input.kind === 'openai-compatible' && !input.baseUrl?.trim()) {
    return { success: false, message: 'Enter a base URL, then test again.' };
  }

  const adapter = new SdkAdapter({
    id: 'connection-test',
    kind: input.kind,
    label: 'Connection test',
    baseUrl: input.baseUrl?.trim() || null,
    defaultModel: input.defaultModel?.trim() || null,
    apiKey: input.apiKey?.trim() || null,
  });

  let model = input.defaultModel?.trim() || null;
  if (!model) {
    try {
      const list = await adapter.listModels();
      model = list[0]?.id ?? null;
    } catch {
      model = null;
    }
  }
  if (!model) {
    return { success: false, message: 'Add a model id (or a default model), then test again.' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('timeout')), 15_000);
  let handle: StreamHandle | null = null;
  try {
    handle = await adapter.stream({
      model,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
      signal: controller.signal,
    });
    let received = false;
    for await (const delta of handle.text) {
      if (delta.trim()) {
        received = true;
        break;
      }
    }
    controller.abort(new Error('probe complete'));
    return received
      ? { success: true, message: `Connected: ${model} streamed a reply.` }
      : { success: false, message: 'The endpoint answered but streamed no text.' };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const message = redactString(raw).trim().slice(0, 300);
    return { success: false, message: message || 'Connection failed.' };
  } finally {
    clearTimeout(timeout);
    try {
      await handle?.close();
    } catch {
      // A probe has nothing to clean up beyond the abort.
    }
  }
};

export function createHandlers(): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  handlers.set(SidecarMethods.HANDSHAKE, handshake);
  handlers.set(SidecarMethods.PING, ping);
  handlers.set(SidecarMethods.SHUTDOWN, requestShutdown);
  handlers.set('sidecar.storageStats', storageStats);
  handlers.set(SidecarMethods.PROVIDERS_LIST, providersList);
  handlers.set(SidecarMethods.PROVIDERS_UPSERT, providersUpsert);
  handlers.set(SidecarMethods.PROVIDERS_REMOVE, providersRemove);
  handlers.set(SidecarMethods.PROVIDERS_MARK_KEY, providersMarkKey);
  handlers.set(SidecarMethods.PROVIDERS_TEST_CONNECTION, providersTestConnection);
  handlers.set(SidecarMethods.CHAT_START, chatStart);
  handlers.set(SidecarMethods.CHAT_CANCEL, chatCancel);
  handlers.set(SidecarMethods.MODELS_LIST, modelsList);
  handlers.set(SidecarMethods.CONVERSATIONS_LIST, conversationsList);
  handlers.set(SidecarMethods.CONVERSATIONS_GET, conversationsGet);
  handlers.set(SidecarMethods.CONVERSATIONS_REMOVE, conversationsRemove);
  handlers.set(SidecarMethods.AGENT_START, agentStart);
  handlers.set(SidecarMethods.AGENT_CANCEL, agentCancel);
  handlers.set(SidecarMethods.AGENT_TOOL_RESULT, agentToolResult);
  return handlers;
}

function installCrashGuards(): void {
  process.on('uncaughtException', (err) => {
    log.error('uncaught exception', errorFields(err));
    shutdown('uncaught_exception', 1);
  });
  process.on('unhandledRejection', (reason) => {
    log.error('unhandled rejection', errorFields(reason));
  });
  process.on('SIGINT', () => shutdown('sigint'));
  process.on('SIGTERM', () => shutdown('sigterm'));
}

export function main(): void {
  process.stdout.on('error', () => shutdown('stdout_error', 1));
  installCrashGuards();

  transport = new RpcTransport({
    input: process.stdin,
    output: process.stdout,
    handlers: createHandlers(),
    onExit: (reason, code) => shutdown(reason, code ?? 0),
  });
  transport.start();

  log.info('sidecar started', { pid: process.pid, node: process.versions.node, protocol: PROTOCOL_VERSION });
  announceReady();
}

main();
