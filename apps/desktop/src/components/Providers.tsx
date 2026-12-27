/**
 * Provider management: connection settings plus key presence.
 *
 * The list comes from the sidecar, so it reflects what the agent will actually
 * use. Keys are sent once to the shell, written to Credential Manager, and
 * dropped from this component's state immediately; the row only ever learns
 * *whether* a key exists.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  PROVIDER_PRESETS,
  ProviderUpsert,
  isInsecureRemote,
  keyIsOptional,
  slugifyProviderId,
  type ProviderConfig,
  type ProviderKind,
} from '@meldova/shared';
import { ipc, toIpcError } from '../lib/ipc';
import { cn } from '../lib/cn';
import { AlertIcon, CheckIcon, KeyIcon, PlusIcon } from './icons';

const KIND_LABEL: Record<ProviderKind, string> = {
  openai: 'OpenAI',
  'openai-compatible': 'OpenAI-compatible',
  anthropic: 'Anthropic',
  google: 'Google',
};

const KIND_NOTE: Record<ProviderKind, string> = {
  openai: 'Official OpenAI API',
  'openai-compatible': 'Any endpoint that speaks the OpenAI chat API',
  anthropic: 'Claude, or a gateway that mirrors the Anthropic API',
  google: 'Gemini via Google AI Studio',
};

interface Draft {
  mode: 'new' | 'edit';
  /** Present when editing an existing provider. */
  originalId: string | null;
  id: string;
  kind: ProviderKind;
  label: string;
  baseUrl: string;
  defaultModel: string;
  key: string;
  enabled: boolean;
  /** Builtin rows cannot be deleted, only disabled. */
  builtin: boolean;
}

const emptyDraft = (): Draft => ({
  mode: 'new',
  originalId: null,
  id: '',
  kind: 'openai-compatible',
  label: '',
  baseUrl: '',
  defaultModel: '',
  key: '',
  enabled: true,
  builtin: false,
});

const draftFrom = (provider: ProviderConfig): Draft => ({
  mode: 'edit',
  originalId: provider.id,
  id: provider.id,
  kind: provider.kind,
  label: provider.label,
  baseUrl: provider.baseUrl ?? '',
  defaultModel: provider.defaultModel ?? '',
  key: '',
  enabled: provider.enabled,
  builtin: provider.builtin,
});

export default function Providers() {
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [showDisabled, setShowDisabled] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const list = await ipc.providerList();
      setProviders(list);
      setError(null);
    } catch (err) {
      setError(toIpcError(err).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const takenIds = useMemo(
    () => providers.map((p) => p.id).filter((id) => id !== draft?.originalId),
    [providers, draft?.originalId],
  );

  const visible = providers.filter((p) => showDisabled || p.enabled);
  const disabledCount = providers.filter((p) => !p.enabled).length;

  const startNew = () => {
    setDraft(emptyDraft());
    setNotice(null);
  };

  const applyPreset = (presetId: string) => {
    const preset = PROVIDER_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setDraft((current) => ({
      ...(current ?? emptyDraft()),
      kind: preset.kind,
      label: preset.label,
      id: slugifyProviderId(preset.id, takenIds),
      baseUrl: preset.baseUrl ?? '',
      defaultModel: preset.model ?? '',
    }));
  };

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setNotice(null);
    try {
      const id = draft.originalId ?? slugifyProviderId(draft.id || draft.label, takenIds);
      const candidate = {
        id,
        kind: draft.kind,
        label: draft.label.trim(),
        baseUrl: draft.baseUrl.trim() ? draft.baseUrl.trim() : null,
        defaultModel: draft.defaultModel.trim() ? draft.defaultModel.trim() : null,
        enabled: draft.enabled,
      };
      const parsed = ProviderUpsert.safeParse(candidate);
      if (!parsed.success) {
        setNotice({ kind: 'error', text: parsed.error.issues[0]?.message ?? 'Check the values above.' });
        return;
      }

      let saved = await ipc.providerSave(parsed.data);
      if (draft.key.trim()) {
        saved = await ipc.providerSetKey({ id, value: draft.key.trim() });
      }
      // Never keep the typed key in memory after it is stored.
      setDraft(null);
      await refresh();
      setNotice({ kind: 'ok', text: `${saved.label} saved. Keys stay in Windows Credential Manager.` });
    } catch (err) {
      setNotice({ kind: 'error', text: toIpcError(err).message });
    } finally {
      setBusy(false);
    }
  };

  const clearKey = async (provider: ProviderConfig) => {
    setBusy(true);
    setNotice(null);
    try {
      await ipc.providerSetKey({ id: provider.id, value: '' });
      await refresh();
      setNotice({ kind: 'ok', text: `Key removed for ${provider.label}.` });
    } catch (err) {
      setNotice({ kind: 'error', text: toIpcError(err).message });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (provider: ProviderConfig) => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await ipc.providerRemove(provider.id);
      await refresh();
      setNotice({
        kind: 'ok',
        text: result.removed
          ? `${provider.label} removed.`
          : `${provider.label} is a built-in preset, so it was disabled instead.`,
      });
    } catch (err) {
      setNotice({ kind: 'error', text: toIpcError(err).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-4">
        <div className="flex-1">
          <h2 className="m-0 text-[15px] font-semibold">Providers</h2>
          <p className="mb-0 mt-1 max-w-[62ch] text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
            Bring your own key, or point Meldova at any endpoint that speaks one of these APIs. Keys go straight to
            Windows Credential Manager: they never reach the page, logs, project files or Git.
          </p>
        </div>
        <button
          type="button"
          onClick={startNew}
          disabled={draft?.mode === 'new'}
          className="flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[12px] disabled:opacity-40"
          style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}
        >
          <PlusIcon size={13} />
          Add provider
        </button>
      </div>

      {error && (
        <div
          className="flex items-start gap-2 rounded-md border p-3 text-[12.5px]"
          style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
          role="alert"
        >
          <AlertIcon size={15} />
          {error}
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

      {draft?.mode === 'new' && <ProviderForm draft={draft} setDraft={setDraft} takenIds={takenIds} busy={busy} onSave={save} onCancel={() => setDraft(null)} isNew />}

      {loading ? (
        <p className="m-0 text-[12.5px]" style={{ color: 'var(--text-faint)' }}>
          Loading providers...
        </p>
      ) : visible.length === 0 ? (
        <p className="m-0 text-[12.5px]" style={{ color: 'var(--text-faint)' }}>
          No providers yet. Add one to start.
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {visible.map((provider) => {
            const isEditing = draft?.mode === 'edit' && draft.originalId === provider.id;
            return (
              <div key={provider.id} className="flex flex-col">
                <div
                  className={cn('flex items-center gap-3 rounded-[var(--radius-panel)] border px-3 py-2.5')}
                  style={{
                    borderColor: isEditing ? 'var(--accent)' : 'var(--border)',
                    borderBottomLeftRadius: isEditing ? 0 : undefined,
                    borderBottomRightRadius: isEditing ? 0 : undefined,
                    background: 'var(--bg-panel)',
                    opacity: provider.enabled ? 1 : 0.6,
                  }}
                >
                  <KeyIcon size={15} />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="flex items-center gap-2 text-[12.5px] font-medium">
                      {provider.label}
                      {provider.builtin && (
                        <span
                          className="rounded border px-1 text-[9.5px] uppercase tracking-[0.06em]"
                          style={{ borderColor: 'var(--border)', color: 'var(--text-faint)' }}
                        >
                          built-in
                        </span>
                      )}
                      {!provider.enabled && (
                        <span className="text-[10px]" style={{ color: 'var(--text-faint)' }}>
                          disabled
                        </span>
                      )}
                    </span>
                    <span className="truncate text-[11px]" style={{ color: 'var(--text-faint)' }}>
                      {KIND_LABEL[provider.kind]}
                      {provider.baseUrl ? ` · ${provider.baseUrl}` : ''}
                      {provider.defaultModel ? ` · ${provider.defaultModel}` : ''}
                    </span>
                  </div>

                  <span
                    className="flex items-center gap-1 text-[11.5px]"
                    style={{ color: provider.hasKey ? 'var(--ok)' : 'var(--text-faint)' }}
                  >
                    {provider.hasKey ? (
                      <>
                        <CheckIcon size={12} /> Key stored
                      </>
                    ) : keyIsOptional(provider.kind, provider.baseUrl) ? (
                      'No key needed'
                    ) : (
                      'No key'
                    )}
                  </span>

                  {provider.hasKey && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void clearKey(provider)}
                      className="rounded-md border px-2 py-0.5 text-[11.5px] disabled:opacity-40"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
                    >
                      Forget key
                    </button>
                  )}
                  <button
                    type="button"
                    aria-expanded={isEditing}
                    onClick={() => {
                      setNotice(null);
                      setDraft(isEditing ? null : draftFrom(provider));
                    }}
                    className="rounded-md border px-2 py-0.5 text-[11.5px]"
                    style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}
                  >
                    {isEditing ? 'Close' : 'Edit'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void remove(provider)}
                    className="rounded-md px-1.5 py-0.5 text-[11.5px] disabled:opacity-40"
                    style={{ color: 'var(--danger)' }}
                    title={provider.builtin ? 'Disable this preset' : 'Delete this provider'}
                  >
                    {provider.builtin ? 'Disable' : 'Delete'}
                  </button>
                </div>

                {isEditing && (
                  <ProviderForm
                    draft={draft}
                    setDraft={setDraft}
                    takenIds={takenIds}
                    busy={busy}
                    onSave={save}
                    onCancel={() => setDraft(null)}
                    onPreset={applyPreset}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {disabledCount > 0 && (
        <button
          type="button"
          onClick={() => setShowDisabled((v) => !v)}
          className="w-fit text-[11.5px] underline decoration-dotted"
          style={{ color: 'var(--text-faint)' }}
        >
          {showDisabled ? 'Hide' : 'Show'} {disabledCount} disabled
        </button>
      )}
    </div>
  );
}

interface ProviderFormProps {
  draft: Draft;
  setDraft: (updater: (current: Draft | null) => Draft | null) => void;
  takenIds: string[];
  busy: boolean;
  isNew?: boolean;
  onSave: () => void;
  onCancel: () => void;
  onPreset?: (presetId: string) => void;
}

function ProviderForm({ draft, setDraft, takenIds, busy, isNew, onSave, onCancel, onPreset }: ProviderFormProps) {
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((current) => (current ? { ...current, [key]: value } : current));

  const previewId = draft.originalId ?? slugifyProviderId(draft.id || draft.label, takenIds);
  const insecure = isInsecureRemote(draft.baseUrl.trim() || null);
  const noKeyNeeded = keyIsOptional(draft.kind, draft.baseUrl.trim() || null);

  const fieldStyle = { borderColor: 'var(--border)', color: 'var(--text)' } as const;
  const labelStyle = { color: 'var(--text-faint)' } as const;

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
      className={cn('flex flex-col gap-3 border border-t-0 px-3 py-3')}
      style={{
        borderColor: 'var(--accent)',
        background: 'var(--bg-elevated)',
        borderBottomLeftRadius: 'var(--radius-panel)',
        borderBottomRightRadius: 'var(--radius-panel)',
      }}
      aria-label={isNew ? 'New provider' : `Edit ${draft.label}`}
    >
      {isNew && onPreset && (
        <label className="flex flex-col gap-1 text-[11px]">
          <span style={labelStyle}>Start from a preset</span>
          <select
            defaultValue=""
            onChange={(event) => {
              if (event.target.value) onPreset(event.target.value);
            }}
            className="w-fit rounded-md border bg-transparent px-2 py-1 text-[12px]"
            style={fieldStyle}
          >
            <option value="">Custom endpoint</option>
            {PROVIDER_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.label}
              </option>
            ))}
          </select>
        </label>
      )}

      <div className="grid grid-cols-2 gap-3">
        <label className="flex flex-col gap-1 text-[11px]">
          <span style={labelStyle}>Name</span>
          <input
            value={draft.label}
            onChange={(event) => set('label', event.target.value)}
            placeholder="My endpoint"
            required
            className="rounded-md border bg-transparent px-2 py-1 text-[12px] outline-none"
            style={fieldStyle}
          />
        </label>

        <label className="flex flex-col gap-1 text-[11px]">
          <span style={labelStyle}>API kind</span>
          <select
            value={draft.kind}
            onChange={(event) => set('kind', event.target.value as ProviderKind)}
            className="rounded-md border bg-transparent px-2 py-1 text-[12px]"
            style={fieldStyle}
          >
            {(Object.keys(KIND_LABEL) as ProviderKind[]).map((kind) => (
              <option key={kind} value={kind}>
                {KIND_LABEL[kind]}
              </option>
            ))}
          </select>
        </label>

        <label className="col-span-2 flex flex-col gap-1 text-[11px]">
          <span style={labelStyle}>
            Base URL{draft.kind === 'openai-compatible' ? ' (required)' : ' (optional)'}
          </span>
          <input
            value={draft.baseUrl}
            onChange={(event) => set('baseUrl', event.target.value)}
            placeholder="https://api.example.com/v1"
            spellCheck={false}
            className="rounded-md border bg-transparent px-2 py-1 font-mono text-[12px] outline-none"
            style={fieldStyle}
          />
        </label>

        <label className="flex flex-col gap-1 text-[11px]">
          <span style={labelStyle}>Default model (optional)</span>
          <input
            value={draft.defaultModel}
            onChange={(event) => set('defaultModel', event.target.value)}
            placeholder="model-id"
            spellCheck={false}
            className="rounded-md border bg-transparent px-2 py-1 font-mono text-[12px] outline-none"
            style={fieldStyle}
          />
        </label>

        <label className="flex flex-col gap-1 text-[11px]">
          <span style={labelStyle}>{draft.mode === 'edit' ? 'New key (blank keeps current)' : 'API key'}</span>
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={draft.key}
            onChange={(event) => set('key', event.target.value)}
            placeholder={noKeyNeeded ? 'not needed for local endpoints' : 'paste key'}
            className="rounded-md border bg-transparent px-2 py-1 font-mono text-[12px] outline-none"
            style={fieldStyle}
          />
        </label>
      </div>

      <p className="m-0 text-[11px]" style={{ color: 'var(--text-faint)' }}>
        {KIND_NOTE[draft.kind]} · saved as <code className="font-mono">{previewId}</code>
      </p>

      {insecure && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border p-2 text-[11.5px]"
          style={{ borderColor: 'var(--warn)', color: 'var(--warn)' }}
        >
          <AlertIcon size={13} />
          This is plain HTTP to a remote host, so the key would travel unencrypted. Use HTTPS unless you trust the
          network.
        </div>
      )}

      {draft.builtin && (
        <label className="flex items-center gap-2 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(event) => set('enabled', event.target.checked)}
          />
          Enabled in the model picker
        </label>
      )}

      <div className="flex gap-2">
        <button
          type="submit"
          disabled={busy || !draft.label.trim()}
          className="rounded-md px-3 py-1 text-[12px] font-medium disabled:opacity-40"
          style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
        >
          {busy ? 'Saving...' : 'Save provider'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md border px-3 py-1 text-[12px]"
          style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
