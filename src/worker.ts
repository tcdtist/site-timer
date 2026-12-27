import { Engine, blockUntil, maxGap, reconcile, remaining, type Pulse, type Usage } from './engine.js';
import { hostname, newSite, origins, settingsPatch, siteFor, warningMs, type Site } from './sites.js';

import { domain, TabScope, type TrackingMode } from './tab-scope.js';

type State = { sites: Site[]; usage: Record<string, Usage>; mode?: TrackingMode };
type ScopeMessage = { type: 'scope' } | { type: 'scope-mode'; mode: TrackingMode } |
  { type: 'pick' | 'unpick'; id: number };
type PopupMessage = { type: 'view' } | { type: 'add' | 'remove'; host: string } |
  { type: 'update'; host: string; patch: Partial<Site> } | { type: 'move'; host: string; target: string };

const storageKey = 'timefence';
const engine = new Engine();
const picks = new TabScope();
let state: State;
let granted = new Set<string>();
let queue: Promise<unknown> = Promise.resolve();
let generation = 0;

function persist() {
  return chrome.storage.local.set({ [storageKey]: state });
}

function enqueue<T>(job: () => Promise<T>) {
  const result = queue.then(async () => {
    if (!state) {
      await picks.load();
      await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      const data = (await chrome.storage.local.get(storageKey))[storageKey] as State | undefined;
      state = data ?? { sites: ['facebook.com', 'youtube.com'].map(newSite), usage: {} };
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

async function syncScripts(inject: boolean) {
  const previousOrigins = [...granted].flatMap(origins);
  const permitted = await Promise.all(state.sites.map(async ({ host }) =>
    await chrome.permissions.contains({ origins: origins(host) }) ? host : undefined));
  granted = new Set(permitted.filter((host): host is string => !!host));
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
    return;
  }
  const urls = [...new Set([...previousOrigins, ...matches])];
  if (!urls.length) return;
  const tabs = await chrome.tabs.query({ url: urls });
  await Promise.all(tabs.map(async tab => {
    if (tab.id === undefined) return;
    if (eligible(tab.id, tab.url) && !tab.discarded) await injectTab(tab.id);
    else await stopTab(tab.id);
  }));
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
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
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
      await syncScripts(true);
      if (msg.mode === 'tabs') {
        const urls = [...granted].flatMap(origins);
        const open = urls.length ? await chrome.tabs.query({ url: urls }) : [];
        const ids = new Set([...previous.map(pick => pick.id), ...open.flatMap(t => t.id === undefined ? [] : [t.id])]);
        await Promise.all([...ids].map(stopTab));
      }
    }
  } else if (msg.type === 'pick') {
    if (state.mode !== 'tabs' || !canPick || tab.id !== msg.id) {
      throw Error('Open a tab on an authorized site and try again.');
    }
    await picks.set({ id: msg.id, host, site: site.host });
    await injectTab(msg.id);
  } else if (msg.type === 'unpick') {
    if (!picks.get(msg.id)) throw Error('This tab is no longer selected.');
    await picks.remove(msg.id);
    await stopTab(msg.id);
  }
  return {
    mode: state.mode ?? 'sites',
    picks: picks.list().map(({ id, host }) => ({ id, host })),
    current: canPick ? { id: tab.id!, host } : undefined,
  };
}

const disabled = { enabled: false, blockUntil: 0, warningSeconds: 0, intent: false, facebook: false };

async function pulse(msg: Pulse, sender: chrome.runtime.MessageSender, ticket: number) {
  const tabId = sender.tab?.id;
  const host = domain(sender.url);
  if (tabId === undefined || sender.frameId !== 0) return disabled;
  const site = eligible(tabId, sender.url);
  if (!site) return disabled;
  const now = Date.now();
  if (!Number.isSafeInteger(msg.seq) || !Number.isSafeInteger(msg.at) ||
      msg.at > now || now - msg.at > maxGap) return;
  const [tab, win, idle] = await Promise.all([
    chrome.tabs.get(tabId), chrome.windows.get(sender.tab!.windowId), chrome.idle.queryState(60),
  ]);
  if (ticket !== generation || domain(tab.pendingUrl ?? tab.url) !== domain(sender.url) ||
      !eligible(tabId, tab.url) || tab.windowId !== win.id) return;
  let usage = state.usage[site.host];
  if (tab.active && !tab.discarded && win.focused && idle !== 'locked' && ticket === generation) {
    const before = JSON.stringify(usage);
    usage = engine.sample(site, {
      ...msg, source: `${tabId}:${sender.documentId ?? ''}`, host: site.host,
      lastInput: Number.isSafeInteger(msg.lastInput) && msg.lastInput <= msg.at ? msg.lastInput : 0,
      visible: msg.visible === true, playing: msg.playing === true,
      exempt: msg.exempt === true, intentReady: msg.intentReady === true,
    }, usage);
    if (before !== JSON.stringify(usage)) {
      state.usage[site.host] = usage;
      await persist();
    }
  }

  usage = reconcile(site, usage && { ...usage }, now);
  const blocked = msg.exempt ? 0 : blockUntil(site, usage, now);
  const left = remaining(site, usage);
  return {
    enabled: true, media: site.method === 'media', blockUntil: blocked,
    warningSeconds: !msg.exempt && !blocked && left <= warningMs ? Math.ceil(left / 1000) : 0,
    intent: site.intent, facebook: host === 'facebook.com' || !!host?.endsWith('.facebook.com'),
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
    }
    await persist();
    if (msg.type === 'add' || msg.type === 'remove') await syncScripts(true);
  }
  return state.sites.map(site => {
    const usage = reconcile(site, state.usage[site.host] && { ...state.usage[site.host] }, now);
    return {
      ...site, granted: granted.has(site.host), remaining: remaining(site, usage),
      blockUntil: blockUntil(site, usage, now), active: engine.active(site.host),
    };
  });
}

function invalidate() {
  generation++;
  engine.interrupt();
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || sender.id !== chrome.runtime.id) return;
  const pageMessage = msg.type === 'pulse' || msg.type === 'observe';
  if (pageMessage ? sender.frameId !== 0 || sender.tab?.id === undefined
    : sender.url !== chrome.runtime.getURL('popup.html')) return;
  const scopeMessage = ['scope', 'scope-mode', 'pick', 'unpick'].includes(msg.type);
  if (!pageMessage && !scopeMessage && !['view', 'add', 'update', 'move', 'remove'].includes(msg.type)) return;
  if (!pageMessage && msg.type !== 'view' && msg.type !== 'scope') invalidate();

  const ticket = generation;
  enqueue(async () => {
    if (msg.type === 'observe') {
      const site = eligible(sender.tab!.id!, sender.url);
      return site ? { media: site.method === 'media' } : false;
    }
    if (msg.type === 'pulse') {
      // An unrelated focus change can invalidate a sample without ending observation.
      if (ticket !== generation) return;
      return pulse(msg, sender, ticket);
    }
    return scopeMessage ? scopeView(msg) : popup(msg);
  }).then(
    value => reply({ value }),
    error => reply({ error: error instanceof Error ? error.message : 'Could not update TimeFence.' }),
  );
  return true;
});

chrome.tabs.onActivated.addListener(invalidate);
function dropTab(id: number) {
  invalidate();
  if (!state || picks.get(id)) void enqueue(() => picks.remove(id)).catch(console.error);
}
chrome.tabs.onRemoved.addListener(dropTab);
chrome.tabs.onReplaced.addListener((_added, removed) => dropTab(removed));
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (tab.active && (change.status === 'loading' || change.discarded !== undefined)) invalidate();
  const changedDocument = change.status === 'loading' || change.status === 'complete';
  if (!change.url && !changedDocument) return;
  if (state && (state.mode !== 'tabs' || !picks.get(id))) return;
  void enqueue(async () => {
    if (state.mode === 'tabs' && picks.get(id)) await reconcileTab(id, change.status === 'complete');
  }).catch(console.error);
});
chrome.windows.onFocusChanged.addListener(invalidate);
chrome.idle.onStateChanged.addListener(invalidate);
function refresh() {
  invalidate();
  void enqueue(() => syncScripts(true)).catch(console.error);
}
chrome.permissions.onAdded.addListener(refresh);
chrome.permissions.onRemoved.addListener(refresh);
chrome.runtime.onInstalled.addListener(refresh);
chrome.runtime.onStartup.addListener(refresh);
