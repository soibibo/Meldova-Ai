/**
 * The only place the UI is allowed to touch Tauri.
 *
 * Commands are named here once so their argument and result shapes can be
 * typed and checked against the Rust side. Outside a Tauri window (unit tests,
 * a plain browser for layout work) every call resolves through a mock backend
 * so the shell can be developed and tested without the native build.
 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { z } from 'zod';
import {
  BUILTIN_PROVIDER_IDS,
  PROVIDER_PRESETS,
  SidecarReadyParams,
  type LogLevel,
  type ProviderConfig,
  type ProviderKind,
} from '@meldova/shared';

export const Command = {
  sidecarStatus: 'sidecar_status',
  sidecarRestart: 'sidecar_restart',
  sidecarPing: 'sidecar_ping',
  appInfo: 'app_info',
  secretStatus: 'secret_status',
  secretSet: 'secret_set',
  secretDelete: 'secret_delete',
  secretHas: 'secret_has',
  databasePath: 'database_path',
  openDataDir: 'open_data_dir',
  providerList: 'provider_list',
  providerSave: 'provider_save',
  providerRemove: 'provider_remove',
  providerSetKey: 'provider_set_key',
} as const;

export type SidecarState = 'starting' | 'ready' | 'offline' | 'restarting' | 'stopped';

export const SidecarStatusSchema = z.object({
  state: z.enum(['starting', 'ready', 'offline', 'restarting', 'stopped']),
  ready: SidecarReadyParams.nullable(),
  restarts: z.number().int().nonnegative(),
  lastExit: z
    .object({
      code: z.number().int().nullable(),
      reason: z.string(),
      at: z.string(),
    })
    .nullable(),
  /** True once the sidecar has accepted the handshake. */
  handshaked: z.boolean(),
  error: z.string().nullable(),
});
export type SidecarStatus = z.infer<typeof SidecarStatusSchema>;

export const AppInfoSchema = z.object({
  version: z.string(),
  tauriVersion: z.string(),
  platform: z.string(),
  arch: z.string(),
  dataDir: z.string(),
  logDir: z.string(),
  databasePath: z.string(),
  sidecarResource: z.string().nullable(),
});
export type AppInfo = z.infer<typeof AppInfoSchema>;

export const SecretStatusSchema = z.object({
  account: z.string(),
  present: z.boolean(),
  storeAvailable: z.boolean(),
});
export type SecretStatus = z.infer<typeof SecretStatusSchema>;

export interface SecretRequest {
  provider: string;
  field?: string;
}

export interface IpcBackend {
  [Command.sidecarStatus](): Promise<SidecarStatus>;
  [Command.sidecarRestart](): Promise<SidecarStatus>;
  [Command.sidecarPing](): Promise<{ latencyMs: number }>;
  [Command.appInfo](): Promise<AppInfo>;
  [Command.secretStatus](req: SecretRequest): Promise<SecretStatus>;
  [Command.secretSet](req: SecretRequest & { value: string }): Promise<SecretStatus>;
  [Command.secretDelete](req: SecretRequest): Promise<SecretStatus>;
  [Command.secretHas](req: SecretRequest): Promise<boolean>;
  [Command.databasePath](): Promise<string>;
  [Command.openDataDir](): Promise<void>;
  [Command.providerList](): Promise<ProviderConfig[]>;
  [Command.providerSave](req: ProviderSaveRequest): Promise<ProviderConfig>;
  [Command.providerRemove](id: string): Promise<{ removed: boolean }>;
  [Command.providerSetKey](req: ProviderKeyRequest): Promise<ProviderConfig>;
}

/** A provider as the sidecar stores it. Never contains a key value. */
export interface ProviderSaveRequest {
  id: string;
  kind: ProviderKind;
  label: string;
  baseUrl: string | null;
  defaultModel: string | null;
  enabled: boolean;
}

export interface ProviderKeyRequest {
  id: string;
  /** A new key to store, or null to leave it alone. Empty string clears it. */
  value: string | null;
}

const ProviderSchema = z.object({
  id: z.string(),
  kind: z.enum(['openai', 'openai-compatible', 'anthropic', 'google']),
  label: z.string(),
  baseUrl: z.string().nullable(),
  defaultModel: z.string().nullable(),
  hasKey: z.boolean(),
  enabled: z.boolean(),
  builtin: z.boolean(),
  createdAt: z.string(),
});

const ProviderListSchema = z.array(ProviderSchema);

/** Validate what crossed the boundary, so a shape drift fails loudly here. */
export function parseProviders(value: unknown): ProviderConfig[] {
  return ProviderListSchema.parse(value);
}

export function parseProvider(value: unknown): ProviderConfig {
  return ProviderSchema.parse(value);
}

export class IpcError extends Error {
  readonly code: string;
  constructor(message: string, code = 'ipc_failed') {
    super(message);
    this.name = 'IpcError';
    this.code = code;
  }
}

export function isTauri(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== 'undefined'
  );
}

/**
 * Turn whatever Rust produced into a typed error. Rust commands reject with a
 * string code plus a message; Tauri may hand it back either way.
 */
export function toIpcError(err: unknown): IpcError {
  if (err instanceof IpcError) return err;
  if (typeof err === 'string') {
    const [code, ...rest] = err.split(':');
    return new IpcError(rest.join(':').trim() || err, (code ?? 'ipc_failed').trim());
  }
  if (err && typeof err === 'object' && 'message' in err) {
    const e = err as { message: unknown; code?: unknown };
    return new IpcError(String(e.message), typeof e.code === 'string' ? e.code : 'ipc_failed');
  }
  return new IpcError(String(err));
}

let backend: IpcBackend | null = null;

/** Replace the backend in tests. Pass null to fall back to automatic selection. */
export function setBackend(next: IpcBackend | null): void {
  backend = next;
}

export function getBackend(): IpcBackend {
  if (backend) return backend;
  backend = isTauri() ? tauriBackend() : mockBackend();
  return backend;
}

function tauriBackend(): IpcBackend {
  const invoke = <T>(cmd: string, args?: Record<string, unknown>): Promise<T> =>
    (tauriInvoke as unknown as (c: string, a?: Record<string, unknown>) => Promise<T>)(cmd, args).catch(
      (err) => {
        throw toIpcError(err);
      },
    );
  return {
    [Command.sidecarStatus]: () => invoke(Command.sidecarStatus),
    [Command.sidecarRestart]: () => invoke(Command.sidecarRestart),
    [Command.sidecarPing]: () => invoke(Command.sidecarPing),
    [Command.appInfo]: () => invoke(Command.appInfo),
    [Command.secretStatus]: (req) => invoke(Command.secretStatus, { req }),
    [Command.secretSet]: (req) => invoke(Command.secretSet, { req }),
    [Command.secretDelete]: (req) => invoke(Command.secretDelete, { req }),
    [Command.secretHas]: (req) => invoke(Command.secretHas, { req }),
    [Command.databasePath]: () => invoke(Command.databasePath),
    [Command.openDataDir]: () => invoke(Command.openDataDir),
    [Command.providerList]: async () => parseProviders(await invoke(Command.providerList)),
    [Command.providerSave]: async (req) =>
      parseProvider(await invoke(Command.providerSave, { req })),
    [Command.providerRemove]: (id) => invoke(Command.providerRemove, { id }),
    [Command.providerSetKey]: async (req) =>
      parseProvider(await invoke(Command.providerSetKey, { req })),
  };
}

/** In-memory stand-in used by tests and when the page runs outside Tauri. */
export function mockBackend(overrides: Partial<IpcBackend> = {}): IpcBackend {
  const secrets = new Set<string>();
  const account = (req: SecretRequest) => `provider/${req.provider}/${req.field ?? 'api_key'}`;

  // In-memory providers so the Settings screen can be exercised without a
  // native build. Mirrors the sidecar's rules: presets seeded once, custom
  // entries deletable, presets only disabled.
  const providers = new Map<string, ProviderConfig>();
  for (const preset of PROVIDER_PRESETS) {
    providers.set(preset.id, {
      id: preset.id,
      kind: preset.kind,
      label: preset.label,
      baseUrl: preset.baseUrl,
      defaultModel: preset.model,
      hasKey: false,
      enabled: true,
      builtin: true,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  }
  const upsert = (req: ProviderSaveRequest): ProviderConfig => {
    const previous = providers.get(req.id);
    const next: ProviderConfig = {
      ...req,
      hasKey: previous?.hasKey ?? false,
      builtin: BUILTIN_PROVIDER_IDS.has(req.id),
      createdAt: previous?.createdAt ?? '2026-01-01T00:00:00.000Z',
    };
    providers.set(req.id, next);
    return next;
  };

  const base: IpcBackend = {
    [Command.sidecarStatus]: async () => ({
      state: 'ready',
      ready: {
        protocolVersion: 1,
        sidecarVersion: '0.1.0-mock',
        nodeVersion: '22.0.0',
        platform: 'win32',
        arch: 'x64',
        pid: 1,
      },
      restarts: 0,
      lastExit: null,
      handshaked: true,
      error: null,
    }),
    [Command.sidecarRestart]: async () => base[Command.sidecarStatus](),
    [Command.sidecarPing]: async () => ({ latencyMs: 1 }),
    [Command.appInfo]: async () => ({
      version: '0.1.0-mock',
      tauriVersion: '2.13.1',
      platform: 'win32',
      arch: 'x64',
      dataDir: 'C:\\Users\\mock\\AppData\\Roaming\\Meldova',
      logDir: 'C:\\Users\\mock\\AppData\\Local\\Meldova\\logs',
      databasePath: 'C:\\Users\\mock\\AppData\\Roaming\\Meldova\\meldova.db',
      sidecarResource: 'C:\\mock\\sidecar\\main.cjs',
    }),
    [Command.secretStatus]: async (req) => ({
      account: account(req),
      present: secrets.has(account(req)),
      storeAvailable: true,
    }),
    [Command.secretSet]: async (req) => {
      secrets.add(account(req));
      return { account: account(req), present: true, storeAvailable: true };
    },
    [Command.secretDelete]: async (req) => {
      secrets.delete(account(req));
      return { account: account(req), present: false, storeAvailable: true };
    },
    [Command.secretHas]: async (req) => secrets.has(account(req)),
    [Command.databasePath]: async () => 'C:\\mock\\meldova.db',
    [Command.openDataDir]: async () => undefined,
    [Command.providerList]: async () => [...providers.values()],
    [Command.providerSave]: async (req) => upsert(req),
    [Command.providerRemove]: async (id) => {
      const existing = providers.get(id);
      if (!existing) return { removed: false };
      if (existing.builtin) {
        providers.set(id, { ...existing, enabled: false });
        return { removed: false };
      }
      providers.delete(id);
      return { removed: true };
    },
    [Command.providerSetKey]: async (req) => {
      const existing = providers.get(req.id);
      if (!existing) throw new IpcError(`unknown provider: ${req.id}`, 'provider_missing');
      const hasKey = req.value === null ? existing.hasKey : req.value.trim().length > 0;
      const next = { ...existing, hasKey };
      providers.set(req.id, next);
      return next;
    },
  };
  return { ...base, ...overrides };
}

export const ipc = {
  sidecarStatus: () => getBackend()[Command.sidecarStatus](),
  sidecarRestart: () => getBackend()[Command.sidecarRestart](),
  sidecarPing: () => getBackend()[Command.sidecarPing](),
  appInfo: () => getBackend()[Command.appInfo](),
  secretStatus: (req: SecretRequest) => getBackend()[Command.secretStatus](req),
  secretSet: (req: SecretRequest & { value: string }) => getBackend()[Command.secretSet](req),
  secretDelete: (req: SecretRequest) => getBackend()[Command.secretDelete](req),
  secretHas: (req: SecretRequest) => getBackend()[Command.secretHas](req),
  databasePath: () => getBackend()[Command.databasePath](),
  openDataDir: () => getBackend()[Command.openDataDir](),
  providerList: () => getBackend()[Command.providerList](),
  providerSave: (req: ProviderSaveRequest) => getBackend()[Command.providerSave](req),
  providerRemove: (id: string) => getBackend()[Command.providerRemove](id),
  providerSetKey: (req: ProviderKeyRequest) => getBackend()[Command.providerSetKey](req),
};

export type { LogLevel };
