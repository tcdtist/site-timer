import { reconcileActivity, recordActivity, type ActivityLog } from './activity-log.js';
import { badgeFor, type SiteStatus } from './badge.js';
import { Engine, blockDecision, dayStart, effectiveSite, maxGap, reconcile, remaining, type ChargeSlice, type Pulse, type Usage, type VisitEvent } from './engine.js';
import {
  chargeGroup,
  endGroupVisit,
  groupBlockDecision,
  groupBreakMinutes,
  groupEffectiveLimits,
  groupRemainingMs,
  groupsForHost,
  reconcileGroup,
  recordGroupVisit,
  removeHostFromGroups,
  sanitizeGroup,
  type GroupUsage,
  type SiteGroup,
} from './groups.js';
import {
  recordActiveMs,
  recordBlockedHit,
  recordIntent,
  recordVisit,
  sanitizeHistoryMap,
  shouldCountBlockedHit,
  type SiteHistory,
} from './history.js';
import { IntentSession } from './intent-session.js';
import { sanitizeSchedule, type ScheduleRule } from './schedule.js';
import { hostname, intentBuckets, minute, newSite, origins, settingsPatch, siteFor, warningMs, type BlockDecision, type BlockReason, type IntentBucket, type IntentCounts, type Site } from './sites.js';
import { domain, TabScope, type TrackingMode } from './tab-scope.js';

type State = {
  sites: Site[];
  usage: Record<string, Usage>;
  mode?: TrackingMode;
  intents?: Record<string, IntentCounts>;
  activity?: Record<string, ActivityLog>;
  history?: Record<string, SiteHistory>;
  groups?: SiteGroup[];
  groupUsage?: Record<string, GroupUsage>;
};
type ScopeMessage = { type: 'scope' } | { type: 'scope-mode'; mode: TrackingMode } |
  { type: 'pick' | 'unpick'; id: number };
type ReportMessage =
  | { type: 'report' }
  | { type: 'clear-history'; host?: string }
  | { type: 'group-save'; group: SiteGroup }
  | { type: 'group-delete'; id: string }
  | { type: 'schedule-save'; host: string; schedule?: ScheduleRule };
type PopupMessage = { type: 'view' } | { type: 'add' | 'remove' | 'clear-intents' | 'clear-activity'; host: string } |
  { type: 'update'; host: string; patch: Partial<Site> } | { type: 'move'; host: string; target: string };

const storageKey = 'timefence';
const blockedSessionKey = 'timefenceBlocked';
const persistIntervalMs = 5_000;
const engine = new Engine();
const picks = new TabScope();
const intents = new IntentSession();
const popupPorts = new Map<chrome.runtime.Port, number>();
const lastBadge = new Map<number, string>();
let blockedEpisodes: Record<string, string> = {};
let state: State;
let granted = new Set<string>();
let queue: Promise<unknown> = Promise.resolve();
let generation = 0;
let dirtyUsage = false;
let lastPersistAt = 0;

async function persist() {
  const wasDirty = dirtyUsage;
  dirtyUsage = false;
  lastPersistAt = Date.now();
  try {
    await chrome.storage.local.set({ [storageKey]: state });
  } catch (error) {
    if (wasDirty) dirtyUsage = true;
    throw error;
  }
}

async function flushUsage() {
  if (dirtyUsage) await persist();
}

async function loadBlockedEpisodes() {
  const raw = (await chrome.storage.session.get(blockedSessionKey))[blockedSessionKey];
  const next: Record<string, string> = {};
  if (raw && typeof raw === 'object') {
    for (const [source, key] of Object.entries(raw)) {
      if (typeof key === 'string') next[source] = key;
    }
  }
  blockedEpisodes = next;
}

async function saveBlockedEpisodes() {
  await chrome.storage.session.set({ [blockedSessionKey]: blockedEpisodes });
}

function enqueue<T>(job: () => Promise<T>) {
  const result = queue.then(async () => {
    if (!state) {
      await Promise.all([picks.load(), intents.load(), loadBlockedEpisodes()]);
      await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      const data = (await chrome.storage.local.get(storageKey))[storageKey] as State | undefined;
      state = data ?? { sites: ['facebook.com', 'youtube.com', 'x.com'].map(newSite), usage: {} };
      await syncScripts(false);
    }
    return job();
  });
  queue = result.catch(() => undefined);
  return result;
}

const scriptId = 'timefence-sites';
function hostFrom(url?: string) {
  return url ? hostname(url) : undefined;
}

function isExemptUrl(url?: string) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return /(^|\.)facebook\.com\.?$/i.test(parsed.hostname) &&
      /^\/messages(?:\/|$)/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function isPopupOpenForWindow(windowId: number) {
  for (const id of popupPorts.values()) {
    if (id === windowId) return true;
  }
  return false;
}

function statusForBlock(reason?: BlockReason): SiteStatus {
  if (reason === 'cooldown') return 'cooldown';
  if (reason === 'daily') return 'daily_limit';
  if (reason === 'visit') return 'visit_limit';
  return 'blocked';
}

const combinedRank: Record<BlockReason, number> = { daily: 4, group: 3, visit: 2, schedule: 2, cooldown: 1 };

function pickDecision(decisions: Array<BlockDecision | undefined>): BlockDecision | undefined {
  let best: BlockDecision | undefined;
  for (const item of decisions) {
    if (!item) continue;
    if (!best || item.until > best.until ||
        (item.until === best.until && combinedRank[item.reason] > combinedRank[best.reason])) {
      best = item;
    }
  }
  return best;
}

function combinedStateFor(site: Site, usage: Usage, now: number): {
  decision?: BlockDecision;
  left: number;
  pool?: { name: string; remainingMs: number; dailyMs: number };
  matchingGroups: SiteGroup[];
  groupLeftMs: number;
} {
  const matchingGroups = groupsForHost(state.groups, site.host);
  const decisions: Array<BlockDecision | undefined> = [blockDecision(site, usage, now)];
  let groupLeftMs = Infinity;
  let pool: { name: string; remainingMs: number; dailyMs: number } | undefined;

  for (const group of matchingGroups) {
    const breakMin = groupBreakMinutes(group, state.sites);
    const gu = reconcileGroup(group, state.groupUsage?.[group.id], now, breakMin);
    decisions.push(groupBlockDecision(group, gu, now));
    const rem = groupRemainingMs(group, gu, now);
    if (rem < groupLeftMs) groupLeftMs = rem;
    const { dailyMinutes } = groupEffectiveLimits(group, dayStart(now, group.reset));
    if (dailyMinutes > 0) {
      const dailyMs = dailyMinutes * minute;
      if (!pool || rem < pool.remainingMs) {
        pool = { name: group.name, remainingMs: rem, dailyMs };
      }
    }
  }

  const decision = pickDecision(decisions);
  const left = Math.max(0, Math.min(remaining(site, usage, now), groupLeftMs));
  return { decision: decision && decision.until > now ? decision : undefined, left, pool, matchingGroups, groupLeftMs };
}

function budgetTotalMs(
  site: Site,
  usage: Usage,
  decision: BlockDecision | undefined,
  pool: { name: string; remainingMs: number; dailyMs: number } | undefined,
  now: number,
) {
  const activeSite = effectiveSite(site, now);
  if (decision) {
    if (decision.reason === 'cooldown') return activeSite.cooldown * minute;
    if (decision.reason === 'daily') return activeSite.daily * minute;
    if (decision.reason === 'group' && pool) return pool.dailyMs;
    return Math.max(1, decision.until - dayStart(now, activeSite.reset));
  }
  if (pool && pool.remainingMs < remaining(activeSite, usage)) return pool.dailyMs;
  if (activeSite.limit === 'session') return activeSite.session * minute;
  if (activeSite.limit === 'daily') return activeSite.daily * minute;
  const sessionLeft = activeSite.session * minute - usage.session;
  const dailyLeft = activeSite.daily * minute - usage.daily;
  return sessionLeft <= dailyLeft ? activeSite.session * minute : activeSite.daily * minute;
}

function classifySite(
  site: Site,
  usage: Usage,
  now: number,
  activeTab: chrome.tabs.Tab | undefined,
  winFocused: boolean,
  idle: `${chrome.idle.IdleState}`,
): {
  status: SiteStatus;
  blocked: number;
  blockReason?: BlockReason;
  opensLabel?: string;
  left: number;
  totalMs: number;
  pool?: { name: string; remainingMs: number; dailyMs: number };
  onCurrentTab: boolean;
} {
  const activeHost = hostFrom(activeTab?.url);
  const activeSite = activeHost ? siteFor(state.sites, activeHost) : undefined;
  const onCurrentTab = activeSite?.host === site.host;
  const exempt = onCurrentTab && isExemptUrl(activeTab?.url);
  const combined = combinedStateFor(site, usage, now);
  const decision = combined.decision;
  const blocked = decision?.until ?? 0;
  const left = combined.left;
  const totalMs = budgetTotalMs(site, usage, decision, combined.pool, now);

  let status: SiteStatus;
  if (!granted.has(site.host)) {
    status = 'no_access';
  } else if (exempt) {
    status = 'exempt';
  } else if (decision && blocked > now) {
    status = statusForBlock(decision.reason);
  } else if (idle === 'locked') {
    status = 'locked';
  } else if (onCurrentTab && state.mode === 'tabs' &&
             (activeTab?.id === undefined || !picks.includes(activeTab.id, domain(activeTab.url), site.host))) {
    status = 'unselected_tab';
  } else if (onCurrentTab && winFocused && engine.active(site.host)) {
    status = 'counting';
  } else if (!onCurrentTab || !winFocused) {
    status = 'other_tab';
  } else if (site.method === 'interaction') {
    status = 'waiting_interaction';
  } else if (site.method === 'media') {
    status = 'waiting_media';
  } else {
    status = 'counting';
  }
  return {
    status,
    blocked,
    blockReason: decision?.reason,
    opensLabel: decision?.opensLabel,
    left,
    totalMs,
    pool: combined.pool,
    onCurrentTab,
  };
}

async function applyTabBadge(
  tabId: number | undefined,
  url: string | undefined,
  status?: SiteStatus,
  left = 0,
  blocked = 0,
  now = Date.now(),
) {
  if (tabId === undefined) return;
  try {
    const host = hostFrom(url);
    const site = host ? siteFor(state.sites, host) : undefined;
    if (!site || !status) {
      if (lastBadge.get(tabId) !== '') {
        lastBadge.set(tabId, '');
        await chrome.action.setBadgeText({ tabId, text: '' });
      }
      return;
    }
    const { text, color } = badgeFor(status, left, Math.max(0, blocked - now), warningMs);
    const key = `${text}|${color}`;
    if (lastBadge.get(tabId) === key) return;
    lastBadge.set(tabId, key);
    await Promise.all([
      chrome.action.setBadgeText({ tabId, text }),
      chrome.action.setBadgeBackgroundColor({ tabId, color }),
      chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' }),
    ]);
  } catch {
    lastBadge.delete(tabId);
  }
}

async function refreshActiveBadge() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) return;
  const host = hostFrom(tab.url);
  const site = host ? siteFor(state.sites, host) : undefined;
  if (!site) {
    await applyTabBadge(tab.id, tab.url);
    return;
  }
  const now = Date.now();
  const [win, idle] = await Promise.all([
    chrome.windows.get(tab.windowId).catch(() => undefined),
    chrome.idle.queryState(60),
  ]);
  const usage = reconcile(site, state.usage[site.host] && { ...state.usage[site.host] }, now);
  const winActive = !!win && (win.focused || isPopupOpenForWindow(win.id!));
  const info = classifySite(site, usage, now, tab, winActive, idle);
  await applyTabBadge(tab.id, tab.url, info.status, info.left, info.blocked, now);
}

function intentReadyFor(site: Site) {
  return !site.intent || intents.has(site.host);
}

async function pruneIntents() {
  for (const host of intents.list()) {
    if (!granted.has(host)) {
      await intents.remove(host);
      continue;
    }
    const open = state.mode === 'tabs'
      ? picks.list().some(pick => pick.site === host)
      : (await chrome.tabs.query({ url: origins(host) })).length > 0;
    if (!open) await intents.remove(host);
  }
}

async function syncScripts(inject: boolean) {
  const previousOrigins = [...granted].flatMap(origins);
  const permitted = await Promise.all(state.sites.map(async ({ host }) =>
    await chrome.permissions.contains({ origins: origins(host) }) ? host : undefined));
  granted = new Set(permitted.filter((host): host is string => !!host));
  await pruneIntents();
  const matches = state.mode === 'tabs' ? [] : [...granted].flatMap(origins).sort();
  const [registered] = await chrome.scripting.getRegisteredContentScripts({ ids: [scriptId] });
  const script = { id: scriptId, matches, js: ['content.js'], runAt: 'document_start' as const };
  if (registered && !matches.length) await chrome.scripting.unregisterContentScripts({ ids: [scriptId] });
  else if (registered && JSON.stringify([...registered.matches ?? []].sort()) !== JSON.stringify(matches)) {
    await chrome.scripting.updateContentScripts([script]);
  } else if (!registered && matches.length) await chrome.scripting.registerContentScripts([script]);

  if (!inject) return;
  if (state.mode === 'tabs') {
    await Promise.all(picks.list().map(({ id }) => reconcileTab(id)));
    await refreshActiveBadge();
    return;
  }
  const urls = [...new Set([...previousOrigins, ...matches])];
  if (urls.length) {
    const tabs = await chrome.tabs.query({ url: urls });
    await Promise.all(tabs.map(async tab => {
      if (tab.id === undefined) return;
      if (eligible(tab.id, tab.url) && !tab.discarded) await injectTab(tab.id);
      else await stopTab(tab.id);
    }));
  }
  await refreshActiveBadge();
}

function eligible(id: number, url?: string) {
  const host = hostFrom(url);
  const site = host && siteFor(state.sites, host);
  if (!site || !granted.has(site.host)) return;
  if (state.mode === 'tabs' && !picks.includes(id, domain(url), site.host)) return;
  return site;
}

async function stopTab(id: number) {
  await chrome.tabs.sendMessage(id, { type: 'stop' }, { frameId: 0 }).catch(() => undefined);
}

async function injectTab(id: number) {
  await chrome.scripting.executeScript({ target: { tabId: id }, files: ['content.js'] }).catch(() => undefined);
}

async function wakeActiveTab(windowId?: number) {
  const query: chrome.tabs.QueryInfo = windowId !== undefined
    ? { active: true, windowId }
    : { active: true, lastFocusedWindow: true };
  const [tab] = await chrome.tabs.query(query);
  if (tab?.id !== undefined && eligible(tab.id, tab.url)) {
    void chrome.tabs.sendMessage(tab.id, { type: 'refresh' }, { frameId: 0 }).catch(() => undefined);
  }
}

async function reconcileTab(id: number, inject = true) {
  const tab = await chrome.tabs.get(id).catch(() => undefined);
  if (!tab || !eligible(id, tab.pendingUrl ?? tab.url)) {
    await picks.remove(id);
    await stopTab(id);
  } else if (inject && !tab.discarded) {
    await injectTab(id);
  }
}

async function scopeView(msg: ScopeMessage) {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const host = domain(tab?.url);
  const normalized = hostFrom(tab?.url);
  const site = normalized && siteFor(state.sites, normalized);
  const canPick = host && site && granted.has(site.host) && tab.id !== undefined && !tab.pendingUrl;
  if (msg.type === 'scope-mode') {
    if (msg.mode !== 'sites' && msg.mode !== 'tabs') throw Error('Invalid tracking scope.');
    if (msg.mode !== state.mode) {
      const previous = picks.list();
      state.mode = msg.mode;
      await persist();
      await picks.clear();
      await pruneIntents();
      await syncScripts(true);
      if (msg.mode === 'tabs') {
        const urls = [...granted].flatMap(origins);
        const open = urls.length ? await chrome.tabs.query({ url: urls }) : [];
        const ids = new Set([...previous.map(pick => pick.id), ...open.flatMap(t => t.id === undefined ? [] : [t.id])]);
        await Promise.all([...ids].map(stopTab));
      }
      await refreshActiveBadge();
    }
  } else if (msg.type === 'pick') {
    if (state.mode !== 'tabs' || !canPick || tab.id !== msg.id) {
      throw Error('Open a tab on an authorized site and try again.');
    }
    await picks.set({ id: msg.id, host, site: site.host });
    await injectTab(msg.id);
    await refreshActiveBadge();
  } else if (msg.type === 'unpick') {
    if (!picks.get(msg.id)) throw Error('This tab is no longer selected.');
    await picks.remove(msg.id);
    await pruneIntents();
    await stopTab(msg.id);
    await refreshActiveBadge();
  }
  return {
    mode: state.mode ?? 'sites',
    picks: picks.list().map(({ id, host }) => ({ id, host })),
    current: canPick ? { id: tab.id!, host } : undefined,
  };
}

const disabled = {
  enabled: false, blockUntil: 0, blockReason: undefined, opensLabel: undefined, warningSeconds: 0,
  intent: false, intentReady: true, facebook: false, keepAlive: false, activity: false,
  visits: 0, maxVisits: 0, visitActive: false,
};

async function pulse(msg: Pulse, sender: chrome.runtime.MessageSender, ticket: number) {
  const tabId = sender.tab?.id;
  const host = domain(sender.url);
  if (tabId === undefined || sender.frameId !== 0) return disabled;
  const site = eligible(tabId, sender.url);
  if (!site) {
    await applyTabBadge(tabId, sender.url);
    return disabled;
  }
  const now = Date.now();
  if (!Number.isSafeInteger(msg.seq) || !Number.isSafeInteger(msg.at) ||
      msg.at > now || now - msg.at > maxGap) return;
  const [tab, win, idle] = await Promise.all([
    chrome.tabs.get(tabId), chrome.windows.get(sender.tab!.windowId), chrome.idle.queryState(60),
  ]);
  if (ticket !== generation || domain(tab.pendingUrl ?? tab.url) !== domain(sender.url) ||
      !eligible(tabId, tab.url) || tab.windowId !== win.id) return;

  // Keep counting when the user opened the TimeFence popup bubble on this window.
  const winActive = win.focused || isPopupOpenForWindow(win.id!);
  const keepAlive = tab.active && !tab.discarded && winActive && idle !== 'locked';
  const intentReady = intentReadyFor(site);
  const source = `${tabId}:${sender.documentId ?? ''}`;
  let usage = state.usage[site.host];
  let historyChanged = false;
  let groupChanged = false;
  let visitCommitted = false;
  let wasActive = false;
  let nowActive = false;
  const matchingGroups = groupsForHost(state.groups, site.host);
  if (keepAlive && ticket === generation) {
    wasActive = engine.active(site.host);
    const beforeVisits = usage?.visits ?? 0;
    const before = JSON.stringify(usage);
    const charges: ChargeSlice[] = [];
    const visitEvents: VisitEvent[] = [];
    const trackActivity = site.activityLog === true;
    const today = dayStart(now, site.reset);
    const groupBreaks = new Map(matchingGroups.map(g => [g.id, groupBreakMinutes(g, state.sites)]));
    // Evaluate group caps at each cursor (not only `now`) so Day 1 blocks cannot leak across reset boundaries
    // and schedule-window closes still credit the valid slice before close.
    const maxChargeAt = matchingGroups.length
      ? (cursor: number) => {
          let cap = Infinity;
          for (const group of matchingGroups) {
            const breakMin = groupBreaks.get(group.id) ?? 30;
            const gu = reconcileGroup(group, state.groupUsage?.[group.id], cursor, breakMin);
            const gb = groupBlockDecision(group, gu, cursor);
            if (gb && gb.reason === 'group' && gb.until > cursor) return 0;
            const rem = groupRemainingMs(group, gu, cursor);
            if (rem < cap) cap = rem;
          }
          return cap;
        }
      : undefined;
    let endedCooldown = false;
    usage = engine.sample(
      site,
      {
        ...msg, source, host: site.host,
        lastInput: Number.isSafeInteger(msg.lastInput) && msg.lastInput <= msg.at ? msg.lastInput : 0,
        visible: msg.visible === true, playing: msg.playing === true,
        exempt: msg.exempt === true, intentReady,
      },
      usage,
      slice => charges.push(slice),
      event => visitEvents.push(event),
      {
        maxChargeAt,
        extraResets: matchingGroups.map(g => g.reset),
        extraSchedules: matchingGroups.map(g => g.schedule),
        onCooldown: () => { endedCooldown = true; },
      },
    );
    if (charges.length || visitEvents.length || endedCooldown) {
      if (charges.length || visitEvents.length) {
        state.history ??= {};
        let hist = state.history[site.host];
        for (const slice of charges) {
          hist = recordActiveMs(hist, slice.day, slice.ms, today);
        }
        for (const event of visitEvents) {
          hist = recordVisit(hist, event.day, event.at, today);
        }
        state.history[site.host] = hist;
        historyChanged = true;
      }
      if (matchingGroups.length) {
        state.groupUsage ??= {};
        for (const group of matchingGroups) {
          const breakMin = groupBreaks.get(group.id) ?? 30;
          // Replay slices chronologically against the prior stored group usage before reconciling to `now`.
          let gu: GroupUsage | undefined = state.groupUsage[group.id];
          for (const slice of charges) {
            gu = chargeGroup(group, gu, slice.ms, slice.endAt, breakMin);
            // Synchronize ongoing site visits even when a group resets earlier than the site
            // or was created mid-visit (no new site onVisit event fires in either case).
            if (slice.ms > 0 && slice.visitActive && !gu.visitActive) {
              gu = recordGroupVisit(group, gu, slice.endAt - 1, breakMin);
            }
          }
          for (const event of visitEvents) {
            gu = recordGroupVisit(group, gu, event.at, breakMin);
          }
          if (endedCooldown) {
            const ended = endGroupVisit(gu);
            if (ended) gu = ended;
          }
          state.groupUsage[group.id] = reconcileGroup(group, gu, now, breakMin);
        }
        groupChanged = true;
      }
    }
    let activityChanged = false;
    if (trackActivity && charges.length) {
      state.activity ??= {};
      let log = state.activity[site.host];
      for (const slice of charges) {
        log = recordActivity(log, slice.day, msg.title, host ?? site.host, slice.ms, slice.startAt, slice.endAt);
      }
      state.activity[site.host] = log;
      activityChanged = true;
    } else if (trackActivity && state.activity?.[site.host]) {
      if (state.activity[site.host].day < today) {
        delete state.activity[site.host];
        activityChanged = true;
      }
    }
    nowActive = engine.active(site.host);
    visitCommitted = (usage.visits ?? 0) !== beforeVisits || visitEvents.length > 0;
    if (before !== JSON.stringify(usage) || activityChanged || historyChanged || groupChanged) {
      state.usage[site.host] = usage;
      dirtyUsage = true;
    }
  } else if (dirtyUsage) {
    await flushUsage();
  }

  usage = reconcile(site, usage && { ...usage }, now);
  const combined = combinedStateFor(site, usage, now);
  const decision = combined.decision;
  const siteBlocked = decision?.until ?? 0;
  if (siteBlocked > now) await intents.remove(site.host);
  const blocked = msg.exempt ? 0 : siteBlocked;
  const blockReason = blocked > now ? decision?.reason : undefined;
  const opensLabel = blocked > now ? decision?.opensLabel : undefined;
  let blockedHitCommitted = false;
  if (tab.active && winActive) {
    const today = dayStart(now, site.reset);
    const episodeKey = blocked > now
      ? (blockReason === 'cooldown'
        ? `${site.host}|cooldown|${blocked}`
        : `${site.host}|${blockReason ?? 'blocked'}|${blockReason === 'schedule' ? blocked : today}`)
      : undefined;
    const hit = shouldCountBlockedHit(blockedEpisodes, source, episodeKey);
    if (hit.count) {
      state.history ??= {};
      state.history[site.host] = recordBlockedHit(state.history[site.host], today, today);
      historyChanged = true;
      blockedHitCommitted = true;
      dirtyUsage = true;
    }
    if (hit.changed) await saveBlockedEpisodes();
  }
  if (dirtyUsage) {
    const nowBlocked = blocked > now;
    if ((!wasActive && nowActive) || (wasActive && !nowActive) || nowBlocked || visitCommitted ||
        blockedHitCommitted || now - lastPersistAt >= persistIntervalMs) {
      await persist();
    }
  }
  const left = combined.left;
  const activeSite = effectiveSite(site, now);
  if (tab.active) {
    const status: SiteStatus = msg.exempt ? 'exempt'
      : blocked > now ? statusForBlock(blockReason)
      : idle === 'locked' ? 'locked'
      : winActive && engine.active(site.host) ? 'counting'
      : !winActive ? 'other_tab'
      : site.method === 'interaction' ? 'waiting_interaction'
      : site.method === 'media' ? 'waiting_media'
      : 'counting';
    await applyTabBadge(tabId, tab.url, status, left, blocked, now);
  }
  return {
    enabled: true, media: site.method === 'media', blockUntil: blocked, blockReason, opensLabel,
    warningSeconds: !msg.exempt && !blocked && left <= warningMs ? Math.ceil(left / 1000) : 0,
    intent: site.intent, intentReady: intentReadyFor(site),
    facebook: host === 'facebook.com' || !!host?.endsWith('.facebook.com'),
    keepAlive,
    activity: site.activityLog === true,
    visits: usage.visits ?? 0,
    maxVisits: activeSite.maxVisits ?? 0,
    visitActive: usage.visitActive === true,
  };
}

async function popup(msg: PopupMessage) {
  const now = Date.now();
  if (msg.type !== 'view') {
    const host = hostname(msg.host);
    if (!host || host !== msg.host) throw Error('Invalid domain.');
    const index = state.sites.findIndex(site => site.host === host);
    const site = state.sites[index];
    if (msg.type === 'add') {
      if (!(await chrome.permissions.contains({ origins: origins(host) }))) throw Error('Access not granted.');
      if (site) site.pinned = true;
      else state.sites.push(newSite(host));
    } else if (!site) {
      throw Error('Site not found.');
    } else if (msg.type === 'update') {
      state.sites[index] = settingsPatch(site, msg.patch);
      if (!state.sites[index].intent) await intents.remove(host);
      if (!state.sites[index].activityLog && state.activity) delete state.activity[host];
    } else if (msg.type === 'move') {
      const target = state.sites.findIndex(item => item.host === msg.target);
      if (target >= 0) {
        state.sites.splice(index, 1);
        state.sites.splice(target, 0, site);
      }
    } else if (msg.type === 'remove') {
      state.sites.splice(index, 1);
      // Preserve an active cooldown if the site is re-added.
      const until = state.usage[host]?.cooldownUntil ?? 0;
      delete state.usage[host];
      if (until > now) state.usage[host] = { day: 0, daily: 0, session: 0, cooldownUntil: until };
      // Required or policy-locked permissions cannot be revoked, but removing the limit must still persist.
      await chrome.permissions.remove({ origins: origins(host) }).catch(() => false);
      if (state.intents) delete state.intents[host];
      if (state.activity) delete state.activity[host];
      if (state.history) delete state.history[host];
      const cleanedGroups = removeHostFromGroups(state.groups, state.groupUsage, host);
      state.groups = cleanedGroups.groups;
      state.groupUsage = cleanedGroups.groupUsage;
      let droppedEpisode = false;
      for (const [source, key] of Object.entries(blockedEpisodes)) {
        if (key.startsWith(`${host}|`)) {
          delete blockedEpisodes[source];
          droppedEpisode = true;
        }
      }
      if (droppedEpisode) await saveBlockedEpisodes();
      await intents.remove(host);
    } else if (msg.type === 'clear-intents') {
      if (state.intents) delete state.intents[host];
    } else if (msg.type === 'clear-activity') {
      if (state.activity) delete state.activity[host];
    }
    await persist();
    if (msg.type === 'add' || msg.type === 'remove') await syncScripts(true);
    else if (msg.type !== 'clear-intents' && msg.type !== 'clear-activity') await refreshActiveBadge();
  }
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const [win, idle] = await Promise.all([
    activeTab?.windowId !== undefined ? chrome.windows.get(activeTab.windowId).catch(() => undefined) : undefined,
    chrome.idle.queryState(60),
  ]);
  const winActive = !!win && (win.focused || isPopupOpenForWindow(win.id!));
  const views = state.sites.map(site => {
    const usage = reconcile(site, state.usage[site.host] && { ...state.usage[site.host] }, now);
    const info = classifySite(site, usage, now, activeTab, winActive, idle);
    const todayLog = reconcileActivity(state.activity?.[site.host], dayStart(now, site.reset));
    const activeSite = effectiveSite(site, now);
    return {
      ...site,
      maxVisits: site.maxVisits ?? 0,
      effectiveMaxVisits: activeSite.maxVisits ?? 0,
      visits: usage.visits ?? 0,
      visitActive: usage.visitActive === true,
      granted: granted.has(site.host),
      remaining: info.left,
      blockUntil: info.blocked,
      blockReason: info.blockReason,
      opensLabel: info.opensLabel,
      pool: info.pool,
      active: info.status === 'counting',
      status: info.status,
      totalMs: info.totalMs,
      onCurrentTab: info.onCurrentTab,
      intents: state.intents?.[site.host] ?? {},
      activity: todayLog.items,
    };
  });
  const activeView = views.find(v => v.onCurrentTab);
  if (activeTab?.id !== undefined) {
    await applyTabBadge(activeTab.id, activeTab.url, activeView?.status, activeView?.remaining, activeView?.blockUntil, now);
  }
  return views;
}

function invalidate() {
  generation++;
  engine.interrupt();
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'timefence-popup' || port.sender?.url !== chrome.runtime.getURL('popup.html')) return;
  popupPorts.set(port, -1);
  port.onMessage.addListener(msg => {
    if (msg && typeof msg.windowId === 'number') {
      popupPorts.set(port, msg.windowId);
      void enqueue(async () => {
        await wakeActiveTab(msg.windowId);
        await refreshActiveBadge();
      }).catch(() => undefined);
    }
  });
  port.onDisconnect.addListener(() => {
    popupPorts.delete(port);
    void enqueue(async () => {
      await flushUsage();
      await refreshActiveBadge();
    }).catch(() => undefined);
  });
});

async function reportView(msg: ReportMessage) {
  const now = Date.now();
  if (msg.type === 'clear-history') {
    if (msg.host !== undefined) {
      const host = hostname(msg.host);
      if (!host || host !== msg.host) throw Error('Invalid domain.');
      if (state.history) delete state.history[host];
    } else {
      state.history = {};
    }
    await persist();
  } else if (msg.type === 'group-save') {
    const allowed = new Set(state.sites.map(s => s.host));
    const clean = sanitizeGroup(msg.group, allowed);
    if (!clean) throw Error('Enter a group name and select at least one tracked site.');
    state.groups ??= [];
    const index = state.groups.findIndex(g => g.id === clean.id);
    if (index >= 0) state.groups[index] = clean;
    else state.groups.push(clean);
    invalidate();
    await persist();
    await refreshActiveBadge();
  } else if (msg.type === 'group-delete') {
    if (typeof msg.id !== 'string' || !msg.id) throw Error('Invalid group.');
    state.groups = (state.groups ?? []).filter(g => g.id !== msg.id);
    if (state.groupUsage) delete state.groupUsage[msg.id];
    invalidate();
    await persist();
    await refreshActiveBadge();
  } else if (msg.type === 'schedule-save') {
    const host = hostname(msg.host);
    if (!host || host !== msg.host) throw Error('Invalid domain.');
    const index = state.sites.findIndex(s => s.host === host);
    if (index < 0) throw Error('Site not found.');
    const clean = sanitizeSchedule(msg.schedule, 50);
    const nextSite = { ...state.sites[index] };
    if (clean) nextSite.schedule = clean;
    else delete nextSite.schedule;
    state.sites[index] = nextSite;
    invalidate();
    await persist();
    await refreshActiveBadge();
  }
  const resetDays: Record<string, number> = {};
  for (const site of state.sites) resetDays[site.host] = dayStart(now, site.reset);
  const groups = (state.groups ?? []).map(group => {
    const gu = reconcileGroup(group, state.groupUsage?.[group.id], now, groupBreakMinutes(group, state.sites));
    const { dailyMinutes, maxVisits } = groupEffectiveLimits(group, dayStart(now, group.reset));
    const rem = groupRemainingMs(group, gu, now);
    return {
      ...group,
      effectiveDailyMinutes: dailyMinutes,
      effectiveMaxVisits: maxVisits,
      todayActiveMs: gu.activeMs,
      todayVisits: gu.visits ?? 0,
      remainingMs: Number.isFinite(rem) ? rem : null,
    };
  });
  return {
    now,
    sites: state.sites.map(site => ({
      host: site.host,
      reset: site.reset,
      daily: site.daily,
      maxVisits: site.maxVisits ?? 0,
      pinned: site.pinned,
      schedule: site.schedule,
    })),
    groups,
    history: sanitizeHistoryMap(state.history, resetDays),
  };
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || sender.id !== chrome.runtime.id) return;
  const pageMessage = msg.type === 'pulse' || msg.type === 'observe' || msg.type === 'intent-log';
  const reportMessage = ['report', 'clear-history', 'group-save', 'group-delete', 'schedule-save'].includes(msg.type);
  const popupUrl = chrome.runtime.getURL('popup.html');
  const reportUrl = chrome.runtime.getURL('report.html');
  if (pageMessage) {
    if (sender.frameId !== 0 || sender.tab?.id === undefined) return;
  } else if (reportMessage) {
    if (sender.url !== popupUrl && sender.url !== reportUrl) return;
  } else if (sender.url !== popupUrl) {
    return;
  }
  const scopeMessage = ['scope', 'scope-mode', 'pick', 'unpick'].includes(msg.type);
  if (!pageMessage && !reportMessage && !scopeMessage && !['view', 'add', 'update', 'move', 'remove', 'clear-intents', 'clear-activity'].includes(msg.type)) return;
  if (!pageMessage && !reportMessage && msg.type !== 'view' && msg.type !== 'scope' && msg.type !== 'clear-intents' && msg.type !== 'clear-activity') invalidate();

  const ticket = generation;
  enqueue(async () => {
    if (msg.type === 'observe') {
      const site = eligible(sender.tab!.id!, sender.url);
      return site ? { media: site.method === 'media', intentReady: intentReadyFor(site), activity: site.activityLog === true } : false;
    }
    if (msg.type === 'intent-log') {
      const site = eligible(sender.tab!.id!, sender.url);
      if (!site || !intentBuckets.includes(msg.bucket as IntentBucket)) return false;
      const bucket = msg.bucket as IntentBucket;
      const today = dayStart(Date.now(), site.reset);
      state.intents ??= {};
      const counts = (state.intents[site.host] ??= {});
      counts[bucket] = (counts[bucket] ?? 0) + 1;
      state.history ??= {};
      state.history[site.host] = recordIntent(state.history[site.host], today, bucket, today);
      await Promise.all([persist(), intents.add(site.host)]);
      return true;
    }
    if (msg.type === 'pulse') {
      // An unrelated focus change can invalidate a sample without ending observation.
      if (ticket !== generation) return;
      return pulse(msg, sender, ticket);
    }
    if (reportMessage) return reportView(msg);
    return scopeMessage ? scopeView(msg) : popup(msg);
  }).then(
    value => reply({ value }),
    error => reply({ error: error instanceof Error ? error.message : 'Could not update TimeFence.' }),
  );
  return true;
});

chrome.tabs.onActivated.addListener(() => {
  invalidate();
  void enqueue(async () => {
    await flushUsage();
    await wakeActiveTab();
    await refreshActiveBadge();
  }).catch(() => undefined);
});
function dropTab(id: number) {
  invalidate();
  lastBadge.delete(id);
  const hasBlocked = Object.keys(blockedEpisodes).some(source => source.startsWith(`${id}:`));
  if (!state || picks.get(id) || intents.list().length || dirtyUsage || hasBlocked) {
    void enqueue(async () => {
      await flushUsage();
      await picks.remove(id);
      await pruneIntents();
      let changed = false;
      for (const source of Object.keys(blockedEpisodes)) {
        if (source.startsWith(`${id}:`)) {
          delete blockedEpisodes[source];
          changed = true;
        }
      }
      if (changed) await saveBlockedEpisodes();
    }).catch(console.error);
  }
}
chrome.tabs.onRemoved.addListener(dropTab);
chrome.tabs.onReplaced.addListener((_added, removed) => dropTab(removed));
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (tab.active && (change.status === 'loading' || change.discarded !== undefined)) invalidate();
  const changedDocument = change.status === 'loading' || change.status === 'complete';
  if (!change.url && !changedDocument) return;
  void enqueue(async () => {
    if (state.mode === 'tabs' && picks.get(id)) await reconcileTab(id, change.status === 'complete');
    if (change.url) await pruneIntents();
    if (tab.active) {
      if (change.status === 'loading' || change.url) await flushUsage();
      await refreshActiveBadge();
    }
  }).catch(console.error);
});
chrome.windows.onFocusChanged.addListener(windowId => {
  // Opening the toolbar popup on macOS shifts OS focus briefly; keep the timer live while the popup is open.
  if (windowId === chrome.windows.WINDOW_ID_NONE && popupPorts.size > 0) return;
  invalidate();
  void enqueue(async () => {
    await flushUsage();
    if (windowId !== chrome.windows.WINDOW_ID_NONE) await wakeActiveTab(windowId);
    await refreshActiveBadge();
  }).catch(() => undefined);
});
chrome.idle.onStateChanged.addListener(newState => {
  invalidate();
  void enqueue(async () => {
    await flushUsage();
    if (newState !== 'locked') await wakeActiveTab();
    await refreshActiveBadge();
  }).catch(() => undefined);
});
function refresh() {
  invalidate();
  void enqueue(() => syncScripts(true)).catch(console.error);
}
chrome.permissions.onAdded.addListener(refresh);
chrome.permissions.onRemoved.addListener(refresh);
chrome.runtime.onInstalled.addListener(refresh);
chrome.runtime.onStartup.addListener(refresh);
