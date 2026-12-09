/**
 * Optional TLS. Entra ID only accepts plain-http redirect URIs for localhost, and the office reaches
 * this server by LAN address or host name, so sign-in needs https there. Set either
 * TLS_CERT + TLS_KEY (PEM files; the cert file may carry the chain) or TLS_PFX (PKCS#12, as the
 * Windows CA exports it) with TLS_PASSPHRASE when the key is protected. With none set the server
 * stays on plain http, as before. WebSockets follow automatically (wss on the same port).
 *
 * Hot reload (PEM only): watchTls() polls TLS_CERT / TLS_KEY and swaps the server's secure context
 * when they change, so a certbot renewal (tools/mac-certbot) takes effect without a restart.
 */
import { X509Certificate, createPrivateKey } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { ServerOptions } from "node:https";
import type { SecureContextOptions } from "node:tls";

function file(p: string): Buffer {
  return readFileSync(resolve(process.cwd(), p));
}

function load(): ServerOptions | null {
  const { TLS_CERT, TLS_KEY, TLS_PFX, TLS_PASSPHRASE } = process.env;
  const passphrase = TLS_PASSPHRASE || undefined;
  if (TLS_PFX) return { pfx: file(TLS_PFX), passphrase };
  if (TLS_CERT || TLS_KEY) {
    if (!TLS_CERT || !TLS_KEY) throw new Error("TLS: set both TLS_CERT and TLS_KEY (or TLS_PFX)");
    return { cert: file(TLS_CERT), key: file(TLS_KEY), passphrase };
  }
  return null;
}

const options = load();

export const TLS_ENABLED = options !== null;

/**
 * Spread into the Fastify factory options. Typed as an empty object on purpose: Fastify's typings
 * pick the http or https server type from the literal options, and the rest of the app is written
 * against the default (http) instance type; at runtime the https server behaves the same for us.
 */
export function tlsServerOptions(): object {
  return options ? { https: options } : {};
}

// ---- hot reload ---------------------------------------------------------------------------------

export interface TlsLog {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
}

/** The part of an https.Server (tls.Server) the watcher uses. */
export interface SecureContextServer {
  setSecureContext: (options: SecureContextOptions) => void;
}

export interface TlsWatchOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

/**
 * Identity of a file as the watcher sees it: the resolved target (certbot's live/*.pem are symlinks
 * into archive/, and a renewal re-points them) plus its size and mtime. Resolved on every poll.
 */
function fingerprint(p: string): string {
  const real = realpathSync(p);
  const st = statSync(real);
  return `${real}|${st.size}|${st.mtimeMs}`;
}

/** Validate a PEM cert/key pair; returns the cert's expiry or throws with a short reason. */
export function checkPair(cert: Buffer, key: Buffer, passphrase: string | undefined, now = Date.now()): string {
  const x = new X509Certificate(cert);
  const validTo = new Date(x.validTo);
  if (!(validTo.getTime() > now)) throw new Error(`certificate expired ${validTo.toISOString()}`);
  if (!x.checkPrivateKey(createPrivateKey({ key, passphrase }))) throw new Error("private key does not match the certificate");
  return validTo.toISOString();
}

/**
 * One poller for TLS_CERT + TLS_KEY. `poll()` compares the fingerprints with the last poll; on a
 * change it reads both files, checks the pair (not expired, key matches) and calls
 * server.setSecureContext. A bad pair (e.g. a poll that lands between certbot re-pointing the two
 * symlinks) logs a warning and keeps the old context; the next change is tried again.
 */
export class TlsWatcher {
  private last: string | null;
  private readonly certPath: string;
  private readonly keyPath: string;
  private readonly passphrase: string | undefined;
  private readonly now: () => number;

  constructor(
    private readonly server: SecureContextServer,
    private readonly log: TlsLog,
    certPath: string,
    keyPath: string,
    opts: { passphrase?: string; now?: () => number } = {},
  ) {
    this.certPath = resolve(process.cwd(), certPath);
    this.keyPath = resolve(process.cwd(), keyPath);
    this.passphrase = opts.passphrase || undefined;
    this.now = opts.now ?? Date.now;
    this.last = this.current();
  }

  private current(): string | null {
    try {
      return `${fingerprint(this.certPath)} + ${fingerprint(this.keyPath)}`;
    } catch {
      return null; // missing mid-swap; treated as "changed" once it is back
    }
  }

  /** Returns true when a new context was installed. */
  poll(): boolean {
    const fp = this.current();
    if (fp === null || fp === this.last) return false;
    this.last = fp;
    let cert: Buffer, key: Buffer;
    try {
      cert = readFileSync(this.certPath);
      key = readFileSync(this.keyPath);
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, "TLS certificate changed but could not be read; keeping the current one");
      return false;
    }
    let expires: string;
    try {
      expires = checkPair(cert, key, this.passphrase, this.now());
    } catch (err) {
      this.log.warn({ cert: this.certPath, reason: (err as Error).message }, "TLS certificate changed but was rejected; keeping the current one");
      return false;
    }
    try {
      this.server.setSecureContext({ cert, key, passphrase: this.passphrase });
    } catch (err) {
      this.log.warn({ reason: (err as Error).message }, "TLS setSecureContext failed; keeping the current certificate");
      return false;
    }
    this.log.info({ cert: this.certPath, expires }, "TLS certificate reloaded");
    return true;
  }
}

/**
 * Start polling TLS_CERT / TLS_KEY every TLS_RELOAD_POLL_SEC (default 60; 0 turns it off). No-op
 * without both PEM paths (TLS_PFX is not watched) or when the server cannot swap contexts.
 * Returns a stop function, or null when not started.
 */
export function watchTls(server: unknown, log: TlsLog, opts: TlsWatchOptions = {}): (() => void) | null {
  const env = opts.env ?? process.env;
  const { TLS_CERT, TLS_KEY, TLS_PASSPHRASE } = env;
  if (!TLS_CERT || !TLS_KEY) return null;
  if (typeof (server as Partial<SecureContextServer> | null)?.setSecureContext !== "function") return null;
  const sec = Number(env.TLS_RELOAD_POLL_SEC ?? 60);
  if (!Number.isFinite(sec) || sec <= 0) return null;
  const w = new TlsWatcher(server as SecureContextServer, log, TLS_CERT, TLS_KEY, { passphrase: TLS_PASSPHRASE, now: opts.now });
  const t = setInterval(() => w.poll(), sec * 1000);
  t.unref();
  return () => clearInterval(t);
}
