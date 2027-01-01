/*
 * Eaglercraft ID 5 host-storage bridge (integration component).
 *
 * Installed by the unsandboxed PenguinMod extension that owns the loader frame.
 * The game and worker use a restricted message relay to this host.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.EaglerId5HostStorage = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const NAMESPACE = 'eaglercraft-26.2-0.5';
  const DATABASE = 'pm_repo_game_loader_eagler_storage_v1';
  const PROTOCOL = 'pm-eagler-storage-v1';

  // A plain setTimeout fires immediately when a slept/throttled machine
  // wakes, even though the awaited work has had almost no active time and
  // may complete moments later. Measure the delay on the monotonic clock
  // and discount any wall-clock time that advanced far faster than it
  // (system suspend), so a sleep does not masquerade as a storage hang.
  function sleepAwareTimeout(delay, callback) {
    const wallStart = Date.now();
    const monoStart = typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now() : wallStart;
    let timer = null;
    let cancelled = false;
    function fire() {
      if (cancelled) return;
      const monoElapsed = (typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now() : Date.now()) - monoStart;
      const suspended = (Date.now() - wallStart) - monoElapsed;
      if (suspended > 1000 && monoElapsed < delay) {
        timer = setTimeout(fire, delay - monoElapsed);
        return;
      }
      callback();
    }
    timer = setTimeout(fire, delay);
    return function cancel() {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }

  function createHostBridge({ hostWindow, indexedDB, IDBKeyRange, timeoutMs = 10000 }) {
    if (!hostWindow || !indexedDB || !IDBKeyRange) throw new Error('Persistent IndexedDB storage is unavailable.');
    let active = null;
    let dbPromise = null;
    // Direct MessagePorts from the integrated-server worker, registered
    // by the loader frame. Serving storage over a port keeps the game
    // frame's renderer thread out of the server's storage path; the
    // window relay remains as the fallback for older loaders/workers.
    const directPorts = new Set();
    function closeDirectPorts() {
      for (const port of directPorts) { try { port.close(); } catch (_) {} }
      directPorts.clear();
    }

    function openDB() {
      if (dbPromise) return dbPromise;
      dbPromise = new Promise((resolve, reject) => {
        let finished = false;
        const cancelTimeout = sleepAwareTimeout(timeoutMs, () => finish(new Error('Persistent storage open timed out.')));
        function finish(error, db) {
          if (finished) { if (db) db.close(); return; }
          finished = true;
          cancelTimeout();
          if (error) reject(error); else resolve(db);
        }
        let request;
        try { request = indexedDB.open(DATABASE, 2); }
        catch (error) { finish(error); return; }
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: ['namespace', 'databaseName', 'path'] });
          if (!db.objectStoreNames.contains('preferences')) db.createObjectStore('preferences', { keyPath: ['namespace', 'key'] });
          if (!db.objectStoreNames.contains('schemas')) db.createObjectStore('schemas', { keyPath: ['namespace', 'databaseName'] });
        };
        request.onerror = () => finish(request.error || new Error('Persistent storage open failed.'));
        request.onblocked = () => finish(new Error('Persistent storage open blocked by another connection.'));
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => { db.close(); dbPromise = null; };
          finish(null, db);
        };
      }).catch(error => { dbPromise = null; throw error; });
      return dbPromise;
    }

    function requiredString(value, label) {
      if (typeof value !== 'string' || value.length > 65536) throw new Error('Invalid ' + label + '.');
      return value;
    }

    function transaction(db, storeName, mode, run) {
      return new Promise((resolve, reject) => {
        let tx;
        let result;
        let cancelTimer = null;
        let settled = false;
        function finish(error) {
          if (settled) return;
          settled = true;
          if (cancelTimer) cancelTimer();
          if (error) reject(error); else resolve(result);
        }
        try {
          tx = db.transaction(storeName, mode);
          cancelTimer = sleepAwareTimeout(timeoutMs, () => {
            try { tx.abort(); } catch (_) {}
            finish(new Error('Persistent storage transaction timed out.'));
          });
          tx.oncomplete = () => finish(null);
          tx.onabort = () => finish(tx.error || new Error('Persistent storage transaction aborted.'));
          tx.onerror = () => {}; // Abort reports the transaction error after the request fails.
          run(tx.objectStore(storeName), value => { result = value; });
        } catch (error) {
          if (tx) { try { tx.abort(); } catch (_) {} }
          finish(error);
        }
      });
    }

    async function execute(message) {
      const db = await openDB();
      const op = message.op;
      if (op === 'preflight') {
        // A successful open alone does not prove writes are permitted. The empty
        // database name is reserved for this atomic probe and rejected by the API.
        await transaction(db, 'files', 'readwrite', store => {
          const key = [NAMESPACE, '', ''];
          store.put({ namespace: NAMESPACE, databaseName: '', path: '', bytes: new ArrayBuffer(0) });
          store.delete(key);
        });
        return transaction(db, 'preferences', 'readonly', (store, set) => {
          const values = Object.create(null);
          const request = store.openCursor(IDBKeyRange.bound([NAMESPACE, ''], [NAMESPACE, []], false, true));
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) { set(values); return; }
            values[cursor.value.key] = cursor.value.value;
            cursor.continue();
          };
        });
      }
      if (op === 'pref-put' || op === 'pref-delete' || op === 'pref-clear') {
        const key = op === 'pref-clear' ? null : requiredString(message.key, 'preference key');
        const value = op === 'pref-put' ? requiredString(message.value, 'preference value') : null;
        return transaction(db, 'preferences', 'readwrite', store => {
          if (op === 'pref-put') store.put({ namespace: NAMESPACE, key, value });
          else if (op === 'pref-delete') store.delete([NAMESPACE, key]);
          else store.delete(IDBKeyRange.bound([NAMESPACE, ''], [NAMESPACE, []], false, true));
        });
      }
      const databaseName = requiredString(message.databaseName, 'database name');
      if (!databaseName) throw new Error('Invalid database name.');
      if (op === 'open') return true;
      if (op === 'open-schema') {
        return transaction(db, 'schemas', 'readonly', (store, set) => {
          const request = store.get([NAMESPACE, databaseName]);
          request.onsuccess = () => set({ created: !request.result });
        });
      }
      if (op === 'commit-schema') {
        return transaction(db, 'schemas', 'readwrite', store => {
          store.put({ namespace: NAMESPACE, databaseName, version: 1 });
        });
      }
      if (op === 'batch') {
        // The client can issue several writes/deletes in one IDB transaction.
        // Validate the entire batch before starting so malformed input cannot
        // leave a partially applied batch. Report success only after commit.
        if (!Array.isArray(message.operations) || message.operations.length > 10000)
          throw new Error('Invalid filesystem batch.');
        const operations = message.operations.map(item => {
          if (!item || !['put', 'delete', 'delete-range'].includes(item.op)) throw new Error('Invalid batch operation.');
          if (item.op === 'delete-range') {
            const lower = item.lower == null ? '' : requiredString(item.lower, 'lower bound');
            const upper = item.upper == null ? null : requiredString(item.upper, 'upper bound');
            if (upper !== null && lower > upper) throw new Error('Invalid file range.');
            return { op: item.op, lower, upper, lowerOpen: !!item.lowerOpen, upperOpen: !!item.upperOpen };
          }
          const path = requiredString(item.path, 'file path');
          if (item.op === 'put' && !(item.bytes instanceof ArrayBuffer)) throw new Error('File data must be an ArrayBuffer.');
          return { op: item.op, path, bytes: item.bytes };
        });
        return transaction(db, 'files', 'readwrite', store => {
          for (const item of operations) {
            if (item.op === 'put') store.put({ namespace: NAMESPACE, databaseName, path: item.path, bytes: item.bytes });
            else if (item.op === 'delete') store.delete([NAMESPACE, databaseName, item.path]);
            else store.delete(IDBKeyRange.bound([NAMESPACE, databaseName, item.lower],
              item.upper === null ? [NAMESPACE, databaseName, []] : [NAMESPACE, databaseName, item.upper],
              item.lowerOpen, item.upper === null ? true : item.upperOpen));
          }
        });
      }
      if (op === 'get' || op === 'put' || op === 'delete') {
        const path = requiredString(message.path, 'file path');
        if (op === 'put' && !(message.bytes instanceof ArrayBuffer)) throw new Error('File data must be an ArrayBuffer.');
        return transaction(db, 'files', op === 'get' ? 'readonly' : 'readwrite', (store, set) => {
          const key = [NAMESPACE, databaseName, path];
          if (op === 'put') store.put({ namespace: NAMESPACE, databaseName, path, bytes: message.bytes });
          else if (op === 'delete') store.delete(key);
          else {
            const request = store.get(key);
            request.onsuccess = () => set(request.result ? request.result.bytes : null);
          }
        });
      }
      if (op === 'list' || op === 'count' || op === 'delete-range') {
        const lower = message.lower == null ? '' : requiredString(message.lower, 'lower bound');
        const upper = message.upper == null ? null : requiredString(message.upper, 'upper bound');
        if (upper !== null && lower > upper) throw new Error('Invalid file range.');
        const prefix = message.directory == null ? null : requiredString(message.directory, 'directory');
        const range = IDBKeyRange.bound([NAMESPACE, databaseName, lower],
          upper === null ? [NAMESPACE, databaseName, []] : [NAMESPACE, databaseName, upper],
          !!message.lowerOpen, upper === null ? true : !!message.upperOpen);
        const directory = prefix === null ? null : prefix.replace(/\/+$/, '');
        const inDirectory = path => directory === null || path === directory || path.startsWith(directory + '/');
        return transaction(db, 'files', op === 'delete-range' ? 'readwrite' : 'readonly', (store, set) => {
          // Native count()/getAllKeys() scan inside the storage process in a
          // single request. A JS cursor loop instead pays one IndexedDB
          // task round trip per file, which dominates chunk-load directory
          // scans once a world holds thousands of sparse chunk files.
          if (op === 'count' && directory === null && typeof store.count === 'function') {
            const request = store.count(range);
            request.onsuccess = () => set(request.result);
            return;
          }
          if (typeof store.getAllKeys === 'function') {
            const request = store.getAllKeys(range);
            request.onsuccess = () => {
              const keys = request.result;
              if (op === 'delete-range') {
                let deleted = 0;
                for (const key of keys) if (inDirectory(key[2])) { store.delete(key); deleted++; }
                set(deleted);
                return;
              }
              const matching = keys.filter(key => inDirectory(key[2]));
              if (message.direction === 'prev') matching.reverse();
              set(op === 'list' ? matching.map(key => key[2]) : matching.length);
            };
            return;
          }
          const paths = [];
          let count = 0;
          const request = store.openCursor(range, message.direction === 'prev' ? 'prev' : 'next');
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) { set(op === 'list' ? paths : count); return; }
            const path = cursor.value.path;
            if (inDirectory(path)) {
              count++;
              if (op === 'list') paths.push(path);
              if (op === 'delete-range') cursor.delete();
            }
            cursor.continue();
          };
        });
      }
      throw new Error('Unsupported persistent storage operation.');
    }

    function servePort(port, session) {
      let lastId = 0;
      port.onmessage = event => {
        const message = event.data;
        if (!message || typeof message !== 'object') return;
        if (message.type === 'pm-id5-port-hello') {
          try { port.postMessage({ type: 'pm-id5-port-ready' }); } catch (_) {}
          return;
        }
        if (message.type !== 'request' || !Number.isSafeInteger(message.id) || message.id <= lastId ||
            !message.payload || typeof message.payload !== 'object' || Array.isArray(message.payload)) return;
        lastId = message.id;
        const reply = (ok, value) => {
          if (active !== session) return;
          const response = { type: 'response', id: message.id, ok };
          if (ok) response.result = value;
          else response.error = value && value.message ? value.message : String(value);
          try {
            port.postMessage(response, ok && value instanceof ArrayBuffer ? [value] : []);
          } catch (error) {
            try {
              if (typeof session.onError === 'function') session.onError(error);
              else console.error('Eaglercraft storage reply could not be delivered:', error);
            } catch (callbackError) {
              console.error('Eaglercraft storage error callback failed:', callbackError);
            }
          }
        };
        if (active !== session) {
          reply(false, new Error('The launcher session has ended.'));
          return;
        }
        execute({ ...message.payload, op: message.op }).then(result => reply(true, result), error => reply(false, error));
      };
      port.onmessageerror = () => closeDirectPort(port);
      try { if (typeof port.start === 'function') port.start(); } catch (_) {}
    }
    function closeDirectPort(port) {
      directPorts.delete(port);
      try { port.close(); } catch (_) {}
    }

    function onMessage(event) {
      const session = active;
      const message = event.data;
      if (!session || event.source !== session.source || !message || message.protocol !== PROTOCOL ||
          message.namespace !== NAMESPACE) return;
      if (message.type === 'worker-port' && message.channel === session.channel &&
          event.ports && event.ports[0]) {
        const port = event.ports[0];
        directPorts.add(port);
        servePort(port, session);
        return;
      }
      if (message.type === 'ready') {
        try {
          session.source.postMessage({ protocol: PROTOCOL, type: 'connect', channel: session.channel,
            namespace: NAMESPACE }, '*');
        } catch (error) {
          if (typeof session.onError === 'function') session.onError(error);
        }
        return;
      }
      if (message.channel !== session.channel || !Number.isSafeInteger(message.id) ||
          message.id <= session.lastId || message.type !== 'request') return;
      session.lastId = message.id;
      const reply = (ok, value) => {
        if (active !== session) return;
        const response = { protocol: PROTOCOL, type: 'response', channel: session.channel,
          namespace: NAMESPACE, id: message.id, ok };
        if (ok) response.result = value;
        else response.error = value && value.message ? value.message : String(value);
        try {
          session.source.postMessage(response, '*', ok && value instanceof ArrayBuffer ? [value] : []);
        } catch (error) {
          // The client must time out when delivery fails. Surface the failure
          // to the launcher too, without letting its callback affect other requests.
          try {
            if (typeof session.onError === 'function') session.onError(error);
            else console.error('Eaglercraft storage reply could not be delivered:', error);
          } catch (callbackError) {
            console.error('Eaglercraft storage error callback failed:', callbackError);
          }
        }
      };
      // Execute immediately instead of serializing every operation behind
      // one promise queue. A single slow scan or commit used to block all
      // later chunk reads/writes (head-of-line blocking), and prevented
      // IndexedDB from overlapping read-only transactions or group-
      // committing writes. IndexedDB itself schedules overlapping scopes:
      // read-write transactions run in creation order and reads created
      // after a write wait for it, which is exactly the ordering the game
      // gets from a direct IndexedDB filesystem. Messages are handled in
      // arrival order, so transaction creation order is preserved here.
      // Replies may complete out of order; every layer above keys them by id.
      if (active !== session) {
        reply(false, new Error('The launcher session has ended.'));
        return;
      }
      execute(message).then(result => reply(true, result), error => reply(false, error));
    }

    hostWindow.addEventListener('message', onMessage);
    return {
      setActiveFrame(source, channel, onError) {
        if (!source || typeof source.postMessage !== 'function' || typeof channel !== 'string' || channel.length < 16)
          throw new Error('A launcher window and an unpredictable channel are required.');
        closeDirectPorts();
        active = { source, channel, onError, lastId: 0 };
      },
      clearActiveFrame() { closeDirectPorts(); active = null; },
      dispose() { closeDirectPorts(); active = null; hostWindow.removeEventListener('message', onMessage); }
    };
  }
  return { createHostBridge, NAMESPACE, DATABASE, PROTOCOL };
});
