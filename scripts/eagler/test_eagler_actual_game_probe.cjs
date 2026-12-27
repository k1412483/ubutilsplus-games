"use strict";
/*
 * OPTIONAL DIAGNOSTIC — uses the actual loader with a fixture host, not PenguinMod.
 * It uses a fresh isolated browser context, not real saves. Software WebGL is slow.
 * Requires playwright-core and EAGLER_CHROMIUM.
 */
const fs = require("fs");
const http = require("http");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { chromium } = require("playwright-core");
const root = require('node:path').resolve(__dirname, '..', '..');
if (!process.env.EAGLER_CHROMIUM)
  throw new Error("Set EAGLER_CHROMIUM to a Chromium executable.");
const channel = crypto.randomBytes(24).toString('hex');
// Serve the checked-in loader unchanged; the host frame is a fixture, not PenguinMod.
const loader = fs.readFileSync(root + '/loader.html', 'utf8');
(async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/host.js") {
      res.setHeader("Content-Type", "text/javascript");
      fs.createReadStream(root + "/penguinmod_repo_game_loader.js").pipe(res);
    } else if (req.url === "/loader.html") {
      res.setHeader("Content-Type", "text/html");
      res.end(loader);
    } else {
      res.setHeader("Content-Type", "text/html");
      res.end("<!doctype html><title>Experiment</title>");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const browser = await chromium.launch({
    executablePath: process.env.EAGLER_CHROMIUM,
    headless: true,
    args: [
      "--no-sandbox",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
    ],
  });
  const page = await browser.newPage({
    viewport: { width: 1000, height: 800 },
  });
  if (process.env.EAGLER_PROBE_MESH_PREWARM === '1') {
    // Exercise the capable-device path without relying on the host's hardware.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'hardwareConcurrency', { configurable: true, value: 8 });
      Object.defineProperty(navigator, 'deviceMemory', { configurable: true, value: 8 });
    });
  }
  const logs = [];
  page.on("console", (m) => {
    logs.push(m.text());
    if (
      /FIXTURE|filesystem|worker|boot OK|exception|fail|RAMDisk/i.test(m.text())
    )
      console.log("LOG", m.text().slice(0, 350));
  });
  page.on("pageerror", (e) => console.log("ERROR", e.message));
  page.on("worker", (w) => console.log("WORKER", w.url()));
  await page.route(
    "**/raw.githubusercontent.com/**/eaglercraft-26.2-0.5.html",
    (route) =>
      route.fulfill({
        status: 200,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Content-Type": "text/html",
        },
        body: fs.readFileSync(root + "/eaglercraft-26.2-0.5.html"),
      }),
  );
  await page.route('**/raw.githubusercontent.com/**/eagler_id5_*.js', route => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    if (!['eagler_id5_indexeddb_adapter.js', 'eagler_id5_runtime.js'].includes(name)) return route.abort();
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/javascript' }, body: fs.readFileSync(root + '/' + name) });
  });
  await page.goto(`http://127.0.0.1:${port}/`);
  async function mountLoader() {
    await page.addScriptTag({ url: "/host.js" });
    await page.evaluate(async (channel) => {
    const html = await (await fetch("/loader.html")).text();
    let f = document.createElement("iframe");
    f.name = "penguinmod-game:5:size=large";
    f.setAttribute(
      "sandbox",
      "allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock",
    );
    Object.assign(f.style, {
      position: "fixed",
      inset: "0",
      width: "100%",
      height: "100%",
      border: "0",
    });
    document.body.appendChild(f);
    window.bridge = EaglerId5HostStorage.createHostBridge({
      hostWindow: window,
      indexedDB,
      IDBKeyRange,
    });
    bridge.setActiveFrame(f.contentWindow, channel);
      f.srcdoc = html;
    }, channel);
  }
  await mountLoader();
  await page.waitForTimeout(30000);
  await page.mouse.click(500, 665);
  await page.waitForTimeout(1600);
  await page.mouse.click(500, 590);
  await page.waitForTimeout(2000);
  await page.mouse.click(500, 372);
  await page.waitForTimeout(25000);
  if (process.env.EAGLER_PROBE_MESH_PREWARM === '1') {
    // The runtime no longer forces a mesh worker count from hardware hints;
    // the game's adaptive pool (starting at one worker) decides for itself.
    assert(!logs.some(line => /\(explicit override\)/.test(line)), 'Mesh worker count was forced instead of left adaptive');
    assert(!logs.some(line => /prewarm: starting 2 mesh worker/.test(line)), 'Two mesh workers were prewarmed despite the adaptive default');
    console.log('Actual game kept its adaptive mesh worker pool with simulated capable-device hints.');
    await browser.close();
    server.close();
    return;
  }
  await page.mouse.click(500, 300);
  await page.waitForTimeout(4000);
  await page.mouse.click(250, 750);
  await page.waitForTimeout(110000);
  if (process.env.EAGLER_PROBE_SCREENSHOT)
    await page.screenshot({ path: process.env.EAGLER_PROBE_SCREENSHOT });
  if (process.env.EAGLER_PROBE_SAVE) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(4000);
    await page.mouse.click(500, 490); // Save and Quit to Title
    await page.waitForTimeout(30000);
    if (process.env.EAGLER_PROBE_SAVE_SCREENSHOT)
      await page.screenshot({ path: process.env.EAGLER_PROBE_SAVE_SCREENSHOT });
  }
  if (process.env.EAGLER_PROBE_RELOAD) {
    if (!process.env.EAGLER_PROBE_SAVE) throw new Error('EAGLER_PROBE_RELOAD requires EAGLER_PROBE_SAVE.');
    assert(logs.some(x => x.includes('Worker reported the server has stopped')), 'Expected save and quit to finish');
    await page.reload();
    await mountLoader();
    await page.waitForTimeout(30000);
    await page.mouse.click(500, 665);
    await page.waitForTimeout(1600);
    await page.mouse.click(500, 590);
    await page.waitForTimeout(2000);
    await page.mouse.click(500, 372);
    await page.waitForTimeout(25000);
    if (process.env.EAGLER_PROBE_RELOAD_SCREENSHOT)
      await page.screenshot({ path: process.env.EAGLER_PROBE_RELOAD_SCREENSHOT });
    await page.mouse.click(500, 190);
    await page.waitForTimeout(1500);
    await page.mouse.click(250, 675); // Play Selected World
    await page.waitForTimeout(75000);
    if (process.env.EAGLER_PROBE_REOPEN_SCREENSHOT)
      await page.screenshot({ path: process.env.EAGLER_PROBE_REOPEN_SCREENSHOT });
    assert(logs.filter(x => x.includes("Worker received StartServer for world 'New World'")).length >= 2,
      'Expected the saved world to start again after reload');
    assert(logs.filter(x => x.includes("World 'New World' data loaded")).length >= 2,
      'Expected worker world data to load again after reload');
    console.log('Diagnostic reopened the saved world after reloading the host page.');
  }
  const keys = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open("pm_repo_game_loader_eagler_storage_v1");
        req.onsuccess = () => {
          const tx = req.result.transaction("files");
          const r = tx.objectStore("files").getAllKeys();
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        };
        req.onerror = () => reject(req.error);
      }),
  );
  assert(
    keys.some((k) => String(k[2]) === "worlds/New World/level.dat"),
    "Expected level.dat in the host database",
  );
  assert(
    logs.some((x) => x.includes("World 'New World' data loaded")),
    "Expected worker world loading",
  );
  assert(
    !logs.some((x) =>
      /Using RAMDisk filesystem|persistent storage failed/i.test(x),
    ),
    "Storage fell back or the adapter failed",
  );
  console.log(process.env.EAGLER_PROBE_RELOAD
    ? 'Diagnostic persisted level.dat; actual PenguinMod integration and preferences remain unverified.'
    : 'Diagnostic worker wrote level.dat; save/reload remains unverified.');
  await browser.close();
  server.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
