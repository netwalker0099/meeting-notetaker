/**
 * Where the Mac install keeps its settings and state (tools/mac/notetaker-paths.sh).
 *
 * The rule, in order:
 *   1. NOTETAKER_ETC / NOTETAKER_VAR, as the launchd wrappers export them (tools/mac/daemon-env.sh
 *      sources notetaker-paths.sh, which already resolved the layout).
 *   2. NOTETAKER_HOME: $NOTETAKER_HOME/etc, $NOTETAKER_HOME/var.
 *   3. Neither set: ~/notetaker.
 */
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_HOME_DIR = "notetaker";

export interface InstallPathDeps {
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/** The install root: NOTETAKER_HOME, else ~/notetaker. */
export function installHome(deps: InstallPathDeps = {}): string {
  const env = deps.env ?? process.env;
  const root = env.NOTETAKER_HOME?.trim();
  return root || join(deps.home ?? homedir(), DEFAULT_HOME_DIR);
}

/**
 * A file under the install's etc/ or var/ directory.
 * @param area "etc" or "var"
 * @param rel path inside that directory, e.g. "mac-stt.env" or "certbot/status.json"
 */
export function installPath(area: "etc" | "var", rel: string, deps: InstallPathDeps = {}): string {
  const env = deps.env ?? process.env;
  const exported = (area === "etc" ? env.NOTETAKER_ETC : env.NOTETAKER_VAR)?.trim();
  if (exported) return join(exported, rel);
  return join(installHome(deps), area, rel);
}

/** The shim's settings file (RESOURCE_STT_ENV default). */
export const sttEnvFile = (deps?: InstallPathDeps) => installPath("etc", "mac-stt.env", deps);
/** tools/mac-certbot's renewal status (CERTBOT_STATUS_FILE default). */
export const certbotStatusFile = (deps?: InstallPathDeps) => installPath("var", "certbot/status.json", deps);
