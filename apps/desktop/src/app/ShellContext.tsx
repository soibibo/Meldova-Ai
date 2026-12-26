import { createContext, useContext } from 'react';
import type { SidecarStatus } from '../lib/ipc';
import type { ThemeMode } from '../lib/theme';

/**
 * App-wide shell state that screens may read.
 *
 * Screens are route components with no props (the router renders them
 * generically), so anything shared - theme, sidecar health - arrives here.
 */
export interface ShellContextValue {
  themeMode: ThemeMode;
  setTheme: (mode: ThemeMode) => void;
  sidecar: SidecarStatus | null;
  sidecarError: string | null;
  restartSidecar: () => Promise<void>;
}

const ShellContext = createContext<ShellContextValue | null>(null);

export const ShellProvider = ShellContext.Provider;

export function useShell(): ShellContextValue {
  const value = useContext(ShellContext);
  if (!value) throw new Error('useShell must be used inside the app shell');
  return value;
}
