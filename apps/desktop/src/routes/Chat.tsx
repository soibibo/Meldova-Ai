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
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type CSSProperties } from 'react';
import type { ConversationRecord, ModelSummary, ProviderConfig } from '@meldova/shared';
import { ipc, subscribeStream, subscribeAgent, agentStart, agentCancel, agentToolResult, workspaceReadFile, workspaceListDir, workspaceListFiles, workspaceSearch, workspaceWriteFile, workspaceEditFile, workspaceRunCommand, pickProjectFolder, workspaceUndo, toIpcError, type ChatStartRequest, type StreamEvent, type AgentEvent } from '../lib/ipc';
import { chatReducer, emptyChat, type ChatMessage, type ChatActivity } from '../app/chatState';
import { cn } from '../lib/cn';
import { AlertIcon, CloseIcon, FolderIcon, ImageIcon, PaperclipIcon, PlusIcon, SendIcon } from '../components/icons';
import { MarkdownView } from '../components/Markdown';
import { FileTypeIcon, fileExt } from '../components/FileTypeIcon';
import { SelectMenu } from '../components/SelectMenu';
import { TerminalPanel } from '../components/TerminalPanel';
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

const ANSI_FG: Record<number, string> = {
  30: '#3a3a3a', 31: '#f14c4c', 32: '#23d18b', 33: '#f5f543', 34: '#3b8eea', 35: '#d670d6', 36: '#29b8db', 37: '#e5e5e5',
  90: '#666666', 91: '#f14c4c', 92: '#23d18b', 93: '#f5f543', 94: '#3b8eea', 95: '#d670d6', 96: '#29b8db', 97: '#ffffff',
};

function ansiToSpans(input: string): { text: string; style: CSSProperties }[] {
  const out: { text: string; style: CSSProperties }[] = [];
  // eslint-disable-next-line no-control-regex -- ANSI escape sequences
  const re = /\x1b\[([0-9;]*)m/g;
  let last = 0;
  let fg: string | undefined;
  let bold = false;
  let dim = false;
  let italic = false;
  let underline = false;
  const flush = (text: string) => {
    if (!text) return;
    const style: CSSProperties = {};
    if (fg) style.color = fg;
    if (bold) style.fontWeight = 700;
    if (dim) style.opacity = 0.75;
    if (italic) style.fontStyle = 'italic';
    if (underline) style.textDecoration = 'underline';
    out.push({ text, style });
  };
  for (let m = re.exec(input); m; m = re.exec(input)) {
    flush(input.slice(last, m.index));
    last = re.lastIndex;
    const codes = (m[1] || '0').split(';').filter(Boolean).map((n) => Number(n));
    if (codes.length === 0) codes.push(0);
    for (const code of codes) {
      if (code === 0) { fg = undefined; bold = false; dim = false; italic = false; underline = false; }
      else if (code === 1) bold = true;
      else if (code === 2) dim = true;
      else if (code === 3) italic = true;
      else if (code === 4) underline = true;
      else if (code === 22) { bold = false; dim = false; }
      else if (code === 23) italic = false;
      else if (code === 24) underline = false;
      else if (ANSI_FG[code]) fg = ANSI_FG[code];
      else if (code === 39) fg = undefined;
    }
  }
  flush(input.slice(last));
  return out.length ? out : [{ text: input, style: {} }];
}

function TerminalOutput({ text }: { text: string }) {
  // Normalize CRLF and strip cursor control sequences (keep SGR colors)
  const cleaned = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    // eslint-disable-next-line no-control-regex -- ANSI escape sequences
    .replace(/\x1b\[[0-9;?]*[A-HJKSTfhl]/g, '')
    // eslint-disable-next-line no-control-regex -- ANSI escape sequences
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
  const spans = ansiToSpans(cleaned);
  // If no ANSI was present, apply lightweight heuristics
  // eslint-disable-next-line no-control-regex -- ANSI escape sequences
  const hasAnsi = /\x1b\[/.test(text);
  if (hasAnsi) {
    return <>{spans.map((s, i) => <span key={i} style={s.style}>{s.text}</span>)}</>;
  }
  const lines = cleaned.split('\n');
  return <>
    {lines.map((line, i) => {
      let color = '#c8c8c8';
      if (/^\s*(error|ERR!|fatal|FAIL)/i.test(line)) color = '#f14c4c';
      else if (/^\s*(warn|warning)/i.test(line)) color = '#f5f543';
      else if (/^\s*(success|ok|done|built|finished|passed|installed|launched)/i.test(line)) color = '#23d18b';
      else if (/^\s*\$|^PS [^>]+>/.test(line)) color = '#23d18b';
      else if (/https?:\/\/\S+/.test(line)) color = '#3b8eea';
      else if (/^\s*at\s+/.test(line)) color = '#888';
      return <span key={i} style={{ color }}>{line}{i < lines.length - 1 ? '\n' : ''}</span>;
    })}
  </>;
}

function cleanPath(p: string): string {
  return String(p || '')
    .replace(/^\\\\\?\\UNC\\/i, '\\\\')
    .replace(/^\\\\\?\\/i, '')
    .replace(/^\/\/\?\/unc\//i, '//')
    .replace(/^\/\/\?\//i, '');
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

type ModelOption = ModelSummary & { providerId: string; providerLabel: string };

type ProjectMemory = {
  summary: string;
  decisions: string[];
  knownIssues: string[];
  lastError: string;
  taskLedger: { goal: string; done: string[]; pending: string[]; touchedFiles: string[] };
  updatedAt: number;
};

function projectMemoryKey(projectPath: string): string {
  return 'meldova.projectMemory.' + encodeURIComponent(String(projectPath || '').trim().toLowerCase());
}

function loadProjectMemory(projectPath: string): ProjectMemory {
  const empty: ProjectMemory = { summary: '', decisions: [], knownIssues: [], lastError: '', taskLedger: { goal: '', done: [], pending: [], touchedFiles: [] }, updatedAt: 0 };
  try {
    const raw = localStorage.getItem(projectMemoryKey(projectPath));
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return empty;
    return {
      summary: String(parsed.summary || ''),
      decisions: Array.isArray(parsed.decisions) ? parsed.decisions.map(String).slice(-12) : [],
      knownIssues: Array.isArray(parsed.knownIssues) ? parsed.knownIssues.map(String).slice(-12) : [],
      lastError: String(parsed.lastError || ''),
      taskLedger: {
        goal: String(parsed.taskLedger?.goal || ''),
        done: Array.isArray(parsed.taskLedger?.done) ? parsed.taskLedger.done.map(String).slice(-20) : [],
        pending: Array.isArray(parsed.taskLedger?.pending) ? parsed.taskLedger.pending.map(String).slice(-20) : [],
        touchedFiles: Array.isArray(parsed.taskLedger?.touchedFiles) ? parsed.taskLedger.touchedFiles.map(String).slice(-30) : [],
      },
      updatedAt: Number(parsed.updatedAt || 0) || 0,
    };
  } catch {
    return empty;
  }
}

function saveProjectMemory(projectPath: string, mem: ProjectMemory) {
  try { localStorage.setItem(projectMemoryKey(projectPath), JSON.stringify(mem)); } catch {}
}

function renderProjectMemory(mem: ProjectMemory): string {
  const lines: string[] = [];
  if (mem.taskLedger.goal) lines.push('Goal: ' + mem.taskLedger.goal);
  if (mem.taskLedger.done.length) lines.push('Done: ' + mem.taskLedger.done.slice(-6).join(' | '));
  if (mem.taskLedger.pending.length) lines.push('Pending: ' + mem.taskLedger.pending.slice(-6).join(' | '));
  if (mem.taskLedger.touchedFiles.length) lines.push('Touched files: ' + mem.taskLedger.touchedFiles.slice(-10).join(', '));
  if (mem.decisions.length) lines.push('Decisions: ' + mem.decisions.slice(-5).join(' | '));
  if (mem.knownIssues.length) lines.push('Known issues: ' + mem.knownIssues.slice(-4).join(' | '));
  if (mem.lastError) lines.push('Last error: ' + mem.lastError);
  if (mem.summary) lines.push('Summary: ' + mem.summary);
  return lines.join('\n').slice(0, 4000);
}

function updateProjectMemoryFromRun(projectPath: string, prompt: string, messages: ChatMessage[], errorMsg?: string) {
  if (!projectPath) return;
  const mem = loadProjectMemory(projectPath);
  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
  const activities = (lastAssistant?.activities || []) as ChatActivity[];
  const touched = new Set<string>(mem.taskLedger.touchedFiles || []);
  const done: string[] = [];
  const issues: string[] = [...(mem.knownIssues || [])];

  for (const a of activities) {
    const args = (a.meta?.args || {}) as any;
    const p = String(args?.path || '').trim();
    if (p && (a.name === 'edit_file' || a.name === 'write_file' || a.name === 'read_file')) touched.add(p.replace(/\\/g, '/'));
    if (a.status === 'done') {
      if (a.name === 'edit_file' && p) done.push('Edited ' + p);
      if (a.name === 'write_file' && p) done.push('Wrote ' + p);
      if (a.name === 'run_command') done.push('Ran command');
    }
    if (a.status === 'error') {
      const detail = String(a.detail || a.label || a.name || 'tool error');
      issues.push(detail.slice(0, 180));
    }
  }

  const reply = String(lastAssistant?.content || '').trim();
  const summaryLine = reply ? reply.replace(/\s+/g, ' ').slice(0, 320) : mem.summary;
  const goal = String(prompt || mem.taskLedger.goal || '').replace(/\s+/g, ' ').slice(0, 220);

  const next: ProjectMemory = {
    summary: summaryLine,
    decisions: mem.decisions.slice(-12),
    knownIssues: Array.from(new Set(issues.filter(Boolean))).slice(-12),
    lastError: errorMsg ? String(errorMsg).slice(0, 300) : (lastAssistant?.error?.message ? String(lastAssistant.error.message).slice(0, 300) : ''),
    taskLedger: {
      goal,
      done: Array.from(new Set([...(mem.taskLedger.done || []), ...done])).slice(-20),
      pending: errorMsg || lastAssistant?.error ? ['Resolve last error and re-verify'] : [],
      touchedFiles: Array.from(touched).slice(-30),
    },
    updatedAt: Date.now(),
  };
  saveProjectMemory(projectPath, next);
}

export default function Chat() {
  const [state, dispatch] = useReducer(chatReducer, emptyChat);
  const [conversations, setConversations] = useState<ConversationRecord[]>([]);
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [providerId, setProviderId] = useState<string>(() => readStored(LAST_PROVIDER_KEY));
  const [model, setModel] = useState<string>(() => {
    const p = readStored(LAST_PROVIDER_KEY);
    return readModelForProvider(p) || '';
  });
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<{id:string; name:string; dataUrl:string; type:string; kind?: 'image' | 'file' | 'folder'; content?: string; path?: string}[]>([]);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const attachMenuRef = useRef<HTMLDivElement>(null);
  const filesRef = useRef<HTMLInputElement>(null);
  type MentionItem = { path: string; name: string; isDir: boolean };
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionItems, setMentionItems] = useState<MentionItem[]>([]);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState('');
  const [modelProviderFilter, setModelProviderFilter] = useState<string>('all');
  const modelPickerRef = useRef<HTMLDivElement>(null);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const projectPickerRef = useRef<HTMLDivElement>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [sidePanel, setSidePanel] = useState<'menu' | 'browser' | 'terminal'>('menu');
  const actionsRef = useRef<HTMLDivElement>(null);
  const [browserUrl, setBrowserUrl] = useState('http://localhost:3000');
  const [browserInput, setBrowserInput] = useState('http://localhost:3000');
  const [sidePanelWidth, setSidePanelWidth] = useState(380);
  const resizingRef = useRef(false);
  const [recentlyClosed, setRecentlyClosed] = useState<{ title: string; path: string; at: number }[]>(() => {
    try { const raw = localStorage.getItem('meldova.recentlyClosed'); const v = raw ? JSON.parse(raw) : []; return Array.isArray(v) ? v : []; } catch { return []; }
  });
  const [mentionIndex, setMentionIndex] = useState(0);
  const attachRef = useRef<HTMLInputElement>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = '0px';
    ta.style.height = Math.min(180, Math.max(44, ta.scrollHeight)) + 'px';
  }, [draft]);
  const [, setTick] = useState(0);
  useEffect(() => {
    const activeThinking = state.messages.some((m) => m.streaming && m.reasoning && !m.reasoningEndedAt);
    if (!activeThinking) return;
    const t = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [state.messages]);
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
  const [agentPhase, setAgentPhase] = useState<string>('');
  const [agentPhaseSteps, setAgentPhaseSteps] = useState<{ phase: string; message: string; at: number }[]>([]);
  const [todoItems, setTodoItems] = useState<{ id: string; title: string; status: 'pending' | 'active' | 'done' }[]>([]);
  const [todoOpen, setTodoOpen] = useState(true);
  const [planQuestions, setPlanQuestions] = useState<{ sessionId: string; questionId: string; questions: { id: string; question: string; options: string[] }[] } | null>(null);
  const [questionAnswers, setQuestionAnswers] = useState<Record<string, string>>({});
  const [questionSending, setQuestionSending] = useState(false);
  const readPathsRef = useRef<Set<string>>(new Set());
  const editedPathsRef = useRef<Set<string>>(new Set());
  const lastPromptRef = useRef<string>('');
  const stateRef = useRef(state);
  useEffect(() => { stateRef.current = state; }, [state]);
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

  const rememberClosedProject = useCallback((name: string, path: string) => {
    if (!path) return;
    try {
      const raw = localStorage.getItem('meldova.recentlyClosed');
      const list = raw ? JSON.parse(raw) : [];
      const arr = Array.isArray(list) ? list : [];
      const next = [{ title: name || path, path, at: Date.now() }, ...arr.filter((x: any) => x?.path !== path)].slice(0, 8);
      localStorage.setItem('meldova.recentlyClosed', JSON.stringify(next));
      setRecentlyClosed(next);
    } catch {}
  }, []);

  const removeProject = useCallback((id: string) => {
    try {
      const raw = localStorage.getItem('meldova.projects');
      const list = raw ? JSON.parse(raw) : [];
      const arr = Array.isArray(list) ? list : [];
      const removed = arr.find((p: any) => p && p.id === id);
      if (removed) rememberClosedProject(removed.name || removed.path, removed.path);
      const next = arr.filter((p: any) => p && p.id !== id);
      localStorage.setItem('meldova.projects', JSON.stringify(next));
      const activeId = localStorage.getItem('meldova.activeProject') || '';
      if (activeId === id) localStorage.removeItem('meldova.activeProject');
      setProjects(next);
      const nextActiveId = activeId === id ? '' : activeId;
      const ap = next.find((x: any) => x && x.id === nextActiveId) || null;
      setActiveProjectName((ap && (ap.name || ap.path)) || '');
      setActiveProjectPath((ap && ap.path) || '');
    } catch (err) {
      setError(toIpcError(err).message);
    }
  }, [rememberClosedProject]);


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
      } else if (event.type === 'reasoning_delta') {
        dispatch({ type: 'reasoning_delta', streamId: event.streamId, text: event.text });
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
      } else if (event.type === 'reasoning_delta') {
        dispatch({ type: 'reasoning_delta', streamId: event.sessionId, text: (event as any).text || '' });
      } else if (event.type === 'question') {
        const qs = Array.isArray(event.questions)
          ? event.questions
              .filter((q) => q && typeof q.id === 'string' && typeof q.question === 'string')
              .map((q) => ({ id: q.id, question: q.question, options: Array.isArray(q.options) ? q.options.filter((o) => typeof o === 'string') : [] }))
          : [];
        if (qs.length > 0 && typeof event.questionId === 'string') {
          setPlanQuestions({ sessionId: event.sessionId, questionId: event.questionId, questions: qs });
          setQuestionAnswers({});
          setQuestionSending(false);
        }
      } else if (event.type === 'todo') {
        const items = Array.isArray(event.items)
          ? event.items
              .filter((item) => item && typeof item.id === 'string' && typeof item.title === 'string')
              .map((item) => ({ id: item.id, title: item.title, status: item.status === 'done' || item.status === 'active' ? item.status : 'pending' as const }))
          : [];
        setTodoItems(items);
        if (items.length > 0) {
          const allDone = items.every((i) => i.status === 'done');
          if (allDone) setTodoOpen(false);
          else setTodoOpen(true);
        }
      } else if (event.type === 'status') {
        const msg = event.message || event.state || '';
        const phase = String((event as any).phase || event.state || '');
        setAgentStatus(msg);
        setAgentPhase(phase);
        setAgentPhaseSteps((prev) => {
          const next = [...prev, { phase, message: msg, at: Date.now() }];
          return next.slice(-40);
        });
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
        const normPath = (p: string) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim().toLowerCase();
        const isRiskyCommand = (cmd: string) => {
          const c = String(cmd || '').toLowerCase();
          return /(^|\s)(format|mkfs|diskpart)\b/.test(c)
            || /remove-item\s+.+-recurse\s+.+-force|rm\s+-rf\s+\/($|\s)|del\s+\/f\s+\/s\s+\/q\s+[a-z]:\\/i.test(cmd)
            || /\b(shutdown|restart-computer|stop-computer)\b/.test(c)
            || /git\s+reset\s+--hard|git\s+clean\s+-fdx|git\s+push\s+--force/.test(c);
        };

        const runTool = async (approved: boolean) => {
          if (!approved) {
            dispatch({ type: 'activity-update', streamId: req.sessionId, id: req.toolCallId, patch: { status: 'error', detail: (req.summary || req.name) + ' (denied)', endedAt: Date.now() } });
            await agentToolResult({ sessionId: req.sessionId, toolCallId: req.toolCallId, approved: false, error: 'User denied' }).catch(() => {});
            return;
          }
          try {
            const a = (req.args || {}) as any;
            const targetPath = normPath(String(a.path || ''));

            if (req.name === 'edit_file') {
              if (targetPath && !readPathsRef.current.has(targetPath)) {
                throw new Error(`Read-before-write guard: read "${String(a.path || '')}" before editing it.`);
              }
            }
            if (req.name === 'write_file') {
              if (targetPath && !readPathsRef.current.has(targetPath) && editedPathsRef.current.has(targetPath)) {
                // repeated blind write to same path; require a read first
                throw new Error(`Read-before-write guard: read "${String(a.path || '')}" before overwriting it again.`);
              }
            }
            if (req.name === 'run_command') {
              const cmd = String(a.command || '');
              if (isRiskyCommand(cmd)) {
                throw new Error('Blocked risky command. Use a safer command or run it manually.');
              }
            }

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

            if (req.name === 'read_file' && targetPath) readPathsRef.current.add(targetPath);
            if ((req.name === 'write_file' || req.name === 'edit_file') && targetPath) {
              editedPathsRef.current.add(targetPath);
              readPathsRef.current.add(targetPath); // file is now known
            }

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
        // keep last status; next status event will update it
      } else if (event.type === 'finish') {
        dispatch({ type: 'finish', streamId: event.sessionId, cancelled: event.cancelled, finishReason: event.finishReason, usage: (event as any).usage ?? null });
        if (event.conversationId) setConversationId((prev) => prev || event.conversationId);
        streamRef.current = null;
        setAgentSessionId(null);
        setPendingTool(null); pendingToolRunRef.current = null;
        setAgentStatus('');
        setPlanQuestions(null);
        setAgentPhase(event.cancelled ? 'cancelled' : 'report');
        window.setTimeout(() => {
          try { updateProjectMemoryFromRun(activeProjectPathRef.current, lastPromptRef.current, stateRef.current.messages); } catch {}
          setAgentPhaseSteps([]);
          setAgentPhase('');
        }, 300);
        setSend({ kind: 'idle' });
        void refreshConversations();
      } else if (event.type === 'error') {
        dispatch({ type: 'error', streamId: event.sessionId, code: event.code, message: event.message, retryAfterMs: null });
        streamRef.current = null;
        setAgentSessionId(null);
        setPendingTool(null); pendingToolRunRef.current = null;
        setAgentStatus('');
        setPlanQuestions(null);
        setAgentPhase('error');
        window.setTimeout(() => {
          try { updateProjectMemoryFromRun(activeProjectPathRef.current, lastPromptRef.current, stateRef.current.messages, event.message); } catch {}
        }, 300);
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

  // Load models from all connected/enabled providers so the picker can search across APIs.
  useEffect(() => {
    const enabled = providers.filter((p) => p.enabled);
    if (enabled.length === 0) { setModels([]); return; }
    let cancelled = false;
    (async () => {
      const results = await Promise.allSettled(enabled.map(async (p) => {
        const list = await ipc.modelsList(p.id);
        return list.map((m) => ({ ...m, providerId: p.id, providerLabel: p.label }));
      }));
      if (cancelled) return;
      const merged: ModelOption[] = [];
      for (const r of results) {
        if (r.status === 'fulfilled') merged.push(...r.value);
      }
      setModels(merged);

      setProviderId((currentProvider) => {
        const enabledIds = new Set(enabled.map((p) => p.id));
        if (currentProvider && enabledIds.has(currentProvider)) return currentProvider;
        const stored = readStored(LAST_PROVIDER_KEY);
        if (stored && enabledIds.has(stored)) return stored;
        return enabled[0]?.id ?? '';
      });

      setModel((currentModel) => {
        if (currentModel && merged.some((m) => m.id === currentModel)) return currentModel;
        const last = readStored(LAST_PROVIDER_KEY) || enabled[0]?.id || '';
        const rem = last ? readModelForProvider(last) : '';
        if (rem && merged.some((m) => m.id === rem && m.providerId === last)) return rem;
        for (const p of enabled) {
          const rm = readModelForProvider(p.id);
          if (rm && merged.some((m) => m.id === rm && m.providerId === p.id)) return rm;
          const def = p.defaultModel?.trim();
          if (def && merged.some((m) => m.id === def && m.providerId === p.id)) return def;
        }
        return merged[0]?.id ?? '';
      });
    })().catch(() => { if (!cancelled) setModels([]); });
    return () => { cancelled = true; };
  }, [providers]);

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

  useEffect(() => {
    if (!projectPickerOpen) return;
    const onDown = (e: MouseEvent) => {
      const el = projectPickerRef.current;
      if (el && !el.contains(e.target as Node)) setProjectPickerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setProjectPickerOpen(false); };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey); };
  }, [projectPickerOpen]);

  useEffect(() => {
    if (!attachMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const el = attachMenuRef.current;
      if (el && !el.contains(e.target as Node)) setAttachMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setAttachMenuOpen(false); };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey); };
  }, [attachMenuOpen]);

  useEffect(() => {
    if (!actionsOpen) return;
    const onDown = (e: MouseEvent) => {
      const el = actionsRef.current;
      if (el && !el.contains(e.target as Node)) setActionsOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setActionsOpen(false); };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey); };
  }, [actionsOpen]);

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
  const history = useMemo(() => {
    // Keep completed turns. Include assistant messages that have content OR tool activity,
    // so agent/file context is not lost when an assistant reply was mostly tool work.
    const clean = state.messages.filter((m) => {
      if (m.streaming) return false;
      if (m.role === 'user') return !m.error && m.content.trim().length > 0;
      // assistant: keep if it has text, or if it did tool work (even if errored/empty text)
      const hasText = m.content.trim().length > 0;
      const hasActivity = Array.isArray(m.activities) && m.activities.length > 0;
      return hasText || hasActivity;
    });
    const out: { role: 'user' | 'assistant'; content: string }[] = [];
    for (const m of clean) {
      let content = m.content.trim();
      if (m.role === 'assistant') {
        const acts = (m.activities || []).filter((a) => a && a.status !== 'running');
        if (acts.length > 0) {
          const lines = acts.slice(-12).map((a) => {
            const args = (a.meta?.args || {}) as any;
            const file = String(args?.path || '').replace(/\\/g, '/');
            const cmd = a.name === 'run_command' ? String(args?.command || a.label || '') : '';
            const target = file || cmd || a.label || a.name;
            const status = a.status === 'error' ? 'error' : 'ok';
            return `- ${a.name}: ${target} [${status}]`;
          });
          const summary = `[Tool activity]\n${lines.join('\n')}`;
          content = content ? `${content}\n\n${summary}` : summary;
        }
        if (m.error?.message) {
          content = content ? `${content}\n\n[Error]: ${m.error.message}` : `[Error]: ${m.error.message}`;
        }
        if (!content) continue;
      }
      const last = out[out.length - 1];
      if (last && last.role === m.role) {
        // Consecutive same-role message means a prior turn was orphaned; merge.
        out[out.length - 1] = { role: m.role, content: `${last.content}\n\n${content}` };
      } else {
        out.push({ role: m.role, content });
      }
    }
    // A trailing user message is an orphan from a failed attempt; current send appends the new user.
    if (out.length > 0 && out[out.length - 1]?.role === 'user') out.pop();

    // Rolling summary compaction: keep recent turns, compress older turns into a compact memory block.
    const MAX_FULL = 16;
    if (out.length > MAX_FULL) {
      const older = out.slice(0, out.length - MAX_FULL);
      const recent = out.slice(-MAX_FULL);
      const points: string[] = [];
      for (const m of older) {
        const line = m.content.replace(/\s+/g, ' ').trim();
        if (!line) continue;
        const prefix = m.role === 'user' ? 'User asked' : 'Assistant did';
        points.push('- ' + prefix + ': ' + line.slice(0, 180));
        if (points.length >= 12) break;
      }
      const summary = points.length
        ? [{ role: 'assistant' as const, content: '[Rolling summary of earlier conversation]\n' + points.join('\n') }]
        : [];
      return [...summary, ...recent].slice(-40);
    }

    return out.slice(-40);
  }, [state.messages]);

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
          readPathsRef.current = new Set();
          editedPathsRef.current = new Set();
          setTodoItems([]);
          setTodoOpen(true);
          setAgentPhase('plan');
          setAgentPhaseSteps([{ phase: 'plan', message: 'Starting agent...', at: Date.now() }]);
          setTodoItems([]);
          setPlanQuestions(null);
          setQuestionAnswers({});
          setQuestionSending(false);
          setAgentSessionId('pending');
          const agentMode = chatMode === 'plan' ? 'plan' : (accessMode === 'full-access' ? 'full-access' : 'auto-edit');

          const memory = loadProjectMemory(activeProjectPath);
          const memoryBlock = renderProjectMemory(memory);
          const context = [
            memoryBlock ? `[Project memory]\n${memoryBlock}` : '',
            history.length > 0 ? `[Conversation so far]\n${history.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`).join('\n\n').slice(-12000)}` : '',
            `[Current request]\n${trimmed}`,
          ].filter(Boolean).join('\n\n');

          lastPromptRef.current = trimmed;
          const r: any = await agentStart({ providerId, model: resolvedModel, conversationId, reasoning: effectiveReasoning, projectPath: activeProjectPath, prompt: context, mode: agentMode });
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
    [conversationId, model, providerId, reasoning, refreshConversations, chatMode, activeProjectPath, accessMode, history, dispatch, providers],
  );

  const refreshMention = useCallback(async (query: string) => {
    if (!activeProjectPath) { setMentionItems([]); return; }
    try {
      const r: any = await workspaceListFiles(activeProjectPath, query || '', 80);
      const entries = Array.isArray(r?.entries) ? r.entries : [];
      const items: MentionItem[] = entries
        .map((e: any) => ({ path: String(e.path || ''), name: String(e.name || e.path || ''), isDir: Boolean(e.isDir) }))
        .filter((e: MentionItem) => e.path);
      setMentionItems(items.slice(0, 12));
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
    const reads = await Promise.all(Array.from(files).slice(0, 4).map((file) => new Promise<{id:string;name:string;dataUrl:string;type:string;kind:'image'}>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ id: Math.random().toString(36).slice(2), name: file.name, dataUrl: String(reader.result || ''), type: file.type || 'image/*', kind: 'image' });
      reader.readAsDataURL(file);
    })));
    setAttachments((prev) => [...prev, ...reads].slice(0, 8));
  }, []);

  const addFiles = useCallback(async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const list = Array.from(files).slice(0, 6);
    const images = list.filter((f) => (f.type || '').startsWith('image/'));
    if (images.length > 0) {
      const dt = new DataTransfer();
      images.forEach((f) => dt.items.add(f));
      await addImages(dt.files);
    }
    const others = list.filter((f) => !(f.type || '').startsWith('image/'));
    if (others.length === 0) return;
    const reads = await Promise.all(others.map((file) => new Promise<{id:string;name:string;dataUrl:string;type:string;kind:'file';content:string}>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ id: Math.random().toString(36).slice(2), name: file.name, dataUrl: '', type: file.type || 'text/plain', kind: 'file', content: clipText(String(reader.result || ''), 60000) });
      reader.onerror = () => resolve({ id: Math.random().toString(36).slice(2), name: file.name, dataUrl: '', type: file.type || 'text/plain', kind: 'file', content: '(could not read file)' });
      reader.readAsText(file);
    })));
    setAttachments((prev) => [...prev, ...reads].slice(0, 8));
  }, [addImages]);

  const addFolder = useCallback(async () => {
    try {
      const picked = await pickProjectFolder();
      if (!picked) return;
      const path = picked.trim();
      if (!path) return;
      const name = path.split(/[/\\]/).filter(Boolean).pop() || path;
      setAttachments((prev) => [...prev, { id: Math.random().toString(36).slice(2), name, dataUrl: '', type: 'folder', kind: 'folder' as const, path }].slice(0, 8));
    } catch (err) {
      setError(toIpcError(err).message);
    }
  }, []);

  const onSubmit = () => {
    const text = draft;
    const trimmedBase = text.trim();
    if (!trimmedBase && attachments.length === 0) return;
    const providerDefaultModel = providers.find((p) => p.id === providerId)?.defaultModel?.trim() || '';
    const resolvedModel = (model || '').trim() || providerDefaultModel || null;
    const caps = (providerId && resolvedModel) ? readModelCaps(providerId, resolvedModel) : { vision: true, reasoning: true };
    const imageAttachments = attachments.filter((a) => (a.kind ?? 'image') === 'image');
    const useAttachments = caps.vision ? imageAttachments : [];
    if (!caps.vision && imageAttachments.length > 0) {
      setError('Image is disabled for this model. Enable Vision for this model in Providers.');
    }
    const extraBlocks = attachments
      .filter((a) => a.kind === 'file' || a.kind === 'folder')
      .map((a) => (a.kind === 'folder' ? `[Attached folder: ${a.path || a.name}]` : `[Attached file: ${a.name}]\n${a.content || ''}`));
    const finalText = [trimmedBase, ...extraBlocks].filter(Boolean).join('\n\n');
    const atts = useAttachments.map((a) => ({ name: a.name, dataUrl: a.dataUrl, type: a.type }));
    setDraft('');
    setAttachments([]);
    setMentionOpen(false);
    void sendTurn(finalText, history, atts);
  };

  const submitQuestions = useCallback(async (skip: boolean) => {
    if (!planQuestions || questionSending) return;
    setQuestionSending(true);
    try {
      const answers: Record<string, string> = {};
      if (!skip) {
        for (const q of planQuestions.questions) {
          const answer = (questionAnswers[q.id] || '').trim();
          if (answer) answers[q.id] = answer;
        }
      }
      await agentToolResult({ sessionId: planQuestions.sessionId, toolCallId: planQuestions.questionId, approved: true, result: { answers } });
      setPlanQuestions(null);
      setQuestionAnswers({});
      setAgentStatus('Creating a todo plan...');
    } catch (err) {
      setError(toIpcError(err).message);
    } finally {
      setQuestionSending(false);
    }
  }, [planQuestions, questionAnswers, questionSending]);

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
            <div className="relative mt-2" ref={projectPickerRef}>
              <button
                type="button"
                aria-label="Select project"
                aria-haspopup="listbox"
                aria-expanded={projectPickerOpen}
                onClick={() => setProjectPickerOpen((v) => !v)}
                className="flex h-9 w-full items-center gap-2 rounded-[10px] border px-3 text-left text-[12px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                style={{ borderColor: 'var(--border)', color: activeProjectPath ? 'var(--text)' : 'var(--text-muted)', background: 'var(--bg-input)' }}
              >
                <span className="min-w-0 flex-1 truncate">{activeProjectName || 'No project selected'}</span>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" style={{ color: 'var(--text-faint)', flexShrink: 0 }} aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
              </button>

              {projectPickerOpen && (
                <div
                  className="absolute left-0 top-full z-30 mt-2 w-full overflow-hidden rounded-[12px] border p-1 shadow-lg"
                  style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-panel)', boxShadow: 'var(--shadow-lg)' }}
                  role="listbox"
                  aria-label="Projects"
                >
                  <button
                    type="button"
                    role="option"
                    aria-selected={!activeProjectPath}
                    onClick={() => { selectProject(''); setProjectPickerOpen(false); }}
                    className="flex w-full items-center gap-2 rounded-[8px] px-2.5 py-2 text-left text-[12px] transition-colors hover:bg-[var(--bg-hover)]"
                    style={{ background: !activeProjectPath ? 'color-mix(in srgb, var(--accent-soft) 60%, transparent)' : 'transparent' }}
                  >
                    <span className="w-4 shrink-0 text-center" style={{ color: 'var(--accent)' }}>{!activeProjectPath ? '✓' : ''}</span>
                    <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--text-muted)' }}>No project selected</span>
                  </button>

                  {projects.map((p: any) => {
                    const active = p.path === activeProjectPath;
                    return (
                      <div
                        key={p.id}
                        className="group flex items-center gap-1 rounded-[8px] px-1 py-0.5 transition-colors hover:bg-[var(--bg-hover)]"
                        style={{ background: active ? 'color-mix(in srgb, var(--accent-soft) 60%, transparent)' : 'transparent' }}
                      >
                        <button
                          type="button"
                          role="option"
                          aria-selected={active}
                          onClick={() => { selectProject(p.id); setProjectPickerOpen(false); }}
                          className="flex min-w-0 flex-1 items-center gap-2 rounded-[6px] px-1.5 py-1.5 text-left text-[12px]"
                        >
                          <span className="w-4 shrink-0 text-center" style={{ color: 'var(--accent)' }}>{active ? '✓' : ''}</span>
                          <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--text)' }}>{p.name || p.path}</span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn h-7 w-7 shrink-0 rounded-md opacity-70 hover:opacity-100"
                          style={{ color: 'var(--text-faint)' }}
                          title={`Remove ${p.name || 'project'}`}
                          aria-label={`Remove ${p.name || 'project'}`}
                          onClick={(e) => { e.stopPropagation(); removeProject(p.id); }}
                        >
                          <CloseIcon size={12} />
                        </button>
                      </div>
                    );
                  })}

                  {projects.length === 0 && (
                    <div className="px-3 py-3 text-[11px]" style={{ color: 'var(--text-faint)' }}>No projects added yet.</div>
                  )}
                </div>
              )}
            </div>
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

      <div className="flex min-h-0 min-w-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-end gap-2 px-4 pt-3">
            <div className="mr-auto" />
            {(() => {
              const selectedModelMeta = models.find((m) => m.id === model && (!providerId || m.providerId === providerId)) || models.find((m) => m.id === model) || null;
              const contextLimit = selectedModelMeta?.capabilities?.contextLength || 128000;
              const estimated = Math.round(state.messages.reduce((n, m) => n + (m.content?.length || 0), 0) / 4);
              const used = state.usage.totalTokens > 0 ? state.usage.totalTokens : estimated;
              const pct = Math.max(0, Math.min(1, contextLimit > 0 ? used / contextLimit : 0));
              const r = 8;
              const c = 2 * Math.PI * r;
              const dash = c * pct;
              const label = used >= 1000 ? (used / 1000).toFixed(used >= 10000 ? 0 : 1).replace(/.0$/, '') + 'k' : String(used);
              return (
                <div className="flex items-center gap-2 text-[12px] font-medium tabular-nums" style={{ color: 'var(--text-muted)' }} title={`Tokens used: ${used.toLocaleString()} / ${contextLimit.toLocaleString()} (${Math.round(pct * 100)}%)`}>
                  <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true" style={{ transform: 'rotate(-90deg)' }}>
                    <circle cx="11" cy="11" r={r} fill="none" stroke="var(--border-strong)" strokeWidth="2.5" opacity="0.55" />
                    <circle cx="11" cy="11" r={r} fill="none" stroke={pct > 0.9 ? 'var(--danger)' : pct > 0.75 ? 'var(--warn)' : 'var(--accent)'} strokeWidth="2.5" strokeLinecap="round" strokeDasharray={`${dash} ${c - dash}`} />
                  </svg>
                  <span>{label}</span>
                </div>
              );
            })()}
            <button
              type="button"
              aria-label={actionsOpen ? 'Close side panel' : 'Open side panel'}
              aria-expanded={actionsOpen}
              onClick={() => { setActionsOpen((v) => !v); setSidePanel('menu'); }}
              className="icon-btn h-8 w-8 rounded-md"
              style={{ color: actionsOpen ? 'var(--text)' : 'var(--text-muted)', background: actionsOpen ? 'var(--bg-hover)' : 'transparent' }}
              title="Panel"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M9 4v16" />
              </svg>
            </button>
          </div>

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
              <div className="mb-5 flex items-center justify-center">
                <img
                  src="/meldova-ascii.png"
                  alt="Meldova"
                  className="h-28 w-auto select-none"
                  draggable={false}
                />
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
                        {!message.streaming && (
                          <div className="mb-2 flex items-center gap-2">
                            <span className="text-[12px] font-semibold" style={{ color: 'var(--text-muted)' }}>Meldova</span>
                          </div>
                        )}

                        {message.reasoning && message.reasoning.trim().length > 0 && (() => {
                          const start = message.reasoningStartedAt || 0;
                          const end = message.reasoningEndedAt || (message.streaming ? Date.now() : 0);
                          const secs = start && end ? Math.max(1, Math.round((end - start) / 1000)) : null;
                          const active = message.streaming && !message.reasoningEndedAt;
                          return (
                            <details className="group mb-3">
                              <summary className="chat-row -ml-1.5 flex w-fit cursor-pointer list-none items-center gap-2 rounded-[7px] px-1.5 py-1 text-[12.5px] [&::-webkit-details-marker]:hidden" style={{ color: 'var(--text-muted)' }}>
                                <span className="flex h-4 w-4 shrink-0 items-center justify-center" style={{ color: active ? 'var(--accent)' : 'var(--text-faint)' }}>
                                  {active ? (
                                    <span className="inline-block h-3 w-3 animate-spin rounded-full border-[1.5px] border-current border-t-transparent" />
                                  ) : (
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                      <circle cx="12" cy="12" r="9" />
                                      <path d="M12 7v5l3 3" />
                                    </svg>
                                  )}
                                </span>
                                <span className="font-medium">Reasoning</span>
                                {secs !== null && <span className="font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-faint)' }}>{secs}s</span>}
                                <svg className="shrink-0 transition-transform group-open:rotate-180" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true" style={{ color: 'var(--text-faint)' }}><path d="m6 9 6 6 6-6"/></svg>
                              </summary>
                              <div className="mt-1.5 ml-[7px] border-l pl-3.5 text-[12.5px] leading-[1.7] whitespace-pre-wrap break-words" style={{ borderColor: 'var(--border)', color: 'var(--text-faint)' }}>
                                {message.reasoning}
                              </div>
                            </details>
                          );
                        })()}

                        {message.activities && message.activities.length > 0 && (
                          <div className="mb-4 flex flex-col divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
                            {message.activities.map((a) => {
                              const err = a.status === 'error';
                              const running = a.status === 'running';
                              const secs = a.endedAt ? Math.max(0, Math.round((a.endedAt - a.startedAt) / 1000)) : null;
                              const isCmd = a.name === 'run_command';
                              const result = (a.meta?.result || {}) as any;
                              const args = (a.meta?.args || {}) as any;
                              const added = typeof result?.added === 'number' ? result.added : null;
                              const removed = typeof result?.removed === 'number' ? result.removed : null;
                              const filePath = cleanPath(String(args?.path || result?.path || ''));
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
                                <details key={a.id} className="group" style={{ borderColor: 'var(--border-subtle)' }}>
                                  <summary
                                    className="chat-row -mx-2 flex cursor-pointer list-none items-center gap-2 rounded-[8px] px-2 py-[7px] text-[12.5px] [&::-webkit-details-marker]:hidden"
                                    style={{ color: err ? 'var(--danger)' : 'var(--text-muted)' }}
                                  >
                                    <span className="flex w-4 shrink-0 items-center justify-center" style={{ color: err ? 'var(--danger)' : running ? 'var(--accent)' : 'var(--text-faint)' }}>
                                      {running ? (
                                        <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-[1.5px] border-current border-t-transparent" />
                                      ) : isCmd ? (
                                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/></svg>
                                      ) : filePath ? (
                                        <FileTypeIcon path={filePath} size={15} isDir={a.name === 'list_dir' || Array.isArray(result?.entries)} />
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
                                    <div className="pb-2.5 pl-6 pr-1 pt-1">
                                      <div className="overflow-hidden rounded-[10px] border" style={{ borderColor: 'var(--border-subtle)', background: 'color-mix(in srgb, var(--bg-input) 92%, black)' }}>
                                        {filePath && !isCmd && (
                                          <div className="flex items-center justify-between gap-3 border-b px-3 py-1.5 font-mono text-[11px]" style={{ borderColor: 'var(--border)', color: 'var(--text-muted)', background: 'color-mix(in srgb, var(--bg-elevated) 70%, transparent)' }}>
                                            <span className="flex min-w-0 items-center gap-2">
                                              <FileTypeIcon path={filePath} size={14} />
                                              <span className="min-w-0 truncate" title={filePath}>{filePath.replace(/\\/g,'/')}</span>
                                            </span>
                                            <span className="flex shrink-0 items-center gap-2 tabular-nums">
                                              {typeof result?.added === 'number' && <span style={{ color: '#7db68f' }}>+{result.added}</span>}
                                              {typeof result?.removed === 'number' && <span style={{ color: '#d46a6a' }}>-{result.removed}</span>}
                                            </span>
                                          </div>
                                        )}
                                        {isCmd ? (
                                          <div className="font-mono text-[12px] leading-[1.7] whitespace-pre-wrap break-words" style={{ background: '#0f1115', color: '#c8c8c8' }}>
                                            {commandLine && (
                                              <div className="px-3 py-2" style={{ borderBottom: outputLine ? '1px solid #1f242b' : 'none', background: '#12151a' }}>
                                                <span style={{ color: '#23d18b' }}>$ </span>
                                                <span style={{ color: '#e6edf3' }}>{commandLine}</span>
                                              </div>
                                            )}
                                            {outputLine ? (
                                              <div className="px-3 py-2 overflow-auto max-h-[320px]">
                                                <TerminalOutput text={outputLine} />
                                              </div>
                                            ) : (!running && (
                                              <div className="px-3 py-2" style={{ color: '#7d8590' }}>{result?.exitCode === 0 ? '(no output)' : '(completed)'}</div>
                                            ))}
                                          </div>
                                        ) : a.name === 'write_file' ? (
                                          typeof args?.content === 'string' && args.content.length > 0 ? (
                                            <CodePreview code={clipText(String(args.content), 120000)} path={filePath} maxHeight={560} />
                                          ) : (
                                            <div className="px-3 py-2 font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>{outputLine || '(no content)'}</div>
                                          )
                                        ) : a.name === 'edit_file' ? (
                                          (typeof args?.oldString === 'string' || typeof args?.newString === 'string') ? (
                                            <DiffPreview oldStr={clipText(String(args?.oldString ?? ''), 80000)} newStr={clipText(String(args?.newString ?? ''), 80000)} path={filePath} maxHeight={560} />
                                          ) : (
                                            <div className="px-3 py-2 font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>{outputLine || '(no diff)'}</div>
                                          )
                                        ) : a.name === 'read_file' && typeof result?.content === 'string' && result.content.length > 0 ? (
                                          <CodePreview code={clipText(String(result.content), 60000)} path={filePath} maxHeight={420} />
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
                            message.streaming && !(message.reasoning && message.reasoning.trim()) ? (
                              <div className="flex items-center gap-2 py-1 text-[13px]" style={{ color: 'var(--text-muted)' }}>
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

        {chatMode === 'plan' && planQuestions && (
          <div className="px-4 pb-2">
            <div
              className="mx-auto max-w-[820px] overflow-hidden rounded-[18px] border"
              style={{
                borderColor: 'color-mix(in srgb, var(--accent) 40%, var(--border-subtle))',
                background: 'linear-gradient(180deg, color-mix(in srgb, var(--bg-panel) 97%, transparent), color-mix(in srgb, var(--bg-panel) 82%, transparent))',
                boxShadow: 'var(--shadow-md)',
              }}
            >
              <div className="flex items-center gap-3 px-4 pb-1 pt-3.5">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px]" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M21 12a8.5 8.5 0 0 1-12.3 7.6L4 21l1.4-4.6A8.5 8.5 0 1 1 21 12z" />
                    <path d="M9.5 9.5a2.5 2.5 0 1 1 3.7 2.2c-.8.5-1.2 1-1.2 1.8M12 16.5h.01" />
                  </svg>
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-semibold tracking-[-0.01em]" style={{ color: 'var(--text)' }}>A few questions before planning</div>
                  <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-faint)' }}>Your answers shape the todo plan. Pick an option or type your own.</div>
                </div>
              </div>
              <div className="flex flex-col gap-3 px-4 pb-3 pt-2">
                {planQuestions.questions.map((q, idx) => {
                  const answer = questionAnswers[q.id] || '';
                  return (
                    <div key={q.id} className="rounded-[13px] border px-3 py-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'color-mix(in srgb, var(--bg-input) 55%, transparent)' }}>
                      <div className="flex items-start gap-2.5">
                        <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[10.5px] tabular-nums" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>{idx + 1}</span>
                        <div className="min-w-0 flex-1 text-[12.5px] font-medium leading-5" style={{ color: 'var(--text)' }}>{q.question}</div>
                      </div>
                      {q.options.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5 pl-7">
                          {q.options.map((opt) => {
                            const selected = answer === opt;
                            return (
                              <button
                                key={opt}
                                type="button"
                                onClick={() => setQuestionAnswers((prev) => ({ ...prev, [q.id]: selected ? '' : opt }))}
                                className="rounded-full border px-2.5 py-1 text-[11.5px] transition-colors"
                                style={{
                                  borderColor: selected ? 'color-mix(in srgb, var(--accent) 60%, transparent)' : 'var(--border)',
                                  background: selected ? 'var(--accent-soft)' : 'transparent',
                                  color: selected ? 'var(--accent)' : 'var(--text-muted)',
                                }}
                              >
                                {opt}
                              </button>
                            );
                          })}
                        </div>
                      )}
                      <div className="mt-2 pl-7">
                        <input
                          type="text"
                          value={answer}
                          onChange={(e) => setQuestionAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))}
                          placeholder="Type your answer..."
                          aria-label={q.question}
                          className="h-8 w-full rounded-[9px] border bg-transparent px-2.5 text-[12px] outline-none placeholder:text-[var(--text-faint)]"
                          style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="flex items-center justify-end gap-2 border-t px-4 py-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
                <button
                  type="button"
                  disabled={questionSending}
                  onClick={() => void submitQuestions(true)}
                  className="h-8 rounded-full border px-3.5 text-[12px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)', background: 'transparent' }}
                >
                  Skip
                </button>
                <button
                  type="button"
                  disabled={questionSending}
                  onClick={() => void submitQuestions(false)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full px-4 text-[12px] font-semibold transition-opacity disabled:opacity-50"
                  style={{ background: 'var(--accent)', color: 'white' }}
                >
                  {questionSending && <span className="inline-block h-3 w-3 animate-spin rounded-full border-[1.5px] border-white/40 border-t-white" />}
                  Send answers
                </button>
              </div>
            </div>
          </div>
        )}

        {chatMode === 'plan' && (todoItems.length > 0 || agentPhaseSteps.length > 0 || agentStatus) && (() => {
          const total = todoItems.length;
          const doneCount = todoItems.filter((t) => t.status === 'done').length;
          const allDone = total > 0 && doneCount === total;
          const pct = total > 0 ? Math.round((doneCount / total) * 100) : 0;
          const cur = (agentPhase || '').toLowerCase();
          const running = !allDone && (streaming || send.kind === 'sending' || (cur !== '' && cur !== 'report' && cur !== 'error' && cur !== 'cancelled'));
          const activeItem = todoItems.find((t) => t.status === 'active');
          return (
            <div className="px-4 pb-2">
              <div
                className="mx-auto max-w-[820px] overflow-hidden rounded-[18px] border"
                style={{
                  borderColor: allDone ? 'color-mix(in srgb, var(--ok) 35%, var(--border-subtle))' : 'var(--border-subtle)',
                  background: 'linear-gradient(180deg, color-mix(in srgb, var(--bg-panel) 96%, transparent), color-mix(in srgb, var(--bg-panel) 78%, transparent))',
                  boxShadow: 'var(--shadow-md)',
                }}
              >
                <button
                  type="button"
                  onClick={() => setTodoOpen((v) => !v)}
                  className="flex w-full items-center gap-3 px-4 pb-3 pt-3.5 text-left"
                >
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px]" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M9 6h11M9 12h11M9 18h11" />
                      <path d="m3.5 6 1.2 1.2L6.8 5" />
                      <path d="m3.5 12 1.2 1.2 2.1-2.2" />
                      <path d="m3.5 18 1.2 1.2 2.1-2.2" />
                    </svg>
                  </span>
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="text-[13px] font-semibold tracking-[-0.01em]" style={{ color: 'var(--text)' }}>Todo plan</span>
                    {total > 0 && (
                      <span className="shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium tabular-nums" style={{ background: 'var(--bg-hover)', color: allDone ? 'var(--ok)' : 'var(--text-muted)' }}>{doneCount}/{total}</span>
                    )}
                  </div>
                  <span className="flex min-w-0 shrink items-center gap-1.5 text-[11.5px]" style={{ color: allDone ? 'var(--ok)' : 'var(--text-muted)' }}>
                    {running && <span className="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-[1.5px] border-current border-t-transparent" style={{ color: 'var(--accent)' }} />}
                    <span className="truncate">{allDone ? 'Plan complete' : (activeItem?.title || agentStatus || 'Working...')}</span>
                  </span>
                  <svg className={cn('shrink-0 transition-transform', todoOpen ? 'rotate-180' : '')} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true" style={{ color: 'var(--text-faint)' }}><path d="m6 9 6 6 6-6"/></svg>
                </button>
                {total > 0 && (
                  <div className="h-[3px] w-full" style={{ background: 'var(--border-subtle)' }} aria-hidden="true">
                    <div className="h-full rounded-r-full transition-all duration-500 ease-out" style={{ width: `${pct}%`, background: 'linear-gradient(90deg, var(--accent), color-mix(in srgb, var(--accent) 60%, var(--ok)))' }} />
                  </div>
                )}
                {todoOpen && (
                  <ol className="flex flex-col gap-0.5 px-2.5 py-2.5">
                    {total === 0 ? (
                      <li className="flex items-center gap-3 rounded-[11px] px-2.5 py-2">
                        <span className="inline-block h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-[1.75px] border-current border-t-transparent" style={{ color: 'var(--accent)' }} />
                        <span className="min-w-0 flex-1 truncate text-[12.5px] leading-5" style={{ color: 'var(--text-muted)' }}>{agentStatus || 'Planning the task...'}</span>
                      </li>
                    ) : todoItems.map((item, idx) => {
                      const done = item.status === 'done';
                      const active = item.status === 'active';
                      return (
                        <li
                          key={item.id}
                          className="flex items-center gap-3 rounded-[11px] px-2.5 py-2 transition-colors"
                          style={{ background: active ? 'color-mix(in srgb, var(--accent-soft) 55%, transparent)' : 'transparent' }}
                        >
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                            {done ? (
                              <span className="flex h-4 w-4 items-center justify-center rounded-full" style={{ background: 'var(--ok)' }}>
                                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12.5 4.2 4.2L19 7" /></svg>
                              </span>
                            ) : active ? (
                              <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-[1.75px] border-current border-t-transparent" style={{ color: 'var(--accent)' }} />
                            ) : (
                              <span className="inline-block h-3.5 w-3.5 rounded-full border" style={{ borderColor: 'var(--border-strong)' }} />
                            )}
                          </span>
                          <span
                            className={cn('min-w-0 flex-1 truncate text-[12.5px] leading-5', active && 'font-medium')}
                            style={{ color: done ? 'var(--text-faint)' : active ? 'var(--text)' : 'var(--text-muted)', textDecoration: done ? 'line-through' : 'none' }}
                          >
                            {item.title}
                          </span>
                          {active && (
                            <span className="shrink-0 text-[9.5px] font-semibold uppercase tracking-[0.09em]" style={{ color: 'var(--accent)' }}>In progress</span>
                          )}
                          <span className="hidden shrink-0 font-mono text-[10.5px] tabular-nums sm:block" style={{ color: 'var(--text-faint)' }}>{String(idx + 1).padStart(2, '0')}</span>
                        </li>
                      );
                    })}
                  </ol>
                )}
                {agentPhaseSteps.length > 0 && (
                  <details className="group border-t" style={{ borderColor: 'var(--border-subtle)' }}>
                    <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-2 text-[11px] [&::-webkit-details-marker]:hidden" style={{ color: 'var(--text-faint)' }}>
                      <span>Activity log</span>
                      <svg className="shrink-0 transition-transform group-open:rotate-180" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
                    </summary>
                    <div className="max-h-24 overflow-auto px-4 pb-2.5 font-mono text-[11px] leading-[1.75]">
                      {agentPhaseSteps.slice(-6).map((s, i) => (
                        <div key={i} className="flex items-baseline gap-2.5">
                          <span className="shrink-0 tabular-nums" style={{ color: 'var(--text-faint)' }}>{new Date(s.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
                          <span className="min-w-0 truncate" style={{ color: 'var(--text-muted)' }}>{s.message}</span>
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </div>
            </div>
          );
        })()}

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
          className="px-4 pb-3 pt-1"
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
            className="mx-auto flex max-w-[820px] flex-col rounded-[18px] border"
            style={{
              borderColor: 'var(--border)',
              background: 'color-mix(in srgb, var(--bg-panel) 92%, var(--bg-input))',
              boxShadow: 'var(--shadow-md)',
            }}
          >
            {attachments.length > 0 && (
              <div className="flex flex-wrap gap-2 px-4 pt-3">
                {attachments.map((a) => (
                  <div key={a.id} className="flex items-center gap-2 rounded-[10px] border px-2 py-1" style={{ borderColor: 'var(--border)', background: 'var(--bg-input)' }} title={a.path || a.name}>
                    {a.kind === 'folder'
                      ? <span className="flex h-8 w-8 items-center justify-center rounded" style={{ background: 'var(--bg-hover)', color: 'var(--text-muted)' }}><FolderIcon size={16} /></span>
                      : a.kind === 'file'
                        ? <span className="flex h-8 w-8 items-center justify-center rounded" style={{ background: 'var(--bg-hover)', color: 'var(--text-muted)' }}><PaperclipIcon size={16} /></span>
                        : (a.dataUrl ? <img src={a.dataUrl} alt={a.name} className="h-8 w-8 rounded object-cover" /> : null)}
                    <span className="max-w-[160px] truncate text-[10.5px]" style={{ color: 'var(--text-muted)' }}>{a.name}</span>
                    <button type="button" className="text-[10px]" style={{ color: 'var(--text-faint)' }} onClick={() => setAttachments((prev)=>prev.filter((x)=>x.id!==a.id))}>×</button>
                  </div>
                ))}
              </div>
            )}

            <div className="relative">
              {mentionOpen && mentionItems.length > 0 && (
                <div className="absolute bottom-full left-4 z-20 mb-2 max-h-[320px] w-[min(560px,calc(100%-2rem))] overflow-y-auto rounded-[10px] border p-1.5 shadow-lg" style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-panel)', boxShadow: 'var(--shadow-lg)' }}>
                  {mentionItems.map((item, idx) => {
                    const active = idx === mentionIndex;
                    const ext = item.isDir ? '' : fileExt(item.path);
                    return (
                      <button
                        key={item.path}
                        type="button"
                        className="flex w-full items-center gap-2.5 rounded-[7px] px-2.5 py-2 text-left text-[12px] transition-colors"
                        style={{ background: active ? 'color-mix(in srgb, var(--accent-soft) 55%, var(--bg-hover))' : 'transparent', color: 'var(--text-muted)' }}
                        onMouseEnter={() => setMentionIndex(idx)}
                        onMouseDown={(e) => { e.preventDefault(); insertMention(item.path); }}
                      >
                        <FileTypeIcon path={item.path} isDir={item.isDir} size={16} />
                        <span className="min-w-0 flex-1 truncate font-mono text-[12px]" style={{ color: active ? 'var(--text)' : 'var(--text-muted)' }}>
                          {item.path}
                        </span>
                        <span className="shrink-0 text-[10px] uppercase tracking-wide" style={{ color: 'var(--text-faint)' }}>
                          {item.isDir ? 'dir' : (ext || 'file')}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
              <textarea
                id="meldova-chat-input"
                ref={(el) => { taRef.current = el; }}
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
                    if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); const item = mentionItems[mentionIndex]; if (item) insertMention(item.path); return; }
                    if (event.key === 'Escape') { setMentionOpen(false); return; }
                  }
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    if (!(streaming || send.kind === 'sending')) onSubmit();
                  }
                }}
                rows={1}
                aria-label="Message"
                placeholder="Do something..."
                className="max-h-[180px] min-h-[44px] w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-[15px] leading-relaxed outline-none placeholder:text-[var(--text-faint)]"
                style={{ color: 'var(--text)' }}
              />
            </div>

            <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-1">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                <input ref={attachRef} type="file" accept="image/*" multiple className="hidden" onChange={(e) => { void addImages(e.target.files); e.target.value = ''; }} />
                <input ref={filesRef} type="file" multiple className="hidden" onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }} />
                <div className="relative shrink-0" ref={attachMenuRef}>
                  <button
                    type="button"
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--bg-hover)]"
                    style={{ color: attachMenuOpen ? 'var(--text)' : 'var(--text-muted)', background: attachMenuOpen ? 'var(--bg-hover)' : 'transparent' }}
                    title="Add attachment"
                    aria-label="Add attachment"
                    aria-haspopup="menu"
                    aria-expanded={attachMenuOpen}
                    onClick={() => setAttachMenuOpen((v) => !v)}
                  >
                    <PlusIcon size={18} />
                  </button>
                  {attachMenuOpen && (
                    <div
                      role="menu"
                      aria-label="Attachment options"
                      className="absolute bottom-full left-0 z-30 mb-2 w-[204px] overflow-hidden rounded-[14px] border p-1.5"
                      style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-panel)', boxShadow: 'var(--shadow-lg)' }}
                    >
                      <button
                        type="button"
                        role="menuitem"
                        className="flex w-full items-center gap-3 rounded-[10px] border px-3 py-2.5 text-left text-[13.5px] transition-colors hover:bg-[var(--bg-hover)]"
                        style={{ borderColor: 'color-mix(in srgb, var(--accent) 55%, transparent)', color: 'var(--text)' }}
                        onClick={() => { setAttachMenuOpen(false); attachRef.current?.click(); }}
                      >
                        <ImageIcon size={18} />
                        <span>Upload images</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="flex w-full items-center gap-3 rounded-[10px] border border-transparent px-3 py-2.5 text-left text-[13.5px] transition-colors hover:bg-[var(--bg-hover)]"
                        style={{ color: 'var(--text)' }}
                        onClick={() => { setAttachMenuOpen(false); filesRef.current?.click(); }}
                      >
                        <PaperclipIcon size={18} />
                        <span>Attach files</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="flex w-full items-center gap-3 rounded-[10px] border border-transparent px-3 py-2.5 text-left text-[13.5px] transition-colors hover:bg-[var(--bg-hover)]"
                        style={{ color: 'var(--text)' }}
                        onClick={() => { setAttachMenuOpen(false); void addFolder(); }}
                      >
                        <FolderIcon size={18} />
                        <span>Attach folder</span>
                      </button>
                    </div>
                  )}
                </div>

                <SelectMenu
                  ariaLabel="Mode"
                  value={chatMode}
                  options={[
                    { value: 'chat', label: 'Chat' },
                    { value: 'build', label: 'Build' },
                    { value: 'plan', label: 'Plan' },
                  ]}
                  onChange={(v) => setChatMode(v as 'chat' | 'build' | 'plan')}
                  buttonClassName="h-8 !px-2.5 !text-[12px]"
                />

                {chatMode === 'build' && (
                  <SelectMenu
                    ariaLabel="Build access"
                    value={accessMode}
                    options={[
                      { value: 'accept-edits', label: 'Accept edits' },
                      { value: 'full-access', label: 'Full access' },
                    ]}
                    onChange={(v) => setAccessMode(v as 'accept-edits' | 'full-access')}
                    buttonClassName="h-8 !px-2.5 !text-[12px]"
                  />
                )}

                <SelectMenu
                  ariaLabel="Reasoning effort"
                  value={reasoning}
                  options={[
                    { value: 'off', label: 'Off' },
                    { value: 'low', label: 'Low' },
                    { value: 'medium', label: 'Medium' },
                    { value: 'high', label: 'High' },
                    { value: 'max', label: 'Max' },
                  ]}
                  onChange={(v) => setReasoning(v as 'off' | 'low' | 'medium' | 'high' | 'max')}
                  buttonClassName="h-8 !px-2.5 !text-[12px]"
                />
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <div className="relative min-w-0 max-w-[240px]" ref={modelPickerRef}>
                  <button
                    type="button"
                    aria-label="Select model"
                    aria-haspopup="listbox"
                    aria-expanded={modelPickerOpen}
                    onClick={() => { setModelPickerOpen((v) => !v); setModelQuery(''); }}
                    className="flex h-8 min-w-0 max-w-[240px] items-center gap-1.5 rounded-full bg-transparent px-2 text-left text-[12px] font-medium outline-none transition-colors hover:bg-[var(--bg-hover)]"
                    style={{ color: model ? 'var(--text-muted)' : 'var(--text-faint)' }}
                    title={model || 'Select model'}
                  >
                    <span className="min-w-0 truncate">{model || 'Select model'}</span>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" style={{ color: 'var(--text-faint)', flexShrink: 0 }} aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
                  </button>

                  {modelPickerOpen && (() => {
                    const q = modelQuery.trim().toLowerCase();
                    const scope = modelProviderFilter === 'all' ? null : modelProviderFilter;
                    const filtered = models.filter((m) => {
                      if (scope && m.providerId !== scope) return false;
                      if (!q) return true;
                      const hay = (m.id + ' ' + (m.label || '') + ' ' + (m.providerLabel || '') + ' ' + m.providerId).toLowerCase();
                      return hay.includes(q);
                    });
                    const recent = readRecentModels().filter((r) => {
                      if (scope && r.providerId !== scope) return false;
                      if (!q) return true;
                      const hay = (r.model + ' ' + (r.label || '') + ' ' + r.providerId).toLowerCase();
                      return hay.includes(q);
                    });
                    const recentKeys = new Set(recent.map((r) => r.providerId + '::' + r.model));
                    const rest = filtered.filter((m) => !recentKeys.has(m.providerId + '::' + m.id));

                    const pick = (m: { providerId: string; model: string; label?: string }) => {
                      setProviderId(m.providerId);
                      setModel(m.model);
                      if (m.providerId && m.model) {
                        writeStored(LAST_PROVIDER_KEY, m.providerId);
                        writeModelForProvider(m.providerId, m.model);
                        pushRecentModel({ providerId: m.providerId, model: m.model, label: m.label || providers.find((p) => p.id === m.providerId)?.label || m.providerId });
                      }
                      setModelPickerOpen(false);
                      setModelQuery('');
                    };

                    return (
                      <div
                        className="absolute bottom-full right-0 z-30 mb-2 flex w-[min(460px,calc(100vw-2rem))] flex-col overflow-hidden rounded-[14px] border shadow-lg"
                        style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-panel)', boxShadow: 'var(--shadow-lg)', maxHeight: 'min(440px, calc(100vh - 140px))' }}
                        role="listbox"
                        aria-label="Models"
                      >
                        <div className="border-b p-2" style={{ borderColor: 'var(--border)', background: 'color-mix(in srgb, var(--bg-elevated) 60%, transparent)' }}>
                          <div className="mb-2 flex items-center gap-2 px-1">
                            <span className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-faint)' }}>Provider</span>
                            <select
                              value={modelProviderFilter}
                              onChange={(e) => setModelProviderFilter(e.target.value)}
                              className="min-w-0 flex-1 rounded-md bg-transparent text-[12px] outline-none"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              <option value="all">All providers</option>
                              {providers.filter((p) => p.enabled).map((provider) => <option key={provider.id} value={provider.id}>{provider.label}</option>)}
                            </select>
                          </div>
                          <div className="flex items-center gap-2 rounded-[10px] border px-3 py-2" style={{ borderColor: 'var(--border)', background: 'var(--bg-input)' }}>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" style={{ color: 'var(--text-faint)', flexShrink: 0 }} aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
                            <input
                              autoFocus
                              value={modelQuery}
                              onChange={(e) => setModelQuery(e.target.value)}
                              placeholder="Search all models"
                              className="min-w-0 flex-1 bg-transparent text-[13px] outline-none"
                              style={{ color: 'var(--text)' }}
                              onKeyDown={(e) => {
                                if (e.key === 'Escape') { setModelPickerOpen(false); setModelQuery(''); }
                                if (e.key === 'Enter') {
                                  const firstRecent = recent[0];
                                  const firstModel = rest[0];
                                  if (firstRecent) { e.preventDefault(); pick({ providerId: firstRecent.providerId, model: firstRecent.model, label: firstRecent.label }); }
                                  else if (firstModel) { e.preventDefault(); pick({ providerId: firstModel.providerId, model: firstModel.id, label: firstModel.providerLabel }); }
                                }
                              }}
                            />
                            {modelQuery && (
                              <button type="button" className="text-[11px]" style={{ color: 'var(--text-faint)' }} onClick={() => setModelQuery('')} aria-label="Clear search">A-</button>
                            )}
                          </div>
                        </div>

                        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                          {recent.length > 0 && (
                            <div className="mb-1">
                              <div className="px-2 py-1.5 text-[11px] font-semibold" style={{ color: 'var(--text-faint)' }}>Recent</div>
                              {recent.map((r) => {
                                const active = r.model === model && r.providerId === providerId;
                                const pLabel = providers.find((p) => p.id === r.providerId)?.label || r.providerId;
                                return (
                                  <button
                                    key={'recent-' + r.providerId + '-' + r.model}
                                    type="button"
                                    role="option"
                                    aria-selected={active}
                                    onClick={() => pick({ providerId: r.providerId, model: r.model, label: r.label || pLabel })}
                                    className="flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                                    style={{ background: active ? 'color-mix(in srgb, var(--accent-soft) 60%, transparent)' : 'transparent' }}
                                  >
                                    <span className="w-4 shrink-0 text-center" style={{ color: 'var(--accent)' }}>{active ? '✓' : ''}</span>
                                    <span className="min-w-0 flex-1 truncate text-[13px]" style={{ color: 'var(--text)' }}>{r.model}</span>
                                    <span className="shrink-0 text-[11px]" style={{ color: 'var(--text-faint)' }}>{pLabel}</span>
                                  </button>
                                );
                              })}
                            </div>
                          )}

                          <div>
                            <div className="px-2 py-1.5 text-[11px] font-semibold" style={{ color: 'var(--text-faint)' }}>{scope ? (providers.find((p) => p.id === scope)?.label || scope) : 'All models'}</div>
                            {rest.length === 0 && recent.length === 0 && (
                              <div className="px-3 py-6 text-center text-[12px]" style={{ color: 'var(--text-faint)' }}>
                                {models.length === 0 ? 'No models loaded from connected providers.' : 'No matching models.'}
                              </div>
                            )}
                            {rest.map((m) => {
                              const active = m.id === model && m.providerId === providerId;
                              return (
                                <button
                                  key={m.providerId + '::' + m.id}
                                  type="button"
                                  role="option"
                                  aria-selected={active}
                                  onClick={() => pick({ providerId: m.providerId, model: m.id, label: m.providerLabel })}
                                  className="flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                                  style={{ background: active ? 'color-mix(in srgb, var(--accent-soft) 60%, transparent)' : 'transparent' }}
                                >
                                  <span className="w-4 shrink-0 text-center" style={{ color: 'var(--accent)' }}>{active ? '✓' : ''}</span>
                                  <span className="min-w-0 flex-1 truncate text-[13px]" style={{ color: 'var(--text)' }}>{m.id}</span>
                                  <span className="shrink-0 text-[11px]" style={{ color: 'var(--text-faint)' }}>{m.providerLabel}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              </div>

              <div className="ml-auto flex shrink-0 items-center gap-1.5 self-end">
                {!streaming && send.kind !== 'sending' && state.messages.length > 0 && (
                  <button type="button" onClick={retry} className="flex h-8 w-8 items-center justify-center rounded-full transition-colors hover:bg-[var(--bg-hover)]" style={{ color: 'var(--text-faint)' }} title="Retry last message" aria-label="Retry last message">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>
                  </button>
                )}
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

          <div className="mx-auto mt-1.5 flex max-w-[820px] items-center justify-between gap-3 px-2 text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
            <span className="truncate">
              {send.kind === 'sending'
                ? (agentStatus || 'Sending...')
                : streaming
                  ? (agentStatus || 'Generating response...')
                  : activeProjectPath && chatMode === 'chat'
                    ? 'Project selected - switch to Build/Plan for file actions'
                    : 'Enter to send / Shift+Enter for a new line'}
            </span>
            <span className="shrink-0">{activeProjectPath ? (activeProjectName || 'Project') : (providerId ? 'Local key' : 'No provider')}</span>
          </div>
        </form>
      </div>
      {actionsOpen && (
        <aside
          ref={actionsRef}
          className="relative flex min-h-0 shrink-0 flex-col border-l"
          style={{ width: sidePanelWidth, minWidth: 280, maxWidth: 760, borderColor: 'var(--border)', background: 'color-mix(in srgb, var(--bg-panel) 94%, var(--bg))' }}
          aria-label="Side panel"
        >
          <div
            className="absolute left-0 top-0 z-20 h-full w-1.5 cursor-col-resize"
            style={{ transform: 'translateX(-50%)' }}
            title="Resize panel"
            onMouseDown={(e) => {
              e.preventDefault();
              resizingRef.current = true;
              const startX = e.clientX;
              const startW = sidePanelWidth;
              const onMove = (ev: MouseEvent) => {
                if (!resizingRef.current) return;
                const next = Math.min(760, Math.max(280, startW + (startX - ev.clientX)));
                setSidePanelWidth(next);
              };
              const onUp = () => {
                resizingRef.current = false;
                window.removeEventListener('mousemove', onMove);
                window.removeEventListener('mouseup', onUp);
              };
              window.addEventListener('mousemove', onMove);
              window.addEventListener('mouseup', onUp);
            }}
          />
          <div className="flex items-center justify-between gap-2 px-3 py-2.5 border-b" style={{ borderColor: 'var(--border)' }}>
            <div className="flex min-w-0 items-center gap-2">
              {sidePanel !== 'menu' && (
                <button type="button" className="icon-btn h-7 w-7 rounded-md" style={{ color: 'var(--text-muted)' }} onClick={() => setSidePanel('menu')} aria-label="Back" title="Back">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m15 18-6-6 6-6"/></svg>
                </button>
              )}
              <div className="truncate text-[13px] font-semibold" style={{ color: 'var(--text)' }}>
                {sidePanel === 'menu' ? 'New tab' : sidePanel === 'browser' ? 'Browser' : 'Terminal'}
              </div>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                className="icon-btn h-7 w-7 rounded-md"
                style={{ color: 'var(--text-muted)' }}
                title="Close"
                aria-label="Close side panel"
                onClick={() => { setActionsOpen(false); setSidePanel('menu'); }}
              >
                <CloseIcon size={13} />
              </button>
            </div>
          </div>

          {sidePanel === 'menu' && (
            <>
              <div className="px-3 pt-3">
                <div className="flex flex-col gap-2">
                  {[
                    { label: 'Review', hint: 'CTRL ALT R', icon: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 8h10M7 12h6"/></svg>, onClick: () => { setError('Review panel is not available in this build yet.'); } },
                    { label: 'Browser', hint: 'CTRL ALT B', icon: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18"/></svg>, onClick: () => { setSidePanel('browser'); } },
                    { label: 'Terminal', hint: 'CTRL ALT T', icon: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/></svg>, onClick: () => { setSidePanel('terminal'); } },
                    { label: 'Open file', hint: 'CTRL ALT P', icon: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>, onClick: () => { void addProjectFromPicker(); } },
                  ].map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      onClick={item.onClick}
                      className="flex w-full items-center justify-between gap-3 rounded-[12px] border px-3 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]"
                      style={{ borderColor: 'var(--border)', background: 'transparent', color: 'var(--text-muted)' }}
                    >
                      <span className="flex min-w-0 items-center gap-3">
                        <span className="shrink-0" style={{ color: 'var(--text-faint)' }}>{item.icon}</span>
                        <span className="truncate text-[13px] font-medium" style={{ color: 'var(--text)' }}>{item.label}</span>
                      </span>
                      <span className="shrink-0 text-[10px] font-mono tracking-[0.02em]" style={{ color: 'var(--text-faint)' }}>{item.hint}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="px-5 pb-2 pt-6 text-[13px] font-medium" style={{ color: 'var(--text-faint)' }}>Recently closed</div>
              <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
                {recentlyClosed.length === 0 ? (
                  <div className="px-2 py-2 text-[12px]" style={{ color: 'var(--text-faint)' }}>No recently closed projects.</div>
                ) : recentlyClosed.slice(0, 8).map((item) => (
                  <button
                    key={item.path + item.at}
                    type="button"
                    onClick={() => {
                      try {
                        const raw = localStorage.getItem('meldova.projects');
                        const existing = raw ? JSON.parse(raw) : [];
                        const list = Array.isArray(existing) ? existing : [];
                        const name = item.title || item.path.split(/[/\\]/).filter(Boolean).pop() || 'Project';
                        const entry = { id: 'proj-' + Date.now() + '-' + Math.random().toString(36).slice(2,8), name, path: item.path, addedAt: new Date().toISOString() };
                        const next = [entry, ...list.filter((p:any) => p && p.path !== entry.path)];
                        localStorage.setItem('meldova.projects', JSON.stringify(next));
                        localStorage.setItem('meldova.activeProject', entry.id);
                        setProjects(next);
                        setActiveProjectName(entry.name);
                        setActiveProjectPath(entry.path);
                      } catch {}
                      setActionsOpen(false);
                      setSidePanel('menu');
                    }}
                    className="flex w-full items-center justify-between gap-3 rounded-[10px] px-2 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--text-muted)' }}
                    title={item.path}
                  >
                    <span className="flex min-w-0 items-center gap-3">
                      <span className="shrink-0" style={{ color: 'var(--text-faint)' }}>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>
                      </span>
                      <span className="min-w-0 truncate text-[13px]" style={{ color: 'var(--text)' }}>{item.title}</span>
                    </span>
                    <span className="shrink-0 text-[10px] font-mono" style={{ color: 'var(--text-faint)' }}>CTRL SHIFT T</span>
                  </button>
                ))}
              </div>
            </>
          )}

          {sidePanel === 'browser' && (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="px-3 pb-3">
                <form
                  onSubmit={(e) => { e.preventDefault(); const v = browserInput.trim(); if (!v) return; const url = /^https?:\/\//i.test(v) ? v : 'https://' + v; setBrowserUrl(url); setBrowserInput(url); }}
                  className="flex items-center gap-2 rounded-[10px] border px-3 py-2"
                  style={{ borderColor: 'var(--border)', background: 'var(--bg-input)' }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" style={{ color: 'var(--text-faint)', flexShrink: 0 }} aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/></svg>
                  <input
                    value={browserInput}
                    onChange={(e) => setBrowserInput(e.target.value)}
                    placeholder="Search or enter a URL"
                    className="min-w-0 flex-1 bg-transparent text-[12px] outline-none"
                    style={{ color: 'var(--text)' }}
                  />
                </form>
              </div>
              <div className="min-h-0 flex-1 border-t" style={{ borderColor: 'var(--border)', background: 'white' }}>
                {browserUrl ? (
                  <iframe title="Browser" src={browserUrl} className="h-full w-full border-0" sandbox="allow-forms allow-modals allow-popups allow-same-origin allow-scripts" />
                ) : (
                  <div className="p-4 text-[12px]" style={{ color: 'var(--text-faint)' }}>Enter a URL to open.</div>
                )}
              </div>
            </div>
          )}

          {sidePanel === 'terminal' && (
            <div className="min-h-0 flex-1 overflow-hidden">
              <TerminalPanel />
            </div>
          )}
        </aside>
      )}
    </div>
    </section>
  );
}