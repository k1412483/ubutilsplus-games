'use strict';
// Unit tests for the ID 5 IndexedDB adapter against a mock host.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const { createHostBridge, NAMESPACE, PROTOCOL } = require('../../penguinmod_repo_game_loader.js');
const { createAdapter } = require('../../eagler_id5_indexeddb_adapter.js');

function setup() {
  let listener;
  let id = 0;
  const pending = new Map();
  const window = { addEventListener(_, callback) { listener = callback; }, removeEventListener() {} };
  const frame = { postMessage(message) {
    const resolve = pending.get(message.id); pending.delete(message.id); resolve(message);
  } };
  const channel = 'a-long-random-test-only-channel';
  const host = createHostBridge({ hostWindow: window, indexedDB: new IDBFactory(), IDBKeyRange });
  host.setActiveFrame(frame, channel);
  async function rpc(op, payload = {}) {
    const requestId = ++id;
    const response = await new Promise(resolve => {
      pending.set(requestId, resolve);
      listener({ source: frame, data: { ...payload, type: 'request', protocol: PROTOCOL, channel, namespace: NAMESPACE, id: requestId, op } });
    });
    if (!response.ok) throw new Error(response.error);
    return response.result;
  }
  return { host, rpc, adapter: createAdapter({ rpc }) };
}
function open(adapter, name) {
  return new Promise((resolve, reject) => {
    const request = adapter.open(name, 1);
    request.addEventListener('upgradeneeded', () => request.result.createObjectStore('filesystem', { keyPath: 'path' }));
    request.addEventListener('success', () => resolve(request.result));
    request.addEventListener('error', () => reject(request.error));
  });
}
function commit(tx) {
  return new Promise((resolve, reject) => {
    tx.addEventListener('complete', resolve);
    tx.addEventListener('abort', () => reject(tx.error));
  });
}
function result(request) {
  return new Promise((resolve, reject) => {
    request.addEventListener('success', () => resolve(request.result));
    request.addEventListener('error', () => reject(request.error));
  });
}

test('experimental adapter supports filesystem operations against the host mock', async () => {
  const h = setup();
  try {
    const db = await open(h.adapter, 'worlds');
    const bytes = new Uint8Array([0, 128, 255]).buffer;
    const tx = db.transaction('filesystem', 'readwrite');
    const store = tx.objectStore('filesystem');
    store.put({ path: ['worlds/a/level.dat'], data: bytes });
    store.put({ path: ['worlds/a/region/r.0.0.mca'], data: bytes });
    store.put({ path: ['worlds/ab/level.dat'], data: bytes });
    await commit(tx);
    const getTx = db.transaction('filesystem');
    const value = await result(getTx.objectStore('filesystem').get(['worlds/a/level.dat']));
    assert.deepEqual([...new Uint8Array(value.data)], [0, 128, 255]);
    const countTx = db.transaction('filesystem');
    assert.equal(await result(countTx.objectStore('filesystem').count(['worlds/a/level.dat'])), 1);
    const cursorTx = db.transaction('filesystem');
    const keys = [];
    const cursorReq = cursorTx.objectStore('filesystem').openCursor(IDBKeyRange.bound(['worlds/a/'], ['worlds/a/\uffff']));
    cursorReq.addEventListener('success', () => {
      const cursor = cursorReq.result;
      if (cursor) { keys.push(cursor.key[0]); cursor.continue(); }
    });
    await commit(cursorTx);
    assert.deepEqual(keys, ['worlds/a/level.dat', 'worlds/a/region/r.0.0.mca']);
    const deleteTx = db.transaction('filesystem', 'readwrite');
    deleteTx.objectStore('filesystem').delete(['worlds/a']);
    deleteTx.objectStore('filesystem').delete(IDBKeyRange.bound(['worlds/a/'], ['worlds/a/\uffff']));
    await commit(deleteTx);
    const remaining = await h.rpc('list', { databaseName: 'worlds' });
    assert.deepEqual(remaining, ['worlds/ab/level.dat']);
  } finally { h.host.dispose(); }
});

test('experimental adapter reports failed commits rather than succeeding silently', async () => {
  let failure;
  const adapter = createAdapter({ rpc: async op => { if (op === 'open-schema') return { created: true }; if (op === 'commit-schema') return; throw new Error('quota failure'); }, onFatal: error => { failure = error; } });
  const db = await open(adapter, 'worlds');
  const tx = db.transaction('filesystem', 'readwrite');
  const request = tx.objectStore('filesystem').put({ path: ['worlds/a/level.dat'], data: new ArrayBuffer(1) });
  let succeeded = false;
  request.addEventListener('success', () => { succeeded = true; });
  await assert.rejects(commit(tx), /quota failure/);
  assert.equal(succeeded, false);
  assert.match(failure.message, /quota failure/);
});

test('upgrade event is emitted only on the first open across adapter instances', async () => {
  const h = setup();
  try {
    let upgrades = 0;
    async function observedOpen(adapter) {
      return new Promise((resolve, reject) => {
        const request = adapter.open('worlds', 1);
        request.addEventListener('upgradeneeded', () => { upgrades++; request.result.createObjectStore('filesystem'); });
        request.addEventListener('success', () => resolve(request.result));
        request.addEventListener('error', () => reject(request.error));
      });
    }
    await observedOpen(h.adapter);
    await observedOpen(createAdapter({ rpc: h.rpc }));
    assert.equal(upgrades, 1);
  } finally { h.host.dispose(); }
});

test('failed upgrade is not recorded as a completed schema', async () => {
  const h = setup();
  try {
    await assert.rejects(new Promise((resolve, reject) => {
      const request = h.adapter.open('worlds', 1);
      request.addEventListener('upgradeneeded', () => { throw new Error('upgrade failed'); });
      request.addEventListener('success', () => resolve(request.result));
      request.addEventListener('error', () => reject(request.error));
    }), /upgrade failed/);
    assert.equal((await h.rpc('open-schema', { databaseName: 'worlds' })).created, true);
    await open(h.adapter, 'worlds');
    assert.equal((await h.rpc('open-schema', { databaseName: 'worlds' })).created, false);
  } finally { h.host.dispose(); }
});

test('multiple large cursors advance asynchronously and preserve order', async () => {
  const paths = Array.from({ length: 512 }, (_, index) => `worlds/a/${String(index).padStart(4, '0')}`);
  const adapter = createAdapter({ rpc: async (op, payload) => {
    if (op === 'open-schema') return { created: false };
    if (op === 'list') return payload.direction === 'prev' ? [...paths].reverse() : [...paths];
    throw new Error(`Unexpected operation ${op}`);
  } });
  const db = await open(adapter, 'worlds');
  let returned = false;
  async function read(direction) {
    const tx = db.transaction('filesystem');
    const found = [];
    let terminated = false;
    const request = tx.objectStore('filesystem').openCursor(null, direction);
    request.addEventListener('success', () => {
      assert.equal(returned, true);
      const cursor = request.result;
      if (!cursor) { terminated = true; return; }
      found.push(cursor.key[0]);
      cursor.continue();
    });
    await commit(tx);
    assert.equal(terminated, true);
    return found;
  }
  const forward = read('next');
  const reverse = read('prev');
  returned = true;
  assert.deepEqual(await forward, paths);
  assert.deepEqual(await reverse, [...paths].reverse());
});

test('read-only transactions issue their RPCs concurrently and deliver in order', async () => {
  let outstanding = 0;
  let maxOutstanding = 0;
  const adapter = createAdapter({ rpc: async (op, payload) => {
    if (op === 'open-schema') return { created: false };
    if (op !== 'get') throw new Error(`Unexpected operation ${op}`);
    outstanding++;
    maxOutstanding = Math.max(maxOutstanding, outstanding);
    await new Promise(resolve => setTimeout(resolve, 5));
    outstanding--;
    return new TextEncoder().encode(payload.path).buffer;
  } });
  const db = await open(adapter, 'worlds');
  const tx = db.transaction('filesystem');
  const store = tx.objectStore('filesystem');
  const paths = ['worlds/a/1.dat', 'worlds/a/2.dat', 'worlds/a/3.dat'];
  const requests = paths.map(path => result(store.get([path])));
  await commit(tx);
  const values = await Promise.all(requests);
  assert.deepEqual(values.map(value => new TextDecoder().decode(value.data)), paths);
  assert.equal(maxOutstanding, 3, 'gets were issued one round trip at a time');
});

test('cursor scheduling falls back to timers when MessageChannel is unavailable', async () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'eagler_id5_indexeddb_adapter.js'), 'utf8');
  const context = { module: { exports: {} }, setTimeout, MessageChannel: undefined };
  vm.runInNewContext(source, context);
  const adapter = context.module.exports.createAdapter({ rpc: async op => {
    if (op === 'open-schema') return { created: false };
    if (op === 'list') return ['a', 'b', 'c'];
    throw new Error(`Unexpected operation ${op}`);
  } });
  const db = await open(adapter, 'worlds');
  const tx = db.transaction('filesystem');
  const values = [];
  const req = tx.objectStore('filesystem').openCursor();
  req.addEventListener('success', () => {
    if (req.result) { values.push(req.result.key[0]); req.result.continue(); }
  });
  await commit(tx);
  assert.deepEqual(values, ['a', 'b', 'c']);
});

test('transactions accept requests queued from a following microtask', async () => {
  const adapter = createAdapter({ rpc: async (op, payload) => {
    if (op === 'open-schema') return { created: false };
    if (op === 'get') return new TextEncoder().encode(payload.path).buffer;
    throw new Error(`Unexpected operation ${op}`);
  } });
  const db = await open(adapter, 'worlds');
  const tx = db.transaction('filesystem');
  const store = tx.objectStore('filesystem');
  let request;
  // The request is added one microtask after the transaction is created,
  // which is still inside the transaction's lifetime in real IndexedDB.
  // The adapter's fast microtask start must defer to a task turn here
  // instead of completing an empty transaction.
  let resolveValue;
  const valuePromise = new Promise(resolve => { resolveValue = resolve; });
  Promise.resolve().then(() => {
    request = store.get(['worlds/a/chunk.dat']);
    request.addEventListener('success', () => resolveValue(request.result));
  });
  await commit(tx);
  const value = await valuePromise;
  assert.equal(new TextDecoder().decode(value.data), 'worlds/a/chunk.dat');
});

test('large cursors deliver every entry in order across yield batches', async () => {
  const paths = Array.from({ length: 600 }, (_, index) => `worlds/a/chunk/${String(index).padStart(4, '0')}`);
  const adapter = createAdapter({ rpc: async op => {
    if (op === 'open-schema') return { created: false };
    if (op === 'list') return [...paths];
    throw new Error(`Unexpected operation ${op}`);
  } });
  const db = await open(adapter, 'worlds');
  const tx = db.transaction('filesystem');
  const found = [];
  const req = tx.objectStore('filesystem').openCursor();
  req.addEventListener('success', () => {
    if (req.result) { found.push(req.result.key[0]); req.result.continue(); }
  });
  await commit(tx);
  assert.deepEqual(found, paths);
});
