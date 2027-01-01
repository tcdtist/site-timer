import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine, blockDecision, blockUntil, dayStart, reconcile, remaining } from '../dist/engine.js';
import { newSite, hostname, settingsPatch, siteFor, visitGraceMs } from '../dist/sites.js';
import { formatBadge, badgeFor } from '../dist/badge.js';
import { IntentSession } from '../dist/intent-session.js';
import { maxActivityItems, recordActivity, reconcileActivity, sanitizeTitle } from '../dist/activity-log.js';

const base = new Date(2026, 5, 1, 12).getTime();
function fixture(host = 'facebook.com', patch = {}) {
  let time = base;
  let seq = 0;
  const site = { ...newSite(host), ...patch };
  const engine = new Engine(() => time);
  let usage;
  return {
    site, engine,
    get time() { return time; },
    get usage() { return usage; },
    advance(ms, flags = {}) {
      time += ms;
      usage = engine.sample(site, {
        source: 'tab:document', host, seq: ++seq, at: time, lastInput: time,
        visible: true, exempt: false, playing: true, intentReady: true, ...flags,
      }, usage);
      return usage;
    },
  };
}

test('session reaches 600 seconds, cooldown persists through restart and expires at 1800 seconds', () => {
  const f = fixture('facebook.com', { limit: 'session', maxVisits: 0 });
  f.advance(0);
  for (let i = 0; i < 599; i++) f.advance(1000);
  assert.equal(remaining(f.site, f.usage), 1000);
  f.advance(1000);
  assert.equal(f.usage.session, 600_000);
  const until = f.time + 1_800_000;
  const restored = JSON.parse(JSON.stringify(f.usage));
  assert.equal(blockUntil(f.site, reconcile(f.site, restored, until - 1000), until - 1000), until);
  assert.equal(blockUntil(f.site, reconcile(f.site, restored, until), until), 0);
  assert.equal(remaining(f.site, restored), 600_000);
});

test('ineligible intervals, duplicate sample, suspension and document switch', () => {
  const f = fixture('youtube.com');
  f.advance(0, { playing: false });
  f.advance(1000);
  assert.equal(f.usage.daily, 1000);
  f.advance(0, { seq: 2 });
  f.advance(30_000);
  f.advance(1000, { visible: false });
  f.advance(1000);
  f.advance(1000, { source: 'other', playing: false });
  f.advance(1000, { source: 'other', exempt: true });
  f.advance(1000, { source: 'other' });
  assert.equal(f.usage.daily, 1000);
  f.engine.interrupt();
  f.advance(1000, { source: 'other' });
  assert.equal(f.usage.daily, 1000);
});

test('interaction expires exactly at the grace boundary and ignores future input', () => {
  const f = fixture();
  f.advance(0);
  for (let i = 0; i < 92; i++) f.advance(1000, { lastInput: base });
  assert.equal(f.usage.session, 90_000);
  f.advance(1000, { lastInput: f.time + 5000 });
  f.advance(1000);
  assert.equal(f.usage.session, 90_000);
});

test('06:00 reset preserves a live cooldown and splits a verified interval', () => {
  const site = { ...newSite('youtube.com'), limit: 'both' };
  const reset = +new Date(2026, 5, 1, 6);
  const engine = new Engine();
  const state = { day: dayStart(reset - 500, 6), daily: 10_000, session: 20_000, cooldownUntil: 0 };
  const pulse = { source: 'tab', host: site.host, seq: 1, visible: true, lastInput: 0, playing: true, exempt: false, intentReady: true };
  engine.sample(site, { ...pulse, at: reset - 500 }, state);
  engine.sample(site, { ...pulse, seq: 2, at: reset + 500 }, state);
  assert.deepEqual(state, { day: reset, daily: 500, session: 21_000, cooldownUntil: 0, lastActiveAt: reset + 500, visitMs: 500 });
  state.cooldownUntil = reset + 100_000_000;
  assert.equal(reconcile(site, state, reset + 90_000_000).cooldownUntil, reset + 100_000_000);
});

test('local reset handles both DST transition lengths', () => {
  const old = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    for (const [a,b,hours] of [[new Date(2026, 2, 7, 6), new Date(2026, 2, 8, 6), 23],
                               [new Date(2026, 9, 31, 6), new Date(2026, 10, 1, 6), 25]]) {
      assert.equal(dayStart(+b - 1, 6), +a);
      assert.equal(dayStart(+b, 6) - dayStart(+b - 1, 6), hours * 3_600_000);
    }
  } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; }
});

test('custom domains normalize safely and longest matching domain owns the interval', () => {
  assert.equal(hostname('https://WWW.Example.com/private?draft=1'), 'example.com');
  assert.equal(hostname('https://secret@example.com'), undefined);
  assert.equal(hostname('www.messenger.com'), undefined);
  const sites = ['example.com', 'news.example.com'].map(newSite);
  assert.equal(siteFor(sites, 'www.news.example.com').host, 'news.example.com');
  assert.equal(siteFor(sites, 'otherexample.com'), undefined);
});

test('a daily budget blocks focus and remains blocked after scope restart until reset', () => {
  const f = fixture('example.com', { limit: 'daily', daily: 5, method: 'focus' });
  f.advance(0);
  for (let i = 0; i < 300; i++) f.advance(1000, { lastInput: 0, playing: false });
  const next = +new Date(2026, 5, 2, 6);
  assert.equal(blockUntil(f.site, f.usage, f.time), next);
  f.advance(1000);
  assert.equal(f.usage.daily, 300_000);
  const restored = reconcile(f.site, structuredClone(f.usage), next);
  assert.equal(blockUntil(f.site, restored, next), 0);
});

test('badge formatting stays within 4 characters across countdown ranges', () => {
  assert.equal(formatBadge(0), '0:00');
  assert.equal(formatBadge(28_400), '0:29');
  assert.equal(formatBadge(599_000), '9:59');
  assert.equal(formatBadge(600_000), '10m');
  assert.equal(formatBadge(3_600_000), '60m');
  assert.equal(formatBadge(7_200_000), '2h');
  assert.equal(badgeFor('counting', 599_000, 0, 30_000).color, '#15803d');
  assert.equal(badgeFor('counting', 20_000, 0, 30_000).color, '#b45309');
  assert.equal(badgeFor('cooldown', 0, 1_800_000, 30_000).color, '#dc2626');
  assert.equal(badgeFor('visit_limit', 0, 50_400_000, 30_000).color, '#dc2626');
  assert.equal(badgeFor('visit_limit', 0, 50_400_000, 30_000).text, '14h');
  assert.equal(badgeFor('blocked', 0, 3_600_000, 30_000).color, '#dc2626');
  assert.equal(badgeFor('no_access', 600_000, 0, 30_000).text, 'OFF');
});

test('intent session persists only hostnames across worker reloads and clears cleanly', async () => {
  const backing = {};
  const store = {
    async get(key) { return { [key]: backing[key] }; },
    async set(items) { Object.assign(backing, items); },
  };
  const session = new IntentSession(() => store);
  await session.load();
  assert.equal(session.has('facebook.com'), false);
  await session.add('facebook.com');
  await session.add('facebook.com');
  assert.deepEqual(backing.timefenceIntentReady, ['facebook.com']);

  const reloaded = new IntentSession(() => store);
  await reloaded.load();
  assert.equal(reloaded.has('facebook.com'), true);
  assert.equal(reloaded.has('youtube.com'), false);
  await reloaded.remove('facebook.com');
  assert.deepEqual(backing.timefenceIntentReady, []);

  backing.timefenceIntentReady = ['facebook.com', 123, null];
  await reloaded.load();
  assert.deepEqual(reloaded.list(), ['facebook.com']);
  await reloaded.clear();
  assert.deepEqual(backing.timefenceIntentReady, []);
});

test('partial session resets after a full cooldown break without resetting daily usage', () => {
  const f = fixture('facebook.com', { limit: 'both', session: 10, cooldown: 30, daily: 60 });
  f.advance(0);
  for (let i = 0; i < 540; i++) f.advance(1000);
  assert.equal(remaining(f.site, f.usage), 60_000);
  assert.equal(f.usage.cooldownUntil, 0);
  assert.equal(f.usage.lastActiveAt, f.time);

  const restored = JSON.parse(JSON.stringify(f.usage));
  // Clock skew backwards must not wipe the partial session.
  assert.equal(reconcile(f.site, structuredClone(restored), f.time - 5_000).session, 540_000);
  // 1 ms before full 30-minute break: still 1 minute left.
  const justBefore = reconcile(f.site, structuredClone(restored), f.time + 1_800_000 - 1);
  assert.equal(justBefore.session, 540_000);
  assert.equal(remaining(f.site, justBefore), 60_000);
  // At exactly 30 minutes away: session resets to full 10 minutes, daily stays at 9 minutes.
  const afterBreak = reconcile(f.site, structuredClone(restored), f.time + 1_800_000);
  assert.equal(afterBreak.session, 0);
  assert.equal(afterBreak.daily, 540_000);
  assert.equal(afterBreak.lastActiveAt, undefined);
  assert.equal(remaining(f.site, afterBreak), 600_000);

  // Hitting the full 10 minutes clears lastActiveAt and engages the hard cooldown.
  for (let i = 0; i < 60; i++) f.advance(1000);
  assert.equal(f.usage.cooldownUntil, f.time + 1_800_000);
  assert.equal(f.usage.lastActiveAt, undefined);
  assert.equal(blockUntil(f.site, reconcile(f.site, structuredClone(f.usage), f.time + 1_799_999), f.time + 1_799_999), f.usage.cooldownUntil);
});

test('daily activity log sanitizes titles, merges intervals, caps items, and clears on reset', () => {
  assert.equal(sanitizeTitle('(3)  Deep Dive  - YouTube', 'youtube.com'), 'Deep Dive');
  assert.equal(sanitizeTitle('   \n  ', 'youtube.com'), 'youtube.com');
  assert.ok(sanitizeTitle('a'.repeat(120), 'youtube.com').endsWith('…'));

  const day1 = +new Date(2026, 5, 1, 6);
  const day2 = +new Date(2026, 5, 2, 6);
  let log = recordActivity(undefined, day1, '(2) Video A - YouTube', 'youtube.com', 5_000, day1 + 1_000, day1 + 6_000);
  log = recordActivity(log, day1, 'Video B - YouTube', 'youtube.com', 12_000, day1 + 7_000, day1 + 19_000);
  log = recordActivity(log, day1, 'Video A - YouTube', 'youtube.com', 3_000, day1 + 20_000, day1 + 23_000);
  assert.deepEqual(log.items.map(item => ({ title: item.title, ms: item.ms, firstAt: item.firstAt, lastAt: item.lastAt })), [
    { title: 'Video B', ms: 12_000, firstAt: day1 + 7_000, lastAt: day1 + 19_000 },
    { title: 'Video A', ms: 8_000, firstAt: day1 + 1_000, lastAt: day1 + 23_000 },
  ]);

  for (let i = 0; i < maxActivityItems + 5; i++) {
    log = recordActivity(log, day1, `Extra ${i}`, 'youtube.com', 1_000, day1 + i, day1 + i + 100);
  }
  assert.equal(log.items.length, maxActivityItems);
  assert.deepEqual(reconcileActivity(log, day2), { day: day2, items: [] });

  // Engine.sample emits exact split slices across the 06:00 daily reset boundary.
  const site = { ...newSite('youtube.com'), limit: 'daily', activityLog: true };
  const engine = new Engine();
  const slices = [];
  const state = { day: dayStart(day2 - 500, 6), daily: 10_000, session: 0, cooldownUntil: 0 };
  const pulse = { source: 'tab', host: site.host, seq: 1, visible: true, lastInput: 0, playing: true, exempt: false, intentReady: true };
  engine.sample(site, { ...pulse, at: day2 - 500 }, state, s => slices.push(s));
  engine.sample(site, { ...pulse, seq: 2, at: day2 + 500 }, state, s => slices.push(s));
  assert.deepEqual(slices, [
    { day: day1, ms: 500, startAt: day2 - 500, endAt: day2 },
    { day: day2, ms: 500, startAt: day2, endAt: day2 + 500 },
  ]);
});

test('preset defaults match the 60m/day baseline and settingsPatch validates maxVisits bounds', () => {
  const fb = newSite('facebook.com');
  const yt = newSite('youtube.com');
  const x = newSite('x.com');
  const other = newSite('example.com');
  assert.deepEqual(
    { limit: fb.limit, session: fb.session, cooldown: fb.cooldown, daily: fb.daily, maxVisits: fb.maxVisits, method: fb.method },
    { limit: 'both', session: 10, cooldown: 30, daily: 15, maxVisits: 3, method: 'interaction' },
  );
  assert.deepEqual(
    { limit: yt.limit, daily: yt.daily, maxVisits: yt.maxVisits, method: yt.method },
    { limit: 'daily', daily: 30, maxVisits: 0, method: 'media' },
  );
  assert.deepEqual(
    { limit: x.limit, session: x.session, cooldown: x.cooldown, daily: x.daily, maxVisits: x.maxVisits, method: x.method },
    { limit: 'both', session: 10, cooldown: 30, daily: 15, maxVisits: 2, method: 'interaction' },
  );
  assert.equal(other.maxVisits, 0);

  for (const valid of [0, 1, 3, 50]) {
    assert.equal(settingsPatch(other, { maxVisits: valid }).maxVisits, valid);
  }
  for (const invalid of [-1, 51, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', null, true]) {
    assert.equal(settingsPatch(fb, { maxVisits: invalid }).maxVisits, 3);
  }
});

test('visit counting enforces 10s grace, ignores exempt traffic, and separates visits by cooldown', () => {
  const f = fixture('facebook.com');
  assert.equal(visitGraceMs, 10_000);
  f.advance(0);
  // 9s active: still uncommitted (accidental open).
  for (let i = 0; i < 9; i++) f.advance(1000);
  assert.equal(f.usage.visits ?? 0, 0);
  assert.equal(f.usage.visitMs, 9_000);
  assert.equal(f.usage.visitActive ?? false, false);

  // Exempt /messages pulses must never accumulate visitMs or commit a visit.
  f.advance(1000, { exempt: true });
  f.advance(1000, { exempt: true });
  assert.equal(f.usage.visits ?? 0, 0);
  assert.equal(f.usage.visitMs, 9_000);

  // Leaving for >= cooldown discards the uncommitted candidate without burning a visit.
  const resetAfterBreak = reconcile(f.site, structuredClone(f.usage), f.time + 30 * 60_000);
  assert.equal(resetAfterBreak.visits ?? 0, 0);
  assert.equal(resetAfterBreak.visitMs, undefined);
  assert.equal(resetAfterBreak.lastActiveAt, undefined);

  // Returning after 29m59.999s keeps accumulating; 10th active second commits visit 1.
  f.advance(1000);
  assert.equal(f.usage.visits, undefined);
  f.engine.interrupt();
  const almostBreak = reconcile(f.site, structuredClone(f.usage), f.usage.lastActiveAt + 30 * 60_000 - 1);
  assert.equal(almostBreak.visitMs, 9_000);
  assert.equal(f.usage.visits, undefined);
  // Start a new pulse right on the same visit candidate (1s -> 9s+1s = 10s).
  f.advance(0);
  f.advance(1000);
  assert.equal(f.usage.visits, 1);
  assert.equal(f.usage.visitActive, true);
  assert.equal(f.usage.visitMs, undefined);

  // Short check (1 minute total) stays on visit 1 when returning < cooldown later.
  for (let i = 0; i < 50; i++) f.advance(1000);
  const midBreak = reconcile(f.site, structuredClone(f.usage), f.time + 29 * 60_000);
  assert.equal(midBreak.visits, 1);
  assert.equal(midBreak.visitActive, true);

  // Staying away >= cooldown ends visit 1; next 10s active commits visit 2.
  let time = f.time + 30 * 60_000;
  let seq = 100;
  const engine2 = new Engine(() => time);
  let usage = reconcile(f.site, structuredClone(f.usage), time);
  assert.equal(usage.visitActive, undefined);
  const step = ms => {
    time += ms;
    usage = engine2.sample(f.site, {
      source: 'tab:2', host: 'facebook.com', seq: ++seq, at: time, lastInput: time,
      visible: true, exempt: false, playing: true, intentReady: true,
    }, usage);
  };
  step(0);
  for (let i = 0; i < 9; i++) step(1000);
  assert.equal(usage.visits, 1);
  step(1000);
  assert.equal(usage.visits, 2);
  assert.equal(usage.visitActive, true);
});

test('daily-only mode tracks lastActiveAt and visit counts separated by cooldown', () => {
  const f = fixture('youtube.com', { method: 'media', limit: 'daily', daily: 30, cooldown: 30, maxVisits: 2 });
  f.advance(0);
  for (let i = 0; i < 15; i++) f.advance(1000);
  assert.equal(f.usage.visits, 1);
  assert.equal(f.usage.visitActive, true);
  assert.equal(f.usage.lastActiveAt, f.time);

  // 1 ms before cooldown expires: still inside visit 1.
  const before = reconcile(f.site, structuredClone(f.usage), f.time + 30 * 60_000 - 1);
  assert.equal(before.visitActive, true);
  assert.equal(before.visits, 1);

  // At cooldown boundary: visit 1 ends, daily stays intact.
  const after = reconcile(f.site, structuredClone(f.usage), f.time + 30 * 60_000);
  assert.equal(after.visitActive, undefined);
  assert.equal(after.lastActiveAt, undefined);
  assert.equal(after.daily, 15_000);
  assert.equal(after.visits, 1);
});

test('last-visit invariant lets final visit finish before blocking until DST-safe reset', () => {
  const old = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    // Spring-forward day (23h): March 7, 2026 06:00 -> March 8, 2026 06:00.
    const start = new Date(2026, 2, 7, 10, 0).getTime();
    const nextReset = new Date(2026, 2, 8, 6, 0).getTime();
    const site = { ...newSite('x.com'), maxVisits: 2, daily: 30 };
    let time = start;
    let seq = 0;
    const engine = new Engine(() => time);
    let usage;
    const step = (ms, source = 'tab:1') => {
      time += ms;
      usage = engine.sample(site, {
        source, host: site.host, seq: ++seq, at: time, lastInput: time,
        visible: true, exempt: false, playing: true, intentReady: true,
      }, usage);
    };

    // Visit 1: 2 minutes active.
    step(0);
    for (let i = 0; i < 120; i++) step(1000);
    assert.equal(usage.visits, 1);
    assert.equal(blockDecision(site, usage, time), undefined);

    // Leave for 30 minutes -> start Visit 2 (final visit 2/2).
    time += 30 * 60_000;
    engine.interrupt();
    step(0, 'tab:2');
    for (let i = 0; i < 15; i++) step(1000, 'tab:2');
    assert.equal(usage.visits, 2);
    assert.equal(usage.visitActive, true);
    // Must NOT cut off mid-session during the final visit, even after restart!
    const restored = JSON.parse(JSON.stringify(usage));
    assert.equal(blockDecision(site, reconcile(site, restored, time + 5 * 60_000), time + 5 * 60_000), undefined);

    // Lowering maxVisits mid-visit still honors the active visit; raising after block unlocks.
    assert.equal(blockDecision({ ...site, maxVisits: 1 }, restored, time), undefined);

    // Once the final visit ends via >= cooldown break, hard block engages until next local reset (DST-safe).
    const afterBreakTime = time + 30 * 60_000;
    const blockedUsage = reconcile(site, structuredClone(restored), afterBreakTime);
    assert.deepEqual(blockDecision(site, blockedUsage, afterBreakTime), { until: nextReset, reason: 'visit' });
    assert.equal(blockUntil(site, blockedUsage, afterBreakTime), nextReset);
    assert.equal(nextReset - dayStart(afterBreakTime, 6), 23 * 3_600_000);

    // Raising maxVisits unlocks immediately while preserving any active cooldown.
    const withCooldown = { ...blockedUsage, cooldownUntil: afterBreakTime + 15 * 60_000 };
    assert.deepEqual(blockDecision({ ...site, maxVisits: 3 }, withCooldown, afterBreakTime), {
      until: afterBreakTime + 15 * 60_000,
      reason: 'cooldown',
    });

    // At 06:00 next day, visits reset to 0 and block lifts.
    const nextDayUsage = reconcile(site, structuredClone(blockedUsage), nextReset);
    assert.equal(nextDayUsage.visits, undefined);
    assert.equal(blockDecision(site, nextDayUsage, nextReset), undefined);
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }

  // Finishing the final visit via session cooldown (when daily still remains) blocks until reset with reason 'visit'.
  const f2 = fixture('x.com', { session: 10, cooldown: 30, daily: 30, maxVisits: 1 });
  f2.advance(0);
  for (let i = 0; i < 600; i++) f2.advance(1000);
  assert.equal(f2.usage.visits, 1);
  assert.equal(f2.usage.visitActive, undefined);
  const f2Reset = new Date(2026, 5, 2, 6, 0).getTime();
  assert.deepEqual(blockDecision(f2.site, f2.usage, f2.time), { until: f2Reset, reason: 'visit' });

  // Hitting daily budget simultaneously with the final visit reports reason 'daily'.
  const f3 = fixture('facebook.com', { limit: 'both', session: 10, cooldown: 30, daily: 10, maxVisits: 1 });
  f3.advance(0);
  for (let i = 0; i < 600; i++) f3.advance(1000);
  assert.deepEqual(blockDecision(f3.site, f3.usage, f3.time), { until: f2Reset, reason: 'daily' });

  // Active cooldown spanning past local reset survives rollover while visits reset.
  const lateReset = new Date(2026, 5, 2, 6, 0).getTime();
  const spanning = {
    day: dayStart(lateReset - 10 * 60_000, 6),
    daily: 300_000,
    session: 600_000,
    cooldownUntil: lateReset + 20 * 60_000,
    visits: 3,
  };
  const rolled = reconcile(newSite('facebook.com'), spanning, lateReset + 1_000);
  assert.equal(rolled.visits, undefined);
  assert.equal(rolled.daily, 0);
  assert.deepEqual(blockDecision(newSite('facebook.com'), rolled, lateReset + 1_000), {
    until: lateReset + 20 * 60_000,
    reason: 'cooldown',
  });
});
