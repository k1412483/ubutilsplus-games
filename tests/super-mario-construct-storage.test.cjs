'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const { createHostBridge, PROTOCOL } = require('../super_mario_construct_storage.js');

function setup(indexedDB) {
  let listener;
  let id = 0;
  const pending = new Map();
  const hostWindow = { addEventListener(_type, fn) { listener = fn; }, removeEventListener() {} };
  const source = { postMessage(data) { const done = pending.get(data.id); if (done) { pending.delete(data.id); done(data); } } };
  const bridge = createHostBridge({ hostWindow, indexedDB, IDBKeyRange });
  const channel = 'test-random-channel-long';
  bridge.setActiveFrame(source, channel);
  return {
    bridge,
    send(op, fields = {}) {
      const next = ++id;
      return new Promise(resolve => {
        pending.set(next, resolve);
        listener({ source, data: { ...fields, protocol: PROTOCOL, type: 'request', channel, id: next, op } });
      });
    },
    inject(event) { listener(event); }, source, channel
  };
}
function ok(response) { assert.equal(response.ok, true, response.error); return response.result; }

test('Super Mario Construct host persists structured values across sessions', async () => {
  const factory = new IDBFactory();
  let host = setup(factory);
  ok(await host.send('preflight'));
  ok(await host.send('set', { container: 'smc', key: 'SMC_Settings', value: { sound: 2, bytes: new Uint8Array([1, 2]) } }));
  ok(await host.send('set', { container: 'other', key: 'SMC_Settings', value: 'separate' }));
  assert.deepEqual(ok(await host.send('keys', { container: 'smc' })), ['SMC_Settings']);
  host.bridge.dispose();
  host = setup(factory);
  assert.deepEqual(ok(await host.send('get', { container: 'smc', key: 'SMC_Settings' })), { sound: 2, bytes: new Uint8Array([1, 2]) });
  ok(await host.send('clear', { container: 'smc' }));
  assert.equal(ok(await host.send('get', { container: 'other', key: 'SMC_Settings' })), 'separate');
  host.bridge.dispose();
});

test('invalid operations fail and forged messages are ignored', async () => {
  const host = setup(new IDBFactory());
  host.inject({ source: {}, data: { protocol: PROTOCOL, type: 'request', channel: host.channel, id: 999, op: 'clear', container: 'smc' } });
  host.inject({ source: host.source, data: { protocol: PROTOCOL, type: 'request', channel: 'wrong', id: 999, op: 'clear', container: 'smc' } });
  assert.equal((await host.send('unknown', { container: 'smc' })).ok, false);
  assert.equal((await host.send('set', { container: '', key: 'x', value: 1 })).ok, false);
  assert.equal(ok(await host.send('get', { container: 'smc', key: 'x' })), undefined);
  host.bridge.dispose();
});

test('runtime replaces the Construct storage class and handles results', async () => {
  const { installGame } = require('../super_mario_construct_runtime.js');
  const listeners = {};
  const sent = [];
  const parent = { postMessage(data) { sent.push(data); } };
  const game = { parent, addEventListener(type, cb) { listeners[type] = cb; } };
  installGame(game, 'test-secret-long-enough');
  game.c3_base64files = { 'scripts/c3main.js': { str: 'self.KVStorageContainer=Jr;doSomething()' } };
  assert.equal(game.c3_base64files['scripts/c3main.js'].str, 'self.KVStorageContainer=window.__pmSMCKVStorage;doSomething()');
  const store = new game.__pmSMCKVStorage('c3-localstorage-project');
  const write = store.set('SMC_Settings', { volume: 3 });
  const request = sent.at(-1);
  assert.equal(request.type, 'pm-smc-request');
  assert.equal(request.op, 'set');
  listeners.message({ source: {}, data: { type: 'pm-smc-response', secret: 'test-secret-long-enough', id: request.id, ok: true } });
  listeners.message({ source: parent, data: { type: 'pm-smc-response', secret: 'test-secret-long-enough', id: request.id, ok: true } });
  await write;
  assert.equal(game.localStorage.getItem('missing'), null);
  game.localStorage.setItem('session', 'value');
  assert.equal(game.localStorage.getItem('session'), 'value');
});

test('runtime fails closed when the game export does not match', () => {
  const { installGame } = require('../super_mario_construct_runtime.js');
  const sent = [];
  const game = { parent: { postMessage(data) { sent.push(data); } }, addEventListener() {} };
  installGame(game, 'test-secret-long-enough');
  assert.throws(() => { game.c3_base64files = { 'scripts/c3main.js': { str: 'unexpected' } }; }, /storage adapter/);
  assert.equal(sent.at(-1).type, 'pm-smc-fatal');
});

test('extension includes the exact standalone SMC host implementation', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  assert.ok(fs.readFileSync(path.join(root, 'penguinmod_repo_game_loader_extension.js'), 'utf8')
    .startsWith(fs.readFileSync(path.join(root, 'super_mario_construct_storage.js'), 'utf8') + '\n'));
});

test('checked-in Construct export has the supported main-thread storage hook', () => {
  const fs = require('node:fs');
  const zlib = require('node:zlib');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'Super-Mario-Construct.html'), 'utf8');
  assert.match(html, /const Pe=!1;window\.c3_runtimeInterface=new self\.RuntimeInterface\(\{useWorker:Pe/);
  const alphabet = html.match(/const A="([^"]+)";const meta=/)[1];
  const encoded = html.match(/<script type="application\/x-smc-payload" id="smc-payload-1"[^>]*>(.*?)<\/script>/s)[1];
  const bytes = Buffer.alloc(Math.floor(encoded.length / 5) * 4 + (encoded.length % 5 ? encoded.length % 5 - 1 : 0));
  let position = 0;
  for (let i = 0; i < encoded.length; i += 5) {
    const count = Math.min(5, encoded.length - i);
    let value = 0;
    for (let j = 0; j < 5; j++) {
      const digit = j < count ? alphabet.indexOf(encoded[i + j]) : 84;
      assert.ok(digit >= 0);
      value = value * 85 + digit;
    }
    for (let j = 3; j >= 0 && position < bytes.length; j--) bytes[position++] = Math.floor(value / (256 ** j)) % 256;
  }
  const source = zlib.gunzipSync(bytes).toString('utf8');
  assert.equal(source.split('self.KVStorageContainer=Jr').length - 1, 1);
  assert.ok(source.includes('const ea=self.KVStorageContainer'));
});

test('Super Mario Construct does not fetch or run without a storage host', async () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'loader.html'), 'utf8');
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/i)[1];
  const notice = {};
  const frame = { sandbox: new Set() };
  let fetched = false;
  const child = { location: { search: '' }, addEventListener() {}, removeEventListener() {} };
  child.parent = child;
  const context = { Blob, TextEncoder, URL, URLSearchParams, AbortController, setTimeout, clearTimeout,
    window: child, document: { getElementById(id) { return id === 'notice' ? notice : frame; } },
    fetch() { fetched = true; throw new Error('Unexpected fetch'); } };
  vm.runInNewContext(script.replace('  initializeLoader();', '  globalThis.loadGame = loadGame;'), context);
  await context.loadGame('15', { url: 'https://example.test/SMC.html', path: 'Super-Mario-Construct.html' });
  assert.equal(fetched, false);
  assert.match(notice.textContent, /requires the PenguinMod persistent storage host/);
});
