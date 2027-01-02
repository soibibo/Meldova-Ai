/**
 * The wire protocol between the Rust shell and the Node sidecar.
 *
 * JSON-RPC 2.0 over the sidecar's stdin/stdout, one JSON object per line.
 * stdout carries protocol frames only; every log line goes to stderr.
 * There is no localhost port and no network listener in either direction.
 */
import { z } from 'zod';

export const PROTOCOL_VERSION = 1;

/** Largest frame either side will read (1 MiB). Anything bigger is a bug or an attack. */
export const MAX_FRAME_BYTES = 1024 * 1024;

export const JsonRpcId = z.union([z.number().int(), z.string()]);
export type JsonRpcId = z.infer<typeof JsonRpcId>;

export const JsonValue = z.unknown();
export type JsonValueType = z.infer<typeof JsonValue>;

export const RpcErrorObject = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});
export type RpcErrorObject = z.infer<typeof RpcErrorObject>;

/** A request from Rust to the sidecar, or a notification (no id). */
export const RpcRequest = z.object({
  jsonrpc: z.literal('2.0'),
  id: JsonRpcId.optional(),
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export type RpcRequest = z.infer<typeof RpcRequest>;

export const RpcSuccess = z.object({
  jsonrpc: z.literal('2.0'),
  id: JsonRpcId,
  result: z.unknown(),
});
export type RpcSuccess = z.infer<typeof RpcSuccess>;

export const RpcFailure = z.object({
  jsonrpc: z.literal('2.0'),
  id: JsonRpcId.nullable(),
  error: RpcErrorObject,
});
export type RpcFailure = z.infer<typeof RpcFailure>;

export const RpcResponse = z.union([RpcSuccess, RpcFailure]);
export type RpcResponse = z.infer<typeof RpcResponse>;

/** A one-way message from the sidecar to Rust. Never answered. */
export const RpcNotification = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export type RpcNotification = z.infer<typeof RpcNotification>;

/** Anything that may arrive on the stdout pipe. */
export const RpcMessage = z.union([RpcResponse, RpcNotification]);
export type RpcMessage = z.infer<typeof RpcMessage>;

export const RPC_ERRORS = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  /** The requested secret is not stored, and cannot be. */
  SECRET_MISSING: -32001,
  /** The keyring refused access. */
  SECRET_LOCKED: -32002,
  NOT_IMPLEMENTED: -32004,
} as const;

export const NotificationMethods = {
  READY: 'sidecar.ready',
  LOG: 'sidecar.log',
  DATABASE_MIGRATED: 'db.migrated',
} as const;

export const SidecarReadyParams = z.object({
  protocolVersion: z.number().int(),
  sidecarVersion: z.string(),
  nodeVersion: z.string(),
  platform: z.string(),
  arch: z.string(),
  pid: z.number().int(),
});
export type SidecarReadyParams = z.infer<typeof SidecarReadyParams>;

export const DatabaseMigratedParams = z.object({
  database: z.string(),
  fromVersion: z.number().int(),
  toVersion: z.number().int(),
});
export type DatabaseMigratedParams = z.infer<typeof DatabaseMigratedParams>;

export const LogLevel = z.enum(['trace', 'debug', 'info', 'warn', 'error']);
export type LogLevel = z.infer<typeof LogLevel>;

export const SidecarLogParams = z.object({
  level: LogLevel,
  message: z.string(),
  /** Structured context. Callers must never put secrets here. */
  fields: z.record(z.string(), z.unknown()).optional(),
});
export type SidecarLogParams = z.infer<typeof SidecarLogParams>;

export const HandshakeParams = z.object({
  protocolVersion: z.number().int(),
  shellVersion: z.string(),
  /**
   * Absolute path to the shell-owned SQLite database.
   * The sidecar never chooses where data lives; Rust does.
   */
  databasePath: z.string().min(1),
  /** Directory for app-level logs written by the sidecar. */
  logDir: z.string().min(1),
});
export type HandshakeParams = z.infer<typeof HandshakeParams>;

export const HandshakeResult = z.object({
  protocolVersion: z.number().int(),
  sidecarVersion: z.string(),
});
export type HandshakeResult = z.infer<typeof HandshakeResult>;

export const PingResult = z.object({ pong: true, at: z.string() });
export type PingResult = z.infer<typeof PingResult>;

/** Methods the sidecar implements today. */
export const SidecarMethods = {
  HANDSHAKE: 'sidecar.handshake',
  PING: 'sidecar.ping',
  SHUTDOWN: 'sidecar.shutdown',
  PROVIDERS_LIST: 'providers.list',
  PROVIDERS_UPSERT: 'providers.upsert',
  PROVIDERS_REMOVE: 'providers.remove',
  PROVIDERS_MARK_KEY: 'providers.markKey',
  PROVIDERS_TEST_CONNECTION: 'providers.testConnection',
  CHAT_START: 'chat.start',
  CHAT_CANCEL: 'chat.cancel',
  MODELS_LIST: 'models.list',
  CONVERSATIONS_LIST: 'conversations.list',
  CONVERSATIONS_GET: 'conversations.get',
  CONVERSATIONS_REMOVE: 'conversations.remove',
  AGENT_START: 'agent.start',
  AGENT_CANCEL: 'agent.cancel',
  AGENT_TOOL_RESULT: 'agent.tool_result',
} as const;

/**
 * A streaming turn.
 *
 * `chat.start` replies immediately with a stream id (a request that replied only
 * at the end could not be consumed as it arrives), then emits notifications
 * carrying that id until the turn ends.
 *
 * Deltas are batched: one frame per token would flood the pipe and the UI.
 */
export const StreamNotifications = {
  DELTA: 'stream.delta',
  REASONING_DELTA: 'stream.reasoning_delta',
  TOOL: 'stream.tool',
  FINISH: 'stream.finish',
  ERROR: 'stream.error',
} as const;

export const AgentNotifications = {
  STATUS: 'agent.status',
  TODO: 'agent.todo',
  QUESTION: 'agent.question',
  DELTA: 'agent.delta',
  REASONING_DELTA: 'agent.reasoning_delta',
  TOOL_REQUEST: 'agent.tool_request',
  TOOL_DONE: 'agent.tool_done',
  FINISH: 'agent.finish',
  ERROR: 'agent.error',
} as const;

export const ReasoningEffort = z.enum(['off', 'low', 'medium', 'high', 'max']);
export type ReasoningEffort = z.infer<typeof ReasoningEffort>;

export const ChatStartParams = z.object({
  /** Provider record id from providers.list. */
  providerId: z.string().min(1).max(64),
  /** Model id; falls back to the provider's default when omitted. */
  model: z.string().min(1).max(200).optional(),
  conversationId: z.string().min(1).max(64).optional(),
  /** Reasoning effort hint for providers that support it. */
  reasoning: ReasoningEffort.optional(),
  /**
   * The key for this turn, supplied by the shell from Credential Manager.
   * Held in memory for the turn only: never stored, never logged.
   */
  apiKey: z.string().max(8192).optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(['system', 'user', 'assistant']),
        content: z.string().max(400_000),
        attachments: z.array(z.object({
          name: z.string().max(260),
          dataUrl: z.string().max(10_000_000),
          type: z.string().max(100),
        })).max(6).optional(),
      }),
    )
    .min(1),
});
export type ChatStartParams = z.infer<typeof ChatStartParams>;

export const ChatStartResult = z.object({
  streamId: z.string().min(1),
  providerId: z.string(),
  model: z.string(),
  conversationId: z.string(),
});

/** Ask a provider what models it offers. */
export const ModelsListParams = z.object({
  providerId: z.string().min(1).max(64),
  /** Optional so listing works for local endpoints that need no key. */
  apiKey: z.string().max(8192).optional(),
  /** Optional inline config for unsaved/new providers. */
  kind: z.enum(['openai', 'openai-compatible', 'anthropic', 'google']).optional(),
  baseUrl: z.string().max(2048).nullable().optional(),
});
export type ModelsListParams = z.infer<typeof ModelsListParams>;

/**
 * Probe a provider with a tiny streaming request before the user saves it.
 * The key is the one typed into the form for this call only: never stored.
 */
export const ProvidersTestConnectionParams = z.object({
  kind: z.enum(['openai', 'openai-compatible', 'anthropic', 'google']),
  baseUrl: z.string().max(2048).nullable().optional(),
  defaultModel: z.string().max(200).nullable().optional(),
  apiKey: z.string().max(8192).nullable().optional(),
});
export type ProvidersTestConnectionParams = z.infer<typeof ProvidersTestConnectionParams>;

export const ProvidersTestConnectionResult = z.object({
  success: z.boolean(),
  message: z.string(),
});
export type ProvidersTestConnectionResult = z.infer<typeof ProvidersTestConnectionResult>;
export type ChatStartResult = z.infer<typeof ChatStartResult>;

export const StreamDeltaParams = z.object({
  streamId: z.string(),
  /** Accumulated text since the previous delta frame. */
  text: z.string(),
});
export type StreamDeltaParams = z.infer<typeof StreamDeltaParams>;

export const StreamReasoningDeltaParams = z.object({
  streamId: z.string(),
  text: z.string(),
});
export type StreamReasoningDeltaParams = z.infer<typeof StreamReasoningDeltaParams>;

export const StreamFinishParams = z.object({
  streamId: z.string(),
  finishReason: z.string().nullable(),
  usage: z
    .object({
      inputTokens: z.number().int().nonnegative().nullable(),
      outputTokens: z.number().int().nonnegative().nullable(),
    })
    .nullable(),
  /** True when the turn ended because the user cancelled it. */
  cancelled: z.boolean(),
});
export type StreamFinishParams = z.infer<typeof StreamFinishParams>;

export const StreamErrorParams = z.object({
  streamId: z.string(),
  /** Safe to show: provider status and message, never headers or keys. */
  code: z.string(),
  message: z.string(),
  retryAfterMs: z.number().int().nonnegative().nullable(),
});
export type StreamErrorParams = z.infer<typeof StreamErrorParams>;


export const AgentMode = z.enum(['ask', 'auto-edit', 'plan', 'full-access']);
export type AgentMode = z.infer<typeof AgentMode>;

export const AgentStartParams = z.object({
  providerId: z.string().min(1).max(64),
  model: z.string().min(1).max(200).optional(),
  conversationId: z.string().min(1).max(64).optional(),
  reasoning: ReasoningEffort.optional(),
  projectPath: z.string().min(1).max(4000),
  prompt: z.string().min(1).max(400_000),
  mode: AgentMode.default('ask'),
  apiKey: z.string().max(8192).optional(),
  attachments: z.array(z.object({
    name: z.string().max(260),
    dataUrl: z.string().max(10_000_000),
    type: z.string().max(100),
  })).max(6).optional(),
  messages: z.array(z.object({
    role: z.enum(['system', 'user', 'assistant']),
    content: z.string().max(400_000),
  })).optional(),
});
export type AgentStartParams = z.infer<typeof AgentStartParams>;

export const AgentStartResult = z.object({
  sessionId: z.string().min(1),
  providerId: z.string(),
  model: z.string(),
  conversationId: z.string(),
});
export type AgentStartResult = z.infer<typeof AgentStartResult>;

export const AgentToolName = z.enum([
  'read_file', 'list_dir', 'search', 'edit_file', 'write_file', 'run_command', 'fetch_url'
]);
export type AgentToolName = z.infer<typeof AgentToolName>;

export const AgentToolRequestParams = z.object({
  sessionId: z.string(),
  toolCallId: z.string(),
  name: AgentToolName,
  args: z.record(z.string(), z.unknown()),
  /** Human-readable summary for approval UI. */
  summary: z.string(),
  /** Whether this tool requires approval in current mode. */
  requiresApproval: z.boolean(),
});
export type AgentToolRequestParams = z.infer<typeof AgentToolRequestParams>;

export const AgentToolResultParams = z.object({
  sessionId: z.string().min(1),
  toolCallId: z.string().min(1),
  approved: z.boolean(),
  result: z.unknown().optional().nullable(),
  error: z.string().max(20_000).optional().nullable(),
});
export type AgentToolResultParams = z.infer<typeof AgentToolResultParams>;

export const AgentDeltaParams = z.object({
  sessionId: z.string(),
  text: z.string(),
});
export type AgentDeltaParams = z.infer<typeof AgentDeltaParams>;

export const AgentReasoningDeltaParams = z.object({
  sessionId: z.string(),
  text: z.string(),
});
export type AgentReasoningDeltaParams = z.infer<typeof AgentReasoningDeltaParams>;

export const AgentTodoItem = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(['pending', 'active', 'done']),
});
export type AgentTodoItem = z.infer<typeof AgentTodoItem>;

export const AgentTodoParams = z.object({
  sessionId: z.string(),
  items: z.array(AgentTodoItem),
});
export type AgentTodoParams = z.infer<typeof AgentTodoParams>;

export const AgentQuestionItem = z.object({
  id: z.string(),
  question: z.string(),
  options: z.array(z.string()),
});
export type AgentQuestionItem = z.infer<typeof AgentQuestionItem>;

export const AgentQuestionParams = z.object({
  sessionId: z.string(),
  questionId: z.string(),
  questions: z.array(AgentQuestionItem),
});
export type AgentQuestionParams = z.infer<typeof AgentQuestionParams>;

export const AgentPhase = z.enum(['plan', 'inspect', 'edit', 'verify', 'report', 'thinking', 'tool', 'error']);
export type AgentPhase = z.infer<typeof AgentPhase>;

export const AgentStatusParams = z.object({
  sessionId: z.string(),
  state: z.enum(['thinking', 'tool', 'waiting_approval', 'done', 'error', 'cancelled']),
  message: z.string().optional(),
  step: z.number().int().nonnegative().optional(),
  phase: AgentPhase.optional(),
  detail: z.string().max(4000).optional(),
});
export type AgentStatusParams = z.infer<typeof AgentStatusParams>;

export const AgentFinishParams = z.object({
  sessionId: z.string(),
  conversationId: z.string(),
  cancelled: z.boolean(),
  finishReason: z.string().nullable(),
});
export type AgentFinishParams = z.infer<typeof AgentFinishParams>;

export const AgentErrorParams = z.object({
  sessionId: z.string(),
  code: z.string(),
  message: z.string(),
});
export type AgentErrorParams = z.infer<typeof AgentErrorParams>;
