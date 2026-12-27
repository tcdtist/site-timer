import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine, blockUntil, dayStart, reconcile, remaining } from '../dist/engine.js';
import { readFileSync } from 'node:fs';
import { newSite, hostname, origins, siteFor } from '../dist/sites.js';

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
  const f = fixture();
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
  assert.deepEqual(state, { day: reset, daily: 500, session: 21_000, cooldownUntil: 0 });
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

test('origins match explicit manifest optional_host_permissions schemes', () => {
  const manifest = JSON.parse(readFileSync(new URL('../public/manifest.json', import.meta.url), 'utf8'));
  const declaredSchemes = new Set(manifest.optional_host_permissions.map(pattern => pattern.split('://')[0]));
  assert.deepEqual([...declaredSchemes].sort(), ['http', 'https']);
  for (const host of ['facebook.com', 'youtube.com', 'news.example.com']) {
    const patterns = origins(host);
    assert.deepEqual(patterns, [`http://*.${host}/*`, `https://*.${host}/*`]);
    for (const pattern of patterns) {
      assert.ok(declaredSchemes.has(pattern.split('://')[0]), `undeclared scheme in ${pattern}`);
    }
  }
});
