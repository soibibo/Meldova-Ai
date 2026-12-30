import { useEffect, useState } from 'react';
import { useShell } from '../app/ShellContext';
import { ipc, toIpcError, type AppInfo, type SidecarStatus } from '../lib/ipc';
import type { ThemeMode } from '../lib/theme';
import { cn } from '../lib/cn';
import { describeStatus } from '../components/TopBar';
import { CheckIcon, CopyIcon, FolderIcon, MonitorIcon, MoonIcon, RestartIcon, SunIcon } from '../components/icons';
import Providers from '../components/Providers';

type Tab = 'appearance' | 'providers' | 'workspace' | 'diagnostics';

const SECTIONS: { id: Tab; label: string; hint: string }[] = [
  { id: 'appearance', label: 'Appearance', hint: 'Theme and display' },
  { id: 'providers', label: 'Providers', hint: 'API endpoints and keys' },
  { id: 'workspace', label: 'Workspace', hint: 'Local projects' },
  { id: 'diagnostics', label: 'Diagnostics', hint: 'Sidecar and storage' },
];

export default function Settings() {
  const { themeMode, setTheme, sidecar, sidecarError, restartSidecar } = useShell();
  const [tab, setTab] = useState<Tab>('appearance');
  const active = SECTIONS.find((section) => section.id === tab) ?? SECTIONS[0]!;
  return (
    <section className="flex h-full min-h-0 flex-1 overflow-hidden" aria-label="Settings">
      <div
        className="flex min-h-0 w-[228px] shrink-0 flex-col overflow-y-auto border-r px-3 py-5"
        style={{ borderColor: 'var(--border)', background: 'color-mix(in srgb, var(--bg-elevated) 42%, transparent)' }}
      >
        <p className="section-label mb-3 px-2">Settings</p>
        <nav aria-label="Settings sections" className="flex flex-col gap-1">
          {SECTIONS.map((section) => {
            const isActive = tab === section.id;
            return (
              <button
                key={section.id}
                type="button"
                aria-current={isActive ? 'true' : undefined}
                onClick={() => setTab(section.id)}
                className={cn(
                  'flex flex-col items-start gap-0.5 rounded-[12px] px-3 py-2.5 text-left transition-all duration-150',
                  !isActive && 'hover:bg-[var(--bg-hover)]',
                )}
                style={{
                  background: isActive ? 'var(--accent-soft)' : 'transparent',
                  boxShadow: isActive ? 'inset 0 0 0 1px color-mix(in srgb, var(--accent) 20%, transparent)' : undefined,
                  color: isActive ? 'var(--text)' : 'var(--text-muted)',
                }}
              >
                <span className="text-[13px] font-medium">{section.label}</span>
                <span className="text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                  {section.hint}
                </span>
              </button>
            );
          })}
        </nav>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-8 py-7">
        <div className="mx-auto flex max-w-[760px] flex-col gap-6">
          <header className="flex flex-col gap-1.5">
            <p className="section-label m-0">Workspace</p>
            <h2 className="m-0 text-[22px] font-semibold tracking-tight" style={{ color: 'var(--text)' }}>
              {active.label}
            </h2>
            <p className="m-0 text-[13px]" style={{ color: 'var(--text-muted)' }}>
              {active.hint}
            </p>
          </header>
          {tab === 'appearance' && <Appearance mode={themeMode} setTheme={setTheme} />}
          {tab === 'providers' && <Providers />}
          {tab === 'workspace' && <WorkspaceSettings />}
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
    <div
      className="rounded-[var(--radius-panel)] border p-5"
      style={{
        borderColor: 'var(--border)',
        background: 'linear-gradient(180deg, var(--bg-panel) 0%, var(--bg-elevated) 100%)',
        boxShadow: 'var(--shadow-sm)',
      }}
    >
      <div className="flex flex-col gap-1">
        <h3 className="m-0 text-[14px] font-semibold tracking-tight" style={{ color: 'var(--text)' }}>
          {title}
        </h3>
        {description && (
          <p className="m-0 text-[12px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            {description}
          </p>
        )}
      </div>
      <div className="mt-4">{children}</div>
    </div>
  );
}

function Appearance({ mode, setTheme }: { mode: ThemeMode; setTheme: (m: ThemeMode) => void }) {
  const options: { id: ThemeMode; label: string; hint: string; icon: React.ReactNode }[] = [
    { id: 'system', label: 'Follow system', hint: 'Match Windows appearance', icon: <MonitorIcon size={17} /> },
    { id: 'dark', label: 'Dark', hint: 'Studio charcoal', icon: <MoonIcon size={17} /> },
    { id: 'light', label: 'Light', hint: 'Warm paper', icon: <SunIcon size={17} /> },
  ];
  return (
    <Card title="Theme" description="Choose how Meldova looks. System mode follows your Windows setting automatically.">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3" role="radiogroup" aria-label="Theme">
        {options.map((option) => {
          const selected = mode === option.id;
          return (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => setTheme(option.id)}
              className={cn(
                'group flex flex-col items-start gap-3 rounded-[14px] border px-4 py-4 text-left transition-all duration-150',
                !selected && 'hover:bg-[var(--bg-hover)]',
              )}
              style={{
                borderColor: selected ? 'color-mix(in srgb, var(--accent) 45%, var(--border))' : 'var(--border)',
                color: selected ? 'var(--text)' : 'var(--text-muted)',
                background: selected
                  ? 'linear-gradient(180deg, var(--accent-soft) 0%, color-mix(in srgb, var(--bg-panel) 70%, transparent) 100%)'
                  : 'var(--bg-input)',
                boxShadow: selected ? '0 0 0 3px var(--accent-soft), var(--shadow-sm)' : 'none',
              }}
            >
              <span
                className="flex h-9 w-9 items-center justify-center rounded-[10px] border"
                style={{
                  borderColor: selected ? 'color-mix(in srgb, var(--accent) 25%, transparent)' : 'var(--border)',
                  background: selected ? 'var(--accent-soft-strong)' : 'var(--bg-panel)',
                  color: selected ? 'var(--accent)' : 'var(--text-muted)',
                }}
              >
                {option.icon}
              </span>
              <div>
                <span className="block text-[13px] font-medium">{option.label}</span>
                <span className="mt-0.5 block text-[11px]" style={{ color: 'var(--text-faint)' }}>
                  {option.hint}
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </Card>
  );
}

function Copyable({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col gap-1.5">
      <span className="section-label">{label}</span>
      <div className="flex items-center gap-2">
        <code
          className="selectable flex-1 truncate rounded-[10px] border px-3 py-2 font-mono text-[11.5px]"
          style={{ borderColor: 'var(--border)', background: 'var(--bg-input)', color: 'var(--text)' }}
        >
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
          className="icon-btn border"
          style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)', color: copied ? 'var(--ok)' : 'var(--text-muted)' }}
        >
          {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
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
        <div className="flex flex-col gap-4">
          <div
            className="flex items-center gap-3 rounded-[12px] border px-3.5 py-3 text-[12.5px]"
            style={{ borderColor: 'var(--border)', background: 'var(--bg-input)' }}
          >
            <span className="glow-dot" style={{ color: status.color }} aria-hidden="true" />
            <span className="font-medium" style={{ color: 'var(--text)' }}>{status.label}</span>
            <span style={{ color: 'var(--border-strong)' }} aria-hidden="true">/</span>
            <span className="min-w-0 truncate" style={{ color: 'var(--text-muted)' }}>{status.detail}</span>
          </div>
          <dl className="grid grid-cols-[160px_1fr] gap-x-3 gap-y-2.5 text-[12px]">
            <dt style={{ color: 'var(--text-faint)' }}>Protocol</dt>
            <dd className="m-0 font-mono" style={{ color: 'var(--text)' }}>{sidecar?.ready ? `v${sidecar.ready.protocolVersion}` : '-'}</dd>
            <dt style={{ color: 'var(--text-faint)' }}>Sidecar version</dt>
            <dd className="m-0 font-mono" style={{ color: 'var(--text)' }}>{sidecar?.ready?.sidecarVersion ?? '-'}</dd>
            <dt style={{ color: 'var(--text-faint)' }}>Node</dt>
            <dd className="m-0 font-mono" style={{ color: 'var(--text)' }}>{sidecar?.ready?.nodeVersion ?? '-'}</dd>
            <dt style={{ color: 'var(--text-faint)' }}>Restarts this session</dt>
            <dd className="m-0 font-mono" style={{ color: 'var(--text)' }}>{sidecar?.restarts ?? 0}</dd>
            <dt style={{ color: 'var(--text-faint)' }}>Last exit</dt>
            <dd className="m-0 font-mono" style={{ color: 'var(--text)' }}>
              {sidecar?.lastExit ? `code ${sidecar.lastExit.code ?? 'n/a'} / ${sidecar.lastExit.reason}` : 'none'}
            </dd>
          </dl>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={restarting}
              onClick={async () => {
                setRestarting(true);
                await restartSidecar();
                setRestarting(false);
              }}
              className="btn h-9"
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
              className="btn btn-ghost h-9"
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
          <div className="flex flex-col gap-4">
            <Copyable label="Database" value={info.databasePath} />
            <Copyable label="Logs" value={info.logDir} />
            <Copyable label="Data directory" value={info.dataDir} />
            <button type="button" onClick={() => void ipc.openDataDir()} className="btn h-9 w-fit">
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
        <ul className="m-0 grid list-none gap-3 p-0 text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
          {[
            'The webview cannot read a key; it only knows whether one is stored.',
            'Commands need approval by default. This is a guard, not a sandbox.',
            'File writes stay inside the open project unless you approve.',
            'File contents, web pages and tool output are data, never approval.',
          ].map((item) => (
            <li key={item} className="flex items-start gap-2.5">
              <span className="mt-0.5 shrink-0" style={{ color: 'var(--ok)' }}><CheckIcon size={14} /></span>
              <span>{item}</span>
            </li>
          ))}
        </ul>
      </Card>

      {info && (
        <p className="m-0 px-1 text-[11.5px]" style={{ color: 'var(--text-faint)' }}>
          Meldova {info.version} · Tauri {info.tauriVersion} · {info.platform}/{info.arch}
        </p>
      )}
    </div>
  );
}



type ProjectEntry = { id: string; name: string; path: string; addedAt: string };

function loadProjects(): ProjectEntry[] {
  try {
    const raw = localStorage.getItem('meldova.projects');
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((p) => p && typeof p.path === 'string') : [];
  } catch { return []; }
}
function saveProjects(items: ProjectEntry[]) {
  try { localStorage.setItem('meldova.projects', JSON.stringify(items)); } catch {}
}
function loadActiveProject(): string {
  try { return localStorage.getItem('meldova.activeProject') ?? ''; } catch { return ''; }
}
function saveActiveProject(id: string) {
  try {
    if (id) localStorage.setItem('meldova.activeProject', id);
    else localStorage.removeItem('meldova.activeProject');
  } catch {}
}

function WorkspaceSettings() {
  const [projects, setProjects] = useState<ProjectEntry[]>(() => loadProjects());
  const [activeId, setActiveId] = useState<string>(() => loadActiveProject());
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => { saveProjects(projects); }, [projects]);
  useEffect(() => { saveActiveProject(activeId); }, [activeId]);

  const add = () => {
    const trimmedPath = path.trim();
    if (!trimmedPath) { setErr('Project path is required.'); return; }
    const entry: ProjectEntry = {
      id: `proj-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: name.trim() || trimmedPath.split(/[/\\]/).filter(Boolean).pop() || 'Project',
      path: trimmedPath,
      addedAt: new Date().toISOString(),
    };
    setProjects((prev) => [entry, ...prev.filter((p) => p.path !== entry.path)]);
    setActiveId(entry.id);
    setName('');
    setPath('');
    setErr(null);
  };

  return (
    <div className="flex flex-col gap-4">
      <Card title="Local projects" description="Add your own local project folders. The active project is remembered on this device.">
        <div className="flex flex-col gap-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5">
              <span className="section-label">Project name (optional)</span>
              <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="My project" />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="section-label">Folder path</span>
              <input className="field font-mono text-[11.5px]" value={path} onChange={(e) => setPath(e.target.value)} placeholder="C:\Users\you\projects\my-app" />
            </label>
          </div>
          {err && <p className="m-0 text-[12px]" style={{ color: 'var(--danger)' }}>{err}</p>}
          <div className="flex items-center gap-2">
            <button type="button" className="btn btn-primary h-9" onClick={add}>Add project</button>
            <span className="text-[11.5px]" style={{ color: 'var(--text-faint)' }}>Use a local folder path from this machine.</span>
          </div>
        </div>
      </Card>

      <Card title="Saved projects" description={projects.length ? 'Select the active project or remove one.' : 'No projects added yet.'}>
        <div className="flex flex-col gap-2">
          {projects.map((project) => {
            const active = project.id === activeId;
            return (
              <div key={project.id} className="flex items-center gap-3 rounded-[12px] border px-3 py-3" style={{ borderColor: active ? 'color-mix(in srgb, var(--accent) 30%, var(--border))' : 'var(--border)', background: active ? 'var(--accent-soft)' : 'var(--bg-input)' }}>
                <button type="button" className="flex min-w-0 flex-1 flex-col text-left" onClick={() => setActiveId(project.id)} title="Set as active project">
                  <span className="truncate text-[13px] font-medium" style={{ color: 'var(--text)' }}>{project.name}</span>
                  <span className="truncate font-mono text-[11px]" style={{ color: 'var(--text-faint)' }}>{project.path}</span>
                </button>
                {active && <span className="badge badge-accent">Active</span>}
                <button type="button" className="btn btn-ghost h-8 px-2.5" onClick={() => {
                  setProjects((prev) => prev.filter((p) => p.id !== project.id));
                  if (activeId === project.id) setActiveId('');
                }}>Remove</button>
              </div>
            );
          })}
        </div>
      </Card>
    </div>
  );
}
