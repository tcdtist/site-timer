import { minute, type Site } from './sites.js';

export const maxGap = 2_500;
export type Usage = { day: number; daily: number; session: number; cooldownUntil: number; lastActiveAt?: number };
export type Pulse = {
  type: 'pulse'; seq: number; at: number; visible: boolean; lastInput: number;
  playing: boolean; exempt: boolean; intentReady: boolean; title?: string;
};
export type ChargeSlice = { day: number; ms: number; startAt: number; endAt: number };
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
  }
  if (next.cooldownUntil && next.cooldownUntil <= now) {
    next.cooldownUntil = 0;
    next.session = 0;
    delete next.lastActiveAt;
  } else if (
    site.limit !== 'daily' &&
    !next.cooldownUntil &&
    next.session > 0 &&
    next.lastActiveAt &&
    now - next.lastActiveAt >= site.cooldown * minute
  ) {
    // Grant a fresh session after staying away for at least a full cooldown break.
    next.session = 0;
    delete next.lastActiveAt;
  }
  return next;
}

export function blockUntil(site: Site, usage: Usage, now: number) {
  const daily = site.limit !== 'session' && usage.daily >= site.daily * minute
    ? nextDay(dayStart(now, site.reset), site.reset) : 0;
  return Math.max(usage.cooldownUntil, daily);
}

export function remaining(site: Site, usage: Usage) {
  return Math.max(0, Math.min(
    site.limit === 'daily' ? Infinity : site.session * minute - usage.session,
    site.limit === 'session' ? Infinity : site.daily * minute - usage.daily,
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

  sample(site: Site, current: Sample, existing?: Usage, onCharge?: (slice: ChargeSlice) => void): Usage {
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
    while (cursor < end) {
      reconcile(site, usage, cursor);
      const boundary = Math.min(end, nextDay(dayStart(cursor, site.reset), site.reset));
      const blocked = blockUntil(site, usage, cursor);
      if (blocked > cursor) {
        cursor = Math.min(blocked, boundary);
        continue;
      }
      const take = Math.min(boundary - cursor, remaining(site, usage));
      if (take > 0) onCharge?.({ day: dayStart(cursor, site.reset), ms: take, startAt: cursor, endAt: cursor + take });
      if (site.limit !== 'daily') {
        usage.session += take;
        if (take > 0) usage.lastActiveAt = cursor + take;
      }
      if (site.limit !== 'session') usage.daily += take;
      cursor += take;
      this.charging ||= take > 0;
      if (site.limit !== 'daily' && usage.session >= site.session * minute) {
        usage.cooldownUntil = cursor + site.cooldown * minute;
        delete usage.lastActiveAt;
      }
    }
    return reconcile(site, usage, current.at);
  }
}
