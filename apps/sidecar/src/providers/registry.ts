/**
 * Turns a stored provider row into an adapter.
 *
 * The key is passed in per turn by the shell, which reads it from Credential
 * Manager. It exists in this process only for the duration of the call that
 * needs it and is never written anywhere.
 */
import type { ProviderConfig } from '@meldova/shared';
import { SdkAdapter } from './adapters';
import { StubAdapter } from './stub';
import { addSecret } from '../redact';
import type { ProviderAdapter } from './types';

/** Resolves provider ids without holding keys. */
export class AdapterRegistry {
  #lookup: (id: string) => Promise<ProviderConfig | null>;
  #stub: StubAdapter | null;

  constructor(options: {
    lookup: (id: string) => Promise<ProviderConfig | null>;
    /** Test hook: when set, every provider resolves to the stub. */
    stubMode?: boolean;
  }) {
    this.#lookup = options.lookup;
    this.#stub = options.stubMode ? new StubAdapter() : null;
  }

  async resolve(providerId: string, apiKey: string | null): Promise<ProviderAdapter> {
    if (this.#stub) return this.#stub;

    const provider = await this.#lookup(providerId);
    if (!provider) throw new Error(`unknown provider: ${providerId}`);
    if (!provider.enabled) throw new Error(`provider ${providerId} is disabled`);
    if (apiKey) addSecret(apiKey);

    return new SdkAdapter({
      id: provider.id,
      kind: provider.kind,
      label: provider.label,
      baseUrl: provider.baseUrl,
      defaultModel: provider.defaultModel,
      apiKey,
      vision: provider.vision,
      tools: provider.tools,
    });
  }
}
