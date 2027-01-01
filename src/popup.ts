import { hostname, intentBuckets, intentLabels, type Limit, type Method, type Site } from './sites.js';
import { currentHost, grant, request, type SiteView } from './popup-client.js';

// Keep the toolbar popup sized to 344 px and notify the worker so OS focus shifting
// to the popup bubble does not freeze the active tab's timer while the user checks it.
const isToolbarPopup = chrome.extension.getViews({ type: 'popup' }).includes(window);
if (isToolbarPopup) {
  document.documentElement.classList.add('toolbar-popup');
  try {
    const port = chrome.runtime.connect({ name: 'timefence-popup' });
    void chrome.windows.getCurrent().then(win => {
      if (win.id !== undefined) port.postMessage({ windowId: win.id });
    }).catch(() => undefined);
  } catch { /* Ignore disconnect during teardown. */ }
}

type NumericKey = 'session' | 'cooldown' | 'daily' | 'reset' | 'maxVisits';
type ScopeView = {
  mode: 'sites' | 'tabs';
  picks: Array<{ id: number; host: string }>;
  current?: { id: number; host: string };
};

let sites: SiteView[] = [];
let selected = '';
let writing = false;
let revision = 0;
let dragged = '';
let scopePending = 0;
let scopeWriting = false;
let scope: ScopeView | undefined;

const labelFor = (host: string) =>
  host === 'facebook.com' ? 'Facebook' : host === 'youtube.com' ? 'YouTube' : host === 'x.com' ? 'X' : host;
const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const tabs = byId<HTMLDivElement>('site-tabs');
const dialog = byId<HTMLDialogElement>('site-dialog');
const activityDialog = byId<HTMLDialogElement>('activity-dialog');
const form = byId<HTMLFormElement>('site-form');
const allSites = byId<HTMLDivElement>('all-sites');
const input = byId<HTMLInputElement>('domain-input');
const method = byId<HTMLSelectElement>('method-select');
const idle = byId<HTMLSelectElement>('idle-select');
const trackingMode = byId<HTMLSelectElement>('tracking-mode');
const pickTab = byId<HTMLButtonElement>('pick-tab');
const current = () => sites.find(site => site.host === selected);

const btn = (label: string, text: string, click: () => void) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = text;
  b.setAttribute('aria-label', label);
  b.addEventListener('click', click);
  return b;
};

function ensureSelectedVisible() {
  const active = tabs.querySelector<HTMLElement>('[aria-selected="true"]');
  if (!active) return;
  const item = active.getBoundingClientRect();
  const strip = tabs.getBoundingClientRect();
  if (item.right > strip.right - 2) tabs.scrollLeft += item.right - strip.right + 2;
  else if (item.left < strip.left + 2) tabs.scrollLeft -= strip.left + 2 - item.left;
}

function choose(host: string, focus = false) {
  selected = host;
  render();
  if (focus) tabs.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
  ensureSelectedVisible();
}

function showError(message: string) {
  byId(dialog.open ? 'dialog-error' : 'popup-error').textContent = message;
}

function pickInitialHost(next: SiteView[]) {
  return next.find(site => site.onCurrentTab)?.host
    ?? next.find(site => site.pinned)?.host
    ?? next[0]?.host
    ?? '';
}

async function write(message: object, nextHost = selected, after?: () => void) {
  if (writing) return;
  writing = true;
  revision++;
  showError('');
  try {
    sites = await request(message);
    selected = sites.some(site => site.host === nextHost) ? nextHost : pickInitialHost(sites);
    render();
    void refreshScope();
    after?.();
  } catch (error) {
    showError(error instanceof Error ? error.message : 'Could not save changes.');
  } finally {
    revision++;
    writing = false;
  }
}

const update = (site: Site, patch: Partial<Site>, after?: () => void) =>
  write({ type: 'update', host: site.host, patch }, selected, after);
const move = (host: string, target: string) =>
  write({ type: 'move', host, target }, host, () => choose(host, true));

function renderTabs() {
  tabs.replaceChildren();
  for (const site of sites.filter(s => s.pinned)) {
    const nameText = labelFor(site.host);
    const b = btn(nameText, '', () => choose(site.host, true));
    b.className = 'site-tab';
    b.id = 'tab-' + site.host;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-controls', 'panel');
    b.setAttribute('aria-selected', String(site.host === selected));
    b.tabIndex = site.host === selected ? 0 : -1;
    b.title = site.host;
    b.draggable = true;
    b.addEventListener('dragstart', event => {
      dragged = site.host;
      event.dataTransfer?.setData('text/plain', site.host);
    });
    b.addEventListener('dragend', () => { dragged = ''; });
    b.addEventListener('dragover', event => { if (dragged) event.preventDefault(); });
    b.addEventListener('drop', event => {
      event.preventDefault();
      if (dragged && dragged !== site.host) void move(dragged, site.host);
      dragged = '';
    });
    const mark = document.createElement('span');
    mark.className = 'site-mark';
    mark.setAttribute('aria-hidden', 'true');
    if (site.host === 'facebook.com') { mark.classList.add('facebook'); mark.textContent = 'f'; }
    else if (site.host === 'youtube.com') mark.classList.add('youtube');
    else if (site.host === 'x.com') { mark.classList.add('x'); mark.textContent = 'X'; }
    else mark.textContent = nameText[0].toUpperCase();
    const name = document.createElement('span');
    name.className = 'site-name';
    name.textContent = nameText;
    b.append(mark, name);
    if (site.status === 'counting') {
      const pip = document.createElement('span');
      pip.className = 'live-pip';
      pip.setAttribute('aria-hidden', 'true');
      b.append(pip);
    }
    tabs.append(b);
  }
}

function row(site: Site, label: string, key: NumericKey, min: number, max: number, step = 5) {
  const el = document.createElement('div');
  el.className = 'setting-row';
  const text = document.createElement('span');
  text.className = 'setting-label';
  text.textContent = label;
  const stepper = document.createElement('div');
  stepper.className = 'stepper';
  const currentVal = key === 'maxVisits' ? (site.maxVisits ?? 0) : site[key];
  const value = document.createElement('output');
  value.setAttribute('aria-label', label);
  value.textContent = key === 'reset'
    ? String(currentVal).padStart(2, '0') + ':00'
    : key === 'maxVisits'
      ? (currentVal > 0 ? `${currentVal} ${currentVal === 1 ? 'visit' : 'visits'}` : 'Off')
      : currentVal + ' min';
  const change = (delta: number) => void update(site, {
    [key]: Math.min(max, Math.max(min, currentVal + delta)),
  }, () => document.getElementById('step-' + key + '-' + (delta > 0 ? 'up' : 'down'))?.focus());
  const down = btn('Decrease ' + label, '−', () => change(-step));
  down.id = 'step-' + key + '-down';
  down.disabled = currentVal <= min;
  const up = btn('Increase ' + label, '+', () => change(step));
  up.id = 'step-' + key + '-up';
  up.disabled = currentVal >= max;
  stepper.append(down, value, up);
  el.append(text, stepper);
  return el;
}

function statusCopy(site: SiteView, blockedMs: number): { state: string; text: string } {
  if (!site.granted || site.status === 'no_access') {
    return { state: 'no_access', text: 'Access not granted' };
  }
  if (site.status === 'exempt') {
    return { state: 'paused', text: 'Exempt route (Messages)' };
  }
  if (blockedMs > 0 || site.status === 'cooldown' || site.status === 'daily_limit' ||
      site.status === 'visit_limit' || site.status === 'blocked') {
    const reset = String(site.reset).padStart(2, '0') + ':00';
    if (site.status === 'cooldown' || site.blockReason === 'cooldown') {
      return { state: 'cooldown', text: 'On cooldown until unlocked' };
    }
    if (site.status === 'visit_limit' || site.blockReason === 'visit') {
      return { state: 'visit_limit', text: `Visit cap · resets ${reset}` };
    }
    if (site.blockReason === 'group') {
      const groupReset = site.blockUntil > 0 ? formatClock(site.blockUntil) : reset;
      return { state: 'blocked', text: `Group limit · resets ${groupReset}` };
    }
    if (site.blockReason === 'schedule') {
      return { state: 'blocked', text: site.opensLabel ? `Opens at ${site.opensLabel}` : 'Outside allowed window' };
    }
    return { state: 'daily_limit', text: `Daily limit · resets ${reset}` };
  }
  if (site.status === 'unselected_tab') {
    return { state: 'unselected_tab', text: 'This tab is not tracked' };
  }
  if (site.status === 'counting') {
    return { state: site.remaining <= 30_000 ? 'warning' : 'counting', text: 'Counting live' };
  }
  if (site.status === 'locked') {
    return { state: 'paused', text: 'Paused · screen locked' };
  }
  if (site.status === 'waiting_interaction') {
    return { state: 'paused', text: 'Paused · interact with page to count' };
  }
  if (site.status === 'waiting_media') {
    return { state: 'paused', text: 'Paused · play a visible video' };
  }
  return { state: 'paused', text: `Paused · open ${site.host} to count` };
}

function renderPickAction(site: SiteView) {
  const showPick = site.granted && site.onCurrentTab && scope?.mode === 'tabs' && !!scope.current;
  pickTab.hidden = !showPick;
  if (!showPick || !scope?.current) return;
  const picked = scope.picks.some(tab => tab.id === scope?.current?.id);
  pickTab.textContent = picked ? 'Untrack tab' : 'Track this tab';
}

function visitSummaryText(site: SiteView) {
  const visits = site.visits ?? 0;
  const maxVisits = site.effectiveMaxVisits ?? site.maxVisits ?? 0;
  if (maxVisits > 0) {
    if (site.blockReason === 'visit' || (!site.visitActive && visits >= maxVisits)) {
      return `${visits} of ${maxVisits} ${maxVisits === 1 ? 'visit' : 'visits'} used today`;
    }
    if (site.visitActive) {
      const left = Math.max(0, maxVisits - visits);
      return left === 0
        ? `Visit ${visits} of ${maxVisits} today · Final visit`
        : `Visit ${visits} of ${maxVisits} today · ${left} left`;
    }
    return `${visits} of ${maxVisits} ${maxVisits === 1 ? 'visit' : 'visits'} today`;
  }
  if (site.visitActive) return `Visit ${visits} today`;
  return `${visits} ${visits === 1 ? 'visit' : 'visits'} today`;
}

function formatPoolLeft(ms: number): string {
  if (ms <= 0) return '0m left';
  const totalMins = Math.ceil(ms / 60_000);
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hrs > 0 && mins > 0) return `${hrs}h ${mins}m left`;
  if (hrs > 0) return `${hrs}h left`;
  return `${totalMins}m left`;
}

function renderTimer(site: SiteView) {
  const blocked = Math.max(0, site.blockUntil - Date.now());
  const displayMs = blocked || site.remaining;
  const seconds = Math.ceil(displayMs / 1000);
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  const duration = hrs > 0
    ? `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  const info = statusCopy(site, blocked);

  byId('timer').textContent = site.granted ? duration : '—';
  byId('timer-caption').textContent = info.text;
  byId('visit-summary').textContent = visitSummaryText(site);
  const poolChip = byId('pool-chip');
  poolChip.hidden = !site.pool;
  if (site.pool) {
    poolChip.textContent = `Pool: ${formatPoolLeft(site.pool.remainingMs)}`;
    poolChip.title = `${site.pool.name} (${Math.round(site.pool.dailyMs / 60_000)}m/day)`;
  }
  byId('summary-card').dataset.state = info.state;
  byId('this-tab-chip').hidden = !site.onCurrentTab;
  byId('enable').hidden = site.granted;
  renderPickAction(site);

  const ratio = !site.granted || !site.totalMs ? 0 : Math.max(0, Math.min(1, displayMs / site.totalMs));
  byId('progress-fill').style.width = `${(ratio * 100).toFixed(1)}%`;

  // Sync live green pip on pinned tabs without rebuilding the tab strip.
  for (const item of sites) {
    const tabEl = document.getElementById('tab-' + item.host);
    if (!tabEl) continue;
    const pip = tabEl.querySelector('.live-pip');
    if (item.status === 'counting' && !pip) {
      const nextPip = document.createElement('span');
      nextPip.className = 'live-pip';
      nextPip.setAttribute('aria-hidden', 'true');
      tabEl.append(nextPip);
    } else if (item.status !== 'counting' && pip) {
      pip.remove();
    }
  }
}

function limitSummaryText(site: Site) {
  const reset = String(site.reset).padStart(2, '0') + ':00';
  const maxVisits = site.maxVisits ?? 0;
  const visitSuffix = maxVisits > 0 ? ` · ${maxVisits} ${maxVisits === 1 ? 'visit' : 'visits'}` : '';
  if (site.limit === 'session') return `${site.session}m / ${site.cooldown}m break${visitSuffix}`;
  if (site.limit === 'daily') return `${site.daily}m/day · ${reset}${visitSuffix}`;
  return `${site.session}m · ${site.daily}m/day${visitSuffix}`;
}

function renderIntentStats(site: SiteView) {
  const entries = intentBuckets
    .map(bucket => ({ bucket, count: site.intents?.[bucket] ?? 0 }))
    .filter(item => item.count > 0)
    .sort((a, b) => b.count - a.count);
  const box = byId('intent-stats');
  box.hidden = entries.length === 0;
  if (!entries.length) return;
  const pills = byId('intent-pills');
  pills.replaceChildren(...entries.map(({ bucket, count }) => {
    const pill = document.createElement('span');
    pill.className = 'intent-pill';
    pill.textContent = `${intentLabels[bucket]} · ${count}`;
    return pill;
  }));
}

function formatDuration(ms: number) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatClock(at: number) {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function renderActivityDialog(site: SiteView) {
  const items = site.activity ?? [];
  const totalMs = items.reduce((sum, item) => sum + item.ms, 0);
  const reset = String(site.reset).padStart(2, '0') + ':00';
  byId('activity-meta').textContent = `${site.host} · ${formatDuration(totalMs)} · resets ${reset}`;
  byId<HTMLButtonElement>('clear-activity').disabled = items.length === 0;
  const body = byId('activity-body');
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'activity-empty';
    empty.textContent = 'No activity recorded yet today.';
    body.replaceChildren(empty);
    return;
  }
  const wrap = document.createElement('div');
  wrap.className = 'activity-table-wrap';
  const table = document.createElement('table');
  table.className = 'activity-table';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const label of ['Title', 'Time', 'Duration']) {
    const th = document.createElement('th');
    th.textContent = label;
    hr.append(th);
  }
  thead.append(hr);
  const tbody = document.createElement('tbody');
  for (const item of items) {
    const tr = document.createElement('tr');
    const titleTd = document.createElement('td');
    titleTd.className = 'act-title';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'activity-title-clamp';
    titleSpan.textContent = item.title;
    titleSpan.title = item.title;
    titleTd.append(titleSpan);
    const timeTd = document.createElement('td');
    timeTd.className = 'act-time';
    const start = formatClock(item.firstAt);
    const end = formatClock(item.lastAt);
    timeTd.textContent = start === end ? start : `${start}–${end}`;
    const durTd = document.createElement('td');
    durTd.textContent = formatDuration(item.ms);
    tr.append(titleTd, timeTd, durTd);
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  body.replaceChildren(wrap);
}

function renderActivityControl(site: SiteView) {
  const enabled = site.activityLog === true;
  byId<HTMLInputElement>('activity-log').checked = enabled;
  byId('open-activity').hidden = !enabled && !(site.activity?.length);
  if (activityDialog.open) renderActivityDialog(site);
}

function renderPanel() {
  const site = current();
  const panel = byId('panel');
  panel.hidden = !site;
  byId('empty').hidden = !!site;
  byId<HTMLButtonElement>('unpin').disabled = !site || !site.pinned;
  if (!site) return;
  panel.setAttribute('aria-labelledby', 'tab-' + site.host);
  byId('hostname').textContent = site.host;
  byId('limit-summary-value').textContent = limitSummaryText(site);
  renderTimer(site);
  byId<HTMLInputElement>('intent').checked = site.intent;
  renderIntentStats(site);
  renderActivityControl(site);
  document.querySelectorAll<HTMLButtonElement>('[data-limit]').forEach(b =>
    b.setAttribute('aria-pressed', String(b.dataset.limit === site.limit)));
  const rows = byId('limit-rows');
  rows.replaceChildren();
  if (site.limit !== 'daily') rows.append(row(site, 'Session limit', 'session', 5, 240), row(site, 'Cooldown', 'cooldown', 5, 240));
  if (site.limit !== 'session') rows.append(row(site, 'Daily limit', 'daily', 5, 480), row(site, 'Reset time', 'reset', 0, 23, 1));
  rows.append(row(site, 'Daily visit cap', 'maxVisits', 0, 50, 1));
  method.value = site.method;
  idle.value = String(site.idle);
  byId('idle-row').hidden = site.method !== 'interaction';
}

function render() { renderTabs(); renderPanel(); ensureSelectedVisible(); }

function openAdd() {
  byId('dialog-error').textContent = '';
  byId('use-current').hidden = true;
  allSites.hidden = true;
  form.querySelector('label')!.hidden = false;
  input.hidden = false;
  input.value = '';
  byId('dialog-title').textContent = 'Add site';
  (form.querySelector('button[type=submit]') as HTMLElement).hidden = false;
  if (!dialog.open) dialog.showModal();
  input.focus();
  void currentHost().then(host => {
    if (!host || !dialog.open || form.hidden || input.hidden) return;
    const useCurrent = byId<HTMLButtonElement>('use-current');
    useCurrent.hidden = false;
    useCurrent.onclick = () => { input.value = host; input.focus(); };
  }).catch(() => undefined);
}

function openList() {
  byId('dialog-error').textContent = '';
  byId('use-current').hidden = true;
  byId('dialog-title').textContent = 'All sites';
  allSites.hidden = false;
  form.querySelector('label')!.hidden = true;
  input.hidden = true;
  (form.querySelector('button[type=submit]') as HTMLElement).hidden = true;
  allSites.replaceChildren();
  for (const site of sites) {
    const r = document.createElement('div');
    r.className = 'site-list-row';
    const name = document.createElement('span');
    name.textContent = site.host;
    const b = btn(site.pinned ? 'Open ' + site.host : 'Pin ' + site.host, site.pinned ? 'Open' : 'Pin', () => {
      if (site.pinned) { dialog.close(); choose(site.host, true); }
      else void write({ type: 'update', host: site.host, patch: { pinned: true } }, site.host,
        () => { dialog.close(); choose(site.host, true); });
    });
    const remove = btn('Remove ' + site.host, 'Remove', () => {
      if (confirm(`Remove limit for ${site.host}?`)) {
        void write({ type: 'remove', host: site.host }, selected, openList);
      }
    });
    r.append(name, b, remove);
    allSites.append(r);
  }
  if (!sites.length) allSites.textContent = 'No sites yet.';
  allSites.append(btn('Add site', '+ Add site', openAdd));
  if (!dialog.open) dialog.showModal();
}

async function enableAndAdd(host: string) {
  if (writing) return;
  writing = true;
  try {
    if (!await grant(host)) { showError('Permission was denied. You can try again.'); return; }
  } catch (error) {
    console.warn('Site access request failed', error);
    const detail = error instanceof Error && error.message ? ` ${error.message}` : ' Reopen the popup and try again.';
    showError(`Could not request permission.${detail}`);
    return;
  } finally {
    writing = false;
  }
  await write({ type: 'add', host }, host, () => { if (dialog.open) dialog.close(); choose(host, true); });
}

form.addEventListener('submit', event => {
  event.preventDefault();
  const host = hostname(input.value);
  if (!host) { showError('Enter a valid domain. Messenger is exempt.'); return; }
  void enableAndAdd(host);
});
byId('enable').addEventListener('click', () => { const site = current(); if (site) void enableAndAdd(site.host); });
byId('close-dialog').addEventListener('click', () => dialog.close());
byId('add').addEventListener('click', openAdd);
byId('empty-add').addEventListener('click', openAdd);
byId('menu').addEventListener('click', openList);
byId('unpin').addEventListener('click', () => {
  const site = current();
  if (site) void write({ type: 'update', host: site.host, patch: { pinned: false } },
    sites.find(item => item.pinned && item !== site)?.host ?? '');
});
document.querySelectorAll<HTMLButtonElement>('[data-limit]').forEach(b => b.addEventListener('click', () => {
  const site = current();
  if (site) void update(site, { limit: b.dataset.limit as Limit });
}));
method.addEventListener('change', () => { const site = current(); if (site) void update(site, { method: method.value as Method }); });
idle.addEventListener('change', () => { const site = current(); if (site) void update(site, { idle: Number(idle.value) }); });
byId<HTMLInputElement>('intent').addEventListener('change', event => {
  const site = current();
  if (site) void update(site, { intent: (event.target as HTMLInputElement).checked });
});
byId('clear-intents').addEventListener('click', () => {
  const site = current();
  if (site) void write({ type: 'clear-intents', host: site.host }, site.host);
});
byId<HTMLInputElement>('activity-log').addEventListener('change', event => {
  const site = current();
  if (site) void update(site, { activityLog: (event.target as HTMLInputElement).checked });
});
byId('open-activity').addEventListener('click', () => {
  const site = current();
  if (!site) return;
  renderActivityDialog(site);
  if (!activityDialog.open) activityDialog.showModal();
});
byId('close-activity').addEventListener('click', () => activityDialog.close());
byId('clear-activity').addEventListener('click', () => {
  const site = current();
  if (site) void write({ type: 'clear-activity', host: site.host }, site.host);
});
tabs.addEventListener('keydown', event => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const pinned = sites.filter(s => s.pinned);
  if (!pinned.length) return;
  event.preventDefault();
  const index = pinned.findIndex(s => s.host === selected);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? pinned.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + pinned.length) % pinned.length;
  if (event.altKey && ['ArrowLeft', 'ArrowRight'].includes(event.key) && index >= 0) {
    const target = pinned[index + (event.key === 'ArrowRight' ? 1 : -1)];
    if (target) void move(selected, target.host);
  } else choose(pinned[next].host, true);
});

async function refresh() {
  if (writing) return;
  const snapshot = revision;
  try {
    const next = await request({ type: 'view' });
    if (writing || snapshot !== revision) return;
    const firstLoad = !sites.length;
    sites = next;
    if (firstLoad || !current()) selected = pickInitialHost(next);
    const site = current();
    if (firstLoad || !site) render();
    else {
      renderTimer(site);
      renderIntentStats(site);
      renderActivityControl(site);
    }
  } catch (error) {
    showError(error instanceof Error ? error.message : 'Could not load limits.');
  }
}

function renderScope(view: ScopeView) {
  const focusedPick = document.activeElement?.getAttribute('data-pick-id');
  scope = view;
  trackingMode.value = view.mode;
  trackingMode.disabled = false;
  byId('tab-scope').hidden = view.mode !== 'tabs';
  const site = current();
  if (site) renderPickAction(site);
  if (view.mode !== 'tabs') return;
  const picked = view.current && view.picks.some(tab => tab.id === view.current?.id);
  byId('tab-status').textContent = view.current
    ? view.current.host + (picked ? ' · Selected' : ' · Not selected')
    : 'Open a tab on an authorized site.';
  byId('picked-summary').textContent = `${view.picks.length} selected ${view.picks.length === 1 ? 'tab' : 'tabs'}`;
  const list = byId('picked-list');
  list.replaceChildren(...view.picks.map(({ id, host }, index) => {
    const row = document.createElement('li');
    const title = document.createElement('span');
    title.textContent = host;
    const remove = btn(`Remove tab ${index + 1} · ${host}`, 'Remove', () =>
      void refreshScope({ type: 'unpick', id }));
    remove.dataset.pickId = String(id);
    row.append(title, remove);
    return row;
  }));
  if (focusedPick) {
    (list.querySelector<HTMLButtonElement>(`[data-pick-id="${focusedPick}"]`) ??
      byId('picked-summary')).focus();
  }
}

async function refreshScope(message: object = { type: 'scope' }) {
  if (scopeWriting) return;
  const mutating = 'type' in message && message.type !== 'scope';
  const seq = ++scopePending;
  scopeWriting = mutating;
  if (mutating) showError('');
  try {
    const next = await request<ScopeView>(message);
    if (scopePending === seq) {
      renderScope(next);
      if (mutating) void refresh();
    }
  } catch (error) {
    if (scopePending !== seq) return;
    if (scope) renderScope(scope);
    showError(error instanceof Error ? error.message : 'Could not update tracking scope.');
  } finally {
    if (mutating) scopeWriting = false;
  }
}

trackingMode.addEventListener('change', () =>
  void refreshScope({ type: 'scope-mode', mode: trackingMode.value }));
pickTab.addEventListener('click', () => {
  const id = scope?.current?.id;
  if (id !== undefined) {
    const type = scope?.picks.some(tab => tab.id === id) ? 'unpick' : 'pick';
    void refreshScope({ type, id });
  }
});
chrome.tabs.onActivated.addListener(() => {
  void refreshScope();
  void refresh();
});
chrome.tabs.onRemoved.addListener(id => {
  if (scope?.picks.some(tab => tab.id === id)) void refreshScope();
});
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if ((tab.active && change.status === 'complete') ||
      (change.url && scope?.picks.some(pick => pick.id === id))) {
    void refreshScope();
    void refresh();
  }
});
chrome.permissions.onAdded.addListener(() => { void refreshScope(); void refresh(); });
chrome.permissions.onRemoved.addListener(() => { void refreshScope(); void refresh(); });

void refresh();
void refreshScope();
setInterval(() => void refresh(), 500);
new ResizeObserver(ensureSelectedVisible).observe(tabs);
