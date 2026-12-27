'use strict';
// Loader and host integration tests with a simulated sandboxed game frame.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync(require('node:path').join(__dirname, '..', '..', 'loader.html'), 'utf8');

test('loader script parses and preserves ID 5 mapping and sandbox', () => {
  const outer = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/i);
  assert.ok(outer);
  new vm.Script(outer[1]);
  assert.match(outer[1], /\{\s*id:\s*'5',\s*path:\s*'eaglercraft-26\.2-0\.5\.html'/);
  const frame = html.match(/<iframe id="game"[^>]*>/i);
  assert.ok(frame);
  assert.match(frame[0], /sandbox=/);
  assert.doesNotMatch(frame[0], /allow-same-origin/);
});



test('new development files are not discovered as games', async () => {
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/i)[1];
  const files = [
    'eaglercraft-26.2-0.5.html', 'loader.html', 'penguinmod_repo_game_loader.js',
    'package.json', 'package-lock.json', '.gitignore', 'README_eagler_id5_storage.md',
    'tests/eagler/loader-runtime.test.cjs', 'tests/eagler/storage-bridge.test.cjs', 'scripts/eagler/test_eagler_browser_probe.cjs',
    'eagler_id5_indexeddb_adapter.js', 'eagler_id5_runtime.js', 'penguinmod_repo_game_loader_extension.js',
    'tests/eagler/indexeddb-adapter.test.cjs', 'scripts/eagler/test_eagler_actual_game_probe.cjs', 'scripts/eagler/test_eagler_extension_probe.cjs',
    'new-game.html'
  ];
  const context = {
    Blob, TextEncoder, URL, URLSearchParams, AbortController, setTimeout, clearTimeout,
    window: { location: { search: '' }, addEventListener() {} },
    document: { getElementById() { return {}; } },
    fetch: async () => ({ ok: true, json: async () => ({ tree: files.map(path => ({ type: 'blob', path })) }) })
  };
  vm.runInNewContext(script.replace('  initializeLoader();', '  globalThis.discoverGameCatalog = discoverGameCatalog;'), context);
  const catalog = await context.discoverGameCatalog();
  assert.equal(catalog['5'].path, 'eaglercraft-26.2-0.5.html');
  assert.deepEqual(Array.from(Object.values(catalog), value => value.path).sort(),
    ['eaglercraft-26.2-0.5.html', 'new-game.html'].sort());
});

test('ID 5 preflights, injects runtime and relays binary data through the registered host', async () => {
  const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
  const { createHostBridge } = require('../../penguinmod_repo_game_loader.js');
  let hostListener;
  const listeners = new Set();
  const replies = [];
  const notice = {};
  let prepared;
  const TestURL = class extends URL {};
  TestURL.createObjectURL = blob => { prepared = blob; return 'blob:test'; };
  TestURL.revokeObjectURL = () => {};
  const hostWindow = {
    addEventListener(type, listener) { if (type === 'message') hostListener = listener; },
    removeEventListener() {}
  };
  const parent = { postMessage(data) { queueMicrotask(() => hostListener({ source: child, data })); } };
  const child = {
    location: { search: '?5&large=1' }, parent, crypto: require('node:crypto').webcrypto,
    addEventListener(type, listener) { if (type === 'message') listeners.add(listener); },
    removeEventListener(type, listener) { if (type === 'message') listeners.delete(listener); },
    postMessage(data) { queueMicrotask(() => { for (const listener of [...listeners]) listener({ source: parent, data }); }); }
  };
  const gameWindow = { postMessage(data) { replies.push(data); } };
  const frame = { contentWindow: gameWindow, sandbox: new Set() };
  const host = createHostBridge({ hostWindow, indexedDB: new IDBFactory(), IDBKeyRange });
  host.setActiveFrame(child, 'unpredictable-host-channel-for-test');
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/i)[1];
  const context = {
    Blob, TextEncoder, URL: TestURL, URLSearchParams, AbortController, setTimeout, clearTimeout, Uint8Array, ArrayBuffer,
    window: child,
    document: { getElementById(id) { return id === 'notice' ? notice : frame; } },
    fetch: async url => {
      if (url.includes('eagler_id5_')) return new Response(fs.readFileSync(require('node:path').join(__dirname, '..', '..', new URL(url).pathname.split('/').pop()), 'utf8'));
      return new Response('<html><head></head><body><!--' + 'x'.repeat(140000) + '--></body></html>');
    }
  };
  vm.runInNewContext(script.replace('  initializeLoader();', '  globalThis.loadGame = loadGame; globalThis.getSession = () => activeEaglerSession;'), context);
  try {
    await context.loadGame('5', { url: 'https://example.test/game.html', path: 'eaglercraft-26.2-0.5.html', name: 'ID 5' });
    assert.equal(frame.src, 'blob:test');
    assert.ok(frame.sandbox.has('allow-pointer-lock'));
    assert.ok(!frame.sandbox.has('allow-same-origin'));
    const output = await prepared.text();
    assert.ok(output.includes('EaglerId5Runtime.installGame('));
    assert.ok(output.includes('createAdapter'));
    const session = context.getSession();
    const send = (source, data) => { for (const listener of [...listeners]) listener({ source, data }); };
    send({}, { type: 'pm-id5-request', secret: session.secret, id: 1, op: 'pref-put', payload: { key: 'x', value: 'forged' } });
    send(gameWindow, { type: 'pm-id5-request', secret: 'wrong', id: 1, op: 'pref-put', payload: { key: 'x', value: 'forged' } });
    send(gameWindow, { type: 'pm-id5-request', secret: session.secret, id: 1, op: 'put', payload: { databaseName: 'world', path: 'level.dat', bytes: new Uint8Array([7, 9]).buffer } });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(replies.length, 1);
    assert.equal(replies[0].id, 1);
    send(gameWindow, { type: 'pm-id5-request', secret: session.secret, id: 2, op: 'get', payload: { databaseName: 'world', path: 'level.dat' } });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(Array.from(new Uint8Array(replies[1].result)), [7, 9]);
    assert.equal(session.lastGameId, 2);
    send(gameWindow, { type: 'pm-id5-request', secret: session.secret, id: 3, op: 'pref-put', payload: { key: 'invalid', value: 42 } });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(frame.src, 'about:blank');
    assert.match(notice.textContent, /persistent storage failed/i);
    assert.equal(context.getSession(), null);
  } finally { host.dispose(); }
});

test('mesh worker optimization is bounded by hardware and respects game options', () => {
  const { installMeshOptimization } = require('../../eagler_id5_runtime.js');
  const capable = { hardwareConcurrency: 8, deviceMemory: 8 };
  for (const hardware of [{ hardwareConcurrency: 4, deviceMemory: 8 },
    { hardwareConcurrency: 16, deviceMemory: 4 }, { hardwareConcurrency: 16 }]) {
    const target = {};
    assert.equal(installMeshOptimization(target, hardware), false);
    target.eaglercraftXOpts = { meshWorkers: true, meshWorkerCount: -1 };
    assert.equal(target.eaglercraftXOpts.meshWorkerCount, -1);
  }
  const target = {};
  assert.equal(installMeshOptimization(target, capable), true);
  target.eaglercraftXOpts = { meshWorkers: true, meshWorkerCount: -1 };
  assert.equal(target.eaglercraftXOpts.meshWorkerCount, 2);
  assert.equal(Object.getOwnPropertyDescriptor(target, 'eaglercraftXOpts').writable, true);
  for (const options of [{ meshWorkers: false, meshWorkerCount: -1 },
    { meshWorkers: true, meshWorkerCount: 4 }]) {
    const other = {};
    installMeshOptimization(other, capable);
    other.eaglercraftXOpts = options;
    assert.strictEqual(other.eaglercraftXOpts, options);
    assert.notEqual(other.eaglercraftXOpts.meshWorkerCount, 2);
  }
  const existing = { eaglercraftXOpts: { meshWorkerCount: 1 } };
  assert.equal(installMeshOptimization(existing, capable), false);
  assert.equal(existing.eaglercraftXOpts.meshWorkerCount, 1);
});

test('preference storage supports the Storage API and forwards writes', () => {
  const { storage } = require('../../eagler_id5_runtime.js');
  const writes = [];
  const prefs = storage({ volume: '0.4' }, (op, payload) => writes.push({ op, payload }));
  assert.equal(prefs.getItem('volume'), '0.4');
  prefs.sound = 2;
  assert.equal(prefs.getItem('sound'), '2');
  delete prefs.volume;
  assert.equal(prefs.length, 1);
  prefs.clear();
  assert.deepEqual(writes.map(x => x.op), ['pref-put', 'pref-delete', 'pref-clear']);
});

test('ID 5 without an embedding host fails closed before fetching the game', async () => {
  const notice = {};
  let fetched = false;
  const child = { location: { search: '' }, addEventListener() {}, removeEventListener() {} };
  child.parent = child;
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/i)[1];
  const context = { Blob, TextEncoder, URL, URLSearchParams, AbortController, setTimeout, clearTimeout,
    window: child, document: { getElementById(id) { return id === 'notice' ? notice : { sandbox: new Set() }; } },
    fetch() { fetched = true; } };
  vm.runInNewContext(script.replace('  initializeLoader();', '  globalThis.loadGame = loadGame;'), context);
  await context.loadGame('5', { url: 'https://example.test/game.html', path: 'eaglercraft-26.2-0.5.html' });
  assert.equal(fetched, false);
  assert.match(notice.textContent, /requires the PenguinMod host bridge/);
  assert.equal(notice.hidden, false);
});

test('ID 5 preflight ignores forged replies and propagates host storage failure', async () => {
  const listeners = new Set();
  const protocol = 'pm-eagler-storage-v1';
  const namespace = 'eaglercraft-26.2-0.5';
  const channel = 'valid-preflight-test-channel';
  const child = { location: { search: '' },
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); } };
  const deliver = (source, data) => { for (const listener of [...listeners]) listener({ source, data }); };
  const parent = { postMessage(message) {
    if (message.type === 'ready') queueMicrotask(() => {
      deliver({}, { protocol, namespace, type: 'connect', channel });
      deliver(parent, { protocol, namespace: 'wrong', type: 'connect', channel });
      deliver(parent, { protocol, namespace, type: 'connect', channel });
    });
    if (message.type === 'request') queueMicrotask(() => {
      const good = { protocol, namespace, type: 'response', channel, id: 1, ok: true, result: { forged: 'yes' } };
      deliver({}, good);
      deliver(parent, { ...good, channel: 'wrong' });
      deliver(parent, { ...good, id: 2 });
      deliver(parent, { ...good, ok: false, error: 'storage unavailable' });
    });
  } };
  child.parent = parent;
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/i)[1];
  const context = { Blob, TextEncoder, URL, URLSearchParams, AbortController, setTimeout, clearTimeout,
    window: child, document: { getElementById() { return {}; } } };
  vm.runInNewContext(script.replace('  initializeLoader();', '  globalThis.preflightEaglerStorage = preflightEaglerStorage;'), context);
  await assert.rejects(context.preflightEaglerStorage(), /storage unavailable/);
});
