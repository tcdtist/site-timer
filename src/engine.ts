import { currentWindowEnd, effectiveDailyMinutes, effectiveMaxVisits, scheduleBlockDecision, type ScheduleRule } from './schedule.js';
import { minute, visitGraceMs, type BlockDecision, type BlockReason, type Site } from './sites.js';

export const maxGap = 2_500;
export type Usage = {
  day: number;
  daily: number;
  session: number;
  cooldownUntil: number;
  lastActiveAt?: number;
  visits?: number;
  visitMs?: number;
  visitActive?: boolean;
};
export type Pulse = {
  type: 'pulse'; seq: number; at: number; visible: boolean; lastInput: number;
  playing: boolean; exempt: boolean; intentReady: boolean; title?: string;
};
export type ChargeSlice = { day: number; ms: number; startAt: number; endAt: number; visitActive?: boolean };
export type VisitEvent = { day: number; at: number };
type Sample = Pulse & { source: string; host: string };

export function dayStart(now: number, reset: number) {
  const local = new Date(now);
  local.setHours(reset, 0, 0, 0);
  if (+local > now) {
    // Reconstruct the prior calendar date so a DST-normalized hour cannot leak.
    const prior = new Date(now);
    return +(new Date(prior.getFullYear(), prior.getMonth(), prior.getDate() - 1, reset));
  }
  return +local;
}

function nextDay(day: number, reset: number) {
  const local = new Date(day);
  return +(new Date(local.getFullYear(), local.getMonth(), local.getDate() + 1, reset));
}

export function reconcile(site: Site, usage: Usage | undefined, now: number): Usage {
  const day = dayStart(now, site.reset);
  const next = usage ?? { day, daily: 0, session: 0, cooldownUntil: 0 };
  if (next.day < day) {
    next.daily = 0;
    next.day = day;
    delete next.visits;
    delete next.visitMs;
    delete next.visitActive;
  }
  if (next.cooldownUntil && next.cooldownUntil <= now) {
    next.cooldownUntil = 0;
    next.session = 0;
    delete next.lastActiveAt;
    delete next.visitMs;
    delete next.visitActive;
  } else if (
    !next.cooldownUntil &&
    next.lastActiveAt !== undefined &&
    (next.session > 0 || (next.visitMs ?? 0) > 0 || next.visitActive === true) &&
    now - next.lastActiveAt >= site.cooldown * minute
  ) {
    // Grant a fresh session and end the current visit after staying away for a full cooldown break.
    if (site.limit !== 'daily') next.session = 0;
    delete next.lastActiveAt;
    delete next.visitMs;
    delete next.visitActive;
  }
  return next;
}

const blockRank: Record<BlockReason, number> = { daily: 4, group: 3, visit: 2, schedule: 2, cooldown: 1 };

export function effectiveSite(site: Site, now: number): Site {
  if (!site.schedule?.enabled) return site;
  const day = dayStart(now, site.reset);
  const daily = effectiveDailyMinutes(site.daily, site.schedule, day);
  const maxVisits = effectiveMaxVisits(site.maxVisits ?? 0, site.schedule, day);
  return daily === site.daily && maxVisits === (site.maxVisits ?? 0)
    ? site
    : { ...site, daily, maxVisits };
}

export function blockDecision(site: Site, usage: Usage, now: number): BlockDecision | undefined {
  const activeSite = effectiveSite(site, now);
  const resetAt = nextDay(dayStart(now, activeSite.reset), activeSite.reset);
  const candidates: BlockDecision[] = [];
  if (usage.cooldownUntil > now) {
    candidates.push({ until: usage.cooldownUntil, reason: 'cooldown' });
  }
  if (activeSite.limit !== 'session' && usage.daily >= activeSite.daily * minute) {
    candidates.push({ until: resetAt, reason: 'daily' });
  }
  const maxVisits = activeSite.maxVisits ?? 0;
  // Last-visit invariant: allow the final visit (N/N) to finish; block only once it ends.
  if (maxVisits > 0 && !usage.visitActive && (usage.visits ?? 0) >= maxVisits) {
    candidates.push({ until: resetAt, reason: 'visit' });
  }
  const sched = scheduleBlockDecision(activeSite.schedule, now);
  if (sched) {
    candidates.push({ until: sched.until, reason: 'schedule', opensLabel: sched.opensLabel });
  }
  if (!candidates.length) return;
  return candidates.reduce((best, item) =>
    item.until > best.until || (item.until === best.until && blockRank[item.reason] > blockRank[best.reason])
      ? item
      : best);
}

export function blockUntil(site: Site, usage: Usage, now: number) {
  return blockDecision(site, usage, now)?.until ?? 0;
}

export function remaining(site: Site, usage: Usage, now?: number) {
  const activeSite = now !== undefined ? effectiveSite(site, now) : site;
  return Math.max(0, Math.min(
    activeSite.limit === 'daily' ? Infinity : activeSite.session * minute - usage.session,
    activeSite.limit === 'session' ? Infinity : activeSite.daily * minute - usage.daily,
  ));
}

export class Engine {
  private previous?: Sample;
  private charging = false;

  constructor(private readonly clock: () => number = Date.now) {}

  interrupt() {
    this.previous = undefined;
    this.charging = false;
  }

  active(host: string) {
    return this.charging && this.previous?.host === host && this.clock() - this.previous.at <= maxGap;
  }

  sample(
    site: Site,
    current: Sample,
    existing?: Usage,
    onCharge?: (slice: ChargeSlice) => void,
    onVisit?: (event: VisitEvent) => void,
    options?: {
      maxChargeMs?: number;
      maxChargeAt?: (cursor: number) => number;
      extraResets?: number[];
      extraSchedules?: Array<ScheduleRule | undefined>;
      onCooldown?: () => void;
    },
  ): Usage {
    const previous = this.previous;
    if (previous?.source === current.source && current.seq <= previous.seq && current.at >= previous.at - maxGap) {
      return reconcile(site, existing, current.at);
    }
    this.previous = current;
    this.charging = false;
    const gap = current.at - (previous?.at ?? 0);
    if (!previous || previous.source !== current.source || previous.host !== current.host ||
        gap <= 0 || gap > maxGap || !previous.visible || !current.visible || current.exempt || previous.exempt ||
        (site.intent && (!previous.intentReady || !current.intentReady)) ||
        (site.method === 'media' && !current.playing)) {
      return reconcile(site, existing, current.at);
    }

    let end = current.at;
    if (site.method === 'interaction') {
      if (!previous.lastInput || previous.lastInput > previous.at) return reconcile(site, existing, end);
      end = Math.min(end, previous.lastInput + site.idle * 1_000);
    }

    const usage = reconcile(site, existing, previous.at);
    let cursor = previous.at;
    let budgetCap = options?.maxChargeMs ?? Infinity;
    const allSchedules = [site.schedule, ...(options?.extraSchedules ?? [])];
    const extraResets = options?.extraResets ?? [];
    while (cursor < end) {
      reconcile(site, usage, cursor);
      const activeSite = effectiveSite(site, cursor);
      let boundary = Math.min(end, nextDay(dayStart(cursor, activeSite.reset), activeSite.reset));
      for (const reset of extraResets) {
        boundary = Math.min(boundary, nextDay(dayStart(cursor, reset), reset));
      }
      for (const sched of allSchedules) {
        const wEnd = currentWindowEnd(sched, cursor);
        if (wEnd !== undefined && wEnd > cursor) boundary = Math.min(boundary, wEnd);
      }
      const blocked = blockUntil(activeSite, usage, cursor);
      if (blocked > cursor) {
        cursor = Math.min(blocked, boundary);
        continue;
      }
      let maxScheduleUntil = 0;
      for (const sched of allSchedules) {
        const sb = scheduleBlockDecision(sched, cursor);
        if (sb && sb.until > maxScheduleUntil) maxScheduleUntil = sb.until;
      }
      if (maxScheduleUntil > cursor) {
        // Advance to the window opening (capped by boundary/end) so straddling slices count inside the window.
        cursor = Math.min(boundary, maxScheduleUntil);
        continue;
      }
      const cursorCap = Math.min(budgetCap, options?.maxChargeAt ? options.maxChargeAt(cursor) : Infinity);
      if (cursorCap <= 0) {
        cursor = boundary;
        continue;
      }
      const take = Math.min(boundary - cursor, remaining(activeSite, usage), cursorCap);
      if (take > 0) {
        budgetCap -= take;
        usage.lastActiveAt = cursor + take;
        if (!usage.visitActive) {
          const nextVisitMs = (usage.visitMs ?? 0) + take;
          if (nextVisitMs >= visitGraceMs) {
            usage.visits = (usage.visits ?? 0) + 1;
            usage.visitActive = true;
            delete usage.visitMs;
            // Attribute the visit to the final millisecond of the charged interval
            // so a commit landing exactly on the reset boundary shares the interval's day and hour.
            onVisit?.({ day: dayStart(cursor, activeSite.reset), at: cursor + take - 1 });
          } else {
            usage.visitMs = nextVisitMs;
          }
        }
        onCharge?.({
          day: dayStart(cursor, activeSite.reset),
          ms: take,
          startAt: cursor,
          endAt: cursor + take,
          ...(usage.visitActive ? { visitActive: true } : {}),
        });
      }
      if (activeSite.limit !== 'daily') usage.session += take;
      if (activeSite.limit !== 'session') usage.daily += take;
      cursor += take;
      this.charging ||= take > 0;
      if (activeSite.limit !== 'daily' && usage.session >= activeSite.session * minute) {
        usage.cooldownUntil = cursor + activeSite.cooldown * minute;
        delete usage.lastActiveAt;
        delete usage.visitMs;
        delete usage.visitActive;
        options?.onCooldown?.();
      }
      if (take === 0) break;
    }
    return reconcile(site, usage, current.at);
  }
}
