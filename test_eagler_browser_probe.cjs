'use strict';
/* Optional real-Chromium diagnostic, not a save/reload acceptance test.
 * Install playwright-core separately and set EAGLER_CHROMIUM to its executable.
 * It opens only a temporary localhost origin and keeps the loader sandbox intact.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = __dirname;
const executablePath = process.env.EAGLER_CHROMIUM;
if (!executablePath) throw new Error('Set EAGLER_CHROMIUM to a Chromium executable.');

(async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/host.js') {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      fs.createReadStream(path.join(root, 'penguinmod_repo_game_loader.js')).pipe(res);
    } else if (req.url.startsWith('/loader.html')) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      fs.createReadStream(path.join(root, 'loader.html')).pipe(res);
    } else if (req.url === '/host.html') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end('<!doctype html><title>Local bridge test</title>');
    } else { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true, args: [
      '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'
    ] });
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    // Test the proposed interception technique in an opaque-origin sandbox,
    // independently of the game; this does not establish game compatibility.
    const workerProbe = await page.evaluate(async () => {
      function child() {
        const blobs = new Map();
        const createURL = URL.createObjectURL.bind(URL);
        URL.createObjectURL = blob => { const url = createURL(blob); blobs.set(url, blob); return url; };
        const OriginalWorker = Worker;
        const shim = `self.addEventListener('message', e => {
          if (!e.data || !e.data.__probeInit) return;
          e.stopImmediatePropagation();
          const port = e.ports[0];
          port.onmessage = ev => {
            const bytes = ev.data.bytes;
            port.postMessage({bytes, fromWorker:true}, [bytes]);
          };
        });\n`;
        const script = `self.addEventListener('message', e => {
          if (e.data && e.data.boot) self.postMessage({booted:true});
        });`;
        const serverURL = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
        let wrappedCount = 0;
        window.Worker = function(url, options) {
          let actual = url;
          if (url === serverURL && blobs.has(url)) {
            actual = createURL(new Blob([shim, blobs.get(url)], { type: 'text/javascript' }));
            wrappedCount++;
          }
          const worker = new OriginalWorker(actual, options);
          if (url === serverURL) {
            const channel = new MessageChannel();
            worker.probePort = channel.port1;
            worker.postMessage({__probeInit:true}, [channel.port2]);
          }
          return worker;
        };
        const worker = new Worker(serverURL);
        const unrelatedURL = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
        const unrelated = new Worker(unrelatedURL);
        const results = { wrappedCount, booted: false, unrelatedBooted: false, data: null };
        function finish() {
          if (!results.booted || !results.unrelatedBooted || !results.data) return;
          worker.terminate(); unrelated.terminate();
          parent.postMessage({__workerProbeResult:results}, '*');
        }
        worker.addEventListener('message', e => { results.booted = !!e.data.booted; finish(); });
        unrelated.addEventListener('message', e => { results.unrelatedBooted = !!e.data.booted; finish(); });
        worker.probePort.onmessage = e => { results.data = Array.from(new Uint8Array(e.data.bytes)); finish(); };
        worker.postMessage({boot:true});
        unrelated.postMessage({boot:true});
        const bytes = new Uint8Array([0, 128, 255]).buffer;
        worker.probePort.postMessage({bytes}, [bytes]);
      }
      return new Promise((resolve, reject) => {
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts');
        const timeout = setTimeout(() => { frame.remove(); reject(new Error('Worker shim probe timed out')); }, 10000);
        function receive(event) {
          if (event.source !== frame.contentWindow || !event.data || !event.data.__workerProbeResult) return;
          clearTimeout(timeout); window.removeEventListener('message', receive); frame.remove();
          resolve(event.data.__workerProbeResult);
        }
        window.addEventListener('message', receive);
        frame.srcdoc = '<script>(' + child.toString() + ')()<\/script>';
        document.body.appendChild(frame);
      });
    });
    assert.deepEqual(workerProbe, { wrappedCount: 1, booted: true, unrelatedBooted: true, data: [0, 128, 255] });
    console.log('Opaque-origin worker bootstrap/MessageChannel proof of concept passed.');
    const messages = [];
    let fetched = false;
    page.on('console', msg => messages.push(msg.text()));
    await page.route('**/raw.githubusercontent.com/**/eaglercraft-26.2-0.5.html', async route => {
      fetched = true;
      await route.abort();
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/loader.html?5&size=large`);
    const notice = page.locator('#notice');
    await notice.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await notice.innerText(), /requires the PenguinMod host bridge/);
    assert.equal(fetched, false);
    assert(!messages.some(message => /Using RAMDisk filesystem/.test(message)));
    console.log('ID 5 is blocked before game fetch when no persistent host is available.');

    // Exercise the real host component and a sandboxed srcdoc launcher. This
    // is a minimal test harness, not the missing PenguinMod extension.
    await page.goto(`http://127.0.0.1:${server.address().port}/host.html`);
    await page.addScriptTag({ url: '/host.js' });
    await page.evaluate(async () => {
      const html = await (await fetch('/loader.html')).text();
      const frame = document.createElement('iframe');
      frame.name = 'penguinmod-game:5:size=large';
      frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock');
      document.body.appendChild(frame);
      window.bridge = EaglerId5HostStorage.createHostBridge({ hostWindow: window, indexedDB, IDBKeyRange });
      window.bridge.setActiveFrame(frame.contentWindow, crypto.randomUUID());
      frame.srcdoc = html;
    });
    const embeddedNotice = page.frameLocator('iframe').locator('#notice');
    await embeddedNotice.waitFor({ state: 'visible', timeout: 15000 });
    await embeddedNotice.filter({ hasText: 'adapter is not connected yet' }).waitFor({ state: 'visible', timeout: 15000 });
    const dbNames = await page.evaluate(async () => (await indexedDB.databases()).map(db => db.name));
    assert(dbNames.includes('pm_repo_game_loader_eagler_storage_v1'));
    assert.equal(fetched, false);
    assert(!messages.some(message => /Using RAMDisk filesystem/.test(message)));
    console.log('Sandboxed loader completed a real IndexedDB host preflight and remained blocked without adapters.');
    console.log('This is a fail-closed diagnostic; the game cannot yet launch and persistence was not tested.');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
