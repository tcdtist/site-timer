import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine, dayStart } from '../dist/engine.js';
import {
  chargeGroup,
  endGroupVisit,
  groupBlockDecision,
  groupRemainingMs,
  groupsForHost,
  reconcileGroup,
  recordGroupVisit,
  removeHostFromGroups,
  sanitizeGroup,
} from '../dist/groups.js';
import { newSite } from '../dist/sites.js';

const base = new Date(2026, 5, 1, 10, 0).getTime();

test('sanitizeGroup validates names, hosts, limits, and resets strictly', () => {
  const allowed = new Set(['facebook.com', 'youtube.com', 'x.com']);
  const ok = sanitizeGroup({
    id: 'social-video',
    name: '  Social   & Video  ',
    hosts: ['facebook.com', 'youtube.com', 'evil.com', 'facebook.com'],
    dailyMinutes: 60,
    maxVisits: 5,
    reset: 6,
  }, allowed);
  assert.deepEqual(ok, {
    id: 'social-video',
    name: 'Social & Video',
    hosts: ['facebook.com', 'youtube.com'],
    dailyMinutes: 60,
    maxVisits: 5,
    reset: 6,
  });
  assert.equal(sanitizeGroup({ name: '', hosts: ['facebook.com'] }, allowed), undefined);
  assert.equal(sanitizeGroup({ name: 'Empty', hosts: ['not-tracked.com'] }, allowed), undefined);
  // Out-of-range dailyMinutes (e.g., 3) falls back safely to 0 (disabled).
  assert.equal(sanitizeGroup({ name: 'Bad', hosts: ['x.com'], dailyMinutes: 3 }, allowed).dailyMinutes, 0);
});

test('time charged on youtube.com deducts from shared group pool and blocks all members at 60m', () => {
  const yt = { ...newSite('youtube.com'), daily: 90, limit: 'daily', method: 'focus' };
  const fb = { ...newSite('facebook.com'), daily: 30, limit: 'daily', method: 'focus' };
  const group = { id: 'social-video', name: 'Social & Video', hosts: ['facebook.com', 'youtube.com', 'x.com'], dailyMinutes: 60, reset: 6 };

  let gu = reconcileGroup(group, undefined, base);
  gu = chargeGroup(group, gu, 59 * 60_000 + 59_000, base + 59 * 60_000 + 59_000);
  assert.equal(groupRemainingMs(group, gu, base), 1_000);

  // Engine charges only the tightest remaining budget (1000ms) across a 2000ms pulse.
  const engine = new Engine();
  const charges = [];
  let fbUsage = { day: dayStart(base, 6), daily: 0, session: 0, cooldownUntil: 0 };
  const maxChargeMs = groupRemainingMs(group, gu, base);
  engine.sample(fb, { source: 't:1', host: fb.host, seq: 1, at: base, visible: true, lastInput: 0, playing: false, exempt: false, intentReady: true }, fbUsage);
  fbUsage = engine.sample(
    fb,
    { source: 't:1', host: fb.host, seq: 2, at: base + 2_000, visible: true, lastInput: 0, playing: false, exempt: false, intentReady: true },
    fbUsage,
    slice => charges.push(slice),
    undefined,
    { maxChargeMs },
  );
  assert.equal(charges.length, 1);
  assert.equal(charges[0].ms, 1_000);
  assert.equal(fbUsage.daily, 1_000);

  gu = chargeGroup(group, gu, charges[0].ms, charges[0].endAt);
  assert.equal(groupRemainingMs(group, gu, base + 2_000), 0);
  const nextReset = new Date(2026, 5, 2, 6, 0).getTime();
  assert.deepEqual(groupBlockDecision(group, gu, base + 2_000), { until: nextReset, reason: 'group' });
  assert.deepEqual(groupsForHost([group], yt.host).map(g => g.id), ['social-video']);
  assert.deepEqual(groupsForHost([group], 'other.com'), []);
});

test('group maxVisits obeys last-visit invariant and ends cleanly on cooldown or break', () => {
  const group = { id: 'social', name: 'Social', hosts: ['facebook.com', 'x.com'], dailyMinutes: 0, maxVisits: 2, reset: 6 };
  let gu = recordGroupVisit(group, undefined, base);
  assert.equal(gu.visits, 1);
  assert.equal(gu.visitActive, true);
  assert.equal(groupBlockDecision(group, gu, base), undefined);

  // Break >= 30m ends visit 1.
  gu = reconcileGroup(group, gu, base + 30 * 60_000);
  assert.equal(gu.visitActive, undefined);

  // Visit 2 (final visit) must NOT block mid-session!
  gu = recordGroupVisit(group, gu, base + 30 * 60_000);
  assert.equal(gu.visits, 2);
  assert.equal(gu.visitActive, true);
  assert.equal(groupBlockDecision(group, gu, base + 31 * 60_000), undefined);

  // Ending visit 2 via session cooldown blocks the group until next reset.
  gu = endGroupVisit(gu);
  const nextReset = new Date(2026, 5, 2, 6, 0).getTime();
  assert.deepEqual(groupBlockDecision(group, gu, base + 31 * 60_000), { until: nextReset, reason: 'group' });
});

test('group reset across DST transition clears activeMs/visits without affecting site cooldowns', () => {
  const old = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    // Spring-forward: March 7 2026 06:00 -> March 8 2026 06:00 (23h).
    const day1 = new Date(2026, 2, 7, 6, 0).getTime();
    const day2 = new Date(2026, 2, 8, 6, 0).getTime();
    const group = { id: 'g', name: 'G', hosts: ['facebook.com'], dailyMinutes: 60, maxVisits: 2, reset: 6 };
    const gu = { day: day1, activeMs: 3_600_000, visits: 2 };
    assert.deepEqual(groupBlockDecision(group, gu, day2 - 1), { until: day2, reason: 'group' });
    const rolled = reconcileGroup(group, gu, day2);
    assert.equal(rolled.activeMs, 0);
    assert.equal(rolled.visits, undefined);
    assert.equal(groupBlockDecision(group, rolled, day2), undefined);
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }
});

test('removeHostFromGroups cleans membership and removes empty groups cleanly', () => {
  const g1 = { id: 'multi', name: 'Multi', hosts: ['facebook.com', 'x.com'], dailyMinutes: 60, reset: 6 };
  const g2 = { id: 'solo', name: 'Solo', hosts: ['facebook.com'], dailyMinutes: 20, reset: 6 };
  const usage = { multi: { day: base, activeMs: 60_000 }, solo: { day: base, activeMs: 30_000 } };
  const cleaned = removeHostFromGroups([g1, g2], usage, 'facebook.com');
  assert.equal(cleaned.groups.length, 1);
  assert.deepEqual(cleaned.groups[0].hosts, ['x.com']);
  assert.ok(cleaned.groupUsage.multi);
  assert.equal(cleaned.groupUsage.solo, undefined);
});
