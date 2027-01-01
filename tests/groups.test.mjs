import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine, dayStart } from '../dist/engine.js';
import {
  chargeGroup,
  createGroupChargeTracker,
  endGroupVisit,
  groupBlockDecision,
  groupBreakMinutes,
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

test('ongoing site visit crossing earlier group reset registers as group visit without new onVisit', () => {
  // Site resets at 06:00, group resets at 00:00 with maxVisits: 1.
  const site = { ...newSite('facebook.com'), limit: 'daily', daily: 30, cooldown: 30, reset: 6, maxVisits: 0 };
  const group = { id: 'mid', name: 'Midnight', hosts: ['facebook.com'], dailyMinutes: 0, maxVisits: 1, reset: 0 };
  const start = new Date(2026, 5, 1, 23, 59, 45).getTime();
  const midnight = new Date(2026, 5, 2, 0, 0, 0).getTime();
  const engine = new Engine();
  const charges = [];
  const visits = [];
  let usage = { day: dayStart(start, 6), daily: 0, session: 0, cooldownUntil: 0 };
  for (let s = 0; s <= 17; s++) {
    usage = engine.sample(
      site,
      { source: 't:1', host: site.host, seq: s + 1, at: start + s * 1_000, lastInput: start + s * 1_000, visible: true, playing: false, exempt: false, intentReady: true },
      usage,
      slice => charges.push(slice),
      ev => visits.push(ev),
    );
  }
  assert.equal(visits.length, 1);
  let gu;
  for (const slice of charges) {
    gu = chargeGroup(group, gu, slice.ms, slice.endAt, site.cooldown);
    if (slice.ms > 0 && slice.visitActive && !gu.visitActive) {
      gu = recordGroupVisit(group, gu, slice.endAt - 1, site.cooldown);
    }
  }
  for (const ev of visits) gu = recordGroupVisit(group, gu, ev.at, site.cooldown);

  // Midnight rolled the group over, and slice.visitActive recorded Visit 1 on June 2.
  assert.equal(gu.day, midnight);
  assert.equal(gu.visits, 1);
  assert.equal(gu.visitActive, true);
  // After leaving 30m, group visit cap blocks the second visit until June 3 00:00.
  const returned = reconcileGroup(group, gu, midnight + 31 * 60_000, site.cooldown);
  assert.deepEqual(groupBlockDecision(group, returned, midnight + 31 * 60_000), {
    until: new Date(2026, 5, 3, 0, 0, 0).getTime(),
    reason: 'group',
  });
});

test('group charging across reset boundary never leaks Day 1 ms into Day 2 or bypasses Day 1 block', () => {
  const day1 = new Date(2026, 5, 1, 6, 0, 0).getTime();
  const day2 = new Date(2026, 5, 2, 6, 0, 0).getTime();
  const group = { id: 'g', name: 'G', hosts: ['facebook.com', 'x.com'], dailyMinutes: 60, reset: 6 };
  assert.equal(groupBreakMinutes(group, [{ host: 'facebook.com', cooldown: 10 }, { host: 'x.com', cooldown: 30 }]), 30);

  // Direct chargeGroup replay: Day 1 500ms slice ends exactly at 06:00:00.000, Day 2 slice is 500ms.
  let gu = { day: day1, activeMs: 1_000 };
  gu = chargeGroup(group, gu, 500, day2, 30);
  assert.equal(gu.day, day1);
  assert.equal(gu.activeMs, 1_500);
  gu = chargeGroup(group, gu, 500, day2 + 500, 30);
  assert.equal(gu.day, day2);
  assert.equal(gu.activeMs, 500);
  // Stale slice older than Day 2 is ignored.
  gu = chargeGroup(group, gu, 500, day2, 30);
  assert.equal(gu.activeMs, 500);

  // Exhausted Day 1 group straddling group.reset (00:00) while site resets at 06:00:
  const site = { ...newSite('facebook.com'), limit: 'daily', daily: 30, reset: 6, method: 'focus' };
  const midGroup = { id: 'm', name: 'M', hosts: ['facebook.com'], dailyMinutes: 60, reset: 0 };
  const midDay1 = new Date(2026, 5, 1, 0, 0, 0).getTime();
  const midDay2 = new Date(2026, 5, 2, 0, 0, 0).getTime();
  const priorUsage = { day: midDay1, activeMs: 3_600_000 };
  const engine = new Engine();
  const charges = [];
  let fbUsage = { day: dayStart(midDay2 - 500, 6), daily: 0, session: 0, cooldownUntil: 0 };
  engine.sample(site, { source: 't:1', host: site.host, seq: 1, at: midDay2 - 500, lastInput: 0, visible: true, playing: false, exempt: false, intentReady: true }, fbUsage);
  fbUsage = engine.sample(
    site,
    { source: 't:1', host: site.host, seq: 2, at: midDay2 + 500, lastInput: 0, visible: true, playing: false, exempt: false, intentReady: true },
    fbUsage,
    slice => charges.push(slice),
    undefined,
    {
      extraResets: [midGroup.reset],
      maxChargeAt: cursor => {
        const reconciled = reconcileGroup(midGroup, priorUsage, cursor, 30);
        const gb = groupBlockDecision(midGroup, reconciled, cursor);
        if (gb && gb.reason === 'group' && gb.until > cursor) return 0;
        return groupRemainingMs(midGroup, reconciled, cursor);
      },
    },
  );
  // Day 1 500ms blocked; only Day 2 500ms charged!
  assert.equal(charges.length, 1);
  assert.equal(charges[0].ms, 500);
  assert.equal(charges[0].startAt, midDay2);
  assert.equal(fbUsage.daily, 500);
});

test('group pool stays atomic across a member site reset within a single pulse', () => {
  // Group resets at 00:00 with 700ms left in a 5-minute pool; member site resets at 06:00.
  const site = { ...newSite('facebook.com'), limit: 'daily', daily: 30, reset: 6, method: 'focus' };
  const group = { id: 'mid', name: 'Midnight', hosts: ['facebook.com'], dailyMinutes: 5, reset: 0 };
  const groupDay = new Date(2026, 5, 2, 0, 0, 0).getTime();
  const siteReset = new Date(2026, 5, 2, 6, 0, 0).getTime();
  const prior = { [group.id]: { day: groupDay, activeMs: 5 * 60_000 - 700 } };

  const engine = new Engine();
  const charges = [];
  const tracker = createGroupChargeTracker([group], prior, [site]);
  let usage = { day: dayStart(siteReset - 500, 6), daily: 0, session: 0, cooldownUntil: 0 };

  engine.sample(
    site,
    { source: 't:1', host: site.host, seq: 1, at: siteReset - 500, lastInput: 0, visible: true, playing: false, exempt: false, intentReady: true },
    usage,
  );
  usage = engine.sample(
    site,
    { source: 't:1', host: site.host, seq: 2, at: siteReset + 500, lastInput: 0, visible: true, playing: false, exempt: false, intentReady: true },
    usage,
    slice => {
      charges.push(slice);
      tracker.onCharge(slice);
    },
    event => tracker.onVisit(event.at),
    {
      maxChargeAt: cursor => tracker.maxChargeAt(cursor),
      extraResets: [group.reset],
    },
  );
  const committed = tracker.commit(siteReset + 500, false);

  assert.deepEqual(charges.map(c => c.ms), [500, 200]);
  assert.equal(committed[group.id].activeMs, 5 * 60_000);
  assert.equal(usage.daily, 200);
  assert.equal(groupRemainingMs(group, committed[group.id], siteReset + 500), 0);
});
