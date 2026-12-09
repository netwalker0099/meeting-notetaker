// Duplicate-bot guard helpers (duplicate.ts). Invented meeting ids and links only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findLive, meetingKeyOf, withViewer } from "./duplicate.js";
import type { Meeting } from "./types.js";

const LIVE = new Set(["requested", "joining", "awaiting_admission", "active", "stopping"]);

test("meetingKeyOf: Teams numeric link, passcode ignored", () => {
  assert.deepEqual(meetingKeyOf({ meeting_url: "https://teams.microsoft.com/meet/2468013579246?p=AbCdEf123" }), {
    platform: "teams",
    native_meeting_id: "2468013579246",
  });
  assert.deepEqual(meetingKeyOf({ meeting_url: "  https://teams.live.com/meet/9876543210123?p=x  " }), { platform: "teams", native_meeting_id: "9876543210123" });
});

test("meetingKeyOf: Google Meet code", () => {
  assert.deepEqual(meetingKeyOf({ meeting_url: "https://meet.google.com/abc-defg-hij?authuser=1" }), { platform: "google_meet", native_meeting_id: "abc-defg-hij" });
});

test("meetingKeyOf: Zoom meeting number from /j/ and web-client links", () => {
  assert.deepEqual(meetingKeyOf({ meeting_url: "https://us02web.zoom.us/j/81234567890?pwd=SyntheticPwd.1" }), { platform: "zoom", native_meeting_id: "81234567890" });
  assert.deepEqual(meetingKeyOf({ meeting_url: "https://zoom.us/wc/join/123456789" }), { platform: "zoom", native_meeting_id: "123456789" });
  assert.deepEqual(meetingKeyOf({ meeting_url: "https://example.zoom.us/wc/9876543210/join?pwd=x" }), { platform: "zoom", native_meeting_id: "9876543210" });
  assert.equal(meetingKeyOf({ meeting_url: "https://zoom.us/my/someroom" }), null, "a personal room name has no number");
});

test("meetingKeyOf: links without a readable id, unknown hosts, explicit fields", () => {
  assert.equal(meetingKeyOf({ meeting_url: "https://teams.microsoft.com/l/meetup-join/19%3ameeting_Synthetic%40thread.v2/0?context=%7b%7d" }), null);
  assert.equal(meetingKeyOf({ meeting_url: "https://example.com/meeting/123" }), null);
  assert.equal(meetingKeyOf({ meeting_url: "not a link" }), null);
  assert.deepEqual(meetingKeyOf({ platform: "teams", native_meeting_id: " 1357924680135 " }), { platform: "teams", native_meeting_id: "1357924680135" });
  assert.equal(meetingKeyOf({ platform: "teams" }), null);
  assert.equal(meetingKeyOf({}), null);
});

const mtg = (id: number, native: string, status: string, extra: Partial<Meeting> = {}): Meeting => ({ id, platform: "teams", native_meeting_id: native, status, ...extra });

test("findLive: same platform + id, live status only, newest first", () => {
  const body = { meeting_url: "https://teams.microsoft.com/meet/2468013579246?p=x" };
  const list = [mtg(5, "2468013579246", "completed"), mtg(7, "2468013579246", "active"), mtg(8, "1111111111111", "active"), mtg(6, "2468013579246", "joining")];
  assert.equal(findLive(list, body, LIVE)?.id, 7);
  assert.equal(findLive([mtg(5, "2468013579246", "completed")], body, LIVE), null, "a finished call does not block a new bot");
  assert.equal(findLive([{ ...mtg(9, "2468013579246", "active"), platform: "zoom" }], body, LIVE), null, "other platform");
  assert.equal(findLive([mtg(10, "2468013579246", "stopping")], body, LIVE)?.id, 10, "a leaving bot still counts as live");
});

test("findLive: a link without an id falls back to the stored join URL", () => {
  const url = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_Synthetic%40thread.v2/0";
  assert.equal(findLive([mtg(3, "x", "active", { constructed_meeting_url: url })], { meeting_url: url }, LIVE)?.id, 3);
  assert.equal(findLive([mtg(3, "x", "active", { constructed_meeting_url: "https://other" })], { meeting_url: url }, LIVE), null);
});

test("withViewer: dedupe by address, never the owner, null adds nothing", () => {
  const owner = { email: "owner@example.com", name: "Owner" };
  assert.deepEqual(withViewer(undefined, owner, { email: "Amy@Example.com", name: "Amy" }), [{ email: "amy@example.com", name: "Amy" }]);
  const once = [{ email: "amy@example.com", name: "Amy" }];
  assert.deepEqual(withViewer(once, owner, { email: "AMY@example.com", name: "Amy" }), once);
  assert.deepEqual(withViewer(once, owner, { email: "OWNER@example.com", name: "Owner" }), once);
  assert.deepEqual(withViewer(once, owner, null), once);
  assert.equal(withViewer(once, null, { email: "ben@example.com", name: "Ben" }).length, 2);
});
