'use strict';
// Browser integration with a minimal renderer stand-in, not a PenguinMod acceptance test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright-core');
const root = require('node:path').resolve(__dirname, '..', '..');
(async () => {
  const server = http.createServer((_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><canvas width="480" height="360"></canvas>'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.EAGLER_CHROMIUM, headless: true, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    // Simulate a capable device to prove hardware hints no longer force a mesh worker count.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'hardwareConcurrency', { configurable: true, value: 8 });
      Object.defineProperty(navigator, 'deviceMemory', { configurable: true, value: 8 });
    });
    const failures = [];
    page.on('pageerror', error => failures.push(error.message));
    await page.route('**/raw.githubusercontent.com/**', route => {
      const file = new URL(route.request().url()).pathname.split('/').pop();
      let body;
      if (file === 'eaglercraft-26.2-0.5.html') {
        body = '<!doctype html><html><head></head><body><!--' + 'x'.repeat(140000) + '--><script>' +
          'window.eaglercraftXOpts={meshWorkers:true,meshWorkerCount:-1};' +
          'document.body.innerHTML="<button id=lock>Lock pointer</button><span id=pref></span>";' +
          'document.getElementById("pref").textContent=localStorage.getItem("fixture-preference")||"missing";' +
          'document.getElementById("lock").addEventListener("click",function(){this.requestPointerLock();});' +
          'localStorage.setItem("fixture-preference","restored");<\/script></body></html>';
      } else if (['loader.html', 'eagler_id5_indexeddb_adapter.js', 'eagler_id5_runtime.js'].includes(file)) body = fs.readFileSync(path.join(root, file));
      else return route.abort();
      return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': file.endsWith('.js') ? 'text/javascript' : 'text/html' }, body });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(() => {
      const renderer = {
        canvas: document.querySelector('canvas'),
        addOverlay(frame) { const container = document.createElement('div'); Object.assign(container.style, {width: '100%', height: '100%'}); container.appendChild(frame); document.body.appendChild(container); return { container }; },
        removeOverlay(frame) { frame.remove(); }
      };
      window.Scratch = { extensions: { unsandboxed: true, register(extension) { window.extension = extension; } }, vm: { renderer, runtime: {} } };
    });
    await page.addScriptTag({ path: path.join(root, 'penguinmod_repo_game_loader_extension.js') });
    await page.evaluate(() => { window.extension.resizeBehavior = 'viewport'; });
    async function start() {
      await page.evaluate(() => window.extension.openGame({ ID: 5 }));
      const game = page.frameLocator('iframe[name^="penguinmod-game:5"]').frameLocator('#game');
      await game.locator('body').waitFor({ state: 'attached', timeout: 20000 });
      await game.locator('#pref').waitFor({ state: 'attached', timeout: 20000 });
      return game.locator('#pref').textContent();
    }
    assert.equal(await start(), 'missing');
    const launcher = page.locator('iframe[name^="penguinmod-game:5"]');
    const inner = page.frameLocator('iframe[name^="penguinmod-game:5"]').locator('#game');
    assert.match(await launcher.getAttribute('sandbox'), /allow-pointer-lock/);
    assert.match(await inner.getAttribute('sandbox'), /allow-pointer-lock/);
    assert.doesNotMatch(await inner.getAttribute('sandbox'), /allow-same-origin/);
    const game = page.frameLocator('iframe[name^="penguinmod-game:5"]').frameLocator('#game');
    assert.equal(await game.locator('#lock').evaluate(() => window.eaglercraftXOpts.meshWorkerCount), -1);
    await game.locator('#lock').click();
    await game.locator('#lock').evaluate(async element => {
      for (let i = 0; i < 50 && document.pointerLockElement !== element; i++)
        await new Promise(resolve => setTimeout(resolve, 20));
      if (document.pointerLockElement !== element) throw new Error('Pointer lock was not granted.');
      document.exitPointerLock();
    });
    await page.waitForFunction(async () => {
      const dbs = await indexedDB.databases();
      if (!dbs.some(db => db.name === 'pm_repo_game_loader_eagler_storage_v1')) return false;
      return new Promise(resolve => {
        const request = indexedDB.open('pm_repo_game_loader_eagler_storage_v1');
        request.onsuccess = () => {
          const db = request.result;
          const r = db.transaction('preferences').objectStore('preferences').get(['eaglercraft-26.2-0.5', 'fixture-preference']);
          r.onsuccess = () => { db.close(); resolve(!!r.result && r.result.value === 'restored'); };
          r.onerror = () => { db.close(); resolve(false); };
        };
        request.onerror = () => resolve(false);
      });
    }, null, { timeout: 10000 });
    await page.evaluate(() => window.extension.closeLoader());
    assert.equal(await start(), 'restored');
    // The repository's existing Cloudflare detection snippet probes its opaque parent.
    assert.deepEqual(failures.filter(message => !/Blocked a frame with origin.*accessing a cross-origin frame/.test(message)), []);
    console.log('Extension fixture verified nested pointer lock, adaptive mesh options, and preference restore across remounts.');
  } finally { if (browser) await browser.close(); server.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
