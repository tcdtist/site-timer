export type TrackingMode = 'sites' | 'tabs';
export type Pick = { id: number; host: string; site: string };

const sessionKey = 'timefenceTabs';

export function domain(url?: string): string | undefined {
  if (!url) return;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.hostname;
  } catch { /* A browser-internal URL is ineligible. */ }
}

export class TabScope {
  private entries = new Map<number, Pick>();

  async load() {
    const saved = (await chrome.storage.session.get(sessionKey))[sessionKey] as Pick[] | undefined;
    this.entries = new Map((saved ?? []).map(pick => [pick.id, pick]));
  }

  list() { return [...this.entries.values()]; }
  get(id: number) { return this.entries.get(id); }

  includes(id: number, host: string | undefined, site: string | undefined) {
    const pick = this.get(id);
    return !!pick && pick.host === host && pick.site === site;
  }

  async set(pick: Pick) {
    this.entries.set(pick.id, pick);
    await this.save();
  }

  async remove(id: number) {
    if (this.entries.delete(id)) await this.save();
  }

  async clear() {
    this.entries.clear();
    await this.save();
  }

  private save() {
    return chrome.storage.session.set({ [sessionKey]: this.list() });
  }
}
