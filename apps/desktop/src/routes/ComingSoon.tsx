import { useRoute } from '../app/RouteContext';

/**
 * Honest placeholder: says what this screen will do, which phase delivers it,
 * and what already works, instead of showing an empty pane that looks broken.
 */
export default function ComingSoon() {
  const route = useRoute();
  const Icon = route.icon;
  return (
    <section className="mx-auto flex h-full w-full max-w-[720px] flex-col justify-center px-8">
      <div className="flex flex-col gap-5">
        <div
          className="flex h-12 w-12 items-center justify-center rounded-[12px] border"
          style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)', color: 'var(--accent)' }}
        >
          <Icon size={22} />
        </div>
        <div>
          <p className="mb-1 text-[11px] font-semibold uppercase tracking-[0.12em]" style={{ color: 'var(--text-faint)' }}>
            Phase {route.phase}
          </p>
          <h2 className="m-0 text-[20px] font-semibold tracking-tight">{route.label}</h2>
          <p className="mt-1.5 max-w-[46ch] text-[13.5px]" style={{ color: 'var(--text-muted)' }}>
            {route.hint}.
          </p>
        </div>

        <dl className="grid grid-cols-[140px_1fr] gap-y-2 text-[12.5px]">
          <dt style={{ color: 'var(--text-faint)' }}>Working now</dt>
          <dd className="m-0" style={{ color: 'var(--text-muted)' }}>
            App shell, sidecar process lifecycle, SQLite storage, encrypted key storage, and streaming chat
            with markdown.
          </dd>
          <dt style={{ color: 'var(--text-faint)' }}>Next up</dt>
          <dd className="m-0" style={{ color: 'var(--text-muted)' }}>
            Phase 2: the agent, a real terminal, and the web app builder.
          </dd>
        </dl>

        <a
          href="#/settings"
          className="w-fit rounded-md border px-3 py-1.5 text-[12.5px] no-underline hover:bg-[var(--bg-hover)]"
          style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
        >
          Open Settings
        </a>
      </div>
    </section>
  );
}
