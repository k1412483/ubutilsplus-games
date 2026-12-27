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

const root = require('node:path').resolve(__dirname, '..', '..');
const executablePath = process.env.EAGLER_CHROMIUM;
if (!executablePath) throw new Error('Set EAGLER_CHROMIUM to a Chromium executable.');

(async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/host.js' || req.url === '/adapter.js') {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      const file = req.url === '/host.js' ? 'penguinmod_repo_game_loader.js' : 'eagler_id5_indexeddb_adapter.js';
      fs.createReadStream(path.join(root, file)).pipe(res);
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
    await page.route('**/raw.githubusercontent.com/**/eagler_id5_*.js', route => route.abort());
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
    await embeddedNotice.filter({ hasText: 'could not be loaded' }).waitFor({ state: 'visible', timeout: 15000 });
    const dbNames = await page.evaluate(async () => (await indexedDB.databases()).map(db => db.name));
    assert(dbNames.includes('pm_repo_game_loader_eagler_storage_v1'));
    assert.equal(fetched, false);
    assert(!messages.some(message => /Using RAMDisk filesystem/.test(message)));
    console.log('Sandboxed loader completed real IndexedDB preflight and failed closed when components were unavailable.');

    // Exercise the experimental adapter in separate opaque-origin frames,
    // closing and reopening the frame against the host's real IndexedDB.
    const adapterResults = await page.evaluate(async () => {
      const adapterSource = await (await fetch('/adapter.js')).text();
      function client(config) {
        const { channel, phase } = config;
        const protocol = 'pm-eagler-storage-v1';
        const namespace = 'eaglercraft-26.2-0.5';
        let id = 0;
        const pending = new Map();
        addEventListener('message', event => {
          const data = event.data;
          if (event.source !== parent || !data || data.protocol !== protocol || data.namespace !== namespace ||
              data.channel !== channel || data.type !== 'response' || !pending.has(data.id)) return;
          const pair = pending.get(data.id); pending.delete(data.id);
          data.ok ? pair.resolve(data.result) : pair.reject(new Error(data.error));
        });
        function rpc(op, payload) {
          return new Promise((resolve, reject) => {
            const requestId = ++id;
            pending.set(requestId, { resolve, reject });
            const transfers = [];
            for (const item of (payload.operations || [])) if (item.bytes instanceof ArrayBuffer) transfers.push(item.bytes);
            parent.postMessage({ ...payload, protocol, namespace, channel, type: 'request', id: requestId, op }, '*', transfers);
          });
        }
        function done(result) { parent.postMessage({ fixtureResult: result }, '*'); }
        if (phase === 'worker-read') {
          // This is a small test worker, not the packaged game worker.
          function workerEntry() {
            self.addEventListener('message', event => {
              if (!event.data || !event.data.fixtureInit) return;
              event.stopImmediatePropagation();
              const port = event.ports[0];
              let id = 0;
              const pending = new Map();
              port.onmessage = reply => {
                const data = reply.data;
                const pair = pending.get(data.id);
                if (!pair) return;
                pending.delete(data.id);
                data.ok ? pair.resolve(data.result) : pair.reject(new Error(data.error));
              };
              function rpc(op, payload) {
                return new Promise((resolve, reject) => {
                  const requestId = ++id;
                  pending.set(requestId, { resolve, reject });
                  port.postMessage({ kind: 'request', id: requestId, op, payload });
                });
              }
              function done(result) { port.postMessage({ kind: 'done', result }); }
              const adapter = EaglerId5IndexedDB.createAdapter({ rpc, onFatal: error => done({ error: error.message }) });
              const request = adapter.open('browser-fixture-worlds', 1);
              request.addEventListener('success', () => {
                const tx = request.result.transaction('filesystem', 'readonly');
                const get = tx.objectStore('filesystem').get(['worlds/test/level.dat']);
                get.addEventListener('success', () => done({ phase: 'worker-read', bytes: Array.from(new Uint8Array(get.result.data)) }));
                tx.addEventListener('abort', () => done({ error: tx.error.message }));
              });
              request.addEventListener('error', () => done({ error: request.error.message }));
            });
          }
          const blob = new Blob([config.workerSource, '\n(', workerEntry.toString(), ')()'], { type: 'text/javascript' });
          const url = URL.createObjectURL(blob);
          const worker = new Worker(url);
          const pair = new MessageChannel();
          pair.port1.onmessage = async event => {
            const data = event.data;
            if (data.kind === 'done') { worker.terminate(); URL.revokeObjectURL(url); done(data.result); return; }
            if (data.kind !== 'request') return;
            try {
              const value = await rpc(data.op, data.payload);
              pair.port1.postMessage({ id: data.id, ok: true, result: value }, value instanceof ArrayBuffer ? [value] : []);
            } catch (error) { pair.port1.postMessage({ id: data.id, ok: false, error: error.message }); }
          };
          worker.postMessage({ fixtureInit: true }, [pair.port2]);
          return;
        }
        const adapter = EaglerId5IndexedDB.createAdapter({ rpc, onFatal: error => done({ error: error.message }) });
        const request = adapter.open('browser-fixture-worlds', 1);
        request.addEventListener('upgradeneeded', () => request.result.createObjectStore('filesystem', { keyPath: 'path' }));
        request.addEventListener('error', () => done({ error: request.error.message }));
        request.addEventListener('success', () => {
          const db = request.result;
          const tx = db.transaction('filesystem', phase === 'write' ? 'readwrite' : 'readonly');
          const store = tx.objectStore('filesystem');
          if (phase === 'write') {
            store.put({ path: ['worlds/test/level.dat'], data: new Uint8Array([0, 128, 255]).buffer });
            tx.addEventListener('complete', () => done({ phase, saved: true }));
          } else {
            const get = store.get(['worlds/test/level.dat']);
            get.addEventListener('success', () => done({ phase, bytes: Array.from(new Uint8Array(get.result.data)) }));
          }
          tx.addEventListener('abort', () => done({ error: tx.error.message }));
        });
      }
      async function run(phase) {
        const channel = crypto.randomUUID();
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts');
        document.body.appendChild(frame);
        bridge.setActiveFrame(frame.contentWindow, channel);
        const outcome = new Promise((resolve, reject) => {
          const timer = setTimeout(() => { window.removeEventListener('message', receive); reject(new Error('Adapter fixture timed out')); }, 10000);
          function receive(event) {
            if (event.source !== frame.contentWindow || !event.data || !event.data.fixtureResult) return;
            clearTimeout(timer); window.removeEventListener('message', receive); resolve(event.data.fixtureResult);
          }
          window.addEventListener('message', receive);
        });
        frame.srcdoc = '<script>' + adapterSource + '\n(' + client.toString() + ')(' + JSON.stringify({ channel, phase, workerSource: adapterSource }) + ')<\/script>';
        try { return await outcome; } finally { frame.remove(); bridge.clearActiveFrame(); }
      }
      return [await run('write'), await run('read'), await run('worker-read')];
    });
    assert.deepEqual(adapterResults, [
      { phase: 'write', saved: true },
      { phase: 'read', bytes: [0, 128, 255] },
      { phase: 'worker-read', bytes: [0, 128, 255] }
    ]);
    console.log('Experimental adapter reopened fixture bytes across sandboxed frames and a worker with real IndexedDB.');
    console.log('Fixture diagnostic only; real PenguinMod acceptance remains separate.');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
