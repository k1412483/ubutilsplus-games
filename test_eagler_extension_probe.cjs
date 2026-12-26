'use strict';
// Browser integration with a minimal renderer stand-in, not a PenguinMod acceptance test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright-core');
const root = __dirname;
(async () => {
  const server = http.createServer((_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><canvas width="480" height="360"></canvas>'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.EAGLER_CHROMIUM, headless: true, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    const failures = [];
    page.on('pageerror', error => failures.push(error.message));
    await page.route('**/raw.githubusercontent.com/**', route => {
      const file = new URL(route.request().url()).pathname.split('/').pop();
      let body;
      if (file === 'eaglercraft-26.2-0.5.html') {
        body = '<!doctype html><html><head></head><body><!--' + 'x'.repeat(140000) + '--><script>document.body.textContent=localStorage.getItem("fixture-preference")||"missing"; localStorage.setItem("fixture-preference","restored");<\/script></body></html>';
      } else if (['loader.html', 'eagler_id5_indexeddb_adapter.js', 'eagler_id5_runtime.js'].includes(file)) body = fs.readFileSync(path.join(root, file));
      else return route.abort();
      return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': file.endsWith('.js') ? 'text/javascript' : 'text/html' }, body });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(() => {
      const renderer = {
        canvas: document.querySelector('canvas'),
        addOverlay(frame) { const container = document.createElement('div'); container.appendChild(frame); document.body.appendChild(container); return { container }; },
        removeOverlay(frame) { frame.remove(); }
      };
      window.Scratch = { extensions: { unsandboxed: true, register(extension) { window.extension = extension; } }, vm: { renderer, runtime: {} } };
    });
    await page.addScriptTag({ path: path.join(root, 'penguinmod_repo_game_loader_extension.js') });
    async function start() {
      await page.evaluate(() => window.extension.openGame({ ID: 5 }));
      const game = page.frameLocator('iframe[name^="penguinmod-game:5"]').frameLocator('#game');
      await game.locator('body').waitFor({ state: 'attached', timeout: 20000 });
      await game.locator('body').filter({ hasText: /missing|restored/ }).waitFor({ state: 'attached', timeout: 20000 });
      return game.locator('body').textContent();
    }
    assert.equal(await start(), 'missing');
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
    console.log('Extension fixture launched ID 5 and restored a preference through real IndexedDB across loader remounts.');
  } finally { if (browser) await browser.close(); server.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
