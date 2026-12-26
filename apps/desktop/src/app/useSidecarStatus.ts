import { useCallback, useEffect, useRef, useState } from 'react';
import { ipc, toIpcError, type SidecarStatus } from '../lib/ipc';

const POLL_MS = 4000;

export interface SidecarController {
  status: SidecarStatus | null;
  error: string | null;
  refreshing: boolean;
  restart: () => Promise<void>;
  refresh: () => Promise<void>;
}

/**
 * Polls the shell for sidecar health. The shell owns the process lifecycle, so
 * polling a cheap local command is simpler and more robust than an event bridge
 * that has to survive webview reloads.
 */
export function useSidecarStatus(): SidecarController {
  const [status, setStatus] = useState<SidecarStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useRef(true);
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setRefreshing(true);
    try {
      const next = await ipc.sidecarStatus();
      if (!mounted.current) return;
      setStatus(next);
      setError(null);
    } catch (err) {
      if (!mounted.current) return;
      setError(toIpcError(err).message);
    } finally {
      inFlight.current = false;
      if (mounted.current) setRefreshing(false);
    }
  }, []);

  const restart = useCallback(async () => {
    setRefreshing(true);
    try {
      const next = await ipc.sidecarRestart();
      if (!mounted.current) return;
      setStatus(next);
      setError(null);
    } catch (err) {
      if (mounted.current) setError(toIpcError(err).message);
    } finally {
      if (mounted.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, [refresh]);

  return { status, error, refreshing, restart, refresh };
}
