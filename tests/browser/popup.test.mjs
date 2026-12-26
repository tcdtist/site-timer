/** Browser UI smoke tests; no live sites, host permissions or tracking. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const channels=(process.env.BROWSER_CHANNELS||'chromium').split(',').map(v=>v.trim()).filter(Boolean);
const url=pathToFileURL(resolve('dist/popup.html')).href;
const screenshots=resolve('.local/screenshots');
await mkdir(screenshots,{recursive:true});

for(const channel of channels) {
  test(`TimeFence popup preview in ${channel}`, {timeout:90000}, async()=>{
    const browser=await chromium.launch({channel:channel==='chromium'?'chromium':channel,headless:true,args:['--allow-file-access-from-files']});
    try {
      const page=await browser.newPage({viewport:{width:400,height:700},deviceScaleFactor:2,colorScheme:'light'});
      const errors=[];const external=[];
      page.on('pageerror',e=>errors.push(e.message));
      page.on('request',r=>{if(/^https?:/.test(r.url()))external.push(r.url())});
      await page.goto(url);
      const timer=page.locator('#timer');
      await timer.waitFor();
      assert.equal(await timer.textContent(),'10:00');
      assert.equal(await page.getByRole('tab',{name:'Facebook'}).getAttribute('aria-selected'),'true');
      assert.equal(await page.getByRole('button',{name:'Theo phiên'}).getAttribute('aria-pressed'),'true');
      await page.locator('.shell').screenshot({path:resolve(screenshots,`${channel}-facebook-light.png`)});
      await page.getByRole('button',{name:'Tăng Thời gian sử dụng'}).click();
      assert.equal(await timer.textContent(),'15:00');
      await page.getByRole('button',{name:'Giảm Thời gian sử dụng'}).click();
      assert.equal(await timer.textContent(),'10:00');
      await page.getByRole('tab',{name:'Facebook'}).focus();
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.getByRole('tab',{name:'YouTube'}).getAttribute('aria-selected'),'true');
      assert.equal(await timer.textContent(),'60:00');
      assert.equal(await page.locator('#method-select').inputValue(),'media');
      assert.equal(await page.locator('#idle-row').isVisible(),false);
      await page.locator('.shell').screenshot({path:resolve(screenshots,`${channel}-youtube-light.png`)});
      await page.getByRole('button',{name:'Tăng Đặt lại lúc'}).click();
      assert.equal(await page.getByLabel('Đặt lại lúc',{exact:true}).textContent(),'07:00');
      await page.getByRole('button',{name:'Cả hai'}).click();
      assert.equal(await timer.textContent(),'10:00');
      await page.getByRole('button',{name:'Theo ngày'}).click();
      await page.getByRole('tab',{name:'Facebook'}).click();
      assert.equal(await timer.textContent(),'10:00');
      await page.locator('#idle-select').selectOption('120');
      assert.equal(await page.locator('#idle-select').inputValue(),'120');
      await page.getByRole('button',{name:'Thêm trang web'}).click();
      await page.getByLabel('Tên miền',{exact:true}).fill('not-a-domain');
      await page.getByRole('button',{name:'Thêm',exact:true}).click();
      assert.match(await page.getByRole('alert').textContent(),/hợp lệ/);
      await page.getByLabel('Tên miền',{exact:true}).fill('https://example.com/path');
      await page.getByRole('button',{name:'Thêm',exact:true}).click();
      await page.getByRole('tab',{name:'example.com'}).waitFor();
      assert.equal(await page.locator('#hostname').textContent(),'example.com');
      await page.getByRole('button',{name:'Bỏ ghim'}).click();
      assert.equal(await page.getByRole('tab',{name:'example.com'}).count(),0);
      await page.getByRole('button',{name:'Tất cả trang web'}).click();
      await page.getByRole('button',{name:'Ghim example.com'}).click();
      assert.equal(await page.getByRole('tab',{name:'example.com'}).getAttribute('aria-selected'),'true');
      for(let i=0;i<13;i++){
        await page.getByRole('button',{name:'Thêm trang web'}).click();
        await page.getByLabel('Tên miền',{exact:true}).fill(`long-site-name-${i}.example.com`);
        await page.getByRole('button',{name:'Thêm',exact:true}).click();
      }
      assert.equal(await page.getByRole('tab').count(),16);
      assert.ok(await page.locator('#site-tabs').evaluate(el=>el.scrollWidth>el.clientWidth));
      await page.setViewportSize({width:320,height:600});
      assert.ok(await page.locator('body').evaluate(el=>el.scrollWidth<=window.innerWidth+1));
      assert.ok(await page.getByRole('button',{name:'Thêm trang web'}).isVisible());
      await page.waitForFunction(()=>{const tab=document.querySelector('[aria-selected=true]'), strip=document.querySelector('#site-tabs'); if(!tab||!strip)return false;const t=tab.getBoundingClientRect(), s=strip.getBoundingClientRect();return t.left>=s.left-1 && t.right<=s.right+1});
      await page.emulateMedia({colorScheme:'dark'});
      await page.locator('.shell').screenshot({path:resolve(screenshots,`${channel}-narrow-dark.png`)});
      assert.deepEqual(errors,[]);
      assert.deepEqual(external,[]);
      console.log(`Browser version: ${browser.version()}; UI screenshots in .local/screenshots; no page errors or external HTTP requests`);
    } finally { await browser.close() }
  });
}
