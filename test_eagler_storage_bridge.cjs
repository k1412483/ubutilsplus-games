'use strict';
// Host-component tests only: the client adapter and PenguinMod wiring are not implemented.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const { createHostBridge, NAMESPACE, DATABASE, PROTOCOL } = require('./penguinmod_repo_game_loader.js');

function setup(factory = new IDBFactory()) {
  let listener;
  let nextId = 0;
  const pending = new Map();
  const transfers = [];
  const window = {
    addEventListener(type, cb) { assert.equal(type, 'message'); listener = cb; },
    removeEventListener() { listener = null; }
  };
  const frame = { postMessage(data, origin, transfer) {
    assert.equal(origin, '*');
    transfers.push(transfer);
    const resolve = pending.get(data.id);
    if (resolve) { pending.delete(data.id); resolve(data); }
  }};
  const channel = 'a-secure-random-channel-is-required';
  const bridge = createHostBridge({ hostWindow: window, indexedDB: factory, IDBKeyRange, timeoutMs: 300 });
  bridge.setActiveFrame(frame, channel);
  function send(op, args = {}) {
    const id = ++nextId;
    return new Promise(resolve => {
      pending.set(id, resolve);
      listener({ source: frame, data: { type: 'request', protocol: PROTOCOL, channel, namespace: NAMESPACE, id, op, ...args } });
    });
  }
  return { send, bridge, frame, channel, event(event) { listener(event); }, transfers, factory };
}

function ok(response) { assert.equal(response.ok, true, response.error); return response.result; }

test('host persists preferences and binary files, with count, listing and safe deletion', async () => {
  const h = setup();
  assert.deepEqual(Object.keys(ok(await h.send('preflight'))), []);
  ok(await h.send('pref-put', { key: 'volume', value: '50' }));
  assert.equal(ok(await h.send('preflight')).volume, '50');
  ok(await h.send('open', { databaseName: 'worlds' }));
  const bytes = new Uint8Array([0, 255, 17, 128]).buffer;
  for (const path of ['worlds/a/level.dat', 'worlds/a/data/a', 'worlds/ab/level.dat'])
    ok(await h.send('put', { databaseName: 'worlds', path, bytes }));
  ok(await h.send('put', { databaseName: 'resourcePacks', path: 'worlds/a/level.dat', bytes }));
  const read = ok(await h.send('get', { databaseName: 'worlds', path: 'worlds/a/level.dat' }));
  assert.deepEqual([...new Uint8Array(read)], [0, 255, 17, 128]);
  assert.equal(h.transfers.at(-1)[0], read);
  assert.equal(ok(await h.send('count', { databaseName: 'worlds' })), 3);
  assert.deepEqual(ok(await h.send('list', { databaseName: 'worlds', direction: 'prev' })),
    ['worlds/ab/level.dat', 'worlds/a/level.dat', 'worlds/a/data/a']);
  assert.equal(ok(await h.send('delete-range', { databaseName: 'worlds', directory: 'worlds/a' })), 2);
  assert.deepEqual(ok(await h.send('list', { databaseName: 'worlds' })), ['worlds/ab/level.dat']);
  assert.equal(ok(await h.send('count', { databaseName: 'resourcePacks' })), 1);
  ok(await h.send('delete', { databaseName: 'worlds', path: 'worlds/ab/level.dat' }));
  assert.equal(ok(await h.send('get', { databaseName: 'worlds', path: 'worlds/ab/level.dat' })), null);
  ok(await h.send('pref-delete', { key: 'volume' }));
  assert.deepEqual(Object.keys(ok(await h.send('preflight'))), []);
  h.bridge.dispose();
});

test('new session reads committed data, and other namespaces cannot be touched', async () => {
  const factory = new IDBFactory();
  const h = setup(factory);
  ok(await h.send('preflight'));
  const db = await new Promise((resolve, reject) => {
    const r = factory.open(DATABASE); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
  });
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['files', 'preferences'], 'readwrite');
    tx.objectStore('files').put({ namespace: 'other', databaseName: 'worlds', path: 'worlds/a', bytes: new ArrayBuffer(1) });
    tx.objectStore('preferences').put({ namespace: 'other', key: 'name', value: 'other' });
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
  });
  ok(await h.send('pref-put', { key: 'name', value: 'mine' }));
  ok(await h.send('put', { databaseName: 'worlds', path: 'worlds/a', bytes: new Uint8Array([9]).buffer }));
  h.bridge.dispose();
  const reload = setup(factory);
  assert.equal(ok(await reload.send('preflight')).name, 'mine');
  assert.deepEqual([...new Uint8Array(ok(await reload.send('get', { databaseName: 'worlds', path: 'worlds/a' })))], [9]);
  ok(await reload.send('delete-range', { databaseName: 'worlds' }));
  ok(await reload.send('pref-clear'));
  const other = await new Promise((resolve, reject) => {
    const tx = db.transaction(['files', 'preferences']);
    const f = tx.objectStore('files').get(['other', 'worlds', 'worlds/a']);
    const p = tx.objectStore('preferences').get(['other', 'name']);
    tx.oncomplete = () => resolve([f.result, p.result]); tx.onerror = () => reject(tx.error);
  });
  assert.ok(other[0]); assert.equal(other[1].value, 'other');
  db.close(); reload.bridge.dispose();
});

test('host ignores wrong sources, channels, namespaces and replayed IDs', async () => {
  const h = setup();
  const valid = { type: 'request', protocol: PROTOCOL, channel: h.channel, namespace: NAMESPACE, id: 1, op: 'preflight' };
  h.event({ source: {}, data: valid });
  h.event({ source: h.frame, data: { ...valid, channel: 'wrong' } });
  h.event({ source: h.frame, data: { ...valid, namespace: 'other' } });
  h.event({ source: h.frame, data: { ...valid, id: -1 } });
  assert.equal(h.transfers.length, 0);
  ok(await h.send('preflight'));
  h.event({ source: h.frame, data: valid });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.transfers.length, 1);
  h.bridge.dispose();
});

test('storage errors are returned rather than reporting success', async () => {
  const h = setup({ open() { throw new Error('storage unavailable'); } });
  const response = await h.send('preflight');
  assert.equal(response.ok, false);
  assert.match(response.error, /storage unavailable/);
  h.bridge.dispose();
});

test('bounded ranges honor open and closed edges', async () => {
  const h = setup();
  for (const path of ['a', 'b', 'c', 'd'])
    ok(await h.send('put', { databaseName: 'worlds', path, bytes: new ArrayBuffer(0) }));
  assert.deepEqual(ok(await h.send('list', { databaseName: 'worlds', lower: 'b', upper: 'd', lowerOpen: true, upperOpen: true })), ['c']);
  assert.equal(ok(await h.send('delete-range', { databaseName: 'worlds', lower: 'b', upper: 'c' })), 2);
  assert.deepEqual(ok(await h.send('list', { databaseName: 'worlds' })), ['a', 'd']);
  h.bridge.dispose();
});

test('preflight surfaces blocked persistent storage', async () => {
  const h = setup({ open() {
    const request = {};
    queueMicrotask(() => request.onblocked());
    return request;
  } });
  assert.match((await h.send('preflight')).error, /blocked/);
  h.bridge.dispose();
});

test('preflight surfaces an IndexedDB open timeout', async () => {
  const h = setup({ open() { return {}; } });
  const response = await h.send('preflight');
  assert.equal(response.ok, false);
  assert.match(response.error, /timed out/);
  h.bridge.dispose();
});

test('host rejects malformed file writes without creating records', async () => {
  const h = setup();
  let response = await h.send('put', { databaseName: 'worlds', path: 'worlds/a/level.dat', bytes: [1, 2] });
  assert.equal(response.ok, false);
  assert.match(response.error, /ArrayBuffer/);
  response = await h.send('put', { databaseName: '', path: '', bytes: new ArrayBuffer(0) });
  assert.equal(response.ok, false);
  assert.equal(ok(await h.send('count', { databaseName: 'worlds' })), 0);
  h.bridge.dispose();
});

test('file responses are transferable without detaching persisted bytes', async () => {
  let listener;
  const pending = new Map();
  let id = 0;
  let senderWasDetached = false;
  const frame = { postMessage(data, target, transfer) {
    const received = structuredClone(data, { transfer });
    if (transfer.length) senderWasDetached = transfer[0].byteLength === 0;
    const resolve = pending.get(received.id);
    pending.delete(received.id);
    resolve(received);
  }};
  const hostWindow = { addEventListener(_, cb) { listener = cb; }, removeEventListener() {} };
  const bridge = createHostBridge({ hostWindow, indexedDB: new IDBFactory(), IDBKeyRange });
  const channel = 'an-unpredictable-channel-for-testing';
  bridge.setActiveFrame(frame, channel);
  function send(op, args) {
    const requestId = ++id;
    return new Promise(resolve => {
      pending.set(requestId, resolve);
      listener({ source: frame, data: { type: 'request', protocol: PROTOCOL, channel, namespace: NAMESPACE, id: requestId, op, ...args } });
    });
  }
  ok(await send('put', { databaseName: 'worlds', path: 'level.dat', bytes: new Uint8Array([0, 1, 255]).buffer }));
  assert.deepEqual([...new Uint8Array(ok(await send('get', { databaseName: 'worlds', path: 'level.dat' })))], [0, 1, 255]);
  assert.equal(senderWasDetached, true);
  assert.deepEqual([...new Uint8Array(ok(await send('get', { databaseName: 'worlds', path: 'level.dat' })))], [0, 1, 255]);
  bridge.dispose();
});

test('packaged client and server contain the filesystem contract the adapter must cover', () => {
  // Inspect string literals only. This is not a client-compatibility test.
  const fs = require('node:fs');
  const zlib = require('node:zlib');
  const html = fs.readFileSync(require('node:path').join(__dirname, 'eaglercraft-26.2-0.5.html'), 'utf8');
  for (const id of ['eag-inline-wasm-br', 'eag-inline-server-wasm-br']) {
    const m = html.match(new RegExp('<script[^>]+id="' + id + '"[^>]*>([\\s\\S]*?)</script>'));
    assert.ok(m, `Missing ${id}`);
    const binary = zlib.brotliDecompressSync(Buffer.from(m[1].replace(/\s/g, ''), 'base64'));
    for (const text of ['IndexedDBFilesystem', 'createObjectStore', 'objectStore', 'store.openCursor', 'path:pat,data:dat', 'level.dat'])
      assert.notEqual(binary.indexOf(Buffer.from(text)), -1, `${id}: missing ${text}`);
  }
  assert.match(html, /__eaglerWasmServerWorkerBootstrapURL/);
  assert.match(html, /worldsDB:\s*"worlds"/);
});

test('failed response delivery is reported and does not poison subsequent requests', async () => {
  let listener;
  let failures = 0;
  let deliver;
  let replies = 0;
  const frame = { postMessage(message) {
    if (++replies === 1) throw new Error('launcher disconnected');
    deliver(message);
  } };
  const hostWindow = { addEventListener(_, cb) { listener = cb; }, removeEventListener() {} };
  const bridge = createHostBridge({ hostWindow, indexedDB: new IDBFactory(), IDBKeyRange });
  const channel = 'long-enough-test-channel';
  bridge.setActiveFrame(frame, channel, () => { failures++; });
  function send(id, op) {
    listener({ source: frame, data: { type: 'request', protocol: PROTOCOL, channel, namespace: NAMESPACE, id, op } });
  }
  send(1, 'preflight');
  const next = new Promise(resolve => { deliver = resolve; });
  send(2, 'preflight');
  ok(await next);
  assert.equal(failures, 1);
  bridge.dispose();
});

test('batch file writes and deletes commit together and invalid batches do nothing', async () => {
  const h = setup();
  const bytes = new Uint8Array([1, 2, 255]).buffer;
  ok(await h.send('batch', { databaseName: 'worlds', operations: [
    { op: 'put', path: 'worlds/a/level.dat', bytes },
    { op: 'put', path: 'worlds/a/region/r.0.0.mca', bytes }
  ] }));
  assert.equal(ok(await h.send('count', { databaseName: 'worlds' })), 2);
  const invalid = await h.send('batch', { databaseName: 'worlds', operations: [
    { op: 'delete', path: 'worlds/a/level.dat' },
    { op: 'put', path: 'worlds/a/bad', bytes: [1] }
  ] });
  assert.equal(invalid.ok, false);
  assert.equal(ok(await h.send('count', { databaseName: 'worlds' })), 2);
  ok(await h.send('batch', { databaseName: 'worlds', operations: [
    { op: 'delete', path: 'worlds/a/region/r.0.0.mca' },
    { op: 'put', path: 'worlds/a/level.dat', bytes: new Uint8Array([8]).buffer }
  ] }));
  assert.deepEqual([...new Uint8Array(ok(await h.send('get', { databaseName: 'worlds', path: 'worlds/a/level.dat' })))], [8]);
  assert.equal(ok(await h.send('count', { databaseName: 'worlds' })), 1);
  h.bridge.dispose();
});

test('batch abort rolls back earlier queued writes on a clone failure', async () => {
  const h = setup();
  const detached = new Uint8Array([3]).buffer;
  structuredClone(detached, { transfer: [detached] });
  const reply = await h.send('batch', { databaseName: 'worlds', operations: [
    { op: 'put', path: 'should-not-commit', bytes: new Uint8Array([1]).buffer },
    { op: 'put', path: 'detached-buffer', bytes: detached }
  ] });
  assert.equal(reply.ok, false);
  assert.equal(ok(await h.send('get', { databaseName: 'worlds', path: 'should-not-commit' })), null);
  h.bridge.dispose();
});

test('batch prefix deletion and exact deletion commit atomically without deleting siblings', async () => {
  const h = setup();
  const data = new Uint8Array([42]).buffer;
  for (const path of ['worlds/a', 'worlds/a/level.dat', 'worlds/a/chunk', 'worlds/ab/level.dat'])
    ok(await h.send('put', { databaseName: 'worlds', path, bytes: data }));
  ok(await h.send('batch', { databaseName: 'worlds', operations: [
    { op: 'delete', path: 'worlds/a' },
    { op: 'delete-range', lower: 'worlds/a/', upper: 'worlds/a/\uffff' }
  ] }));
  assert.deepEqual(ok(await h.send('list', { databaseName: 'worlds' })), ['worlds/ab/level.dat']);
  h.bridge.dispose();
});

test('schema metadata upgrade preserves existing version-one files and preferences', async () => {
  const factory = new IDBFactory();
  const legacy = await new Promise((resolve, reject) => {
    const request = factory.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('files', { keyPath: ['namespace', 'databaseName', 'path'] });
      request.result.createObjectStore('preferences', { keyPath: ['namespace', 'key'] });
    };
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  await new Promise((resolve, reject) => {
    const tx = legacy.transaction(['files', 'preferences'], 'readwrite');
    tx.objectStore('files').put({ namespace: NAMESPACE, databaseName: 'worlds', path: 'level.dat', bytes: new Uint8Array([7]).buffer });
    tx.objectStore('preferences').put({ namespace: NAMESPACE, key: 'volume', value: '60' });
    tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
  });
  legacy.close();
  const h = setup(factory);
  try {
    assert.equal(ok(await h.send('preflight')).volume, '60');
    assert.deepEqual([...new Uint8Array(ok(await h.send('get', { databaseName: 'worlds', path: 'level.dat' })))], [7]);
    assert.equal(ok(await h.send('open-schema', { databaseName: 'worlds' })).created, true);
    ok(await h.send('commit-schema', { databaseName: 'worlds' }));
    assert.equal(ok(await h.send('open-schema', { databaseName: 'worlds' })).created, false);
    assert.equal(ok(await h.send('open-schema', { databaseName: 'resourcePacks' })).created, true);
  } finally { h.bridge.dispose(); }
});
