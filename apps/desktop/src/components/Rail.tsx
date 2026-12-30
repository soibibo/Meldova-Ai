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
 * The left rail: grouped categories, one icon each, label beneath.
 * Kept deliberately quiet so content in the main pane carries the colour.
 */
export const Rail = memo(function Rail({ active, onNavigate }: RailProps) {
  return (
    <nav
      aria-label="Main navigation"
      className="relative flex w-[80px] shrink-0 flex-col items-center overflow-y-auto border-r px-2 py-3"
      style={{
        background: 'linear-gradient(180deg, color-mix(in srgb, var(--bg-elevated) 92%, transparent) 0%, var(--bg) 100%)',
        borderColor: 'var(--border)',
      }}
    >
      <div className="mb-4 mt-1 flex flex-col items-center gap-2">
        <div
          className="flex h-10 w-10 items-center justify-center rounded-[12px] text-[15px] font-bold tracking-tight"
          style={{
            background: 'var(--accent-gradient)',
            color: 'var(--accent-contrast)',
            boxShadow: '0 10px 24px rgb(240 162 74 / 0.28), inset 0 1px 0 rgb(255 255 255 / 0.25)',
          }}
          aria-label="Meldova"
          title="Meldova"
        >
          M
        </div>
      </div>

      <div className="flex w-full flex-1 flex-col gap-1">
        {RAIL_GROUPS.map((group, groupIndex) => (
          <div key={group.title} className="flex w-full flex-col items-center">
            {groupIndex > 0 && (
              <div
                className="my-2 h-px w-8"
                style={{ background: 'var(--border)' }}
                aria-hidden="true"
              />
            )}
            <span className="section-label mb-1.5 mt-1 px-1 text-[8px] tracking-[0.16em]">
              {group.title}
            </span>
            <div className="flex w-full flex-col items-center gap-1">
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
                    title={route.available ? route.label : `${route.label} (phase ${route.phase})`}
                    onClick={(event) => {
                      event.preventDefault();
                      onNavigate(id);
                    }}
                    className={cn(
                      'group relative flex h-[52px] w-full flex-col items-center justify-center gap-1 rounded-[12px] no-underline transition-all duration-150',
                      'focus-visible:outline-offset-[-2px]',
                      !route.available && !isActive && 'opacity-50 hover:opacity-90',
                    )}
                    style={{
                      background: isActive ? 'var(--accent-soft)' : 'transparent',
                      color: isActive ? 'var(--accent)' : 'var(--text-muted)',
                      boxShadow: isActive ? 'inset 0 0 0 1px color-mix(in srgb, var(--accent) 22%, transparent)' : undefined,
                    }}
                  >
                    <span
                      className={cn(
                        'flex items-center justify-center transition-transform duration-150',
                        'group-hover:scale-[1.04]',
                      )}
                    >
                      <Icon size={19} />
                    </span>
                    <span className="text-[9.5px] font-medium leading-none tracking-[0.01em]">
                      {route.label}
                    </span>
                    {isActive && (
                      <span
                        aria-hidden="true"
                        className="absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-full"
                        style={{ background: 'var(--accent)', boxShadow: '0 0 12px var(--accent-ring)' }}
                      />
                    )}
                    {!route.available && !isActive && (
                      <span
                        aria-hidden="true"
                        className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full"
                        style={{ background: 'var(--border-strong)' }}
                      />
                    )}
                  </a>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      <div className="mt-3 flex flex-col items-center gap-1 pt-3">
        <div className="h-px w-8" style={{ background: 'var(--border)' }} aria-hidden="true" />
        <span className="mt-2 text-[9px] font-medium tracking-[0.08em]" style={{ color: 'var(--text-faint)' }}>
          v0.1
        </span>
      </div>
    </nav>
  );
});

