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
