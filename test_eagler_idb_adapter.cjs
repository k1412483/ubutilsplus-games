'use strict';
// Unit tests for an experimental adapter. It is not installed in the game.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const { createHostBridge, NAMESPACE, PROTOCOL } = require('./penguinmod_repo_game_loader.js');
const { createAdapter } = require('./eagler_id5_indexeddb_adapter.js');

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
