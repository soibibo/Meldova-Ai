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
      className="flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px]"
      title={detail}
      style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
    >
      <span className="h-[6px] w-[6px] rounded-full" style={{ background: color }} aria-hidden="true" />
      {label}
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
  return (
    <header
      className="flex h-12 shrink-0 items-center gap-3 border-b px-4"
      style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
    >
      <div className="flex items-baseline gap-2">
        <h1 className="m-0 text-[14px] font-semibold tracking-tight" style={{ color: 'var(--text)' }}>
          {route.label}
        </h1>
        {!route.available && (
          <span className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
            phase {route.phase}
          </span>
        )}
      </div>

      <div className="flex-1" />

      <button
        type="button"
        onClick={onOpenPalette}
        className={cn(
          'flex h-7 items-center gap-2 rounded-md border px-2.5 text-[12px] transition-colors',
          'hover:bg-[var(--bg-hover)]',
        )}
        style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
        aria-label="Open command palette"
      >
        <SearchIcon size={14} />
        <span>Search</span>
        <kbd
          className="rounded border px-1 text-[10px] leading-[16px]"
          style={{ borderColor: 'var(--border)', color: 'var(--text-faint)' }}
        >
          Ctrl K
        </kbd>
      </button>

      <StatusPill status={status} error={statusError} />

      <button
        type="button"
        onClick={onCycleTheme}
        title={THEME_LABEL[themeMode]}
        aria-label={THEME_LABEL[themeMode]}
        className="flex h-7 w-7 items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-hover)]"
        style={{ color: 'var(--text-muted)' }}
      >
        <ThemeIcon size={15} />
      </button>
    </header>
  );
});
