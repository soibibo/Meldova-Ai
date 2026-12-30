/**
 * Provider configuration.
 *
 * A provider is a *connection*, not a secret: it records where to send requests
 * and which model to default to. The key lives in Windows Credential Manager
 * under provider/<id>/api_key and is never part of this record.
 *
 * "Any API" means any endpoint matching one of these kinds. A custom provider
 * is simply an `openai-compatible` (or `anthropic`, `google`) record with a
 * base URL you supply.
 */
import { z } from 'zod';

export const ProviderKind = z.enum(['openai', 'openai-compatible', 'anthropic', 'google']);
export type ProviderKind = z.infer<typeof ProviderKind>;

/** Lowercase slug; safe inside a Credential Manager target name. */
export const ProviderSlug = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[a-z][a-z0-9_-]*$/, 'use lowercase letters, digits, - and _');

export const ProviderLabel = z.string().trim().min(1).max(60);

/**
 * Split a base URL without depending on the platform `URL` class, so this
 * module runs unchanged in the webview, the sidecar and tests.
 */
export function parseBaseUrl(value: string): { protocol: 'http' | 'https'; host: string } | null {
  const match = /^(https?):\/\/([^/?#]+)/i.exec(value.trim());
  if (!match) return null;
  const protocol = match[1]?.toLowerCase() as 'http' | 'https';
  const host = (match[2] ?? '').toLowerCase().replace(/:\d+$/, '');
  if (!host) return null;
  return { protocol, host };
}

function isLocalHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local');
}

/** http(s) only. Plain http is allowed but the UI warns for non-local hosts. */
export const BaseUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => parseBaseUrl(value) !== null, 'enter a full http:// or https:// URL');

export const ProviderConfig = z.object({
  id: ProviderSlug,
  kind: ProviderKind,
  label: ProviderLabel,
  /** Required for openai-compatible; optional for vendor kinds. */
  baseUrl: BaseUrl.nullable(),
  defaultModel: z.string().trim().max(200).nullable(),
  /** True when a key exists in the OS store. Never the key itself. */
  hasKey: z.boolean(),
  enabled: z.boolean(),
  /** True for the built-in presets, which cannot be deleted. */
  builtin: z.boolean(),
  /** Vision capability, editable by user because compatible endpoints vary. */
  vision: z.boolean().default(true),
  /** Tools capability, editable by user because compatible endpoints vary. */
  tools: z.boolean().default(false),
  createdAt: z.string(),
});
export type ProviderConfig = z.infer<typeof ProviderConfig>;

export const ProviderUpsert = z
  .object({
    id: ProviderSlug,
    kind: ProviderKind,
    label: ProviderLabel,
    baseUrl: BaseUrl.nullable(),
    defaultModel: z.string().trim().max(200).nullable(),
    enabled: z.boolean().default(true),
    /** Vision capability, editable for openai-compatible endpoints. */
    vision: z.boolean().default(true),
    /** Tools capability, editable for compatible endpoints. */
    tools: z.boolean().default(false),
  })
  .refine((p) => p.kind !== 'openai-compatible' || p.baseUrl !== null, {
    message: 'a compatible endpoint needs a base URL',
    path: ['baseUrl'],
  });
export type ProviderUpsert = z.infer<typeof ProviderUpsert>;

/** Presets offered when adding a provider. A custom entry is the last one. */
export interface ProviderPreset {
  kind: ProviderKind;
  label: string;
  baseUrl: string | null;
  /** Fixed ids for the vendor presets so their keys keep working. */
  id: string;
  /** Suggested model, editable by the user. */
  model: string | null;
  /** Vision capability, overridable per preset. */
  vision?: boolean;
  /** Tools capability, overridable per preset. */
  tools?: boolean;
  note: string;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'openai',
    kind: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5.2',
    vision: true,
    note: 'Official OpenAI API',
  },
  {
    id: 'anthropic',
    kind: 'anthropic',
    label: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-5-6',
    vision: true,
    note: 'Claude models, official API',
  },
  {
    id: 'openrouter',
    kind: 'openai-compatible',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: null,
    vision: true,
    note: 'One key, many models',
  },
  {
    id: 'google',
    kind: 'google',
    label: 'Google AI Studio',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-3-pro',
    vision: true,
    note: 'Gemini models',
  },
  {
    id: 'groq',
    kind: 'openai-compatible',
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: null,
    vision: true,
    note: 'Fast open-weight models',
  },
  {
    id: 'ollama',
    kind: 'openai-compatible',
    label: 'Ollama (local)',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: null,
    vision: true,
    note: 'Local models, no key needed',
  },
  {
    id: 'lmstudio',
    kind: 'openai-compatible',
    label: 'LM Studio (local)',
    baseUrl: 'http://127.0.0.1:1234/v1',
    model: null,
    vision: true,
    note: 'Local models, no key needed',
  },
];

export const BUILTIN_PROVIDER_IDS = new Set(PROVIDER_PRESETS.map((preset) => preset.id));

/** Providers that accept an empty key (local runtimes usually need none). */
export function keyIsOptional(kind: ProviderKind, baseUrl: string | null): boolean {
  if (kind === 'openai' || kind === 'anthropic' || kind === 'google') return false;
  if (!baseUrl) return false;
  const parsed = parseBaseUrl(baseUrl);
  return parsed !== null && isLocalHost(parsed.host);
}

/**
 * True when a key would travel unencrypted to a host that is not this machine.
 * The UI warns in this case; it does not block (a LAN server may be intended).
 */
export function isInsecureRemote(baseUrl: string | null): boolean {
  if (!baseUrl) return false;
  const parsed = parseBaseUrl(baseUrl);
  if (!parsed || parsed.protocol !== 'http') return false;
  return !isLocalHost(parsed.host);
}

/** Turn a free-text label into a safe, unique provider id. */
export function slugifyProviderId(label: string, taken: Iterable<string> = []): string {
  const base =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
      .replace(/^[^a-z]+/, '') || 'provider';
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}
