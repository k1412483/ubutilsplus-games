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
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (!req.url.startsWith('/loader.html')) { res.writeHead(404); res.end(); return; }
    fs.createReadStream(path.join(root, 'loader.html')).pipe(res);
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
    page.on('console', msg => messages.push(msg.text()));
    page.on('pageerror', error => messages.push('PAGEERROR: ' + error.message));
    let workers = 0;
    page.on('worker', () => { workers++; });
    await page.route('**/raw.githubusercontent.com/**/eaglercraft-26.2-0.5.html', route => route.fulfill({
      status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/html' },
      body: fs.readFileSync(path.join(root, 'eaglercraft-26.2-0.5.html'))
    }));
    await page.goto(`http://127.0.0.1:${server.address().port}/loader.html?5&size=large`);
    async function waitForLog(pattern, timeout = 60000) {
      const start = Date.now();
      while (!messages.some(message => pattern.test(message))) {
        if (Date.now() - start >= timeout) throw new Error(`Timed out waiting for ${pattern}. Recent logs:\n${messages.slice(-20).join('\n')}`);
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    }
    await waitForLog(/Using RAMDisk filesystem for database "worlds"/);
    assert(messages.some(message => /SecurityError: Failed to execute 'open' on 'IDBFactory'/.test(message)));
    console.log('Observed opaque-origin IndexedDB denial and worlds RAM fallback in ID 5.');
    if (process.argv.includes('--worker')) {
      // This build starts at profile setup in a fresh temporary browser context.
      // Pixel coordinates correspond to the viewport above; UI changes may require updates.
      await waitForLog(/eagler-present: fullscreen-quad present pipeline ready/);
      await page.waitForTimeout(2500);
      await page.mouse.click(500, 665); // Profile: Done
      await page.waitForTimeout(1200);
      await page.mouse.click(500, 590); // Default username: Continue Anyway
      await page.waitForTimeout(1200);
      await page.mouse.click(500, 372); // Singleplayer
      await waitForLog(/Worker thread reported boot OK/, 90000);
      assert(messages.some(message => /serverWorker mode ENABLED/.test(message)));
      assert(messages.filter(message => /Using RAMDisk filesystem for database "worlds"/.test(message)).length >= 2,
        'Expected both page and server-worker worlds fallbacks');
      assert(workers > 0);
      console.log('Observed server-worker boot and a separate worlds RAM fallback.');
    }
    console.log('This is a baseline diagnostic; persistence and save/reload were not tested.');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
