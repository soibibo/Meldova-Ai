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
import { ipc, subscribeStream, subscribeAgent, agentStart, agentCancel, agentToolResult, workspaceReadFile, workspaceListDir, workspaceSearch, workspaceWriteFile, workspaceEditFile, workspaceRunCommand, pickProjectFolder, workspaceUndo, toIpcError, type ChatStartRequest, type StreamEvent, type AgentEvent } from '../lib/ipc';
import { chatReducer, emptyChat } from '../app/chatState';
import { cn } from '../lib/cn';
import { AlertIcon, CloseIcon, PlusIcon, SendIcon } from '../components/icons';
import { MarkdownView } from '../components/Markdown';
import { SelectMenu } from '../components/SelectMenu';
import hljs from 'highlight.js/lib/common';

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

const RECENT_MODELS_KEY = 'meldova.chat.recentModels';
type ModelCaps = { vision: boolean; reasoning: boolean };
function readModelCaps(providerId: string, modelId: string): ModelCaps {
  try {
    const raw = localStorage.getItem(`meldova.modelCaps.${providerId}.${modelId}`);
    if (!raw) return { vision: true, reasoning: true };
    const p = JSON.parse(raw) as any;
    return { vision: p?.vision !== false, reasoning: p?.reasoning !== false };
  } catch {
    return { vision: true, reasoning: true };
  }
}
type RecentModel = { providerId: string; model: string; label?: string };
function readRecentModels(): RecentModel[] {
  try {
    const raw = localStorage.getItem(RECENT_MODELS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => x && typeof x.providerId === 'string' && typeof x.model === 'string').slice(0, 8) : [];
  } catch { return []; }
}
function pushRecentModel(entry: RecentModel) {
  try {
    const list = readRecentModels().filter((x) => !(x.providerId === entry.providerId && x.model === entry.model));
    list.unshift(entry);
    localStorage.setItem(RECENT_MODELS_KEY, JSON.stringify(list.slice(0, 8)));
  } catch { /* ignore */ }
}


function langFromPath(path: string): string {
  const p = (path || '').toLowerCase();
  const ext = p.includes('.') ? (p.split('.').pop() || '') : '';
  const map: Record<string, string> = {
    ts: 'typescript', tsx: 'tsx', js: 'javascript', jsx: 'jsx', mjs: 'javascript', cjs: 'javascript',
    rs: 'rust', py: 'python', rb: 'ruby', go: 'go', java: 'java', kt: 'kotlin', swift: 'swift',
    c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp',
    json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml', xml: 'xml', svg: 'xml',
    html: 'html', htm: 'html', css: 'css', scss: 'scss', less: 'less',
    md: 'markdown', mdx: 'markdown', sql: 'sql', sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell',
    php: 'php', vue: 'vue', svelte: 'svelte', dart: 'dart', lua: 'lua',
    dockerfile: 'dockerfile', makefile: 'makefile',
  };
  const name = p.split('/').pop() || p.split('\\').pop() || '';
  if (name === 'dockerfile') return 'dockerfile';
  if (name === 'makefile') return 'makefile';
  return map[ext] || '';
}

function clipText(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + '\n… (truncated)';
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function highlightLines(code: string, lang: string): string[] {
  const src = code.replace(/\r\n/g, '\n');
  try {
    const language = lang && hljs.getLanguage(lang) ? lang : undefined;
    const html = language ? hljs.highlight(src, { language, ignoreIllegals: true }).value : hljs.highlightAuto(src).value;
    // Split highlighted HTML into per-line HTML while keeping spans balanced.
    const lines = html.split('\n');
    const out: string[] = [];
    let open: string[] = [];
    for (const line of lines) {
      let prefix = open.join('');
      let merged = prefix + line;
      // count tags
      const tagRe = /<span\b[^>]*>|<\/span>/g;
      let m: RegExpExecArray | null;
      const stack = [...open];
      while ((m = tagRe.exec(line)) !== null) {
        const tag = m[0];
        if (tag.startsWith('</')) stack.pop();
        else stack.push(tag);
      }
      // close all open tags at end of line
      let suffix = '';
      for (let i = 0; i < stack.length; i++) suffix += '</span>';
      out.push(merged + suffix);
      open = stack;
    }
    return out;
  } catch {
    return src.split('\n').map(escapeHtml);
  }
}

type DiffRow = { kind: 'ctx' | 'add' | 'del'; oldNo?: number; newNo?: number; text: string };

function simpleLineDiff(oldStr: string, newStr: string): DiffRow[] {
  const a = oldStr.replace(/\r\n/g, '\n').split('\n');
  const b = newStr.replace(/\r\n/g, '\n').split('\n');
  const rows: DiffRow[] = [];
  let i = 0, j = 0;
  let oldNo = 1, newNo = 1;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      rows.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: a[i] ?? '' });
      i++; j++; continue;
    }
    let found = false;
    for (let k = 1; k < 4; k++) {
      if (i + k < a.length && j < b.length && a[i + k] === b[j]) {
        for (let x = 0; x < k; x++) rows.push({ kind: 'del', oldNo: oldNo++, text: a[i + x] ?? '' });
        i += k; found = true; break;
      }
      if (j + k < b.length && i < a.length && b[j + k] === a[i]) {
        for (let x = 0; x < k; x++) rows.push({ kind: 'add', newNo: newNo++, text: b[j + x] ?? '' });
        j += k; found = true; break;
      }
    }
    if (found) continue;
    if (i < a.length && j < b.length) {
      rows.push({ kind: 'del', oldNo: oldNo++, text: a[i] ?? '' });
      rows.push({ kind: 'add', newNo: newNo++, text: b[j] ?? '' });
      i++; j++;
    } else if (i < a.length) {
      rows.push({ kind: 'del', oldNo: oldNo++, text: a[i++] ?? '' });
    } else {
      rows.push({ kind: 'add', newNo: newNo++, text: b[j++] ?? '' });
    }
  }
  return rows;
}

function CodePreview({ code, path, maxHeight = 340 }: { code: string; path: string; maxHeight?: number }) {
  const lang = langFromPath(path);
  const lines = useMemo(() => highlightLines(code, lang), [code, lang]);
  return (
    <div className="hljs-code overflow-auto font-mono text-[12px] leading-[1.7]" style={{ maxHeight, background: '#1e1a1d' }}>
      <table className="w-full border-collapse" style={{ borderSpacing: 0 }}>
        <tbody>
          {lines.map((html, i) => (
            <tr key={i}>
              <td className="select-none px-3 text-right align-top" style={{ width: 1, whiteSpace: 'nowrap', color: '#6f6a70', background: 'rgba(0,0,0,0.12)', borderRight: '1px solid rgba(255,255,255,0.04)' }}>{i + 1}</td>
              <td className="px-3 align-top whitespace-pre-wrap break-words" style={{ color: '#d6d1d6' }} dangerouslySetInnerHTML={{ __html: html || '&nbsp;' }} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DiffPreview({ oldStr, newStr, path, maxHeight = 340 }: { oldStr: string; newStr: string; path: string; maxHeight?: number }) {
  const lang = langFromPath(path);
  const rows = useMemo(() => simpleLineDiff(oldStr, newStr), [oldStr, newStr]);
  const oldLines = useMemo(() => highlightLines(oldStr, lang), [oldStr, lang]);
  const newLines = useMemo(() => highlightLines(newStr, lang), [newStr, lang]);
  // map line numbers to highlighted html
  const oldMap = new Map<number, string>();
  const newMap = new Map<number, string>();
  oldLines.forEach((h, idx) => oldMap.set(idx + 1, h));
  newLines.forEach((h, idx) => newMap.set(idx + 1, h));

  return (
    <div className="hljs-code overflow-auto font-mono text-[12px] leading-[1.7]" style={{ maxHeight, background: '#1e1a1d' }}>
      <table className="w-full border-collapse" style={{ borderSpacing: 0 }}>
        <tbody>
          {rows.map((r, i) => {
            const isDel = r.kind === 'del';
            const isAdd = r.kind === 'add';
            const bg = isDel ? 'rgba(166, 52, 58, 0.28)' : isAdd ? 'rgba(46, 120, 70, 0.28)' : 'transparent';
            const gutterBg = isDel ? 'rgba(166, 52, 58, 0.22)' : isAdd ? 'rgba(46, 120, 70, 0.22)' : 'rgba(0,0,0,0.12)';
            const numColor = isDel ? '#d07a7a' : isAdd ? '#7fcf98' : '#6f6a70';
            const lineNo = r.oldNo ?? r.newNo ?? '';
            const html = isDel ? (oldMap.get(r.oldNo ?? -1) ?? escapeHtml(r.text))
              : isAdd ? (newMap.get(r.newNo ?? -1) ?? escapeHtml(r.text))
              : (newMap.get(r.newNo ?? -1) ?? oldMap.get(r.oldNo ?? -1) ?? escapeHtml(r.text));
            return (
              <tr key={i} style={{ background: bg }}>
                <td className="select-none px-3 text-right align-top" style={{ width: 1, whiteSpace: 'nowrap', color: numColor, background: gutterBg, borderRight: '1px solid rgba(255,255,255,0.04)' }}>{lineNo}</td>
                <td className="px-3 align-top whitespace-pre-wrap break-words" style={{ color: '#d6d1d6' }} dangerouslySetInnerHTML={{ __html: html || '&nbsp;' }} />
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function formatToolResult(name: string, args: any, result: any): string {
  if (!result) return String(name);
  if (result.error) return String(result.error);
  if (name === 'run_command') {
    const cmd = String(args?.command || '');
    const out = String(result.stdout || result.stderr || '').trim();
    const first = out.split(/\r?\n/).find((l: string) => l.trim()) || '';
    const code = typeof result.exitCode === 'number' ? ` (exit ${result.exitCode})` : '';
    return (cmd ? cmd : 'command') + code + (first ? `\n${first.slice(0, 180)}` : '');
  }
  if (name === 'write_file') {
    const bytes = typeof result.bytes === 'number' ? ` (${result.bytes} bytes)` : '';
    return `Wrote ${String(args?.path || result.path || 'file')}${bytes}`;
  }
  if (name === 'edit_file') {
    const reps = typeof result.replacements === 'number' ? ` (${result.replacements} change${result.replacements === 1 ? '' : 's'})` : '';
    return `Edited ${String(args?.path || result.path || 'file')}${reps}`;
  }
  if (name === 'read_file') {
    if (Array.isArray(result.entries)) {
      const pth = String(args?.path || result.path || '.');
      return `Listed ${pth} (${result.entries.length} items)${result.notice ? ' - auto-corrected from read_file' : ''}`;
    }
    const pth = String(args?.path || result.path || 'file');
    const bytes = typeof result.bytes === 'number' ? ` (${result.bytes} bytes)` : '';
    return `Read ${pth}${bytes}`;
  }
  if (name === 'list_dir') {
    const p = String(args?.path || '.');
    const n = Array.isArray(result.entries) ? result.entries.length : null;
    return `Listed ${p}${n !== null ? ` (${n} items)` : ''}`;
  }
  if (name === 'search') {
    const q = String(args?.query || '');
    const n = Array.isArray(result.results) ? result.results.length : Array.isArray(result.matches) ? result.matches.length : (typeof result.count === 'number' ? result.count : null);
    return `Search "${q}"${n !== null ? ` (${n} match${n===1?'':'es'})` : ''}`;
  }
  return String(result?.message || name);
}

export default function Chat() {
  const [state, dispatch] = useReducer(chatReducer, emptyChat);
  const [conversations, setConversations] = useState<ConversationRecord[]>([]);
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [models, setModels] = useState<ModelSummary[]>([]);
  const [providerId, setProviderId] = useState<string>(() => readStored(LAST_PROVIDER_KEY));
  const [model, setModel] = useState<string>(() => {
    const p = readStored(LAST_PROVIDER_KEY);
    return readModelForProvider(p) || '';
  });
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<{id:string; name:string; dataUrl:string; type:string}[]>([]);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionItems, setMentionItems] = useState<string[]>([]);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState('');
  const modelPickerRef = useRef<HTMLDivElement>(null);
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
  const [accessMode, setAccessMode] = useState<'accept-edits' | 'full-access'>(() => {
    try { const v = localStorage.getItem('meldova.chat.accessMode'); return v === 'full-access' ? 'full-access' : 'accept-edits'; } catch { return 'accept-edits'; }
  });
  const [agentSessionId, setAgentSessionId] = useState<string | null>(null);
  const [pendingTool, setPendingTool] = useState<any | null>(null);
  const [agentStatus, setAgentStatus] = useState<string>('');
  const [activeProjectPath, setActiveProjectPath] = useState('');
  const [projects, setProjects] = useState<any[]>(() => {
    try { const raw = localStorage.getItem('meldova.projects'); const p = raw ? JSON.parse(raw) : []; return Array.isArray(p) ? p : []; } catch { return []; }
  });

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

  const addProjectFromPicker = useCallback(async () => {
    const picked = await pickProjectFolder();
    if (!picked) return;
    const path = picked.trim();
    if (!path) return;
    try {
      const raw = localStorage.getItem('meldova.projects');
      const existing = raw ? JSON.parse(raw) : [];
      const list = Array.isArray(existing) ? existing : [];
      const name = path.split(/[/\\]/).filter(Boolean).pop() || 'Project';
      const entry = { id: 'proj-' + Date.now() + '-' + Math.random().toString(36).slice(2,8), name, path, addedAt: new Date().toISOString() };
      const next = [entry, ...list.filter((p:any) => p && p.path !== entry.path)];
      localStorage.setItem('meldova.projects', JSON.stringify(next));
      localStorage.setItem('meldova.activeProject', entry.id);
      setProjects(next);
      setActiveProjectName(entry.name);
      setActiveProjectPath(entry.path);
    } catch (err) {
      setError(toIpcError(err).message);
    }
  }, []);

  const selectProject = useCallback((id: string) => {
    try {
      if (id) localStorage.setItem('meldova.activeProject', id); else localStorage.removeItem('meldova.activeProject');
      const raw = localStorage.getItem('meldova.projects');
      const list = raw ? JSON.parse(raw) : [];
      const arr = Array.isArray(list) ? list : [];
      const p = arr.find((x:any)=>x && x.id===id);
      setActiveProjectName((p && (p.name || p.path)) || '');
      setActiveProjectPath((p && p.path) || '');
    } catch {
      setActiveProjectName('');
      setActiveProjectPath('');
    }
  }, []);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => {
    try { return localStorage.getItem('meldova.chat.sidebarOpen') !== '0'; } catch { return true; }
  });
  const [activeProjectName, setActiveProjectName] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<string | null>(null);
  const activeProjectPathRef = useRef('');
  useEffect(() => { activeProjectPathRef.current = activeProjectPath; }, [activeProjectPath]);
  const pendingToolRunRef = useRef<((approved: boolean) => Promise<void>) | null>(null);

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
  useEffect(() => {
    try { localStorage.setItem('meldova.chat.accessMode', accessMode); } catch { /* ignore */ }
  }, [accessMode]);

  const streaming = send.kind === 'streaming';

  // Stream frames: one subscription for the life of the screen.
  useEffect(() => {
    let dispose: (() => void) | null = null;
    let cancelled = false;
    void subscribeStream((event: StreamEvent) => {
      if (event.type === 'delta') {
        dispatch({ type: 'delta', streamId: event.streamId, text: event.text });
      } else if (event.type === 'finish') {
        dispatch({ type: 'finish', streamId: event.streamId, cancelled: event.cancelled, finishReason: event.finishReason });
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
    let dispose: (() => void) | null = null;
    let cancelled = false;
    void subscribeAgent((event: AgentEvent) => {
      if (event.type === 'delta') {
        dispatch({ type: 'delta', streamId: event.sessionId, text: event.text });
      } else if (event.type === 'status') {
        setAgentStatus(event.message || event.state || '');
      } else if (event.type === 'tool_request') {
        const req = {
          sessionId: event.sessionId,
          toolCallId: event.toolCallId,
          name: event.name,
          args: event.args || {},
          summary: event.summary || event.name,
          requiresApproval: !!event.requiresApproval,
        };
        dispatch({
          type: 'activity-add',
          streamId: req.sessionId,
          activity: {
            id: req.toolCallId,
            kind: 'tool',
            name: req.name,
            label: req.summary,
            detail: req.name === 'run_command' ? String((req.args as any)?.command || '') : (req.name === 'write_file' || req.name === 'edit_file' || req.name === 'read_file' || req.name === 'list_dir') ? String((req.args as any)?.path || '') : req.name === 'search' ? String((req.args as any)?.query || '') : undefined,
            status: req.requiresApproval ? 'running' : 'running',
            startedAt: Date.now(),
            meta: { args: req.args },
          },
        });
        const runTool = async (approved: boolean) => {
          if (!approved) {
            dispatch({ type: 'activity-update', streamId: req.sessionId, id: req.toolCallId, patch: { status: 'error', detail: (req.summary || req.name) + ' (denied)', endedAt: Date.now() } });
            await agentToolResult({ sessionId: req.sessionId, toolCallId: req.toolCallId, approved: false, error: 'User denied' }).catch(() => {});
            return;
          }
          try {
            const a = (req.args || {}) as any;
            let result: any = null;
            if (req.name === 'run_command') result = await workspaceRunCommand(activeProjectPathRef.current, String(a.command || ''), Number(a.timeoutMs || 120000), Boolean(a.background));
            else if (req.name === 'write_file') result = await workspaceWriteFile({ projectPath: activeProjectPathRef.current, path: String(a.path || ''), content: String(a.content ?? '') });
            else if (req.name === 'edit_file') result = await workspaceEditFile({ projectPath: activeProjectPathRef.current, path: String(a.path || ''), oldString: String(a.oldString ?? ''), newString: String(a.newString ?? ''), replaceAll: Boolean(a.replaceAll) });
            else if (req.name === 'read_file') {
              try {
                result = await workspaceReadFile(activeProjectPathRef.current, String(a.path || '.'));
              } catch (readErr: any) {
                const msg = String(readErr?.message || readErr || '');
                if (msg.toLowerCase().includes('is a directory')) {
                  const listed = await workspaceListDir(activeProjectPathRef.current, String(a.path || '.'));
                  result = { ...listed, notice: 'read_file was requested on a directory; returned list_dir result instead.' };
                } else {
                  throw readErr;
                }
              }
            }
            else if (req.name === 'list_dir') result = await workspaceListDir(activeProjectPathRef.current, String(a.path || '.'));
            else if (req.name === 'search') result = await workspaceSearch(activeProjectPathRef.current, String(a.query || ''), Number(a.maxResults || 100));
            else result = { ok: false, error: `Unknown tool: ${req.name}` };
            const detail = formatToolResult(req.name, a, result);
            dispatch({ type: 'activity-update', streamId: req.sessionId, id: req.toolCallId, patch: { status: 'done', detail, endedAt: Date.now(), meta: { args: req.args, result } } });
            await agentToolResult({ sessionId: req.sessionId, toolCallId: req.toolCallId, approved: true, result });
          } catch (e: any) {
            dispatch({ type: 'activity-update', streamId: req.sessionId, id: req.toolCallId, patch: { status: 'error', detail: e?.message || String(e), endedAt: Date.now() } });
            await agentToolResult({ sessionId: req.sessionId, toolCallId: req.toolCallId, approved: true, error: e?.message || String(e) }).catch(() => {});
          }
        };
        if (!req.requiresApproval) {
          void runTool(true);
        } else {
          pendingToolRunRef.current = runTool;
          setPendingTool(req);
        }
      } else if (event.type === 'tool_done') {
        setAgentStatus('');
      } else if (event.type === 'finish') {
        dispatch({ type: 'finish', streamId: event.sessionId, cancelled: event.cancelled, finishReason: event.finishReason });
        if (event.conversationId) setConversationId((prev) => prev || event.conversationId);
        streamRef.current = null;
        setAgentSessionId(null);
        setPendingTool(null); pendingToolRunRef.current = null;
        setAgentStatus('');
        setSend({ kind: 'idle' });
        void refreshConversations();
      } else if (event.type === 'error') {
        dispatch({ type: 'error', streamId: event.sessionId, code: event.code, message: event.message, retryAfterMs: null });
        streamRef.current = null;
        setAgentSessionId(null);
        setPendingTool(null); pendingToolRunRef.current = null;
        setAgentStatus('');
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
  }, [refreshConversations]);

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
    const providerDefault = providers.find((p) => p.id === providerId)?.defaultModel?.trim() || '';
    ipc
      .modelsList(providerId)
      .then((list) => {
        if (cancelled) return;
        setModels(list);
        setModel(() => {
          const remembered = readModelForProvider(providerId);
          if (remembered) return remembered;
          if (providerDefault) return providerDefault;
          return list[0]?.id ?? '';
        });
      })
      .catch(() => {
        if (cancelled) return;
        setModels([]);
        setModel((current) => readModelForProvider(providerId) || providerDefault || current);
      });
    return () => {
      cancelled = true;
    };
  }, [providerId, providers]);

  useEffect(() => {
    if (model) writeStored(LAST_MODEL_KEY, model);
  }, [model]);

  useEffect(() => {
    if (providerId && model) writeModelForProvider(providerId, model);
  }, [providerId, model]);

  useEffect(() => {
    if (!modelPickerOpen) return;
    const onDown = (e: MouseEvent) => {
      const el = modelPickerRef.current;
      if (el && !el.contains(e.target as Node)) setModelPickerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setModelPickerOpen(false); };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey); };
  }, [modelPickerOpen]);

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
      setPendingTool(null); pendingToolRunRef.current = null;
      setAgentStatus('');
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

  const sendingRef = useRef(false);
  const sendTurn = useCallback(
    async (text: string, baseMessages: { role: 'user' | 'assistant'; content: string }[], attachmentsForMessage: {name:string; dataUrl:string; type:string}[] = []) => {
      if (sendingRef.current) return;
      sendingRef.current = true;
      try {
      if (!providerId) {
        setError('Choose a provider in Settings first.');
        return;
      }
      const trimmed = text.trim();
      if (!trimmed) return;
      if (providerId && model) writeModelForProvider(providerId, model);

      setError(null);
      setAgentStatus('');
      setSend({ kind: 'sending' });
      const pendingId = `assistant-pending-${Date.now()}`;
      dispatch({ type: 'send', id: `user-${Date.now()}`, text: trimmed, attachments: attachmentsForMessage });
      // Create the streaming bubble before chatStart so early stream frames are not dropped.
      dispatch({ type: 'started', streamId: 'pending', assistantId: pendingId });

      const providerDefaultModel = providers.find((p) => p.id === providerId)?.defaultModel?.trim() || '';
      const resolvedModel = (model || '').trim() || providerDefaultModel || null;
      const caps = (providerId && resolvedModel) ? readModelCaps(providerId, resolvedModel) : { vision: true, reasoning: true };
      const effectiveReasoning = caps.reasoning ? reasoning : 'off';
      if (chatMode === 'build' || chatMode === 'plan') {
        try {
          if (!activeProjectPath) throw new Error('Select a project in Chat first (use + to add a folder).');
          setAgentSessionId('pending');
          const agentMode = chatMode === 'plan' ? 'plan' : (accessMode === 'full-access' ? 'full-access' : 'auto-edit');
          const r: any = await agentStart({ providerId, model: resolvedModel, conversationId, reasoning: effectiveReasoning, projectPath: activeProjectPath, prompt: trimmed, mode: agentMode });
          setAgentSessionId(r.sessionId);
          streamRef.current = r.sessionId;
          dispatch({ type: 'bind', streamId: r.sessionId });
          setSend({ kind: 'streaming', streamId: r.sessionId });
          void refreshConversations();
        } catch (err) {
          const e = toIpcError(err);
          dispatch({ type: 'error', streamId: 'pending', code: e.code, message: e.message, retryAfterMs: null });
          setAgentSessionId(null);
          setAgentStatus('');
          streamRef.current = null;
          setSend({ kind: 'idle' });
        }
        return;
      }

      const projectNote = (activeProjectPath && baseMessages.length === 0)
        ? `[Active local project in Meldova: ${activeProjectName || activeProjectPath.split(/[/\\\\]/).filter(Boolean).pop() || 'Project'} | ${activeProjectPath}. You can reference this project. If the user asks to read/inspect/edit/refactor/run project files, tell them to switch to Build or Plan mode. Do not claim you cannot see the project selection.]\n\n`
        : '';
      const userContent = projectNote ? (projectNote + trimmed) : trimmed;

      const request: ChatStartRequest = {
        providerId,
        model: resolvedModel,
        conversationId,
        reasoning: effectiveReasoning,
        // Prior turns give the model context; the shell supplies the key.
        messages: [
          ...baseMessages,
          {
            role: 'user',
            content: userContent,
            ...(caps.vision && attachmentsForMessage.length > 0 ? { attachments: attachmentsForMessage } : {}),
          },
        ],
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
      } finally {
        sendingRef.current = false;
      }
    },
    [conversationId, model, providerId, reasoning, refreshConversations, chatMode, activeProjectPath, dispatch, providers],
  );

  const history = useMemo(() => {
    // Keep only completed, non-error turns with content. Drop orphan/duplicate
    // user messages from failed attempts (they would create malformed sequences).
    const clean = state.messages.filter((m) => !m.streaming && !m.error && m.content.trim());
    const out: { role: 'user' | 'assistant'; content: string }[] = [];
    for (const m of clean) {
      const last = out[out.length - 1];
      if (last && last.role === m.role) {
        // Consecutive same-role message means a prior turn was orphaned; keep the latest.
        out[out.length - 1] = { role: m.role, content: m.content };
      } else {
        out.push({ role: m.role, content: m.content });
      }
    }
    // A trailing user message is an orphan from a failed attempt; current send appends the new user.
    if (out.length > 0 && out[out.length - 1]?.role === 'user') out.pop();
    return out;
  }, [state.messages]);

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
    if (m) { setMentionOpen(true); void refreshMention(m[1] || ''); }
    else { setMentionOpen(false); }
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
    const providerDefaultModel = providers.find((p) => p.id === providerId)?.defaultModel?.trim() || '';
    const resolvedModel = (model || '').trim() || providerDefaultModel || null;
    const caps = (providerId && resolvedModel) ? readModelCaps(providerId, resolvedModel) : { vision: true, reasoning: true };
    const useAttachments = caps.vision ? attachments : [];
    if (!caps.vision && attachments.length > 0) {
      setError('Image is disabled for this model. Enable Vision for this model in Providers.');
    }
    const finalText = trimmedBase;
    const atts = useAttachments.map((a) => ({ name: a.name, dataUrl: a.dataUrl, type: a.type }));
    setDraft('');
    setAttachments([]);
    setMentionOpen(false);
    void sendTurn(finalText, history, atts);
  };

  const stop = () => {
    if (agentSessionId) {
      dispatch({ type: 'cancel-requested' });
      void agentCancel(agentSessionId).catch((err) => setError(toIpcError(err).message));
      streamRef.current = null;
      setAgentSessionId(null);
      setAgentStatus('');
      setSend({ kind: 'idle' });
      return;
    }
    if (streamRef.current) {
      dispatch({ type: 'cancel-requested' });
      void ipc.chatCancel(streamRef.current).catch((err) => setError(toIpcError(err).message));
      return;
    }
    // stale UI guard
    setSend({ kind: 'idle' });
    setAgentStatus('');
    setPendingTool(null); pendingToolRunRef.current = null;
  };

  const retry = () => {
    const lastUser = [...state.messages].reverse().find((message) => message.role === 'user');
    if (!lastUser) return;
    const before = state.messages.slice(0, state.messages.lastIndexOf(lastUser));
    // Build clean history from messages before the retried user turn.
    const clean: { role: 'user' | 'assistant'; content: string }[] = [];
    for (const m of before) {
      if (m.streaming || m.error || !m.content.trim()) continue;
      const last = clean[clean.length - 1];
      if (last && last.role === m.role) clean[clean.length - 1] = { role: m.role, content: m.content };
      else clean.push({ role: m.role, content: m.content });
    }
    if (clean.length > 0 && clean[clean.length - 1]?.role === 'user') clean.pop();
    dispatch({
      type: 'reset',
      messages: before.filter((m) => !m.streaming).map((message) => ({ ...message, streaming: false, error: null })),
    });
    void sendTurn(lastUser.content, clean, (lastUser as any).attachments ?? []);
  };

  return (
    <section className="flex h-full min-h-0 flex-1 overflow-hidden" aria-label="Chat">
      <div className="relative flex min-h-0 shrink-0">
      {sidebarOpen && (
      <aside
        className="flex min-h-0 w-[264px] shrink-0 flex-col border-r"
        style={{
          borderColor: 'var(--border)',
          background: 'var(--bg)',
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

          <div className="mt-3 rounded-[12px] border px-2.5 py-2" style={{ borderColor: 'var(--border)', background: 'color-mix(in srgb, var(--bg-panel) 55%, transparent)' }}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] uppercase tracking-[0.06em]" style={{ color: 'var(--text-faint)' }}>Project</span>
              <button
                type="button"
                className="icon-btn h-7 w-7 rounded-full border"
                style={{ borderColor: 'var(--border)', background: 'var(--bg-input)', color: 'var(--text-muted)' }}
                title="Add project folder"
                aria-label="Add project folder"
                onClick={() => void addProjectFromPicker()}
              >
                <PlusIcon size={13} />
              </button>
            </div>
            <select
              className="mt-2 h-8 w-full rounded-md border bg-transparent px-2 text-[11px] outline-none"
              style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
              value={projects.find((p:any)=>p.path===activeProjectPath)?.id || (projects.find((p:any)=>p.id===localStorage.getItem('meldova.activeProject'))?.id ?? '')}
              onChange={(e) => selectProject(e.target.value)}
            >
              <option value="">No project selected</option>
              {projects.map((p:any) => <option key={p.id} value={p.id}>{p.name || p.path}</option>)}
            </select>
            {activeProjectPath ? (
              <div className="mt-1.5 flex items-center gap-2 rounded-md px-1.5 py-1" style={{ background: 'var(--bg-input)' }}>
                <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: 'var(--accent)' }} />
                <div className="min-w-0 truncate font-mono text-[10px]" style={{ color: 'var(--text-faint)' }} title={activeProjectPath}>{activeProjectPath}</div>
              </div>
            ) : (
              <div className="mt-1.5 text-[10px]" style={{ color: 'var(--text-faint)' }}>Add a folder to use Build/Plan.</div>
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
            <div className="mx-auto flex h-full max-w-[720px] flex-col items-center justify-center py-10 text-center fade-rise">
              <div
                className="mb-5 flex h-12 w-12 items-center justify-center rounded-[14px] border"
                style={{
                  background: 'var(--bg-panel)',
                  color: 'var(--text-muted)',
                  borderColor: 'var(--border)',
                }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 3v4M12 17v4M4.2 7.2l2.8 1.6M17 14.8l2.8 1.6M3 12h4M17 12h4M4.2 16.8 7 15.2M17 9.2l2.8-1.6" />
                  <circle cx="12" cy="12" r="3" />
                </svg>
              </div>
              <h2 className="m-0 text-[28px] font-semibold tracking-tight" style={{ color: 'var(--text)' }}>
                What do you want to do?
              </h2>
              <p className="mb-0 mt-3 max-w-[48ch] text-[14px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                Pick a project, choose a model, and start. Build and Plan can read and edit your local project.
              </p>
              <div className="mt-8 flex flex-wrap justify-center gap-2">
                {SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    onClick={() => setDraft(suggestion)}
                    className="rounded-[10px] border px-3 py-2 text-[12.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)', color: 'var(--text-muted)' }}
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="mx-auto flex max-w-[860px] flex-col">
              {state.messages.map((message, index) => {
                const isUser = message.role === 'user';
                const prev = state.messages[index - 1];
                const showTurnGap = index > 0 && !(prev?.role === 'user' && !isUser);
                return (
                  <article
                    key={message.id}
                    className={cn('fade-rise', showTurnGap ? 'mt-6' : 'mt-0')}
                  >
                    {isUser ? (
                      <div className="flex w-full min-w-0 justify-end">
                        <div className="w-fit max-w-[min(78%,680px)] min-w-0">
                          <div className="mb-2 flex items-center justify-end gap-2">
                            <span className="text-[12px] font-semibold" style={{ color: 'var(--text-muted)' }}>You</span>
                          </div>
                          <div
                            className="rounded-[18px] border px-4 py-3 text-[14px] leading-relaxed selectable whitespace-pre-wrap"
                            style={{
                              background: 'color-mix(in srgb, var(--accent-soft) 55%, var(--bg-panel))',
                              color: 'var(--text)',
                              borderColor: 'color-mix(in srgb, var(--accent) 18%, var(--border))',
                            }}
                          >
                            {message.attachments && message.attachments.length > 0 && (
                              <div className="mb-2 flex flex-wrap justify-end gap-2">
                                {message.attachments.map((a, idx) => (
                                  <a key={idx} href={a.dataUrl} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-[8px] border" style={{ borderColor: 'var(--border)' }} title={a.name}>
                                    <img src={a.dataUrl} alt={a.name} className="h-16 w-16 object-cover" style={{ display: 'block' }} />
                                  </a>
                                ))}
                              </div>
                            )}
                            {message.content}
                          </div>
                          <div className="mt-1.5 flex justify-end">
                            <button
                              type="button"
                              className="inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-hover)]"
                              style={{ color: 'var(--text-faint)' }}
                              onClick={async () => {
                                try {
                                  await workspaceUndo();
                                  setError(null);
                                  setAgentStatus('Reverted last checkpoint.');
                                  setTimeout(() => setAgentStatus(''), 2000);
                                } catch (err) {
                                  setError(toIpcError(err).message);
                                }
                              }}
                              title="Revert from checkpoint"
                              aria-label="Revert from checkpoint"
                            >
                              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M9 14 4 9l5-5" />
                                <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v0a5.5 5.5 0 0 1-5.5 5.5H11" />
                              </svg>
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="w-full min-w-0 pt-1">
                        <div className="mb-2 flex items-center gap-2">
                          <span className="text-[12px] font-semibold" style={{ color: 'var(--text-muted)' }}>Meldova</span>
                          {message.streaming && <span className="text-[11px]" style={{ color: 'var(--text-faint)' }}>working</span>}
                        </div>

                        {message.activities && message.activities.length > 0 && (
                          <div className="mb-4 flex flex-col">
                            {message.activities.map((a) => {
                              const err = a.status === 'error';
                              const running = a.status === 'running';
                              const secs = a.endedAt ? Math.max(0, Math.round((a.endedAt - a.startedAt) / 1000)) : null;
                              const isCmd = a.name === 'run_command';
                              const result = (a.meta?.result || {}) as any;
                              const args = (a.meta?.args || {}) as any;
                              const added = typeof result?.added === 'number' ? result.added : null;
                              const removed = typeof result?.removed === 'number' ? result.removed : null;
                              const filePath = String(args?.path || result?.path || '');
                              const fileName = filePath ? (filePath.replace(/\\/g,'/').split('/').filter(Boolean).pop() || filePath) : '';
                              const commandLine = isCmd ? String(args?.command || a.label || '') : '';
                              const detailLine = a.detail && a.detail !== a.label ? a.detail : '';
                              const outputLine = isCmd ? String(result?.stdout || result?.stderr || detailLine.split('\n').slice(1).join('\n') || '').trim() : detailLine;
                              const verb = a.name === 'write_file' ? 'Write'
                                : a.name === 'edit_file' ? 'Edit'
                                : a.name === 'read_file' ? (Array.isArray(result?.entries) ? 'List' : 'Read')
                                : a.name === 'list_dir' ? 'List'
                                : a.name === 'search' ? 'Search'
                                : isCmd ? 'Shell'
                                : (a.name || 'Tool');
                              const primary = isCmd ? commandLine : (fileName || String(args?.query || a.label || ''));
                              const hasDetails = Boolean(commandLine || outputLine || (result && Object.keys(result).length > 0 && !running));

                              return (
                                <details key={a.id} className="group">
                                  <summary
                                    className="flex cursor-pointer list-none items-center gap-2 rounded-[6px] px-1 py-1.5 text-[13px] [&::-webkit-details-marker]:hidden"
                                    style={{ color: err ? 'var(--danger)' : 'var(--text-muted)' }}
                                  >
                                    <span className="flex w-4 shrink-0 items-center justify-center" style={{ color: err ? 'var(--danger)' : running ? 'var(--accent)' : 'var(--text-faint)' }}>
                                      {running ? (
                                        <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-[1.5px] border-current border-t-transparent" />
                                      ) : isCmd ? (
                                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/></svg>
                                      ) : (
                                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>
                                      )}
                                    </span>
                                    <span className="shrink-0 font-medium" style={{ color: err ? 'var(--danger)' : 'var(--text)' }}>{verb}</span>
                                    <span className="shrink-0" style={{ color: 'var(--text-faint)' }}>·</span>
                                    <span className="min-w-0 truncate font-mono text-[12px]" style={{ color: err ? 'var(--danger)' : 'var(--text-muted)' }} title={isCmd ? commandLine : filePath || primary}>
                                      {primary}
                                    </span>
                                    <span className="ml-auto flex shrink-0 items-center gap-2 pl-3 font-mono text-[11px] tabular-nums">
                                      {added !== null && <span style={{ color: '#4fbf7a' }}>+{added}</span>}
                                      {removed !== null && <span style={{ color: err ? 'var(--danger)' : '#d46a6a' }}>-{removed}</span>}
                                      {isCmd && typeof result?.exitCode === 'number' && result.exitCode !== 0 && <span style={{ color: 'var(--danger)' }}>exit {result.exitCode}</span>}
                                      {running && <span style={{ color: 'var(--text-faint)' }}>running</span>}
                                      {!running && secs !== null && secs > 0 && added === null && removed === null && <span style={{ color: 'var(--text-faint)' }}>{secs}s</span>}
                                      <svg className="shrink-0 transition-transform group-open:rotate-90" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" style={{ color: 'var(--text-faint)' }}><path d="m9 18 6-6-6-6"/></svg>
                                    </span>
                                  </summary>
                                  {hasDetails && (
                                    <div className="pb-2 pl-6 pr-1">
                                      <div className="overflow-hidden rounded-[8px] border" style={{ borderColor: 'var(--border)', background: 'color-mix(in srgb, var(--bg-input) 92%, black)' }}>
                                        {filePath && !isCmd && (
                                          <div className="flex items-center justify-between gap-3 border-b px-3 py-1.5 font-mono text-[11px]" style={{ borderColor: 'var(--border)', color: 'var(--text-muted)', background: 'color-mix(in srgb, var(--bg-elevated) 70%, transparent)' }}>
                                            <span className="min-w-0 truncate">{filePath.replace(/\\/g,'/').split('/').filter(Boolean).pop() || filePath}</span>
                                            <span className="flex shrink-0 items-center gap-2 tabular-nums">
                                              {typeof result?.added === 'number' && <span style={{ color: '#7db68f' }}>+{result.added}</span>}
                                              {typeof result?.removed === 'number' && <span style={{ color: '#d46a6a' }}>-{result.removed}</span>}
                                            </span>
                                          </div>
                                        )}
                                        {isCmd ? (
                                          <div className="px-3 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words" style={{ color: err ? 'var(--danger)' : 'var(--text-muted)' }}>
                                            {commandLine && <div><span style={{ color: 'var(--ok)' }}>$ </span><span style={{ color: 'var(--text)' }}>{commandLine}</span></div>}
                                            {outputLine ? <div className={commandLine ? 'mt-1.5' : ''}>{outputLine}</div> : (!running && <div style={{ color: 'var(--text-faint)' }}>{result?.exitCode === 0 ? '(no output)' : '(completed)'}</div>)}
                                          </div>
                                        ) : a.name === 'write_file' ? (
                                          typeof args?.content === 'string' && args.content.length > 0 ? (
                                            <CodePreview code={clipText(String(args.content), 12000)} path={filePath} maxHeight={340} />
                                          ) : (
                                            <div className="px-3 py-2 font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>{outputLine || '(no content)'}</div>
                                          )
                                        ) : a.name === 'edit_file' ? (
                                          (typeof args?.oldString === 'string' || typeof args?.newString === 'string') ? (
                                            <DiffPreview oldStr={clipText(String(args?.oldString ?? ''), 6000)} newStr={clipText(String(args?.newString ?? ''), 6000)} path={filePath} maxHeight={340} />
                                          ) : (
                                            <div className="px-3 py-2 font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>{outputLine || '(no diff)'}</div>
                                          )
                                        ) : a.name === 'read_file' && typeof result?.content === 'string' && result.content.length > 0 ? (
                                          <CodePreview code={clipText(String(result.content), 8000)} path={filePath} maxHeight={260} />
                                        ) : (
                                          <div className="px-3 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words" style={{ color: err ? 'var(--danger)' : 'var(--text-muted)' }}>
                                            {outputLine || '(no output)'}
                                          </div>
                                        )}
                                      </div>
                                    </div>
                                  )}
                                </details>
                              );
                            })}
                          </div>
                        )}

                        <div className="min-w-0 text-[14px] leading-relaxed" style={{ color: 'var(--text)' }}>
                          {message.content ? (
                            <MarkdownView text={message.content} />
                          ) : (
                            message.streaming ? (
                              <div className="flex items-center gap-2 py-1 text-[13px]" style={{ color: 'var(--text-faint)' }}>
                                <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-[1.5px] border-current border-t-transparent" style={{ color: 'var(--accent)' }} />
                                <span>{message.activities?.some(a=>a.status==='running') ? 'Working...' : 'Thinking...'}</span>
                              </div>
                            ) : null
                          )}
                        </div>

                        {message.streaming && message.content && (
                          <span
                            aria-hidden="true"
                            className="mt-2 inline-block h-3.5 w-1.5 animate-pulse rounded-[2px]"
                            style={{ background: 'var(--accent)' }}
                          />
                        )}
                        {message.cancelled && (
                          <div className="mt-2 text-[11px]" style={{ color: 'var(--text-faint)' }}>Stopped</div>
                        )}
                        {message.error && (
                          <div
                            className="mt-3 flex items-start gap-2 rounded-[10px] border px-3 py-2.5 text-[12px]"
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

        {pendingTool && (
          <div className="px-4 pb-2">
            <div className="mx-auto flex max-w-[820px] items-center justify-between gap-3 rounded-[14px] border px-4 py-3" style={{ borderColor: 'color-mix(in srgb, var(--accent) 45%, var(--border))', background: 'color-mix(in srgb, var(--accent-soft) 55%, var(--bg-panel))', boxShadow: 'var(--shadow-sm)' }}>
              <div className="min-w-0">
                <div className="text-[11px] font-semibold uppercase tracking-[0.06em]" style={{ color: 'var(--accent)' }}>Approval needed</div>
                <div className="mt-1 truncate text-[13px] font-medium" style={{ color: 'var(--text)' }}>{pendingTool.summary}</div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  className="h-9 rounded-full border px-4 text-[12px] font-semibold transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)', background: 'transparent' }}
                  onClick={async () => { const run = pendingToolRunRef.current; setPendingTool(null); pendingToolRunRef.current = null; pendingToolRunRef.current = null; if (run) await run(false); }}
                >
                  No
                </button>
                <button
                  type="button"
                  className="h-9 rounded-full px-4 text-[12px] font-semibold transition-colors"
                  style={{ background: 'var(--accent)', color: 'white' }}
                  onClick={async () => { const run = pendingToolRunRef.current; setPendingTool(null); pendingToolRunRef.current = null; pendingToolRunRef.current = null; if (run) await run(true); }}
                >
                  Yes
                </button>
              </div>
            </div>
          </div>
        )}
        <form
          className="px-4 pb-4 pt-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (streaming || send.kind === 'sending') {
              // if stale (no active stream/session), reset so next submit works immediately
              if (!streamRef.current && !agentSessionId) { setSend({ kind: 'idle' }); setAgentStatus(''); setPendingTool(null); pendingToolRunRef.current = null; return; }
              stop();
              return;
            }
            onSubmit();
          }}
        >
          <div
            className="mx-auto flex max-w-[820px] flex-col rounded-[22px] border"
            style={{
              borderColor: 'var(--border-strong)',
              background: 'var(--bg-panel)',
              boxShadow: 'var(--shadow-sm)',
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
                className="min-h-[56px] w-full resize-none bg-transparent px-4 pt-4 pb-2 text-[14px] font-medium leading-relaxed outline-none"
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

                <div className="relative" ref={modelPickerRef}>
                  <button
                    type="button"
                    aria-label="Select model"
                    aria-haspopup="listbox"
                    aria-expanded={modelPickerOpen}
                    onClick={() => { setModelPickerOpen((v) => !v); setModelQuery(''); }}
                    className="flex h-8 min-w-[140px] max-w-[260px] items-center gap-2 rounded-full border bg-transparent px-3 text-left text-[12.5px] font-medium outline-none transition-colors hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: 'var(--border)', color: model ? 'var(--text)' : 'var(--text-muted)' }}
                    title={model || 'Select model'}
                  >
                    <span className="min-w-0 flex-1 truncate font-mono">{model || 'Select model'}</span>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" style={{ color: 'var(--text-faint)', flexShrink: 0 }} aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
                  </button>

                  {modelPickerOpen && (() => {
                    const providerLabel = providers.find((p) => p.id === providerId)?.label || providerId || 'Provider';
                    const q = modelQuery.trim().toLowerCase();
                    const filtered = models.filter((m) => !q || m.id.toLowerCase().includes(q) || (m.label || '').toLowerCase().includes(q));
                    const recent = readRecentModels().filter((r) => r.providerId === providerId && (!q || r.model.toLowerCase().includes(q)));
                    const recentIds = new Set(recent.map((r) => r.model));
                    const rest = filtered.filter((m) => !recentIds.has(m.id));
                    const pick = (id: string) => {
                      setModel(id);
                      if (providerId && id) {
                        writeModelForProvider(providerId, id);
                        pushRecentModel({ providerId, model: id, label: providerLabel });
                      }
                      setModelPickerOpen(false);
                      setModelQuery('');
                    };
                    return (
                      <div
                        className="absolute bottom-full left-0 z-30 mb-2 w-[min(420px,calc(100vw-3rem))] overflow-hidden rounded-[14px] border shadow-lg"
                        style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-panel)', boxShadow: 'var(--shadow-lg)' }}
                        role="listbox"
                        aria-label="Models"
                      >
                        <div className="border-b p-2" style={{ borderColor: 'var(--border)', background: 'color-mix(in srgb, var(--bg-elevated) 60%, transparent)' }}>
                          <div className="flex items-center gap-2 rounded-[10px] border px-3 py-2" style={{ borderColor: 'var(--border)', background: 'var(--bg-input)' }}>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" style={{ color: 'var(--text-faint)', flexShrink: 0 }} aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
                            <input
                              autoFocus
                              value={modelQuery}
                              onChange={(e) => setModelQuery(e.target.value)}
                              placeholder="Search models"
                              className="min-w-0 flex-1 bg-transparent text-[13px] outline-none"
                              style={{ color: 'var(--text)' }}
                              onKeyDown={(e) => {
                                if (e.key === 'Escape') { setModelPickerOpen(false); setModelQuery(''); }
                                if (e.key === 'Enter') {
                                  const first = (recent[0]?.model) || (filtered[0]?.id);
                                  if (first) { e.preventDefault(); pick(first); }
                                }
                              }}
                            />
                            {modelQuery && (
                              <button type="button" className="text-[11px]" style={{ color: 'var(--text-faint)' }} onClick={() => setModelQuery('')} aria-label="Clear search">×</button>
                            )}
                          </div>
                        </div>

                        <div className="max-h-[340px] overflow-y-auto p-1.5">
                          {recent.length > 0 && (
                            <div className="mb-1">
                              <div className="px-2 py-1.5 text-[11px] font-semibold" style={{ color: 'var(--text-faint)' }}>Recent</div>
                              {recent.map((r) => {
                                const active = r.model === model;
                                return (
                                  <button
                                    key={'recent-' + r.providerId + '-' + r.model}
                                    type="button"
                                    role="option"
                                    aria-selected={active}
                                    onClick={() => pick(r.model)}
                                    className="flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                                    style={{ background: active ? 'color-mix(in srgb, var(--accent-soft) 60%, transparent)' : 'transparent' }}
                                  >
                                    <span className="w-4 shrink-0 text-center" style={{ color: 'var(--accent)' }}>{active ? '✓' : ''}</span>
                                    <span className="min-w-0 flex-1 truncate text-[13px]" style={{ color: 'var(--text)' }}>{r.model}</span>
                                    <span className="shrink-0 text-[11px]" style={{ color: 'var(--text-faint)' }}>{providerLabel}</span>
                                  </button>
                                );
                              })}
                            </div>
                          )}

                          <div>
                            <div className="px-2 py-1.5 text-[11px] font-semibold" style={{ color: 'var(--text-faint)' }}>{providerLabel}</div>
                            {rest.length === 0 && recent.length === 0 && (
                              <div className="px-3 py-6 text-center text-[12px]" style={{ color: 'var(--text-faint)' }}>
                                {models.length === 0 ? 'No models loaded for this provider.' : 'No matching models.'}
                              </div>
                            )}
                            {rest.map((m) => {
                              const active = m.id === model;
                              return (
                                <button
                                  key={m.id}
                                  type="button"
                                  role="option"
                                  aria-selected={active}
                                  onClick={() => pick(m.id)}
                                  className="flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                                  style={{ background: active ? 'color-mix(in srgb, var(--accent-soft) 60%, transparent)' : 'transparent' }}
                                >
                                  <span className="w-4 shrink-0 text-center" style={{ color: 'var(--accent)' }}>{active ? '✓' : ''}</span>
                                  <span className="min-w-0 flex-1 truncate text-[13px]" style={{ color: 'var(--text)' }}>{m.id}</span>
                                  <span className="shrink-0 text-[11px]" style={{ color: 'var(--text-faint)' }}>{providerLabel}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                </div>

                <SelectMenu
                  ariaLabel="Provider"
                  value={providerId || '__none__'}
                  options={providers.length === 0
                    ? [{ value: '__none__', label: 'No providers' }]
                    : providers.map((provider) => ({ value: provider.id, label: provider.label }))}
                  onChange={(next) => {
                    if (next === '__none__') return;
                    setProviderId(next);
                    const remembered = readModelForProvider(next);
                    const providerDefault = providers.find((p) => p.id === next)?.defaultModel?.trim() || '';
                    setModel(remembered || providerDefault || '');
                  }}
                />


                <SelectMenu
                  ariaLabel="Mode"
                  value={chatMode}
                  options={[
                    { value: 'chat', label: 'Chat' },
                    { value: 'build', label: 'Build' },
                    { value: 'plan', label: 'Plan' },
                  ]}
                  onChange={(v) => setChatMode(v as 'chat' | 'build' | 'plan')}
                />
                {chatMode === 'build' && (
                  <SelectMenu
                    ariaLabel="Build access"
                    value={accessMode}
                    options={[
                      { value: 'accept-edits', label: 'Accept edits' },
                      { value: 'full-access', label: 'Auto (full access)' },
                    ]}
                    onChange={(v) => setAccessMode(v as 'accept-edits' | 'full-access')}
                  />
                )}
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
                    className="flex h-9 w-9 items-center justify-center rounded-full border transition-colors"
                    style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-hover)', color: 'var(--text)' }}
                    title="Stop"
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!draft.trim() && attachments.length === 0}
                    aria-label="Send message"
                    className="flex h-9 w-9 items-center justify-center rounded-full transition-all disabled:opacity-35"
                    style={{
                      background: (!draft.trim() && attachments.length === 0) ? 'var(--bg-active)' : 'var(--accent)',
                      color: (!draft.trim() && attachments.length === 0) ? 'var(--text-faint)' : 'var(--accent-contrast)',
                      border: '1px solid transparent',
                    }}
                    title="Send (Enter)"
                  >
                    <SendIcon size={15} />
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="mx-auto mt-2 flex max-w-[820px] items-center justify-between gap-3 px-2 text-[11.5px] font-medium" style={{ color: 'var(--text-faint)' }}>
            <span>
              {send.kind === 'sending'
                ? (agentStatus || 'Sending...')
                : streaming
                  ? (agentStatus || 'Generating response...')
                  : activeProjectPath && chatMode === 'chat'
                    ? 'Project selected — switch to Build/Plan for file actions'
                    : 'Enter to send / Shift+Enter for a new line'}
            </span>
            <span>{activeProjectPath ? `Project: ${activeProjectName || 'selected'}` : (providerId ? 'Key stays on this machine' : 'No provider selected')}</span>
          </div>
        </form>
      </div>
    </section>
  );
}

