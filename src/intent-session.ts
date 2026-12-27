const sessionKey = 'timefenceIntentReady';

type SessionStore = Pick<chrome.storage.StorageArea, 'get' | 'set'>;

/**
 * Tracks which site hosts already passed the "Ask purpose when opening" prompt
 * in the current browser session. Stored only as hostnames in session storage
 * (no URLs, paths, titles, or custom text) so same-tab navigations, reloads,
 * and profile links opened in new tabs do not re-prompt during an active visit.
 */
export class IntentSession {
  private hosts = new Set<string>();

  constructor(private readonly store: () => SessionStore = () => chrome.storage.session) {}

  async load() {
    const saved = (await this.store().get(sessionKey))[sessionKey];
    this.hosts = new Set(Array.isArray(saved) ? saved.filter((h): h is string => typeof h === 'string') : []);
  }

  has(host: string) {
    return this.hosts.has(host);
  }

  list() {
    return [...this.hosts];
  }

  async add(host: string) {
    if (this.hosts.has(host)) return;
    this.hosts.add(host);
    await this.save();
  }

  async remove(host: string) {
    if (this.hosts.delete(host)) await this.save();
  }

  async clear() {
    if (!this.hosts.size) return;
    this.hosts.clear();
    await this.save();
  }

  private save() {
    return this.store().set({ [sessionKey]: this.list() });
  }
}
