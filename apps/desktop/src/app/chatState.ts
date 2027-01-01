/**
 * Chat transcript state.
 *
 * Kept as a pure reducer so streaming behaviour — appending deltas, ending a
 * turn, surfacing an error, cancelling — can be tested without a DOM, a
 * backend or timers. The component only renders what this produces.
 */

export interface ChatAttachment {
  name: string;
  dataUrl: string;
  type: string;
}

export interface ChatActivity {
  id: string;
  kind: 'tool' | 'status';
  name?: string;
  label: string;
  detail?: string;
  status: 'running' | 'done' | 'error';
  startedAt: number;
  endedAt?: number;
  meta?: Record<string, unknown>;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  attachments?: ChatAttachment[];
  activities?: ChatActivity[];
  /** Model reasoning/thought text (when provided by provider). */
  reasoning?: string;
  reasoningStartedAt?: number;
  reasoningEndedAt?: number;
  /** True while deltas are still arriving for this message. */
  streaming: boolean;
  /** Set when the turn that produced it failed. */
  error: { code: string; message: string; retryAfterMs: number | null } | null;
  cancelled: boolean;
}

export interface ChatUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ChatState {
  messages: ChatMessage[];
  /** The stream currently feeding the last assistant message, if any. */
  activeStreamId: string | null;
  /** Cumulative usage for this chat session (best-effort). */
  usage: ChatUsage;
}

export type ChatAction =
  | { type: 'reset'; messages: ChatMessage[] }
  | { type: 'append'; message: ChatMessage }
  | { type: 'send'; id: string; text: string; attachments?: ChatAttachment[] }
  | { type: 'started'; streamId: string; assistantId: string }
  | { type: 'bind'; streamId: string }
  | { type: 'delta'; streamId: string; text: string }
  | { type: 'reasoning_delta'; streamId: string; text: string }
  | { type: 'activity-add'; streamId: string; activity: ChatActivity }
  | { type: 'activity-update'; streamId: string; id: string; patch: Partial<ChatActivity> }
  | { type: 'finish'; streamId: string; cancelled: boolean; finishReason?: string | null; usage?: { inputTokens?: number | null; outputTokens?: number | null } | null }
  | { type: 'error'; streamId: string; code: string; message: string; retryAfterMs: number | null }
  | { type: 'cancel-requested' };

export const emptyChat: ChatState = { messages: [], activeStreamId: null, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };

/** Find the assistant message fed by a stream id, by position of the turn. */
function streamingIndex(state: ChatState): number {
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    if (state.messages[i]?.streaming) return i;
  }
  return -1;
}

function canAcceptStream(state: ChatState, streamId: string): boolean {
  if (state.activeStreamId === null) return true;
  if (state.activeStreamId === 'pending') return true;
  return state.activeStreamId === streamId;
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'reset':
      return { messages: action.messages, activeStreamId: null, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
    case 'append':
      return { ...state, messages: [...state.messages, action.message] };

    case 'send':
      // A new turn starts with the user message and an empty assistant bubble.
      return {
        ...state,
        activeStreamId: null,
        messages: [
          ...state.messages,
          { id: action.id, role: 'user', content: action.text, attachments: action.attachments, streaming: false, error: null, cancelled: false },
        ],
      };

    case 'started':
      return {
        ...state,
        activeStreamId: action.streamId,
        messages: [
          ...state.messages,
          {
            id: action.assistantId,
            role: 'assistant',
            content: '',
            streaming: true,
            error: null,
            cancelled: false,
          },
        ],
      };

    case 'bind':
      if (state.activeStreamId !== 'pending') return state;
      return { ...state, activeStreamId: action.streamId };

    case 'delta': {
      const index = streamingIndex(state);
      if (index === -1) return state;
      const target = state.messages[index];
      if (!target) return state;
      // Ignore frames from a superseded stream so a late delta cannot corrupt a
      // newer turn's text. Accept unknown/pending IDs so early frames are not lost.
      if (!canAcceptStream(state, action.streamId)) return state;

      const updated = [...state.messages];
      updated[index] = {
        ...target,
        content: target.content + action.text,
        reasoningEndedAt: target.reasoning && !target.reasoningEndedAt ? Date.now() : target.reasoningEndedAt,
      };
      return {
        ...state,
        activeStreamId: state.activeStreamId === 'pending' || state.activeStreamId === null ? action.streamId : state.activeStreamId,
        messages: updated,
      };
    }

    case 'reasoning_delta': {
      const index = streamingIndex(state);
      if (index === -1) return state;
      const target = state.messages[index];
      if (!target) return state;
      if (!canAcceptStream(state, action.streamId)) return state;

      const updated = [...state.messages];
      updated[index] = {
        ...target,
        reasoning: (target.reasoning || '') + action.text,
        reasoningStartedAt: target.reasoningStartedAt ?? Date.now(),
      };
      return {
        ...state,
        activeStreamId: state.activeStreamId === 'pending' || state.activeStreamId === null ? action.streamId : state.activeStreamId,
        messages: updated,
      };
    }

    case 'activity-add': {
      const index = streamingIndex(state);
      if (index === -1) return state;
      const target = state.messages[index];
      if (!target) return state;
      if (!canAcceptStream(state, action.streamId)) return state;
      const updated = [...state.messages];
      const activities = [...(target.activities ?? []), action.activity];
      updated[index] = { ...target, activities };
      return { ...state, messages: updated, activeStreamId: state.activeStreamId === 'pending' || state.activeStreamId === null ? action.streamId : state.activeStreamId };
    }

    case 'activity-update': {
      const index = streamingIndex(state);
      if (index === -1) return state;
      const target = state.messages[index];
      if (!target) return state;
      if (!canAcceptStream(state, action.streamId)) return state;
      const updated = [...state.messages];
      const activities = (target.activities ?? []).map((a) => a.id === action.id ? { ...a, ...action.patch } : a);
      updated[index] = { ...target, activities };
      return { ...state, messages: updated };
    }

    case 'finish': {
      const index = streamingIndex(state);
      if (index === -1) return { ...state, activeStreamId: null };
      const target = state.messages[index];
      if (!target) return { ...state, activeStreamId: null };
      if (!canAcceptStream(state, action.streamId)) return state;

      const updated = [...state.messages];
      const content = target.content || '';
      if (!action.cancelled && !content.trim()) {
        const reason = action.finishReason ? ` (finish: ${action.finishReason})` : '';
        updated[index] = {
          ...target,
          streaming: false,
          cancelled: false,
          reasoningEndedAt: target.reasoning && !target.reasoningEndedAt ? Date.now() : target.reasoningEndedAt,
          error: { code: 'empty_response', message: `No response received from the model${reason}. Check the selected model name, provider base URL, and API key (Settings -> Providers -> Test connection).`, retryAfterMs: null },
        };
      } else {
        updated[index] = { ...target, streaming: false, cancelled: action.cancelled, reasoningEndedAt: target.reasoning && !target.reasoningEndedAt ? Date.now() : target.reasoningEndedAt };
      }
      const inTok = Math.max(0, Number(action.usage?.inputTokens ?? 0) || 0);
      const outTok = Math.max(0, Number(action.usage?.outputTokens ?? 0) || 0);
      const usage = (inTok || outTok)
        ? {
            inputTokens: state.usage.inputTokens + inTok,
            outputTokens: state.usage.outputTokens + outTok,
            totalTokens: state.usage.totalTokens + inTok + outTok,
          }
        : state.usage;
      return { ...state, messages: updated, activeStreamId: null, usage };
    }

    case 'error': {
      const index = streamingIndex(state);
      if (index === -1) return { ...state, activeStreamId: null };
      const target = state.messages[index];
      if (!target) return { ...state, activeStreamId: null };
      if (!canAcceptStream(state, action.streamId)) return state;

      const updated = [...state.messages];
      updated[index] = {
        ...target,
        streaming: false,
        error: { code: action.code, message: action.message, retryAfterMs: action.retryAfterMs },
      };
      return { ...state, messages: updated, activeStreamId: null };
    }

    case 'cancel-requested': {
      // Mark immediately so the UI stops animating before the backend confirms.
      const index = streamingIndex(state);
      if (index === -1) return state;
      const target = state.messages[index];
      if (!target) return state;
      const updated = [...state.messages];
      updated[index] = { ...target, cancelled: true };
      return { ...state, messages: updated };
    }

    default:
      return state;
  }
}

/** Drop the failed assistant bubble and the turn that produced it, for Retry. */
export function retryable(state: ChatState): { prompt: string | null; index: number } {
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    const message = state.messages[i];
    if (message && message.role === 'user') return { prompt: message.content, index: i };
  }
  return { prompt: null, index: -1 };
}
