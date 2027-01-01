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

test('numeric JSON and CSV exports strip injected titles, URLs, and unknown fields', () => {
  const day = new Date(2026, 5, 1, 6, 0).getTime();
  const dirty = {
    'facebook.com': [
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
    ],
    'evil=formula': [
      { day, visits: 1, activeMs: 1000, blockedHits: 0, hours: [], intents: {} },
    ],
  };

  const sanitized = sanitizeHistoryMap(dirty);
  assert.deepEqual(Object.keys(sanitized), ['facebook.com']);

  const json = formatExportJson(dirty, undefined, Date.UTC(2026, 5, 2, 0, 0, 0));
  const parsed = JSON.parse(json);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.rows.length, 1);
  assert.deepEqual(Object.keys(parsed.rows[0]), ['date', 'host', 'weekday', 'visits', 'activeMs', 'blockedHits', 'hours', 'intents']);
  assert.equal(parsed.rows[0].date, '2026-06-01');
  assert.equal(parsed.rows[0].weekday, 'Mon');
  assert.deepEqual(parsed.rows[0].intents, { work: 1, custom: 1 });
  assert.doesNotMatch(json, /Secret Video Title|private-path|SECRET-NOTE|token=xyz|evil/);

  const csv = formatExportCsv(dirty);
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('date,host,weekday,visits,activeMs,blockedHits,h00,'));
  assert.ok(lines[0].endsWith(',intent_skip'));
  assert.ok(lines[1].startsWith('2026-06-01,facebook.com,Mon,2,420000,1,'));
  assert.doesNotMatch(csv, /Secret Video Title|private-path|SECRET-NOTE|token=xyz|evil/);
});
