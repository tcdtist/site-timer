export type ActivityEntry = {
  title: string;
  ms: number;
  firstAt: number;
  lastAt: number;
};

export type ActivityLog = {
  day: number;
  items: ActivityEntry[];
};

export const maxActivityItems = 50;
export const maxTitleLength = 80;

export function sanitizeTitle(raw: unknown, host: string): string {
  if (typeof raw !== 'string') return host;
  let cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  cleaned = cleaned.replace(/^\(\d+\)\s+/, '');
  if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
    cleaned = cleaned.replace(/\s*[-–—]\s*YouTube$/i, '').trim();
  }
  if (!cleaned) return host;
  return cleaned.length > maxTitleLength
    ? cleaned.slice(0, maxTitleLength - 1).trimEnd() + '…'
    : cleaned;
}

export function reconcileActivity(log: ActivityLog | undefined, day: number): ActivityLog {
  if (!log || log.day < day) return { day, items: [] };
  return log;
}

export function recordActivity(
  log: ActivityLog | undefined,
  day: number,
  rawTitle: unknown,
  host: string,
  ms: number,
  startAt: number,
  endAt: number,
): ActivityLog {
  const next = reconcileActivity(log, day);
  if (ms <= 0) return next;
  const title = sanitizeTitle(rawTitle, host);
  const existing = next.items.find(item => item.title === title);
  if (existing) {
    existing.ms += ms;
    existing.firstAt = Math.min(existing.firstAt, startAt);
    existing.lastAt = Math.max(existing.lastAt, endAt);
  } else {
    next.items.push({ title, ms, firstAt: startAt, lastAt: endAt });
  }
  next.items.sort((a, b) => b.ms - a.ms || b.lastAt - a.lastAt);
  if (next.items.length > maxActivityItems) next.items.length = maxActivityItems;
  return next;
}
