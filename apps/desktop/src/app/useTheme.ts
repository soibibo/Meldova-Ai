import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  applyTheme,
  readTheme,
  resolveTheme,
  systemPrefersDark,
  writeTheme,
  type ResolvedTheme,
  type ThemeMode,
} from '../lib/theme';

export interface ThemeController {
  mode: ThemeMode;
  resolved: ResolvedTheme;
  setMode: (mode: ThemeMode) => void;
  cycle: () => void;
}

const ORDER: ThemeMode[] = ['system', 'dark', 'light'];

export function useTheme(): ThemeController {
  const [mode, setModeState] = useState<ThemeMode>(() => readTheme());
  const [prefersDark, setPrefersDark] = useState<boolean>(() => systemPrefersDark());

  // Follow the OS setting live while the mode is "system".
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (event: MediaQueryListEvent) => setPrefersDark(event.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  const resolved = resolveTheme(mode, prefersDark);

  useEffect(() => {
    applyTheme(resolved);
  }, [resolved]);

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    writeTheme(next);
  }, []);

  const cycle = useCallback(() => {
    setModeState((current) => {
      const next = ORDER[(ORDER.indexOf(current) + 1) % ORDER.length] ?? 'system';
      writeTheme(next);
      return next;
    });
  }, []);

  return useMemo(() => ({ mode, resolved, setMode, cycle }), [mode, resolved, setMode, cycle]);
}
