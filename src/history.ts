import { hostname, intentBuckets, type IntentBucket, type IntentCounts } from './sites.js';

export const maxHistoryDays = 365;

export type DailyRecord = {
  day: number;
  visits: number;
  activeMs: number;
  blockedHits: number;
  hours: number[];
  intents: IntentCounts;
};

export type SiteHistory = DailyRecord[];

export type ExportRow = {
  date: string;
  host: string;
  weekday: string;
  visits: number;
  activeMs: number;
  blockedHits: number;
  hours: number[];
  intents: IntentCounts;
};

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export function emptyHours(): number[] {
  return Array.from({ length: 24 }, () => 0);
}

export function emptyRecord(day: number): DailyRecord {
  return { day, visits: 0, activeMs: 0, blockedHits: 0, hours: emptyHours(), intents: {} };
}

export function localDateKey(dayMs: number): string {
  const d = new Date(dayMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function weekdayName(dayMs: number): string {
  return WEEKDAYS[new Date(dayMs).getDay()];
}

function sanitizeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function sanitizeHours(raw: unknown): number[] {
  const arr = Array.isArray(raw) ? raw : [];
  return Array.from({ length: 24 }, (_, hour) => sanitizeCount(arr[hour]));
}

export function sanitizeIntents(raw: unknown): IntentCounts {
  const src = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const out: IntentCounts = {};
  for (const bucket of intentBuckets) {
    const count = sanitizeCount(src[bucket]);
    if (count > 0) out[bucket] = count;
  }
  return out;
}

export function sanitizeRecord(raw: unknown): DailyRecord | undefined {
  if (!raw || typeof raw !== 'object') return;
  const src = raw as Record<string, unknown>;
  if (typeof src.day !== 'number' || !Number.isFinite(src.day)) return;
  return {
    day: src.day,
    visits: sanitizeCount(src.visits),
    activeMs: sanitizeCount(src.activeMs),
    blockedHits: sanitizeCount(src.blockedHits),
    hours: sanitizeHours(src.hours),
    intents: sanitizeIntents(src.intents),
  };
}

function cutoffStart(anchorDay: number, keep: number): number {
  const d = new Date(anchorDay);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - (keep - 1), 0, 0, 0, 0).getTime();
}

function mergeInto(target: DailyRecord, source: DailyRecord) {
  target.day = Math.max(target.day, source.day);
  target.visits += source.visits;
  target.activeMs += source.activeMs;
  target.blockedHits += source.blockedHits;
  for (let h = 0; h < 24; h++) {
    target.hours[h] = (target.hours[h] ?? 0) + (source.hours[h] ?? 0);
  }
  for (const bucket of intentBuckets) {
    const count = source.intents[bucket] ?? 0;
    if (count > 0) target.intents[bucket] = (target.intents[bucket] ?? 0) + count;
  }
}

export function pruneHistory(
  records: SiteHistory | undefined,
  maxDay?: number,
  keep = maxHistoryDays,
): SiteHistory {
  if (!Array.isArray(records) || !records.length || keep <= 0) return [];
  const byDate = new Map<string, DailyRecord>();
  for (const raw of records) {
    const clean = sanitizeRecord(raw);
    if (!clean) continue;
    const key = localDateKey(clean.day);
    const existing = byDate.get(key);
    if (existing) mergeInto(existing, clean);
    else byDate.set(key, clean);
  }
  const sorted = [...byDate.values()].sort((a, b) => a.day - b.day);
  if (!sorted.length) return [];
  const anchor = maxDay !== undefined && Number.isFinite(maxDay)
    ? Math.max(maxDay, sorted[sorted.length - 1].day)
    : sorted[sorted.length - 1].day;
  const minDay = cutoffStart(anchor, keep);
  return sorted.filter(record => record.day >= minDay).slice(-keep);
}

function upsert(
  records: SiteHistory | undefined,
  day: number,
  mutate: (record: DailyRecord) => void,
  maxDay = day,
): SiteHistory {
  const anchor = Math.max(day, maxDay);
  const minDay = cutoffStart(anchor, maxHistoryDays);
  const next = pruneHistory(records, anchor);
  const key = localDateKey(day);
  const index = next.findIndex(item => localDateKey(item.day) === key);
  let record: DailyRecord;
  if (index >= 0) {
    record = {
      ...next[index],
      day: Math.max(next[index].day, day),
      hours: [...next[index].hours],
      intents: { ...next[index].intents },
    };
    next[index] = record;
  } else {
    record = emptyRecord(day);
    next.push(record);
    next.sort((a, b) => a.day - b.day);
  }
  mutate(record);
  const trimmed = next[0] && next[0].day < minDay ? next.filter(item => item.day >= minDay) : next;
  return trimmed.length > maxHistoryDays ? trimmed.slice(-maxHistoryDays) : trimmed;
}

export function recordActiveMs(
  records: SiteHistory | undefined,
  day: number,
  ms: number,
  maxDay = day,
): SiteHistory {
  if (!Number.isFinite(ms) || ms <= 0) return pruneHistory(records, maxDay);
  return upsert(records, day, record => {
    record.activeMs += Math.round(ms);
  }, maxDay);
}

export function recordVisit(
  records: SiteHistory | undefined,
  day: number,
  at: number,
  maxDay = day,
): SiteHistory {
  const hour = new Date(at).getHours();
  return upsert(records, day, record => {
    record.visits += 1;
    if (hour >= 0 && hour <= 23) record.hours[hour] = (record.hours[hour] ?? 0) + 1;
  }, maxDay);
}

export function recordBlockedHit(
  records: SiteHistory | undefined,
  day: number,
  maxDay = day,
): SiteHistory {
  return upsert(records, day, record => {
    record.blockedHits += 1;
  }, maxDay);
}

export function recordIntent(
  records: SiteHistory | undefined,
  day: number,
  bucket: IntentBucket,
  maxDay = day,
): SiteHistory {
  if (!intentBuckets.includes(bucket)) return pruneHistory(records, maxDay);
  return upsert(records, day, record => {
    record.intents[bucket] = (record.intents[bucket] ?? 0) + 1;
  }, maxDay);
}

export function shouldCountBlockedHit(
  episodes: Record<string, string>,
  source: string,
  key: string | undefined,
): { count: boolean; changed: boolean } {
  if (!key) {
    if (source in episodes) {
      delete episodes[source];
      return { count: false, changed: true };
    }
    return { count: false, changed: false };
  }
  if (episodes[source] === key) {
    return { count: false, changed: false };
  }
  episodes[source] = key;
  return { count: true, changed: true };
}

export function sanitizeHistoryMap(
  history: Record<string, SiteHistory | undefined> | undefined,
  resetDays?: Record<string, number>,
): Record<string, SiteHistory> {
  const clean: Record<string, SiteHistory> = {};
  if (!history || typeof history !== 'object') return clean;
  for (const [rawHost, records] of Object.entries(history)) {
    const host = hostname(rawHost);
    if (!host) continue;
    const pruned = pruneHistory(records, resetDays?.[host]);
    if (pruned.length) clean[host] = pruned;
  }
  return clean;
}

export function buildExportRows(
  history: Record<string, SiteHistory | undefined> | undefined,
  hosts?: string[],
  maxDay = Date.now(),
): ExportRow[] {
  const allowed = hosts ? new Set(hosts) : undefined;
  const rows: ExportRow[] = [];
  if (!history || typeof history !== 'object') return rows;
  for (const [rawHost, records] of Object.entries(history)) {
    const host = hostname(rawHost);
    if (!host || (allowed && !allowed.has(host))) continue;
    for (const raw of pruneHistory(records, maxDay)) {
      rows.push({
        date: localDateKey(raw.day),
        host,
        weekday: weekdayName(raw.day),
        visits: raw.visits,
        activeMs: raw.activeMs,
        blockedHits: raw.blockedHits,
        hours: [...raw.hours],
        intents: sanitizeIntents(raw.intents),
      });
    }
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.host.localeCompare(b.host));
}

export function formatExportJson(
  history: Record<string, SiteHistory | undefined> | undefined,
  hosts?: string[],
  exportedAt = Date.now(),
  maxDay = exportedAt,
): string {
  return JSON.stringify({
    version: 1,
    exportedAt: new Date(exportedAt).toISOString(),
    rows: buildExportRows(history, hosts, maxDay),
  }, null, 2);
}

function csvCell(value: string | number): string {
  const raw = String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function formatExportCsv(
  history: Record<string, SiteHistory | undefined> | undefined,
  hosts?: string[],
  maxDay = Date.now(),
): string {
  const hourHeaders = Array.from({ length: 24 }, (_, h) => `h${String(h).padStart(2, '0')}`);
  const intentHeaders = intentBuckets.map(bucket => `intent_${bucket}`);
  const header = ['date', 'host', 'weekday', 'visits', 'activeMs', 'blockedHits', ...hourHeaders, ...intentHeaders];
  const lines = [header.join(',')];
  for (const row of buildExportRows(history, hosts, maxDay)) {
    lines.push([
      row.date,
      row.host,
      row.weekday,
      row.visits,
      row.activeMs,
      row.blockedHits,
      ...row.hours,
      ...intentBuckets.map(bucket => row.intents[bucket] ?? 0),
    ].map(csvCell).join(','));
  }
  return lines.join('\n') + '\n';
}
