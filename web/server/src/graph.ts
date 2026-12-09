/**
 * Microsoft Graph as the server itself (app-only, client credentials) with the same app
 * registration as sign-in. For later features (calendar-driven joins, mailing the export to the
 * person who sent the bot); nothing calls it yet except tools/graph-probe.ts.
 *
 * Application permissions are granted in the app registration with admin consent; the token's
 * `roles` claim lists what was granted.
 */
import { clientCredentialsGrant } from "openid-client";
import { entraConfig, entraConfigured } from "./entra.js";

const GRAPH = "https://graph.microsoft.com";
const SCOPE = `${GRAPH}/.default`;
const EARLY_REFRESH_MS = 5 * 60_000;

let cached: { token: string; expiresAt: number } | null = null;
let inFlight: Promise<string> | null = null;

export function graphConfigured(): boolean {
  return entraConfigured();
}

/** App-only access token for Graph, cached until five minutes before it expires. */
export async function graphToken(force = false): Promise<string> {
  if (!force && cached && Date.now() < cached.expiresAt - EARLY_REFRESH_MS) return cached.token;
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const res = await clientCredentialsGrant(entraConfig(), { scope: SCOPE });
      cached = { token: res.access_token, expiresAt: Date.now() + (res.expires_in ?? 3600) * 1000 };
      return res.access_token;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/**
 * fetch() against Graph with the app token. `path` is relative to https://graph.microsoft.com
 * (`/v1.0/organization`) or a full Graph URL (an `@odata.nextLink`). A 401 refreshes the token
 * once and retries. The Response is returned as is; callers check `ok`.
 */
export async function graphFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const url = /^https:\/\//i.test(path) ? new URL(path) : new URL(path.startsWith("/") ? path : `/${path}`, GRAPH);
  if (url.origin !== GRAPH) throw new Error(`graphFetch only calls ${GRAPH}`);
  const call = async (token: string) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    return fetch(url, { ...init, headers });
  };
  const res = await call(await graphToken());
  if (res.status !== 401) return res;
  return call(await graphToken(true));
}
