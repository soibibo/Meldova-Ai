/**
 * Hash-based routing: no server, no history API surprises inside a Tauri
 * webview, and a route survives a webview reload.
 */
import { DEFAULT_ROUTE, routeById, type RouteId } from './routes';

export function parseRoute(hash: string): { id: RouteId; unknown: string | null } {
  const raw = hash.replace(/^#\/?/, '').replace(/\/+$/, '');
  if (!raw) return { id: DEFAULT_ROUTE, unknown: null };
  const def = routeById(raw);
  return def ? { id: def.id, unknown: null } : { id: DEFAULT_ROUTE, unknown: raw };
}

export function routeHref(id: RouteId): string {
  return `#/${id}`;
}

export function currentRoute(): { id: RouteId; unknown: string | null } {
  return parseRoute(typeof window === 'undefined' ? '' : window.location.hash);
}

export function navigate(id: RouteId): void {
  if (typeof window === 'undefined') return;
  const next = routeHref(id);
  if (window.location.hash !== next) window.location.hash = next;
}

/** Returns an unsubscribe function. */
export function onRouteChange(listener: (route: ReturnType<typeof parseRoute>) => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const handler = () => listener(currentRoute());
  window.addEventListener('hashchange', handler);
  return () => window.removeEventListener('hashchange', handler);
}
