import { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { ptyCreate, ptyKill, ptyResize, ptyWrite, subscribePty } from '../lib/ipc';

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

const THEME = {
  background: '#0d1117',
  foreground: '#c9d1d9',
  cursor: '#58a6ff',
  cursorAccent: '#0d1117',
  selectionBackground: '#264f78',
  black: '#484f58',
  red: '#ff7b72',
  green: '#3fb950',
  yellow: '#d29922',
  blue: '#58a6ff',
  magenta: '#bc8cff',
  cyan: '#39c5cf',
  white: '#b1bac4',
  brightBlack: '#6e7681',
  brightRed: '#ffa198',
  brightGreen: '#56d364',
  brightYellow: '#e3b341',
  brightBlue: '#79c0ff',
  brightMagenta: '#d2a8ff',
  brightCyan: '#56d4dd',
  brightWhite: '#f0f6fc',
};

export function TerminalPanel() {
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const idRef = useRef<string | null>(null);
  const openedRef = useRef(false);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    subscribePty((event) => {
      if (!idRef.current || event.id !== idRef.current) return;
      const term = termRef.current;
      if (!term) return;
      if (event.type === 'data' && typeof event.data === 'string') term.write(event.data);
      if (event.type === 'exit') term.write(`\r\n\x1b[90m[process exited${event.exitCode != null ? ` with code ${event.exitCode}` : ''}]\x1b[0m\r\n`);
    }).then((u) => { unlisten = u; });
    return () => { if (unlisten) unlisten(); };
  }, []);

  useEffect(() => {
    let disposed = false;
    const start = async () => {
      setError(null);
      try {
        const term = new XTerm({
          cursorBlink: true,
          fontSize: 13,
          lineHeight: 1.35,
          fontFamily: 'Cascadia Code, Consolas, "Courier New", monospace',
          theme: THEME,
          convertEol: false,
          scrollback: 8000,
          allowProposedApi: false,
        });
        const fit = new FitAddon();
        term.loadAddon(fit);
        termRef.current = term;
        fitRef.current = fit;

        const cwd = getActiveProjectPath();
        const id = await ptyCreate({ cols: 120, rows: 30, ...(cwd ? { cwd } : {}) } as any);
        if (disposed) { await ptyKill(id).catch(() => {}); term.dispose(); return; }
        idRef.current = id;

        const el = containerRef.current;
        if (!el) return;
        term.open(el);
        openedRef.current = true;
        term.onData((data) => { const pid = idRef.current; if (pid) void ptyWrite(pid, data).catch(() => {}); });

        const fitNow = () => {
          try {
            const pid = idRef.current;
            if (!pid || !fitRef.current || !termRef.current) return;
            if (el.clientWidth < 40 || el.clientHeight < 40) return;
            fitRef.current.fit();
            void ptyResize(pid, termRef.current.cols || 120, termRef.current.rows || 30).catch(() => {});
          } catch {}
        };

        fitNow();
        term.focus();
        requestAnimationFrame(fitNow);
        window.setTimeout(fitNow, 60);
        window.setTimeout(fitNow, 180);
      } catch (e: any) {
        setError(e?.message || String(e));
      }
    };
    void start();

    return () => {
      disposed = true;
      const id = idRef.current;
      idRef.current = null;
      try { termRef.current?.dispose(); } catch {}
      termRef.current = null;
      fitRef.current = null;
      if (id) void ptyKill(id).catch(() => {});
    };
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const fitNow = () => {
      try {
        const id = idRef.current;
        const fit = fitRef.current;
        const term = termRef.current;
        if (!id || !fit || !term) return;
        if (el.clientWidth < 40 || el.clientHeight < 40) return;
        fit.fit();
        void ptyResize(id, term.cols || 120, term.rows || 30).catch(() => {});
      } catch {}
    };
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => fitNow()) : null;
    ro?.observe(el);
    window.addEventListener('resize', fitNow);
    return () => { ro?.disconnect(); window.removeEventListener('resize', fitNow); };
  }, []);

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden" style={{ background: '#0d1117' }}>
      {error && <div className="px-3 py-2 text-[11px]" style={{ color: '#ff8a8a', background: '#2a1212', borderBottom: '1px solid #402020' }}>{error}</div>}
      <div className="min-h-0 min-w-0 flex-1 p-2">
        <div
          ref={containerRef}
          className="h-full w-full min-h-0 min-w-0"
          onMouseDown={() => termRef.current?.focus()}
        />
      </div>
    </div>
  );
}
