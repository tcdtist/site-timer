export type TimeWindow = {
  start: string;
  end: string;
};

export type DayOverride = {
  dailyMinutes?: number;
  maxVisits?: number;
};

export type ScheduleRule = {
  enabled: boolean;
  weekday?: DayOverride;
  weekend?: DayOverride;
  windows?: TimeWindow[];
};

export type ScheduleBlock = {
  until: number;
  opensLabel: string;
};

const START_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const END_RE = /^(?:([01]\d|2[0-3]):([0-5]\d)|24:00)$/;
const MAX_WINDOWS = 6;

export function parseClockMinutes(text: string, allow24 = false): number | undefined {
  const trimmed = text.trim();
  const match = (allow24 ? END_RE : START_RE).exec(trimmed);
  if (!match) return;
  if (allow24 && trimmed === '24:00') return 1440;
  return Number(match[1]) * 60 + Number(match[2]);
}

function formatMinutesHHMM(minutes: number): string {
  if (minutes === 1440) return '24:00';
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

export function formatClockLabel(timestamp: number): string {
  const d = new Date(timestamp);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function sanitizeWindows(raw: unknown): TimeWindow[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const valid: Array<{ start: number; end: number }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as { start?: unknown; end?: unknown };
    if (typeof candidate.start !== 'string' || typeof candidate.end !== 'string') continue;
    const start = parseClockMinutes(candidate.start, false);
    const end = parseClockMinutes(candidate.end, true);
    if (start === undefined || end === undefined || start >= end) continue;
    const key = `${start}-${end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push({ start, end });
  }
  valid.sort((a, b) => a.start - b.start || a.end - b.end);
  return valid.slice(0, MAX_WINDOWS).map(w => ({
    start: formatMinutesHHMM(w.start),
    end: formatMinutesHHMM(w.end),
  }));
}

export function parseWindowsText(text: string): { windows: TimeWindow[]; error?: string } {
  const trimmed = text.trim();
  if (!trimmed) return { windows: [] };
  const parts = trimmed.split(',').map(p => p.trim()).filter(Boolean);
  if (parts.length > MAX_WINDOWS) {
    return { windows: [], error: `Use at most ${MAX_WINDOWS} time windows.` };
  }
  const windows: TimeWindow[] = [];
  for (const part of parts) {
    const match = /^(.+?)\s*[-–—]\s*(.+)$/.exec(part);
    if (!match) {
      return { windows: [], error: `Invalid window "${part}". Use HH:MM-HH:MM.` };
    }
    const start = parseClockMinutes(match[1], false);
    const end = parseClockMinutes(match[2], true);
    if (start === undefined || end === undefined) {
      return { windows: [], error: `Invalid time in "${part}". Use 24-hour HH:MM.` };
    }
    if (start >= end) {
      return { windows: [], error: `Window "${part}" must end after it starts within the same day (e.g. 22:00-24:00, 00:00-02:00).` };
    }
    windows.push({ start: formatMinutesHHMM(start), end: formatMinutesHHMM(end) });
  }
  return { windows: sanitizeWindows(windows) };
}

export function formatWindowsText(windows?: TimeWindow[]): string {
  return (windows ?? []).map(w => `${w.start}-${w.end}`).join(', ');
}

function sanitizeOverride(raw: unknown, maxVisitsCap: number): DayOverride | undefined {
  if (!raw || typeof raw !== 'object') return;
  const src = raw as Record<string, unknown>;
  const out: DayOverride = {};
  if (typeof src.dailyMinutes === 'number' && Number.isInteger(src.dailyMinutes) &&
      src.dailyMinutes >= 5 && src.dailyMinutes <= 480) {
    out.dailyMinutes = src.dailyMinutes;
  }
  if (typeof src.maxVisits === 'number' && Number.isInteger(src.maxVisits) &&
      src.maxVisits >= 0 && src.maxVisits <= maxVisitsCap) {
    out.maxVisits = src.maxVisits;
  }
  return Object.keys(out).length ? out : undefined;
}

export function sanitizeSchedule(raw: unknown, maxVisitsCap = 50): ScheduleRule | undefined {
  if (!raw || typeof raw !== 'object') return;
  const src = raw as Record<string, unknown>;
  const enabled = src.enabled === true;
  const weekday = sanitizeOverride(src.weekday, maxVisitsCap);
  const weekend = sanitizeOverride(src.weekend, maxVisitsCap);
  const windows = sanitizeWindows(src.windows);
  if (!enabled && !weekday && !weekend && !windows.length) return;
  const out: ScheduleRule = { enabled };
  if (weekday) out.weekday = weekday;
  if (weekend) out.weekend = weekend;
  if (windows.length) out.windows = windows;
  return out;
}

export function isWeekendDay(resetDayMs: number): boolean {
  const dow = new Date(resetDayMs).getDay();
  return dow === 0 || dow === 6;
}

export function effectiveDailyMinutes(
  baseDaily: number,
  rule: ScheduleRule | undefined,
  resetDayMs: number,
): number {
  if (!rule?.enabled) return baseDaily;
  const override = isWeekendDay(resetDayMs) ? rule.weekend : rule.weekday;
  return override?.dailyMinutes ?? baseDaily;
}

export function effectiveMaxVisits(
  baseMaxVisits: number,
  rule: ScheduleRule | undefined,
  resetDayMs: number,
): number {
  if (!rule?.enabled) return baseMaxVisits;
  const override = isWeekendDay(resetDayMs) ? rule.weekend : rule.weekday;
  return override?.maxVisits !== undefined ? override.maxVisits : baseMaxVisits;
}

function atLocalMinute(baseDate: Date, totalMinutes: number): number {
  return new Date(
    baseDate.getFullYear(),
    baseDate.getMonth(),
    baseDate.getDate(),
    Math.floor(totalMinutes / 60),
    totalMinutes % 60,
    0,
    0,
  ).getTime();
}

export function scheduleBlockDecision(
  rule: ScheduleRule | undefined,
  now: number,
): ScheduleBlock | undefined {
  if (!rule?.enabled || !rule.windows?.length) return;
  const parsed = sanitizeWindows(rule.windows)
    .map(w => ({ start: parseClockMinutes(w.start, false)!, end: parseClockMinutes(w.end, true)! }));
  if (!parsed.length) return;

  const today = new Date(now);
  for (const w of parsed) {
    const startMs = atLocalMinute(today, w.start);
    const endMs = atLocalMinute(today, w.end);
    // Skip windows collapsed to zero length by a DST spring-forward gap.
    if (endMs <= startMs) continue;
    if (now >= startMs && now < endMs) return;
  }

  for (const w of parsed) {
    const startMs = atLocalMinute(today, w.start);
    const endMs = atLocalMinute(today, w.end);
    if (endMs <= startMs) continue;
    if (startMs > now) {
      return { until: startMs, opensLabel: formatClockLabel(startMs) };
    }
  }

  // Scan ahead across subsequent local days so a DST gap never advertises an unreachable opening.
  for (let dayOffset = 1; dayOffset <= 7; dayOffset++) {
    const nextDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() + dayOffset);
    for (const w of parsed) {
      const startMs = atLocalMinute(nextDate, w.start);
      const endMs = atLocalMinute(nextDate, w.end);
      if (endMs <= startMs) continue;
      return { until: startMs, opensLabel: formatClockLabel(startMs) };
    }
  }
  return;
}

export function currentWindowEnd(rule: ScheduleRule | undefined, now: number): number | undefined {
  if (!rule?.enabled || !rule.windows?.length) return;
  const parsed = sanitizeWindows(rule.windows)
    .map(w => ({ start: parseClockMinutes(w.start, false)!, end: parseClockMinutes(w.end, true)! }));
  if (!parsed.length) return;

  const today = new Date(now);
  let activeEnd: number | undefined;
  for (const w of parsed) {
    const startMs = atLocalMinute(today, w.start);
    const endMs = atLocalMinute(today, w.end);
    if (endMs <= startMs) continue;
    if (now >= startMs && now < endMs) {
      if (activeEnd === undefined || endMs > activeEnd) activeEnd = endMs;
    }
  }
  // Merge immediately adjacent windows (e.g., 22:00-24:00 followed by 00:00-02:00).
  if (activeEnd !== undefined) {
    for (let i = 0; i < 2; i++) {
      const probe = new Date(activeEnd);
      for (const w of parsed) {
        const startMs = atLocalMinute(probe, w.start);
        const endMs = atLocalMinute(probe, w.end);
        if (activeEnd === startMs && endMs > activeEnd) activeEnd = endMs;
      }
    }
  }
  return activeEnd;
}
