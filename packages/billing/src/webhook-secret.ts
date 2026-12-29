import { ConfigError } from "@caisson-sh/kernel";

/**
 * Refuse an empty signing secret before any signature is computed. HMAC accepts an empty key, so with
 * a missing setting read as "" anyone could sign a webhook that passes. `secret` is the key material
 * the signature uses: the configured text, or the decoded bytes where the provider's secret is base64.
 */
export function assertWebhookSecret(
  provider: string,
  secret: string | Buffer,
): void {
  // Only text can be blank. Decoded bytes that happen to be spaces are a key like any other.
  if ((typeof secret === "string" ? secret.trim() : secret).length === 0) {
    throw new ConfigError(
      `${provider} webhook secret is empty: set it before accepting webhooks`,
    );
  }
}
