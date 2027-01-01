import { memo, useEffect, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { RouteDef } from '../app/routes';
import type { SidecarStatus } from '../lib/ipc';
import type { ThemeMode } from '../lib/theme';
import { cn } from '../lib/cn';
import { MonitorIcon, MoonIcon, SearchIcon, SunIcon } from './icons';

interface TopBarProps {
  route: RouteDef;
  status: SidecarStatus | null;
  statusError: string | null;
  themeMode: ThemeMode;
  onCycleTheme: () => void;
  onOpenPalette: () => void;
}

export function describeStatus(
  status: SidecarStatus | null,
  error: string | null,
): { label: string; color: string; detail: string } {
  if (error) {
    return { label: 'Shell disconnected', color: 'var(--danger)', detail: error };
  }
  if (!status) {
    return { label: 'Starting', color: 'var(--warn)', detail: 'Waiting for the shell to report.' };
  }
  const node = status.ready ? `Node ${status.ready.nodeVersion}` : 'Node runtime unknown';
  switch (status.state) {
    case 'ready':
      return {
        label: status.handshaked ? 'Sidecar ready' : 'Sidecar starting',
        color: status.handshaked ? 'var(--ok)' : 'var(--warn)',
        detail: `${node}${status.restarts ? `, restarted ${status.restarts}x` : ''}`,
      };
    case 'restarting':
      return { label: 'Sidecar restarting', color: 'var(--warn)', detail: node };
    case 'offline':
      return { label: 'Sidecar offline', color: 'var(--danger)', detail: status.error ?? 'The sidecar is not running.' };
    case 'stopped':
      return { label: 'Sidecar stopped', color: 'var(--text-faint)', detail: 'Stopped by the user.' };
    case 'starting':
    default:
      return { label: 'Sidecar starting', color: 'var(--warn)', detail: status.error ?? 'Launching the sidecar.' };
  }
}

const THEME_ICON = { system: MonitorIcon, dark: MoonIcon, light: SunIcon } as const;
const THEME_LABEL = { system: 'Theme: follow system', dark: 'Theme: dark', light: 'Theme: light' } as const;

export const TopBar = memo(function TopBar({
  route,
  status: _status,
  statusError: _statusError,
  themeMode,
  onCycleTheme,
  onOpenPalette,
}: TopBarProps) {
  const ThemeIcon = THEME_ICON[themeMode];
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => { if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false); };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey); };
  }, [menuOpen]);

  const menuItems = [
    { label: 'New chat', action: () => { window.location.hash = '#/chat'; window.dispatchEvent(new HashChangeEvent('hashchange')); } },
    { label: 'Settings', action: () => { window.location.hash = '#/settings'; window.dispatchEvent(new HashChangeEvent('hashchange')); } },
    { label: 'Command palette', action: onOpenPalette },
    { label: 'Reload', action: () => window.location.reload() },
  ];

  const appWindow = useRef<ReturnType<typeof getCurrentWindow> | null>(null);
  if (!appWindow.current) { try { appWindow.current = getCurrentWindow(); } catch { appWindow.current = null; } }
  const win = appWindow.current;

  return (
    <header
      data-tauri-drag-region
      onDoubleClick={(e) => {
        const target = e.target as HTMLElement;
        if (target.closest('button, input, select, textarea, a, [role="menu"]')) return;
        void win?.toggleMaximize();
      }}
      className="flex h-[52px] shrink-0 items-center gap-3 border-b px-4 select-none"
      style={{
        borderColor: 'var(--border)',
        background: 'var(--bg)',
      }}
    >
      <div className="relative" ref={menuRef}>
        <button
          type="button"
          aria-label="App menu"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((v) => !v)}
          className="icon-btn"
          style={{ color: 'var(--text-muted)' }}
          title="Menu"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <path d="M4 7h16M4 12h16M4 17h16" />
          </svg>
        </button>

        {menuOpen && (
          <div
            className="absolute left-0 top-full z-40 mt-2 min-w-[180px] overflow-hidden rounded-[12px] border p-1 shadow-lg"
            style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-panel)', boxShadow: 'var(--shadow-lg)' }}
            role="menu"
          >
            <div className="px-3 py-2 text-[13px] font-semibold" style={{ color: 'var(--text)' }}>Meldova</div>
            <div className="my-1 h-px" style={{ background: 'var(--border)' }} />
            {menuItems.map((item) => (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                className="flex w-full items-center rounded-[8px] px-3 py-2 text-left text-[13px] transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-muted)' }}
                onClick={() => { item.action(); setMenuOpen(false); }}
              >
                {item.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="flex min-w-0 items-center gap-2">
        <h1 className="m-0 truncate text-[13px] font-medium tracking-tight" style={{ color: 'var(--text)' }}>
          {route.label}
        </h1>
        {!route.available && (
          <span className="badge" style={{ color: 'var(--text-faint)' }}>
            Phase {route.phase}
          </span>
        )}
        <span className="hidden truncate text-[13px] sm:inline" style={{ color: 'var(--text-faint)' }}>
          {route.hint}
        </span>
      </div>

      <div className="flex-1" />

      <button
        type="button"
        onClick={onOpenPalette}
        className={cn(
          'group flex h-8 items-center gap-2 rounded-[8px] border px-2.5 text-[13px] transition-colors',
          'hover:bg-[var(--bg-hover)]',
        )}
        style={{
          borderColor: 'var(--border)',
          background: 'transparent',
          color: 'var(--text-faint)',
        }}
        aria-label="Open command palette"
        title="Command palette (Ctrl+K)"
      >
        <SearchIcon size={13} />
        <span className="hidden sm:inline">Search</span>
        <kbd className="kbd ml-1 hidden md:inline-flex">Ctrl K</kbd>
      </button>

      <button
        type="button"
        onClick={onCycleTheme}
        title={THEME_LABEL[themeMode]}
        aria-label={THEME_LABEL[themeMode]}
        className="icon-btn"
        style={{ color: 'var(--text-muted)' }}
      >
        <ThemeIcon size={15} />
      </button>

      <div className="ml-1 flex items-center gap-1" data-tauri-drag-region="false">
        <button
          type="button"
          aria-label="Minimize"
          title="Minimize"
          className="icon-btn h-8 w-8"
          style={{ color: 'var(--text-muted)' }}
          onClick={() => { void win?.minimize(); }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M5 12h14" /></svg>
        </button>
        <button
          type="button"
          aria-label="Maximize"
          title="Maximize"
          className="icon-btn h-8 w-8"
          style={{ color: 'var(--text-muted)' }}
          onClick={() => { void win?.toggleMaximize(); }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="1.5" /></svg>
        </button>
        <button
          type="button"
          aria-label="Close"
          title="Close"
          className="icon-btn h-8 w-8 hover:!bg-[var(--danger-soft)] hover:!text-[var(--danger)]"
          style={{ color: 'var(--text-muted)' }}
          onClick={() => { void win?.close(); }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
        </button>
      </div>
    </header>
  );
});

