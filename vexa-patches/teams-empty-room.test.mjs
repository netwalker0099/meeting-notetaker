// Tests for the teams-empty-room patch (vexa-patches/bot-capture-bridge.ts).
//
// Run with Node >= 23.6 (native TypeScript type stripping) from the repo root, with a Vexa checkout
// next to the repository (../vexa) or VEXA_BOT_SRC pointing at its bot/src:
//   node --test vexa-patches/
//
// What is exercised is the REAL code, not a copy:
//   - the patched page helper `teamsRosterPresence` is cut out of bot-capture-bridge.ts between its
//     `notetaker:teams-roster-presence:begin/end` markers and imported;
//   - the roster-scan regex is read out of the same file;
//   - the aloneness machinery (tap, silence adapter, deaf-capture guard, monitor) is the stock
//     `aloneness.ts` from the Vexa checkout (identical to the v0.13.4-rc.2 image's copy apart from
//     line endings). Override its location with VEXA_BOT_SRC.
// The meeting itself is simulated on a fake clock: the page reports presence every 2 s (the
// mixed lane's rescan), the Teams roster scans every 5 s, the monitor polls every 1.5 s.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const patched = readFileSync(join(here, 'bot-capture-bridge.ts'), 'utf8');

const BEGIN = '// notetaker:teams-roster-presence:begin';
const END = '// notetaker:teams-roster-presence:end';
const snippet = patched.slice(patched.indexOf(BEGIN), patched.indexOf(END));
assert.ok(snippet.includes('teamsRosterPresence'), 'patched helper not found between its markers');
const dir = mkdtempSync(join(tmpdir(), 'notetaker-roster-'));
const helperFile = join(dir, 'roster-presence.mts');
writeFileSync(helperFile, `${snippet}\nexport { teamsRosterPresence, TEAMS_ROSTER_FRESH_MS };\n`);
const { teamsRosterPresence, TEAMS_ROSTER_FRESH_MS } = await import(pathToFileURL(helperFile).href);

const regexSource = /\/Scanned \(\\d\+\) participants\//.exec(patched);
assert.ok(regexSource, 'roster-scan regex not found in the patched file');
const SCAN_RE = new Function(`return ${regexSource[0]}`)();   // the literal from the patched file

const botSrc = resolve(process.env.VEXA_BOT_SRC ?? join(here, '..', '..', 'vexa', 'core', 'meetings', 'services', 'bot', 'src'));
const {
  DEFAULT_STREAM_PRESENCE_STALENESS_MS,
  createDeafCaptureGuardAdapter,
  createRemoteAudioActivityTap,
  createSilenceAlonenessSource,
  silenceAlonenessAdapter,
} = await import(pathToFileURL(join(botSrc, 'aloneness.ts')).href);

const WINDOW_MS = 180_000;   // The server sends automatic_leave.max_time_left_alone = 180000

/** The bot's own roster log line, exactly as msteams-speakers.ts writes it (prefixed by the bridge). */
const scanLine = (found) =>
  `[TeamsSpeakers] 🔍 [TeamsSpeakers] Scanned ${found} participants, observing 0 with signal (signal-absent ${found})`;

/**
 * One Teams meeting on a fake clock.
 *   rosterAt(t)  -> participant surfaces the scan finds at t (undefined: the scanner is dead/absent)
 *   talkingAt(t) -> whether remote audio frames arrive at t
 *   patched      -> page reports through teamsRosterPresence (patched) or the raw count (stock)
 * The single Teams `mainAudio` mix track stays live for the whole meeting, as observed.
 */
function simulate({ rosterAt, talkingAt, patched: usePatch = true, untilMs = 900_000 }) {
  let t = 0;
  const now = () => t;
  const tap = createRemoteAudioActivityTap({ now });
  const callbacks = new Map();
  let nextId = 1;
  const logs = [];
  let firedAt = null;
  const guard = createDeafCaptureGuardAdapter();
  const source = createSilenceAlonenessSource({
    activity: tap, windowMs: WINDOW_MS, now,
    adapters: [silenceAlonenessAdapter, guard],
    setInterval: (cb) => { const id = nextId++; callbacks.set(id, cb); return id; },
    clearInterval: (id) => { callbacks.delete(id); },
    log: (m) => logs.push(`${t} ${m}`),
  });
  let roster = undefined;               // window.__vexaTeamsRoster
  const reported = [];
  tap.ready();
  source.onAlone(() => { firedAt = t; });
  for (t = 0; t <= untilMs && firedAt === null; t += 500) {
    if (t % 5_000 === 0) {
      const found = rosterAt(t);
      if (found !== undefined) {
        const m = SCAN_RE.exec(scanLine(found));
        if (m) roster = { found: Number(m[1]), at: t };
      }
    }
    if (talkingAt(t)) tap.observeRemoteEnergy(0.02);
    if (t % 2_000 === 0) {
      const live = 1;
      const count = usePatch ? teamsRosterPresence(live, roster, t) : live;
      reported.push([t, count]);
      tap.observeStreamPresence(count);
    }
    if (t % 1_500 === 0) for (const cb of [...callbacks.values()]) cb();
  }
  return { firedAt, logs, reported, snapshot: tap.snapshot(), guard, now: t };
}

const EVERYONE_LEFT = 60_000;
const occupiedThenEmpty = (t) => (t < EVERYONE_LEFT ? 4 : 1);   // meeting 10: "Scanned 4" -> "Scanned 1"
const talkUntilLeave = (t) => t < EVERYONE_LEFT;

test('helper: roster with only the bot reports 0, otherwise the live count', () => {
  assert.equal(TEAMS_ROSTER_FRESH_MS, 15_000);
  assert.equal(teamsRosterPresence(1, { found: 1, at: 100_000 }, 100_000), 0);
  assert.equal(teamsRosterPresence(1, { found: 0, at: 100_000 }, 105_000), 0);
  assert.equal(teamsRosterPresence(1, { found: 2, at: 100_000 }, 100_000), 1);
  assert.equal(teamsRosterPresence(1, { found: 6, at: 100_000 }, 100_000), 1);
  assert.equal(teamsRosterPresence(2, { found: 4, at: 100_000 }, 100_000), 2);
  // missing / malformed / stale roster -> today's count
  assert.equal(teamsRosterPresence(1, undefined, 100_000), 1);
  assert.equal(teamsRosterPresence(1, null, 100_000), 1);
  assert.equal(teamsRosterPresence(1, { found: 'x', at: 100_000 }, 100_000), 1);
  assert.equal(teamsRosterPresence(1, { found: 1 }, 100_000), 1);
  assert.equal(teamsRosterPresence(1, { found: 1, at: 100_000 }, 100_000 + 15_000), 0);
  assert.equal(teamsRosterPresence(1, { found: 1, at: 100_000 }, 100_000 + 15_001), 1);
  // nothing live stays nothing live
  assert.equal(teamsRosterPresence(0, { found: 4, at: 100_000 }, 100_000), 0);
});

test('regex: reads the count from the scanner line the bot actually logs', () => {
  assert.equal(Number(SCAN_RE.exec(scanLine(1))[1]), 1);
  assert.equal(Number(SCAN_RE.exec(scanLine(12))[1]), 12);
  assert.equal(SCAN_RE.exec('[TeamsSpeakers] roster-coverage named=0 participants=1'), null);
});

test('stock reproduces the defect: empty room with a live mainAudio track holds', () => {
  const r = simulate({ rosterAt: occupiedThenEmpty, talkingAt: talkUntilLeave, patched: false, untilMs: 900_000 });
  assert.equal(r.firedAt, null, 'stock bot should never reach left_alone');
  assert.ok(r.logs.some((l) => l.includes('capture-fault suspected (streams=1')), 'expected the #1192 hold log');
});

test('roster 1 -> presence 0 -> guard abstains (row 2) -> silence window fires', () => {
  const r = simulate({ rosterAt: occupiedThenEmpty, talkingAt: talkUntilLeave });
  assert.notEqual(r.firedAt, null, 'patched bot must reach left_alone');
  // silence window measured from the last remote audio (59.5 s) + at most one 1.5 s poll
  const lastAudio = EVERYONE_LEFT - 500;
  assert.ok(r.firedAt >= lastAudio + WINDOW_MS, `fired too early at ${r.firedAt}`);
  assert.ok(r.firedAt <= lastAudio + WINDOW_MS + 1_500, `fired late at ${r.firedAt}`);
  assert.ok(!r.logs.some((l) => l.includes('capture-fault')), 'no capture-fault hold expected');
  assert.ok(r.logs.some((l) => l.includes('aloneness: silence verdict')));
  // presence went to 0 within one scan + one report of everyone leaving, and stayed there
  const firstZero = r.reported.find(([t, c]) => t >= EVERYONE_LEFT && c === 0);
  assert.ok(firstZero && firstZero[0] <= EVERYONE_LEFT + 2_000, `presence dropped at ${firstZero?.[0]}`);
  assert.ok(r.reported.filter(([t]) => t > firstZero[0]).every(([, c]) => c === 0));
  // the guard on its own abstains at the end: streamsPresentAt older than the 30 s staleness
  assert.ok(r.now - r.snapshot.streamsPresentAt > DEFAULT_STREAM_PRESENCE_STALENESS_MS);
  assert.equal(r.guard.evaluate(r.snapshot, r.firedAt, WINDOW_MS), 'alone');
});

test('roster empty from the start (nobody ever joined): leaves after the window', () => {
  const r = simulate({ rosterAt: () => 1, talkingAt: () => false });
  assert.notEqual(r.firedAt, null);
  assert.ok(r.firedAt >= WINDOW_MS && r.firedAt <= WINDOW_MS + 1_500, `fired at ${r.firedAt}`);
});

test('roster >= 2, live stream, frames stop: the #1192 hold is unchanged', () => {
  const r = simulate({ rosterAt: () => 4, talkingAt: talkUntilLeave });
  assert.equal(r.firedAt, null, 'occupied room with dead capture must hold');
  assert.ok(r.logs.some((l) => l.includes('capture-fault suspected (streams=1')));
  assert.ok(r.reported.every(([, c]) => c === 1));
});

test('roster >= 2 and people keep talking: never alone', () => {
  const r = simulate({ rosterAt: () => 2, talkingAt: () => true, untilMs: 600_000 });
  assert.equal(r.firedAt, null);
  assert.ok(!r.logs.some((l) => l.includes('capture-fault')));
});

test('one empty scan in an occupied room (tile re-render) does not leave or drop the hold', () => {
  const r = simulate({ rosterAt: (t) => (t === 100_000 ? 1 : 4), talkingAt: talkUntilLeave });
  assert.equal(r.firedAt, null);
  assert.ok(r.reported.some(([, c]) => c === 0), 'the flicker is reported');
  assert.ok(r.logs.some((l) => l.includes('capture-fault suspected')));
});

test('roster report missing: today\'s behaviour (hold)', () => {
  const r = simulate({ rosterAt: () => undefined, talkingAt: talkUntilLeave });
  assert.equal(r.firedAt, null);
  assert.ok(r.reported.every(([, c]) => c === 1));
});

test('roster report stale (scanner died after an empty scan): back to today\'s behaviour (hold)', () => {
  // The last scan, at 60 s, saw only the bot; then the scanner stops. After 15 s the report is not
  // fresh, presence returns to the live track count, and the guard holds as it does today.
  const r = simulate({ rosterAt: (t) => (t < EVERYONE_LEFT ? 4 : t === EVERYONE_LEFT ? 1 : undefined), talkingAt: talkUntilLeave });
  assert.equal(r.firedAt, null);
  assert.ok(r.reported.filter(([t]) => t > EVERYONE_LEFT + TEAMS_ROSTER_FRESH_MS).every(([, c]) => c === 1));
  assert.ok(r.logs.some((l) => l.includes('capture-fault suspected')));
});
