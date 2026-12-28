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
import { AlertIcon, CloseIcon, PlusIcon, RestartIcon } from '../components/icons';
import { MarkdownView } from '../components/Markdown';

type SendState = { kind: 'idle' } | { kind: 'sending' } | { kind: 'streaming'; streamId: string };

export default function Chat() {
  const [state, dispatch] = useReducer(chatReducer, emptyChat);
  const [conversations, setConversations] = useState<ConversationRecord[]>([]);
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [models, setModels] = useState<ModelSummary[]>([]);
  const [providerId, setProviderId] = useState<string>('');
  const [model, setModel] = useState<string>('');
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [send, setSend] = useState<SendState>({ kind: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<string | null>(null);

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
        setProviderId((current) => current || (enabled[0]?.id ?? ''));
      })
      .catch((err) => setError(toIpcError(err).message));
  }, [refreshConversations]);

  // Models follow the chosen provider; a failed list is not fatal, the user can
  // still type a model id.
  useEffect(() => {
    if (!providerId) return;
    let cancelled = false;
    ipc
      .modelsList(providerId)
      .then((list) => {
        if (cancelled) return;
        setModels(list);
        setModel((current) => current || (list[0]?.id ?? ''));
      })
      .catch(() => {
        if (!cancelled) setModels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [providerId]);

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
      dispatch({ type: 'send', id: `user-${Date.now()}`, text: trimmed });

      const request: ChatStartRequest = {
        providerId,
        model: model || null,
        conversationId,
        // Prior turns give the model context; the shell supplies the key.
        messages: [...baseMessages, { role: 'user', content: trimmed }],
      };

      try {
        const started = await ipc.chatStart(request);
        streamRef.current = started.streamId;
        setConversationId(started.conversationId);
        dispatch({ type: 'started', streamId: started.streamId, assistantId: `assistant-${started.streamId}` });
        setSend({ kind: 'streaming', streamId: started.streamId });
        void refreshConversations();
      } catch (err) {
        setSend({ kind: 'idle' });
        setError(toIpcError(err).message);
      }
    },
    [conversationId, model, providerId, refreshConversations],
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
    <section className="flex min-h-0 flex-1 overflow-hidden" aria-label="Chat">
      <aside
        className="flex w-[220px] shrink-0 flex-col border-r"
        style={{ borderColor: 'var(--border)' }}
        aria-label="Conversations"
      >
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-[11px] font-semibold uppercase tracking-[0.1em]" style={{ color: 'var(--text-faint)' }}>
            Chats
          </span>
          <button
            type="button"
            aria-label="New chat"
            onClick={() => {
              setConversationId(null);
              dispatch({ type: 'reset', messages: [] });
            }}
            className="rounded p-1 hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <PlusIcon size={13} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {conversations.length === 0 && (
            <p className="px-1 text-[11.5px]" style={{ color: 'var(--text-faint)' }}>
              No chats yet.
            </p>
          )}
          {conversations.map((conversation) => (
            <div
              key={conversation.id}
              className={cn('group flex items-center gap-1 rounded-md px-2 py-1.5')}
              style={{
                background: conversation.id === conversationId ? 'var(--bg-active)' : 'transparent',
              }}
            >
              <button
                type="button"
                onClick={() => void openConversation(conversation.id)}
                className="min-w-0 flex-1 truncate text-left text-[12px]"
                style={{ color: 'var(--text)' }}
                title={conversation.title}
              >
                {conversation.title}
              </button>
              <button
                type="button"
                aria-label={`Delete ${conversation.title}`}
                onClick={() => void removeConversation(conversation.id)}
                className="rounded p-0.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                style={{ color: 'var(--text-faint)' }}
              >
                <CloseIcon size={11} />
              </button>
            </div>
          ))}
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header
          className="flex items-center gap-2 border-b px-3 py-2"
          style={{ borderColor: 'var(--border)' }}
        >
          <select
            aria-label="Provider"
            value={providerId}
            onChange={(event) => {
              setProviderId(event.target.value);
              setModel('');
            }}
            className="rounded-md border bg-transparent px-2 py-1 text-[12px]"
            style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
          >
            {providers.length === 0 && <option value="">No providers</option>}
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.label}
              </option>
            ))}
          </select>

          <input
            aria-label="Model"
            list="meldova-models"
            value={model}
            onChange={(event) => setModel(event.target.value)}
            placeholder="model id"
            spellCheck={false}
            className="w-[200px] rounded-md border bg-transparent px-2 py-1 font-mono text-[12px] outline-none"
            style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
          />
          <datalist id="meldova-models">
            {models.map((entry) => (
              <option key={entry.id} value={entry.id} />
            ))}
          </datalist>

          <div className="flex-1" />
          {streaming && (
            <button
              type="button"
              onClick={stop}
              className="rounded-md border px-2.5 py-1 text-[11.5px]"
              style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
            >
              Stop
            </button>
          )}
          {!streaming && state.messages.length > 0 && (
            <button
              type="button"
              onClick={retry}
              className="flex items-center gap-1 rounded-md border px-2 py-1 text-[11.5px]"
              style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
            >
              <RestartIcon size={12} />
              Retry
            </button>
          )}
        </header>

        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 border-b px-3 py-2 text-[12px]"
            style={{ borderColor: 'var(--border)', color: 'var(--danger)' }}
          >
            <AlertIcon size={14} />
            {error}
          </div>
        )}

        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-4" role="log" aria-live="polite">
          {state.messages.length === 0 && (
            <div className="mx-auto max-w-[52ch] pt-16 text-center">
              <p className="m-0 text-[15px] font-medium" style={{ color: 'var(--text)' }}>
                Start a conversation
              </p>
              <p className="m-0 mt-1.5 text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
                Messages go straight from this machine to the provider you chose. Your key stays in Windows
                Credential Manager.
              </p>
            </div>
          )}

          <div className="mx-auto flex max-w-[72ch] flex-col gap-3">
            {state.messages.map((message) => (
              <article
                key={message.id}
                className="flex flex-col gap-1"
                style={{ contentVisibility: 'auto', containIntrinsicSize: '0 96px' }}
              >
                <span
                  className="text-[10.5px] font-semibold uppercase tracking-[0.1em]"
                  style={{ color: 'var(--text-faint)' }}
                >
                  {message.role === 'user' ? 'You' : 'Assistant'}
                  {message.cancelled && ' · stopped'}
                </span>
                <div
                  className={cn(
                    'rounded-[var(--radius-panel)] border px-3 py-2 text-[13px] leading-relaxed',
                    message.role === 'user' && 'selectable whitespace-pre-wrap',
                  )}
                  style={{
                    borderColor: 'var(--border)',
                    background: message.role === 'user' ? 'var(--bg-elevated)' : 'var(--bg-panel)',
                    color: 'var(--text)',
                  }}
                >
                  {message.content ? (
                    // A user's own words stay verbatim: typing `**hi**` keeps
                    // the asterisks. Only assistant output is parsed.
                    message.role === 'user' ? (
                      message.content
                    ) : (
                      <MarkdownView text={message.content} />
                    )
                  ) : (
                    (message.streaming ? '…' : '')
                  )}
                  {message.streaming && (
                    <span aria-hidden="true" className="ml-0.5 inline-block animate-pulse">
                      ▌
                    </span>
                  )}
                </div>
                {message.error && (
                  <div className="flex items-start gap-1.5 text-[11.5px]" style={{ color: 'var(--danger)' }}>
                    <AlertIcon size={12} />
                    {message.error.message}
                    {message.error.retryAfterMs !== null && ` Try again in ~${Math.ceil(message.error.retryAfterMs / 1000)}s.`}
                  </div>
                )}
              </article>
            ))}
          </div>
        </div>

        <form
          className="border-t px-4 py-3"
          style={{ borderColor: 'var(--border)' }}
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          <div className="mx-auto flex max-w-[72ch] items-end gap-2">
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  onSubmit();
                }
              }}
              rows={2}
              aria-label="Message"
              placeholder="Message the model…"
              className="min-h-[44px] flex-1 resize-none rounded-[var(--radius-panel)] border bg-transparent px-3 py-2 text-[13px] outline-none"
              style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
            />
            <button
              type="submit"
              disabled={streaming || !draft.trim()}
              className="rounded-[var(--radius-panel)] px-3 py-2 text-[12.5px] font-medium disabled:opacity-40"
              style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
            >
              {send.kind === 'sending' ? 'Sending…' : 'Send'}
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
