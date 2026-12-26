/**
 * Secret redaction for everything the sidecar writes out.
 *
 * Two layers:
 *  1. Values the app knows are secret (a key just used for a request) are
 *     registered here and replaced by a fixed mask.
 *  2. Well-known credential shapes are masked even when unregistered, so a key
 *     pasted into a chat message or echoed by a tool cannot reach a log file.
 *
 * Redaction is a safety net, not a licence to log secrets: callers still must
 * never pass values in. The net exists so one mistake is not fatal.
 */
const MASK = '[redacted]';

/** Credential-shaped strings that are unsafe to print even if never registered. */
const TOKEN_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g, // OpenAI, Anthropic, OpenRouter style
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g, // Google API keys
  /\bxox[abp]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, // JWT
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
];

const known = new Set<string>();
const MAX_KNOWN = 256;

/**
 * Remember a secret value so it is masked everywhere. Values shorter than 6
 * characters are ignored: masking a common short string would mangle logs
 * without meaningfully protecting anything.
 */
export function addSecret(value: string | undefined | null): void {
  if (!value || value.length < 6) return;
  if (known.size >= MAX_KNOWN) {
    const oldest = known.values().next().value;
    if (oldest !== undefined) known.delete(oldest);
  }
  known.add(value);
}

export function forgetSecret(value: string | undefined | null): void {
  if (value) known.delete(value);
}

export function clearSecretsForTesting(): void {
  known.clear();
}

export function redactString(input: string): string {
  let out = input;
  for (const secret of known) {
    if (out.includes(secret)) out = out.split(secret).join(MASK);
  }
  for (const pattern of TOKEN_PATTERNS) {
    out = out.replace(pattern, MASK);
  }
  return out;
}

const MAX_DEPTH = 6;
const MAX_STRING = 4000;

/** Redact every string inside a value, without mutating it. Cycles are cut. */
export function redactValue<T>(value: T, depth = 0, seen = new WeakSet<object>()): T {
  if (depth > MAX_DEPTH) return MASK as unknown as T;
  if (typeof value === 'string') {
    return redactString(value.slice(0, MAX_STRING)) as unknown as T;
  }
  if (value === null || typeof value !== 'object') return value;

  const obj = value as unknown as object;
  if (seen.has(obj)) return MASK as unknown as T;
  seen.add(obj);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1, seen)) as unknown as T;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      stack: value.stack ? redactString(value.stack) : undefined,
    } as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    const looksSecret =
      lower.includes('key') ||
      lower.includes('token') ||
      lower.includes('secret') ||
      lower.includes('password') ||
      lower.includes('authorization');
    out[key] = looksSecret && typeof item === 'string' ? MASK : redactValue(item, depth + 1, seen);
  }
  return out as unknown as T;
}
