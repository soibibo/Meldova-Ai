/**
 * The left rail's categories. Each route is lazy-loaded so the first paint only
 * pays for the shell and the route that is actually open.
 *
 * `status` marks what exists in this phase. Anything not ready shows a precise
 * "not yet" panel rather than a broken screen.
 */
import { lazy, type ComponentType } from 'react';
import {
  ChatIcon,
  BuildIcon,
  TerminalIcon,
  GitIcon,
  ImageIcon,
  VideoIcon,
  MotionIcon,
  PdfIcon,
  ModelsIcon,
  SettingsIcon,
} from '../components/icons';

export type RouteId =
  | 'chat'
  | 'build'
  | 'terminal'
  | 'git'
  | 'image'
  | 'video'
  | 'motion'
  | 'pdf'
  | 'models'
  | 'settings';

export interface RouteDef {
  id: RouteId;
  label: string;
  /** Short description used by the palette and the placeholder panels. */
  hint: string;
  phase: number;
  /** Roadmap phases after the first release start here. */
  available: boolean;
  icon: ComponentType<{ size?: number }>;
  path: string;
  load: ComponentType;
}

export const ROUTES: readonly RouteDef[] = [
  {
    id: 'chat',
    label: 'Chat',
    hint: 'Talk to any model with your own key',
    phase: 1,
    available: false,
    icon: ChatIcon,
    path: 'chat',
    load: lazy(() => import('../routes/ComingSoon')),
  },
  {
    id: 'build',
    label: 'Build',
    hint: 'Agent that writes and runs a web app',
    phase: 2,
    available: false,
    icon: BuildIcon,
    path: 'build',
    load: lazy(() => import('../routes/ComingSoon')),
  },
  {
    id: 'terminal',
    label: 'Terminal',
    hint: 'A real shell inside the project',
    phase: 2,
    available: false,
    icon: TerminalIcon,
    path: 'terminal',
    load: lazy(() => import('../routes/ComingSoon')),
  },
  {
    id: 'git',
    label: 'Git',
    hint: 'File tree, commit, push, statuses',
    phase: 3,
    available: false,
    icon: GitIcon,
    path: 'git',
    load: lazy(() => import('../routes/ComingSoon')),
  },
  {
    id: 'image',
    label: 'Image',
    hint: 'Generate and edit images',
    phase: 5,
    available: false,
    icon: ImageIcon,
    path: 'image',
    load: lazy(() => import('../routes/ComingSoon')),
  },
  {
    id: 'video',
    label: 'Video',
    hint: 'AI video jobs',
    phase: 6,
    available: false,
    icon: VideoIcon,
    path: 'video',
    load: lazy(() => import('../routes/ComingSoon')),
  },
  {
    id: 'motion',
    label: 'Motion',
    hint: 'Motion graphics on the timeline',
    phase: 6,
    available: false,
    icon: MotionIcon,
    path: 'motion',
    load: lazy(() => import('../routes/ComingSoon')),
  },
  {
    id: 'pdf',
    label: 'PDF',
    hint: 'Read, split and rebuild PDFs',
    phase: 5,
    available: false,
    icon: PdfIcon,
    path: 'pdf',
    load: lazy(() => import('../routes/ComingSoon')),
  },
  {
    id: 'models',
    label: 'Models',
    hint: 'Local models on your own hardware',
    phase: 4,
    available: false,
    icon: ModelsIcon,
    path: 'models',
    load: lazy(() => import('../routes/ComingSoon')),
  },
  {
    id: 'settings',
    label: 'Settings',
    hint: 'Providers, keys, appearance, diagnostics',
    phase: 0,
    available: true,
    icon: SettingsIcon,
    path: 'settings',
    load: lazy(() => import('../routes/Settings')),
  },
];

export const DEFAULT_ROUTE: RouteId = 'chat';

export function routeById(id: string | undefined): RouteDef | undefined {
  return ROUTES.find((r) => r.id === id);
}

export const RAIL_GROUPS: readonly { title: string; ids: RouteId[] }[] = [
  { title: 'Create', ids: ['chat', 'build', 'image', 'video', 'motion', 'pdf'] },
  { title: 'Work', ids: ['terminal', 'git', 'models'] },
  { title: 'App', ids: ['settings'] },
];
