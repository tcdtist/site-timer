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
      assert.equal(await worker.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length), 0);
      await popup.getByRole('button', { name: 'Thêm trang web' }).click();
      await popup.getByLabel('Tên miền', { exact: true }).fill('not-a-domain');
      await popup.getByRole('button', { name: 'Thêm', exact: true }).click();
      assert.match(await popup.locator('#dialog-error').textContent(), /hợp lệ/);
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
        ...manifest, host_permissions: hosts.map(name => `*://*.${name}/*`),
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
      await fb.focus();
      await popup.keyboard.press('ArrowRight');
      assert.equal(await yt.getAttribute('aria-selected'), 'true');
      assert.equal(await popup.locator('#timer').textContent(), '60:00');
      await fb.click();
      await popup.getByRole('button', { name: 'Giảm Thời gian sử dụng' }).click();
      await popup.waitForFunction(() => document.querySelector('#timer')?.textContent === '05:00');
      await popup.locator('#method-select').selectOption('focus');
      await popup.waitForFunction(() => document.querySelector('#idle-row').hidden);
      for (const name of fixtures) {
        await popup.getByRole('button', { name: 'Thêm trang web' }).click();
        await popup.getByLabel('Tên miền', { exact: true }).fill(name);
        await popup.getByRole('button', { name: 'Thêm', exact: true }).click();
        await popup.getByRole('tab', { name }).waitFor();
      }
      assert.equal(await popup.getByRole('tab').count(), 15);
      await popup.getByRole('tab', { name: fixtures.at(-1) }).press('Alt+ArrowLeft');
      await popup.waitForFunction(name => document.querySelectorAll('.site-tab')[13].title === name, fixtures.at(-1));
      assert.ok(await popup.locator('#site-tabs').evaluate(el => el.scrollWidth > el.clientWidth));
      await popup.setViewportSize({ width: 320, height: 600 });
      await popup.emulateMedia({ colorScheme: 'dark' });
      await popup.locator('.shell').screenshot({ path: join(screenshots, `${channel}-timefence-narrow.png`) });
      assert.ok(await popup.locator('body').evaluate(el => el.scrollWidth <= innerWidth + 1));
      assert.ok(await popup.getByRole('button', { name: 'Thêm trang web' }).isVisible());
      assert.deepEqual(popupHttp, []);
      assert.deepEqual(errors, []);

      await context.close();
      context = undefined;
      run = await open(profile, path, channel);
      ({ context, popup, worker } = run);
      assert.equal(await popup.locator('#timer').textContent(), '05:00');
      assert.equal(await popup.locator('#method-select').inputValue(), 'focus');
      assert.equal(await popup.locator('.site-tab').nth(13).getAttribute('title'), fixtures.at(-1));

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
}
