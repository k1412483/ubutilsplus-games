/* Host-side storage for Super Mario Construct. This module does not install itself. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SuperMarioConstructStorage = api;
})(globalThis, function () {
  'use strict';
  const DATABASE = 'pm_super_mario_construct_storage_v1';
  const PROTOCOL = 'pm-smc-storage-v1';
  const STORE = 'values';

  function createHostBridge({ hostWindow, indexedDB, IDBKeyRange }) {
    if (!hostWindow || !indexedDB || !IDBKeyRange) throw new Error('Persistent IndexedDB storage is unavailable.');
    let active = null;
    let opening = null;
    let queue = Promise.resolve();
    function open() {
      if (opening) return opening;
      opening = new Promise((resolve, reject) => {
        let request;
        let finished = false;
        try { request = indexedDB.open(DATABASE, 1); } catch (error) { reject(error); return; }
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onerror = () => { if (!finished) { finished = true; reject(request.error || new Error('Storage open failed.')); } };
        request.onblocked = () => { if (!finished) { finished = true; reject(new Error('Storage open blocked by another connection.')); } };
        request.onsuccess = () => {
          const db = request.result;
          if (finished) { db.close(); return; }
          finished = true;
          db.onversionchange = () => { db.close(); opening = null; };
          resolve(db);
        };
      }).catch(error => { opening = null; throw error; });
      return opening;
    }
    function string(value, label) {
      if (typeof value !== 'string' || value.length > 65536) throw new Error('Invalid ' + label);
      return value;
    }
    async function execute(message) {
      const operation = message.op;
      const db = await open();
      if (operation === 'preflight') {
        return transaction(db, 'readwrite', store => {
          store.put(true, ['', '']);
          store.delete(['', '']);
        });
      }
      const container = string(message.container, 'container');
      if (!container) throw new Error('Invalid container');
      if (!['get', 'set', 'delete', 'clear', 'keys', 'values', 'entries'].includes(operation)) throw new Error('Invalid operation');
      const key = ['get', 'set', 'delete'].includes(operation) ? string(message.key, 'key') : null;
      const range = IDBKeyRange.bound([container, ''], [container, []], false, true);
      return transaction(db, ['set', 'delete', 'clear'].includes(operation) ? 'readwrite' : 'readonly', (store, set) => {
        if (operation === 'get') {
          const request = store.get([container, key]);
          request.onsuccess = () => set(request.result);
        } else if (operation === 'set') store.put(message.value, [container, key]);
        else if (operation === 'delete') store.delete([container, key]);
        else if (operation === 'clear') store.delete(range);
        else {
          const values = [];
          const request = store.openCursor(range);
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) { set(values); return; }
            values.push(operation === 'keys' ? cursor.key[1] : operation === 'values' ? cursor.value : [cursor.key[1], cursor.value]);
            cursor.continue();
          };
        }
      });
    }
    function transaction(db, mode, run) {
      return new Promise((resolve, reject) => {
        let tx; let value;
        try {
          tx = db.transaction(STORE, mode);
          tx.oncomplete = () => resolve(value);
          tx.onabort = () => reject(tx.error || new Error('Storage transaction aborted.'));
          tx.onerror = () => {};
          run(tx.objectStore(STORE), result => { value = result; });
        } catch (error) {
          if (tx) { try { tx.abort(); } catch (_) {} }
          reject(error);
        }
      });
    }
    function receive(event) {
      const session = active;
      const data = event.data;
      if (!session || event.source !== session.source || !data || data.protocol !== PROTOCOL) return;
      if (data.type === 'ready') {
        session.source.postMessage({ protocol: PROTOCOL, type: 'connect', channel: session.channel }, '*');
        return;
      }
      if (data.type !== 'request' || data.channel !== session.channel || !Number.isSafeInteger(data.id) || data.id <= session.lastId) return;
      session.lastId = data.id;
      const reply = (ok, result) => {
        if (active !== session) return;
        const response = { protocol: PROTOCOL, type: 'response', channel: session.channel, id: data.id, ok };
        if (ok) response.result = result;
        else response.error = String(result && result.message || result);
        try { session.source.postMessage(response, '*'); } catch (error) { if (session.onError) session.onError(error); }
      };
      queue = queue.then(() => {
        if (active !== session) throw new Error('Storage session ended.');
        return execute(data);
      }).then(result => reply(true, result), error => reply(false, error));
    }
    hostWindow.addEventListener('message', receive);
    return {
      setActiveFrame(source, channel, onError) {
        if (!source || typeof source.postMessage !== 'function' || typeof channel !== 'string' || channel.length < 16) throw new Error('A frame and unpredictable channel are required.');
        active = { source, channel, onError, lastId: 0 };
      },
      dispose() { active = null; hostWindow.removeEventListener('message', receive); if (opening) opening.then(db => db.close(), () => {}); opening = null; }
    };
  }
  return { createHostBridge, DATABASE, PROTOCOL };
});
