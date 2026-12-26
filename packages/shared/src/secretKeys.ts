/**
 * Naming rules for secrets stored in the Windows Credential Manager.
 *
 * Both the Rust shell and the sidecar must agree on these names, but neither
 * ever writes a key value anywhere except the credential store.
 */
export const SECRET_SERVICE = 'meldova';

/** Provider ids are lowercase slugs so they are safe inside a credential target. */
export const ProviderId = /^[a-z][a-z0-9_-]{0,40}$/;

export type SecretKind =
  | { kind: 'provider'; provider: string; field?: string }
  | { kind: 'settings'; name: string };

const SETTINGS_NAME = /^[a-z][a-z0-9_.-]{0,60}$/;

/** The account name used inside the credential target. */
export function secretAccount(secret: SecretKind): string {
  if (secret.kind === 'provider') {
    if (!ProviderId.test(secret.provider)) {
      throw new Error(`invalid provider id: ${secret.provider}`);
    }
    const field = secret.field ?? 'api_key';
    if (!ProviderId.test(field)) throw new Error(`invalid secret field: ${field}`);
    return `provider/${secret.provider}/${field}`;
  }
  if (!SETTINGS_NAME.test(secret.name)) throw new Error(`invalid settings secret: ${secret.name}`);
  return `settings/${secret.name}`;
}

/** Credential Manager targets are limited in length; keep them short and stable. */
export function secretTarget(secret: SecretKind): string {
  return `${SECRET_SERVICE}:${secretAccount(secret)}`;
}

/** A shape for tests and UI labels: never contains a value. */
export const SecretRef = {
  account: secretAccount,
  target: secretTarget,
};
