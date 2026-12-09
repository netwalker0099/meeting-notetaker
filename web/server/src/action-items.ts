import { createHash } from "node:crypto";
import type { ActionItem } from "./types.js";

/** Stable identity for an action item across notes regenerations: a hash of its wording. */
export function actionItemKey(it: Pick<ActionItem, "text">): string {
  return createHash("sha1").update(it.text.trim().toLowerCase().replace(/\s+/g, " ")).digest("hex").slice(0, 12);
}
