/**
 * Provider management: connection settings plus key presence.
 *
 * The list comes from the sidecar, so it reflects what the agent will actually
 * use. Keys are sent once to the shell, written to Credential Manager, and
 * dropped from this component's state immediately; the row only ever learns
 * *whether* a key exists.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  PROVIDER_PRESETS,
  ProviderUpsert,
  keyIsOptional,
  slugifyProviderId,
  type ProviderConfig,
  type ProviderKind,
} from '@meldova/shared';
import { ipc, toIpcError } from '../lib/ipc';
import { cn } from '../lib/cn';
import { AlertIcon, CheckIcon, KeyIcon, PlusIcon } from './icons';
import { SelectMenu } from './SelectMenu';

const KIND_LABEL: Record<ProviderKind, string> = {
  openai: 'OpenAI',
  'openai-compatible': 'OpenAI-compatible',
  anthropic: 'Anthropic',
  google: 'Google',
};


type ModelCaps = { vision: boolean; reasoning: boolean };
function modelCapsKey(providerId: string, modelId: string) {
  return `meldova.modelCaps.${providerId}.${modelId}`;
}
function readModelCaps(providerId: string, modelId: string): ModelCaps {
  try {
    const raw = localStorage.getItem(modelCapsKey(providerId, modelId));
    if (!raw) return { vision: true, reasoning: false };
    const p = JSON.parse(raw) as any;
    return { vision: p?.vision !== false, reasoning: p?.reasoning === true };
  } catch {
    return { vision: true, reasoning: false };
  }
}
function writeModelCaps(providerId: string, modelId: string, caps: ModelCaps) {
  try { localStorage.setItem(modelCapsKey(providerId, modelId), JSON.stringify(caps)); } catch { /* ignore */ }
}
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
          onPreset={applyPreset}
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
  const noKeyNeeded = keyIsOptional(draft.kind, draft.baseUrl?.trim() || null);

  const [models, setModels] = useState<{ id: string; label: string; reasoning: boolean; image: boolean }[]>(() => {
    const id = (draft.defaultModel ?? '').trim();
    return id ? [{ id, label: id, ...readModelCaps(previewId, id), image: readModelCaps(previewId, id).vision }] : [];
  });
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [freeOnly, setFreeOnly] = useState(false);
  const freeOnlyRef = useRef(false);
  const allFetchedRef = useRef<{ id: string; label: string; reasoning: boolean; image: boolean }[]>([]);

  const syncPrimary = (list: { id: string; label: string; reasoning: boolean; image: boolean }[]) => {
    const first = list[0]?.id ?? '';
    set('defaultModel', first);
    if (first) {
      writeModelCaps(previewId, first, { vision: list[0]!.image, reasoning: list[0]!.reasoning });
      set('vision', list[0]!.image);
    }
  };

  const isFreeModel = (m: { id: string; label: string }) => /(^|[/:._-])free([/:._-]|$)/i.test(m.id) || /(^|[\s(._-])free([\s)._:-]|$)/i.test(m.label);

  const applyModelFilter = useCallback((source: { id: string; label: string; reasoning: boolean; image: boolean }[], onlyFree: boolean) => {
    return onlyFree ? source.filter(isFreeModel) : source;
  }, []);

  const upsertModelRow = (id: string, label?: string | null) => {
    const clean = id.trim();
    if (!clean) return;
    setModels((prev) => {
      if (prev.some((m) => m.id === clean)) return prev;
      const caps = readModelCaps(previewId, clean);
      const next = [...prev, { id: clean, label: (label || clean).trim() || clean, reasoning: caps.reasoning, image: caps.vision }];
      if (prev.length === 0) {
        setTimeout(() => syncPrimary(next), 0);
      }
      return next;
    });
  };

  const fetchModels = useCallback(async (autoPick = false) => {
    const baseUrl = draft.baseUrl?.trim() || null;
    const apiKey = draft.key?.trim() || null;
    if (draft.kind === 'openai-compatible' && !baseUrl) return;
    setModelsLoading(true);
    setModelsError(null);
    try {
      const list = await ipc.modelsList(previewId || 'new-provider', {
        apiKey,
        kind: draft.kind,
        baseUrl,
      });
      const mapped = list.map((m) => {
        const caps = readModelCaps(previewId, m.id);
        return { id: m.id, label: (m.label || m.id), reasoning: caps.reasoning, image: caps.vision };
      });
      allFetchedRef.current = mapped;
      setModels((prev) => {
        const fetchedIds = new Set(mapped.map((m) => m.id));
        const manual = prev.filter((m) => !fetchedIds.has(m.id));
        const visibleFetched = applyModelFilter(mapped, freeOnlyRef.current);
        const next = [...manual, ...visibleFetched];
        if (autoPick && !draft.defaultModel?.trim() && next[0]?.id) {
          setTimeout(() => syncPrimary(next), 0);
        }
        return next;
      });
    } catch (err) {
      setModelsError(toIpcError(err).message);
    } finally {
      setModelsLoading(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.kind, draft.baseUrl, draft.key, previewId, draft.defaultModel, applyModelFilter]);

  useEffect(() => {
    const baseUrl = draft.baseUrl?.trim() || '';
    const hasKey = !!draft.key?.trim();
    const canFetch = draft.kind !== 'openai-compatible' ? (hasKey || noKeyNeeded || draft.mode === 'edit') : (baseUrl.length > 8 && (hasKey || noKeyNeeded));
    if (!canFetch) return;
    const timer = window.setTimeout(() => { void fetchModels(true); }, 500);
    return () => window.clearTimeout(timer);
  }, [draft.kind, draft.baseUrl, draft.key, noKeyNeeded, draft.mode, fetchModels]);

  // Filter locally when toggling Free only (no refetch).
  useEffect(() => {
    const fetched = allFetchedRef.current;
    if (fetched.length === 0) return;
    setModels((prev) => {
      const fetchedIds = new Set(fetched.map((m) => m.id));
      const manual = prev.filter((m) => !fetchedIds.has(m.id));
      return [...manual, ...applyModelFilter(fetched, freeOnly)];
    });
  }, [freeOnly, applyModelFilter]);

  const setRow = (id: string, patch: Partial<{ label: string; reasoning: boolean; image: boolean }>) => {
    setModels((prev) => {
      const next = prev.map((m) => m.id === id ? { ...m, ...patch } : m);
      const row = next.find((m) => m.id === id);
      if (row) {
        writeModelCaps(previewId, row.id, { vision: row.image, reasoning: row.reasoning });
        if ((draft.defaultModel ?? '').trim() === row.id) set('vision', row.image);
      }
      return next;
    });
  };

  const toggleAll = (key: 'reasoning' | 'image') => {
    setModels((prev) => {
      const allOn = prev.length > 0 && prev.every((m) => m[key]);
      const next = prev.map((m) => ({ ...m, [key]: !allOn }));
      for (const row of next) writeModelCaps(previewId, row.id, { vision: row.image, reasoning: row.reasoning });
      const primary = next.find((m) => m.id === (draft.defaultModel ?? '').trim()) || next[0];
      if (primary && key === 'image') set('vision', primary.image);
      return next;
    });
  };

  const removeRow = (id: string) => {
    setModels((prev) => {
      const next = prev.filter((m) => m.id !== id);
      if ((draft.defaultModel ?? '').trim() === id) syncPrimary(next);
      return next;
    });
  };

  const addManualRow = () => {
    const id = window.prompt('Model ID (from provider API)', '');
    if (!id?.trim()) return;
    upsertModelRow(id.trim(), id.trim());
  };

  return (
    <form
      onSubmit={(event) => { event.preventDefault(); onSave(); }}
      className="flex flex-col gap-5 border border-t-0 px-5 py-5"
      style={{
        borderColor: 'var(--accent)',
        background: 'var(--bg-elevated)',
        borderBottomLeftRadius: 'var(--radius-panel)',
        borderBottomRightRadius: 'var(--radius-panel)',
        boxShadow: 'var(--shadow-md)',
      }}
      aria-label={isNew ? 'New provider' : 'Edit ' + draft.label}
    >
      {isNew && onPreset && (
        <label className="flex flex-col gap-2 text-[13px]">
          <span style={{ color: 'var(--text-muted)' }}>Start from preset</span>
          <select
            defaultValue=""
            onChange={(event) => { if (event.target.value) onPreset(event.target.value); }}
            className="field field-select max-w-[320px]"
          >
            <option value="">Custom endpoint</option>
            {PROVIDER_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>{preset.label}</option>
            ))}
          </select>
        </label>
      )}

      <div className="flex flex-col gap-2 text-[13px]">
        <span style={{ color: 'var(--text-muted)' }}>Provider API</span>
        <SelectMenu
          ariaLabel="Provider API"
          value={draft.kind}
          options={(Object.keys(KIND_LABEL) as ProviderKind[]).map((kind) => ({ value: kind, label: KIND_LABEL[kind] }))}
          onChange={(v) => set('kind', v as ProviderKind)}
          fullWidth
          buttonClassName="bg-[var(--bg-input)]"
          buttonStyle={{ background: 'var(--bg-input)', color: 'var(--text)' }}
        />
      </div>

      <label className="flex flex-col gap-2 text-[13px]">
        <span style={{ color: 'var(--text-muted)' }}>Name</span>
        <input value={draft.label} onChange={(event) => set('label', event.target.value)} placeholder="My provider" required className="field" />
      </label>

      <label className="flex flex-col gap-2 text-[13px]">
        <span style={{ color: 'var(--text-muted)' }}>Base URL</span>
        <input value={draft.baseUrl ?? ''} onChange={(event) => set('baseUrl', event.target.value)} placeholder="https://api.myprovider.com/v1" spellCheck={false} className="field font-mono" />
      </label>

      <label className="flex flex-col gap-2 text-[13px]">
        <span style={{ color: 'var(--text-muted)' }}>API key</span>
        <input type="password" autoComplete="off" spellCheck={false} value={draft.key ?? ''} onChange={(event) => set('key', event.target.value)} placeholder={noKeyNeeded ? 'Not needed for local endpoints' : 'API key'} className="field font-mono" />
        <span className="text-[12px]" style={{ color: 'var(--text-faint)' }}>Optional. Leave empty if you manage auth via headers.</span>
      </label>

      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <span className="text-[15px] font-medium" style={{ color: 'var(--text)' }}>Models</span>
          <div className="flex flex-wrap items-center gap-4 text-[12px]">
            <label className="flex items-center gap-2" style={{ color: 'var(--text-muted)' }}>
              <input type="checkbox" checked={freeOnly} onChange={(e) => setFreeOnly(e.target.checked)} />
              Free only
            </label>
            <button type="button" className="inline-flex items-center gap-1.5 hover:underline" style={{ color: 'var(--text-muted)' }} onClick={() => void fetchModels(false)} disabled={modelsLoading}>
              <span aria-hidden="true">↻</span>{modelsLoading ? 'Fetching...' : 'Fetch models'}
            </button>
            <button type="button" className="hover:underline" style={{ color: 'var(--text-muted)' }} onClick={() => setModels((prev) => { const next = prev.map((m) => ({ ...m, reasoning: true, image: true })); for (const r of next) writeModelCaps(previewId, r.id, { vision: true, reasoning: true }); const p = next.find((m) => m.id === (draft.defaultModel ?? '').trim()) || next[0]; if (p) set('vision', true); return next; })}>Select all</button>
            <button type="button" className="hover:underline" style={{ color: 'var(--text-muted)' }} onClick={() => setModels((prev) => { const next = prev.map((m) => ({ ...m, reasoning: false, image: false })); for (const r of next) writeModelCaps(previewId, r.id, { vision: false, reasoning: false }); const p = next.find((m) => m.id === (draft.defaultModel ?? '').trim()) || next[0]; if (p) set('vision', false); return next; })}>Deselect all</button>
            <button type="button" className="hover:underline" style={{ color: 'var(--text-muted)' }} onClick={() => toggleAll('reasoning')}>Toggle reasoning</button>
            <button type="button" className="hover:underline" style={{ color: 'var(--text-muted)' }} onClick={() => toggleAll('image')}>Toggle image</button>
          </div>
        </div>

        {modelsError && <div className="text-[12px]" style={{ color: 'var(--danger)' }}>{modelsError}</div>}

        <div className="overflow-hidden rounded-[10px] border" style={{ borderColor: 'var(--border)' }}>
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_40px] gap-3 border-b px-3 py-2 text-[12px]" style={{ borderColor: 'var(--border)', color: 'var(--text-faint)', background: 'color-mix(in srgb, var(--bg-panel) 70%, transparent)' }}>
            <div>ID</div>
            <div>Name</div>
            <div></div>
          </div>
          {models.length === 0 ? (
            <div className="px-3 py-6 text-center text-[12px]" style={{ color: 'var(--text-faint)' }}>
              {freeOnly && allFetchedRef.current.length > 0
                ? 'No free models found for this provider.'
                : <>No models yet. Click <span style={{ color: 'var(--text-muted)' }}>Fetch models</span> to load from API.</>}
            </div>
          ) : models.map((m, idx) => {
            const primary = (draft.defaultModel ?? '').trim() === m.id || (!draft.defaultModel && idx === 0);
            return (
              <div key={m.id} className="border-b px-3 py-3 last:border-b-0" style={{ borderColor: 'var(--border-subtle)', background: primary ? 'color-mix(in srgb, var(--accent-soft) 25%, transparent)' : 'transparent' }}>
                <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_40px] items-start gap-3">
                  <div className="min-w-0">
                    <button type="button" className="block w-full truncate text-left font-mono text-[13px] hover:underline" style={{ color: primary ? 'var(--text)' : 'var(--text-muted)' }} onClick={() => { set('defaultModel', m.id); set('vision', m.image); }} title={m.id}>
                      {m.id}
                    </button>
                    <div className="mt-2 flex items-center gap-4 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                      <label className="flex items-center gap-2"><input type="checkbox" checked={m.reasoning} onChange={(e) => setRow(m.id, { reasoning: e.target.checked })} /> Reasoning</label>
                      <label className="flex items-center gap-2"><input type="checkbox" checked={m.image} onChange={(e) => setRow(m.id, { image: e.target.checked })} /> Image</label>
                    </div>
                  </div>
                  <div className="min-w-0">
                    <input
                      value={m.label}
                      onChange={(e) => setRow(m.id, { label: e.target.value })}
                      className="field h-9 w-full font-mono"
                      placeholder="Display Name"
                    />
                  </div>
                  <div className="flex justify-end pt-1">
                    <button type="button" className="icon-btn h-8 w-8 rounded-md" style={{ color: 'var(--text-faint)' }} onClick={() => removeRow(m.id)} aria-label={'Remove ' + m.id} title="Remove model">🗑</button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        <button type="button" className="w-full rounded-[10px] border px-3 py-2.5 text-[13px] hover:bg-[var(--bg-hover)]" style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }} onClick={addManualRow}>
          + Add model
        </button>
      </div>

      <p className="m-0 text-[12px]" style={{ color: 'var(--text-faint)' }}>
        {KIND_NOTE[draft.kind]} · saved as <code className="font-mono">{previewId}</code>
      </p>

      {draft.builtin && (
        <label className="flex items-center gap-2 text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
          <input type="checkbox" checked={draft.enabled} onChange={(event) => set('enabled', event.target.checked)} />
          Enabled in the model picker
        </label>
      )}

      <div className="flex gap-2">
        <button type="submit" disabled={busy || !draft.label.trim()} className="btn btn-primary h-8">
          {busy ? 'Saving...' : 'Save provider'}
        </button>
        <button type="button" onClick={() => onTest(draft)} disabled={busy || testConnection?.status === 'testing'} className="btn h-8">
          {testConnection?.status === 'testing' ? 'Testing...' : 'Test connection'}
        </button>
        <button type="button" onClick={onCancel} className="btn btn-ghost h-8">Cancel</button>
      </div>

      {testConnection?.message && (
        <p role="status" className="m-0 rounded-[8px] px-2.5 py-2 text-[12.5px]" style={{ background: testConnection.status === 'error' ? 'var(--danger-soft)' : 'var(--ok-soft)', color: testConnection.status === 'error' ? 'var(--danger)' : 'var(--ok)' }}>
          {testConnection.message}
        </p>
      )}
    </form>
  );
}
