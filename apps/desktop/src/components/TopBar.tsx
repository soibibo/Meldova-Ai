import { memo } from 'react';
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

function StatusPill({ status, error }: { status: SidecarStatus | null; error: string | null }) {
  const { label, color, detail } = describeStatus(status, error);
  return (
    <span
      className="hidden h-8 items-center gap-2 rounded-full border px-3 text-[11px] md:inline-flex"
      title={detail}
      style={{
        borderColor: 'var(--border)',
        background: 'color-mix(in srgb, var(--bg-elevated) 80%, transparent)',
        color: 'var(--text-muted)',
      }}
    >
      <span className="glow-dot" style={{ color }} aria-hidden="true" />
      <span className="max-w-[160px] truncate">{label}</span>
    </span>
  );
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
  status,
  statusError,
  themeMode,
  onCycleTheme,
  onOpenPalette,
}: TopBarProps) {
  const ThemeIcon = THEME_ICON[themeMode];
  const RouteIcon = route.icon;
  return (
    <header
      className="flex h-[52px] shrink-0 items-center gap-3 border-b px-5"
      style={{
        borderColor: 'var(--border)',
        background: 'var(--bg)',
      }}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <span
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px]"
          style={{
            color: 'var(--text-muted)',
            background: 'var(--bg-panel)',
            border: '1px solid var(--border)',
          }}
        >
          <RouteIcon size={14} />
        </span>
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="m-0 truncate text-[13px] font-medium tracking-tight" style={{ color: 'var(--text)' }}>
            {route.label}
          </h1>
          {!route.available && (
            <span className="badge" style={{ color: 'var(--text-faint)' }}>
              Phase {route.phase}
            </span>
          )}
          <span className="hidden truncate text-[11px] sm:inline" style={{ color: 'var(--text-faint)' }}>
            {route.hint}
          </span>
        </div>
      </div>

      <div className="flex-1" />

      <button
        type="button"
        onClick={onOpenPalette}
        className={cn(
          'group flex h-8 items-center gap-2 rounded-[8px] border px-2.5 text-[12px] transition-colors',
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
    </header>
  );
});

