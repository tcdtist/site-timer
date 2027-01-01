import { dayStart } from './engine.js';
import { emptyHours, formatExportCsv, formatExportJson, localDateKey, type SiteHistory } from './history.js';
import { intentBuckets, intentLabels, type IntentCounts } from './sites.js';

type ReportSite = {
  host: string;
  reset: number;
  daily: number;
  maxVisits: number;
  pinned: boolean;
};

type ReportPayload = {
  now: number;
  sites: ReportSite[];
  history: Record<string, SiteHistory>;
};

let data: ReportPayload | undefined;
let rangeDays: 7 | 30 = 7;
let selectedHost = '';

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const labelFor = (host: string) =>
  host === 'facebook.com' ? 'Facebook' : host === 'youtube.com' ? 'YouTube' : host === 'x.com' ? 'X' : host;

function formatMinutes(ms: number): string {
  if (ms <= 0) return '0m';
  const totalMins = Math.round(ms / 60_000);
  if (totalMins === 0) return '<1m';
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hrs > 0 && mins > 0) return `${hrs}h ${mins}m`;
  if (hrs > 0) return `${hrs}h`;
  return `${mins}m`;
}

function formatShortDate(dateKey: string): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function resolveResetAnchor(sites: ReportSite[], selected: string): { reset: number; mixed: boolean } {
  if (selected) {
    const match = sites.find(s => s.host === selected);
    return { reset: match?.reset ?? 6, mixed: false };
  }
  const resets = [...new Set(sites.map(s => s.reset))];
  if (!resets.length) return { reset: 6, mixed: false };
  return { reset: Math.min(...resets), mixed: resets.length > 1 };
}

function lastDateKeys(nowMs: number, count: number, reset: number): string[] {
  const anchor = new Date(dayStart(nowMs, reset));
  const keys: string[] = [];
  for (let offset = count - 1; offset >= 0; offset--) {
    const dt = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - offset);
    keys.push(localDateKey(dt.getTime()));
  }
  return keys;
}

function peakHourOf(hours: number[]): { hour: number; count: number } | undefined {
  let bestHour = -1;
  let bestCount = 0;
  for (let h = 0; h < 24; h++) {
    const count = hours[h] ?? 0;
    if (count > bestCount) {
      bestCount = count;
      bestHour = h;
    }
  }
  return bestHour >= 0 ? { hour: bestHour, count: bestCount } : undefined;
}

function formatHour(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

function activeHosts(): string[] {
  if (!data) return [];
  const ordered = data.sites.map(s => s.host);
  for (const host of Object.keys(data.history)) {
    if (!ordered.includes(host)) ordered.push(host);
  }
  return ordered;
}

async function sendReport<T = ReportPayload>(msg: object): Promise<T> {
  const result = await chrome.runtime.sendMessage(msg);
  if (!result || result.error) throw Error(result?.error ?? 'Could not load habit history.');
  return result.value;
}

function triggerDownload(filename: string, mime: string, content: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderSiteOptions() {
  const select = byId<HTMLSelectElement>('site-filter');
  const hosts = activeHosts();
  if (selectedHost && !hosts.includes(selectedHost)) selectedHost = '';
  const options: HTMLOptionElement[] = [];
  const all = document.createElement('option');
  all.value = '';
  all.textContent = 'All sites';
  options.push(all);
  for (const host of hosts) {
    const opt = document.createElement('option');
    opt.value = host;
    const friendly = labelFor(host);
    opt.textContent = friendly === host ? host : `${friendly} (${host})`;
    options.push(opt);
  }
  select.replaceChildren(...options);
  select.value = selectedHost;
}

function render() {
  if (!data) return;
  const hosts = activeHosts();
  const filteredHosts = selectedHost ? [selectedHost] : hosts;
  const resetInfo = resolveResetAnchor(data.sites, selectedHost);
  const dateKeys = lastDateKeys(data.now, rangeDays, resetInfo.reset);
  const dateSet = new Set(dateKeys);

  const byDate = new Map<string, { visits: number; activeMs: number; blockedHits: number }>();
  for (const key of dateKeys) byDate.set(key, { visits: 0, activeMs: 0, blockedHits: 0 });
  const hours = emptyHours();
  const intents: IntentCounts = {};
  let totalVisits = 0;
  let totalActiveMs = 0;
  let totalBlocked = 0;

  const siteStats = new Map<string, { visits: number; activeMs: number; blockedHits: number; activeDates: Set<string>; hours: number[] }>();
  for (const host of hosts) {
    siteStats.set(host, { visits: 0, activeMs: 0, blockedHits: 0, activeDates: new Set(), hours: emptyHours() });
    const records = data.history[host] ?? [];
    for (const rec of records) {
      const key = localDateKey(rec.day);
      if (!dateSet.has(key)) continue;
      const s = siteStats.get(host)!;
      s.visits += rec.visits;
      s.activeMs += rec.activeMs;
      s.blockedHits += rec.blockedHits;
      if (rec.activeMs > 0 || rec.visits > 0) s.activeDates.add(key);
      for (let h = 0; h < 24; h++) s.hours[h] += rec.hours[h] ?? 0;

      if (!filteredHosts.includes(host)) continue;
      const bucket = byDate.get(key)!;
      bucket.visits += rec.visits;
      bucket.activeMs += rec.activeMs;
      bucket.blockedHits += rec.blockedHits;
      totalVisits += rec.visits;
      totalActiveMs += rec.activeMs;
      totalBlocked += rec.blockedHits;
      for (let h = 0; h < 24; h++) hours[h] += rec.hours[h] ?? 0;
      for (const b of intentBuckets) {
        const count = rec.intents[b] ?? 0;
        if (count > 0) intents[b] = (intents[b] ?? 0) + count;
      }
    }
  }

  const activeDaysCount = [...byDate.values()].filter(d => d.activeMs > 0 || d.visits > 0).length;
  const peak = peakHourOf(hours);
  const hasAnyData = totalVisits > 0 || totalActiveMs > 0 || totalBlocked > 0 || Object.keys(intents).length > 0;
  const hasFilteredHistory = filteredHosts.some(host => (data!.history[host]?.length ?? 0) > 0);

  byId('stat-visits').textContent = String(totalVisits);
  byId('stat-visits-meta').textContent = activeDaysCount > 0
    ? `${(totalVisits / rangeDays).toFixed(1)} avg / day`
    : 'Committed (≥10s)';
  byId('stat-active').textContent = formatMinutes(totalActiveMs);
  byId('stat-active-meta').textContent = activeDaysCount > 0
    ? `${formatMinutes(totalActiveMs / activeDaysCount)} / active day`
    : 'Foreground counted';
  byId('stat-blocked').textContent = String(totalBlocked);
  byId('stat-peak').textContent = peak ? formatHour(peak.hour) : '—';
  byId('stat-peak-meta').textContent = peak
    ? `${peak.count} ${peak.count === 1 ? 'visit' : 'visits'} in peak hour`
    : 'Local clock';

  byId('empty-state').hidden = hasAnyData;
  if (!hasAnyData) {
    byId('empty-title').textContent = hasFilteredHistory
      ? `No activity in the last ${rangeDays} days`
      : 'No habit history yet';
    byId('empty-copy').textContent = hasFilteredHistory
      ? 'Older history exists outside this range. Export and Clear history apply to all retained days for the selected site filter.'
      : 'Visits commit after 10 seconds of active non-exempt time. Everything stays locally in your browser profile.';
  }
  byId<HTMLButtonElement>('export-json').disabled = !hasFilteredHistory;
  byId<HTMLButtonElement>('export-csv').disabled = !hasFilteredHistory;
  byId<HTMLButtonElement>('clear-history').disabled = !hasFilteredHistory;

  document.querySelectorAll<HTMLButtonElement>('[data-range]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(Number(btn.dataset.range) === rangeDays));
  });
  byId('compare-meta').textContent = resetInfo.mixed
    ? `Last ${rangeDays} days · mixed reset hours`
    : `Last ${rangeDays} days`;

  // Daily bars
  const chart = byId('daily-chart');
  chart.classList.toggle('dense', rangeDays === 30);
  const rawMaxMs = Math.max(0, ...[...byDate.values()].map(d => d.activeMs));
  const rawMaxVisits = Math.max(0, ...[...byDate.values()].map(d => d.visits));
  const maxMs = Math.max(60_000, rawMaxMs);
  const maxVisits = Math.max(1, rawMaxVisits);
  byId('legend-minutes').textContent = rawMaxMs > 0 ? `Minutes (max ${formatMinutes(rawMaxMs)})` : 'Minutes';
  byId('legend-visits').textContent = rawMaxVisits > 0 ? `Visits (max ${rawMaxVisits})` : 'Visits';
  const peakDay = [...byDate.entries()].reduce<{ key: string; activeMs: number; visits: number } | undefined>(
    (best, [key, entry]) => (!best || entry.activeMs > best.activeMs ? { key, activeMs: entry.activeMs, visits: entry.visits } : best),
    undefined,
  );
  chart.setAttribute(
    'aria-label',
    hasAnyData && peakDay
      ? `Daily activity for last ${rangeDays} days: ${totalVisits} visits, ${formatMinutes(totalActiveMs)} total; peak day ${formatShortDate(peakDay.key)} with ${formatMinutes(peakDay.activeMs)} and ${peakDay.visits} visits`
      : `Daily activity for last ${rangeDays} days: no recorded activity`,
  );
  const cols = dateKeys.map((key, idx) => {
    const entry = byDate.get(key)!;
    const col = document.createElement('div');
    col.className = 'day-col';
    col.title = `${formatShortDate(key)} · ${formatMinutes(entry.activeMs)} · ${entry.visits} ${entry.visits === 1 ? 'visit' : 'visits'}${entry.blockedHits ? ` · ${entry.blockedHits} blocked` : ''}`;

    const bars = document.createElement('div');
    bars.className = 'day-bars';
    const minBar = document.createElement('div');
    minBar.className = entry.activeMs > 0 ? 'bar minutes' : 'bar minutes zero';
    minBar.style.height = entry.activeMs > 0 ? `${Math.max(4, Math.round((entry.activeMs / maxMs) * 100))}%` : '2px';

    const visitBar = document.createElement('div');
    visitBar.className = entry.visits > 0 ? 'bar visits' : 'bar visits zero';
    visitBar.style.height = entry.visits > 0 ? `${Math.max(4, Math.round((entry.visits / maxVisits) * 100))}%` : '2px';
    bars.append(minBar, visitBar);

    const label = document.createElement('span');
    label.className = 'day-label';
    const showLabel = rangeDays === 7 || idx === 0 || idx === dateKeys.length - 1 || idx % 5 === 0;
    label.textContent = showLabel ? formatShortDate(key) : '·';
    if (!showLabel) label.classList.add('dim');
    col.append(bars, label);
    return col;
  });
  chart.replaceChildren(...cols);

  // Peak hours strip (00h–23h)
  const hoursEl = byId('hours-chart');
  const maxHour = Math.max(1, ...hours);
  hoursEl.setAttribute(
    'aria-label',
    peak
      ? `Visits by local hour from 00h to 23h: peak at ${formatHour(peak.hour)} with ${peak.count} ${peak.count === 1 ? 'visit' : 'visits'}`
      : 'Visits by local hour from 00h to 23h: no visits recorded',
  );
  hoursEl.replaceChildren(...hours.map((count, hour) => {
    const col = document.createElement('div');
    col.className = 'hour-col';
    col.title = `${formatHour(hour)} · ${count} ${count === 1 ? 'visit' : 'visits'}`;
    const bar = document.createElement('div');
    bar.className = 'hour-bar';
    if (count > 0) {
      bar.classList.add('has-data');
      if (peak && peak.hour === hour) bar.classList.add('is-peak');
      bar.style.height = `${Math.max(8, Math.round((count / maxHour) * 100))}%`;
    } else {
      bar.style.height = '2px';
    }
    col.append(bar);
    return col;
  }));

  // Purpose breakdown
  const purposeEl = byId('purpose-list');
  const entries = intentBuckets
    .map(bucket => ({ bucket, count: intents[bucket] ?? 0 }))
    .filter(item => item.count > 0)
    .sort((a, b) => b.count - a.count);
  if (!entries.length) {
    const empty = document.createElement('p');
    empty.className = 'purpose-empty';
    empty.textContent = 'No purpose counts recorded in this range.';
    purposeEl.replaceChildren(empty);
  } else {
    const totalIntents = entries.reduce((sum, item) => sum + item.count, 0);
    purposeEl.replaceChildren(...entries.map(({ bucket, count }) => {
      const row = document.createElement('div');
      row.className = 'purpose-row';
      const meta = document.createElement('div');
      meta.className = 'purpose-meta';
      const name = document.createElement('span');
      name.textContent = intentLabels[bucket];
      const val = document.createElement('span');
      val.textContent = `${count} (${Math.round((count / totalIntents) * 100)}%)`;
      meta.append(name, val);
      const track = document.createElement('div');
      track.className = 'purpose-track';
      const fill = document.createElement('div');
      fill.className = 'purpose-fill';
      fill.style.width = `${Math.max(4, Math.round((count / totalIntents) * 100))}%`;
      track.append(fill);
      row.append(meta, track);
      return row;
    }));
  }

  // Site comparison table
  const tbody = byId('compare-body');
  const rows = hosts.map(host => ({ host, ...siteStats.get(host)! }))
    .sort((a, b) => b.activeMs - a.activeMs || b.visits - a.visits || a.host.localeCompare(b.host));
  tbody.replaceChildren(...rows.map(item => {
    const tr = document.createElement('tr');
    const siteTd = document.createElement('td');
    const wrap = document.createElement('span');
    wrap.className = 'site-cell';
    const friendly = labelFor(item.host);
    wrap.textContent = friendly;
    if (friendly !== item.host) {
      const sub = document.createElement('span');
      sub.className = 'site-host-sub';
      sub.textContent = item.host;
      wrap.append(sub);
    }
    siteTd.append(wrap);

    const numTd = (text: string) => {
      const td = document.createElement('td');
      td.className = 'num';
      td.textContent = text;
      return td;
    };
    const sitePeak = peakHourOf(item.hours);
    const activeDays = item.activeDates.size;
    tr.append(
      siteTd,
      numTd(String(item.visits)),
      numTd(formatMinutes(item.activeMs)),
      numTd(activeDays > 0 ? formatMinutes(item.activeMs / activeDays) : '—'),
      numTd(String(item.blockedHits)),
      numTd(sitePeak ? formatHour(sitePeak.hour) : '—'),
    );
    return tr;
  }));
}

async function load() {
  byId('report-error').textContent = '';
  try {
    data = await sendReport({ type: 'report' });
    renderSiteOptions();
    render();
  } catch (error) {
    byId('report-error').textContent = error instanceof Error ? error.message : 'Could not load habit history.';
  }
}

document.querySelectorAll<HTMLButtonElement>('[data-range]').forEach(btn => {
  btn.addEventListener('click', () => {
    const next = Number(btn.dataset.range);
    if (next === 7 || next === 30) {
      rangeDays = next;
      render();
    }
  });
});

byId<HTMLSelectElement>('site-filter').addEventListener('change', event => {
  selectedHost = (event.target as HTMLSelectElement).value;
  render();
});

byId('export-json').addEventListener('click', () => {
  if (!data) return;
  const stamp = localDateKey(data.now);
  const hosts = selectedHost ? [selectedHost] : undefined;
  triggerDownload(`timefence-history-${stamp}.json`, 'application/json;charset=utf-8', formatExportJson(data.history, hosts, data.now, data.now));
});

byId('export-csv').addEventListener('click', () => {
  if (!data) return;
  const stamp = localDateKey(data.now);
  const hosts = selectedHost ? [selectedHost] : undefined;
  triggerDownload(`timefence-history-${stamp}.csv`, 'text/csv;charset=utf-8', formatExportCsv(data.history, hosts, data.now));
});

byId('clear-history').addEventListener('click', async () => {
  const scopeLabel = selectedHost ? `for ${selectedHost}` : 'for all sites';
  if (!confirm(`Clear local habit history ${scopeLabel}? Active cooldowns and settings stay intact.`)) return;
  byId('report-error').textContent = '';
  try {
    data = await sendReport(selectedHost ? { type: 'clear-history', host: selectedHost } : { type: 'clear-history' });
    renderSiteOptions();
    render();
  } catch (error) {
    byId('report-error').textContent = error instanceof Error ? error.message : 'Could not clear history.';
  }
});

void load();
