import { dayStart } from './engine.js';
import {
  effectiveDailyMinutes,
  effectiveMaxVisits,
  sanitizeSchedule,
  scheduleBlockDecision,
  type ScheduleRule,
} from './schedule.js';
import { hostname, minute, type BlockDecision } from './sites.js';

export type SiteGroup = {
  id: string;
  name: string;
  hosts: string[];
  dailyMinutes: number;
  maxVisits?: number;
  reset: number;
  schedule?: ScheduleRule;
};

export type GroupUsage = {
  day: number;
  activeMs: number;
  visits?: number;
  visitMs?: number;
  visitActive?: boolean;
  lastActiveAt?: number;
};

export const maxGroupNameLen = 40;

function nextResetAt(dayMs: number, reset: number): number {
  const local = new Date(dayMs);
  return new Date(local.getFullYear(), local.getMonth(), local.getDate() + 1, reset).getTime();
}

export function sanitizeGroup(raw: unknown, allowedHosts?: Set<string>): SiteGroup | undefined {
  if (!raw || typeof raw !== 'object') return;
  const src = raw as Record<string, unknown>;
  const rawName = typeof src.name === 'string' ? src.name.trim().replace(/\s+/g, ' ').slice(0, maxGroupNameLen) : '';
  if (!rawName) return;
  const rawId = typeof src.id === 'string' && /^[a-z0-9-]{1,48}$/.test(src.id)
    ? src.id
    : slugifyGroupId(rawName);
  const hosts: string[] = [];
  if (Array.isArray(src.hosts)) {
    for (const h of src.hosts) {
      if (typeof h !== 'string') continue;
      const clean = hostname(h);
      if (!clean || hosts.includes(clean)) continue;
      if (allowedHosts && !allowedHosts.has(clean)) continue;
      hosts.push(clean);
    }
  }
  if (!hosts.length) return;
  const dailyMinutes = typeof src.dailyMinutes === 'number' && Number.isInteger(src.dailyMinutes) &&
    (src.dailyMinutes === 0 || (src.dailyMinutes >= 5 && src.dailyMinutes <= 480))
    ? src.dailyMinutes
    : 0;
  const maxVisits = typeof src.maxVisits === 'number' && Number.isInteger(src.maxVisits) &&
    src.maxVisits >= 0 && src.maxVisits <= 100
    ? src.maxVisits
    : 0;
  const reset = typeof src.reset === 'number' && Number.isInteger(src.reset) &&
    src.reset >= 0 && src.reset <= 23
    ? src.reset
    : 6;
  const schedule = sanitizeSchedule(src.schedule, 100);
  const out: SiteGroup = { id: rawId, name: rawName, hosts, dailyMinutes, maxVisits, reset };
  if (schedule) out.schedule = schedule;
  return out;
}

export function slugifyGroupId(name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
  return base || 'group';
}

export function groupsForHost(groups: SiteGroup[] | undefined, host: string): SiteGroup[] {
  if (!groups?.length) return [];
  return groups.filter(group => group.hosts.includes(host));
}

export function reconcileGroup(
  group: SiteGroup,
  usage: GroupUsage | undefined,
  now: number,
  breakMinutes = 30,
): GroupUsage {
  const day = dayStart(now, group.reset);
  const next: GroupUsage = usage
    ? { ...usage }
    : { day, activeMs: 0 };
  if (next.day < day) {
    next.day = day;
    next.activeMs = 0;
    delete next.visits;
    delete next.visitMs;
    delete next.visitActive;
    delete next.lastActiveAt;
  }
  if (next.lastActiveAt !== undefined && now - next.lastActiveAt >= breakMinutes * minute) {
    delete next.visitMs;
    delete next.visitActive;
    delete next.lastActiveAt;
  }
  return next;
}

export function groupEffectiveLimits(group: SiteGroup, resetDayMs: number) {
  return {
    dailyMinutes: effectiveDailyMinutes(group.dailyMinutes, group.schedule, resetDayMs),
    maxVisits: effectiveMaxVisits(group.maxVisits ?? 0, group.schedule, resetDayMs),
  };
}

export function groupRemainingMs(group: SiteGroup, usage: GroupUsage, now: number): number {
  const day = dayStart(now, group.reset);
  const { dailyMinutes } = groupEffectiveLimits(group, day);
  if (dailyMinutes <= 0) return Infinity;
  return Math.max(0, dailyMinutes * minute - usage.activeMs);
}

export function groupBlockDecision(
  group: SiteGroup,
  usage: GroupUsage,
  now: number,
): (BlockDecision & { opensLabel?: string }) | undefined {
  const day = dayStart(now, group.reset);
  const resetAt = nextResetAt(day, group.reset);
  const { dailyMinutes, maxVisits } = groupEffectiveLimits(group, day);
  const scheduleBlock = scheduleBlockDecision(group.schedule, now);
  if (scheduleBlock) {
    const budgetBlock = (dailyMinutes > 0 && usage.activeMs >= dailyMinutes * minute) ||
      (maxVisits > 0 && !usage.visitActive && (usage.visits ?? 0) >= maxVisits);
    if (budgetBlock && resetAt >= scheduleBlock.until) {
      return { until: resetAt, reason: 'group' };
    }
    return { until: scheduleBlock.until, reason: 'schedule', opensLabel: scheduleBlock.opensLabel };
  }
  if (dailyMinutes > 0 && usage.activeMs >= dailyMinutes * minute) {
    return { until: resetAt, reason: 'group' };
  }
  if (maxVisits > 0 && !usage.visitActive && (usage.visits ?? 0) >= maxVisits) {
    return { until: resetAt, reason: 'group' };
  }
  return;
}

export function groupBreakMinutes(group: SiteGroup, sites: Array<{ host: string; cooldown: number }>): number {
  let maxCooldown = 0;
  for (const site of sites) {
    if (group.hosts.includes(site.host) && site.cooldown > maxCooldown) {
      maxCooldown = site.cooldown;
    }
  }
  return maxCooldown || 30;
}

export function chargeGroup(
  group: SiteGroup,
  usage: GroupUsage | undefined,
  ms: number,
  endAt: number,
  breakMinutes = 30,
): GroupUsage {
  const sliceAt = Math.max(0, endAt - 1);
  const sliceDay = dayStart(sliceAt, group.reset);
  const next = reconcileGroup(group, usage, sliceAt, breakMinutes);
  // Ignore slices older than the current reconciled reset day so pre-reset ms never leak forward.
  if (sliceDay < next.day) return next;
  if (next.day < sliceDay) next.day = sliceDay;
  if (ms > 0) {
    next.activeMs += Math.round(ms);
    next.lastActiveAt = endAt;
  }
  return next;
}

export function recordGroupVisit(
  group: SiteGroup,
  usage: GroupUsage | undefined,
  at: number,
  breakMinutes = 30,
): GroupUsage {
  const next = reconcileGroup(group, usage, at, breakMinutes);
  if (!next.visitActive) {
    next.visits = (next.visits ?? 0) + 1;
    next.visitActive = true;
    delete next.visitMs;
    next.lastActiveAt = at;
  }
  return next;
}

export function endGroupVisit(usage: GroupUsage | undefined): GroupUsage | undefined {
  if (!usage) return;
  const next = { ...usage };
  delete next.visitActive;
  delete next.visitMs;
  delete next.lastActiveAt;
  return next;
}

// Track provisional group usage across a single Engine.sample() call so every cursor
// observes slices and visits already credited earlier in the same pulse.
export function createGroupChargeTracker(
  groups: SiteGroup[],
  groupUsage: Record<string, GroupUsage> | undefined,
  sites: Array<{ host: string; cooldown: number }>,
) {
  const breaks = new Map(groups.map(g => [g.id, groupBreakMinutes(g, sites)]));
  const provisional = new Map<string, GroupUsage | undefined>(
    groups.map(g => [g.id, groupUsage?.[g.id]]),
  );
  return {
    maxChargeAt(cursor: number): number {
      let cap = Infinity;
      for (const group of groups) {
        const breakMin = breaks.get(group.id) ?? 30;
        const gu = reconcileGroup(group, provisional.get(group.id), cursor, breakMin);
        const gb = groupBlockDecision(group, gu, cursor);
        if (gb && gb.reason === 'group' && gb.until > cursor) return 0;
        const rem = groupRemainingMs(group, gu, cursor);
        if (rem < cap) cap = rem;
      }
      return cap;
    },
    onCharge(slice: { ms: number; endAt: number; visitActive?: boolean }): void {
      for (const group of groups) {
        const breakMin = breaks.get(group.id) ?? 30;
        let gu = chargeGroup(group, provisional.get(group.id), slice.ms, slice.endAt, breakMin);
        // Synchronize ongoing site visits even when a group resets earlier than the site
        // or was created mid-visit (no new site onVisit event fires in either case).
        if (slice.ms > 0 && slice.visitActive && !gu.visitActive) {
          gu = recordGroupVisit(group, gu, slice.endAt - 1, breakMin);
        }
        provisional.set(group.id, gu);
      }
    },
    onVisit(at: number): void {
      for (const group of groups) {
        const breakMin = breaks.get(group.id) ?? 30;
        provisional.set(group.id, recordGroupVisit(group, provisional.get(group.id), at, breakMin));
      }
    },
    commit(now: number, endedCooldown: boolean): Record<string, GroupUsage> {
      const out: Record<string, GroupUsage> = {};
      for (const group of groups) {
        const breakMin = breaks.get(group.id) ?? 30;
        let gu = provisional.get(group.id);
        if (endedCooldown) {
          const ended = endGroupVisit(gu);
          if (ended) gu = ended;
        }
        out[group.id] = reconcileGroup(group, gu, now, breakMin);
      }
      return out;
    },
  };
}

export function removeHostFromGroups(
  groups: SiteGroup[] | undefined,
  groupUsage: Record<string, GroupUsage> | undefined,
  host: string,
): { groups: SiteGroup[]; groupUsage: Record<string, GroupUsage> } {
  const nextGroups: SiteGroup[] = [];
  const nextUsage: Record<string, GroupUsage> = { ...(groupUsage ?? {}) };
  for (const group of groups ?? []) {
    const hosts = group.hosts.filter(h => h !== host);
    if (!hosts.length) {
      delete nextUsage[group.id];
      continue;
    }
    nextGroups.push(hosts.length === group.hosts.length ? group : { ...group, hosts });
  }
  return { groups: nextGroups, groupUsage: nextUsage };
}
