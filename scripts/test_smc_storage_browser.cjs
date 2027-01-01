'use strict';
// Optional integration probe. Uses isolated browser data and a renderer fixture,
// not a real PenguinMod project. Set SMC_CHROMIUM and install playwright-core.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright-core');
const root = path.resolve(__dirname, '..');
if (!process.env.SMC_CHROMIUM) throw new Error('Set SMC_CHROMIUM to a Chromium executable.');
(async () => {
  let browser;
  const server = http.createServer((request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Content-Type', 'text/html');
    if (request.url === '/SMC.html') {
      const file = path.join(root, 'Super-Mario-Construct.html');
      response.setHeader('Content-Length', fs.statSync(file).size);
      fs.createReadStream(file).pipe(response);
    } else {
      response.end('<!doctype html><canvas width="800" height="600" style="width:800px;height:600px"></canvas>');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    browser = await chromium.launch({ executablePath: process.env.SMC_CHROMIUM, headless: true,
      args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.route('**/raw.githubusercontent.com/**', route => {
      const name = new URL(route.request().url()).pathname.split('/').pop();
      if (name === 'Super-Mario-Construct.html') return route.fulfill({ status: 302, headers: {
        location: `http://127.0.0.1:${server.address().port}/SMC.html`, 'Access-Control-Allow-Origin': '*' } });
      if (!['loader.html', 'super_mario_construct_runtime.js'].includes(name)) return route.abort();
      return route.fulfill({ path: path.join(root, name), headers: { 'Access-Control-Allow-Origin': '*',
        'Content-Type': name.endsWith('.js') ? 'text/javascript' : 'text/html' } });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    async function installHost() {
      await page.evaluate(() => {
      const renderer = { canvas: document.querySelector('canvas'),
        addOverlay(frame) { const container = document.createElement('div'); Object.assign(container.style, { width: '100%', height: '100%' }); container.appendChild(frame); document.body.appendChild(container); return { container }; },
        removeOverlay(frame) { frame.remove(); } };
      window.Scratch = { extensions: { unsandboxed: true, register(extension) { window.extension = extension; } },
        vm: { renderer, runtime: { stageWidth: 800, stageHeight: 600 } } };
    });
      await page.addScriptTag({ path: path.join(root, 'penguinmod_repo_game_loader_extension.js') });
    }
    await installHost();
    async function open() {
      await page.evaluate(() => { extension.resizeBehavior = 'viewport'; extension.openGame({ ID: 15, MODE: 'large' }); });
      const game = page.frameLocator('iframe[name^="penguinmod-game:15"]').frameLocator('#game');
      await game.locator('canvas').first().waitFor({ state: 'attached', timeout: 120000 });
      await game.locator('body').evaluate(async () => {
        const deadline = Date.now() + 100000;
        while (Date.now() < deadline && !window.localforage) await new Promise(resolve => setTimeout(resolve, 500));
        if (!window.localforage) throw new Error('Construct runtime did not start.');
      });
      return game;
    }
    let game = await open();
    let levelContainer;
    if (process.env.SMC_TEST_UI === '1') {
      // Drive the real game's create-level flow in a fresh isolated profile.
      await page.waitForTimeout(45000);
      await page.mouse.click(400, 400); await page.keyboard.press('Enter'); await page.waitForTimeout(12000);
      await page.mouse.click(400, 506); await page.waitForTimeout(12000); // Level Editor
      await page.mouse.click(400, 230); await page.waitForTimeout(10000); // Create a new level
      await page.mouse.click(250, 185); await page.waitForTimeout(8000); // Super Mario Bros. style
      await page.mouse.click(685, 485); await page.waitForTimeout(8000); // Next
      await page.mouse.click(681, 517); await page.waitForTimeout(15000); // Create level
      const keys = await page.evaluate(async () => new Promise((resolve, reject) => {
        const request = indexedDB.open('pm_super_mario_construct_storage_v1');
        request.onsuccess = () => {
          const db = request.result, tx = db.transaction('values');
          const read = tx.objectStore('values').getAllKeys();
          tx.oncomplete = () => { db.close(); resolve(read.result); };
          tx.onerror = () => reject(tx.error);
        };
        request.onerror = () => reject(request.error);
      }));
      const found = keys.find(key => key[1] === 'SMC_Level0');
      assert.ok(found, 'Game should write a new level to its project storage.');
      levelContainer = found[0];
    }
    const wrote = await game.locator('body').evaluate(async () => {
      const store = localforage.createInstance({ name: 'c3-localstorage-isolated-diagnostic' });
      await store.setItem('SMC_diagnostic', { value: 'persisted', n: 5 });
      return { value: await store.getItem('SMC_diagnostic'), memory: store.IsInMemory() };
    });
    assert.deepEqual(wrote, { value: { value: 'persisted', n: 5 }, memory: false });
    await page.evaluate(() => extension.closeLoader());
    game = await open();
    const read = await game.locator('body').evaluate(async () => {
      const store = localforage.createInstance({ name: 'c3-localstorage-isolated-diagnostic' });
      return { value: await store.getItem('SMC_diagnostic'), memory: store.IsInMemory() };
    });
    assert.deepEqual(read, wrote);
    if (levelContainer) {
      const savedLevel = await game.locator('body').evaluate(async (_body, name) => {
        return localforage.createInstance({ name }).getItem('SMC_Level0');
      }, levelContainer);
      assert.equal(JSON.parse(savedLevel).style, 1);
      console.log('A level created through the game UI was restored after remount.');
    }
    await page.reload();
    await installHost();
    game = await open();
    const afterPageReload = await game.locator('body').evaluate(async () => {
      const store = localforage.createInstance({ name: 'c3-localstorage-isolated-diagnostic' });
      return { value: await store.getItem('SMC_diagnostic'), memory: store.IsInMemory() };
    });
    assert.deepEqual(afterPageReload, wrote);
    if (levelContainer) {
      const savedLevel = await game.locator('body').evaluate(async (_body, name) => localforage.createInstance({ name }).getItem('SMC_Level0'), levelContainer);
      assert.equal(JSON.parse(savedLevel).style, 1);
    }
    console.log('Actual Construct storage API persisted a diagnostic value across sandboxed remounts and host reload.');
    console.log('Renderer fixture only: testing in a real PenguinMod project is still required.');
  } finally { if (browser) await browser.close(); server.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
