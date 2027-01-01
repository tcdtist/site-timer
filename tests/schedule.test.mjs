import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine, blockDecision, dayStart, remaining } from '../dist/engine.js';
import {
  effectiveDailyMinutes,
  effectiveMaxVisits,
  isWeekendDay,
  parseWindowsText,
  sanitizeSchedule,
  scheduleBlockDecision,
} from '../dist/schedule.js';
import { newSite } from '../dist/sites.js';

test('parseWindowsText validates 24h same-day windows and rejects inverted ranges', () => {
  const ok = parseWindowsText('19:30-21:30, 12:00-13:30');
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.windows, [
    { start: '12:00', end: '13:30' },
    { start: '19:30', end: '21:30' },
  ]);
  assert.match(parseWindowsText('22:00-02:00').error ?? '', /same day/i);
  assert.match(parseWindowsText('13:00-13:00').error ?? '', /same day/i);
  assert.match(parseWindowsText('25:00-26:00').error ?? '', /invalid/i);
  assert.match(parseWindowsText('not-a-window').error ?? '', /invalid/i);
});

test('weekday vs weekend overrides resolve by local reset day across DST transitions', () => {
  const old = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    const rule = sanitizeSchedule({
      enabled: true,
      weekday: { dailyMinutes: 15, maxVisits: 2 },
      weekend: { dailyMinutes: 45, maxVisits: 0 },
    }, 50);
    // Friday March 6 2026 06:00 -> Saturday March 7 2026 05:59 is STILL Friday's reset day (weekday).
    const friDay = dayStart(new Date(2026, 2, 7, 5, 59).getTime(), 6);
    assert.equal(isWeekendDay(friDay), false);
    assert.equal(effectiveDailyMinutes(30, rule, friDay), 15);
    assert.equal(effectiveMaxVisits(3, rule, friDay), 2);

    // Saturday March 7 2026 06:00 -> weekend override applies (including spring-forward Sunday March 8).
    const satDay = dayStart(new Date(2026, 2, 7, 6, 0).getTime(), 6);
    const sunDay = dayStart(new Date(2026, 2, 8, 6, 0).getTime(), 6);
    assert.equal(isWeekendDay(satDay), true);
    assert.equal(isWeekendDay(sunDay), true);
    assert.equal(effectiveDailyMinutes(30, rule, sunDay), 45);
    assert.equal(effectiveMaxVisits(3, rule, sunDay), 0);

    // Disabled rule falls back cleanly to base limits.
    const disabled = { ...rule, enabled: false };
    assert.equal(effectiveDailyMinutes(30, disabled, friDay), 30);
    assert.equal(effectiveMaxVisits(3, disabled, friDay), 3);
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }
});

test('allowed windows enforce exact boundaries and wrap cleanly to next day', () => {
  const rule = {
    enabled: true,
    windows: [
      { start: '12:00', end: '13:30' },
      { start: '19:30', end: '21:30' },
    ],
  };
  const at = (d, h, m, s = 0, ms = 0) => new Date(2026, 5, d, h, m, s, ms).getTime();

  // 11:59:59.999 -> blocked, opens at 12:00
  assert.deepEqual(scheduleBlockDecision(rule, at(1, 11, 59, 59, 999)), {
    until: at(1, 12, 0, 0, 0),
    opensLabel: '12:00',
  });
  // 12:00:00.000 -> inside
  assert.equal(scheduleBlockDecision(rule, at(1, 12, 0, 0, 0)), undefined);
  // 13:29:59.999 -> inside
  assert.equal(scheduleBlockDecision(rule, at(1, 13, 29, 59, 999)), undefined);
  // 13:30:00.000 -> blocked, opens at 19:30
  assert.deepEqual(scheduleBlockDecision(rule, at(1, 13, 30, 0, 0)), {
    until: at(1, 19, 30, 0, 0),
    opensLabel: '19:30',
  });
  // 21:30:00.000 -> next-day wrap to tomorrow 12:00
  assert.deepEqual(scheduleBlockDecision(rule, at(1, 21, 30, 0, 0)), {
    until: at(2, 12, 0, 0, 0),
    opensLabel: '12:00',
  });
});

test('window blocking never consumes visits, preserves active cooldown, and stops at window end', () => {
  const schedule = { enabled: true, windows: [{ start: '12:00', end: '13:30' }] };
  const site = { ...newSite('facebook.com'), schedule };
  const beforeOpen = new Date(2026, 5, 1, 11, 0, 0).getTime();
  const engine = new Engine();
  const cooldownUntil = beforeOpen + 15 * 60_000;
  let usage = { day: dayStart(beforeOpen, 6), daily: 0, session: 0, cooldownUntil, visits: 0 };

  // Block decision reports schedule (12:00 > 11:15 cooldown) while cooldownUntil stays intact.
  assert.deepEqual(blockDecision(site, usage, beforeOpen), {
    until: new Date(2026, 5, 1, 12, 0, 0).getTime(),
    reason: 'schedule',
    opensLabel: '12:00',
  });
  assert.equal(usage.cooldownUntil, cooldownUntil);

  // Sampling outside the window charges 0ms and never increments visits.
  engine.sample(site, { source: 't:1', host: site.host, seq: 1, at: beforeOpen, visible: true, lastInput: beforeOpen, playing: false, exempt: false, intentReady: true }, usage);
  usage = engine.sample(site, { source: 't:1', host: site.host, seq: 2, at: beforeOpen + 1_000, visible: true, lastInput: beforeOpen + 1_000, playing: false, exempt: false, intentReady: true }, usage);
  assert.equal(usage.daily, 0);
  assert.equal(usage.visits, 0);
  assert.equal(usage.cooldownUntil, cooldownUntil);

  // Sampling straddling 13:30:00 stops charging exactly at 13:30:00.000 (500ms charged, not 1000ms).
  const straddleStart = new Date(2026, 5, 1, 13, 29, 59, 500).getTime();
  const engine2 = new Engine();
  let u2 = { day: dayStart(straddleStart, 6), daily: 0, session: 0, cooldownUntil: 0 };
  engine2.sample(site, { source: 't:2', host: site.host, seq: 1, at: straddleStart, visible: true, lastInput: straddleStart, playing: false, exempt: false, intentReady: true }, u2);
  u2 = engine2.sample(site, { source: 't:2', host: site.host, seq: 2, at: straddleStart + 1_000, visible: true, lastInput: straddleStart + 1_000, playing: false, exempt: false, intentReady: true }, u2);
  assert.equal(u2.daily, 500);
  assert.equal(remaining(site, u2, straddleStart), 10 * 60_000 - 500);
});

test('window wholly inside a DST spring-forward gap is skipped for the next reachable opening', () => {
  const old = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    // On March 8, 2026 in America/New_York, 02:00-03:00 springs forward (0ms duration).
    const rule = { enabled: true, windows: [{ start: '02:00', end: '03:00' }] };
    const beforeGap = new Date(2026, 2, 8, 1, 59, 0).getTime();
    const nextRealOpen = new Date(2026, 2, 9, 2, 0, 0).getTime();
    assert.deepEqual(scheduleBlockDecision(rule, beforeGap), {
      until: nextRealOpen,
      opensLabel: '02:00',
    });
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }
});

test('group-level schedule windows credit straddling slices on both window open and close', () => {
  const groupSchedule = { enabled: true, windows: [{ start: '12:00', end: '13:30' }] };
  const site = { ...newSite('youtube.com'), limit: 'daily', daily: 60, method: 'focus' };

  // Straddling window open: 11:59:59.500 -> 12:00:00.500 credits exact 500ms.
  const openStart = new Date(2026, 5, 1, 11, 59, 59, 500).getTime();
  const engine1 = new Engine();
  let u1 = { day: dayStart(openStart, 6), daily: 0, session: 0, cooldownUntil: 0 };
  engine1.sample(site, { source: 't:1', host: site.host, seq: 1, at: openStart, lastInput: 0, visible: true, playing: false, exempt: false, intentReady: true }, u1);
  u1 = engine1.sample(
    site,
    { source: 't:1', host: site.host, seq: 2, at: openStart + 1_000, lastInput: 0, visible: true, playing: false, exempt: false, intentReady: true },
    u1,
    undefined,
    undefined,
    { extraSchedules: [groupSchedule] },
  );
  assert.equal(u1.daily, 500);

  // Straddling window close: 13:29:59.500 -> 13:30:00.500 credits exact 500ms.
  const closeStart = new Date(2026, 5, 1, 13, 29, 59, 500).getTime();
  const engine2 = new Engine();
  let u2 = { day: dayStart(closeStart, 6), daily: 0, session: 0, cooldownUntil: 0 };
  engine2.sample(site, { source: 't:2', host: site.host, seq: 1, at: closeStart, lastInput: 0, visible: true, playing: false, exempt: false, intentReady: true }, u2);
  u2 = engine2.sample(
    site,
    { source: 't:2', host: site.host, seq: 2, at: closeStart + 1_000, lastInput: 0, visible: true, playing: false, exempt: false, intentReady: true },
    u2,
    undefined,
    undefined,
    { extraSchedules: [groupSchedule] },
  );
  assert.equal(u2.daily, 500);
});
