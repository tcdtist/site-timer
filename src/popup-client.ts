import { hostname, origins, type BlockReason, type IntentCounts, type Site } from './sites.js';
import type { ActivityEntry } from './activity-log.js';
import type { SiteStatus } from './badge.js';

export type SiteView = Site & {
  remaining: number;
  blockUntil: number;
  blockReason?: BlockReason;
  opensLabel?: string;
  pool?: { name: string; remainingMs: number; dailyMs: number };
  visits: number;
  maxVisits: number;
  effectiveMaxVisits?: number;
  visitActive: boolean;
  granted: boolean;
  active: boolean;
  status: SiteStatus;
  totalMs: number;
  onCurrentTab: boolean;
  intents: IntentCounts;
  activity: ActivityEntry[];
};

export async function request<T = SiteView[]>(message: object): Promise<T> {
  const result = await chrome.runtime.sendMessage(message);
  if (!result || result.error) throw Error(result?.error ?? 'Could not connect to TimeFence.');
  return result.value;
}

export function grant(host: string) {
  return chrome.permissions.request({ origins: origins(host) });
}

export async function currentHost() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab?.url ? hostname(tab.url) : undefined;
}
