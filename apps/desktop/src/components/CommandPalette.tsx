import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ROUTES, type RouteId } from '../app/routes';
import type { ThemeMode } from '../lib/theme';
import { cn } from '../lib/cn';
import { CloseIcon, KeyIcon, MoonIcon, MonitorIcon, RestartIcon, SunIcon } from './icons';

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
      className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[12vh]"
      style={{ background: 'rgb(0 0 0 / 0.45)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="w-full max-w-[560px] overflow-hidden rounded-[12px] border"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)', boxShadow: 'var(--shadow)' }}
      >
        <div className="flex items-center gap-2 border-b px-3" style={{ borderColor: 'var(--border)' }}>
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Jump to, or run a command..."
            aria-label="Command"
            className="h-11 w-full bg-transparent text-[13.5px] outline-none placeholder:text-[var(--text-faint)]"
            style={{ color: 'var(--text)' }}
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close palette"
            className="rounded p-1 hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-faint)' }}
          >
            <CloseIcon size={14} />
          </button>
        </div>

        <div ref={listRef} className="max-h-[52vh] overflow-y-auto py-1.5" role="listbox" aria-label="Results">
          {results.length === 0 && (
            <p className="px-4 py-6 text-center text-[12.5px]" style={{ color: 'var(--text-faint)' }}>
              No matching command.
            </p>
          )}
          {results.map((action, index) => {
            const showSection = action.section !== lastSection;
            lastSection = action.section;
            return (
              <div key={action.id}>
                {showSection && (
                  <div
                    className="px-4 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-[0.1em]"
                    style={{ color: 'var(--text-faint)' }}
                  >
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
                  className={cn('flex w-full items-center gap-3 px-4 py-2 text-left text-[13px]')}
                  style={{
                    background: index === active ? 'var(--bg-hover)' : 'transparent',
                    color: 'var(--text)',
                  }}
                >
                  <span style={{ color: index === active ? 'var(--accent)' : 'var(--text-muted)' }}>{action.icon}</span>
                  <span className="flex-1">{action.label}</span>
                  {action.hint && (
                    <span className="max-w-[52%] truncate text-[11px]" style={{ color: 'var(--text-faint)' }}>
                      {action.hint}
                    </span>
                  )}
                </button>
              </div>
            );
          })}
        </div>

        <div
          className="flex items-center gap-3 border-t px-4 py-2 text-[10.5px]"
          style={{ borderColor: 'var(--border)', color: 'var(--text-faint)' }}
        >
          <span>Enter to run</span>
          <span>Esc to close</span>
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
