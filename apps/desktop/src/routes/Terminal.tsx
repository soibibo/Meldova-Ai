import { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { ptyCreate, ptyKill, ptyResize, ptyWrite, subscribePty, ipc } from '../lib/ipc';

type Tab = { id: string; title: string; term: XTerm; fit: FitAddon };

export default function Terminal() {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState<string | null>(null);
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
    const term = new XTerm({ cursorBlink: true, fontSize: 12, fontFamily: 'var(--font-mono), monospace', theme: { background: '#0b0d10' } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const id = await ptyCreate({ cols: 120, rows: 30 });
    const tab: Tab = { id, title: `Shell ${tabsRef.current.length + 1}`, term, fit };
    setTabs((prev) => [...prev, tab]);
    setActive(id);
    // mount after render
    setTimeout(() => {
      const el = document.getElementById(`term-${id}`);
      if (el) {
        term.open(el);
        fit.fit();
        ptyResize(id, term.cols, term.rows).catch(() => {});
        term.onData((data) => { ptyWrite(id, data).catch(() => {}); });
      }
    }, 0);
  };

  useEffect(() => { if (tabs.length === 0) void makeTab(); }, []);

  useEffect(() => {
    const onResize = () => {
      const tab = tabsRef.current.find((t) => t.id === active);
      if (!tab) return;
      try { tab.fit.fit(); ptyResize(tab.id, tab.term.cols, tab.term.rows).catch(() => {}); } catch {}
    };
    window.addEventListener('resize', onResize);
    onResize();
    return () => window.removeEventListener('resize', onResize);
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
      <div className="min-h-0 flex-1 bg-[#0b0d10] p-2">
        {tabs.map((tab) => (
          <div key={tab.id} id={`term-${tab.id}`} className={active === tab.id ? 'h-full w-full' : 'hidden h-full w-full'} />
        ))}
        {tabs.length === 0 && <div className="p-4 text-[13px]" style={{ color: 'var(--text-faint)' }}>No terminal.</div>}
      </div>
    </section>
  );
}
