/**
 * Sidecar entry point.
 *
 * Lifecycle:
 *   start -> announce sidecar.ready -> wait for sidecar.handshake (Rust tells us
 *   where the database lives) -> serve requests until stdin closes or a shutdown
 *   request arrives -> exit.
 *
 * The process must never outlive the app: the Rust shell also places us in a
 * Windows Job Object, so even a crash of the shell takes this process with it.
 */
import {
  HandshakeParams,
  PROTOCOL_VERSION,
  ProviderUpsert,
  RPC_ERRORS,
  SidecarMethods,
  type SidecarReadyParams,
} from '@meldova/shared';
import { RpcError, RpcTransport, type Handler } from './transport';
import { createLogger, errorFields } from './log';
import { openDatabase } from './storage/db';
import { KeyValueStore } from './storage/kv';
import { ProviderStore } from './storage/providers';

const SIDECAR_VERSION = process.env.MELDOVA_SIDECAR_VERSION ?? '0.1.0';

const log = createLogger({ component: 'main' });

let shuttingDown = false;
let transport: RpcTransport | null = null;
let kv: KeyValueStore | null = null;
let providerStore: ProviderStore | null = null;
let databaseHandle: { close(): void } | null = null;

function announceReady(): void {
  const params: SidecarReadyParams = {
    protocolVersion: PROTOCOL_VERSION,
    sidecarVersion: SIDECAR_VERSION,
    nodeVersion: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
  };
  transport?.notify('sidecar.ready', params);
}

function shutdown(reason: string, code = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutting down', { reason });

  // Let a final stdout frame flush before exiting.
  const finish = () => {
    try {
      databaseHandle?.close();
    } catch (err) {
      log.warn('database close failed', errorFields(err));
    }
    process.stderr.write('', () => process.exit(code));
    // If stderr is gone, exit anyway.
    setTimeout(() => process.exit(code), 50).unref();
  };
  setTimeout(finish, 10);
}

const handshake: Handler = (raw) => {
  const parsed = HandshakeParams.safeParse(raw);
  if (!parsed.success) {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Invalid handshake parameters', parsed.error.issues);
  }
  if (parsed.data.protocolVersion !== PROTOCOL_VERSION) {
    throw new RpcError(
      RPC_ERRORS.INVALID_PARAMS,
      `Protocol mismatch: shell speaks ${parsed.data.protocolVersion}, sidecar speaks ${PROTOCOL_VERSION}`,
    );
  }

  const opening = openDatabase(parsed.data.databasePath);
  databaseHandle = opening.db;
  kv = new KeyValueStore(opening.db);
  providerStore = new ProviderStore(opening.db);
  // Presets exist so the app is useful before anything is configured, and so
  // the Providers screen never looks empty. Existing rows are left untouched.
  const seeded = providerStore.seedBuiltins();
  if (seeded > 0) log.info('seeded provider presets', { count: seeded });
  log.info('database ready', {
    fromVersion: opening.fromVersion,
    toVersion: opening.toVersion,
  });
  if (opening.fromVersion !== opening.toVersion) {
    transport?.notify('db.migrated', {
      database: 'meldova',
      fromVersion: opening.fromVersion,
      toVersion: opening.toVersion,
    });
  }

  return { protocolVersion: PROTOCOL_VERSION, sidecarVersion: SIDECAR_VERSION };
};

const ping: Handler = () => ({ pong: true, at: new Date().toISOString() });

const requestShutdown: Handler = () => {
  shutdown('requested');
  return { ok: true };
};

/** Count of stored transcript rows, used by tests and the Settings screen. */
const storageStats: Handler = () => {
  if (!kv) throw new RpcError(RPC_ERRORS.INTERNAL, 'Sidecar not ready: handshake first');
  return { kvKeys: kv.get<number>('diag.stats.kvKeys', 0) };
};

function providers(): ProviderStore {
  if (!providerStore) throw new RpcError(RPC_ERRORS.INTERNAL, 'Sidecar not ready: handshake first');
  return providerStore;
}

const providersList: Handler = () => providers().list();

const providersUpsert: Handler = (raw) => {
  const parsed = ProviderUpsert.safeParse(raw);
  if (!parsed.success) {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Invalid provider', parsed.error.issues);
  }
  return providers().upsert(parsed.data);
};

const providersRemove: Handler = (raw) => {
  const id = (raw as { id?: unknown } | null)?.id;
  if (typeof id !== 'string') throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Missing provider id');
  return providers().remove(id);
};

/** The shell tells us whether it stored or removed a key. No value crosses. */
const providersMarkKey: Handler = (raw) => {
  const body = (raw ?? {}) as { id?: unknown; present?: unknown };
  if (typeof body.id !== 'string' || typeof body.present !== 'boolean') {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'Expected { id, present }');
  }
  providers().markKeyPresent(body.id, body.present);
  return providers().get(body.id);
};

export function createHandlers(): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  handlers.set(SidecarMethods.HANDSHAKE, handshake);
  handlers.set(SidecarMethods.PING, ping);
  handlers.set(SidecarMethods.SHUTDOWN, requestShutdown);
  handlers.set('sidecar.storageStats', storageStats);
  handlers.set(SidecarMethods.PROVIDERS_LIST, providersList);
  handlers.set(SidecarMethods.PROVIDERS_UPSERT, providersUpsert);
  handlers.set(SidecarMethods.PROVIDERS_REMOVE, providersRemove);
  handlers.set(SidecarMethods.PROVIDERS_MARK_KEY, providersMarkKey);
  return handlers;
}

function installCrashGuards(): void {
  process.on('uncaughtException', (err) => {
    log.error('uncaught exception', errorFields(err));
    shutdown('uncaught_exception', 1);
  });
  process.on('unhandledRejection', (reason) => {
    log.error('unhandled rejection', errorFields(reason));
  });
  process.on('SIGINT', () => shutdown('sigint'));
  process.on('SIGTERM', () => shutdown('sigterm'));
}

export function main(): void {
  process.stdout.on('error', () => shutdown('stdout_error', 1));
  installCrashGuards();

  transport = new RpcTransport({
    input: process.stdin,
    output: process.stdout,
    handlers: createHandlers(),
    onExit: (reason, code) => shutdown(reason, code ?? 0),
  });
  transport.start();

  log.info('sidecar started', { pid: process.pid, node: process.versions.node, protocol: PROTOCOL_VERSION });
  announceReady();
}

main();
