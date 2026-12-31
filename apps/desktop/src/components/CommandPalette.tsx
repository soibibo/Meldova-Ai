import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ROUTES, type RouteId } from '../app/routes';
import type { ThemeMode } from '../lib/theme';
import { CloseIcon, KeyIcon, MoonIcon, MonitorIcon, RestartIcon, SearchIcon, SunIcon } from './icons';

export interface PaletteAction {
  id: string;
  label: string;
  hint?: string;
  section: 'Navigate' | 'Appearance' | 'Maintenance';
  keywords?: string;
  icon: ReactNode;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (id: RouteId) => void;
  setTheme: (mode: ThemeMode) => void;
  restartSidecar: () => void;
}

/** Score a label against a query: every query character must appear in order. */
export function fuzzyScore(query: string, text: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = text.toLowerCase();
  if (t.startsWith(q)) return 100;
  const direct = t.indexOf(q);
  if (direct !== -1) return 80 - direct;

  let score = 0;
  let ti = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found === -1) return 0;
    score += found === ti ? 2 : 1;
    ti = found + 1;
  }
  return score;
}

export function buildActions(
  onNavigate: (id: RouteId) => void,
  setTheme: (mode: ThemeMode) => void,
  restartSidecar: () => void,
  close: () => void,
): PaletteAction[] {
  const navigation = ROUTES.map<PaletteAction>((route) => {
    const Icon = route.icon;
    return {
      id: `go:${route.id}`,
      label: route.label,
      hint: route.available ? route.hint : `${route.hint} (phase ${route.phase})`,
      section: 'Navigate',
      keywords: route.hint,
      icon: <Icon size={15} />,
      run: () => {
        onNavigate(route.id);
        close();
      },
    };
  });

  const appearance: PaletteAction[] = [
    { id: 'theme:system', label: 'Theme: follow system', section: 'Appearance', icon: <MonitorIcon size={15} />, run: () => (setTheme('system'), close()) },
    { id: 'theme:dark', label: 'Theme: dark', section: 'Appearance', icon: <MoonIcon size={15} />, run: () => (setTheme('dark'), close()) },
    { id: 'theme:light', label: 'Theme: light', section: 'Appearance', icon: <SunIcon size={15} />, run: () => (setTheme('light'), close()) },
  ];

  const maintenance: PaletteAction[] = [
    {
      id: 'sidecar:restart',
      label: 'Restart sidecar',
      hint: 'Stop the agent process and start a fresh one',
      section: 'Maintenance',
      icon: <RestartIcon size={15} />,
      run: () => {
        restartSidecar();
        close();
      },
    },
    {
      id: 'go:settings',
      label: 'Manage API keys',
      hint: 'Open Settings, Providers',
      section: 'Maintenance',
      keywords: 'provider api key secret',
      icon: <KeyIcon size={15} />,
      run: () => {
        onNavigate('settings');
        close();
      },
    },
  ];

  return [...navigation, ...appearance, ...maintenance];
}

export function rankActions(actions: PaletteAction[], query: string): PaletteAction[] {
  if (!query.trim()) return actions;
  return actions
    .map((action) => ({ action, score: Math.max(fuzzyScore(query, action.label), fuzzyScore(query, `${action.label} ${action.keywords ?? ''}`) - 10) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.action);
}

export function CommandPalette({ open, onClose, onNavigate, setTheme, restartSidecar }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const results = useMemo(
    () => rankActions(buildActions(onNavigate, setTheme, restartSidecar, onClose), query),
    [query, onNavigate, setTheme, restartSidecar, onClose],
  );

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActive(0);
    // Focus after paint so the dialog is mounted.
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  useEffect(() => setActive(0), [query]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActive((i) => Math.min(i + 1, Math.max(results.length - 1, 0)));
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActive((i) => Math.max(i - 1, 0));
      } else if (event.key === 'Enter') {
        event.preventDefault();
        results[active]?.run();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, results, active, onClose]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  if (!open) return null;

  let lastSection: string | null = null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[10vh]"
      style={{ background: 'var(--overlay)', backdropFilter: 'blur(8px)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="w-full max-w-[620px] overflow-hidden rounded-[18px] border fade-rise"
        style={{
          background: 'linear-gradient(180deg, var(--bg-panel) 0%, var(--bg-elevated) 100%)',
          borderColor: 'var(--border-strong)',
          boxShadow: 'var(--shadow-lg)',
        }}
      >
        <div className="flex items-center gap-3 border-b px-4" style={{ borderColor: 'var(--border)' }}>
          <span style={{ color: 'var(--text-faint)' }}>
            <SearchIcon size={16} />
          </span>
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Jump to a screen or run a command..."
            aria-label="Command"
            className="h-[52px] w-full bg-transparent text-[14px] outline-none placeholder:text-[var(--text-faint)]"
            style={{ color: 'var(--text)' }}
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close palette"
            className="icon-btn"
            style={{ color: 'var(--text-faint)' }}
          >
            <CloseIcon size={14} />
          </button>
        </div>

        <div ref={listRef} className="max-h-[52vh] overflow-y-auto p-2" role="listbox" aria-label="Results">
          {results.length === 0 && (
            <div className="px-4 py-10 text-center">
              <p className="m-0 text-[13px] font-medium" style={{ color: 'var(--text-muted)' }}>
                No matching command
              </p>
              <p className="mb-0 mt-1 text-[13px]" style={{ color: 'var(--text-faint)' }}>
                Try a different search term.
              </p>
            </div>
          )}
          {results.map((action, index) => {
            const showSection = action.section !== lastSection;
            lastSection = action.section;
            return (
              <div key={action.id}>
                {showSection && (
                  <div className="section-label px-3 pb-1.5 pt-3">
                    {action.section}
                  </div>
                )}
                <button
                  type="button"
                  role="option"
                  aria-selected={index === active}
                  data-index={index}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => action.run()}
                  className="relative flex w-full items-center gap-3 rounded-[10px] px-3 py-2.5 text-left text-[13px] transition-colors"
                  style={{
                    background: index === active ? 'var(--bg-hover)' : 'transparent',
                    color: 'var(--text)',
                    boxShadow: index === active ? 'inset 0 0 0 1px var(--border)' : undefined,
                  }}
                >
                  {index === active && (
                    <span
                      aria-hidden="true"
                      className="absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-full"
                      style={{ background: 'var(--accent)' }}
                    />
                  )}
                  <span
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px]"
                    style={{
                      color: index === active ? 'var(--accent)' : 'var(--text-muted)',
                      background: index === active ? 'var(--accent-soft)' : 'transparent',
                    }}
                  >
                    {action.icon}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{action.label}</span>
                  {action.hint && (
                    <span className="max-w-[48%] truncate text-[12px]" style={{ color: 'var(--text-faint)' }}>
                      {action.hint}
                    </span>
                  )}
                </button>
              </div>
            );
          })}
        </div>

        <div
          className="flex items-center gap-4 border-t px-4 py-2.5 text-[11.5px]"
          style={{ borderColor: 'var(--border)', background: 'color-mix(in srgb, var(--bg-panel) 80%, transparent)', color: 'var(--text-faint)' }}
        >
          <span className="flex items-center gap-1.5">
            <kbd className="kbd">Enter</kbd> run
          </span>
          <span className="flex items-center gap-1.5">
            <kbd className="kbd">↑</kbd>
            <kbd className="kbd">↓</kbd>
            navigate
          </span>
          <span className="flex items-center gap-1.5">
            <kbd className="kbd">Esc</kbd> close
          </span>
          <span className="ml-auto">{results.length} commands</span>
        </div>
      </div>
    </div>
  );
}

/** Global Ctrl+K / Ctrl+Shift+P binding. */
export function usePaletteHotkey(open: () => void): void {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey;
      if (mod && (event.key.toLowerCase() === 'k' || (event.shiftKey && event.key.toLowerCase() === 'p'))) {
        event.preventDefault();
        open();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open]);
}

