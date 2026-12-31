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
  baseUrl: string | null;
  defaultModel: string | null;
  /** API key, held only for this turn; never stored, never logged. */
  key: string | null;
  enabled: boolean;
  /** Builtin rows cannot be deleted, only disabled. */
  builtin: boolean;
  /** Vision capability, editable for openai-compatible endpoints. */
  vision?: boolean;
  /** Tools capability, editable for compatible endpoints. */
  tools?: boolean;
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
  vision: true,
  tools: false,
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
  vision: provider.vision,
  tools: provider.tools,
});

export default function Providers() {
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [showDisabled, setShowDisabled] = useState(false);
  const [testConnection, setTestConnection] = useState<{
    status: 'idle' | 'testing' | 'success' | 'error';
    message?: string;
  } | null>(null);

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
    setTestConnection(null);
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
      vision: preset.vision ?? true,
      tools: preset.tools ?? false,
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
        baseUrl: draft.baseUrl?.trim() ?? null,
        defaultModel: draft.defaultModel?.trim() ?? null,
        vision: draft.vision,
        tools: draft.tools,
        enabled: draft.enabled,
      };
      const parsed = ProviderUpsert.safeParse(candidate);
      if (!parsed.success) {
        setNotice({ kind: 'error', text: parsed.error.issues[0]?.message ?? 'Check the values above.' });
        return;
      }

      let saved = await ipc.providerSave(parsed.data);
      if (draft.key?.trim()) {
        saved = await ipc.providerSetKey({ id, value: draft.key.trim() });
      }
      // Never keep the typed key in memory after it is stored.
      setDraft(null);
      setTestConnection(null);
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

  const testConnectionProvider = async (draft: Draft) => {
    setTestConnection({ status: 'testing', message: 'Testing connection...' });
    try {
      const result = await ipc.providerTestConnection({
        id: draft.originalId,
        kind: draft.kind,
        baseUrl: draft.baseUrl?.trim() || null,
        defaultModel: draft.defaultModel?.trim() || null,
        apiKey: draft.key?.trim() || null,
      });
      if (!result.success) {
        setTestConnection({ status: 'error', message: result.message });
        setNotice({ kind: 'error', text: result.message });
        return;
      }
      setTestConnection({ status: 'success', message: result.message });
      setNotice({ kind: 'ok', text: result.message });
    } catch (err) {
      const message = toIpcError(err).message;
      setTestConnection({ status: 'error', message });
      setNotice({ kind: 'error', text: message });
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
          className="btn btn-primary h-9 shrink-0"
        >
          <PlusIcon size={13} />
          Add provider
        </button>
      </div>

      {error && (
        <div
          className="flex items-start gap-2 rounded-[10px] border p-3 text-[12.5px]"
          style={{ borderColor: 'var(--danger)', background: 'var(--danger-soft)', color: 'var(--danger)' }}
          role="alert"
        >
          <AlertIcon size={15} />
          {error}
        </div>
      )}

      {notice && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-[10px] border p-3 text-[12.5px]"
          style={{
            borderColor: notice.kind === 'ok' ? 'var(--ok)' : 'var(--danger)',
            background: notice.kind === 'ok' ? 'var(--ok-soft)' : 'var(--danger-soft)',
            color: notice.kind === 'ok' ? 'var(--ok)' : 'var(--danger)',
          }}
        >
          {notice.kind === 'ok' ? <CheckIcon size={15} /> : <AlertIcon size={15} />}
          {notice.text}
        </div>
      )}

      {draft?.mode === 'new' && (
        <ProviderForm
          draft={draft}
          setDraft={setDraft}
          takenIds={takenIds}
          busy={busy}
          onSave={save}
          onCancel={() => setDraft(null)}
          isNew
          testConnection={testConnection}
          onTest={testConnectionProvider}
        />
      )}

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
                  className={cn('flex items-center gap-3 rounded-[var(--radius-panel)] border px-3.5 py-3 transition-colors')}
                  style={{
                    borderColor: isEditing ? 'var(--accent)' : 'var(--border)',
                    borderBottomLeftRadius: isEditing ? 0 : undefined,
                    borderBottomRightRadius: isEditing ? 0 : undefined,
                    background: 'linear-gradient(180deg, var(--bg-panel) 0%, var(--bg-elevated) 100%)',
                    boxShadow: 'var(--shadow-sm)',
                    opacity: provider.enabled ? 1 : 0.6,
                  }}
                >
                  <span
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] border"
                    style={{
                      borderColor: 'var(--border)',
                      background: 'var(--bg-input)',
                      color: provider.hasKey ? 'var(--ok)' : 'var(--accent)',
                    }}
                  >
                    <KeyIcon size={15} />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="flex items-center gap-2 text-[12.5px] font-medium">
                      {provider.label}
                      {provider.builtin && (
                        <span className="badge" style={{ color: 'var(--text-faint)' }}>
                          built-in
                        </span>
                      )}
                      {!provider.enabled && (
                        <span className="badge badge-danger">disabled</span>
                      )}
                    </span>
                    <span className="truncate text-[12px]" style={{ color: 'var(--text-faint)' }}>
                      {KIND_LABEL[provider.kind]}
                      {provider.baseUrl ? ` · ${provider.baseUrl}` : ''}
                      {provider.defaultModel ? ` · ${provider.defaultModel}` : ''}
                    </span>
                  </div>

                  <span
                    className="flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px]"
                    style={{
                      color: provider.hasKey ? 'var(--ok)' : 'var(--text-faint)',
                      background: provider.hasKey ? 'var(--ok-soft)' : 'transparent',
                    }}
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
                      className="btn btn-ghost h-7 px-2 text-[12.5px]"
                    >
                      Forget key
                    </button>
                  )}
                  <button
                    type="button"
                    aria-expanded={isEditing}
                    onClick={() => {
                      setNotice(null);
                      setTestConnection(null);
                      setDraft(isEditing ? null : draftFrom(provider));
                    }}
                    className="btn h-7 px-2.5 text-[12.5px]"
                  >
                    {isEditing ? 'Close' : 'Edit'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void remove(provider)}
                    className="btn btn-ghost btn-danger h-7 px-2 text-[12.5px]"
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
                    testConnection={testConnection}
                    onTest={testConnectionProvider}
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
          className="w-fit text-[12.5px] underline decoration-dotted"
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
  testConnection: { status: 'idle' | 'testing' | 'success' | 'error'; message?: string } | null;
  onTest: (draft: Draft) => void;
}

function ProviderForm({ draft, setDraft, takenIds, busy, isNew, onSave, onCancel, onPreset, testConnection, onTest }: ProviderFormProps) {
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((current) => (current ? { ...current, [key]: value } : current));

  const previewId = draft.originalId ?? slugifyProviderId(draft.id || draft.label, takenIds);
  const insecure = isInsecureRemote(draft.baseUrl?.trim() || null);
  const noKeyNeeded = keyIsOptional(draft.kind, draft.baseUrl?.trim() || null);

  const labelStyle = { color: 'var(--text-faint)' } as const;

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
      className={cn('flex flex-col gap-3 border border-t-0 px-4 py-4')}
      style={{
        borderColor: 'var(--accent)',
        background: 'var(--bg-elevated)',
        borderBottomLeftRadius: 'var(--radius-panel)',
        borderBottomRightRadius: 'var(--radius-panel)',
        boxShadow: 'var(--shadow-md)',
      }}
      aria-label={isNew ? 'New provider' : `Edit ${draft.label}`}
    >
      {isNew && onPreset && (
        <label className="flex flex-col gap-1 text-[12px]">
          <span style={labelStyle}>Start from a preset</span>
          <select
            defaultValue=""
            onChange={(event) => {
              if (event.target.value) onPreset(event.target.value);
            }}
            className="field field-select w-fit"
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
        <label className="flex flex-col gap-1 text-[12px]">
          <span style={labelStyle}>Name</span>
          <input
            value={draft.label}
            onChange={(event) => set('label', event.target.value)}
            placeholder="My endpoint"
            required
            className="field"
          />
        </label>

        <label className="flex flex-col gap-1 text-[12px]">
          <span style={labelStyle}>API kind</span>
          <select
            value={draft.kind}
            onChange={(event) => set('kind', event.target.value as ProviderKind)}
            className="field field-select"
          >
            {(Object.keys(KIND_LABEL) as ProviderKind[]).map((kind) => (
              <option key={kind} value={kind}>
                {KIND_LABEL[kind]}
              </option>
            ))}
          </select>
        </label>

        <label className="col-span-2 flex flex-col gap-1 text-[12px]">
          <span style={labelStyle}>
            Base URL{draft.kind === 'openai-compatible' ? ' (required)' : ' (optional)'}
          </span>
          <input
            value={draft.baseUrl ?? ''}
            onChange={(event) => set('baseUrl', event.target.value)}
            placeholder="https://api.example.com/v1"
            spellCheck={false}
            className="field font-mono"
          />
        </label>

        <label className="flex flex-col gap-1 text-[12px]">
          <span style={labelStyle}>Default model (optional)</span>
          <input
            value={draft.defaultModel ?? ''}
            onChange={(event) => set('defaultModel', event.target.value)}
            placeholder="model-id"
            spellCheck={false}
            className="field font-mono"
          />
        </label>

        <label className="flex flex-col gap-1 text-[12px]">
          <span style={labelStyle}>Vision</span>
          <select
            value={draft.vision?.toString() ?? 'true'}
            onChange={(event) => set('vision', event.target.value === 'true')}
            className="field field-select"
          >
            <option value="true">Enabled</option>
            <option value="false">Disabled</option>
          </select>
        </label>

        <label className="flex flex-col gap-1 text-[12px]">
          <span style={labelStyle}>Tools</span>
          <select
            value={draft.tools?.toString() ?? 'false'}
            onChange={(event) => set('tools', event.target.value === 'true')}
            className="field field-select"
          >
            <option value="true">Enabled</option>
            <option value="false">Disabled</option>
          </select>
        </label>

        <label className="flex flex-col gap-1 text-[12px]">
          <span style={labelStyle}>{draft.mode === 'edit' ? 'New key (blank keeps current)' : 'API key'}</span>
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={draft.key ?? ''}
            onChange={(event) => set('key', event.target.value)}
            placeholder={noKeyNeeded ? 'not needed for local endpoints' : 'paste key'}
            className="field font-mono"
          />
        </label>
      </div>

      <p className="m-0 text-[12px]" style={{ color: 'var(--text-faint)' }}>
        {KIND_NOTE[draft.kind]} · saved as <code className="font-mono">{previewId}</code>
      </p>

      {insecure && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border p-2 text-[12.5px]"
          style={{ borderColor: 'var(--warn)', color: 'var(--warn)' }}
        >
          <AlertIcon size={13} />
          This is plain HTTP to a remote host, so the key would travel unencrypted. Use HTTPS unless you trust the
          network.
        </div>
      )}

      {draft.builtin && (
        <label className="flex items-center gap-2 text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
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
          className="btn btn-primary h-8"
        >
          {busy ? 'Saving...' : 'Save provider'}
        </button>
        <button
          type="button"
          onClick={() => onTest(draft)}
          disabled={busy || testConnection?.status === 'testing'}
          className="btn h-8"
        >
          {testConnection?.status === 'testing' ? 'Testing...' : 'Test connection'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="btn btn-ghost h-8"
        >
          Cancel
        </button>
      </div>

      {testConnection?.message && (
        <p
          role="status"
          className="m-0 rounded-[8px] px-2.5 py-2 text-[12.5px]"
          style={{
            background: testConnection.status === 'error' ? 'var(--danger-soft)' : 'var(--ok-soft)',
            color: testConnection.status === 'error' ? 'var(--danger)' : 'var(--ok)',
          }}
        >
          {testConnection.message}
        </p>
      )}
    </form>
  );
}
