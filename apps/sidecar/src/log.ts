/**
 * Logging. Every line goes to stderr, never stdout, because stdout is the
 * protocol channel. Lines are JSON so the shell can forward them to a file and
 * filter by level. Values are redacted before they are written.
 */
import { redactString, redactValue } from './redact';
import type { LogLevel } from '@meldova/shared';

const LEVEL_ORDER: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
};

export interface Logger {
  trace(msg: string, fields?: Record<string, unknown>): void;
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export type LogSink = (level: LogLevel, line: string) => void;

const parseLevel = (raw: string | undefined): LogLevel =>
  raw && raw in LEVEL_ORDER ? (raw as LogLevel) : 'info';

export const MIN_LEVEL: LogLevel = parseLevel(process.env.MELDOVA_LOG_LEVEL);

export function writeStderr(line: string): void {
  try {
    process.stderr.write(line + '\n');
  } catch {
    // A closed stderr must never take the sidecar down.
  }
}

function defaultSink(level: LogLevel, line: string): void {
  writeStderr(line);
}

function format(level: LogLevel, bindings: Record<string, unknown>, msg: string, fields?: Record<string, unknown>): string {
  const record = {
    t: new Date().toISOString(),
    level,
    msg: redactString(msg),
    ...(Object.keys(bindings).length ? { bind: redactValue(bindings) } : {}),
    ...(fields ? { fields: redactValue(fields) } : {}),
  };
  return JSON.stringify(record);
}

export function createLogger(bindings: Record<string, unknown> = {}, sink: LogSink = defaultSink): Logger {
  const emit = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[MIN_LEVEL]) return;
    sink(level, format(level, bindings, msg, fields));
  };
  return {
    trace: (m, f) => emit('trace', m, f),
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    child: (extra) => createLogger({ ...bindings, ...extra }, sink),
  };
}

/** Describe an unknown thrown value safely for a log field. */
export function errorFields(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return { error: err.message, name: err.name, stack: err.stack };
  }
  return { error: String(err) };
}
