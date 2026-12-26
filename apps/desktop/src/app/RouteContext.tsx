import { createContext, useContext } from 'react';
import type { RouteDef } from './routes';

/** The route definition of the screen being rendered. Screens read from this. */
export const RouteContext = createContext<RouteDef | null>(null);

export function useRoute(): RouteDef {
  const route = useContext(RouteContext);
  if (!route) throw new Error('useRoute must be used inside a route');
  return route;
}
