import { hostname, origins, type Site } from './sites.js';

export type SiteView = Site & {
  remaining: number; blockUntil: number; granted: boolean; active: boolean;
};

export async function request<T = SiteView[]>(message: object): Promise<T> {
  const result = await chrome.runtime.sendMessage(message);
  if (!result || result.error) throw Error(result?.error ?? 'Không thể kết nối với TimeFence.');
  return result.value;
}

export function grant(host: string) {
  return chrome.permissions.request({ origins: origins(host) });
}

export async function currentHost() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.url ? hostname(tab.url) : undefined;
}
