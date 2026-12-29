// WorkOS SSO transport seam. Sign-in scope ONLY — org provisioning and SCIM belong elsewhere. This
// module is framework-agnostic: it builds the WorkOS AuthKit/SSO authorization URL and exchanges
// the callback `code` for the authenticated user's id + email over api.workos.com. Your app wires
// these two functions into its own auth runtime, for example better-auth's genericOAuth plugin.
//
// Lives in @caisson-sh/org-controls rather than @caisson-sh/auth: SSO is an org-level surface, so
// it belongs with the org module rather than the auth substrate.
import {
  AuthnError,
  ConfigError,
  InternalError,
  fetchWithTimeout,
  parseStrict,
} from "@caisson-sh/kernel";
import { z } from "zod";

export interface WorkosSsoConfig {
  clientId: string;
  /** The WorkOS API key — sent as `client_secret` in the token exchange, never a module constant. */
  apiKey: string;
  /** The required WorkOS Connection id for the customer's SSO connection. */
  connectionId: string;
  redirectUri: string;
}

export interface WorkosSsoProfile {
  userId: string;
  /** Email returned by the identity provider. WorkOS does not verify email ownership: compare
   *  `organizationId` or `connectionId` before linking this profile to an existing user. */
  email: string;
  /** The WorkOS Connection id that authenticated this user (always returned by WorkOS). */
  connectionId: string;
  /** The WorkOS Organization id, when the connection belongs to an organization. */
  organizationId?: string;
}

/** The transport seam better-auth's SSO wiring needs: build the redirect, resolve the callback. */
export interface WorkosSsoProvider {
  authorizationUrl(state: string): string;
  exchangeCode(code: string): Promise<WorkosSsoProfile>;
}

const AUTHORIZE_ENDPOINT = "https://api.workos.com/sso/authorize";
const TOKEN_ENDPOINT = "https://api.workos.com/sso/token";

// WorkOS "Get a Profile and Token" response shape (docs.workos.com/reference/sso/profile).
// Required fields fail closed; unknown third-party fields are ignored rather than breaking sign-in
// when WorkOS adds optional profile attributes, and nullable `organization_id` is tolerated.
const tokenResponseSchema = z.object({
  access_token: z.string(),
  profile: z.object({
    object: z.literal("profile"),
    id: z.string().min(1),
    connection_id: z.string().min(1),
    connection_type: z.string(),
    organization_id: z.string().nullable().optional(),
    email: z.string().min(1),
    first_name: z.string().nullable().optional(),
    last_name: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
    idp_id: z.string(),
    role: z.unknown().optional(),
    custom_attributes: z.unknown().optional(),
  }),
});

/**
 * The WorkOS SSO driver. Config is injected — the package never reads `WORKOS_*` env itself; the
 * caller env-gates and passes config, exactly like the Resend/Paddle/Trigger.dev drivers. Fails
 * closed with `ConfigError` at construction when required config is missing, rather than at the
 * first call.
 */
const LOOPBACK_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function createWorkosSsoProvider(
  config: WorkosSsoConfig,
): WorkosSsoProvider {
  if (
    (config.clientId ?? "").trim().length === 0 ||
    (config.apiKey ?? "").trim().length === 0 ||
    (config.redirectUri ?? "").trim().length === 0 ||
    (config.connectionId ?? "").trim().length === 0
  ) {
    throw new ConfigError(
      "createWorkosSsoProvider requires `clientId`, `apiKey`, `connectionId`, and `redirectUri`",
    );
  }
  let parsedRedirectUri: URL;
  try {
    parsedRedirectUri = new URL(config.redirectUri);
  } catch {
    throw new ConfigError(
      "createWorkosSsoProvider requires a valid https (or loopback http) `redirectUri`",
    );
  }
  const isHttps = parsedRedirectUri.protocol === "https:";
  const isLoopbackHttp =
    parsedRedirectUri.protocol === "http:" &&
    LOOPBACK_HTTP_HOSTS.has(parsedRedirectUri.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    throw new ConfigError(
      "createWorkosSsoProvider requires an https `redirectUri` (or http on localhost, 127.0.0.1, or [::1])",
    );
  }
  if (parsedRedirectUri.username !== "" || parsedRedirectUri.password !== "") {
    throw new ConfigError(
      "createWorkosSsoProvider `redirectUri` must not contain credentials",
    );
  }
  const connectionId = config.connectionId.trim();

  return {
    authorizationUrl(state: string): string {
      const params = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        response_type: "code",
        state,
        connection: connectionId,
      });
      return `${AUTHORIZE_ENDPOINT}?${params.toString()}`;
    },

    async exchangeCode(code: string): Promise<WorkosSsoProfile> {
      const res = await fetchWithTimeout(TOKEN_ENDPOINT, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_id: config.clientId,
          client_secret: config.apiKey,
          code,
          grant_type: "authorization_code",
        }),
      });
      if (!res.ok) {
        // Do NOT include the response body — it can echo the client secret or user PII.
        throw new InternalError("WorkOS SSO code exchange failed");
      }
      const data = parseStrict(tokenResponseSchema, await res.json());
      if (data.profile.connection_id !== connectionId) {
        throw new AuthnError("WorkOS SSO profile connection_id mismatch");
      }
      return {
        userId: data.profile.id,
        email: data.profile.email,
        connectionId: data.profile.connection_id,
        ...(typeof data.profile.organization_id === "string" &&
        data.profile.organization_id.length > 0
          ? { organizationId: data.profile.organization_id }
          : {}),
      };
    },
  };
}
