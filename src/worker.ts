import { Engine, blockUntil, maxGap, reconcile, remaining, type Pulse, type Usage } from './engine.js';
import { hostname, newSite, origins, settingsPatch, siteFor, warningMs, type Site } from './sites.js';

type State = { sites: Site[]; usage: Record<string, Usage> };
type PopupMessage = { type: 'view' } | { type: 'add' | 'remove'; host: string } |
  { type: 'update'; host: string; patch: Partial<Site> } | { type: 'move'; host: string; target: string };

const storageKey = 'timefence';
const engine = new Engine();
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
  const permitted = await Promise.all(state.sites.map(async ({ host }) =>
    await chrome.permissions.contains({ origins: origins(host) }) ? host : undefined));
  granted = new Set(permitted.filter((host): host is string => !!host));
  const matches = [...granted].flatMap(origins).sort();
  const [registered] = await chrome.scripting.getRegisteredContentScripts({ ids: [scriptId] });
  const script = { id: scriptId, matches, js: ['content.js'], runAt: 'document_start' as const };
  if (registered && !matches.length) await chrome.scripting.unregisterContentScripts({ ids: [scriptId] });
  else if (registered && JSON.stringify([...registered.matches ?? []].sort()) !== JSON.stringify(matches)) {
    await chrome.scripting.updateContentScripts([script]);
  } else if (!registered && matches.length) await chrome.scripting.registerContentScripts([script]);

  if (!inject) return;
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map(async tab => {
    if (tab.id === undefined || tab.discarded) return;
    const host = hostFrom(tab.url);
    const site = host && siteFor(state.sites, host);
    if (!site || !granted.has(site.host)) {
      await chrome.tabs.sendMessage(tab.id, { type: 'stop' }).catch(() => undefined);
      return;
    }
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] }).catch(() => undefined);
    await chrome.tabs.sendMessage(tab.id, { type: 'refresh' }).catch(() => undefined);
  }));
}

const disabled = { enabled: false, blockUntil: 0, warningSeconds: 0, intent: false, facebook: false };

async function pulse(msg: Pulse, sender: chrome.runtime.MessageSender, ticket: number) {
  const tabId = sender.tab?.id;
  const host = hostFrom(sender.url);
  const site = host && siteFor(state.sites, host);
  if (tabId === undefined || sender.frameId !== 0 || !site || !granted.has(site.host)) return disabled;
  const now = Date.now();
  if (!Number.isSafeInteger(msg.seq) || !Number.isSafeInteger(msg.at) ||
      msg.at > now || now - msg.at > maxGap) return;
  const [tab, win, idle] = await Promise.all([
    chrome.tabs.get(tabId), chrome.windows.get(sender.tab!.windowId), chrome.idle.queryState(60),
  ]);
  if (hostFrom(tab.url) !== host || tab.windowId !== win.id) return;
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
    enabled: true, blockUntil: blocked,
    warningSeconds: !msg.exempt && !blocked && left <= warningMs ? Math.ceil(left / 1000) : 0,
    intent: site.intent, facebook: host === 'facebook.com' || host.endsWith('.facebook.com'),
  };
}

async function popup(msg: PopupMessage) {
  const now = Date.now();
  if (msg.type !== 'view') {
    const host = hostname(msg.host);
    if (!host || host !== msg.host) throw Error('Tên miền không hợp lệ.');
    const index = state.sites.findIndex(site => site.host === host);
    const site = state.sites[index];
    if (msg.type === 'add') {
      if (!(await chrome.permissions.contains({ origins: origins(host) }))) throw Error('Chưa cấp quyền.');
      if (site) site.pinned = true;
      else state.sites.push(newSite(host));
    } else if (!site) {
      throw Error('Không tìm thấy trang.');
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
      await chrome.permissions.remove({ origins: origins(host) });
    }
    await persist();
    await syncScripts(true);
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
  const fromPopup = sender.url === chrome.runtime.getURL('popup.html');
  if (!msg || (!fromPopup && msg.type !== 'pulse')) return;
  if (!['view', 'add', 'update', 'move', 'remove', 'pulse'].includes(msg.type)) return;
  if (fromPopup && msg.type !== 'view') invalidate();
  const ticket = generation;
  enqueue(async () => msg.type === 'pulse' ? pulse(msg, sender, ticket) : popup(msg)).then(
    value => reply({ value }),
    error => reply({ error: error instanceof Error ? error.message : 'Không thể cập nhật TimeFence.' }),
  );
  return true;
});

chrome.tabs.onActivated.addListener(invalidate);
chrome.tabs.onRemoved.addListener(invalidate);
chrome.tabs.onReplaced.addListener(invalidate);
chrome.tabs.onUpdated.addListener((_id, change, tab) => {
  if (tab.active && (change.status === 'loading' || change.discarded !== undefined)) invalidate();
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
