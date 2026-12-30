/**
 * Chat: the first screen that actually talks to a model.
 *
 * Layout: conversation list on the left, transcript and composer on the right.
 * Streaming is driven by `subscribeStream`, so the same component works against
 * the real shell (meldova://stream events) and the mock backend used by tests.
 *
 * Keys never reach this component: sending only names a provider, and the shell
 * attaches the key for that single turn.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { ConversationRecord, ModelSummary, ProviderConfig } from '@meldova/shared';
import { ipc, subscribeStream, toIpcError, type ChatStartRequest, type StreamEvent } from '../lib/ipc';
import { chatReducer, emptyChat } from '../app/chatState';
import { cn } from '../lib/cn';
import { AlertIcon, CloseIcon, PlusIcon, RestartIcon, SendIcon } from '../components/icons';
import { MarkdownView } from '../components/Markdown';

type SendState = { kind: 'idle' } | { kind: 'sending' } | { kind: 'streaming'; streamId: string };

const SUGGESTIONS = [
  'Explain this codebase',
  'Draft a README',
  'Summarize a document',
  'Write a quick script',
];

const LAST_PROVIDER_KEY = 'meldova.chat.providerId';
const LAST_MODEL_KEY = 'meldova.chat.model';
const MODELS_BY_PROVIDER_KEY = 'meldova.chat.modelsByProvider';

function readStored(key: string): string {
  try { return localStorage.getItem(key) ?? ''; } catch { return ''; }
}
function writeStored(key: string, value: string) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch { /* ignore */ }
}
function readModelMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(MODELS_BY_PROVIDER_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch { return {}; }
}
function writeModelForProvider(provider: string, modelValue: string) {
  if (!provider) return;
  try {
    const map = readModelMap();
    if (modelValue) map[provider] = modelValue;
    else delete map[provider];
    localStorage.setItem(MODELS_BY_PROVIDER_KEY, JSON.stringify(map));
  } catch { /* ignore */ }
}
function readModelForProvider(provider: string): string {
  if (!provider) return '';
  return readModelMap()[provider] ?? '';
}

export default function Chat() {
  const [state, dispatch] = useReducer(chatReducer, emptyChat);
  const [conversations, setConversations] = useState<ConversationRecord[]>([]);
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [models, setModels] = useState<ModelSummary[]>([]);
  const [providerId, setProviderId] = useState<string>(() => readStored(LAST_PROVIDER_KEY));
  const [model, setModel] = useState<string>(() => readStored(LAST_MODEL_KEY));
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [send, setSend] = useState<SendState>({ kind: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const [reasoning, setReasoning] = useState<'off' | 'low' | 'medium' | 'high' | 'max'>(() => {
    try {
      const v = localStorage.getItem('meldova.chat.reasoning');
      if (v === 'low' || v === 'medium' || v === 'high' || v === 'max' || v === 'off') return v;
    } catch {}
    return 'off';
  });
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => {
    try { return localStorage.getItem('meldova.chat.sidebarOpen') !== '0'; } catch { return true; }
  });
  const [activeProjectName, setActiveProjectName] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<string | null>(null);

  useEffect(() => {
    const load = () => {
      try {
        const raw = localStorage.getItem('meldova.projects');
        const projects = raw ? JSON.parse(raw) : [];
        const activeId = localStorage.getItem('meldova.activeProject') || '';
        const p = Array.isArray(projects) ? projects.find((x: any) => x && x.id === activeId) : null;
        setActiveProjectName((p && (p.name || p.path)) || '');
      } catch { setActiveProjectName(''); }
    };
    load();
    window.addEventListener('focus', load);
    return () => window.removeEventListener('focus', load);
  }, []);

  useEffect(() => {
    try { localStorage.setItem('meldova.chat.sidebarOpen', sidebarOpen ? '1' : '0'); } catch { /* ignore */ }
  }, [sidebarOpen]);

  useEffect(() => {
    try { localStorage.setItem('meldova.chat.reasoning', reasoning); } catch { /* ignore */ }
  }, [reasoning]);

  const streaming = send.kind === 'streaming';

  // Stream frames: one subscription for the life of the screen.
  useEffect(() => {
    let dispose: (() => void) | null = null;
    let cancelled = false;
    void subscribeStream((event: StreamEvent) => {
      if (event.type === 'delta') {
        dispatch({ type: 'delta', streamId: event.streamId, text: event.text });
      } else if (event.type === 'finish') {
        dispatch({ type: 'finish', streamId: event.streamId, cancelled: event.cancelled });
        streamRef.current = null;
        setSend({ kind: 'idle' });
      } else {
        dispatch({
          type: 'error',
          streamId: event.streamId,
          code: event.code,
          message: event.message,
          retryAfterMs: event.retryAfterMs,
        });
        streamRef.current = null;
        setSend({ kind: 'idle' });
      }
    }).then((unsubscribe) => {
      if (cancelled) unsubscribe();
      else dispose = unsubscribe;
    }).catch((err) => setError(toIpcError(err).message));

    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  const refreshConversations = useCallback(async () => {
    try {
      setConversations(await ipc.conversationsList());
    } catch (err) {
      setError(toIpcError(err).message);
    }
  }, []);

  useEffect(() => {
    void refreshConversations();
    ipc
      .providerList()
      .then((list) => {
        const enabled = list.filter((provider) => provider.enabled);
        setProviders(enabled);
        setProviderId((current) => {
          if (current && enabled.some((p) => p.id === current)) return current;
          const stored = readStored(LAST_PROVIDER_KEY);
          if (stored && enabled.some((p) => p.id === stored)) return stored;
          return enabled[0]?.id ?? '';
        });
      })
      .catch((err) => setError(toIpcError(err).message));
  }, [refreshConversations]);

  // Models follow the chosen provider; a failed list is not fatal, the user can
  // still type a model id.
  useEffect(() => {
    if (!providerId) return;
    writeStored(LAST_PROVIDER_KEY, providerId);
    let cancelled = false;
    ipc
      .modelsList(providerId)
      .then((list) => {
        if (cancelled) return;
        setModels(list);
        setModel((current) => {
          if (current) return current;
          const remembered = readModelForProvider(providerId);
          if (remembered) return remembered;
          return list[0]?.id ?? '';
        });
      })
      .catch(() => {
        if (cancelled) return;
        setModels([]);
        setModel((current) => current || readModelForProvider(providerId));
      });
    return () => {
      cancelled = true;
    };
  }, [providerId]);

  useEffect(() => {
    if (model) writeStored(LAST_MODEL_KEY, model);
  }, [model]);

  useEffect(() => {
    if (providerId && model) writeModelForProvider(providerId, model);
  }, [providerId, model]);

  // Keep the newest message in view without fighting a user who scrolled up.
  useEffect(() => {
    const node = listRef.current;
    if (!node) return;
    const nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 160;
    if (nearBottom) node.scrollTop = node.scrollHeight;
  }, [state.messages]);

  const openConversation = useCallback(async (id: string) => {
    try {
      const detail = await ipc.conversationsGet(id);
      setConversationId(id);
      setProviderId(detail.conversation.providerId ?? '');
      setModel(detail.conversation.model ?? '');
      dispatch({
        type: 'reset',
        messages: detail.messages
          .filter((message) => message.role === 'user' || message.role === 'assistant')
          .map((message) => ({
            id: message.id,
            role: message.role as 'user' | 'assistant',
            content: message.content,
            streaming: false,
            error: null,
            cancelled: false,
          })),
      });
    } catch (err) {
      setError(toIpcError(err).message);
    }
  }, []);

  const removeConversation = useCallback(
    async (id: string) => {
      try {
        await ipc.conversationsRemove(id);
        if (id === conversationId) {
          setConversationId(null);
          dispatch({ type: 'reset', messages: [] });
        }
        await refreshConversations();
      } catch (err) {
        setError(toIpcError(err).message);
      }
    },
    [conversationId, refreshConversations],
  );

  const sendTurn = useCallback(
    async (text: string, baseMessages: { role: 'user' | 'assistant'; content: string }[]) => {
      if (!providerId) {
        setError('Choose a provider in Settings first.');
        return;
      }
      const trimmed = text.trim();
      if (!trimmed) return;

      setError(null);
      setSend({ kind: 'sending' });
      const pendingId = `assistant-pending-${Date.now()}`;
      dispatch({ type: 'send', id: `user-${Date.now()}`, text: trimmed });
      // Create the streaming bubble before chatStart so early stream frames are not dropped.
      dispatch({ type: 'started', streamId: 'pending', assistantId: pendingId });

      const request: ChatStartRequest = {
        providerId,
        model: model || null,
        conversationId,
        reasoning,
        // Prior turns give the model context; the shell supplies the key.
        messages: [...baseMessages, { role: 'user', content: trimmed }],
      };

      try {
        const started = await ipc.chatStart(request);
        streamRef.current = started.streamId;
        setConversationId(started.conversationId);
        dispatch({ type: 'bind', streamId: started.streamId });
        setSend({ kind: 'streaming', streamId: started.streamId });
        void refreshConversations();
      } catch (err) {
        const e = toIpcError(err);
        dispatch({ type: 'error', streamId: 'pending', code: e.code, message: e.message, retryAfterMs: null });
        streamRef.current = null;
        setSend({ kind: 'idle' });
      }
    },
    [conversationId, model, providerId, reasoning, refreshConversations],
  );

  const history = useMemo(
    () =>
      state.messages
        .filter((message) => !message.streaming && !message.error)
        .map((message) => ({ role: message.role, content: message.content })),
    [state.messages],
  );

  const onSubmit = () => {
    const text = draft;
    setDraft('');
    void sendTurn(text, history);
  };

  const stop = () => {
    if (streamRef.current) {
      dispatch({ type: 'cancel-requested' });
      void ipc.chatCancel(streamRef.current).catch((err) => setError(toIpcError(err).message));
    }
  };

  const retry = () => {
    const lastUser = [...state.messages].reverse().find((message) => message.role === 'user');
    if (!lastUser) return;
    const before = state.messages.slice(0, state.messages.lastIndexOf(lastUser));
    dispatch({
      type: 'reset',
      messages: before.map((message) => ({ ...message, streaming: false, error: null })),
    });
    void sendTurn(
      lastUser.content,
      before
        .filter((message) => !message.error)
        .map((message) => ({ role: message.role, content: message.content })),
    );
  };

  return (
    <section className="flex h-full min-h-0 flex-1 overflow-hidden" aria-label="Chat">
      <div className="relative flex min-h-0 shrink-0">
      {sidebarOpen && (
      <aside
        className="flex min-h-0 w-[264px] shrink-0 flex-col border-r"
        style={{
          borderColor: 'var(--border)',
          background: 'color-mix(in srgb, var(--bg-elevated) 45%, transparent)',
        }}
        aria-label="Conversations"
      >
        <div className="flex items-center justify-between gap-3 px-3 pb-3 pt-4">
          <div className="flex min-w-0 flex-col">
            <span className="section-label">Conversations</span>
            <span className="mt-1 text-[11px]" style={{ color: 'var(--text-faint)' }}>
              {conversations.length} {conversations.length === 1 ? 'thread' : 'threads'}
              {activeProjectName ? ` · ${activeProjectName}` : ''}
            </span>
          </div>
          <button
            type="button"
            aria-label="New chat"
            title="New chat"
            onClick={() => {
              setConversationId(null);
              dispatch({ type: 'reset', messages: [] });
            }}
            className="icon-btn border"
            style={{
              borderColor: 'var(--border)',
              background: 'var(--bg-panel)',
              color: 'var(--text-muted)',
            }}
          >
            <PlusIcon size={14} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {conversations.length === 0 ? (
            <div
              className="mx-1 mt-1 rounded-[12px] border border-dashed px-3 py-5 text-[11.5px] leading-relaxed"
              style={{ borderColor: 'var(--border)', color: 'var(--text-faint)', background: 'color-mix(in srgb, var(--bg-panel) 40%, transparent)' }}
            >
              <p className="m-0 font-medium" style={{ color: 'var(--text-muted)' }}>
                No conversations yet
              </p>
              <p className="mb-0 mt-1">Start a new chat and it will appear here.</p>
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {conversations.map((conversation) => {
                const isActive = conversation.id === conversationId;
                return (
                  <div
                    key={conversation.id}
                    className={cn(
                      'group relative flex items-center gap-1 rounded-[10px] px-2.5 py-2.5 transition-all duration-150',
                      !isActive && 'hover:bg-[var(--bg-hover)]',
                    )}
                    style={{
                      background: isActive ? 'var(--bg-active)' : 'transparent',
                      boxShadow: isActive ? 'inset 0 0 0 1px var(--border-strong)' : undefined,
                    }}
                  >
                    {isActive && (
                      <span
                        aria-hidden="true"
                        className="absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-full"
                        style={{ background: 'var(--accent)' }}
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => void openConversation(conversation.id)}
                      className="min-w-0 flex-1 text-left"
                      title={conversation.title}
                    >
                      <span
                        className="block truncate text-[12.5px] font-medium"
                        style={{ color: isActive ? 'var(--text)' : 'var(--text-muted)' }}
                      >
                        {conversation.title}
                      </span>
                      <span className="mt-0.5 block truncate text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                        {conversation.model || conversation.providerId || 'Conversation'}
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete ${conversation.title}`}
                      onClick={() => void removeConversation(conversation.id)}
                      className="icon-btn h-7 w-7 shrink-0 opacity-0 transition-opacity hover:bg-[var(--bg-active)] group-hover:opacity-100 focus-visible:opacity-100"
                      style={{ color: 'var(--text-faint)' }}
                    >
                      <CloseIcon size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </aside>
      )}

        {!sidebarOpen && <div className="h-full w-[10px] border-r" style={{ borderColor: 'var(--border)', background: 'color-mix(in srgb, var(--bg-elevated) 35%, transparent)' }} />}
        <button
          type="button"
          aria-label={sidebarOpen ? 'Collapse conversations panel' : 'Expand conversations panel'}
          title={sidebarOpen ? 'Collapse panel' : 'Expand panel'}
          onClick={() => setSidebarOpen((v) => !v)}
          className="absolute top-1/2 z-10 flex h-7 w-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border shadow-sm transition-colors hover:bg-[var(--bg-hover)]"
          style={{
            left: '100%',
            borderColor: 'var(--border-strong)',
            background: 'var(--bg-panel)',
            color: 'var(--text-muted)',
          }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {sidebarOpen ? <path d="m15 18-6-6 6-6" /> : <path d="m9 18 6-6-6-6" />}
          </svg>
        </button>
      </div>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">

        {error && (
          <div
            role="alert"
            className="mx-4 mt-3 flex items-start gap-2 rounded-[10px] border px-3 py-2.5 text-[12px]"
            style={{ borderColor: 'color-mix(in srgb, var(--danger) 30%, transparent)', background: 'var(--danger-soft)', color: 'var(--danger)' }}
          >
            <span className="mt-0.5 shrink-0">
              <AlertIcon size={14} />
            </span>
            <span className="min-w-0 flex-1">{error}</span>
          </div>
        )}

        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-6" role="log" aria-live="polite">
          {state.messages.length === 0 ? (
            <div className="mx-auto flex h-full max-w-[640px] flex-col items-center justify-center py-10 text-center fade-rise">
              <div
                className="mb-5 flex h-16 w-16 items-center justify-center rounded-[18px] border"
                style={{
                  borderColor: 'var(--border)',
                  background: 'linear-gradient(160deg, var(--bg-panel) 0%, var(--bg-elevated) 100%)',
                  color: 'var(--accent)',
                  boxShadow: 'var(--shadow-md)',
                }}
              >
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7a2.5 2.5 0 0 1-2.5 2.5H9l-4 3.5z" />
                  <path d="M8 8.5h8M8 11.5h5" />
                </svg>
              </div>
              <p className="m-0 text-[11px] font-semibold uppercase tracking-[0.16em]" style={{ color: 'var(--accent)' }}>
                Workspace chat
              </p>
              <h2 className="m-0 mt-3 text-[24px] font-semibold tracking-tight" style={{ color: 'var(--text)' }}>
                What are we building?
              </h2>
              <p className="mb-0 mt-3 max-w-[48ch] text-[13px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                Messages go directly from this machine to the provider you choose. Your API key stays in Windows Credential Manager.
              </p>
              <div className="mt-7 flex flex-wrap justify-center gap-2">
                {SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    onClick={() => setDraft(suggestion)}
                    className="btn h-9 px-3.5 text-[12px]"
                    style={{ background: 'var(--bg-panel)', color: 'var(--text-muted)' }}
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="mx-auto flex max-w-[820px] flex-col gap-6">
              {state.messages.map((message) => {
                const isUser = message.role === 'user';
                return (
                  <article
                    key={message.id}
                    className={cn('flex flex-col fade-rise', isUser ? 'items-end' : 'items-start')}
                  >
                    {isUser ? (
                      <div
                        className="max-w-[min(85%,720px)] rounded-[20px] px-4 py-2.5 text-[13px] leading-relaxed selectable whitespace-pre-wrap"
                        style={{
                          background: 'var(--bg-hover)',
                          color: 'var(--text)',
                          border: '1px solid var(--border)',
                        }}
                      >
                        {message.content}
                      </div>
                    ) : (
                      <div className="w-full min-w-0 px-1 text-[13px] leading-relaxed" style={{ color: 'var(--text)' }}>
                        {message.content ? (
                          <MarkdownView text={message.content} />
                        ) : (
                          message.streaming ? <span style={{ color: 'var(--text-faint)' }}>Thinking...</span> : null
                        )}
                        {message.streaming && message.content && (
                          <span
                            aria-hidden="true"
                            className="ml-1 inline-block h-3.5 w-1.5 animate-pulse rounded-[2px] align-middle"
                            style={{ background: 'var(--accent)' }}
                          />
                        )}
                        {message.cancelled && (
                          <span className="ml-2 text-[11px]" style={{ color: 'var(--text-faint)' }}>Stopped</span>
                        )}
                        {message.error && (
                          <div
                            className="mt-3 flex items-start gap-2 rounded-[10px] border px-3 py-2 text-[11.5px]"
                            style={{ color: 'var(--danger)', borderColor: 'color-mix(in srgb, var(--danger) 22%, transparent)', background: 'var(--danger-soft)' }}
                          >
                            <span className="mt-0.5 shrink-0"><AlertIcon size={12} /></span>
                            <span>
                              {message.error.message}
                              {message.error.retryAfterMs !== null && ` Try again in ~${Math.ceil(message.error.retryAfterMs / 1000)}s.`}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>

        <form
          className="px-4 pb-4 pt-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (streaming || send.kind === 'sending') { stop(); return; }
            onSubmit();
          }}
        >
          <div
            className="mx-auto flex max-w-[820px] flex-col rounded-[24px] border"
            style={{
              borderColor: 'var(--border-strong)',
              background: 'linear-gradient(180deg, var(--bg-panel) 0%, var(--bg-elevated) 100%)',
              boxShadow: 'var(--shadow-md)',
            }}
          >
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  if (!(streaming || send.kind === 'sending')) onSubmit();
                }
              }}
              rows={2}
              aria-label="Message"
              placeholder="Add a message..."
              className="min-h-[56px] w-full resize-none bg-transparent px-4 pt-4 pb-2 text-[13px] leading-relaxed outline-none"
              style={{ color: 'var(--text)' }}
            />

            <div className="flex items-end justify-between gap-3 px-3 pb-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="icon-btn h-8 w-8 shrink-0 rounded-full border"
                  style={{ borderColor: 'var(--border)', background: 'transparent', color: 'var(--text-muted)' }}
                  title="More options"
                  aria-label="More options"
                  onClick={() => { /* reserved */ }}
                >
                  <PlusIcon size={14} />
                </button>

                <label className="flex min-w-0 items-center">
                  <span className="sr-only">Model</span>
                  <input
                    aria-label="Model"
                    list="meldova-models"
                    value={model}
                    onChange={(event) => setModel(event.target.value)}
                    placeholder="Model"
                    spellCheck={false}
                    className="h-8 min-w-[140px] max-w-[240px] rounded-full border bg-transparent px-3 font-mono text-[11.5px] outline-none"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
                  />
                  <datalist id="meldova-models">
                    {models.map((entry) => (
                      <option key={entry.id} value={entry.id} />
                    ))}
                  </datalist>
                </label>

                <label className="flex min-w-0 items-center">
                  <span className="sr-only">Provider</span>
                  <select
                    aria-label="Provider"
                    value={providerId}
                    onChange={(event) => {
                      const next = event.target.value;
                      setProviderId(next);
                      setModel(readModelForProvider(next));
                    }}
                    className="h-8 max-w-[180px] rounded-full border bg-transparent px-3 pr-7 text-[11.5px] outline-none"
                    style={{
                      borderColor: 'var(--border)',
                      color: 'var(--text-muted)',
                      appearance: 'none',
                      backgroundImage: 'linear-gradient(45deg, transparent 50%, var(--text-faint) 50%), linear-gradient(135deg, var(--text-faint) 50%, transparent 50%)',
                      backgroundPosition: 'calc(100% - 12px) 50%, calc(100% - 8px) 50%',
                      backgroundSize: '4px 4px, 4px 4px',
                      backgroundRepeat: 'no-repeat',
                    }}
                  >
                    {providers.length === 0 && <option value="">No providers</option>}
                    {providers.map((provider) => (
                      <option key={provider.id} value={provider.id}>{provider.label}</option>
                    ))}
                  </select>
                </label>

                <div className="flex items-center gap-1 rounded-full border px-1.5 h-8" style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }} title="Reasoning effort">
                  <button
                    type="button"
                    className="flex h-6 w-6 items-center justify-center rounded-full hover:bg-[var(--bg-hover)]"
                    aria-label="Reduce reasoning"
                    onClick={() => {
                      const levels = ['off','low','medium','high','max'] as const;
                      const i = levels.indexOf(reasoning);
                      setReasoning(levels[Math.max(0, i - 1)] ?? 'off');
                    }}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M5 12h14"/></svg>
                  </button>
                  <span className="min-w-[52px] text-center text-[10.5px] capitalize">{reasoning === 'off' ? 'Reason' : reasoning}</span>
                  <button
                    type="button"
                    className="flex h-6 w-6 items-center justify-center rounded-full hover:bg-[var(--bg-hover)]"
                    aria-label="Increase reasoning"
                    onClick={() => {
                      const levels = ['off','low','medium','high','max'] as const;
                      const i = levels.indexOf(reasoning);
                      setReasoning(levels[Math.min(levels.length - 1, i + 1)] ?? 'max');
                    }}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M12 5v14M5 12h14"/></svg>
                  </button>
                </div>

                {!streaming && send.kind !== 'sending' && state.messages.length > 0 && (
                  <button type="button" onClick={retry} className="h-8 rounded-full px-2 text-[11px] transition-colors hover:bg-[var(--bg-hover)]" style={{ color: 'var(--text-faint)' }} title="Retry last message">
                    Retry
                  </button>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {streaming || send.kind === 'sending' ? (
                  <button
                    type="button"
                    onClick={stop}
                    aria-label="Stop generating"
                    className="flex h-10 w-10 items-center justify-center rounded-[12px] border transition-colors"
                    style={{ borderColor: 'var(--border-strong)', background: 'var(--text)', color: 'var(--bg)' }}
                    title="Stop"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!draft.trim()}
                    aria-label="Send message"
                    className="flex h-10 w-10 items-center justify-center rounded-[12px] border transition-all disabled:opacity-40"
                    style={{ borderColor: 'var(--border-strong)', background: 'var(--text)', color: 'var(--bg)' }}
                    title="Send (Enter)"
                  >
                    <SendIcon size={15} />
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="mx-auto mt-2 flex max-w-[820px] items-center justify-between gap-3 px-2 text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
            <span>{send.kind === 'sending' ? 'Sending...' : streaming ? 'Generating response...' : 'Enter to send / Shift+Enter for a new line'}</span>
            <span>{providerId ? 'Key stays on this machine' : 'No provider selected'}</span>
          </div>
        </form>
      </div>
    </section>
  );
}

