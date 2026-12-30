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
import { ipc, subscribeStream, subscribeAgent, agentStart, agentCancel, agentToolResult, workspaceReadFile, workspaceListDir, workspaceSearch, workspaceWriteFile, workspaceEditFile, workspaceRunCommand, pickProjectFolder, toIpcError, type ChatStartRequest, type StreamEvent, type AgentEvent } from '../lib/ipc';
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
  const [attachments, setAttachments] = useState<{id:string; name:string; dataUrl:string; type:string}[]>([]);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionItems, setMentionItems] = useState<string[]>([]);
  const [mentionIndex, setMentionIndex] = useState(0);
  const attachRef = useRef<HTMLInputElement>(null);
  const [send, setSend] = useState<SendState>({ kind: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const [reasoning, setReasoning] = useState<'off' | 'low' | 'medium' | 'high' | 'max'>(() => {
    try {
      const v = localStorage.getItem('meldova.chat.reasoning');
      if (v === 'low' || v === 'medium' || v === 'high' || v === 'max' || v === 'off') return v;
    } catch {}
    return 'off';
  });
  const [chatMode, setChatMode] = useState<'chat' | 'build' | 'plan'>(() => {
    try { const v = localStorage.getItem('meldova.chat.mode'); return (v === 'build' || v === 'plan' || v === 'chat') ? v : 'chat'; } catch { return 'chat'; }
  });
  const [agentSessionId, setAgentSessionId] = useState<string | null>(null);
  const [pendingTool, setPendingTool] = useState<any | null>(null);
  const [activeProjectPath, setActiveProjectPath] = useState('');
  const [projects, setProjects] = useState<any[]>(() => {
    try { const raw = localStorage.getItem('meldova.projects'); const p = raw ? JSON.parse(raw) : []; return Array.isArray(p) ? p : []; } catch { return []; }
  });
  const [showAddProject, setShowAddProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectPath, setNewProjectPath] = useState('');

  const refreshProjects = useCallback(() => {
    try {
      const raw = localStorage.getItem('meldova.projects');
      const p = raw ? JSON.parse(raw) : [];
      const list = Array.isArray(p) ? p : [];
      setProjects(list);
      const activeId = localStorage.getItem('meldova.activeProject') || '';
      const ap = list.find((x: any) => x && x.id === activeId) || null;
      setActiveProjectName((ap && (ap.name || ap.path)) || '');
      setActiveProjectPath((ap && ap.path) || '');
    } catch {}
  }, []);

  const addProject = useCallback(() => {
    const path = newProjectPath.trim();
    if (!path) return;
    const entry = { id: 'proj-' + Date.now() + '-' + Math.random().toString(36).slice(2,8), name: newProjectName.trim() || path.split(/[/\\]/).filter(Boolean).pop() || 'Project', path, addedAt: new Date().toISOString() };
    const next = [entry, ...projects.filter((p:any) => p.path !== entry.path)];
    setProjects(next);
    try { localStorage.setItem('meldova.projects', JSON.stringify(next)); localStorage.setItem('meldova.activeProject', entry.id); } catch {}
    setActiveProjectName(entry.name);
    setActiveProjectPath(entry.path);
    setNewProjectName(''); setNewProjectPath(''); setShowAddProject(false);
  }, [newProjectName, newProjectPath, projects]);

  const selectProject = useCallback((id: string) => {
    try { if (id) localStorage.setItem('meldova.activeProject', id); else localStorage.removeItem('meldova.activeProject'); } catch {}
    const p = projects.find((x:any)=>x.id===id);
    setActiveProjectName((p && (p.name || p.path)) || '');
    setActiveProjectPath((p && p.path) || '');
  }, [projects]);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => {
    try { return localStorage.getItem('meldova.chat.sidebarOpen') !== '0'; } catch { return true; }
  });
  const [activeProjectName, setActiveProjectName] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<string | null>(null);

  useEffect(() => {
    refreshProjects();
    window.addEventListener('focus', refreshProjects);
    return () => window.removeEventListener('focus', refreshProjects);
  }, [refreshProjects]);

  useEffect(() => {
    try { localStorage.setItem('meldova.chat.sidebarOpen', sidebarOpen ? '1' : '0'); } catch { /* ignore */ }
  }, [sidebarOpen]);

  useEffect(() => {
    try { localStorage.setItem('meldova.chat.reasoning', reasoning); } catch { /* ignore */ }
  }, [reasoning]);
  useEffect(() => {
    try { localStorage.setItem('meldova.chat.mode', chatMode); } catch { /* ignore */ }
  }, [chatMode]);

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
      setError(null);
      setSend({ kind: 'idle' });
      setAgentSessionId(null);
      setPendingTool(null);
      streamRef.current = null;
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
    async (text: string, baseMessages: { role: 'user' | 'assistant'; content: string }[], attachmentsForMessage: {name:string; dataUrl:string; type:string}[] = []) => {
      if (!providerId) {
        setError('Choose a provider in Settings first.');
        return;
      }
      const trimmed = text.trim();
      if (!trimmed) return;

      setError(null);
      setSend({ kind: 'sending' });
      const pendingId = `assistant-pending-${Date.now()}`;
      dispatch({ type: 'send', id: `user-${Date.now()}`, text: trimmed, attachments: attachmentsForMessage });
      // Create the streaming bubble before chatStart so early stream frames are not dropped.
      dispatch({ type: 'started', streamId: 'pending', assistantId: pendingId });

      if (chatMode === 'build' || chatMode === 'plan') {
        if (!activeProjectPath) throw new Error('Select an active project in Settings > Workspace first.');
        setAgentSessionId('pending');
        const r: any = await agentStart({ providerId, model: model || null, conversationId, reasoning, projectPath: activeProjectPath, prompt: trimmed, mode: chatMode === 'plan' ? 'plan' : 'ask' });
        setAgentSessionId(r.sessionId);
        dispatch({ type: 'bind', streamId: r.sessionId });
        return;
      }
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
    [conversationId, model, providerId, reasoning, refreshConversations, chatMode, activeProjectPath, dispatch],
  );

  const history = useMemo(
    () =>
      state.messages
        .filter((message) => !message.streaming && !message.error)
        .map((message) => ({ role: message.role, content: message.content })),
    [state.messages],
  );

  const refreshMention = useCallback(async (query: string) => {
    if (!activeProjectPath) { setMentionItems([]); return; }
    try {
      const r: any = await workspaceListDir(activeProjectPath, '.');
      const entries = Array.isArray(r?.entries) ? r.entries : [];
      const q = query.toLowerCase();
      const items = entries.map((e:any) => String(e.path || e.name || '')).filter((p:string) => p && (!q || p.toLowerCase().includes(q))).slice(0, 8);
      setMentionItems(items);
      setMentionIndex(0);
    } catch { setMentionItems([]); }
  }, [activeProjectPath]);

  const onDraftChange = useCallback((value: string, cursor: number) => {
    setDraft(value);
    const before = value.slice(0, cursor);
    const m = before.match(/(?:^|\s)@([^\s@]*)$/);
    if (m) { setMentionOpen(true); setMentionQuery(m[1] || ''); void refreshMention(m[1] || ''); }
    else { setMentionOpen(false); setMentionQuery(''); }
  }, [refreshMention]);

  const insertMention = useCallback((path: string) => {
    const ta = document.getElementById('meldova-chat-input') as HTMLTextAreaElement | null;
    const cursor = ta?.selectionStart ?? draft.length;
    const before = draft.slice(0, cursor);
    const after = draft.slice(cursor);
    const replaced = before.replace(/(?:^|\s)@([^\s@]*)$/, (match) => (match.startsWith(' ') ? ' @' : '@') + path + ' ');
    const next = replaced + after;
    setDraft(next);
    setMentionOpen(false);
    requestAnimationFrame(() => { if (ta) { const pos = replaced.length; ta.focus(); ta.setSelectionRange(pos, pos); } });
  }, [draft]);

  const addImages = useCallback(async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const reads = await Promise.all(Array.from(files).slice(0, 4).map((file) => new Promise<{id:string;name:string;dataUrl:string;type:string}>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ id: Math.random().toString(36).slice(2), name: file.name, dataUrl: String(reader.result || ''), type: file.type || 'image/*' });
      reader.readAsDataURL(file);
    })));
    setAttachments((prev) => [...prev, ...reads].slice(0, 6));
  }, []);

  const onSubmit = () => {
    const text = draft;
    const trimmedBase = text.trim();
    if (!trimmedBase && attachments.length === 0) return;
    const attachmentNote = attachments.length ? `\n\n[Attached images: ${attachments.map((a)=>a.name).join(', ')}]` : '';
    const finalText = (trimmedBase + attachmentNote).trim();
    const atts = attachments.map((a) => ({ name: a.name, dataUrl: a.dataUrl, type: a.type }));
    setDraft('');
    setAttachments([]);
    setMentionOpen(false);
    void sendTurn(finalText, history, atts);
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
      (lastUser as any).attachments ?? [],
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
        <div className="px-3 pb-3 pt-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 flex-col">
              <span className="section-label">Conversations</span>
              <span className="mt-1 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                {conversations.length} {conversations.length === 1 ? 'thread' : 'threads'}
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
              style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)', color: 'var(--text-muted)' }}
            >
              <PlusIcon size={14} />
            </button>
          </div>

          <div className="mt-3 rounded-[10px] border px-2.5 py-2" style={{ borderColor: 'var(--border)', background: 'color-mix(in srgb, var(--bg-panel) 55%, transparent)' }}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] uppercase tracking-[0.06em]" style={{ color: 'var(--text-faint)' }}>Project</span>
              <button type="button" className="text-[10.5px]" style={{ color: 'var(--accent)' }} onClick={() => setShowAddProject((v)=>!v)}>{showAddProject ? 'Cancel' : '+ Add'}</button>
            </div>
            <select
              className="mt-1.5 h-8 w-full rounded-md border bg-transparent px-2 text-[11px]"
              style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
              value={projects.find((p:any)=>p.path===activeProjectPath)?.id || ''}
              onChange={(e) => selectProject(e.target.value)}
            >
              <option value="">No project selected</option>
              {projects.map((p:any) => <option key={p.id} value={p.id}>{p.name || p.path}</option>)}
            </select>
            {activeProjectPath && <div className="mt-1 truncate font-mono text-[10px]" style={{ color: 'var(--text-faint)' }} title={activeProjectPath}>{activeProjectPath}</div>}
            {showAddProject && (
              <div className="mt-2 flex flex-col gap-1.5">
                <input className="field h-8 text-[11px]" placeholder="Project name (optional)" value={newProjectName} onChange={(e)=>setNewProjectName(e.target.value)} />
                <div className="flex gap-1.5">
                  <input className="field h-8 min-w-0 flex-1 font-mono text-[10.5px]" placeholder="Select a folder..." value={newProjectPath} onChange={(e)=>setNewProjectPath(e.target.value)} />
                  <button type="button" className="btn btn-secondary h-8 px-2 text-[11px]" onClick={async () => { const p = await pickProjectFolder(); if (p) { setNewProjectPath(p); if (!newProjectName.trim()) setNewProjectName(p.split(/[\\/]/).filter(Boolean).pop() || 'Project'); } }}>Browse</button>
                </div>
                <button type="button" className="btn btn-primary h-8 text-[11px]" onClick={addProject} disabled={!newProjectPath.trim()}>Add project</button>
              </div>
            )}
          </div>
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
                        {message.attachments && message.attachments.length > 0 && (
                          <div className="mb-2 flex flex-wrap gap-2">
                            {message.attachments.map((a, idx) => (
                              <a key={idx} href={a.dataUrl} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-[10px] border" style={{ borderColor: 'var(--border)' }} title={a.name}>
                                <img src={a.dataUrl} alt={a.name} className="max-h-48 max-w-[260px] object-contain" style={{ display: 'block' }} />
                              </a>
                            ))}
                          </div>
                        )}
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
            {attachments.length > 0 && (
              <div className="flex flex-wrap gap-2 px-4 pt-3">
                {attachments.map((a) => (
                  <div key={a.id} className="flex items-center gap-2 rounded-[10px] border px-2 py-1" style={{ borderColor: 'var(--border)', background: 'var(--bg-input)' }}>
                    {a.dataUrl ? <img src={a.dataUrl} alt={a.name} className="h-8 w-8 rounded object-cover" /> : null}
                    <span className="max-w-[160px] truncate text-[10.5px]" style={{ color: 'var(--text-muted)' }}>{a.name}</span>
                    <button type="button" className="text-[10px]" style={{ color: 'var(--text-faint)' }} onClick={() => setAttachments((prev)=>prev.filter((x)=>x.id!==a.id))}>×</button>
                  </div>
                ))}
              </div>
            )}

            <div className="relative">
              {mentionOpen && mentionItems.length > 0 && (
                <div className="absolute bottom-full left-4 z-20 mb-2 w-[min(420px,calc(100%-2rem))] rounded-[10px] border p-1 shadow-lg" style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-panel)' }}>
                  {mentionItems.map((item, idx) => (
                    <button
                      key={item}
                      type="button"
                      className="block w-full truncate rounded px-2 py-1.5 text-left text-[11px]"
                      style={{ background: idx === mentionIndex ? 'var(--bg-hover)' : 'transparent', color: 'var(--text-muted)' }}
                      onMouseDown={(e) => { e.preventDefault(); insertMention(item); }}
                    >
                      @{item}
                    </button>
                  ))}
                </div>
              )}
              <textarea
                id="meldova-chat-input"
                value={draft}
                onChange={(event) => onDraftChange(event.target.value, event.target.selectionStart ?? event.target.value.length)}
                onPaste={(event) => {
                  const items = Array.from(event.clipboardData?.items || []);
                  const imageFiles = items.filter((i) => i.type.startsWith('image/')).map((i) => i.getAsFile()).filter(Boolean) as File[];
                  if (imageFiles.length > 0) {
                    event.preventDefault();
                    const dt = new DataTransfer();
                    imageFiles.forEach((f) => dt.items.add(f));
                    void addImages(dt.files);
                  }
                }}
                onKeyDown={(event) => {
                  if (mentionOpen && mentionItems.length > 0) {
                    if (event.key === 'ArrowDown') { event.preventDefault(); setMentionIndex((i)=>Math.min(i+1, mentionItems.length-1)); return; }
                    if (event.key === 'ArrowUp') { event.preventDefault(); setMentionIndex((i)=>Math.max(i-1, 0)); return; }
                    if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); const item = mentionItems[mentionIndex]; if (item) insertMention(item); return; }
                    if (event.key === 'Escape') { setMentionOpen(false); return; }
                  }
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    if (!(streaming || send.kind === 'sending')) onSubmit();
                  }
                }}
                rows={2}
                aria-label="Message"
                placeholder="Add a message... Use @ to tag a project file"
                className="min-h-[56px] w-full resize-none bg-transparent px-4 pt-4 pb-2 text-[13px] leading-relaxed outline-none"
                style={{ color: 'var(--text)' }}
              />
            </div>

            <div className="flex items-end justify-between gap-3 px-3 pb-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <input ref={attachRef} type="file" accept="image/*" multiple className="hidden" onChange={(e) => { void addImages(e.target.files); e.target.value = ''; }} />
                <button
                  type="button"
                  className="icon-btn h-8 w-8 shrink-0 rounded-full border"
                  style={{ borderColor: 'var(--border)', background: 'transparent', color: 'var(--text-muted)' }}
                  title="Attach image"
                  aria-label="Attach image"
                  onClick={() => attachRef.current?.click()}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m21.44 11.05-9.19 9.19a6 6 0 1 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 1 1-2.83-2.83l8.49-8.48"/>
                  </svg>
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

                {pendingTool && (
                  <div className="mr-2 rounded-[10px] border px-2 py-1 text-[10px]" style={{ borderColor: 'var(--warning)', color: 'var(--text-muted)' }}>
                    <span className="mr-2">Approve: {pendingTool.summary}</span>
                    <button className="mr-1 underline" onClick={async () => { const req=pendingTool; setPendingTool(null); try { const a=req.args||{}; let result:any=null; if(req.name==='run_command') result=await workspaceRunCommand(activeProjectPath,String(a.command||''),Number(a.timeoutMs||120000),Boolean(a.background)); else if(req.name==='write_file') result=await workspaceWriteFile({projectPath:activeProjectPath,path:String(a.path||''),content:String(a.content??'')}); else if(req.name==='edit_file') result=await workspaceEditFile({projectPath:activeProjectPath,path:String(a.path||''),oldString:String(a.oldString??''),newString:String(a.newString??''),replaceAll:Boolean(a.replaceAll)}); else if(req.name==='read_file') result=await workspaceReadFile(activeProjectPath,String(a.path||'.')); else if(req.name==='list_dir') result=await workspaceListDir(activeProjectPath,String(a.path||'.')); else if(req.name==='search') result=await workspaceSearch(activeProjectPath,String(a.query||''),Number(a.maxResults||100)); await agentToolResult({sessionId:req.sessionId,toolCallId:req.toolCallId,approved:true,result}); } catch(e:any){ await agentToolResult({sessionId:req.sessionId,toolCallId:req.toolCallId,approved:true,error:e?.message||String(e)}); } }}>Yes</button>
                    <button className="underline" onClick={async () => { const req=pendingTool; setPendingTool(null); await agentToolResult({sessionId:req.sessionId,toolCallId:req.toolCallId,approved:false,error:'User denied'}).catch(()=>{}); }}>No</button>
                  </div>
                )}
                <select
                  className="h-8 rounded-full border px-2.5 text-[10.5px] bg-transparent"
                  style={{ borderColor: 'var(--border)', color: 'var(--text-muted)', background: 'var(--bg-input)' }}
                  value={chatMode}
                  onChange={(e) => setChatMode(e.target.value as 'chat'|'build'|'plan')}
                  title="Mode"
                >
                  <option value="chat">Chat</option>
                  <option value="build">Build</option>
                  <option value="plan">Plan</option>
                </select>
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

