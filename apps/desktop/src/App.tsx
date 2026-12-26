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
    <div className="flex h-full w-full overflow-hidden">
      <Rail active={route.id} onNavigate={go} />

      <main className="flex min-w-0 flex-1 flex-col">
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
            className="border-b px-4 py-1.5 text-[12px]"
            style={{ borderColor: 'var(--border)', color: 'var(--text-muted)', background: 'var(--bg-elevated)' }}
          >
            There is no screen called “{routeState.unknown}”, so you are on {route.label}.
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-hidden">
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
    <div role="status" className="flex h-full items-center justify-center text-[12.5px]" style={{ color: 'var(--text-faint)' }}>
      Loading {label}...
    </div>
  );
}
