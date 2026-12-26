'use strict';
// Baseline invariants only: see TODOs for the missing end-to-end bridge.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync(require('node:path').join(__dirname, 'loader.html'), 'utf8');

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

test.todo('ID 5 client adapter, worker integration and ArrayBuffer relay are implemented');

test('new development files are not discovered as games', async () => {
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/i)[1];
  const files = [
    'eaglercraft-26.2-0.5.html', 'loader.html', 'penguinmod_repo_game_loader.js',
    'package.json', 'package-lock.json', '.gitignore', 'README_eagler_id5_storage.md',
    'test_loader_runtime.cjs', 'test_eagler_storage_bridge.cjs', 'test_eagler_browser_probe.cjs',
    'eagler_id5_indexeddb_adapter.js', 'test_eagler_idb_adapter.cjs', 'test_eagler_actual_game_probe.cjs',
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

test('ID 5 preflight reaches the registered host but does not launch without adapters', async () => {
  const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
  const { createHostBridge } = require('./penguinmod_repo_game_loader.js');
  let hostListener;
  const listeners = new Set();
  const messages = [];
  const notice = {};
  let fetched = false;
  const hostWindow = {
    addEventListener(type, listener) { if (type === 'message') hostListener = listener; },
    removeEventListener() {}
  };
  const parent = { postMessage(data) {
    messages.push(data);
    queueMicrotask(() => hostListener({ source: child, data }));
  } };
  const child = {
    location: { search: '' }, parent,
    addEventListener(type, listener) { if (type === 'message') listeners.add(listener); },
    removeEventListener(type, listener) { if (type === 'message') listeners.delete(listener); },
    postMessage(data) { queueMicrotask(() => { for (const listener of [...listeners]) listener({ source: parent, data }); }); }
  };
  const host = createHostBridge({ hostWindow, indexedDB: new IDBFactory(), IDBKeyRange });
  host.setActiveFrame(child, 'unpredictable-host-channel-for-test');
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/i)[1];
  const context = {
    Blob, TextEncoder, URL, URLSearchParams, AbortController, setTimeout, clearTimeout,
    window: child,
    document: { getElementById(id) { return id === 'notice' ? notice : {}; } },
    fetch() { fetched = true; throw new Error('Unexpected game fetch'); }
  };
  vm.runInNewContext(script.replace('  initializeLoader();', '  globalThis.loadGame = loadGame;'), context);
  try {
    await context.loadGame('5', { url: 'https://example.test/game.html', path: 'eaglercraft-26.2-0.5.html' });
    assert.equal(fetched, false);
    assert.match(notice.textContent, /adapter is not connected yet/);
    assert.equal(notice.hidden, false);
    assert.ok(messages.some(m => m.type === 'ready'));
    assert.ok(messages.some(m => m.type === 'request' && m.op === 'preflight' && m.id === 1));
  } finally { host.dispose(); }
});

test('ID 5 without an embedding host fails closed before fetching the game', async () => {
  const notice = {};
  let fetched = false;
  const child = { location: { search: '' }, addEventListener() {}, removeEventListener() {} };
  child.parent = child;
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/i)[1];
  const context = { Blob, TextEncoder, URL, URLSearchParams, AbortController, setTimeout, clearTimeout,
    window: child, document: { getElementById(id) { return id === 'notice' ? notice : {}; } },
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
