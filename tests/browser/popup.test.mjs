import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const dist = resolve('dist');
const screenshots = resolve('.local/screenshots');
const manifest = JSON.parse(await readFile(join(dist, 'manifest.json'), 'utf8'));
const channels = (process.env.BROWSER_CHANNELS || 'chromium').split(',');
const host = 'facebook.com';
const fixtures = Array.from({ length: 13 }, (_, i) => `long-site-name-${i}.example.test`);
const fixtureOrigins = names => names.flatMap(name => [`http://*.${name}/*`, `https://*.${name}/*`]);
await mkdir(screenshots, { recursive: true });

async function open(profile, path, channel) {
  const context = await chromium.launchPersistentContext(profile, {
    channel, headless: true, ignoreDefaultArgs: ['--disable-extensions'],
    args: [`--disable-extensions-except=${path}`, `--load-extension=${path}`, '--enable-unsafe-extension-debugging'],
  });
  try {
    const popup = context.pages()[0];
    const worker = context.serviceWorkers().find(w => w.url().endsWith('/worker.js')) ??
      await context.waitForEvent('serviceworker', { predicate: w => w.url().endsWith('/worker.js'), timeout: 10_000 });
    await popup.goto(new URL('popup.html', worker.url()).href);
    await popup.getByRole('tab', { name: 'Facebook' }).waitFor();
    return { context, popup, worker };
  } catch (error) { await context.close(); throw error; }
}

for (const channel of channels) {
  test(`Unmodified TimeFence loads with no host access in ${channel}`, { timeout: 60_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'timefence-production-'));
    let context;
    try {
      const run = await open(join(root, 'profile'), dist, channel);
      ({ context } = run);
      const { popup, worker } = run;
      assert.equal(manifest.host_permissions, undefined);
      assert.deepEqual(await worker.evaluate(async () => (await chrome.permissions.getAll()).origins), []);
      assert.equal(await popup.locator('#timer').textContent(), '—');
      assert.equal(await popup.locator('#enable').isVisible(), true);
      for (const [width, scheme] of [[344, 'light'], [320, 'dark']]) {
        await popup.setViewportSize({ width, height: 600 });
        await popup.emulateMedia({ colorScheme: scheme });
        const assertFits = async () => {
          const layout = await popup.evaluate(() => ({
            width: document.scrollingElement.scrollWidth,
            height: document.scrollingElement.scrollHeight,
            bodyWidth: document.body.getBoundingClientRect().width,
            footer: document.querySelector('.footer').getBoundingClientRect().bottom,
          }));
          assert.ok(layout.width <= width && layout.height <= 600, JSON.stringify(layout));
          assert.ok(layout.bodyWidth === width && layout.footer <= 600, JSON.stringify(layout));
        };
        await assertFits();
        await popup.getByRole('tab', { name: 'Facebook' }).press('ArrowRight');
        await popup.getByRole('tab', { name: 'YouTube', selected: true }).waitFor();
        await assertFits();
        await popup.getByRole('tab', { name: 'YouTube' }).press('ArrowRight');
        await popup.getByRole('tab', { name: 'X', selected: true }).waitFor();
        await assertFits();
        await popup.getByRole('tab', { name: 'X' }).press('ArrowRight');
        await popup.getByRole('tab', { name: 'Facebook', selected: true }).waitFor();
      }
      const tabOrder = await popup.getByRole('tab').allTextContents();
      assert.deepEqual(tabOrder.map(t => t.replace(/^[fX]/, '').trim() || t.trim()).length, 3);
      assert.deepEqual(
        await popup.locator('.site-tab').evaluateAll(els => els.map(el => el.getAttribute('title'))),
        ['facebook.com', 'youtube.com', 'x.com'],
      );
      assert.equal(await popup.locator('#limit-details').evaluate(el => el.open), false);
      assert.equal(await popup.locator('#limit-summary-value').textContent(), '10m · 15m/day · 3 visits');
      assert.equal(await popup.locator('#visit-summary').textContent(), '0 of 3 visits today');
      await popup.locator('#limit-details > summary').press('Enter');
      await popup.getByRole('button', { name: 'Both', pressed: true }).waitFor();
      assert.equal(await popup.locator('#limit-rows .setting-row').count(), 5);
      await popup.getByRole('button', { name: 'Increase Daily visit cap' }).press('Enter');
      await popup.waitForFunction(() => document.querySelector('#limit-summary-value')?.textContent === '10m · 15m/day · 4 visits');
      await popup.getByRole('button', { name: 'Decrease Daily visit cap' }).press('Enter');
      await popup.waitForFunction(() => document.querySelector('#limit-summary-value')?.textContent === '10m · 15m/day · 3 visits');
      await popup.locator('#advanced > summary').press('Enter');
      assert.equal(await popup.locator('#intent').evaluate(el => el.getBoundingClientRect().width), 14);
      await popup.locator('#intent').press('Space');
      await popup.waitForFunction(() => document.querySelector('#intent').checked);

      assert.equal(await worker.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length), 0);
      const warnings = [];
      popup.on('console', msg => { if (msg.type() === 'warning' || msg.type() === 'error') warnings.push(msg.text()); });

      await popup.getByRole('button', { name: 'Add site' }).click();
      for (const bad of ['not-a-domain', 'messenger.com', 'https://user:pass@example.com']) {
        await popup.getByLabel('Domain', { exact: true }).fill(bad);
        await popup.getByRole('button', { name: 'Add', exact: true }).click();
        assert.match(await popup.locator('#dialog-error').textContent(), /valid/i);
      }

      // Clicking Grant access on the unmodified manifest must not reject with a manifest pattern mismatch.
      await popup.getByRole('button', { name: 'Close' }).click();
      await popup.getByRole('button', { name: 'Grant access' }).click();
      await popup.waitForTimeout(800);
      assert.equal(await popup.locator('#popup-error').textContent(), '');
      assert.deepEqual(warnings, []);

      // Reload popup to clear the pending native prompt, then verify valid Add site submits cleanly too.
      await popup.reload();
      await popup.getByRole('tab', { name: 'Facebook' }).waitFor();
      await popup.getByRole('button', { name: 'Add site' }).click();
      await popup.getByLabel('Domain', { exact: true }).fill('example.com');
      await popup.getByRole('button', { name: 'Add', exact: true }).click();
      await popup.waitForTimeout(800);
      assert.equal(await popup.locator('#dialog-error').textContent(), '');
      assert.deepEqual(warnings, []);
    } finally {
      await context?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test(`Only selected tab IDs receive TimeFence observers in ${channel}`, { timeout: 60_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'timefence-tab-scope-'));
    const path = join(root, 'fixture-extension');
    const profile = join(root, 'profile');
    let context;
    try {
      await cp(dist, path, { recursive: true });
      await writeFile(join(path, 'manifest.json'), JSON.stringify({
        ...manifest, host_permissions: fixtureOrigins([host, 'youtube.com']),
      }));
      let run = await open(profile, path, channel);
      ({ context } = run);
      let { popup, worker } = run;
      const send = (type, params) => popup.evaluate(async ({ type, params }) => {
        const result = await chrome.runtime.sendMessage({ type, ...params });
        if (result.error) throw Error(result.error);
        return result.value;
      }, { type, params });
      await popup.locator('#advanced > summary').click();
      await popup.locator('#tracking-mode').selectOption('tabs');
      await popup.locator('#picked-summary').waitFor();
      assert.deepEqual(await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts()), []);
      await worker.evaluate(() => {
        globalThis.observations = [];
        chrome.runtime.onMessage.addListener((message, sender) => {
          if (['observe', 'pulse'].includes(message.type)) {
            globalThis.observations.push([sender.tab.id, message.type]);
          }
        });
      });
      await context.route(/^https:\/\/(www\.)?(facebook\.com|youtube\.com|example\.com)\//, route =>
        route.fulfill({ contentType: 'text/html', body: '<main>Fixture page</main>' }));
      const visit = async url => {
        const tab = await context.newPage();
        await tab.goto(url);
        return tab;
      };
      const pick = async tab => {
        await tab.bringToFront();
        const { current } = await send('scope');
        assert.ok(current);
        await send('pick', { id: current.id });
        return current.id;
      };
      const fb = await visit('https://www.facebook.com/chosen');
      const fbId = await pick(fb);
      const yt = await visit('https://www.youtube.com/chosen');
      const ytId = await pick(yt);
      const extraFb = await visit('https://www.facebook.com/out-of-scope');
      const outFbId = (await send('scope')).current.id;
      await visit('https://www.youtube.com/out-of-scope');
      const outYtId = (await send('scope')).current.id;
      await visit('https://example.com/out-of-scope');
      assert.equal((await send('scope')).current, undefined);
      const wait = async predicate => {
        for (let i = 0; i < 60; i++) {
          if (await predicate()) return;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert.fail('Timed out waiting for tab scope');
      };
      const messages = () => worker.evaluate(() => globalThis.observations);
      await wait(async () => {
        const observed = await messages();
        return [fbId, ytId].every(id => ['observe', 'pulse'].every(kind =>
          observed.some(([tab, type]) => tab === id && type === kind)));
      });
      const observed = await messages();
      assert.deepEqual([...new Set(observed.map(([id]) => id))].sort(), [fbId, ytId].sort());
      assert.equal(observed.some(([id]) => [outFbId, outYtId].includes(id)), false);
      assert.deepEqual((await send('scope')).picks.map(pick => pick.id).sort(), [fbId, ytId].sort());
      const scopeUsage = await worker.evaluate(async () => (await chrome.storage.local.get('timefence')).timefence?.usage ?? {});
      assert.equal(scopeUsage['facebook.com']?.visits ?? 0, 0);
      assert.equal(scopeUsage['youtube.com']?.visits ?? 0, 0);

      await send('unpick', { id: ytId });
      await yt.bringToFront();
      await yt.reload();
      await fb.goto('https://example.com/changed-domain');
      await wait(async () => (await send('scope')).picks.length === 0);
      await fb.goto('https://www.facebook.com/returned');
      assert.equal((await send('scope')).picks.length, 0);
      const closed = await visit('https://www.facebook.com/closed');
      await pick(closed);
      await closed.close();
      await wait(async () => (await send('scope')).picks.length === 0);
      await pick(extraFb);
      await context.close();
      context = undefined;
      run = await open(profile, path, channel);
      ({ context, popup, worker } = run);
      const scope = await send('scope');
      assert.equal(scope.mode, 'tabs');
      assert.deepEqual(scope.picks, []);
      assert.deepEqual(await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts()), []);
    } finally {
      await context?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test(`Unpacked worker, popup, checkpoints and blocking in ${channel}`, { timeout: 100_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'timefence-runtime-'));
    const path = join(root, 'fixture-extension');
    const profile = join(root, 'profile');
    let context;
    try {
      // CI cannot accept the browser-owned prompt. Grant fixture hosts in this copy
      // only. All runtime JavaScript comes from the real build.
      await cp(dist, path, { recursive: true });
      const hosts = [host, 'youtube.com', ...fixtures];
      await writeFile(join(path, 'manifest.json'), JSON.stringify({
        ...manifest, host_permissions: fixtureOrigins(hosts),
      }));
      let run = await open(profile, path, channel);
      ({ context } = run);
      let { popup, worker } = run;
      const errors = [];
      popup.on('pageerror', error => errors.push(error.message));
      const popupHttp = [];
      popup.on('request', request => { if (/^https?:/.test(request.url())) popupHttp.push(request.url()); });
      const fb = popup.getByRole('tab', { name: 'Facebook' });
      const yt = popup.getByRole('tab', { name: 'YouTube' });
      const xTab = popup.getByRole('tab', { name: 'X', exact: true });
      await fb.focus();
      await popup.keyboard.press('ArrowRight');
      assert.equal(await yt.getAttribute('aria-selected'), 'true');
      assert.equal(await popup.locator('#timer').textContent(), '30:00');
      await popup.keyboard.press('ArrowRight');
      assert.equal(await xTab.getAttribute('aria-selected'), 'true');
      assert.equal(await popup.locator('#limit-summary-value').textContent(), '10m · 15m/day · 2 visits');
      await fb.click();
      await popup.locator('#limit-details > summary').click();
      await popup.getByRole('button', { name: 'Decrease Session limit' }).click();
      await popup.waitForFunction(() => document.querySelector('#timer')?.textContent === '05:00');
      await popup.locator('#advanced > summary').click();
      await popup.locator('#method-select').selectOption('focus');
      await popup.waitForFunction(() => document.querySelector('#idle-row').hidden);
      for (const name of fixtures) {
        await popup.getByRole('button', { name: 'Add site' }).click();
        await popup.getByLabel('Domain', { exact: true }).fill(name);
        await popup.getByRole('button', { name: 'Add', exact: true }).click();
        await popup.getByRole('tab', { name }).waitFor();
      }
      assert.equal(await popup.getByRole('tab').count(), 16);
      await popup.getByRole('tab', { name: fixtures.at(-1) }).press('Alt+ArrowLeft');
      await popup.waitForFunction(name => document.querySelectorAll('.site-tab')[14].title === name, fixtures.at(-1));
      assert.ok(await popup.locator('#site-tabs').evaluate(el => el.scrollWidth > el.clientWidth));
      await popup.setViewportSize({ width: 320, height: 600 });
      await popup.emulateMedia({ colorScheme: 'dark' });
      await popup.locator('.shell').screenshot({ path: join(screenshots, `${channel}-timefence-narrow.png`) });
      assert.ok(await popup.locator('body').evaluate(el => el.scrollWidth <= innerWidth + 1));
      assert.ok(await popup.getByRole('button', { name: 'Add site' }).isVisible());
      assert.deepEqual(popupHttp, []);
      assert.deepEqual(errors, []);

      await context.close();
      context = undefined;
      run = await open(profile, path, channel);
      ({ context, popup, worker } = run);
      assert.equal(await popup.locator('#timer').textContent(), '05:00');
      assert.equal(await popup.locator('#method-select').inputValue(), 'focus');
      assert.equal(await popup.locator('.site-tab').nth(14).getAttribute('title'), fixtures.at(-1));

      // Inspect real worker storage. Keep the fixture page local with request routing.
      const tab = await context.newPage();
      await tab.route('https://www.facebook.com/**', route => route.fulfill({
        contentType: 'text/html',
        body: '<title>Private fixture title</title><textarea aria-label="Draft"></textarea>',
      }));
      await tab.goto('https://www.facebook.com/private-draft-path');
      await tab.bringToFront();
      await tab.getByRole('textbox', { name: 'Draft' }).fill('Private draft contents');
      const poll = async (predicate, timeout = 12_000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise(ok => setTimeout(ok, 150));
        }
        assert.fail('Timed out waiting for extension runtime state');
      };
      const usage = () => worker.evaluate(async () => (await chrome.storage.local.get('timefence')).timefence);
      await poll(async () => (await usage()).usage['facebook.com']?.session > 0);
      const media = await context.newPage();
      await media.route('https://www.youtube.com/**', route => route.fulfill({
        contentType: 'text/html', body: `<canvas width="64" height="64"></canvas>
          <video muted playsinline></video><button>Start video</button>
          <script>
            const canvas = document.querySelector('canvas');
            const video = document.querySelector('video');
            const draw = canvas.getContext('2d');
            let frame = 0;
            document.querySelector('button').onclick = async () => {
              setInterval(() => {
                draw.fillStyle = ++frame % 2 ? '#fff' : '#000';
                draw.fillRect(0, 0, 64, 64);
              }, 50);
              video.srcObject = canvas.captureStream(20);
              await video.play();
            };
          </script>`,
      }));
      await media.goto('https://www.youtube.com/watch?v=local-fixture');
      await media.bringToFront();
      await media.getByRole('button', { name: 'Start video' }).click();
      await poll(async () => (await usage()).usage['youtube.com']?.daily >= 500);
      await media.locator('video').evaluate(video => video.pause());
      await new Promise(ok => setTimeout(ok, 1_100));
      const paused = (await usage()).usage['youtube.com'].daily;
      await new Promise(ok => setTimeout(ok, 1_200));
      assert.equal((await usage()).usage['youtube.com'].daily, paused);
      await media.locator('video').evaluate(video => video.play());
      await tab.bringToFront();
      await new Promise(ok => setTimeout(ok, 2_200));
      assert.equal((await usage()).usage['youtube.com'].daily, paused);
      await media.close();
      const snapshot = JSON.stringify(await usage());
      assert.doesNotMatch(snapshot, /Private|private-draft-path/);

      // Seed a nearly used budget, then reload the worker and let actual heartbeats
      // cross the boundary. This avoids a five-minute wait on CI.
      await worker.evaluate(async () => {
        const { timefence } = await chrome.storage.local.get('timefence');
        timefence.usage['facebook.com'].session = 299_000;
        await chrome.storage.local.set({ timefence });
      });
      await context.close();
      context = undefined;
      run = await open(profile, path, channel);
      ({ context, worker } = run);
      const page = await context.newPage();
      await page.route('https://www.facebook.com/**', route => route.fulfill({
        contentType: 'text/html', body: '<textarea aria-label="Draft"></textarea>',
      }));
      await page.goto('https://www.facebook.com/feed');
      await page.bringToFront();
      await page.getByRole('textbox', { name: 'Draft' }).fill('Unsaved text');
      await poll(async () => (await usage()).usage['facebook.com']?.cooldownUntil > Date.now());
      assert.equal(await page.locator('textarea').inputValue(), 'Unsaved text');
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'DIV');
      await page.goto('https://www.facebook.com/messages/t/example');
      await page.getByRole('textbox', { name: 'Draft' }).fill('Messages still available');
      assert.ok((await usage()).usage['facebook.com'].cooldownUntil > Date.now());
    } finally {
      await context?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test(`Apex matching, All sites lifecycle, and current-tab helper in ${channel}`, { timeout: 60_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'timefence-lifecycle-'));
    const path = join(root, 'fixture-extension');
    const profile = join(root, 'profile');
    let context;
    try {
      await cp(dist, path, { recursive: true });
      const patterns = fixtureOrigins([host, 'youtube.com']);
      await writeFile(join(path, 'manifest.json'), JSON.stringify({
        ...manifest, host_permissions: patterns,
      }));
      const run = await open(profile, path, channel);
      ({ context } = run);
      const { popup, worker } = run;

      // Explicit http/https wildcard patterns must match apex and subdomains.
      await context.route(/^https?:\/\/([a-z0-9-]+\.)?facebook\.com\//, route =>
        route.fulfill({ contentType: 'text/html', body: '<main>Apex fixture</main>' }));
      const urls = ['https://facebook.com/', 'https://www.facebook.com/', 'https://m.facebook.com/'];
      for (const url of urls) {
        const t = await context.newPage();
        await t.goto(url);
      }
      const matched = await worker.evaluate(async p => (await chrome.tabs.query({ url: p })).map(t => t.url).sort(), patterns);
      assert.deepEqual(matched, urls.sort());

      // Keyboard Home/End and Pause-after visibility across counting methods.
      const fb = popup.getByRole('tab', { name: 'Facebook' });
      const xTab = popup.getByRole('tab', { name: 'X', exact: true });
      const yt = popup.getByRole('tab', { name: 'YouTube' });
      await fb.focus();
      await popup.keyboard.press('End');
      assert.equal(await xTab.getAttribute('aria-selected'), 'true');
      await popup.keyboard.press('Home');
      assert.equal(await fb.getAttribute('aria-selected'), 'true');
      await popup.locator('#advanced > summary').click();
      assert.equal(await popup.locator('#idle-row').isHidden(), false);
      await popup.locator('#method-select').selectOption('media');
      await popup.waitForFunction(() => document.querySelector('#idle-row').hidden);
      await popup.locator('#method-select').selectOption('focus');
      await popup.waitForFunction(() => document.querySelector('#idle-row').hidden);
      await popup.locator('#method-select').selectOption('interaction');
      await popup.waitForFunction(() => !document.querySelector('#idle-row').hidden);

      // Unpin hides tab without removing limit; All sites can restore and remove.
      await yt.click();
      await popup.getByRole('button', { name: 'Unpin' }).click();
      await popup.waitForFunction(() => document.querySelectorAll('.site-tab').length === 2);
      await popup.getByRole('button', { name: 'All sites' }).click();
      await popup.getByRole('button', { name: 'Pin youtube.com' }).click();
      await popup.waitForFunction(() => document.querySelectorAll('.site-tab').length === 3);

      // Remove YouTube and X via confirmation dialog.
      popup.once('dialog', d => d.accept());
      await popup.getByRole('button', { name: 'All sites' }).click();
      await popup.getByRole('button', { name: 'Remove youtube.com' }).click();
      await popup.waitForFunction(() => !document.querySelector('#all-sites')?.textContent?.includes('youtube.com'));
      popup.once('dialog', d => d.accept());
      await popup.getByRole('button', { name: 'Remove x.com' }).click();
      await popup.waitForFunction(() => !document.querySelector('#all-sites')?.textContent?.includes('x.com'));
      await popup.getByRole('button', { name: 'Close' }).click();
      assert.equal(await popup.getByRole('tab').count(), 1);
      const saved = await worker.evaluate(async () => (await chrome.storage.local.get('timefence')).timefence);
      assert.deepEqual(saved.sites.map(site => site.host), [host]);
      const scripts = await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts({ ids: ['timefence-sites'] }));
      assert.deepEqual([...(scripts[0]?.matches ?? [])].sort(), fixtureOrigins([host]).sort());

      // Use current tab's domain button fills the input when an http/https tab is active.
      const siteTab = await context.newPage();
      await siteTab.goto('https://www.facebook.com/');
      await siteTab.bringToFront();
      await popup.getByRole('button', { name: 'Add site' }).click();
      const useCurrent = popup.locator('#use-current');
      await useCurrent.waitFor({ state: 'visible' });
      await useCurrent.click();
      assert.equal(await popup.getByLabel('Domain', { exact: true }).inputValue(), 'facebook.com');

      // Toolbar badge tracks the active tab and clears on non-tracked sites.
      const activeBadge = () => worker.evaluate(async () => {
        const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        return t?.id ? await chrome.action.getBadgeText({ tabId: t.id }) : null;
      });
      const fbTab = await context.newPage();
      await fbTab.route('https://www.facebook.com/**', route =>
        route.fulfill({ contentType: 'text/html', body: '<button>Tap</button>' }));
      await fbTab.goto('https://www.facebook.com/live-badge');
      await fbTab.bringToFront();
      await fbTab.getByRole('button', { name: 'Tap' }).click();
      await worker.evaluate(() => new Promise(r => setTimeout(r, 2500)));
      const fbBadge = await activeBadge();
      assert.match(fbBadge ?? '', /^(10m|9:\d{2})$/, `unexpected FB badge: ${fbBadge}`);
      const otherTab = await context.newPage();
      await otherTab.route('https://example.com/**', route =>
        route.fulfill({ contentType: 'text/html', body: '<p>other</p>' }));
      await otherTab.goto('https://example.com/');
      await otherTab.bringToFront();
      await worker.evaluate(() => new Promise(r => setTimeout(r, 400)));
      assert.equal(await activeBadge(), '');

      // Opening the popup while a tracked site is active auto-selects that site.
      await fbTab.bringToFront();
      const autoPopup = await context.newPage();
      await autoPopup.goto(new URL('popup.html', worker.url()).href);
      await autoPopup.getByRole('tab', { name: 'Facebook', selected: true }).waitFor();
      assert.equal(await autoPopup.locator('#limit-details').evaluate(el => el.open), false);

      // Enable Ask purpose when opening, submit a custom reason via CDP piercing the closed shadow root,
      // and verify the typed text is discarded while only the anonymous category count is stored.
      await autoPopup.locator('#advanced > summary').click();
      await autoPopup.locator('#intent').check();
      await autoPopup.waitForFunction(() => document.querySelector('#intent').checked);
      const intentPage = await context.newPage();
      await intentPage.route('https://www.facebook.com/intent-test', route => route.fulfill({
        contentType: 'text/html',
        body: '<main style="padding:40px;font:16px system-ui">FB Feed</main>',
      }));
      await intentPage.goto('https://www.facebook.com/intent-test');
      await intentPage.bringToFront();
      const cdp = await context.newCDPSession(intentPage);
      const findNode = async predicate => {
        const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
        const stack = [root];
        while (stack.length) {
          const node = stack.pop();
          if (predicate(node)) return node;
          if (node.shadowRoots) stack.push(...node.shadowRoots);
          if (node.children) stack.push(...node.children);
        }
      };
      const attrOf = (node, name) => {
        const attrs = node.attributes ?? [];
        const i = attrs.indexOf(name);
        return i >= 0 ? attrs[i + 1] : undefined;
      };
      const waitForNode = async predicate => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const node = await findNode(predicate);
          if (node) return node;
          await new Promise(r => setTimeout(r, 150));
        }
        assert.fail('Timed out waiting for closed shadow DOM node');
      };
      const inputNode = await waitForNode(n => n.nodeName === 'INPUT' && attrOf(n, 'aria-label') === 'Custom reason');
      await cdp.send('DOM.focus', { nodeId: inputNode.nodeId });
      await intentPage.keyboard.type('secret-personal-note-xyz');
      // Inspect the nudge pill in the same closed shadow modal before submitting.
      const nudgeNode = await findNode(n => n.nodeName === 'P' && (attrOf(n, 'class') ?? '').includes('tf-nudge'));
      assert.ok(nudgeNode, 'intent modal must display visit nudge pill');
      const { outerHTML: nudgeHtml } = await cdp.send('DOM.getOuterHTML', { nodeId: nudgeNode.nodeId });
      assert.match(nudgeHtml, /Visit 1 of 3 today · 2 left after this/);
      await intentPage.keyboard.press('Enter');
      await intentPage.waitForFunction(() => document.activeElement?.tagName !== 'DIV');
      const afterIntent = await worker.evaluate(async () => (await chrome.storage.local.get('timefence')).timefence);
      assert.equal(afterIntent.intents?.['facebook.com']?.custom, 1);
      assert.doesNotMatch(JSON.stringify(afterIntent), /secret-personal-note-xyz/);

      // Popup displays anonymous purpose count and Clear removes it.
      await autoPopup.getByText('Custom · 1').waitFor({ timeout: 5_000 });
      await autoPopup.getByRole('button', { name: 'Clear' }).click();
      await autoPopup.waitForFunction(() => document.querySelector('#intent-stats').hidden);

      // Navigating within Facebook (full document load, reload, /messages -> profile, or new tab)
      // must NOT re-show the intent modal during an active visit.
      const hasIntentModal = async page => {
        const session = await context.newCDPSession(page);
        try {
          const { root } = await session.send('DOM.getDocument', { depth: -1, pierce: true });
          const stack = [root];
          while (stack.length) {
            const node = stack.pop();
            if (node.nodeName === 'INPUT' && attrOf(node, 'aria-label') === 'Custom reason') return true;
            if (node.shadowRoots) stack.push(...node.shadowRoots);
            if (node.children) stack.push(...node.children);
          }
          return false;
        } finally {
          await session.detach();
        }
      };
      await intentPage.route('https://www.facebook.com/**', route => route.fulfill({
        contentType: 'text/html',
        body: '<main style="padding:40px;font:16px system-ui">FB Profile</main>',
      }));
      await intentPage.goto('https://www.facebook.com/profile.php?id=123');
      await intentPage.bringToFront();
      await new Promise(r => setTimeout(r, 1_500));
      assert.equal(await hasIntentModal(intentPage), false, 'same-tab profile navigation must not re-prompt');

      await intentPage.reload();
      await new Promise(r => setTimeout(r, 1_500));
      assert.equal(await hasIntentModal(intentPage), false, 'reload must not re-prompt');

      await intentPage.goto('https://www.facebook.com/messages/t/friend');
      await new Promise(r => setTimeout(r, 400));
      await intentPage.goto('https://www.facebook.com/friend-profile');
      await new Promise(r => setTimeout(r, 1_500));
      assert.equal(await hasIntentModal(intentPage), false, 'leaving /messages after acknowledging intent must not re-prompt');

      const secondFbTab = await context.newPage();
      await secondFbTab.route('https://www.facebook.com/**', route => route.fulfill({
        contentType: 'text/html',
        body: '<main style="padding:40px;font:16px system-ui">Second FB Tab</main>',
      }));
      await secondFbTab.goto('https://www.facebook.com/another-profile');
      await secondFbTab.bringToFront();
      await new Promise(r => setTimeout(r, 1_500));
      assert.equal(await hasIntentModal(secondFbTab), false, 'new tab opened during active Facebook visit must not re-prompt');

      // Closing all Facebook tabs resets the session acknowledgement so the next visit asks again.
      await cdp.detach();
      for (const page of context.pages()) {
        if (page.url().includes('facebook.com')) await page.close();
      }
      await worker.evaluate(() => new Promise(r => setTimeout(r, 500)));
      const reopenPage = await context.newPage();
      await reopenPage.route('https://www.facebook.com/**', route => route.fulfill({
        contentType: 'text/html',
        body: '<main style="padding:40px;font:16px system-ui">Reopened FB</main>',
      }));
      await reopenPage.goto('https://www.facebook.com/after-close');
      await reopenPage.bringToFront();
      const deadline = Date.now() + 10_000;
      let reappeared = false;
      while (Date.now() < deadline) {
        if (await hasIntentModal(reopenPage)) { reappeared = true; break; }
        await new Promise(r => setTimeout(r, 150));
      }
      assert.equal(reappeared, true, 'intent modal must appear again after closing all Facebook tabs');

      // Opt-in same-day activity log records sanitized title only (no URL paths),
      // renders inside its dedicated dialog, clears cleanly, and wipes when turned off.
      await autoPopup.locator('#intent').uncheck();
      await autoPopup.waitForFunction(() => !document.querySelector('#intent').checked);
      assert.equal(await autoPopup.locator('#activity-log').isChecked(), false);
      assert.equal(await autoPopup.locator('#open-activity').isVisible(), false);
      await autoPopup.locator('#activity-log').check();
      await autoPopup.waitForFunction(() => document.querySelector('#activity-log').checked);
      await autoPopup.locator('#open-activity').waitFor({ state: 'visible' });

      const actTab = await context.newPage();
      await actTab.route('https://www.facebook.com/**', route => route.fulfill({
        contentType: 'text/html',
        body: '<title>(2) Sample Log Entry</title><button>LogTick</button>',
      }));
      await actTab.goto('https://www.facebook.com/private-secret-slug');
      await actTab.bringToFront();
      await actTab.getByRole('button', { name: 'LogTick' }).click();
      await worker.evaluate(() => new Promise(r => setTimeout(r, 2_200)));
      const storedAct = await worker.evaluate(async () => (await chrome.storage.local.get('timefence')).timefence);
      assert.equal(storedAct.activity?.['facebook.com']?.items?.[0]?.title, 'Sample Log Entry');
      assert.ok(storedAct.activity['facebook.com'].items[0].ms > 0);
      assert.doesNotMatch(JSON.stringify(storedAct), /private-secret-slug|https:/);

      await autoPopup.bringToFront();
      await autoPopup.locator('#open-activity').click();
      await autoPopup.locator('#activity-dialog').waitFor({ state: 'visible' });
      await autoPopup.getByText('Sample Log Entry').waitFor({ timeout: 5_000 });
      await autoPopup.locator('#clear-activity').click();
      await autoPopup.getByText('No activity recorded yet today.').waitFor({ timeout: 5_000 });
      await autoPopup.locator('#close-activity').click();

      await autoPopup.locator('#activity-log').uncheck();
      await autoPopup.waitForFunction(() => !document.querySelector('#activity-log').checked);
      assert.equal(await autoPopup.locator('#open-activity').isVisible(), false);

      // Exhausted visit cap (with daily minutes still remaining) blocks with draft-preserving
      // Visit cap overlay, updates popup status, and keeps /messages accessible.
      await worker.evaluate(async () => {
        const { timefence } = await chrome.storage.local.get('timefence');
        const now = new Date();
        const reset = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 6, 0, 0, 0);
        if (reset.getTime() > now.getTime()) reset.setDate(reset.getDate() - 1);
        timefence.usage['facebook.com'] = {
          day: reset.getTime(),
          daily: 180_000,
          session: 0,
          cooldownUntil: 0,
          visits: 3,
        };
        await chrome.storage.local.set({ timefence });
      });
      await context.close();
      context = undefined;
      const run2 = await open(profile, path, channel);
      ({ context } = run2);
      const visitPopup = run2.popup;
      const visitWorker = run2.worker;
      await visitPopup.getByText('Visit cap · resets 06:00').waitFor({ timeout: 5_000 });
      await visitPopup.getByText('3 of 3 visits used today').waitFor({ timeout: 5_000 });

      const cappedPage = await context.newPage();
      await cappedPage.route('https://www.facebook.com/**', route => route.fulfill({
        contentType: 'text/html',
        body: '<textarea aria-label="Draft">Preserved visit draft</textarea>',
      }));
      await cappedPage.goto('https://www.facebook.com/feed');
      await cappedPage.bringToFront();
      const capCdp = await context.newCDPSession(cappedPage);
      const findCapNode = async predicate => {
        const { root } = await capCdp.send('DOM.getDocument', { depth: -1, pierce: true });
        const stack = [root];
        while (stack.length) {
          const node = stack.pop();
          if (predicate(node)) return node;
          if (node.shadowRoots) stack.push(...node.shadowRoots);
          if (node.children) stack.push(...node.children);
        }
      };
      const capDeadline = Date.now() + 10_000;
      let headingNode;
      while (Date.now() < capDeadline) {
        headingNode = await findCapNode(n => n.nodeName === 'H2' && (n.attributes ?? []).includes('tf-heading'));
        if (headingNode) break;
        await new Promise(r => setTimeout(r, 150));
      }
      assert.ok(headingNode, 'visit cap overlay heading must render');
      const { outerHTML: headingHtml } = await capCdp.send('DOM.getOuterHTML', { nodeId: headingNode.nodeId });
      assert.match(headingHtml, /All visits used today/);
      assert.equal(await cappedPage.locator('textarea').inputValue(), 'Preserved visit draft');
      await cappedPage.goto('https://www.facebook.com/messages/t/exempt');
      await new Promise(r => setTimeout(r, 1_200));
      assert.equal(await findCapNode(n => n.nodeName === 'H2' && (n.attributes ?? []).includes('tf-heading')), undefined);
      const afterMessages = await visitWorker.evaluate(async () => (await chrome.storage.local.get('timefence')).timefence);
      assert.equal(afterMessages.usage['facebook.com'].visits, 3);
      assert.equal(afterMessages.history?.['facebook.com']?.at(-1)?.blockedHits, 1, 'blockedHits must count once per episode, not per pulse');
      await capCdp.detach();
      await cappedPage.close();
      await visitPopup.close();
    } finally {
      await context?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test(`Habit report dashboard, numeric exports, and Clear history in ${channel}`, { timeout: 60_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'timefence-report-'));
    const path = join(root, 'fixture-extension');
    const profile = join(root, 'profile');
    let context;
    try {
      await cp(dist, path, { recursive: true });
      await writeFile(join(path, 'manifest.json'), JSON.stringify({
        ...manifest, host_permissions: fixtureOrigins([host, 'youtube.com', 'x.com']),
      }));
      let run = await open(profile, path, channel);
      ({ context } = run);
      let { popup, worker } = run;

      // Fresh install: Report ↗ opens report.html with clean empty state & zero console errors.
      const reportErrors = [];
      const reportHttp = [];
      const [emptyReport] = await Promise.all([
        context.waitForEvent('page'),
        popup.locator('#open-report').click(),
      ]);
      emptyReport.on('pageerror', e => reportErrors.push(e.message));
      emptyReport.on('console', msg => { if (msg.type() === 'error') reportErrors.push(msg.text()); });
      emptyReport.on('request', req => { if (/^https?:/.test(req.url())) reportHttp.push(req.url()); });
      await emptyReport.waitForLoadState();
      assert.match(emptyReport.url(), /\/report\.html$/);
      await emptyReport.getByText('No habit history yet').waitFor();
      assert.equal(await emptyReport.locator('#export-json').isDisabled(), true);
      assert.equal(await emptyReport.locator('#export-csv').isDisabled(), true);
      assert.equal(await emptyReport.locator('#clear-history').isDisabled(), true);
      await emptyReport.close();

      // Seed 14-day multi-site history + opt-in secret activity title + active cooldown.
      const cooldownUntil = Date.now() + 20 * 60_000;
      await worker.evaluate(async ({ cooldownUntil }) => {
        const now = new Date();
        const anchor = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 6, 0, 0, 0);
        if (anchor.getTime() > now.getTime()) anchor.setDate(anchor.getDate() - 1);
        const resetAt = offset => {
          const d = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - offset, 6, 0, 0, 0);
          return d.getTime();
        };
        const makeHours = (hour, count) => Array.from({ length: 24 }, (_, h) => (h === hour ? count : 0));
        const { timefence } = await chrome.storage.local.get('timefence');
        const base = timefence ?? {
          sites: [
            { host: 'facebook.com', pinned: true, limit: 'both', session: 10, cooldown: 30, daily: 15, reset: 6, maxVisits: 3, method: 'interaction', idle: 90, intent: true, activityLog: true },
            { host: 'youtube.com', pinned: true, limit: 'daily', session: 10, cooldown: 30, daily: 30, reset: 6, maxVisits: 0, method: 'media', idle: 90, intent: false, activityLog: false },
            { host: 'x.com', pinned: true, limit: 'both', session: 10, cooldown: 30, daily: 15, reset: 6, maxVisits: 2, method: 'interaction', idle: 90, intent: false, activityLog: false },
          ],
          usage: {},
        };
        base.usage['facebook.com'] = { day: resetAt(0), daily: 600_000, session: 600_000, cooldownUntil, visits: 2 };
        base.activity = {
          'facebook.com': {
            day: resetAt(0),
            items: [{ title: 'SECRET_ACTIVITY_TITLE_NEVER_EXPORT', host: 'facebook.com', ms: 60_000, firstAt: Date.now() - 60_000, lastAt: Date.now() }],
          },
        };
        base.history = {
          'facebook.com': [
            { day: resetAt(12), visits: 4, activeMs: 900_000, blockedHits: 2, hours: makeHours(22, 4), intents: { quick_check: 2 } },
            { day: resetAt(1), visits: 2, activeMs: 600_000, blockedHits: 1, hours: makeHours(21, 2), intents: { work: 2 } },
            { day: resetAt(0), visits: 1, activeMs: 300_000, blockedHits: 0, hours: makeHours(21, 1), intents: { ai_news: 1 } },
          ],
          'youtube.com': [
            { day: resetAt(1), visits: 1, activeMs: 1_200_000, blockedHits: 0, hours: makeHours(19, 1), intents: {} },
          ],
        };
        await chrome.storage.local.set({ timefence: base });
      }, { cooldownUntil });

      await context.close();
      context = undefined;
      run = await open(profile, path, channel);
      ({ context, popup, worker } = run);

      const report = await context.newPage();
      report.on('pageerror', e => reportErrors.push(e.message));
      report.on('console', msg => { if (msg.type() === 'error') reportErrors.push(msg.text()); });
      report.on('request', req => { if (/^https?:/.test(req.url())) reportHttp.push(req.url()); });
      await report.goto(new URL('report.html', worker.url()).href);

      // 7-day range sums only days 0 & 1: 4 visits, 35m (2,100,000 ms), 1 blocked hit, peak 21:00.
      await report.getByText('21:00', { exact: true }).first().waitFor();
      assert.equal(await report.locator('#stat-visits').textContent(), '4');
      assert.equal(await report.locator('#stat-active').textContent(), '35m');
      assert.equal(await report.locator('#stat-blocked').textContent(), '1');
      assert.equal(await report.locator('#stat-peak').textContent(), '21:00');
      assert.equal(await report.locator('#legend-minutes').textContent(), 'Minutes (max 30m)');
      assert.equal(await report.locator('#legend-visits').textContent(), 'Visits (max 3)');
      assert.match(await report.locator('#daily-chart').getAttribute('aria-label') ?? '', /4 visits, 35m total/);
      assert.match(await report.locator('#hours-chart').getAttribute('aria-label') ?? '', /peak at 21:00 with 3 visits/);
      assert.equal(await report.locator('.hours-axis').evaluate(el => getComputedStyle(el).display), 'grid');
      assert.match(await report.locator('#compare-body').textContent(), /Facebook/);
      assert.match(await report.locator('#compare-body').textContent(), /YouTube/);

      // 30-day range adds day 12: 8 visits, 50m (3,000,000 ms), 3 blocked hits, peak 22:00.
      await report.getByRole('button', { name: '30 days' }).click();
      assert.equal(await report.locator('#stat-visits').textContent(), '8');
      assert.equal(await report.locator('#stat-active').textContent(), '50m');
      assert.equal(await report.locator('#stat-blocked').textContent(), '3');
      assert.equal(await report.locator('#stat-peak').textContent(), '22:00');

      // Filtering to facebook.com hides youtube.com minutes.
      await report.locator('#site-filter').selectOption('facebook.com');
      assert.equal(await report.locator('#stat-visits').textContent(), '7');
      assert.equal(await report.locator('#stat-active').textContent(), '30m');

      // Export JSON and Export CSV contain strictly numeric/date/host/bucket fields (zero activity titles).
      const readDownload = async download => {
        const stream = await download.createReadStream();
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        return Buffer.concat(chunks).toString('utf8');
      };
      const [jsonDl] = await Promise.all([
        report.waitForEvent('download'),
        report.locator('#export-json').click(),
      ]);
      const jsonText = await readDownload(jsonDl);
      const parsedJson = JSON.parse(jsonText);
      assert.equal(parsedJson.rows.length, 3);
      assert.equal(parsedJson.rows.every(r => r.host === 'facebook.com'), true);
      assert.doesNotMatch(jsonText, /SECRET_ACTIVITY_TITLE_NEVER_EXPORT|title|url/i);

      const [csvDl] = await Promise.all([
        report.waitForEvent('download'),
        report.locator('#export-csv').click(),
      ]);
      const csvText = await readDownload(csvDl);
      assert.match(csvText, /^date,host,weekday,visits,activeMs,blockedHits,h00,/);
      assert.doesNotMatch(csvText, /SECRET_ACTIVITY_TITLE_NEVER_EXPORT/);

      // Verify distinct empty-range copy when history exists only outside the active 7-day range.
      await report.getByRole('button', { name: '7 days' }).click();
      await report.evaluate(() => document.getElementById('site-filter')?.dispatchEvent(new Event('change')));
      // Clear history wipes history for facebook.com without clearing active cooldown.
      report.once('dialog', d => d.accept());
      await report.locator('#clear-history').click();
      await report.getByText('No habit history yet').waitFor();
      const afterClear = await worker.evaluate(async () => (await chrome.storage.local.get('timefence')).timefence);
      assert.equal(afterClear.history['facebook.com'], undefined);
      assert.equal(afterClear.history['youtube.com'].length, 1);
      assert.equal(afterClear.usage['facebook.com'].cooldownUntil, cooldownUntil);

      // Seed a single older record (12 days ago) for x.com and check range-scoped empty copy.
      await worker.evaluate(async () => {
        const now = new Date();
        const anchor = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 6, 0, 0, 0);
        if (anchor.getTime() > now.getTime()) anchor.setDate(anchor.getDate() - 1);
        const oldDay = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - 12, 6, 0, 0, 0).getTime();
        const { timefence } = await chrome.storage.local.get('timefence');
        timefence.history['x.com'] = [{ day: oldDay, visits: 1, activeMs: 120_000, blockedHits: 0, hours: Array.from({ length: 24 }, (_, h) => (h === 15 ? 1 : 0)), intents: {} }];
        await chrome.storage.local.set({ timefence });
      });
      await context.close();
      context = undefined;
      run = await open(profile, path, channel);
      ({ context, popup, worker } = run);
      const staleReport = await context.newPage();
      staleReport.on('pageerror', e => reportErrors.push(e.message));
      staleReport.on('console', msg => { if (msg.type() === 'error') reportErrors.push(msg.text()); });
      await staleReport.goto(new URL('report.html', worker.url()).href);
      await staleReport.locator('#site-filter').selectOption('x.com');
      await staleReport.getByText('No activity in the last 7 days').waitFor();
      assert.equal(await staleReport.locator('#export-json').isDisabled(), false);
      await staleReport.close();

      assert.deepEqual(reportHttp, []);
      assert.deepEqual(reportErrors, []);
    } finally {
      await context?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test(`Shared site groups and scheduled allowed windows in ${channel}`, { timeout: 60_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'timefence-groups-sched-'));
    const path = join(root, 'fixture-extension');
    const profile = join(root, 'profile');
    let context;
    try {
      await cp(dist, path, { recursive: true });
      await writeFile(join(path, 'manifest.json'), JSON.stringify({
        ...manifest, host_permissions: fixtureOrigins([host, 'youtube.com', 'x.com']),
      }));
      let run = await open(profile, path, channel);
      ({ context } = run);
      let { popup, worker } = run;
      const errors = [];

      // 1. Add starter group in report.html and verify popup shows live pool chip.
      const report = await context.newPage();
      report.on('pageerror', e => errors.push(e.message));
      report.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
      await report.goto(new URL('report.html', worker.url()).href);
      await report.locator('#add-starter-group').waitFor({ state: 'visible' });
      await report.locator('#add-starter-group').click();
      await report.getByText('Social & Video').waitFor();
      await report.getByText('1h left today').waitFor();

      await popup.reload();
      await popup.getByRole('tab', { name: 'Facebook' }).waitFor();
      await popup.getByText('Pool: 1h left').waitFor();
      await popup.getByRole('tab', { name: 'X', exact: true }).click();
      await popup.getByText('Pool: 1h left').waitFor();

      // 2. Exhaust group pool and verify cross-site blocking on x.com while /messages stays exempt.
      await worker.evaluate(async () => {
        const now = new Date();
        const anchor = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 6, 0, 0, 0);
        if (anchor.getTime() > now.getTime()) anchor.setDate(anchor.getDate() - 1);
        const { timefence } = await chrome.storage.local.get('timefence');
        timefence.groupUsage = {
          'social-video': { day: anchor.getTime(), activeMs: 3_600_000 },
        };
        await chrome.storage.local.set({ timefence });
      });
      await context.close();
      context = undefined;
      run = await open(profile, path, channel);
      ({ context, popup, worker } = run);

      await popup.getByText('Group limit · resets 06:00').waitFor();
      await popup.getByText('Pool: 0m left').waitFor();

      const xPage = await context.newPage();
      await xPage.route('https://x.com/**', route => route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<textarea aria-label="Draft">Preserved X draft</textarea>',
      }));
      await xPage.goto('https://x.com/home');
      await xPage.bringToFront();
      const xCdp = await context.newCDPSession(xPage);
      const findHeading = async cdp => {
        const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
        const stack = [root];
        while (stack.length) {
          const node = stack.pop();
          if (node.nodeName === 'H2' && (node.attributes ?? []).includes('tf-heading')) return node;
          if (node.shadowRoots) stack.push(...node.shadowRoots);
          if (node.children) stack.push(...node.children);
        }
      };
      let xHeading;
      for (let i = 0; i < 60; i++) {
        xHeading = await findHeading(xCdp);
        if (xHeading) break;
        await new Promise(r => setTimeout(r, 150));
      }
      assert.ok(xHeading, 'group limit overlay must appear on x.com');
      assert.match((await xCdp.send('DOM.getOuterHTML', { nodeId: xHeading.nodeId })).outerHTML, /Group limit reached/);
      assert.equal(await xPage.locator('textarea').inputValue(), 'Preserved X draft');
      await xCdp.detach();
      await xPage.close();

      // 3. Configure schedule on facebook.com in report.html (reject invalid window, save valid closed window).
      const schedReport = await context.newPage();
      schedReport.on('pageerror', e => errors.push(e.message));
      schedReport.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
      await schedReport.goto(new URL('report.html', worker.url()).href);
      // Clear exhausted group so schedule block takes precedence cleanly.
      schedReport.once('dialog', d => d.accept());
      await schedReport.getByRole('button', { name: 'Delete' }).click();
      await schedReport.locator('#add-starter-group').waitFor({ state: 'visible' });

      const fbCard = schedReport.locator('.schedule-card[data-host="facebook.com"]');
      await fbCard.locator('input[type="checkbox"]').check();
      await fbCard.getByLabel('Allowed windows for facebook.com').fill('22:00-02:00');
      await fbCard.getByRole('button', { name: 'Save Facebook' }).click();
      await fbCard.locator('.inline-error').getByText(/same day/i).waitFor();

      const nowHour = new Date().getHours();
      const openHour = nowHour >= 21 ? 9 : nowHour + 2;
      const closeHour = openHour + 1;
      const openStr = `${String(openHour).padStart(2, '0')}:00`;
      const closeStr = `${String(closeHour).padStart(2, '0')}:00`;
      await fbCard.getByLabel('Allowed windows for facebook.com').fill(`${openStr}-${closeStr}`);
      await fbCard.getByRole('button', { name: 'Save Facebook' }).click();
      await fbCard.getByText('Saved').waitFor();

      // Restart context to verify persistence across worker reloads.
      await context.close();
      context = undefined;
      run = await open(profile, path, channel);
      ({ context, popup, worker } = run);
      await popup.getByText(`Opens at ${openStr}`).waitFor();

      // Facebook feed blocks with Opens at HH:MM and preserves draft; /messages remains exempt.
      const fbPage = await context.newPage();
      await fbPage.route('https://www.facebook.com/**', route => route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<textarea aria-label="Draft">Preserved schedule draft</textarea>',
      }));
      await fbPage.goto('https://www.facebook.com/feed');
      await fbPage.bringToFront();
      const fbCdp = await context.newCDPSession(fbPage);
      let fbHeading;
      for (let i = 0; i < 60; i++) {
        fbHeading = await findHeading(fbCdp);
        if (fbHeading) break;
        await new Promise(r => setTimeout(r, 150));
      }
      assert.ok(fbHeading, 'schedule overlay must render on facebook.com');
      assert.match((await fbCdp.send('DOM.getOuterHTML', { nodeId: fbHeading.nodeId })).outerHTML, new RegExp(`Opens at ${openStr}`));
      assert.equal(await fbPage.locator('textarea').inputValue(), 'Preserved schedule draft');

      await fbPage.goto('https://www.facebook.com/messages/t/exempt');
      await new Promise(r => setTimeout(r, 1_200));
      assert.equal(await findHeading(fbCdp), undefined, '/messages must remain exempt outside allowed windows');
      const afterSched = await worker.evaluate(async () => (await chrome.storage.local.get('timefence')).timefence);
      assert.equal(afterSched.usage?.['facebook.com']?.visits ?? 0, 0);

      await fbCdp.detach();
      await fbPage.close();
      assert.deepEqual(errors, []);
    } finally {
      await context?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}
