import { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { ptyCreate, ptyKill, ptyResize, ptyWrite, subscribePty, ipc } from '../lib/ipc';

function getActiveProjectPath(): string | undefined {
  try {
    const activeId = localStorage.getItem('meldova.activeProject') || '';
    const projects = JSON.parse(localStorage.getItem('meldova.projects') || '[]');
    const list = Array.isArray(projects) ? projects : [];
    const p = list.find((x: any) => x && x.id === activeId);
    return (p && typeof p.path === 'string' && p.path) ? p.path : undefined;
  } catch {
    return undefined;
  }
}

type Tab = { id: string; title: string; term: XTerm; fit: FitAddon };

export default function Terminal() {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const tabsRef = useRef<Tab[]>([]);
  tabsRef.current = tabs;

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    subscribePty((event) => {
      const tab = tabsRef.current.find((t) => t.id === event.id);
      if (!tab) return;
      if (event.type === 'data' && typeof event.data === 'string') tab.term.write(event.data);
      if (event.type === 'exit') tab.term.write(`\r\n[process exited${event.exitCode != null ? ` with code ${event.exitCode}` : ''}]\r\n`);
    }).then((u) => { unlisten = u; });
    return () => { if (unlisten) unlisten(); };
  }, []);

  const makeTab = async () => {
    setError(null);
    try {
      const term = new XTerm({
        cursorBlink: true,
        fontSize: 13,
        fontFamily: 'Consolas, "Cascadia Mono", "Courier New", monospace',
        theme: { background: '#0b0d10', foreground: '#d6d6d6', cursor: '#d6d6d6' },
        convertEol: true,
        scrollback: 5000,
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      const cwd = getActiveProjectPath();
      const id = await ptyCreate({ cols: 120, rows: 30, ...(cwd ? { cwd } : {}) } as any);
      const tab: Tab = { id, title: `Shell ${tabsRef.current.length + 1}`, term, fit };
      tabsRef.current = [...tabsRef.current, tab];
      setTabs((prev) => [...prev, tab]);
      setActive(id);
      setTimeout(() => {
        const el = document.getElementById(`term-${id}`);
        if (el) {
          term.open(el);
          try { fit.fit(); } catch {}
          void ptyResize(id, term.cols || 120, term.rows || 30).catch(() => {});
          term.onData((data) => { void ptyWrite(id, data).catch(() => {}); });
          term.focus();
          setTimeout(() => { try { fit.fit(); void ptyResize(id, term.cols || 120, term.rows || 30).catch(() => {}); } catch {} }, 80);
        }
      }, 0);
    } catch (e: any) {
      setError(e?.message || String(e));
    }
  };

  useEffect(() => { if (tabs.length === 0) void makeTab(); }, []);

  useEffect(() => {
    const onResize = () => {
      const tab = tabsRef.current.find((t) => t.id === active);
      if (!tab) return;
      try { tab.fit.fit(); ptyResize(tab.id, tab.term.cols, tab.term.rows).catch(() => {}); } catch {}
    };
    window.addEventListener('resize', onResize);
    const timer = window.setTimeout(onResize, 50);
    return () => { window.clearTimeout(timer); window.removeEventListener('resize', onResize); };
  }, [active, tabs.length]);

  const closeTab = async (id: string) => {
    await ptyKill(id).catch(() => {});
    const tab = tabsRef.current.find((t) => t.id === id);
    tab?.term.dispose();
    setTabs((prev) => {
      const next = prev.filter((t) => t.id !== id);
      if (active === id) setActive(next[next.length - 1]?.id ?? null);
      return next;
    });
  };

  return (
    <section className="flex h-full min-h-0 flex-1 flex-col overflow-hidden" aria-label="Terminal">
      <div className="flex items-center gap-2 border-b px-3 py-2" style={{ borderColor: 'var(--border)' }}>
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-auto">
          {tabs.map((tab) => (
            <div key={tab.id} className={`flex items-center gap-1 rounded-md px-2 py-1 text-[12px] ${active === tab.id ? 'bg-[var(--bg-hover)]' : ''}`} style={{ color: 'var(--text-muted)' }}>
              <button onClick={() => setActive(tab.id)}>{tab.title}</button>
              <button onClick={() => void closeTab(tab.id)} className="text-[11px] opacity-70">×</button>
            </div>
          ))}
        </div>
        <button className="btn btn-secondary h-8" onClick={() => { const p = localStorage.getItem('meldova.activeProject'); let cwd: string | null = null; try { const projects = JSON.parse(localStorage.getItem('meldova.projects') || '[]'); cwd = (Array.isArray(projects) ? projects : []).find((x:any)=>x?.id===p)?.path ?? null; } catch {} void ipc.openNativeTerminal(cwd).catch(() => {}); }}>Open native terminal</button>
        <button className="btn btn-secondary h-8" onClick={() => void makeTab()}>New tab</button>
      </div>
      {error && <div className="px-3 py-2 text-[12px]" style={{ color: '#ff8a8a', background: '#2a1212', borderBottom: '1px solid #402020' }}>{error}</div>}
      <div className="min-h-0 flex-1 bg-[#0b0d10] p-2">
        {tabs.map((tab) => (
          <div key={tab.id} className={active === tab.id ? 'h-full w-full' : 'hidden h-full w-full'}>
            <div id={`term-${tab.id}`} className="h-full w-full" />
          </div>
        ))}
        {tabs.length === 0 && <div className="p-4 text-[13px]" style={{ color: 'var(--text-faint)' }}>{error ? 'Terminal failed to start.' : 'Starting terminal...'}</div>}
      </div>
    </section>
  );
}
