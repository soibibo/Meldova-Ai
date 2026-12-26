import { memo } from 'react';
import { RAIL_GROUPS, ROUTES, type RouteId } from '../app/routes';
import { routeHref } from '../app/router';
import { cn } from '../lib/cn';

interface RailProps {
  active: RouteId;
  onNavigate: (id: RouteId) => void;
}

const byId = new Map(ROUTES.map((r) => [r.id, r]));

/**
 * The left rail: grouped categories, one icon each, label on hover via title.
 * Kept deliberately quiet so content in the main pane carries the colour.
 */
export const Rail = memo(function Rail({ active, onNavigate }: RailProps) {
  return (
    <nav
      aria-label="Main navigation"
      className="flex w-[68px] shrink-0 flex-col items-center gap-1 border-r py-3"
      style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
    >
      <div
        className="mb-3 flex h-9 w-9 items-center justify-center rounded-[10px] text-[15px] font-semibold tracking-tight"
        style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
        aria-label="Meldova"
      >
        M
      </div>

      {RAIL_GROUPS.map((group) => (
        <div key={group.title} className="flex w-full flex-col items-center gap-1">
          <span
            className="mt-2 mb-1 text-[9px] font-semibold uppercase tracking-[0.12em]"
            style={{ color: 'var(--text-faint)' }}
          >
            {group.title}
          </span>
          {group.ids.map((id) => {
            const route = byId.get(id);
            if (!route) return null;
            const Icon = route.icon;
            const isActive = active === id;
            return (
              <a
                key={id}
                href={routeHref(id)}
                aria-current={isActive ? 'page' : undefined}
                title={route.available ? route.label : `${route.label} - coming in phase ${route.phase}`}
                onClick={(event) => {
                  event.preventDefault();
                  onNavigate(id);
                }}
                className={cn(
                  'group relative flex h-10 w-[52px] flex-col items-center justify-center gap-0.5 rounded-[9px] no-underline transition-colors',
                  'focus-visible:outline-offset-[-2px]',
                )}
                style={{
                  background: isActive ? 'var(--bg-active)' : 'transparent',
                  color: isActive ? 'var(--accent)' : 'var(--text-muted)',
                }}
                onMouseEnter={(e) => {
                  if (!isActive) e.currentTarget.style.background = 'var(--bg-hover)';
                }}
                onMouseLeave={(e) => {
                  if (!isActive) e.currentTarget.style.background = 'transparent';
                }}
              >
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute left-[-8px] top-1/2 h-5 w-[2px] -translate-y-1/2 rounded-full"
                    style={{ background: 'var(--accent)' }}
                  />
                )}
                <Icon size={18} />
                <span className="text-[9.5px] font-medium leading-none">{route.label}</span>
                {!route.available && (
                  <span
                    aria-hidden="true"
                    className="absolute right-[9px] top-[7px] h-[4px] w-[4px] rounded-full"
                    style={{ background: 'var(--text-faint)' }}
                  />
                )}
              </a>
            );
          })}
        </div>
      ))}
    </nav>
  );
});
