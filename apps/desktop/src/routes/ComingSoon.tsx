import { useRoute } from '../app/RouteContext';

/**
 * Honest placeholder: says what this screen will do, which phase delivers it,
 * and what already works, instead of showing an empty pane that looks broken.
 */
export default function ComingSoon() {
  const route = useRoute();
  const Icon = route.icon;
  return (
    <section className="mx-auto flex h-full w-full max-w-[760px] flex-col justify-center px-8 py-10">
      <div
        className="flex flex-col gap-7 rounded-[20px] border p-8 fade-rise"
        style={{
          borderColor: 'var(--border)',
          background: 'linear-gradient(160deg, var(--bg-panel) 0%, var(--bg-elevated) 100%)',
          boxShadow: 'var(--shadow-lg)',
        }}
      >
        <div className="flex items-start justify-between gap-4">
          <div
            className="flex h-14 w-14 shrink-0 items-center justify-center rounded-[16px] border"
            style={{
              borderColor: 'color-mix(in srgb, var(--accent) 18%, var(--border))',
              background: 'linear-gradient(180deg, var(--bg-panel) 0%, var(--bg-elevated) 100%)',
              color: 'var(--accent)',
              boxShadow: 'var(--shadow-sm)',
            }}
          >
            <Icon size={24} />
          </div>
          <span className="badge badge-accent">Phase {route.phase}</span>
        </div>

        <div className="flex flex-col gap-2">
          <p className="section-label m-0">Coming soon</p>
          <h2 className="m-0 text-[28px] font-semibold tracking-tight" style={{ color: 'var(--text)' }}>
            {route.label}
          </h2>
          <p className="m-0 max-w-[52ch] text-[14px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            {route.hint}.
          </p>
        </div>

        <div className="grid gap-4 rounded-[14px] border p-4 sm:grid-cols-2" style={{ borderColor: 'var(--border)', background: 'var(--bg-input)' }}>
          <div className="flex flex-col gap-1.5">
            <span className="section-label">Working now</span>
            <p className="m-0 text-[12.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              App shell, sidecar process lifecycle, SQLite storage, encrypted key storage, and streaming chat with markdown.
            </p>
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="section-label">Next up</span>
            <p className="m-0 text-[12.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              Phase 2: the agent, a real terminal, and the web app builder.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <a href="#/settings" className="btn btn-primary h-9 no-underline">
            Open Settings
          </a>
          <span className="text-[11.5px]" style={{ color: 'var(--text-faint)' }}>
            This screen is a planned module, not a broken route.
          </span>
        </div>
      </div>
    </section>
  );
}

