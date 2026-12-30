import { useEffect, useMemo, useRef, useState } from 'react';
import Editor from '@monaco-editor/react';
import {
  agentCancel,
  agentStart,
  agentToolResult,
  ipc,
  subscribeAgent,
  workspaceEditFile,
  workspaceListDir,
  workspaceReadFile,
  workspaceRunCommand,
  workspaceSearch,
  workspaceUndo,
  workspaceWriteFile,
  type AgentEvent,
} from '../lib/ipc';

type Project = { id: string; name: string; path: string };
type FileEntry = { name: string; path: string; isDir: boolean; size?: number | null };
type ToolReq = { sessionId: string; toolCallId: string; name: string; args: Record<string, unknown>; summary: string; requiresApproval: boolean };

function loadProjects(): Project[] {
  try {
    const raw = localStorage.getItem('meldova.projects');
    const p = raw ? JSON.parse(raw) : [];
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
  }
}
function loadActiveProjectId() {
  try { return localStorage.getItem('meldova.activeProject') || ''; } catch { return ''; }
}
function loadChatPrefs() {
  try {
    return {
      providerId: localStorage.getItem('meldova.chat.providerId') || '',
      model: localStorage.getItem('meldova.chat.model') || '',
      reasoning: (localStorage.getItem('meldova.chat.reasoning') as any) || 'off',
    };
  } catch {
    return { providerId: '', model: '', reasoning: 'off' as const };
  }
}

export default function Build() {
  const prefs = useMemo(loadChatPrefs, []);
  const [projects] = useState<Project[]>(() => loadProjects());
  const [projectId, setProjectId] = useState(() => loadActiveProjectId() || loadProjects()[0]?.id || '');
  const project = projects.find((p) => p.id === projectId) || null;
  const projectPath = project?.path || '';

  const [providerId, setProviderId] = useState(prefs.providerId);
  const [model, setModel] = useState(prefs.model);
  const [providers, setProviders] = useState<any[]>([]);
  const [models, setModels] = useState<{ id: string }[]>([]);
  const [mode, setMode] = useState<'ask' | 'auto-edit' | 'plan'>('ask');
  const [reasoning] = useState(prefs.reasoning);

  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [currentPath, setCurrentPath] = useState('.');
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState('');
  const [dirty, setDirty] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  const [diskContent, setDiskContent] = useState('');
  const [previewUrl, setPreviewUrl] = useState('http://localhost:4173');
  const [previewOn, setPreviewOn] = useState(false);

  const [prompt, setPrompt] = useState('Build a todo app with HTML, CSS and JS. Keep it simple and working.');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [log, setLog] = useState<{ role: 'user' | 'assistant' | 'tool' | 'status'; text: string }[]>([]);
  const [pendingTool, setPendingTool] = useState<ToolReq | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState('Idle');
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => { logRef.current?.scrollTo({ top: logRef.current.scrollHeight }); }, [log, pendingTool]);

  useEffect(() => {
    ipc.providerList().then((r: any) => {
      const list = Array.isArray(r) ? r : [];
      setProviders(list);
      if (!providerId && list[0]) setProviderId(list[0].id);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!providerId) return;
    ipc.modelsList(providerId).then((r: any) => {
      const arr = Array.isArray(r) ? r : [];
      setModels(arr);
      if (!model && arr[0]) setModel(arr[0].id);
    }).catch(() => {});
  }, [providerId]);

  const refreshDir = async (dir = currentPath) => {
    if (!projectPath) return;
    try {
      const r: any = await workspaceListDir(projectPath, dir);
      setEntries((r.entries || []).map((e: any) => ({ name: e.name, path: e.path, isDir: e.isDir ?? e.is_dir, size: e.size })));
      setCurrentPath(dir);
    } catch (e: any) {
      setStatusText(e?.message || String(e));
    }
  };

  useEffect(() => { if (projectPath) void refreshDir('.'); }, [projectPath]);

  const openFile = async (p: string) => {
    if (!projectPath) return;
    try {
      const r: any = await workspaceReadFile(projectPath, p);
      setSelectedFile(p);
      const content = String(r.content ?? '');
      setFileContent(content);
      setDiskContent(content);
      setDirty(false);
    } catch (e: any) {
      setStatusText(e?.message || String(e));
    }
  };

  const saveFile = async () => {
    if (!projectPath || !selectedFile) return;
    await workspaceWriteFile({ projectPath, path: selectedFile, content: fileContent });
    setDirty(false);
    setDiskContent(fileContent);
    setStatusText(`Saved ${selectedFile}`);
    await refreshDir(currentPath);
  };

  const runTool = async (req: ToolReq, approved: boolean) => {
    if (!projectPath) return;
    setPendingTool(null);
    let result: any = null;
    let error: string | undefined;
    try {
      if (!approved) {
        error = 'User denied tool execution.';
      } else {
        const a = req.args as any;
        const run = async (approvedOutside = false): Promise<any> => {
          switch (req.name) {
            case 'read_file': return await workspaceReadFile(projectPath, String(a.path || '.'));
            case 'list_dir': return await workspaceListDir(projectPath, String(a.path || '.'));
            case 'search': return await workspaceSearch(projectPath, String(a.query || ''), Number(a.maxResults || 100));
            case 'write_file': return await workspaceWriteFile({ projectPath, path: String(a.path || ''), content: String(a.content ?? ''), approvedOutside });
            case 'edit_file': return await workspaceEditFile({ projectPath, path: String(a.path || ''), oldString: String(a.oldString ?? ''), newString: String(a.newString ?? ''), replaceAll: Boolean(a.replaceAll), approvedOutside });
            case 'run_command': return await workspaceRunCommand(projectPath, String(a.command || ''), Number(a.timeoutMs || 120000), Boolean(a.background));
            case 'fetch_url': return { error: 'fetch_url not enabled in UI tool runner; use run_command/curl if needed' };
            default: throw new Error(`Unsupported tool: ${req.name}`);
          }
        };
        try {
          result = await run(false);
        } catch (e: any) {
          const msg = e?.message || String(e);
          if ((req.name === 'write_file' || req.name === 'edit_file') && /outside the project/i.test(msg)) {
            const ok = window.confirm(`This action targets a path outside the project and was blocked.\n\n${msg}\n\nAllow this one action?`);
            if (ok) result = await run(true);
            else throw e;
          } else {
            throw e;
          }
        }
      }
    } catch (e: any) {
      error = e?.message || String(e);
    }
    try {
      await agentToolResult({ sessionId: req.sessionId, toolCallId: req.toolCallId, approved, result, error });
      if (approved && !error) {
        setLog((l) => [...l, { role: 'tool', text: `✓ ${req.summary}` }]);
        if (req.name === 'write_file' || req.name === 'edit_file') await refreshDir(currentPath);
        if (selectedFile) {
          try { const r: any = await workspaceReadFile(projectPath, selectedFile); const c = String(r.content ?? ''); setFileContent(c); setDiskContent(c); setDirty(false); } catch {}
        }
      } else {
        setLog((l) => [...l, { role: 'tool', text: `✕ ${req.summary}${error ? `: ${error}` : ''}` }]);
      }
    } catch (e: any) {
      setLog((l) => [...l, { role: 'tool', text: `Tool result failed: ${e?.message || String(e)}` }]);
    }
  };

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    subscribeAgent((event: AgentEvent) => {
      if (sessionId && event.sessionId !== sessionId) return;
      if (event.type === 'status') setStatusText((event.message || event.state) as string);
      if (event.type === 'delta') {
        setLog((l) => {
          const last = l[l.length - 1];
          if (last && last.role === 'assistant') return [...l.slice(0, -1), { role: 'assistant', text: last.text + event.text }];
          return [...l, { role: 'assistant', text: event.text }];
        });
      }
      if (event.type === 'tool_request') {
        const req = event as unknown as ToolReq;
        if (req.requiresApproval) setPendingTool(req);
        else void runTool(req, true);
      }
      if (event.type === 'finish') { setBusy(false); setStatusText(event.cancelled ? 'Cancelled' : 'Done'); setSessionId(null); }
      if (event.type === 'error') { setBusy(false); setStatusText(event.message); setLog((l) => [...l, { role: 'status', text: `Error: ${event.message}` }]); setSessionId(null); }
    }).then((u) => { unlisten = u; });
    return () => { if (unlisten) unlisten(); };
  }, [sessionId, projectPath, currentPath, selectedFile]);

  const start = async () => {
    if (!projectPath) { setStatusText('Select a project in Settings > Workspace first.'); return; }
    if (!providerId) { setStatusText('Select a provider.'); return; }
    const text = prompt.trim();
    if (!text || busy) return;
    setBusy(true);
    setLog((l) => [...l, { role: 'user', text }]);
    setPrompt('');
    setStatusText('Starting...');
    try {
      const r: any = await agentStart({ providerId, model: model || null, conversationId: null, reasoning, projectPath, prompt: text, mode });
      setSessionId(r.sessionId);
    } catch (e: any) {
      setBusy(false);
      setStatusText(e?.message || String(e));
      setLog((l) => [...l, { role: 'status', text: e?.message || String(e) }]);
    }
  };

  const stop = async () => { if (sessionId) await agentCancel(sessionId).catch(() => {}); };
  const undo = async () => {
    try {
      const r: any = await workspaceUndo();
      setStatusText(`Restored ${r.restored}`);
      await refreshDir(currentPath);
      if (selectedFile) await openFile(selectedFile);
    } catch (e: any) {
      setStatusText(e?.message || String(e));
    }
  };

  const startPreview = async () => {
    if (!projectPath) return;
    setStatusText('Starting preview server...');
    try {
      await workspaceRunCommand(projectPath, "if (Get-Command python -ErrorAction SilentlyContinue) { python -m http.server 4173 } elseif (Get-Command py -ErrorAction SilentlyContinue) { py -m http.server 4173 } else { npx --yes serve -l 4173 . }", 120000, true);
    } catch {}
    setPreviewUrl('http://localhost:4173/');
    setPreviewOn(true);
    setStatusText('Preview server requested on http://localhost:4173');
  };

  return (
    <section className="flex h-full min-h-0 flex-1 flex-col overflow-hidden" aria-label="Build">
      <div className="flex items-center gap-2 border-b px-3 py-2" style={{ borderColor: 'var(--border)', background: 'color-mix(in srgb, var(--bg-elevated) 55%, transparent)' }}>
        <div className="min-w-0 flex-1">
          <div className="text-[12px] font-medium" style={{ color: 'var(--text)' }}>{project ? project.name : 'No project selected'}</div>
          <div className="truncate font-mono text-[10.5px]" style={{ color: 'var(--text-faint)' }}>{project?.path || 'Add a local project in Settings > Workspace'}</div>
        </div>
        <select className="field h-8 w-[180px]" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
          <option value="">Select project...</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select className="field h-8 w-[170px]" value={providerId} onChange={(e) => setProviderId(e.target.value)}>
          <option value="">Provider...</option>
          {providers.map((p: any) => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}
        </select>
        <select className="field h-8 w-[180px]" value={model} onChange={(e) => setModel(e.target.value)}>
          <option value="">{model || 'Model...'}</option>
          {models.map((m) => <option key={m.id} value={m.id}>{m.id}</option>)}
        </select>
        <select className="field h-8 w-[120px]" value={mode} onChange={(e) => setMode(e.target.value as any)}>
          <option value="ask">Ask</option>
          <option value="auto-edit">Auto-edit</option>
          <option value="plan">Plan</option>
        </select>
        <button className="btn btn-secondary h-8" onClick={undo}>Undo</button>
        <button className="btn btn-secondary h-8" onClick={startPreview}>Preview</button>
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside className="flex min-h-0 w-[240px] shrink-0 flex-col border-r" style={{ borderColor: 'var(--border)' }}>
          <div className="flex items-center justify-between px-3 py-2">
            <span className="section-label">Files</span>
            <button className="text-[11px]" style={{ color: 'var(--text-faint)' }} onClick={() => refreshDir('.')}>Refresh</button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
            <button className="mb-1 block w-full truncate rounded px-2 py-1 text-left text-[11px]" style={{ color: 'var(--text-muted)' }} onClick={() => refreshDir('.')}>.</button>
            {entries.map((e) => (
              <button key={e.path} className="block w-full truncate rounded px-2 py-1 text-left text-[11px] hover:bg-[var(--bg-hover)]" style={{ color: e.isDir ? 'var(--text)' : 'var(--text-muted)' }}
                onClick={() => e.isDir ? refreshDir(e.path) : openFile(e.path)} title={e.path}>
                {e.isDir ? '▸ ' : '• '}{e.name}
              </button>
            ))}
          </div>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col border-r" style={{ borderColor: 'var(--border)' }}>
          <div className="flex items-center justify-between border-b px-3 py-2" style={{ borderColor: 'var(--border)' }}>
            <div className="min-w-0 truncate font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>{selectedFile || 'No file open'}</div>
            <div className="flex items-center gap-2">
              {dirty && <span className="text-[10px]" style={{ color: 'var(--warning)' }}>Unsaved</span>}
              <button className="btn btn-secondary h-7 px-2" onClick={() => setShowDiff((v)=>!v)} disabled={!selectedFile}>{showDiff ? 'Editor' : 'Diff'}</button>
              <button className="btn btn-secondary h-7 px-2" onClick={saveFile} disabled={!selectedFile || !dirty}>Save</button>
            </div>
          </div>
          <div className="min-h-0 flex-1">
            {showDiff ? (
              <div className="h-full overflow-auto p-3 font-mono text-[11px] leading-[1.6]">
                {simpleDiff(diskContent, fileContent).map((line, i) => (
                  <div key={i} style={{ color: line.kind === 'add' ? 'var(--success, #7ee787)' : line.kind === 'del' ? 'var(--danger, #ff7b72)' : 'var(--text-muted)', whiteSpace: 'pre-wrap' }}>
                    {line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : '  '}{line.text}
                  </div>
                ))}
              </div>
            ) : (
              <Editor
                height="100%"
                defaultLanguage={guessLang(selectedFile)}
                language={guessLang(selectedFile)}
                value={fileContent}
                onChange={(v) => { setFileContent(v ?? ''); setDirty(true); }}
                options={{ minimap: { enabled: false }, fontSize: 12, wordWrap: 'on', automaticLayout: true, scrollBeyondLastLine: false }}
                theme="vs-dark"
              />
            )}
          </div>
          {previewOn && (
            <div className="h-[38%] border-t" style={{ borderColor: 'var(--border)' }}>
              <div className="flex items-center justify-between px-3 py-1.5 text-[11px]" style={{ color: 'var(--text-muted)', borderBottom: '1px solid var(--border)' }}>
                <span>Preview: {previewUrl}</span>
                <div className="flex gap-2"><button onClick={() => setPreviewUrl((u) => u + '')}>Reload</button><button onClick={() => setPreviewOn(false)}>Close</button></div>
              </div>
              <iframe key={previewUrl} title="Preview" src={previewUrl} className="h-[calc(100%-30px)] w-full bg-white" />
            </div>
          )}
        </div>

        <aside className="flex min-h-0 w-[420px] shrink-0 flex-col">
          <div className="border-b px-3 py-2" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center justify-between"><span className="section-label">Agent</span><span className="text-[10.5px]" style={{ color: 'var(--text-faint)' }}>{statusText}</span></div>
          </div>
          <div ref={logRef} className="min-h-0 flex-1 overflow-auto px-3 py-3">
            {log.length === 0 && <p className="m-0 text-[12px]" style={{ color: 'var(--text-faint)' }}>Ask the agent to build something in the selected project.</p>}
            {log.map((m, i) => (
              <div key={i} className="mb-3">
                <div className="mb-1 text-[10px] uppercase tracking-[0.06em]" style={{ color: 'var(--text-faint)' }}>{m.role}</div>
                <div className="whitespace-pre-wrap text-[12px] leading-[1.6]" style={{ color: m.role === 'user' ? 'var(--text)' : 'var(--text-muted)' }}>{m.text}</div>
              </div>
            ))}
            {pendingTool && (
              <div className="rounded-[12px] border p-3" style={{ borderColor: 'var(--warning)', background: 'color-mix(in srgb, var(--warning) 8%, transparent)' }}>
                <div className="mb-1 text-[11px] font-medium" style={{ color: 'var(--text)' }}>Approval required</div>
                <div className="mb-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>{pendingTool.summary}</div>
                <pre className="mb-3 max-h-40 overflow-auto rounded bg-black/10 p-2 text-[10px]">{JSON.stringify(pendingTool.args, null, 2)}</pre>
                <div className="flex gap-2">
                  <button className="btn btn-primary h-8" onClick={() => runTool(pendingTool, true)}>Approve</button>
                  <button className="btn btn-secondary h-8" onClick={() => runTool(pendingTool, false)}>Deny</button>
                </div>
              </div>
            )}
          </div>
          <div className="border-t p-3" style={{ borderColor: 'var(--border)' }}>
            <textarea className="field min-h-[96px] w-full resize-none" value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Describe what to build..." />
            <div className="mt-2 flex items-center justify-between gap-2">
              <span className="text-[10.5px]" style={{ color: 'var(--text-faint)' }}>{busy ? 'Agent running' : 'Ready'}</span>
              {busy ? (
                <button className="btn btn-danger h-8" onClick={stop}>Stop</button>
              ) : (
                <button className="btn btn-primary h-8" onClick={start} disabled={!projectPath || !providerId}>Send</button>
              )}
            </div>
          </div>
        </aside>
      </div>
    </section>
  );
}

function simpleDiff(a: string, b: string) {
  const al = a.split('\n');
  const bl = b.split('\n');
  const out: { kind: 'same'|'add'|'del'; text: string }[] = [];
  const max = Math.max(al.length, bl.length);
  let i=0,j=0;
  while (i < al.length || j < bl.length) {
    if (i < al.length && j < bl.length && al[i] === bl[j]) { out.push({kind:'same', text: al[i] ?? ''}); i++; j++; continue; }
    // lookahead
    let found=false;
    for (let k=1;k<4;k++) {
      if (i+k < al.length && j < bl.length && al[i+k] === bl[j]) { for(let x=0;x<k;x++) out.push({kind:'del', text: al[i+x] ?? ''}); i+=k; found=true; break; }
      if (j+k < bl.length && i < al.length && bl[j+k] === al[i]) { for(let x=0;x<k;x++) out.push({kind:'add', text: bl[j+x] ?? ''}); j+=k; found=true; break; }
    }
    if (found) continue;
    if (i < al.length) { out.push({kind:'del', text: al[i] ?? ''}); i++; }
    if (j < bl.length) { out.push({kind:'add', text: bl[j] ?? ''}); j++; }
    if (out.length > 2000) break;
  }
  return out.slice(0, 2000);
}

function guessLang(path: string | null): string {
  if (!path) return 'plaintext';
  const p = path.toLowerCase();
  if (p.endsWith('.ts') || p.endsWith('.tsx')) return 'typescript';
  if (p.endsWith('.js') || p.endsWith('.jsx')) return 'javascript';
  if (p.endsWith('.json')) return 'json';
  if (p.endsWith('.html')) return 'html';
  if (p.endsWith('.css')) return 'css';
  if (p.endsWith('.md')) return 'markdown';
  if (p.endsWith('.rs')) return 'rust';
  if (p.endsWith('.py')) return 'python';
  return 'plaintext';
}
