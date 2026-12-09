/**
 * The Microsoft Entra ID app registration this server signs users in with (auth.ts) and calls
 * Microsoft Graph as (graph.ts). One registration serves both: delegated sign-in for people,
 * client credentials for the server's own Graph calls.
 *
 * The endpoints are fixed for a single-tenant Entra app, so they are written out instead of fetched
 * from the discovery document: startup does not depend on reaching login.microsoftonline.com, and
 * the issuer is pinned to the one tenant.
 */
import "dotenv/config";
import { Configuration } from "openid-client";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ENTRA = {
  tenantId: (process.env.AUTH_TENANT_ID ?? "").trim(),
  clientId: (process.env.AUTH_CLIENT_ID ?? "").trim(),
  clientSecret: process.env.AUTH_CLIENT_SECRET ?? "",
};

/** Tenant id, client id and secret are all present (the minimum for either sign-in or Graph). */
export function entraConfigured(): boolean {
  return Boolean(ENTRA.tenantId && ENTRA.clientId && ENTRA.clientSecret);
}

let config: Configuration | null = null;

/** openid-client configuration for the tenant's v2.0 endpoints. Throws when not configured. */
export function entraConfig(): Configuration {
  if (config) return config;
  if (!entraConfigured()) throw new Error("Entra ID is not configured: set AUTH_TENANT_ID, AUTH_CLIENT_ID and AUTH_CLIENT_SECRET");
  if (!GUID.test(ENTRA.tenantId)) {
    // A domain (example.com) works for the endpoints but not as the token issuer, which always carries the GUID.
    throw new Error("AUTH_TENANT_ID must be the tenant's directory (tenant) id, a GUID, not a domain name");
  }
  const base = `https://login.microsoftonline.com/${ENTRA.tenantId}`;
  config = new Configuration(
    {
      issuer: `${base}/v2.0`,
      authorization_endpoint: `${base}/oauth2/v2.0/authorize`,
      token_endpoint: `${base}/oauth2/v2.0/token`,
      jwks_uri: `${base}/discovery/v2.0/keys`,
      end_session_endpoint: `${base}/oauth2/v2.0/logout`,
    },
    ENTRA.clientId,
    ENTRA.clientSecret,
  );
  return config;
}
