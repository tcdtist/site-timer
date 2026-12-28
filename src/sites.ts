export type Limit = 'session' | 'daily' | 'both';
export type Method = 'interaction' | 'media' | 'focus';
export const intentBuckets = ['notifications', 'ai_news', 'posting', 'work', 'quick_check', 'custom', 'skip'] as const;
export type IntentBucket = (typeof intentBuckets)[number];
export type IntentCounts = Partial<Record<IntentBucket, number>>;
export const intentLabels: Record<IntentBucket, string> = {
  notifications: 'Notifications',
  ai_news: 'AI news',
  posting: 'Posting',
  work: 'Work',
  quick_check: 'Quick check',
  custom: 'Custom',
  skip: 'Skip',
};

export type Site = {
  host: string;
  pinned: boolean;
  limit: Limit;
  session: number;
  cooldown: number;
  daily: number;
  reset: number;
  method: Method;
  idle: number;
  intent: boolean;
  activityLog?: boolean;
};

export const minute = 60_000;
export const warningMs = 30_000;

export function newSite(host: string): Site {
  return {
    host, pinned: true, limit: host === 'youtube.com' ? 'daily' : 'session',
    session: 10, cooldown: 30, daily: 60, reset: 6,
    method: host === 'youtube.com' ? 'media' : 'interaction', idle: 90, intent: false, activityLog: false,
  };
}

export function hostname(text: string): string | undefined {
  try {
    const input = text.trim();
    const url = new URL(input.includes('://') ? input : 'https://' + input);
    const host = url.hostname.replace(/^www\./, '').replace(/\.$/, '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return;
    if (host === 'messenger.com' || host.endsWith('.messenger.com')) return;
    if (/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) return host;
  } catch { /* Invalid URL. */ }
}

export function origins(host: string) {
  return [`http://*.${host}/*`, `https://*.${host}/*`];
}

export function siteFor<T extends { host: string }>(sites: T[], host: string): T | undefined {
  return sites.reduce<T | undefined>((best, site) => {
    const matches = host === site.host || host.endsWith('.' + site.host);
    return matches && (!best || site.host.length > best.host.length) ? site : best;
  }, undefined);
}

export function settingsPatch(site: Site, patch: Partial<Site>): Site {
  const next = { ...site };
  for (const key of ['pinned', 'intent', 'activityLog'] as const) {
    if (typeof patch[key] === 'boolean') next[key] = patch[key];
  }
  const limits = ['session', 'daily', 'both'];
  const methods = ['interaction', 'media', 'focus'];
  if (patch.limit && limits.includes(patch.limit)) next.limit = patch.limit;
  if (patch.method && methods.includes(patch.method)) next.method = patch.method;
  for (const [key, min, max] of [
    ['session', 5, 240], ['cooldown', 5, 240], ['daily', 5, 480], ['reset', 0, 23], ['idle', 30, 180],
  ] as const) {
    const value = patch[key];
    if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) next[key] = value;
  }
  return next;
}
