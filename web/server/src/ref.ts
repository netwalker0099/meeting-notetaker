/**
 * Meeting identity for everything this server stores.
 *
 * Vexa addresses a meeting by platform + native meeting id, but a recurring Teams or Zoom meeting
 * keeps the same native id every week, so that pair names a series, not one call. Vexa's own row
 * id (`Meeting.id`) is unique per call. Notes, costs, titles and resource
 * records are therefore keyed by all three; files and map entries written before this existed
 * (platform + native id only) are moved onto the newest call of that series at startup.
 */
import { existsSync, readdirSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import type { Meeting } from "./types.js";

export type MeetingRef = Pick<Meeting, "platform" | "native_meeting_id" | "id">;

/** File-name form: teams__284708139969__7 */
export function refSlug(m: MeetingRef): string {
  return `${m.platform}__${m.native_meeting_id}__${m.id}`;
}

/** Map-key form: teams/284708139969/7 */
export function refKey(m: MeetingRef): string {
  return `${m.platform}/${m.native_meeting_id}/${m.id}`;
}

export function sameRef(a: MeetingRef, b: MeetingRef): boolean {
  return a.platform === b.platform && a.native_meeting_id === b.native_meeting_id && a.id === b.id;
}

/** Given the meetings Vexa knows, answers "which call does a series-only key belong to": the newest. */
export type LegacyResolver = (platform: string, nativeId: string) => number | null;

export function legacyResolver(meetings: Meeting[]): LegacyResolver {
  const latest = new Map<string, number>();
  for (const m of meetings) {
    const k = `${m.platform}/${m.native_meeting_id}`;
    latest.set(k, Math.max(latest.get(k) ?? 0, m.id));
  }
  return (platform, nativeId) => latest.get(`${platform}/${nativeId}`) ?? null;
}

const LEGACY_FILE = /^([a-z_]+)__(.+?)(\.decisions)?\.json$/;

/**
 * Rename `<platform>__<native>[.suffix].json` to `<platform>__<native>__<id>[.suffix].json` in a
 * store directory. Files already carrying an id (a `__<digits>` before the extension) are left
 * alone; files whose series Vexa no longer lists are left alone too. Returns what was moved.
 */
export function migrateLegacyFiles(dir: string, resolveId: LegacyResolver): string[] {
  if (!existsSync(dir)) return [];
  const moved: string[] = [];
  for (const name of readdirSync(dir)) {
    const m = LEGACY_FILE.exec(name);
    if (!m) continue;
    const [, platform, nativeId, suffix = ""] = m;
    if (/__\d+$/.test(nativeId)) continue; // already keyed by call
    const id = resolveId(platform, nativeId);
    if (id === null) continue;
    const target = resolve(dir, `${platform}__${nativeId}__${id}${suffix}.json`);
    if (existsSync(target)) continue;
    renameSync(resolve(dir, name), target);
    moved.push(`${name} -> ${platform}__${nativeId}__${id}${suffix}.json`);
  }
  return moved;
}

/** Same for a map keyed `<platform>/<native>`; mutates and returns the moved keys. */
export function migrateLegacyKeys<T>(data: Record<string, T>, resolveId: LegacyResolver): string[] {
  const moved: string[] = [];
  for (const key of Object.keys(data)) {
    const parts = key.split("/");
    if (parts.length !== 2) continue;
    const [platform, nativeId] = parts;
    const id = resolveId(platform, nativeId);
    if (id === null) continue;
    const target = `${platform}/${nativeId}/${id}`;
    if (target in data) continue;
    data[target] = data[key];
    delete data[key];
    moved.push(`${key} -> ${target}`);
  }
  return moved;
}
