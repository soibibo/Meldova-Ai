import { useCallback, useEffect, useState } from 'react';
import { useShell } from '../app/ShellContext';
import { ipc, toIpcError, type AppInfo, type SidecarStatus } from '../lib/ipc';
import type { ThemeMode } from '../lib/theme';
import { cn } from '../lib/cn';
import { describeStatus } from '../components/TopBar';
import { AlertIcon, CheckIcon, CopyIcon, FolderIcon, KeyIcon, MonitorIcon, MoonIcon, RestartIcon, SunIcon } from '../components/icons';

type Tab = 'appearance' | 'providers' | 'diagnostics';

const SECTIONS: { id: Tab; label: string }[] = [
  { id: 'appearance', label: 'Appearance' },
  { id: 'providers', label: 'Providers' },
  { id: 'diagnostics', label: 'Diagnostics' },
];

export default function Settings() {
  const { themeMode, setTheme, sidecar, sidecarError, restartSidecar } = useShell();
  const [tab, setTab] = useState<Tab>('appearance');
  return (
    <section className="flex min-h-0 flex-1 overflow-hidden" aria-label="Settings">
      <div className="w-[180px] shrink-0 border-r px-2 py-3" style={{ borderColor: 'var(--border)' }}>
        <nav aria-label="Settings sections" className="flex flex-col gap-0.5">
          {SECTIONS.map((section) => (
            <button
              key={section.id}
              type="button"
              aria-current={tab === section.id ? 'true' : undefined}
              onClick={() => setTab(section.id)}
              className="rounded-md px-2.5 py-1.5 text-left text-[13px]"
              style={{
                background: tab === section.id ? 'var(--bg-active)' : 'transparent',
                color: tab === section.id ? 'var(--text)' : 'var(--text-muted)',
              }}
            >
              {section.label}
            </button>
          ))}
        </nav>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto flex max-w-[640px] flex-col gap-6">
          {tab === 'appearance' && <Appearance mode={themeMode} setTheme={setTheme} />}
          {tab === 'providers' && <Providers />}
          {tab === 'diagnostics' && (
            <Diagnostics sidecar={sidecar} sidecarError={sidecarError} restartSidecar={restartSidecar} />
          )}
        </div>
      </div>
    </section>
  );
}

function Card({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <div className="rounded-[var(--radius-panel)] border p-4" style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)' }}>
      <h3 className="m-0 text-[13px] font-semibold">{title}</h3>
      {description && (
        <p className="mb-0 mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          {description}
        </p>
      )}
      <div className="mt-3">{children}</div>
    </div>
  );
}

function Appearance({ mode, setTheme }: { mode: ThemeMode; setTheme: (m: ThemeMode) => void }) {
  const options: { id: ThemeMode; label: string; icon: React.ReactNode }[] = [
    { id: 'system', label: 'Follow system', icon: <MonitorIcon size={15} /> },
    { id: 'dark', label: 'Dark', icon: <MoonIcon size={15} /> },
    { id: 'light', label: 'Light', icon: <SunIcon size={15} /> },
  ];
  return (
    <Card title="Theme" description="Follow the Windows setting, or pin one.">
      <div className="flex gap-2" role="radiogroup" aria-label="Theme">
        {options.map((option) => (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={mode === option.id}
            onClick={() => setTheme(option.id)}
            className={cn('flex items-center gap-2 rounded-md border px-3 py-1.5 text-[12.5px]')}
            style={{
              borderColor: mode === option.id ? 'var(--accent)' : 'var(--border)',
              color: mode === option.id ? 'var(--text)' : 'var(--text-muted)',
              background: mode === option.id ? 'var(--accent-soft)' : 'transparent',
            }}
          >
            {option.icon}
            {option.label}
          </button>
        ))}
      </div>
    </Card>
  );
}

const PROVIDER_PRESETS = [
  { id: 'openai', label: 'OpenAI' },
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'openrouter', label: 'OpenRouter' },
  { id: 'google', label: 'Google AI Studio' },
  { id: 'groq', label: 'Groq' },
] as const;

function Providers() {
  const [present, setPresent] = useState<Record<string, boolean>>({});
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [storeAvailable, setStoreAvailable] = useState(true);

  const refresh = useCallback(async () => {
    const next: Record<string, boolean> = {};
    for (const provider of PROVIDER_PRESETS) {
      try {
        const status = await ipc.secretStatus({ provider: provider.id });
        next[provider.id] = status.present;
        setStoreAvailable(status.storeAvailable);
      } catch {
        next[provider.id] = false;
      }
    }
    setPresent(next);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const save = async (provider: string) => {
    const value = (draft[provider] ?? '').trim();
    if (!value) return;
    setBusy(provider);
    setNotice(null);
    try {
      const status = await ipc.secretSet({ provider, value });
      // The value is dropped from component state the moment it is stored.
      setDraft((d) => ({ ...d, [provider]: '' }));
      setPresent((p) => ({ ...p, [provider]: status.present }));
      setNotice({ kind: 'ok', text: `Key saved for ${provider}. It stays in Windows Credential Manager.` });
    } catch (err) {
      setNotice({ kind: 'error', text: toIpcError(err).message });
    } finally {
      setBusy(null);
    }
  };

  const remove = async (provider: string) => {
    setBusy(provider);
    setNotice(null);
    try {
      const status = await ipc.secretDelete({ provider });
      setPresent((p) => ({ ...p, [provider]: status.present }));
      setNotice({ kind: 'ok', text: `Key removed for ${provider}.` });
    } catch (err) {
      setNotice({ kind: 'error', text: toIpcError(err).message });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h2 className="m-0 text-[15px] font-semibold">API keys</h2>
        <p className="mb-0 mt-1 max-w-[60ch] text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
          Bring your own key. Keys go straight to Windows Credential Manager; they never reach the page, logs, project
          files or Git. The agent gets a key in memory for a single request only.
        </p>
      </div>

      {!storeAvailable && (
        <div
          className="flex items-start gap-2 rounded-md border p-3 text-[12.5px]"
          style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
          role="alert"
        >
          <AlertIcon size={15} />
          The credential store is unavailable, so keys cannot be saved right now.
        </div>
      )}

      {notice && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-md border p-3 text-[12.5px]"
          style={{
            borderColor: notice.kind === 'ok' ? 'var(--border-strong)' : 'var(--danger)',
            color: notice.kind === 'ok' ? 'var(--text)' : 'var(--danger)',
          }}
        >
          {notice.kind === 'ok' ? <CheckIcon size={15} /> : <AlertIcon size={15} />}
          {notice.text}
        </div>
      )}

      <div className="flex flex-col gap-2">
        {PROVIDER_PRESETS.map((provider) => {
          const saved = present[provider.id] === true;
          return (
            <div
              key={provider.id}
              className="flex items-center gap-3 rounded-[var(--radius-panel)] border px-3 py-2.5"
              style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)' }}
            >
              <KeyIcon size={15} />
              <span className="w-[140px] shrink-0 text-[12.5px] font-medium">{provider.label}</span>
              {saved ? (
                <span className="flex-1 text-[12px]" style={{ color: 'var(--ok)' }}>
                  Key stored
                </span>
              ) : (
                <input
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label={`${provider.label} API key`}
                  placeholder="Paste key to save"
                  value={draft[provider.id] ?? ''}
                  onChange={(event) => setDraft((d) => ({ ...d, [provider.id]: event.target.value }))}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void save(provider.id);
                  }}
                  className="flex-1 rounded-md border bg-transparent px-2 py-1 font-mono text-[12px] outline-none"
                  style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
                />
              )}
              <button
                type="button"
                disabled={busy === provider.id || (saved ? false : !(draft[provider.id] ?? '').trim())}
                onClick={() => (saved ? void remove(provider.id) : void save(provider.id))}
                className="rounded-md border px-2.5 py-1 text-[12px] disabled:opacity-40"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}
              >
                {saved ? 'Remove' : busy === provider.id ? 'Saving...' : 'Save'}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Copyable({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[11px] uppercase tracking-[0.08em]" style={{ color: 'var(--text-faint)' }}>
        {label}
      </span>
      <div className="flex items-center gap-2">
        <code className="selectable flex-1 truncate rounded border px-2 py-1 font-mono text-[11.5px]" style={{ borderColor: 'var(--border)', color: 'var(--text)' }}>
          {value}
        </code>
        <button
          type="button"
          aria-label={`Copy ${label}`}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value);
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            } catch {
              setCopied(false);
            }
          }}
          className="rounded p-1 hover:bg-[var(--bg-hover)]"
          style={{ color: 'var(--text-muted)' }}
        >
          {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
        </button>
      </div>
    </div>
  );
}

function Diagnostics({
  sidecar,
  sidecarError,
  restartSidecar,
}: {
  sidecar: SidecarStatus | null;
  sidecarError: string | null;
  restartSidecar: () => Promise<void>;
}) {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [ping, setPing] = useState<string | null>(null);

  useEffect(() => {
    ipc
      .appInfo()
      .then(setInfo)
      .catch((err) => setInfoError(toIpcError(err).message));
  }, []);

  const status = describeStatus(sidecar, sidecarError);

  return (
    <div className="flex flex-col gap-4">
      <Card title="Sidecar" description="The agent process. It restarts if it dies and never outlives the app.">
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2 text-[12.5px]">
            <span className="h-2 w-2 rounded-full" style={{ background: status.color }} aria-hidden="true" />
            <span>{status.label}</span>
            <span style={{ color: 'var(--text-faint)' }}>·</span>
            <span style={{ color: 'var(--text-muted)' }}>{status.detail}</span>
          </div>
          <dl className="grid grid-cols-[150px_1fr] gap-y-1.5 text-[12px]">
            <dt style={{ color: 'var(--text-faint)' }}>Protocol</dt>
            <dd className="m-0 font-mono">{sidecar?.ready ? `v${sidecar.ready.protocolVersion}` : '-'}</dd>
            <dt style={{ color: 'var(--text-faint)' }}>Sidecar version</dt>
            <dd className="m-0 font-mono">{sidecar?.ready?.sidecarVersion ?? '-'}</dd>
            <dt style={{ color: 'var(--text-faint)' }}>Node</dt>
            <dd className="m-0 font-mono">{sidecar?.ready?.nodeVersion ?? '-'}</dd>
            <dt style={{ color: 'var(--text-faint)' }}>Restarts this session</dt>
            <dd className="m-0 font-mono">{sidecar?.restarts ?? 0}</dd>
            <dt style={{ color: 'var(--text-faint)' }}>Last exit</dt>
            <dd className="m-0 font-mono">
              {sidecar?.lastExit ? `code ${sidecar.lastExit.code ?? 'n/a'} · ${sidecar.lastExit.reason}` : 'none'}
            </dd>
          </dl>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={restarting}
              onClick={async () => {
                setRestarting(true);
                await restartSidecar();
                setRestarting(false);
              }}
              className="flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] disabled:opacity-50"
              style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}
            >
              <RestartIcon size={13} />
              {restarting ? 'Restarting...' : 'Restart sidecar'}
            </button>
            <button
              type="button"
              onClick={async () => {
                try {
                  const result = await ipc.sidecarPing();
                  setPing(`${result.latencyMs} ms round trip`);
                } catch (err) {
                  setPing(toIpcError(err).message);
                }
              }}
              className="rounded-md border px-2.5 py-1 text-[12px]"
              style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
            >
              Test round trip
            </button>
            {ping && (
              <span className="self-center text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                {ping}
              </span>
            )}
          </div>
        </div>
      </Card>

      <Card title="Storage" description="Local files. No provider key is ever written to them.">
        {infoError ? (
          <p className="m-0 text-[12px]" style={{ color: 'var(--danger)' }}>
            {infoError}
          </p>
        ) : info ? (
          <div className="flex flex-col gap-3">
            <Copyable label="Database" value={info.databasePath} />
            <Copyable label="Logs" value={info.logDir} />
            <Copyable label="Data directory" value={info.dataDir} />
            <button
              type="button"
              onClick={() => void ipc.openDataDir()}
              className="flex w-fit items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px]"
              style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
            >
              <FolderIcon size={13} />
              Open data folder
            </button>
          </div>
        ) : (
          <p className="m-0 text-[12px]" style={{ color: 'var(--text-faint)' }}>
            Reading app paths...
          </p>
        )}
      </Card>

      <Card title="Safety">
        <ul className="m-0 grid list-none gap-2 p-0 text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
          <li className="flex gap-2">
            <CheckIcon size={14} /> The webview cannot read a key; it only knows whether one is stored.
          </li>
          <li className="flex gap-2">
            <CheckIcon size={14} /> Commands need approval by default. This is a guard, not a sandbox.
          </li>
          <li className="flex gap-2">
            <CheckIcon size={14} /> File writes stay inside the open project unless you approve.
          </li>
          <li className="flex gap-2">
            <CheckIcon size={14} /> File contents, web pages and tool output are data, never approval.
          </li>
        </ul>
      </Card>

      {info && (
        <p className="m-0 text-[11.5px]" style={{ color: 'var(--text-faint)' }}>
          Meldova {info.version} · Tauri {info.tauriVersion} · {info.platform}/{info.arch}
        </p>
      )}
    </div>
  );
}
