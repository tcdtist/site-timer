import { dayStart } from './engine.js';
import { slugifyGroupId, type SiteGroup } from './groups.js';
import { emptyHours, formatExportCsv, formatExportJson, localDateKey, type SiteHistory } from './history.js';
import { formatWindowsText, isWeekendDay, parseWindowsText, type DayOverride, type ScheduleRule } from './schedule.js';
import { intentBuckets, intentLabels, type IntentCounts } from './sites.js';

type ReportSite = {
  host: string;
  reset: number;
  daily: number;
  maxVisits: number;
  pinned: boolean;
  schedule?: ScheduleRule;
};

type ReportGroup = SiteGroup & {
  effectiveDailyMinutes: number;
  effectiveMaxVisits: number;
  todayActiveMs: number;
  todayVisits: number;
  remainingMs: number | null;
};

type ReportPayload = {
  now: number;
  sites: ReportSite[];
  groups: ReportGroup[];
  history: Record<string, SiteHistory>;
};

let data: ReportPayload | undefined;
let rangeDays: 7 | 30 = 7;
let selectedHost = '';
let editingGroupId = '';
let groupChecksReady = false;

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

function parseOptionalInt(input: HTMLInputElement, min: number, max: number, label: string): { value?: number; error?: string } {
  const raw = input.value.trim();
  if (!raw) return {};
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    return { error: `${label} must be an integer between ${min} and ${max}.` };
  }
  return { value: n };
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

function resetGroupForm() {
  editingGroupId = '';
  byId('group-form-title').textContent = 'New group';
  byId<HTMLInputElement>('group-id').value = '';
  byId<HTMLInputElement>('group-name').value = '';
  byId<HTMLInputElement>('group-daily').value = '60';
  byId<HTMLInputElement>('group-visits').value = '0';
  byId<HTMLInputElement>('group-reset').value = '6';
  byId<HTMLInputElement>('group-sched-enabled').checked = false;
  byId<HTMLInputElement>('group-wd-daily').value = '';
  byId<HTMLInputElement>('group-wd-visits').value = '';
  byId<HTMLInputElement>('group-we-daily').value = '';
  byId<HTMLInputElement>('group-we-visits').value = '';
  byId<HTMLInputElement>('group-windows').value = '';
  byId('group-error').textContent = '';
  byId('group-cancel-btn').hidden = true;
  const nested = document.querySelector<HTMLDetailsElement>('#group-form .nested-details');
  if (nested) nested.open = false;
  renderGroupHostChecks(new Set(data?.sites.map(s => s.host) ?? []));
}

function renderGroupHostChecks(checked: Set<string>) {
  const wrap = byId('group-hosts');
  if (!data?.sites.length) {
    wrap.textContent = 'Add tracked sites from the popup first.';
    return;
  }
  wrap.replaceChildren(...data.sites.map(site => {
    const label = document.createElement('label');
    label.className = 'check-inline';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.name = 'group-host';
    cb.value = site.host;
    cb.checked = checked.has(site.host);
    const text = document.createElement('span');
    text.textContent = labelFor(site.host);
    label.append(cb, text);
    return label;
  }));
}

function populateGroupForm(group: ReportGroup) {
  editingGroupId = group.id;
  byId('group-form-title').textContent = `Edit group · ${group.name}`;
  byId<HTMLInputElement>('group-id').value = group.id;
  byId<HTMLInputElement>('group-name').value = group.name;
  byId<HTMLInputElement>('group-daily').value = String(group.dailyMinutes);
  byId<HTMLInputElement>('group-visits').value = String(group.maxVisits ?? 0);
  byId<HTMLInputElement>('group-reset').value = String(group.reset);
  byId<HTMLInputElement>('group-sched-enabled').checked = group.schedule?.enabled === true;
  byId<HTMLInputElement>('group-wd-daily').value = group.schedule?.weekday?.dailyMinutes !== undefined ? String(group.schedule.weekday.dailyMinutes) : '';
  byId<HTMLInputElement>('group-wd-visits').value = group.schedule?.weekday?.maxVisits !== undefined ? String(group.schedule.weekday.maxVisits) : '';
  byId<HTMLInputElement>('group-we-daily').value = group.schedule?.weekend?.dailyMinutes !== undefined ? String(group.schedule.weekend.dailyMinutes) : '';
  byId<HTMLInputElement>('group-we-visits').value = group.schedule?.weekend?.maxVisits !== undefined ? String(group.schedule.weekend.maxVisits) : '';
  byId<HTMLInputElement>('group-windows').value = formatWindowsText(group.schedule?.windows);
  byId('group-error').textContent = '';
  byId('group-cancel-btn').hidden = false;
  const nested = document.querySelector<HTMLDetailsElement>('#group-form .nested-details');
  if (nested) nested.open = Boolean(group.schedule);
  renderGroupHostChecks(new Set(group.hosts));
}

function renderGroups(dateSet: Set<string>) {
  if (!data) return;
  const starterBtn = byId<HTMLButtonElement>('add-starter-group');
  starterBtn.hidden = data.groups.length > 0 || data.sites.length === 0;

  const list = byId('groups-list');
  if (!data.groups.length) {
    list.replaceChildren();
  } else {
    list.replaceChildren(...data.groups.map(group => {
      let rangeVisits = 0;
      let rangeActiveMs = 0;
      for (const host of group.hosts) {
        for (const rec of data!.history[host] ?? []) {
          if (!dateSet.has(localDateKey(rec.day))) continue;
          rangeVisits += rec.visits;
          rangeActiveMs += rec.activeMs;
        }
      }
      const card = document.createElement('div');
      card.className = 'group-item';
      const head = document.createElement('div');
      head.className = 'group-head';
      const left = document.createElement('div');
      const title = document.createElement('span');
      title.className = 'group-title';
      title.textContent = group.name;
      left.append(title);
      if (group.remainingMs !== null) {
        const pill = document.createElement('span');
        pill.className = 'group-pool-pill';
        pill.textContent = `${formatMinutes(group.remainingMs)} left today`;
        left.append(pill);
      }
      const actions = document.createElement('div');
      actions.className = 'group-actions';
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'btn';
      edit.textContent = 'Edit';
      edit.addEventListener('click', () => populateGroupForm(group));
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn danger';
      del.textContent = 'Delete';
      del.addEventListener('click', async () => {
        if (!confirm(`Delete group "${group.name}"? Member sites stay tracked individually.`)) return;
        try {
          data = await sendReport({ type: 'group-delete', id: group.id });
          if (editingGroupId === group.id) resetGroupForm();
          render();
        } catch (error) {
          byId('group-error').textContent = error instanceof Error ? error.message : 'Could not delete group.';
        }
      });
      actions.append(edit, del);
      head.append(left, actions);

      const meta = document.createElement('div');
      meta.className = 'group-meta';
      const limitLabel = group.effectiveDailyMinutes > 0 ? `${group.effectiveDailyMinutes}m/day` : 'No minute cap';
      const visitLabel = group.effectiveMaxVisits > 0 ? ` · ${group.effectiveMaxVisits} visits/day` : '';
      const schedLabel = group.schedule?.enabled && group.schedule.windows?.length
        ? ` · Allowed ${formatWindowsText(group.schedule.windows)}`
        : '';
      meta.textContent = `${group.hosts.join(', ')} · ${limitLabel}${visitLabel}${schedLabel} · Last ${rangeDays}d: ${rangeVisits} visits, ${formatMinutes(rangeActiveMs)}`;
      card.append(head, meta);
      return card;
    }));
  }

  if (!editingGroupId && !groupChecksReady) {
    renderGroupHostChecks(new Set(data.sites.map(s => s.host)));
    groupChecksReady = true;
  }
}

function renderSchedules() {
  if (!data) return;
  const wrap = byId('schedules-list');
  wrap.replaceChildren(...data.sites.map(site => {
    const card = document.createElement('form');
    card.className = 'schedule-card';
    card.dataset.host = site.host;

    const head = document.createElement('div');
    head.className = 'schedule-head';
    const titleWrap = document.createElement('div');
    const title = document.createElement('span');
    title.className = 'schedule-title';
    title.textContent = labelFor(site.host);
    if (labelFor(site.host) !== site.host) {
      const sub = document.createElement('span');
      sub.className = 'site-host-sub';
      sub.textContent = site.host;
      title.append(sub);
    }
    titleWrap.append(title);

    const toggleLabel = document.createElement('label');
    toggleLabel.className = 'check-inline';
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = site.schedule?.enabled === true;
    toggle.setAttribute('aria-label', `Enable schedule for ${site.host}`);
    const toggleText = document.createElement('span');
    toggleText.textContent = 'Enabled';
    toggleLabel.append(toggle, toggleText);
    head.append(titleWrap, toggleLabel);

    const body = document.createElement('div');
    body.className = 'schedule-body';
    body.hidden = !toggle.checked;
    const grid = document.createElement('div');
    grid.className = 'form-grid';

    const makeNum = (labelText: string, val: number | undefined, min: number, max: number, placeholder: string) => {
      const label = document.createElement('label');
      label.className = 'field';
      const span = document.createElement('span');
      span.textContent = labelText;
      const input = document.createElement('input');
      input.type = 'number';
      input.min = String(min);
      input.max = String(max);
      input.step = '1';
      input.placeholder = placeholder;
      input.value = val !== undefined ? String(val) : '';
      label.append(span, input);
      return { label, input };
    };

    const wdDaily = makeNum('Weekday daily (min)', site.schedule?.weekday?.dailyMinutes, 5, 480, `${site.daily}`);
    const wdVisits = makeNum('Weekday visits', site.schedule?.weekday?.maxVisits, 0, 50, `${site.maxVisits || 'Off'}`);
    const weDaily = makeNum('Weekend daily (min)', site.schedule?.weekend?.dailyMinutes, 5, 480, `${site.daily}`);
    const weVisits = makeNum('Weekend visits', site.schedule?.weekend?.maxVisits, 0, 50, `${site.maxVisits || 'Off'}`);
    grid.append(wdDaily.label, wdVisits.label, weDaily.label, weVisits.label);

    const winLabel = document.createElement('label');
    winLabel.className = 'field';
    const winSpan = document.createElement('span');
    winSpan.textContent = 'Allowed windows (24h, same day, comma-separated; blank = all day)';
    const winInput = document.createElement('input');
    winInput.type = 'text';
    winInput.placeholder = '12:00-13:30, 19:30-21:30';
    winInput.value = formatWindowsText(site.schedule?.windows);
    winInput.setAttribute('aria-label', `Allowed windows for ${site.host}`);
    winLabel.append(winSpan, winInput);

    const err = document.createElement('p');
    err.className = 'inline-error';
    err.setAttribute('role', 'alert');

    const actions = document.createElement('div');
    actions.className = 'form-actions';
    const save = document.createElement('button');
    save.type = 'submit';
    save.className = toggle.checked ? 'btn primary' : 'btn';
    save.textContent = `Save ${labelFor(site.host)}`;
    const saved = document.createElement('span');
    saved.className = 'inline-saved';
    actions.append(save, saved);

    // Reveal controls when enabling, and persist turning off directly via a compact header button.
    const quickSave = document.createElement('button');
    quickSave.type = 'submit';
    quickSave.className = 'btn';
    quickSave.textContent = 'Save';
    quickSave.hidden = true;
    head.append(quickSave);
    toggle.addEventListener('change', () => {
      body.hidden = !toggle.checked;
      save.className = toggle.checked ? 'btn primary' : 'btn';
      quickSave.hidden = toggle.checked || !site.schedule?.enabled;
    });

    body.append(grid, winLabel, err, actions);
    card.append(head, body);

    card.addEventListener('submit', async event => {
      event.preventDefault();
      err.textContent = '';
      saved.textContent = '';
      const parsedWin = parseWindowsText(winInput.value);
      if (parsedWin.error) { err.textContent = parsedWin.error; return; }
      const pWdD = parseOptionalInt(wdDaily.input, 5, 480, 'Weekday daily');
      const pWdV = parseOptionalInt(wdVisits.input, 0, 50, 'Weekday visits');
      const pWeD = parseOptionalInt(weDaily.input, 5, 480, 'Weekend daily');
      const pWeV = parseOptionalInt(weVisits.input, 0, 50, 'Weekend visits');
      for (const res of [pWdD, pWdV, pWeD, pWeV]) {
        if (res.error) { err.textContent = res.error; return; }
      }
      const weekday: DayOverride = {};
      if (pWdD.value !== undefined) weekday.dailyMinutes = pWdD.value;
      if (pWdV.value !== undefined) weekday.maxVisits = pWdV.value;
      const weekend: DayOverride = {};
      if (pWeD.value !== undefined) weekend.dailyMinutes = pWeD.value;
      if (pWeV.value !== undefined) weekend.maxVisits = pWeV.value;
      const schedule: ScheduleRule = { enabled: toggle.checked };
      if (Object.keys(weekday).length) schedule.weekday = weekday;
      if (Object.keys(weekend).length) schedule.weekend = weekend;
      if (parsedWin.windows.length) schedule.windows = parsedWin.windows;
      try {
        data = await sendReport({ type: 'schedule-save', host: site.host, schedule });
        render();
        renderSchedules();
        const nextCard = wrap.querySelector(`[data-host="${site.host}"] .inline-saved`);
        if (nextCard) nextCard.textContent = 'Saved';
      } catch (error) {
        err.textContent = error instanceof Error ? error.message : 'Could not save schedule.';
      }
    });

    return card;
  }));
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
  let weekdayVisits = 0;
  let weekdayMs = 0;
  let weekendVisits = 0;
  let weekendMs = 0;
  let weekdayDays = 0;
  let weekendDays = 0;

  for (const key of dateKeys) {
    const [y, m, d] = key.split('-').map(Number);
    const ms = new Date(y, m - 1, d, 12, 0, 0, 0).getTime();
    if (isWeekendDay(ms)) weekendDays += 1;
    else weekdayDays += 1;
  }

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
      if (isWeekendDay(rec.day)) {
        weekendVisits += rec.visits;
        weekendMs += rec.activeMs;
      } else {
        weekdayVisits += rec.visits;
        weekdayMs += rec.activeMs;
      }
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

  byId('weekday-summary').textContent = `${weekdayVisits} ${weekdayVisits === 1 ? 'visit' : 'visits'} · ${formatMinutes(weekdayDays > 0 ? weekdayMs / weekdayDays : 0)} / day`;
  byId('weekend-summary').textContent = `${weekendVisits} ${weekendVisits === 1 ? 'visit' : 'visits'} · ${formatMinutes(weekendDays > 0 ? weekendMs / weekendDays : 0)} / day`;
  byId('split-range-meta').textContent = `Last ${rangeDays} days`;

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

  renderGroups(dateSet);
}

async function load() {
  byId('report-error').textContent = '';
  try {
    data = await sendReport({ type: 'report' });
    renderSiteOptions();
    render();
    renderSchedules();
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

byId('add-starter-group').addEventListener('click', async () => {
  if (!data) return;
  const defaults = ['facebook.com', 'youtube.com', 'x.com'].filter(h => data!.sites.some(s => s.host === h));
  const hosts = defaults.length ? defaults : data.sites.map(s => s.host);
  if (!hosts.length) return;
  try {
    data = await sendReport({
      type: 'group-save',
      group: { id: 'social-video', name: 'Social & Video', hosts, dailyMinutes: 60, maxVisits: 0, reset: 6 },
    });
    render();
  } catch (error) {
    byId('group-error').textContent = error instanceof Error ? error.message : 'Could not add starter group.';
  }
});

byId('group-cancel-btn').addEventListener('click', () => resetGroupForm());

byId('group-form').addEventListener('submit', async event => {
  event.preventDefault();
  const errEl = byId('group-error');
  errEl.textContent = '';
  const name = byId<HTMLInputElement>('group-name').value.trim();
  const hosts = [...document.querySelectorAll<HTMLInputElement>('input[name="group-host"]:checked')].map(el => el.value);
  if (!name || !hosts.length) {
    errEl.textContent = 'Enter a group name and select at least one tracked site.';
    return;
  }
  const dailyRaw = byId<HTMLInputElement>('group-daily').value.trim();
  const daily = Number(dailyRaw);
  if (!dailyRaw || !Number.isInteger(daily) || (daily !== 0 && (daily < 5 || daily > 480))) {
    errEl.textContent = 'Daily limit must be 0 (off) or between 5 and 480 minutes.';
    return;
  }
  const visitsRaw = byId<HTMLInputElement>('group-visits').value.trim();
  const visits = Number(visitsRaw);
  if (!visitsRaw || !Number.isInteger(visits) || visits < 0 || visits > 100) {
    errEl.textContent = 'Visit cap must be between 0 and 100.';
    return;
  }
  const resetRaw = byId<HTMLInputElement>('group-reset').value.trim();
  const reset = Number(resetRaw);
  if (!resetRaw || !Number.isInteger(reset) || reset < 0 || reset > 23) {
    errEl.textContent = 'Reset hour must be between 0 and 23.';
    return;
  }
  const parsedWin = parseWindowsText(byId<HTMLInputElement>('group-windows').value);
  if (parsedWin.error) { errEl.textContent = parsedWin.error; return; }
  const pWdD = parseOptionalInt(byId<HTMLInputElement>('group-wd-daily'), 5, 480, 'Weekday daily');
  const pWdV = parseOptionalInt(byId<HTMLInputElement>('group-wd-visits'), 0, 100, 'Weekday visits');
  const pWeD = parseOptionalInt(byId<HTMLInputElement>('group-we-daily'), 5, 480, 'Weekend daily');
  const pWeV = parseOptionalInt(byId<HTMLInputElement>('group-we-visits'), 0, 100, 'Weekend visits');
  for (const res of [pWdD, pWdV, pWeD, pWeV]) {
    if (res.error) { errEl.textContent = res.error; return; }
  }
  const weekday: DayOverride = {};
  if (pWdD.value !== undefined) weekday.dailyMinutes = pWdD.value;
  if (pWdV.value !== undefined) weekday.maxVisits = pWdV.value;
  const weekend: DayOverride = {};
  if (pWeD.value !== undefined) weekend.dailyMinutes = pWeD.value;
  if (pWeV.value !== undefined) weekend.maxVisits = pWeV.value;

  const schedEnabled = byId<HTMLInputElement>('group-sched-enabled').checked;
  const hasSchedule = schedEnabled || Object.keys(weekday).length > 0 || Object.keys(weekend).length > 0 || parsedWin.windows.length > 0;
  const schedule: ScheduleRule | undefined = hasSchedule
    ? {
        enabled: schedEnabled,
        ...(Object.keys(weekday).length ? { weekday } : {}),
        ...(Object.keys(weekend).length ? { weekend } : {}),
        ...(parsedWin.windows.length ? { windows: parsedWin.windows } : {}),
      }
    : undefined;

  const id = editingGroupId || `${slugifyGroupId(name)}-${Date.now().toString(36).slice(-4)}`;
  try {
    data = await sendReport({
      type: 'group-save',
      group: { id, name, hosts, dailyMinutes: daily, maxVisits: visits, reset, ...(schedule ? { schedule } : {}) },
    });
    resetGroupForm();
    render();
  } catch (error) {
    errEl.textContent = error instanceof Error ? error.message : 'Could not save group.';
  }
});

void load();
