import { Suspense, useCallback, useEffect, useState } from 'react';
import { RAIL_GROUPS, ROUTES, routeById, type RouteDef, type RouteId } from './app/routes';
import { currentRoute, navigate, onRouteChange } from './app/router';
import { RouteContext } from './app/RouteContext';
import { useTheme } from './app/useTheme';
import { useSidecarStatus } from './app/useSidecarStatus';
import { Rail } from './components/Rail';
import { TopBar } from './components/TopBar';
import { CommandPalette, usePaletteHotkey } from './components/CommandPalette';
import { ShellProvider } from './app/ShellContext';

/** Settings is small and always available, so it is bundled rather than split. */
function previewHome(): RouteDef | null {
  const firstAvailable = RAIL_GROUPS.flatMap((g) => g.ids)
    .map((id) => routeById(id))
    .find((r) => r && r.available);
  return firstAvailable ?? null;
}

export function App() {
  const [routeState, setRouteState] = useState(() => currentRoute());
  const [paletteOpen, setPaletteOpen] = useState(false);
  const theme = useTheme();
  const sidecar = useSidecarStatus();

  useEffect(() => onRouteChange(setRouteState), []);

  const go = useCallback((id: RouteId) => {
    navigate(id);
    setRouteState(currentRoute());
  }, []);

  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  usePaletteHotkey(openPalette);

  const route = routeById(routeState.id) ?? previewHome() ?? ROUTES[0]!;
  const Screen = route.load;

  return (
    <div
      className="flex h-full w-full overflow-hidden"
      style={{ background: 'var(--bg)' }}
    >
      <Rail active={route.id} onNavigate={go} />

      <main className="relative flex min-w-0 flex-1 flex-col">
        <TopBar
          route={route}
          status={sidecar.status}
          statusError={sidecar.error}
          themeMode={theme.mode}
          onCycleTheme={theme.cycle}
          onOpenPalette={openPalette}
        />

        {routeState.unknown && (
          <div
            role="status"
            className="mx-4 mt-3 flex items-center gap-2 rounded-[10px] border px-3 py-2 text-[12px]"
            style={{
              borderColor: 'var(--border)',
              color: 'var(--text-muted)',
              background: 'var(--bg-elevated)',
            }}
          >
            <span style={{ color: 'var(--warn)' }}>Unknown route</span>
            <span style={{ color: 'var(--text-faint)' }}>/</span>
            <span>
              No screen named <span className="font-mono text-[11px]">{routeState.unknown}</span>. Showing {route.label}.
            </span>
          </div>
        )}

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <ShellProvider
            value={{
              themeMode: theme.mode,
              setTheme: theme.setMode,
              sidecar: sidecar.status,
              sidecarError: sidecar.error,
              restartSidecar: sidecar.restart,
            }}
          >
            <RouteContext.Provider value={route}>
              <Suspense fallback={<Loading label={route.label} />}>
                <Screen />
              </Suspense>
            </RouteContext.Provider>
          </ShellProvider>
        </div>
      </main>

      <CommandPalette
        open={paletteOpen}
        onClose={closePalette}
        onNavigate={go}
        setTheme={theme.setMode}
        restartSidecar={() => void sidecar.restart()}
      />
    </div>
  );
}

function Loading({ label }: { label: string }) {
  return (
    <div
      role="status"
      className="flex h-full flex-col items-center justify-center gap-4 text-[12.5px] fade-rise"
      style={{ color: 'var(--text-faint)' }}
    >
      <div className="relative flex h-10 w-10 items-center justify-center">
        <span
          className="absolute inset-0 animate-spin rounded-full border-2"
          style={{ borderColor: 'var(--border)', borderTopColor: 'var(--accent)' }}
          aria-hidden="true"
        />
        <span
          className="h-2 w-2 rounded-full"
          style={{ background: 'var(--accent-soft-strong)' }}
          aria-hidden="true"
        />
      </div>
      <div className="flex flex-col items-center gap-1">
        <span style={{ color: 'var(--text-muted)' }}>Loading {label}</span>
        <span className="text-[11px]">Preparing workspace</span>
      </div>
    </div>
  );
}

