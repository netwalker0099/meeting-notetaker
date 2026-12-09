import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { certbotStatusFile, installHome, installPath, sttEnvFile } from "./notetaker-home.js";

const HOME = "/Users/someone";

test("installPath: NOTETAKER_ETC / NOTETAKER_VAR from the wrappers win", () => {
  const env = { NOTETAKER_ETC: "/x/etc", NOTETAKER_VAR: "/x/var", NOTETAKER_HOME: "/elsewhere" };
  assert.equal(sttEnvFile({ env, home: HOME }), join("/x/etc", "mac-stt.env"));
  assert.equal(certbotStatusFile({ env, home: HOME }), join("/x/var", "certbot/status.json"));
});

test("installPath: NOTETAKER_HOME alone gives etc/ and var/ under it", () => {
  const env = { NOTETAKER_HOME: "/opt/notetaker-test" };
  assert.equal(sttEnvFile({ env, home: HOME }), join("/opt/notetaker-test", "etc", "mac-stt.env"));
  assert.equal(certbotStatusFile({ env, home: HOME }), join("/opt/notetaker-test", "var", "certbot/status.json"));
});

test("installPath: nothing set falls back to ~/notetaker", () => {
  assert.equal(installHome({ env: {}, home: HOME }), join(HOME, "notetaker"));
  assert.equal(sttEnvFile({ env: {}, home: HOME }), join(HOME, "notetaker", "etc", "mac-stt.env"));
  assert.equal(certbotStatusFile({ env: {}, home: HOME }), join(HOME, "notetaker", "var", "certbot/status.json"));
  // Blank values count as unset.
  assert.equal(installPath("etc", "a", { env: { NOTETAKER_ETC: " ", NOTETAKER_HOME: "" }, home: HOME }), join(HOME, "notetaker", "etc", "a"));
});
