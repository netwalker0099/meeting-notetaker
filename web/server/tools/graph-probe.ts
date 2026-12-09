/**
 * Self-test for the app-only Graph helper (src/graph.ts): gets a client-credentials token with the
 * sign-in app registration and reads GET /v1.0/organization.
 *
 *   npx tsx tools/graph-probe.ts      (from web/server, with AUTH_TENANT_ID / AUTH_CLIENT_ID /
 *                                      AUTH_CLIENT_SECRET in .env)
 *
 * Prints the tenant's display name, plus the token's tenant id and granted application roles (never
 * the token). Reading /organization app-only needs the Organization.Read.All application permission
 * (or Directory.Read.All) with admin consent; without it the token step still proves the secret works.
 */
import "dotenv/config";
import { graphConfigured, graphFetch, graphToken } from "../src/graph.js";

if (!graphConfigured()) {
  console.error("Not configured: set AUTH_TENANT_ID, AUTH_CLIENT_ID and AUTH_CLIENT_SECRET in server/.env");
  process.exit(2);
}

let token: string;
try {
  token = await graphToken();
} catch (err) {
  const e = err as Error & { error?: string; error_description?: string };
  console.error(`Token request failed: ${e.message}`);
  if (e.error) console.error(`${e.error}: ${(e.error_description ?? "").split(/\r?\n/)[0]}`);
  console.error("Check the tenant id, client id and that the client secret has not expired.");
  process.exit(1);
}
const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { tid?: string; roles?: string[]; app_displayname?: string };
console.log(`token ok: app "${claims.app_displayname ?? "?"}", tenant ${claims.tid ?? "?"}`);
console.log(`application roles granted: ${claims.roles?.length ? claims.roles.join(", ") : "(none)"}`);

const res = await graphFetch("/v1.0/organization?$select=id,displayName,verifiedDomains");
if (!res.ok) {
  const body = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
  console.error(`GET /v1.0/organization -> ${res.status} ${body.error?.code ?? ""}: ${body.error?.message ?? ""}`);
  if (res.status === 403) console.error("Grant the Organization.Read.All application permission with admin consent, then retry.");
  process.exit(1);
}
const org = ((await res.json()) as { value: { id: string; displayName: string; verifiedDomains?: { name: string; isDefault: boolean }[] }[] }).value[0];
console.log(`tenant: ${org.displayName} (${org.id})`);
const def = org.verifiedDomains?.find((d) => d.isDefault)?.name;
if (def) console.log(`default domain: ${def}`);
