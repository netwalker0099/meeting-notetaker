/**
 * Sign-in with Microsoft Entra ID (OpenID Connect, authorization code with PKCE), restricted to
 * one tenant, one mail domain and optionally one group.
 *
 * Off unless AUTH_CLIENT_ID is set: then every route behaves as before and `req.user` is null.
 * On: `/api/*` (except `/api/health`), the export and the `/ws/*` upgrade need a session; the
 * static client stays public so it can draw the sign-in screen.
 *
 * Routes: GET /auth/login, GET /auth/callback, POST /auth/logout. GET /api/me (who am I, with
 * roles) is in users-routes.ts, which also enforces the roles (access.ts).
 *
 * The session is a signed cookie (session.ts) holding only sub, name, email and the app roles
 * from the ID token's `roles` claim, 12 hours. Roles are read at sign-in: a role assigned or
 * removed in Entra takes effect at the next sign-in (admin overrides on the Admin page at once). The login
 * transaction (PKCE verifier, state, nonce) rides in a second signed cookie scoped to /auth for ten
 * minutes, so the server keeps no session store and a restart signs nobody out.
 */
import "dotenv/config";
import cookie from "@fastify/cookie";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  authorizationCodeGrant,
  buildAuthorizationUrl,
  calculatePKCECodeChallenge,
  randomNonce,
  randomPKCECodeVerifier,
  randomState,
} from "openid-client";
import { ENTRA, entraConfig } from "./entra.js";
import { CookieSigner, type Signed } from "./session.js";
import { TLS_ENABLED } from "./tls.js";

export interface SessionUser {
  sub: string;
  name: string;
  email: string;
  /** Entra app roles from the ID token at sign-in (values as typed in the portal). */
  roles: string[];
}

declare module "fastify" {
  interface FastifyRequest {
    /** The signed-in person, or null (auth off, or no valid session). */
    user: SessionUser | null;
  }
}

export const SESSION_COOKIE = "notetaker_session";
const TX_COOKIE = "notetaker_login";
const SESSION_SECONDS = 12 * 60 * 60;
const TX_SECONDS = 10 * 60;
const SCOPE = "openid profile email";

interface SessionPayload extends Signed, SessionUser {}
interface TxPayload extends Signed {
  verifier: string;
  state: string;
  nonce: string;
}

export function authEnabled(): boolean {
  return Boolean(ENTRA.clientId);
}

/** Settings checked once at startup when auth is on; a half-configured server refuses to start. */
function settings() {
  const missing = ["AUTH_TENANT_ID", "AUTH_CLIENT_SECRET", "AUTH_SESSION_SECRET"].filter((k) => !process.env[k]);
  const publicUrl = (process.env.PUBLIC_URL ?? "").replace(/\/+$/, "");
  const redirectUri = process.env.AUTH_REDIRECT_URI || (publicUrl ? `${publicUrl}/auth/callback` : "");
  if (!redirectUri) missing.push("PUBLIC_URL (or AUTH_REDIRECT_URI)");
  if (missing.length) throw new Error(`AUTH_CLIENT_ID is set, so sign-in is on, but these are missing: ${missing.join(", ")}`);
  const secret = process.env.AUTH_SESSION_SECRET!;
  if (secret.length < 32) throw new Error("AUTH_SESSION_SECRET must be at least 32 characters (e.g. 48 random bytes, base64)");
  entraConfig(); // validates the tenant id
  const redirect = new URL(redirectUri);
  return {
    redirectUri: redirect,
    secure: TLS_ENABLED || redirect.protocol === "https:",
    domain: (process.env.AUTH_ALLOWED_DOMAIN || "example.com").trim().toLowerCase().replace(/^@/, ""),
    group: (process.env.AUTH_ALLOWED_GROUP ?? "").trim().toLowerCase(),
    session: new CookieSigner(secret, "session"),
    tx: new CookieSigner(secret, "login"),
  };
}

/**
 * Whether a request needs a session. The matched route pattern is checked as well as the raw
 * path, so an encoded path that the router decodes onto an /api route cannot slip past.
 */
function isProtected(req: FastifyRequest): boolean {
  const paths = [req.url.split("?")[0], req.routeOptions.url ?? ""];
  if (paths.some((p) => p === "/api/health")) return false;
  return paths.some((p) => p.startsWith("/api/") || p.startsWith("/ws/"));
}

export interface AuthOptions {
  /** Called after every successful sign-in (users.ts upserts the person). */
  onSignIn?: (user: SessionUser) => void;
}

export async function registerAuth(app: FastifyInstance, opts: AuthOptions = {}): Promise<void> {
  app.decorateRequest("user", null);
  await app.register(cookie);

  if (!authEnabled()) {
    app.log.warn("AUTH_CLIENT_ID not set: sign-in is OFF, anyone who can reach this port can use the app");
    return;
  }

  const cfg = settings();
  const cookieBase = { httpOnly: true, sameSite: "lax" as const, secure: cfg.secure };

  app.addHook("onRequest", async (req, reply) => {
    const s = cfg.session.verify<SessionPayload>(req.cookies[SESSION_COOKIE]);
    req.user = s ? { sub: s.sub, name: s.name, email: s.email, roles: Array.isArray(s.roles) ? s.roles.map(String) : [] } : null;
    if (!isProtected(req)) return;
    if (req.url.startsWith("/ws/") || (req.routeOptions.url ?? "").startsWith("/ws/")) {
      // Cross-site WebSocket hijacking: pin the Origin of the upgrade to this server's own host.
      const origin = req.headers.origin;
      if (origin && originHost(origin) !== req.headers.host) return reply.status(403).send({ error: "cross-origin WebSocket refused" });
    }
    if (!req.user) return reply.status(401).send({ error: "sign in required" });
  });

  const fail = (reply: FastifyReply, code: string) => {
    reply.clearCookie(TX_COOKIE, { ...cookieBase, path: "/auth" });
    return reply.redirect(`/?signin_error=${encodeURIComponent(code)}`);
  };

  app.get("/auth/login", async (req, reply) => {
    // The login cookie must be set on the host the callback returns to: someone who opened the app
    // by IP address or short name is sent to the registered host first, and stays there afterwards.
    if (req.headers.host?.toLowerCase() !== cfg.redirectUri.host.toLowerCase()) {
      return reply.redirect(`${cfg.redirectUri.origin}/auth/login`);
    }
    const verifier = randomPKCECodeVerifier();
    const state = randomState();
    const nonce = randomNonce();
    const url = buildAuthorizationUrl(entraConfig(), {
      redirect_uri: cfg.redirectUri.href,
      scope: SCOPE,
      code_challenge: await calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
      state,
      nonce,
      // Office machines are shared: always let the person pick the account.
      prompt: "select_account",
    });
    reply.setCookie(TX_COOKIE, cfg.tx.sign<TxPayload>({ verifier, state, nonce, exp: now() + TX_SECONDS }), {
      ...cookieBase,
      path: "/auth",
      maxAge: TX_SECONDS,
    });
    return reply.redirect(url.href);
  });

  app.get("/auth/callback", async (req, reply) => {
    const tx = cfg.tx.verify<TxPayload>(req.cookies[TX_COOKIE]);
    const query = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
    const params = new URLSearchParams(query);
    if (params.get("error")) {
      req.log.warn({ error: params.get("error") }, "sign-in: Entra returned an error");
      return fail(reply, params.get("error") === "access_denied" ? "denied" : "failed");
    }
    if (!tx) return fail(reply, "expired");
    // The token request must carry exactly the redirect URI that was registered and sent.
    const current = new URL(cfg.redirectUri.href);
    current.search = query;
    let claims: Record<string, unknown> | undefined;
    try {
      const tokens = await authorizationCodeGrant(entraConfig(), current, {
        pkceCodeVerifier: tx.verifier,
        expectedState: tx.state,
        expectedNonce: tx.nonce,
        idTokenExpected: true,
      });
      claims = tokens.claims() as Record<string, unknown> | undefined;
    } catch (err) {
      const e = err as Error & { cause?: unknown };
      const cause = e.cause instanceof Error ? e.cause.message : undefined;
      req.log.warn({ reason: e.message, cause }, "sign-in: code exchange or token validation failed");
      return fail(reply, "failed");
    }
    if (!claims || claims.tid !== ENTRA.tenantId.toLowerCase()) return fail(reply, "tenant");

    const email = String(claims.preferred_username ?? claims.email ?? "").toLowerCase();
    if (!email.endsWith(`@${cfg.domain}`)) {
      req.log.warn({ domain: email.split("@")[1] ?? "" }, "sign-in refused: account outside the allowed domain");
      return fail(reply, "domain");
    }
    if (cfg.group) {
      const groups = Array.isArray(claims.groups) ? (claims.groups as string[]).map((g) => g.toLowerCase()) : null;
      // No groups claim at all (not configured, or over the 200-group limit): refuse rather than guess.
      if (!groups || !groups.includes(cfg.group)) {
        req.log.warn({ groupsClaim: groups !== null }, "sign-in refused: not in AUTH_ALLOWED_GROUP");
        return fail(reply, "group");
      }
    }

    const user: SessionUser = {
      sub: String(claims.sub),
      name: String(claims.name ?? email),
      email,
      // App roles assigned to the person (directly or through a group) for this app registration.
      roles: Array.isArray(claims.roles) ? (claims.roles as unknown[]).map(String).slice(0, 20) : [],
    };
    reply.clearCookie(TX_COOKIE, { ...cookieBase, path: "/auth" });
    reply.setCookie(SESSION_COOKIE, cfg.session.sign<SessionPayload>({ ...user, exp: now() + SESSION_SECONDS }), {
      ...cookieBase,
      path: "/",
      maxAge: SESSION_SECONDS,
    });
    try {
      opts.onSignIn?.(user);
    } catch (err) {
      req.log.warn({ err: (err as Error).message }, "sign-in: could not record the person");
    }
    req.log.info({ email, roles: user.roles }, "signed in");
    return reply.redirect("/");
  });

  app.post("/auth/logout", async (_req, reply) => {
    reply.clearCookie(SESSION_COOKIE, { ...cookieBase, path: "/" });
    return reply.status(204).send();
  });
}

function originHost(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}
