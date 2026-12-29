// Lane transport identity and registry key resolution (zero vendor SDK imports).
import type { ProviderV4 } from "@ai-sdk/provider";
import {
  resolveProvider,
  type AiSettings,
  type ProviderConfig,
} from "@caisson-sh/ai-config";
import { ValidationError } from "@caisson-sh/kernel";

export const REGISTRY_SEPARATOR = "\0";
export const LANE_PROVIDER_PREFIX = "lane:";

export function laneProviderKey(lane: string): string {
  return `${LANE_PROVIDER_PREFIX}${lane}`;
}

/**
 * Canonical transport identity for a lane config. Two lanes that share a provider name but differ
 * in endpoint, credentials, region, API version, or private-URL opt-in MUST NOT share a client.
 */
export function providerTransportKey(cfg: ProviderConfig): string {
  return JSON.stringify([
    cfg.provider,
    cfg.apiKeyEnv ?? null,
    cfg.apiSecretEnv ?? null,
    cfg.baseUrl ?? null,
    cfg.region ?? null,
    cfg.apiVersion ?? null,
    cfg.allowPrivateBaseUrl ?? false,
  ]);
}

/**
 * Resolve the key to look up inside a `createProviderRegistry` map. Checks `cfg.provider` first so
 * explicit provider-keyed maps and overrides (`{ ...defaultProviders(settings), openai: proxy }`)
 * always win when unambiguous, and otherwise routes to `lane:<lane>` (as built by
 * `defaultProviders`) so lanes sharing a provider with distinct transport settings stay isolated
 * and a lane named after a different provider never hits the wrong client.
 */
export function resolveRegistryProviderKey(
  settings: AiSettings,
  providers: Record<string, ProviderV4>,
  lane: string,
): { readonly key: string; readonly model: string } {
  const cfg = resolveProvider(settings, lane);
  if (cfg.keySource === "tenant") {
    throw new ValidationError(
      `lane "${lane}" uses keySource "tenant" (BYOK) and cannot be resolved with a platform provider registry — use buildByokResolver`,
      { lane, provider: cfg.provider },
    );
  }
  if (Object.hasOwn(providers, cfg.provider)) {
    const targetTransport = providerTransportKey(cfg);
    for (const [otherLane, otherCfg] of Object.entries(settings.lanes)) {
      if (otherCfg.keySource === "tenant") continue;
      if (otherCfg.provider !== cfg.provider) continue;
      if (providerTransportKey(otherCfg) !== targetTransport) {
        throw new ValidationError(
          `multiple lanes share provider "${cfg.provider}" with different transport settings ("${lane}" vs "${otherLane}"); remove "${cfg.provider}" and set it for each lane as \`lane:<name>\` (defaultProviders(settings) does this)`,
          { lane, otherLane, provider: cfg.provider },
        );
      }
    }
    return { key: cfg.provider, model: cfg.model };
  }
  const key = laneProviderKey(lane);
  if (key.includes(REGISTRY_SEPARATOR)) {
    throw new ValidationError("AI lane name must not contain NUL bytes", {
      lane,
    });
  }
  return { key, model: cfg.model };
}
