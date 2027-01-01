import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine, dayStart } from '../dist/engine.js';
import { newSite } from '../dist/sites.js';
import {
  formatExportCsv,
  formatExportJson,
  localDateKey,
  maxHistoryDays,
  pruneHistory,
  recordActiveMs,
  recordBlockedHit,
  recordIntent,
  recordVisit,
  sanitizeHistoryMap,
  shouldCountBlockedHit,
} from '../dist/history.js';

test('daily rollover across local reset and DST transitions emits separate DailyRecord entries', () => {
  const old = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    // Spring-forward day boundary: March 7 06:00 -> March 8 06:00 (23h).
    const day1 = dayStart(new Date(2026, 2, 8, 5, 59, 55).getTime(), 6);
    const day2 = new Date(2026, 2, 8, 6, 0).getTime();
    const site = { ...newSite('youtube.com'), limit: 'daily', method: 'focus' };
    const engine = new Engine();
    let usage = { day: day1, daily: 0, session: 0, cooldownUntil: 0 };
    const charges = [];
    const visits = [];
    let seq = 0;

    // 9s before 06:00 reset on Day 1: still uncommitted.
    for (let s = 0; s <= 9; s++) {
      const at = day2 - 9_500 + s * 1_000;
      usage = engine.sample(site, {
        source: 'tab:1', host: site.host, seq: ++seq, at, lastInput: 0,
        visible: true, playing: false, exempt: false, intentReady: true,
      }, usage, slice => charges.push(slice), ev => visits.push(ev));
    }
    // 10 more seconds on Day 2 (06:00:00.5 -> 06:00:10.5): commits visit 1 on Day 2 at hour 6.
    for (let s = 1; s <= 10; s++) {
      const at = day2 + 500 + s * 1_000;
      usage = engine.sample(site, {
        source: 'tab:1', host: site.host, seq: ++seq, at, lastInput: 0,
        visible: true, playing: false, exempt: false, intentReady: true,
      }, usage, slice => charges.push(slice), ev => visits.push(ev));
    }

    let history;
    for (const c of charges) history = recordActiveMs(history, c.day, c.ms, day2);
    for (const v of visits) history = recordVisit(history, v.day, v.at, day2);

    assert.equal(history.length, 2);
    assert.equal(localDateKey(history[0].day), '2026-03-07');
    assert.equal(localDateKey(history[1].day), '2026-03-08');
    assert.equal(history[0].activeMs, 9_500);
    assert.equal(history[0].visits, 0);
    assert.equal(history[1].activeMs, 10_500);
    assert.equal(history[1].visits, 1);
    assert.equal(history[1].hours[6], 1);
    assert.equal(history[1].hours.reduce((a, b) => a + b, 0), 1);
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }
});

test('365-day rolling retention prunes oldest records accurately (including sparse gaps)', () => {
  let history = [];
  const start = new Date(2026, 0, 1, 6, 0, 0, 0);
  for (let i = 0; i < 370; i++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i, 6, 0).getTime();
    history = recordActiveMs(history, day, 60_000, day);
  }
  assert.equal(history.length, maxHistoryDays);
  assert.equal(localDateKey(history[0].day), '2026-01-06');
  assert.equal(localDateKey(history.at(-1).day), '2027-01-05');

  // Sparse gap > 365 calendar days still prunes the stale record.
  const oldDay = new Date(2025, 0, 1, 6, 0).getTime();
  const today = new Date(2026, 0, 2, 6, 0).getTime();
  const sparse = pruneHistory([{ day: oldDay, visits: 2, activeMs: 120_000, blockedHits: 1, hours: [], intents: {} }], today);
  assert.deepEqual(sparse, []);
});

test('blockedHits deduplicate per blocked episode and recount on reload or new episode', () => {
  const episodes = {};
  const key1 = 'facebook.com|cooldown|1000';
  // Entering blocked state on tab 1 doc A counts once across repeated pulses.
  assert.deepEqual(shouldCountBlockedHit(episodes, '1:docA', key1), { count: true, changed: true });
  assert.deepEqual(shouldCountBlockedHit(episodes, '1:docA', key1), { count: false, changed: false });
  assert.deepEqual(shouldCountBlockedHit(episodes, '1:docA', key1), { count: false, changed: false });

  // Reloading creates a new documentId -> counts as a new blocked hit.
  assert.deepEqual(shouldCountBlockedHit(episodes, '1:docB', key1), { count: true, changed: true });
  assert.deepEqual(shouldCountBlockedHit(episodes, '1:docB', key1), { count: false, changed: false });

  // Clearing blocked state (e.g. entering /messages or cooldown expiring) resets the episode.
  assert.deepEqual(shouldCountBlockedHit(episodes, '1:docB', undefined), { count: false, changed: true });
  assert.deepEqual(shouldCountBlockedHit(episodes, '1:docB', undefined), { count: false, changed: false });
  assert.deepEqual(shouldCountBlockedHit(episodes, '1:docB', key1), { count: true, changed: true });

  // Distinct block episode on the same document recounts cleanly.
  assert.deepEqual(shouldCountBlockedHit(episodes, '1:docB', 'facebook.com|cooldown|2000'), { count: true, changed: true });
});

test('localDateKey uses local calendar date and hours[h] maps local clock hour', () => {
  const old = process.env.TZ;
  try {
    process.env.TZ = 'Asia/Ho_Chi_Minh';
    // 2026-06-01 06:00 local is 2026-05-31T23:00:00Z — must stay 2026-06-01!
    const day = new Date(2026, 5, 1, 6, 0).getTime();
    assert.equal(localDateKey(day), '2026-06-01');
    const at = new Date(2026, 5, 1, 21, 35).getTime();
    let history = recordVisit(undefined, day, at, day);
    history = recordBlockedHit(history, day, day);
    history = recordIntent(history, day, 'work', day);
    history = recordIntent(history, day, 'custom', day);
    assert.equal(history[0].visits, 1);
    assert.equal(history[0].blockedHits, 1);
    assert.equal(history[0].hours[21], 1);
    assert.deepEqual(history[0].intents, { work: 1, custom: 1 });
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }
});

test('visit committed exactly at the reset boundary keeps day and hour on the same side', () => {
  const old = process.env.TZ;
  try {
    process.env.TZ = 'Asia/Ho_Chi_Minh';
    // Reset at 06:00 on June 2, 2026: active 05:59:50 -> 06:00:00 belongs to June 1, hour 05.
    const day1 = new Date(2026, 5, 1, 6, 0).getTime();
    const resetBoundary = new Date(2026, 5, 2, 6, 0).getTime();
    const site = { ...newSite('youtube.com'), limit: 'daily', method: 'focus' };
    const engine = new Engine();
    let usage = { day: day1, daily: 0, session: 0, cooldownUntil: 0 };
    const visits = [];
    for (let s = 0; s <= 10; s++) {
      const at = resetBoundary - 10_000 + s * 1_000;
      usage = engine.sample(site, {
        source: 'tab:1', host: site.host, seq: s + 1, at, lastInput: 0,
        visible: true, playing: false, exempt: false, intentReady: true,
      }, usage, undefined, ev => visits.push(ev));
    }
    assert.equal(visits.length, 1);
    assert.equal(localDateKey(visits[0].day), '2026-06-01');
    assert.equal(new Date(visits[0].at).getHours(), 5);
    const history = recordVisit(undefined, visits[0].day, visits[0].at, resetBoundary);
    assert.equal(history.length, 1);
    assert.equal(localDateKey(history[0].day), '2026-06-01');
    assert.equal(history[0].hours[5], 1);
    assert.equal(history[0].hours[6], 0);
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }
});

test('records sharing the same local date merge across reset-hour changes', () => {
  const dayA = new Date(2026, 5, 1, 6, 0).getTime();
  const dayB = new Date(2026, 5, 1, 8, 0).getTime();
  const merged = pruneHistory([
    { day: dayA, visits: 2, activeMs: 300_000, blockedHits: 1, hours: Array.from({ length: 24 }, (_, h) => (h === 9 ? 2 : 0)), intents: { work: 1 } },
    { day: dayB, visits: 1, activeMs: 180_000, blockedHits: 2, hours: Array.from({ length: 24 }, (_, h) => (h === 21 ? 1 : 0)), intents: { work: 2, ai_news: 1 } },
  ], dayB);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].day, dayB);
  assert.equal(merged[0].visits, 3);
  assert.equal(merged[0].activeMs, 480_000);
  assert.equal(merged[0].blockedHits, 3);
  assert.equal(merged[0].hours[9], 2);
  assert.equal(merged[0].hours[21], 1);
  assert.deepEqual(merged[0].intents, { work: 3, ai_news: 1 });
});

test('numeric JSON and CSV exports strip injected titles, URLs, unknown fields, and >365d records', () => {
  const stale = new Date(2024, 0, 1, 6, 0).getTime();
  const day = new Date(2026, 5, 1, 6, 0).getTime();
  const dayLater = new Date(2026, 5, 1, 8, 0).getTime();
  const dirty = {
    'facebook.com': [
      { day: stale, visits: 9, activeMs: 999_000, blockedHits: 4, hours: [], intents: {} },
      {
        day,
        visits: 2,
        activeMs: 420_000,
        blockedHits: 1,
        hours: Array.from({ length: 24 }, (_, h) => (h === 21 ? 2 : 0)),
        intents: { work: 1, custom: 1, leakedText: 'SECRET-NOTE', __proto__: { bad: 1 } },
        title: 'Secret Video Title',
        url: 'https://www.facebook.com/private-path?token=xyz',
      },
      { day: dayLater, visits: 1, activeMs: 60_000, blockedHits: 0, hours: [], intents: { work: 1 } },
    ],
    'evil=formula': [
      { day, visits: 1, activeMs: 1000, blockedHits: 0, hours: [], intents: {} },
    ],
  };

  const sanitized = sanitizeHistoryMap(dirty, { 'facebook.com': dayLater });
  assert.deepEqual(Object.keys(sanitized), ['facebook.com']);
  assert.equal(sanitized['facebook.com'].length, 1);
  assert.equal(sanitized['facebook.com'][0].visits, 3);

  const exportedAt = new Date(2026, 5, 2, 0, 0, 0).getTime();
  const json = formatExportJson(dirty, undefined, exportedAt, exportedAt);
  const parsed = JSON.parse(json);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.rows.length, 1);
  assert.deepEqual(Object.keys(parsed.rows[0]), ['date', 'host', 'weekday', 'visits', 'activeMs', 'blockedHits', 'hours', 'intents']);
  assert.equal(parsed.rows[0].date, '2026-06-01');
  assert.equal(parsed.rows[0].weekday, 'Mon');
  assert.equal(parsed.rows[0].visits, 3);
  assert.equal(parsed.rows[0].activeMs, 480_000);
  assert.deepEqual(parsed.rows[0].intents, { work: 2, custom: 1 });
  assert.doesNotMatch(json, /Secret Video Title|private-path|SECRET-NOTE|token=xyz|evil|2024-01-01/);

  const csv = formatExportCsv(dirty, undefined, exportedAt);
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('date,host,weekday,visits,activeMs,blockedHits,h00,'));
  assert.ok(lines[0].endsWith(',intent_skip'));
  assert.ok(lines[1].startsWith('2026-06-01,facebook.com,Mon,3,480000,1,'));
  assert.doesNotMatch(csv, /Secret Video Title|private-path|SECRET-NOTE|token=xyz|evil|2024-01-01/);
});
