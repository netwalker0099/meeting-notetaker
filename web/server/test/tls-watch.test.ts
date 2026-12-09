// Hot reload of the TLS certificate (tls.ts TlsWatcher / watchTls).
// Fixtures in test/fixtures/tls are throwaway self-signed ECDSA pairs (CN=test), made with:
//   openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj /CN=test \
//     -keyout test-a.key.pem -out test-a.cert.pem -days 3650            (same for test-b)
//   ... -not_before 20200101000000Z -not_after 20200102000000Z         (test-expired; OpenSSL >= 3.4)
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SecureContextOptions } from "node:tls";
import { TlsWatcher, checkPair, watchTls } from "../src/tls.js";

const FIX = resolve(import.meta.dirname, "fixtures/tls");
const fx = (n: string) => join(FIX, n);

function stub() {
  const calls: SecureContextOptions[] = [];
  return { calls, server: { setSecureContext: (o: SecureContextOptions) => void calls.push(o) } };
}
function logger() {
  const lines: { level: string; msg: string; obj: object }[] = [];
  return {
    lines,
    log: {
      info: (obj: object, msg: string) => void lines.push({ level: "info", msg, obj }),
      warn: (obj: object, msg: string) => void lines.push({ level: "warn", msg, obj }),
    },
  };
}

/** A certbot-like layout: archive/ holds the files, live/ holds symlinks (or copies where symlinks are not allowed). */
function layout() {
  const dir = mkdtempSync(join(tmpdir(), "tls-watch-"));
  mkdirSync(join(dir, "archive"));
  mkdirSync(join(dir, "live"));
  for (const n of ["test-a.cert.pem", "test-a.key.pem", "test-b.cert.pem", "test-b.key.pem", "test-expired.cert.pem", "test-expired.key.pem"]) copyFileSync(fx(n), join(dir, "archive", n));
  const cert = join(dir, "live", "fullchain.pem");
  const key = join(dir, "live", "privkey.pem");
  let links = true;
  try {
    symlinkSync(join(dir, "archive", "test-a.cert.pem"), cert);
    symlinkSync(join(dir, "archive", "test-a.key.pem"), key);
  } catch {
    links = false; // Windows without the symlink privilege: replace the files instead
    copyFileSync(join(dir, "archive", "test-a.cert.pem"), cert);
    copyFileSync(join(dir, "archive", "test-a.key.pem"), key);
  }
  let bump = 0;
  const point = (live: string, target: string) => {
    if (links) {
      unlinkSync(live);
      symlinkSync(join(dir, "archive", target), live);
    } else {
      copyFileSync(join(dir, "archive", target), live);
      const t = new Date(Date.now() + 60_000 * ++bump); // make sure mtime moves even within one ms
      utimesSync(live, t, t);
    }
  };
  const use = (pair: string, keyPair = pair) => {
    point(cert, `${pair}.cert.pem`);
    point(key, `${keyPair}.key.pem`);
  };
  return { dir, cert, key, links, use, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("checkPair: good pair, mismatched key, expired cert", () => {
  const a = readFileSync(fx("test-a.cert.pem"));
  assert.match(checkPair(a, readFileSync(fx("test-a.key.pem")), undefined), /^20\d\d-/);
  assert.throws(() => checkPair(a, readFileSync(fx("test-b.key.pem")), undefined), /does not match/);
  assert.throws(() => checkPair(readFileSync(fx("test-expired.cert.pem")), readFileSync(fx("test-expired.key.pem")), undefined), /expired/);
});

test("watcher: no change, then a renewal (symlink swap or file replace) installs the new context", (t) => {
  const L = layout();
  t.after(L.done);
  const { calls, server } = stub();
  const { lines, log } = logger();
  const w = new TlsWatcher(server, log, L.cert, L.key);
  assert.equal(w.poll(), false);
  assert.equal(calls.length, 0);

  L.use("test-b");
  assert.equal(w.poll(), true, `reload expected (${L.links ? "symlink swap" : "file replace"})`);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].cert, readFileSync(fx("test-b.cert.pem")));
  assert.deepEqual(calls[0].key, readFileSync(fx("test-b.key.pem")));
  assert.equal(lines.at(-1)?.level, "info");
  assert.match(lines.at(-1)!.msg, /reloaded/);
  assert.match(String((lines.at(-1)!.obj as { expires: string }).expires), /^20\d\d-/);

  assert.equal(w.poll(), false, "unchanged files are not reloaded again");
  assert.equal(calls.length, 1);
});

test("watcher: a mismatched key is rejected and the old context kept; fixing it reloads", (t) => {
  const L = layout();
  t.after(L.done);
  const { calls, server } = stub();
  const { lines, log } = logger();
  const w = new TlsWatcher(server, log, L.cert, L.key);
  L.use("test-b", "test-a"); // e.g. a poll between certbot re-pointing the two links
  assert.equal(w.poll(), false);
  assert.equal(calls.length, 0);
  assert.equal(lines.at(-1)?.level, "warn");
  assert.match(String((lines.at(-1)!.obj as { reason: string }).reason), /does not match/);
  assert.equal(w.poll(), false, "the same bad pair warns once");
  assert.equal(lines.length, 1);

  L.use("test-b");
  assert.equal(w.poll(), true);
  assert.equal(calls.length, 1);
});

test("watcher: an expired certificate is rejected", (t) => {
  const L = layout();
  t.after(L.done);
  const { calls, server } = stub();
  const { lines, log } = logger();
  const w = new TlsWatcher(server, log, L.cert, L.key);
  L.use("test-expired");
  assert.equal(w.poll(), false);
  assert.equal(calls.length, 0);
  assert.match(String((lines.at(-1)!.obj as { reason: string }).reason), /expired/);
});

test("watchTls: off without PEM paths, without setSecureContext, or with poll 0; on otherwise", () => {
  const { server } = stub();
  const { log } = logger();
  const env = { TLS_CERT: fx("test-a.cert.pem"), TLS_KEY: fx("test-a.key.pem") };
  assert.equal(watchTls(server, log, { env: {} }), null);
  assert.equal(watchTls(server, log, { env: { TLS_PFX: "x.pfx" } }), null);
  assert.equal(watchTls({}, log, { env }), null);
  assert.equal(watchTls(server, log, { env: { ...env, TLS_RELOAD_POLL_SEC: "0" } }), null);
  const stop = watchTls(server, log, { env });
  assert.equal(typeof stop, "function");
  stop!();
});
