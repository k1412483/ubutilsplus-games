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

/*
 * PenguinMod custom extension — Repo Game Loader
 *
 * Load this file as an UNSANDBOXED custom extension. ID 5 loads the current
 * repository loader and uses the host storage bridge above. Other IDs retain
 * the original bundled loader and stage overlay behavior.
 */
(function (Scratch) {
  'use strict';

  if (!Scratch || !Scratch.extensions || !Scratch.extensions.unsandboxed) {
    throw new Error('Repo Game Loader must be loaded as an unsandboxed PenguinMod extension.');
  }

  const LOADER_HTML = "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<title>Game Loader</title>\n<style>\n  * { box-sizing: border-box; }\n  html, body { width: 100%; height: 100%; margin: 0; overflow: hidden; background: #000; }\n  #game { position: fixed; inset: 0; display: block; width: 100vw; height: 100vh; height: 100dvh; margin: 0; padding: 0; border: 0; background: #000; }\n  #notice { position: fixed; z-index: 2; inset: 0; display: grid; place-items: center; margin: 0; padding: 24px; overflow: auto; background: #080a0f; color: #e8edf5; font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; text-align: center; white-space: pre-wrap; }\n  #notice[hidden] { display: none !important; }\n</style>\n</head>\n<body>\n<iframe id=\"game\" title=\"Game\" sandbox=\"allow-scripts allow-forms allow-modals allow-popups\" allow=\"fullscreen\" allowfullscreen referrerpolicy=\"no-referrer\"></iframe>\n<pre id=\"notice\" hidden></pre>\n<script>\n(() => {\n  'use strict';\n\n  // Keep the established IDs 1\u201311 in this exact order: game-specific preparation\n  // below and existing ?N links depend on these mappings.\n  const KNOWN_GAMES = Object.freeze([\n    { id: '1', path: '1on1soccer.html', name: '1-on-1 Soccer' },\n    { id: '2', path: 'paperio2.html', name: 'Paper.io 2' },\n    { id: '3', path: 'escaperoad3.html', name: 'Escape Road 3' },\n    { id: '4', path: 'mausland-sharks.html', name: 'Mausland Sharks' },\n    { id: '5', path: 'eaglercraft-26.2-0.5.html', name: 'Eaglercraft 26.2-0.5' },\n    { id: '6', path: 'webdashers.html', name: 'Web Dashers' },\n    { id: '7', path: 'tinyfishing.html', name: 'Tiny Fishing' },\n    { id: '8', path: 'drivemad.html', name: 'Drive Mad' },\n    { id: '9', path: 'Sandboxels.html', name: 'Sandboxels', ref: '16b392e12a38a249ad2d2971aca52ef0a2bab3b3' },\n    { id: '10', path: 'Google-Block-Breaker.html', name: 'Google Block Breaker' },\n    { id: '11', path: 'PolyTrack.html', name: 'PolyTrack' }\n  ]);\n  const REPOSITORY_TREE_API = 'https://api.github.com/repos/k1412483/ubutilsplus-games/git/trees/main?recursive=1';\n  const REPOSITORY_RAW_BASE = 'https://raw.githubusercontent.com/k1412483/ubutilsplus-games';\n  const REPOSITORY_DEFAULT_REF = 'main';\n\n  function makeKnownGameCatalog() {\n    const catalog = Object.create(null);\n    for (const game of KNOWN_GAMES) {\n      catalog[game.id] = Object.freeze({ name: game.name, url: gameURLFromPath(game.path, game.ref) });\n    }\n    return Object.freeze(catalog);\n  }\n\n  const BUILT_IN_GAMES = makeKnownGameCatalog();\n  let GAMES = BUILT_IN_GAMES;\n  const MAX_BUFFER_BYTES = 32 * 1024 * 1024;\n  const params = new URLSearchParams(window.location.search);\n  const gameFrame = document.getElementById('game');\n  const notice = document.getElementById('notice');\n  let activeController = null;\n  let activeBlobURL = null;\n  let loadTimer = null;\n\n  function fail(message) {\n    notice.textContent = message;\n    notice.hidden = false;\n  }\n\n  function getGameId() {\n    const namedId = (params.get('game') || params.get('id') || '').trim();\n    if (namedId) return namedId;\n    const firstPart = (window.location.search || '').slice(1).split('&', 1)[0];\n    const compactId = firstPart.split('=', 1)[0].trim();\n    if (/^\\d+$/.test(compactId)) return compactId;\n\n    // PenguinMod's srcdoc-based extension passes the selected game in iframe.name.\n    const embeddedMatch = /^penguinmod-game:(\\d+)(?::large=1|:size=(?:small|large|auto))?$/.exec(String(window.name || '').trim());\n    return embeddedMatch ? embeddedMatch[1] : null;\n  }\n\n  function getBufferMode() {\n    const queryMode = String(params.get('size') || '').trim().toLowerCase();\n    if (queryMode === 'small' || queryMode === 'large' || queryMode === 'auto') return queryMode;\n    if (params.get('large') === '1') return 'large';\n\n    const frameName = String(window.name || '').trim();\n    if (/^penguinmod-game:\\d+:large=1$/.test(frameName)) return 'large';\n    const embeddedMatch = /^penguinmod-game:\\d+:size=(small|large|auto)$/.exec(frameName);\n    return embeddedMatch ? embeddedMatch[1] : 'small';\n  }\n\n  function gameNameFromPath(path) {\n    const filename = path.split('/').pop() || path;\n    return filename.replace(/\\.html$/i, '').replace(/[-_]+/g, ' ').trim() || filename;\n  }\n\n  function gameURLFromPath(path, ref = REPOSITORY_DEFAULT_REF) {\n    const normalizedRef = String(ref || REPOSITORY_DEFAULT_REF).trim();\n    const refPath = normalizedRef.startsWith('refs/') || /^[0-9a-f]{40}$/i.test(normalizedRef)\n      ? normalizedRef\n      : `refs/heads/${normalizedRef.split('/').map(segment => encodeURIComponent(segment)).join('/')}`;\n    const encodedPath = String(path).split('/').map(segment => encodeURIComponent(segment)).join('/');\n    return `${REPOSITORY_RAW_BASE}/${refPath}/${encodedPath}`;\n  }\n\n  async function discoverGameCatalog() {\n    const controller = new AbortController();\n    const timeout = setTimeout(() => controller.abort(), 8000);\n    try {\n      const response = await fetch(REPOSITORY_TREE_API, {\n        method: 'GET',\n        mode: 'cors',\n        credentials: 'omit',\n        cache: 'default',\n        redirect: 'follow',\n        signal: controller.signal\n      });\n      if (!response.ok) throw new Error(`GitHub catalog returned HTTP ${response.status}.`);\n      const repositoryTree = await response.json();\n      if (!repositoryTree || repositoryTree.truncated || !Array.isArray(repositoryTree.tree)) {\n        throw new Error('GitHub returned an incomplete game catalog.');\n      }\n\n      const htmlPaths = new Set(repositoryTree.tree\n        .filter(entry => entry && entry.type === 'blob' && typeof entry.path === 'string' && /\\.html$/i.test(entry.path))\n        .map(entry => entry.path));\n      const knownPaths = new Set(KNOWN_GAMES.map(game => game.path));\n      const catalog = Object.create(null);\n\n      // Reuse the legacy IDs for all recognized files; additions get IDs after\n      // 11, so inserting a new repository file cannot change existing URLs.\n      for (const game of KNOWN_GAMES) {\n        if (htmlPaths.has(game.path)) {\n          catalog[game.id] = Object.freeze({ name: game.name, url: gameURLFromPath(game.path, game.ref) });\n        }\n      }\n      const additionalPaths = Array.from(htmlPaths)\n        .filter(path => !knownPaths.has(path))\n        .sort((left, right) => left < right ? -1 : left > right ? 1 : 0);\n      additionalPaths.forEach((path, index) => {\n        const id = String(KNOWN_GAMES.length + index + 1);\n        catalog[id] = Object.freeze({ name: gameNameFromPath(path), url: gameURLFromPath(path) });\n      });\n      return Object.freeze(catalog);\n    } finally {\n      clearTimeout(timeout);\n    }\n  }\n\n  async function refreshGameCatalog() {\n    try {\n      GAMES = await discoverGameCatalog();\n      return true;\n    } catch (_) {\n      GAMES = BUILT_IN_GAMES;\n      return false;\n    }\n  }\n\n  function availableGameIds(catalog) {\n    return Object.keys(catalog)\n      .map(id => Number(id))\n      .filter(id => Number.isSafeInteger(id) && id > 0)\n      .sort((left, right) => left - right);\n  }\n\n  function formatGameIdRanges(ids) {\n    const ranges = [];\n    let start = ids[0];\n    let end = ids[0];\n    for (let index = 1; index < ids.length; index++) {\n      if (ids[index] === end + 1) {\n        end = ids[index];\n      } else {\n        ranges.push(start === end ? String(start) : `${start}\u2013${end}`);\n        start = end = ids[index];\n      }\n    }\n    ranges.push(start === end ? String(start) : `${start}\u2013${end}`);\n    return ranges.join(', ');\n  }\n\n  function formatSelectionMessage(catalog) {\n    const ids = availableGameIds(catalog);\n    if (!ids.length) return 'No .html games are currently available in the repository.';\n    const countText = `${ids.length} HTML game${ids.length === 1 ? '' : 's'} available`;\n    if (String(window.name || '').trim() === 'penguinmod-game:catalog') {\n      const rows = Object.keys(catalog)\n        .sort((left, right) => Number(left) - Number(right))\n        .map(id => `${id}: ${catalog[id].name}`);\n      return ['PenguinMod game catalog', '', ...rows, '', 'Enter the ID in open game [ID] with [MODE] buffering.', `(${countText})`].join('\\n');\n    }\n    if (ids[0] === 1 && ids[ids.length - 1] === ids.length) {\n      return `Append ?1 through ?${ids[ids.length - 1]} to this URL to select a game (${countText}).`;\n    }\n    return `Append one of these available IDs (${formatGameIdRanges(ids)}) to this URL to select a game (${countText}).`;\n  }\n\n  function formatAvailableIdsMessage(catalog) {\n    const ids = availableGameIds(catalog);\n    if (!ids.length) return 'No game IDs are currently available.';\n    const countText = `${ids.length} HTML game${ids.length === 1 ? '' : 's'}`;\n    return `Available IDs: ${formatGameIdRanges(ids)} (${countText}).`;\n  }\n\n  function largeGameHint(gameId) {\n    const embedded = String(window.name || '').trim().startsWith('penguinmod-game:');\n    return embedded\n      ? `Use large or auto in the load-game buffering dropdown for files over 32 MiB.`\n      : `Reopen this URL as ?${gameId}&large=1 to opt into memory-heavy buffering.`;\n  }\n\n  function formatMiB(bytes) {\n    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;\n  }\n\n  function extractCDATAHTMLFromScriptWrapper(source) {\n    // Some game files document.write() an XML wrapper whose CDATA section\n    // contains the actual HTML document. Most are safe to unwrap directly.\n    const callToken = 'document.write(\"';\n    const callIndex = source.lastIndexOf(callToken);\n    if (callIndex < 0) return null;\n    const literalStart = callIndex + callToken.length - 1;\n\n    let escaped = false;\n    let literalEnd = -1;\n    for (let i = literalStart + 1; i < source.length; i++) {\n      const character = source[i];\n      if (escaped) {\n        escaped = false;\n      } else if (character.charCodeAt(0) === 92) {\n        escaped = true;\n      } else if (character === '\"') {\n        literalEnd = i;\n        break;\n      }\n    }\n    if (literalEnd < 0) return null;\n\n    let writtenText;\n    try {\n      writtenText = JSON.parse(source.slice(literalStart, literalEnd + 1));\n    } catch (_) {\n      return null;\n    }\n\n    const cdataStart = writtenText.indexOf('<![CDATA[');\n    const cdataEnd = writtenText.lastIndexOf(']]' + '>');\n    if (cdataStart < 0 || cdataEnd <= cdataStart) return null;\n    const innerHTML = writtenText.slice(cdataStart + 9, cdataEnd);\n\n    const trimmedHTML = innerHTML.trimStart().toLowerCase();\n    if (!trimmedHTML.startsWith('<!doctype html') && !trimmedHTML.startsWith('<html')) return null;\n    return innerHTML;\n  }\n\n  function prepareGameOneWrapper(source) {\n    // Preserve the original outer script: it extracts the embedded Ruffle\n    // assets and rewrites the first .swf request to the intended soccer game.\n    // Only replace the unavailable stylesheet inside its document.write HTML\n    // with equivalent inline sizing rules for the sandboxed frame.\n    const callToken = 'document.write(\"';\n    const callIndex = source.lastIndexOf(callToken);\n    if (callIndex < 0) return source;\n    const literalStart = callIndex + callToken.length - 1;\n\n    let escaped = false;\n    let literalEnd = -1;\n    for (let i = literalStart + 1; i < source.length; i++) {\n      const character = source[i];\n      if (escaped) escaped = false;\n      else if (character.charCodeAt(0) === 92) escaped = true;\n      else if (character === '\"') {\n        literalEnd = i;\n        break;\n      }\n    }\n    if (literalEnd < 0) return source;\n\n    let writtenText;\n    try {\n      writtenText = JSON.parse(source.slice(literalStart, literalEnd + 1));\n    } catch (_) {\n      return source;\n    }\n\n    const fullscreenCSS = '<style>html,body{width:100%;height:100%;margin:0;overflow:hidden;background:#000}object,embed,ruffle-object,ruffle-embed,ruffle-player{display:block;width:100%;height:100%}</style>';\n    const unavailableStylesheet = /<link\\b(?=[^>]*\\bhref=[\"']https:\\/\\/cdn\\.jsdelivr\\.net\\/gh\\/AndreajnRcm4\\/b398dl2h74v@9a23fbb2373d743a564873251cbb57736ebc1f73\\/style\\.css[\"'])[^>]*\\/?\\s*>/i;\n    let preparedText;\n    if (unavailableStylesheet.test(writtenText)) {\n      preparedText = writtenText.replace(unavailableStylesheet, fullscreenCSS);\n    } else {\n      const headEnd = /<\\/head\\s*>/i;\n      if (!headEnd.test(writtenText)) return source;\n      preparedText = writtenText.replace(headEnd, `${fullscreenCSS}</head>`);\n    }\n\n    // Escape closing script tags for the outer HTML parser while preserving\n    // their value when the JavaScript string is decoded at runtime.\n    const safeLiteral = JSON.stringify(preparedText).replace(/<\\/script/gi, '<\\\\/script');\n    return source.slice(0, literalStart) + safeLiteral + source.slice(literalEnd + 1);\n  }\n\n  function prepareGameThreeUnity(html) {\n    // srcdoc keeps document.URL as about:srcdoc, even when a <base> is set.\n    // Resolve Unity's relative StreamingAssets URL against the injected base.\n    let prepared = html.replace(\n      /new URL\\(\\s*u\\.streamingAssetsUrl\\s*,\\s*document\\.URL\\s*\\)\\.href/,\n      'new URL(u.streamingAssetsUrl, document.baseURI).href'\n    );\n\n    // Storage APIs are denied to this opaque-origin sandbox. Shadow Cache API\n    // as unavailable so Unity uses its normal fetch path, and provide a\n    // frame-local localStorage substitute for the game's save/logging hooks.\n    const storageShim = `<script>\n(function() {\n  const values = new Map();\n  const methods = {\n    clear: function() { values.clear(); },\n    getItem: function(key) {\n      key = String(key);\n      return values.has(key) ? values.get(key) : null;\n    },\n    key: function(index) {\n      return Array.from(values.keys())[Number(index)] ?? null;\n    },\n    removeItem: function(key) { values.delete(String(key)); },\n    setItem: function(key, value) { values.set(String(key), String(value)); }\n  };\n  const target = {};\n  const storage = new Proxy(target, {\n    get: function(object, key, receiver) {\n      if (key === 'length') return values.size;\n      if (Object.prototype.hasOwnProperty.call(methods, key)) return methods[key];\n      if (typeof key === 'string' && values.has(key)) return values.get(key);\n      return Reflect.get(object, key, receiver);\n    },\n    set: function(_object, key, value) {\n      if (typeof key !== 'string') return false;\n      values.set(key, String(value));\n      return true;\n    },\n    ownKeys: function() { return Array.from(values.keys()); },\n    getOwnPropertyDescriptor: function(_object, key) {\n      if (typeof key !== 'string' || !values.has(key)) return undefined;\n      return { configurable: true, enumerable: true, writable: true, value: values.get(key) };\n    },\n    deleteProperty: function(_object, key) { return values.delete(String(key)); }\n  });\n  try { Object.defineProperty(window, 'localStorage', { configurable: true, value: storage }); } catch (_) {}\n  try { Object.defineProperty(window, 'caches', { configurable: true, value: undefined }); } catch (_) {}\n})();\n</scr` + `ipt>`;\n    const headPattern = /<head\\b[^>]*>/i;\n    if (headPattern.test(prepared)) {\n      prepared = prepared.replace(headPattern, match => `${match}${storageShim}`);\n    }\n    return prepared;\n  }\n\n  function escapeAttribute(value) {\n    return String(value).replace(/&/g, '&amp;').replace(/\"/g, '&quot;').replace(/</g, '&lt;');\n  }\n\n  function addBaseForNormalHTML(html, baseURL) {\n    // Leave script-first wrappers intact unless they were unwrapped above.\n    const scriptFirst = /^\\s*(?:<!doctype\\b[^>]*>\\s*)?<script\\b/i.test(html);\n    if (scriptFirst) return html;\n\n    const baseTag = `<base href=\"${escapeAttribute(baseURL)}\">`;\n    const existingBase = /<base\\b[^>]*>/i;\n    if (existingBase.test(html)) return html.replace(existingBase, baseTag);\n    const headPattern = /<head\\b[^>]*>/i;\n    if (headPattern.test(html)) return html.replace(headPattern, match => `${match}${baseTag}`);\n    const htmlPattern = /<html\\b[^>]*>/i;\n    if (htmlPattern.test(html)) return html.replace(htmlPattern, match => `${match}<head>${baseTag}</head>`);\n    return `<!doctype html><html><head>${baseTag}</head><body>${html}</body></html>`;\n  }\n\n  function addMemoryCookieShim(html, gameId) {\n    // Paper.io, Tiny Fishing, and Drive Mad use document.cookie. The sandboxed\n    // iframe's opaque origin correctly blocks real cookies, so provide\n    // frame-local, memory-only storage without granting allow-same-origin.\n    if (gameId !== '2' && gameId !== '7' && gameId !== '8') return html;\n    const headPattern = /<head\\b[^>]*>/i;\n    if (!headPattern.test(html)) return html;\n    const shim = `<script>\n(function() {\n  const jar = new Map();\n  Object.defineProperty(document, 'cookie', {\n    configurable: true,\n    enumerable: true,\n    get: function() {\n      const now = Date.now();\n      const pairs = [];\n      jar.forEach(function(cookie, name) {\n        if (cookie.expiresAt !== null && cookie.expiresAt <= now) jar.delete(name);\n        else pairs.push(name + '=' + cookie.value);\n      });\n      return pairs.join('; ');\n    },\n    set: function(rawCookie) {\n      const parts = String(rawCookie).split(';');\n      const pair = (parts.shift() || '').trim();\n      const equals = pair.indexOf('=');\n      if (equals < 1) return;\n      const name = pair.slice(0, equals).trim();\n      const value = pair.slice(equals + 1).trim();\n      let expiresAt = null;\n      let remove = false;\n      for (const attribute of parts) {\n        const separator = attribute.indexOf('=');\n        if (separator < 0) continue;\n        const key = attribute.slice(0, separator).trim().toLowerCase();\n        const attributeValue = attribute.slice(separator + 1).trim();\n        if (key === 'max-age') {\n          const seconds = Number(attributeValue);\n          if (Number.isFinite(seconds)) {\n            expiresAt = Date.now() + seconds * 1000;\n            if (seconds <= 0) remove = true;\n          }\n        } else if (key === 'expires') {\n          const time = Date.parse(attributeValue);\n          if (Number.isFinite(time)) {\n            expiresAt = time;\n            if (time <= Date.now()) remove = true;\n          }\n        }\n      }\n      if (remove) jar.delete(name);\n      else jar.set(name, { value: value, expiresAt: expiresAt });\n    }\n  });\n})();\n</scr` + `ipt>`;\n    return html.replace(headPattern, match => `${match}${shim}`);\n  }\n\n  function memoryStorageShimForGame(gameId) {\n    const options = {\n      '5': { localStorage: true, sessionStorage: true, caches: true },\n      '6': { localStorage: true, sessionStorage: true, caches: true },\n      '9': { sessionStorage: true, caches: true },\n      '11': { localStorage: true }\n    }[gameId];\n    if (!options) return '';\n\n    const installs = [];\n    if (options.localStorage) {\n      installs.push(\"try { Object.defineProperty(window, 'localStorage', { configurable: true, value: makeMemoryStorage() }); } catch (_) {}\");\n    }\n    if (options.sessionStorage) {\n      installs.push(\"try { Object.defineProperty(window, 'sessionStorage', { configurable: true, value: makeMemoryStorage() }); } catch (_) {}\");\n    }\n    if (options.caches) {\n      installs.push(\"try { Object.defineProperty(window, 'caches', { configurable: true, value: undefined }); } catch (_) {}\");\n    }\n    return `<script>\n(function() {\n  function makeMemoryStorage() {\n    const values = new Map();\n    const methods = {\n      clear: function() { values.clear(); },\n      getItem: function(key) {\n        key = String(key);\n        return values.has(key) ? values.get(key) : null;\n      },\n      key: function(index) { return Array.from(values.keys())[Number(index)] ?? null; },\n      removeItem: function(key) { values.delete(String(key)); },\n      setItem: function(key, value) { values.set(String(key), String(value)); }\n    };\n    return new Proxy(Object.create(null), {\n      get: function(target, key, receiver) {\n        if (key === 'length') return values.size;\n        if (Object.prototype.hasOwnProperty.call(methods, key)) return methods[key];\n        if (typeof key === 'string' && values.has(key)) return values.get(key);\n        return Reflect.get(target, key, receiver);\n      },\n      set: function(_target, key, value) {\n        if (typeof key !== 'string') return false;\n        values.set(key, String(value));\n        return true;\n      },\n      ownKeys: function() { return Array.from(values.keys()); },\n      getOwnPropertyDescriptor: function(_target, key) {\n        if (typeof key !== 'string' || !values.has(key)) return undefined;\n        return { configurable: true, enumerable: true, writable: true, value: values.get(key) };\n      },\n      deleteProperty: function(_target, key) { return values.delete(String(key)); }\n    });\n  }\n  ${installs.join('\\n  ')}\n})();\n</scr` + `ipt>`;\n  }\n\n  function addMemoryStorageShim(html, gameId) {\n    const shim = memoryStorageShimForGame(gameId);\n    const headPattern = /<head\\b[^>]*>/i;\n    if (!shim || !headPattern.test(html)) return html;\n    return html.replace(headPattern, match => `${match}${shim}`);\n  }\n\n  function prepareGameSeven(html) {\n    // These are absent host-page measurement callbacks, not game APIs. The\n    // zipped GameSnacks helpers also expect a loading-logo node that the\n    // standalone wrapper never included.\n    const apiShim = `<script>\n(function() {\n  const gadgetsRef = window.gadgets = window.gadgets || {};\n  gadgetsRef.util = gadgetsRef.util || {};\n  if (typeof gadgetsRef.util.runOnLoadHandlers !== 'function') gadgetsRef.util.runOnLoadHandlers = function() {};\n  const googleRef = window.google = window.google || {};\n  googleRef.csi = googleRef.csi || {};\n  if (typeof googleRef.csi.tickDl !== 'function') googleRef.csi.tickDl = function() {};\n\n  const originalGetElementById = document.getElementById.bind(document);\n  const loadingLogoFallback = { style: {}, parentNode: { removeChild: function() {} } };\n  document.getElementById = function(id) {\n    return originalGetElementById(id)\n      || (id === 'img_loadinglogoicon' ? loadingLogoFallback : null);\n  };\n})();\n</scr` + `ipt>`;\n    const headPattern = /<head\\b[^>]*>/i;\n    if (headPattern.test(html)) {\n      html = html.replace(headPattern, match => `${match}${apiShim}`);\n    } else {\n      // Tiny Fishing is a fragment with a stray </head>, not a complete HTML\n      // document. Put the stub before that fragment's first executable game code.\n      const headEndPattern = /<\\/head\\s*>/i;\n      const bodyStartPattern = /<body\\b[^>]*>/i;\n      if (headEndPattern.test(html)) html = html.replace(headEndPattern, match => `${apiShim}${match}`);\n      else if (bodyStartPattern.test(html)) html = html.replace(bodyStartPattern, match => `${apiShim}${match}`);\n      else html = `<meta charset=\"utf-8\">${apiShim}${html}`;\n    }\n    const bodyPattern = /<body\\b[^>]*>/i;\n    const placeholder = '<div id=\"img_loadinglogoicon\" aria-hidden=\"true\" style=\"display:none\"></div>';\n    if (!/\\bid=[\"']img_loadinglogoicon[\"']/i.test(html) && bodyPattern.test(html)) {\n      html = html.replace(bodyPattern, match => `${match}${placeholder}`);\n    } else if (!/\\bid=[\"']img_loadinglogoicon[\"']/i.test(html)) {\n      html = `${placeholder}${html}`;\n    }\n\n    // The source's startup script may remove/rebuild the initial body before\n    // loading the bundled helper, so ensure its optional logo node exists at\n    // the exact point the helper script is appended.\n    const loadScriptPattern = /function loadScript\\(url\\)\\s*\\{/;\n    if (loadScriptPattern.test(html)) {\n      html = html.replace(loadScriptPattern, match => `${match}\n    if (String(url).endsWith('yph_djl.js') && !document.getElementById('img_loadinglogoicon')) {\n      const loadingLogoPlaceholder = document.createElement('div');\n      loadingLogoPlaceholder.id = 'img_loadinglogoicon';\n      loadingLogoPlaceholder.style.display = 'none';\n      (document.body || document.documentElement).appendChild(loadingLogoPlaceholder);\n    }`);\n    }\n    return html;\n  }\n\n  function prepareGameEight(html) {\n    // Ads are unavailable in this sandbox. Resolve only the startup interstitial\n    // so Drive Mad can continue into startGame(); later ad calls reuse the same\n    // benign promise-returning fallback.\n    const startupBreak = /(PokiSDK\\.gameLoadingFinished\\(\\);\\s*console\\.log\\(\"Starting game\"\\);\\s*)PokiSDK\\.commercialBreak\\(\\)\\.then\\(\\(\\) => \\{/;\n    return html.replace(startupBreak, '$1if (typeof PokiSDK.commercialBreak !== \"function\") { PokiSDK.commercialBreak = function() { return Promise.resolve(); }; }\\n    PokiSDK.commercialBreak().then(() => {');\n  }\n\n  function prepareGameEleven(html) {\n    // PolyTrack's archived standalone page carries Cloudflare JS-detection\n    // snippets that create hidden iframes and probe their documents. Those\n    // probes throw uncaught SecurityErrors in this opaque-origin sandbox, and\n    // PolyTrack promotes the exceptions to its fatal error screen. They are\n    // unrelated to game startup, so remove only scripts bearing these markers.\n    return html.replace(/<script\\b[^>]*>[\\s\\S]*?<\\/script\\s*>/gi, script =>\n      /__CF\\$cv\\$params|\\/cdn-cgi\\/challenge-platform\\/scripts\\/jsd\\/main\\.js/i.test(script) ? '' : script\n    );\n  }\n\n  async function readHTMLBlob(response, signal, bufferMode) {\n    const announcedBytes = Number(response.headers.get('content-length')) || 0;\n    const announcedLarge = announcedBytes > MAX_BUFFER_BYTES;\n\n    if (bufferMode === 'small' && announcedLarge) {\n      throw new Error(`Game ${getGameId()} is ${formatMiB(announcedBytes)}. ${largeGameHint(getGameId())}`);\n    }\n\n    // Large mode, and auto mode when Content-Length already proves the source\n    // is large, let the browser keep the response in Blob storage.\n    if (bufferMode === 'large' || (bufferMode === 'auto' && announcedLarge)) {\n      const blob = await response.blob();\n      if (signal.aborted) throw new DOMException('Loading timed out or was cancelled.', 'AbortError');\n      return blob;\n    }\n\n    if (!response.body || typeof response.body.getReader !== 'function') {\n      if (bufferMode === 'auto') {\n        const blob = await response.blob();\n        if (signal.aborted) throw new DOMException('Loading timed out or was cancelled.', 'AbortError');\n        return blob;\n      }\n      throw new Error('This browser cannot stream-read the response needed for a size check.');\n    }\n\n    const reader = response.body.getReader();\n    const chunks = [];\n    let receivedBytes = 0;\n    try {\n      while (true) {\n        if (signal.aborted) throw new DOMException('Loading timed out or was cancelled.', 'AbortError');\n        const part = await reader.read();\n        if (part.done) break;\n        receivedBytes += part.value.byteLength;\n        if (receivedBytes > MAX_BUFFER_BYTES && bufferMode === 'small') {\n          await reader.cancel();\n          throw new Error(`Game ${getGameId()} exceeded 32 MiB. ${largeGameHint(getGameId())}`);\n        }\n        // If auto discovers that an absent/inaccurate Content-Length hid a\n        // large source, continue and let the selected game use large buffering.\n        chunks.push(part.value);\n      }\n      return new Blob(chunks, { type: 'text/html;charset=utf-8' });\n    } finally {\n      reader.releaseLock();\n    }\n  }\n\n  async function prepareLargeGameBlob(sourceBlob, baseURL, gameId) {\n    const scanBytes = Math.min(sourceBlob.size, 1024 * 1024);\n    const prefixText = await sourceBlob.slice(0, scanBytes).text();\n    const headPattern = /<head\\b[^>]*>/i;\n    const head = headPattern.exec(prefixText);\n    if (!head) throw new Error(`Game ${gameId} did not contain a readable <head> tag.`);\n\n    const encoder = new TextEncoder();\n    const afterHead = encoder.encode(prefixText.slice(0, head.index + head[0].length)).byteLength;\n    const baseTag = `<base href=\"${escapeAttribute(baseURL)}\">`;\n    const storageShim = memoryStorageShimForGame(gameId);\n    const gameFourCSS = gameId === '4' ? `<style>\nhtml,body{width:100%;height:100%;margin:0;overflow:hidden}\n#pmmenu{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;z-index:5!important;background:#000}\n#pmmenu #app{position:absolute!important;inset:0!important;width:100%!important;height:100%!important}\n.sc-root{width:100%!important;height:100%!important;min-width:0!important;min-height:0!important}\n.sc-layers,.sc-canvas{width:100%!important;height:100%!important}\n</style>` : '';\n\n    if (!gameFourCSS) {\n      return new Blob([sourceBlob.slice(0, afterHead), baseTag, storageShim, sourceBlob.slice(afterHead)], {\n        type: 'text/html;charset=utf-8'\n      });\n    }\n\n    const headEndPattern = /<\\/head\\s*>/i;\n    const headEnd = headEndPattern.exec(prefixText);\n    if (!headEnd) {\n      return new Blob([sourceBlob.slice(0, afterHead), baseTag, storageShim, gameFourCSS, sourceBlob.slice(afterHead)], {\n        type: 'text/html;charset=utf-8'\n      });\n    }\n    const beforeHeadEnd = encoder.encode(prefixText.slice(0, headEnd.index)).byteLength;\n    return new Blob([\n      sourceBlob.slice(0, afterHead),\n      baseTag,\n      sourceBlob.slice(afterHead, beforeHeadEnd),\n      gameFourCSS,\n      sourceBlob.slice(beforeHeadEnd)\n    ], { type: 'text/html;charset=utf-8' });\n  }\n\n  async function readHTML(response, signal, bufferMode) {\n    if (!response.body || typeof response.body.getReader !== 'function') {\n      throw new Error('This browser cannot stream-read the response needed for a size check.');\n    }\n    const reader = response.body.getReader();\n    const decoder = new TextDecoder('utf-8');\n    const chunks = [];\n    const announcedBytes = Number(response.headers.get('content-length')) || 0;\n    let receivedBytes = 0;\n\n    if (announcedBytes > MAX_BUFFER_BYTES && bufferMode === 'small') {\n      await reader.cancel();\n      throw new Error(`Game ${getGameId()} is ${formatMiB(announcedBytes)}. ${largeGameHint(getGameId())}`);\n    }\n\n    try {\n      while (true) {\n        if (signal.aborted) throw new DOMException('Loading timed out or was cancelled.', 'AbortError');\n        const part = await reader.read();\n        if (part.done) break;\n        receivedBytes += part.value.byteLength;\n        if (receivedBytes > MAX_BUFFER_BYTES && bufferMode === 'small') {\n          await reader.cancel();\n          throw new Error(`Game ${getGameId()} exceeded 32 MiB. ${largeGameHint(getGameId())}`);\n        }\n        chunks.push(decoder.decode(part.value, { stream: true }));\n      }\n      chunks.push(decoder.decode());\n      return chunks.join('');\n    } finally {\n      reader.releaseLock();\n    }\n  }\n\n  async function loadGame(gameId, game) {\n    notice.hidden = true;\n    const bufferMode = getBufferMode();\n    activeController = new AbortController();\n    loadTimer = setTimeout(() => activeController && activeController.abort(), 5 * 60 * 1000);\n    try {\n      const response = await fetch(game.url, {\n        method: 'GET',\n        mode: 'cors',\n        credentials: 'omit',\n        cache: 'no-store',\n        redirect: 'follow',\n        signal: activeController.signal\n      });\n      if (!response.ok) throw new Error(`Source returned HTTP ${response.status}.`);\n      const finalURL = response.url ? new URL(response.url) : new URL(game.url);\n      const sourceBaseURL = new URL('.', finalURL.href).href;\n\n      if (['4', '5', '6'].includes(gameId)) {\n        // Keep large single-file sources as bytes in a Blob instead of decoding\n        // them into a huge UTF-16 string and copying that string into srcdoc.\n        const sourceBlob = await readHTMLBlob(response, activeController.signal, bufferMode);\n        const gameBlob = await prepareLargeGameBlob(sourceBlob, sourceBaseURL, gameId);\n        if (activeBlobURL) URL.revokeObjectURL(activeBlobURL);\n        activeBlobURL = URL.createObjectURL(gameBlob);\n        gameFrame.src = activeBlobURL;\n        document.title = `${game.name} \u2014 Game`;\n        return;\n      }\n\n      const sourceHTML = await readHTML(response, activeController.signal, bufferMode);\n      // Game 1's outer script builds an embedded Ruffle/WASM/SWF asset map and\n      // rewrites the fallback embed to the intended soccer game. Preserve that wrapper\n      // and only inline the layout CSS needed inside the sandboxed frame.\n      // Game 3's Unity loader must resolve relative URLs against the injected\n      // base URI because document.URL is about:srcdoc inside this sandbox.\n      const preparedSource = gameId === '1'\n        ? prepareGameOneWrapper(sourceHTML)\n        : gameId === '3' ? prepareGameThreeUnity(sourceHTML)\n          : gameId === '7' ? prepareGameSeven(sourceHTML)\n            : gameId === '8' ? prepareGameEight(sourceHTML)\n              : gameId === '11' ? prepareGameEleven(sourceHTML) : sourceHTML;\n      const unwrappedHTML = gameId === '1' ? null : extractCDATAHTMLFromScriptWrapper(preparedSource);\n      const baseHTML = addBaseForNormalHTML(unwrappedHTML || preparedSource, sourceBaseURL);\n      const cookieHTML = addMemoryCookieShim(baseHTML, gameId);\n      const html = addMemoryStorageShim(cookieHTML, gameId);\n      gameFrame.srcdoc = html;\n      document.title = `${game.name} \u2014 Game`;\n    } catch (error) {\n      const message = error && error.name === 'AbortError'\n        ? 'Loading timed out or was cancelled.'\n        : (error && error.message ? error.message : String(error));\n      fail(`Game ${gameId} could not be loaded.\\n${message}`);\n    } finally {\n      if (loadTimer) clearTimeout(loadTimer);\n      loadTimer = null;\n      activeController = null;\n    }\n  }\n\n  window.addEventListener('pagehide', () => {\n    if (activeController) activeController.abort();\n    if (activeBlobURL) {\n      URL.revokeObjectURL(activeBlobURL);\n      activeBlobURL = null;\n    }\n  });\n\n  async function initializeLoader() {\n    const gameId = getGameId();\n    if (!gameId) {\n      fail('Checking the repository game catalog\u2026');\n      const refreshed = await refreshGameCatalog();\n      const message = formatSelectionMessage(GAMES);\n      fail(refreshed ? message : `${message}\\nRepository catalog could not be refreshed; using the built-in list.`);\n      return;\n    }\n\n    // The established IDs load immediately, preserving their existing behavior.\n    // Only an empty or not-yet-known selection needs the live repository listing.\n    if (GAMES[gameId]) {\n      loadGame(gameId, GAMES[gameId]);\n      return;\n    }\n\n    fail('Checking the repository game catalog\u2026');\n    const refreshed = await refreshGameCatalog();\n    if (GAMES[gameId]) {\n      loadGame(gameId, GAMES[gameId]);\n      return;\n    }\n    const suffix = refreshed ? '' : '\\nRepository catalog could not be refreshed; using the built-in list.';\n    fail(`Game ${gameId} is not configured. ${formatAvailableIdsMessage(GAMES)}${suffix}`);\n  }\n\n  initializeLoader();\n})();\n</script>\n</body>\n</html>\n";
  const BUFFER_MODES = Object.freeze(['small', 'large', 'auto']);

  class RepoGameLoader {
    constructor() {
      this.frame = null;
      this.renderer = null;
      this.overlay = null;
      this.overlayHost = null;
      this.stageResizeObserver = null;
      this.currentGameId = '';
      this.currentBufferMode = 'auto';
      this.x = 0;
      this.y = 0;
      this.width = -1;
      this.height = -1;
      this.interactive = true;
      this.visible = false;
      this.resizeBehavior = 'scale';
      this.lastStatus = 'Ready. Enter a game ID or show the catalog.';

      if (Scratch.vm && typeof Scratch.vm.on === 'function') {
        Scratch.vm.on('STAGE_SIZE_CHANGED', () => this.updateFrameAttributes());
      }
      if (Scratch.vm && Scratch.vm.runtime && typeof Scratch.vm.runtime.on === 'function') {
        Scratch.vm.runtime.on('RUNTIME_DISPOSED', () => this.closeLoader());
      }
      if (typeof window !== 'undefined') {
        // Resize/fullscreen events only restyle the mounted overlay; they never
        // replace its iframe or reassign srcdoc, so the running game keeps state.
        window.addEventListener('resize', () => this.updateFrameAttributes());
        window.addEventListener('fullscreenchange', () => this.updateFrameAttributes());
        window.addEventListener('pagehide', () => this.closeLoader());
      }
    }

    getInfo() {
      return {
        id: 'repoGameLoader',
        name: 'Repo Game Loader',
        color1: '#2563eb',
        color2: '#1d4ed8',
        color3: '#1e40af',
        blocks: [
          {
            opcode: 'openGame',
            blockType: Scratch.BlockType.COMMAND,
            text: 'open game [ID] using [MODE] buffering',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 7
              },
              MODE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'bufferModes',
                defaultValue: 'auto'
              }
            }
          },
          {
            opcode: 'showCatalog',
            blockType: Scratch.BlockType.COMMAND,
            text: 'show game catalog'
          },
          {
            opcode: 'setX',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set loader x position to [X]',
            arguments: {
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'setY',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set loader y position to [Y]',
            arguments: {
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'setWidth',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set loader width to [WIDTH]',
            arguments: {
              WIDTH: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: this.getStageWidth()
              }
            }
          },
          {
            opcode: 'setHeight',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set loader height to [HEIGHT]',
            arguments: {
              HEIGHT: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: this.getStageHeight()
              }
            }
          },
          {
            opcode: 'setInteractive',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set loader interactive to [INTERACTIVE]',
            arguments: {
              INTERACTIVE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'interactiveMenu',
                defaultValue: 'true'
              }
            }
          },
          {
            opcode: 'setResizeBehavior',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set loader resize behavior to [RESIZE]',
            arguments: {
              RESIZE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'resizeMenu',
                defaultValue: 'scale'
              }
            }
          },
          {
            opcode: 'hideLoader',
            blockType: Scratch.BlockType.COMMAND,
            text: 'hide game loader'
          },
          {
            opcode: 'showLoader',
            blockType: Scratch.BlockType.COMMAND,
            text: 'show game loader'
          },
          {
            opcode: 'closeLoader',
            blockType: Scratch.BlockType.COMMAND,
            text: 'close game loader'
          },
          {
            opcode: 'getProperty',
            blockType: Scratch.BlockType.REPORTER,
            text: 'game loader [PROPERTY]',
            arguments: {
              PROPERTY: {
                type: Scratch.ArgumentType.STRING,
                menu: 'propertyMenu',
                defaultValue: 'width'
              }
            }
          },
          {
            opcode: 'loaderIsOpen',
            blockType: Scratch.BlockType.BOOLEAN,
            text: 'game loader open?'
          },
          {
            opcode: 'loaderStatus',
            blockType: Scratch.BlockType.REPORTER,
            text: 'game loader status'
          }
        ],
        menus: {
          bufferModes: {
            acceptReporters: true,
            items: BUFFER_MODES
          },
          propertyMenu: {
            acceptReporters: true,
            items: ['x', 'y', 'width', 'height', 'visible', 'interactive', 'resize behavior', 'buffer mode', 'game ID']
          },
          interactiveMenu: {
            acceptReporters: true,
            items: ['true', 'false']
          },
          resizeMenu: {
            acceptReporters: true,
            items: ['scale', 'viewport']
          }
        }
      };
    }

    getStageWidth() {
      const width = Number(Scratch.vm && Scratch.vm.runtime && Scratch.vm.runtime.stageWidth);
      return Number.isFinite(width) && width > 0 ? width : 480;
    }

    getStageHeight() {
      const height = Number(Scratch.vm && Scratch.vm.runtime && Scratch.vm.runtime.stageHeight);
      return Number.isFinite(height) && height > 0 ? height : 360;
    }

    toNumber(value) {
      const number = Number(value);
      return Number.isFinite(number) ? number : 0;
    }

    normalizeGameId(value) {
      const text = String(value == null ? '' : value).trim();
      if (!/^\d+(?:\.0+)?$/.test(text)) return null;
      const numericId = Number(text);
      if (!Number.isSafeInteger(numericId) || numericId < 1) return null;
      return String(numericId);
    }

    normalizeBufferMode(value, fallback) {
      const mode = String(value == null ? '' : value).trim().toLowerCase();
      return BUFFER_MODES.includes(mode) ? mode : fallback;
    }

    getEffectiveWidth() {
      return this.width >= 0 ? this.width : this.getStageWidth();
    }

    getEffectiveHeight() {
      return this.height >= 0 ? this.height : this.getStageHeight();
    }

    getOverlayMode() {
      return this.resizeBehavior === 'scale' ? 'scale-centered' : 'manual';
    }

    getRendererCanvas() {
      if (!this.renderer) return null;
      return this.renderer.canvas || (this.renderer._gl && this.renderer._gl.canvas) || null;
    }

    ensureOverlayHost() {
      const parent = document.body || document.documentElement;
      if (!parent || typeof parent.appendChild !== 'function') return null;
      if (this.overlayHost) return this.overlayHost;

      const host = document.createElement('div');
      host.setAttribute('data-repo-game-loader-host', 'true');
      Object.assign(host.style, {
        position: 'fixed',
        display: 'block',
        top: '0',
        left: '0',
        width: '0',
        height: '0',
        margin: '0',
        padding: '0',
        border: '0',
        overflow: 'hidden',
        pointerEvents: 'none',
        zIndex: '2147483000',
        background: 'transparent',
        transform: 'none'
      });
      parent.appendChild(host);
      this.overlayHost = host;
      return host;
    }

    syncOverlayHost() {
      if (!this.overlayHost || !this.renderer) return;
      const canvas = this.getRendererCanvas();
      if (!canvas || typeof canvas.getBoundingClientRect !== 'function') return;
      const rect = canvas.getBoundingClientRect();
      if (!(rect.width > 0) || !(rect.height > 0)) {
        this.overlayHost.style.display = 'none';
        return;
      }
      Object.assign(this.overlayHost.style, {
        display: 'block',
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`
      });
    }

    observeStageSize() {
      if (this.stageResizeObserver) {
        try { this.stageResizeObserver.disconnect(); } catch (_) {}
        this.stageResizeObserver = null;
      }
      const canvas = this.getRendererCanvas();
      const ResizeObserverClass = typeof ResizeObserver !== 'undefined'
        ? ResizeObserver
        : (typeof window !== 'undefined' ? window.ResizeObserver : null);
      if (!canvas || typeof ResizeObserverClass !== 'function') return;

      try {
        this.stageResizeObserver = new ResizeObserverClass(() => this.updateFrameAttributes());
        this.stageResizeObserver.observe(canvas);
        if (canvas.parentElement) this.stageResizeObserver.observe(canvas.parentElement);
      } catch (_) {
        this.stageResizeObserver = null;
      }
    }

    updateFrameAttributes() {
      if (!this.frame) return;
      this.syncOverlayHost();
      const stageWidth = this.getStageWidth();
      const stageHeight = this.getStageHeight();
      const effectiveWidth = this.getEffectiveWidth();
      const effectiveHeight = this.getEffectiveHeight();
      const frame = this.frame;

      frame.style.display = this.visible ? 'block' : 'none';
      frame.style.pointerEvents = this.interactive ? 'auto' : 'none';
      frame.style.position = 'absolute';
      frame.style.border = 'none';
      frame.style.margin = '0';
      frame.style.padding = '0';
      frame.style.boxSizing = 'border-box';
      frame.style.background = '#000';

      if (this.resizeBehavior === 'scale') {
        frame.style.width = `${effectiveWidth}px`;
        frame.style.height = `${effectiveHeight}px`;
        frame.style.transform = `translate(${-effectiveWidth / 2 + this.x}px, ${-effectiveHeight / 2 - this.y}px)`;
        frame.style.top = '0';
        frame.style.left = '0';
      } else {
        // Viewport mode uses proportions so it tracks fullscreen and responsive
        // changes to the visible stage size, like TurboWarp's Iframe extension.
        frame.style.width = `${(effectiveWidth / stageWidth) * 100}%`;
        frame.style.height = `${(effectiveHeight / stageHeight) * 100}%`;
        frame.style.transform = '';
        frame.style.top = `${(0.5 - effectiveHeight / 2 / stageHeight - this.y / stageHeight) * 100}%`;
        frame.style.left = `${(0.5 - effectiveWidth / 2 / stageWidth + this.x / stageWidth) * 100}%`;
      }
    }

    setX(args) {
      this.x = this.toNumber(args.X);
      this.updateFrameAttributes();
      this.lastStatus = `Loader x position set to ${this.x}.`;
    }

    setY(args) {
      this.y = this.toNumber(args.Y);
      this.updateFrameAttributes();
      this.lastStatus = `Loader y position set to ${this.y}.`;
    }

    setWidth(args) {
      this.width = this.toNumber(args.WIDTH);
      this.updateFrameAttributes();
      this.lastStatus = this.width < 0
        ? `Loader width reset to stage width (${this.getStageWidth()}).`
        : `Loader width set to ${this.width}.`;
    }

    setHeight(args) {
      this.height = this.toNumber(args.HEIGHT);
      this.updateFrameAttributes();
      this.lastStatus = this.height < 0
        ? `Loader height reset to stage height (${this.getStageHeight()}).`
        : `Loader height set to ${this.height}.`;
    }

    setInteractive(args) {
      this.interactive = String(args.INTERACTIVE).toLowerCase() === 'true';
      this.updateFrameAttributes();
      this.lastStatus = `Loader interaction ${this.interactive ? 'enabled' : 'disabled'}.`;
    }

    setResizeBehavior(args) {
      const behavior = String(args.RESIZE).toLowerCase();
      if (behavior !== 'scale' && behavior !== 'viewport') return;
      this.resizeBehavior = behavior;
      if (this.overlay) {
        this.overlay.mode = this.getOverlayMode();
        if (this.renderer && typeof this.renderer._updateOverlays === 'function') {
          this.renderer._updateOverlays();
        }
        this.updateFrameAttributes();
      }
      this.lastStatus = `Loader resize behavior set to ${behavior}.`;
    }

    openGame(args) {
      const gameId = this.normalizeGameId(args.ID);
      if (!gameId) {
        this.lastStatus = 'Enter a positive whole-number game ID.';
        return;
      }
      // ID 5 is larger than the small-buffer limit; preserve legacy defaults for other IDs.
      const fallback = gameId === '5' ? 'auto' : (args.MODE == null ? 'small' : 'auto');
      const bufferMode = this.normalizeBufferMode(args.MODE, fallback);
      this.openLoader(`penguinmod-game:${gameId}:size=${bufferMode}`, gameId, bufferMode);
    }

    // Kept for compatibility with projects created before the buffering dropdown.
    openLargeGame(args) {
      const gameId = this.normalizeGameId(args.ID);
      if (!gameId) {
        this.lastStatus = 'Enter a positive whole-number game ID.';
        return;
      }
      this.openLoader(`penguinmod-game:${gameId}:size=large`, gameId, 'large');
    }

    showCatalog() {
      this.openLoader('penguinmod-game:catalog', 'catalog', 'auto');
    }

    getRenderer() {
      return (Scratch.vm && Scratch.vm.renderer) || Scratch.renderer || null;
    }

    openLoader(frameName, gameId, bufferMode) {
      const renderer = this.getRenderer();
      if (!renderer || typeof renderer.addOverlay !== 'function' || typeof renderer.removeOverlay !== 'function') {
        this.lastStatus = 'PenguinMod stage overlay API is unavailable. Load this extension unsandboxed in PenguinMod.';
        return;
      }
      if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        this.lastStatus = 'The browser document is unavailable.';
        return;
      }

      const normalizedGameId = gameId || '';
      const normalizedBufferMode = this.normalizeBufferMode(bufferMode, 'auto');
      const sameRequestIsStillMounted = this.frame
        && this.frame.isConnected !== false
        && this.renderer === renderer
        && this.frame.name === frameName
        && this.currentGameId === normalizedGameId
        && this.currentBufferMode === normalizedBufferMode;

      // Fullscreen/project-size changes can cause a project's opener script to
      // run again. Reuse the existing browsing context for the same request so
      // its game state is not reset by assigning srcdoc a second time.
      if (sameRequestIsStillMounted) {
        this.visible = true;
        this.updateFrameAttributes();
        this.lastStatus = frameName === 'penguinmod-game:catalog'
          ? 'Game catalog is already open.'
          : `Game ${normalizedGameId} is already open with ${normalizedBufferMode} buffering.`;
        return;
      }

      this.closeLoader();
      const frame = document.createElement('iframe');
      frame.title = frameName === 'penguinmod-game:catalog' ? 'Game catalog' : 'Selected game loader';
      frame.name = frameName;
      frame.setAttribute('name', frameName);
      // Both this launcher frame and the inner ID 5 game frame need pointer
      // lock permission. Keep the loader sandboxed without same-origin access.
      frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock');
      frame.setAttribute('allow', 'fullscreen; autoplay; gamepad');
      frame.setAttribute('allowfullscreen', '');
      frame.setAttribute('referrerpolicy', 'no-referrer');

      this.frame = frame;
      this.renderer = renderer;
      this.currentGameId = normalizedGameId;
      this.currentBufferMode = normalizedBufferMode;
      this.visible = true;
      this.updateFrameAttributes();

      try {
        this.overlay = renderer.addOverlay(frame, this.getOverlayMode());
        const host = this.ensureOverlayHost();
        if (host && this.overlay && this.overlay.container) {
          // Keep the renderer's overlay wrapper, but anchor it in a persistent
          // body-level host. PenguinMod rebuilds/reparents stage overlays when
          // entering fullscreen; leaving the iframe under that subtree reloads
          // its browsing context and resets the running game.
          host.appendChild(this.overlay.container);
          Object.assign(this.overlay.container.style, {
            position: 'absolute',
            top: '0',
            left: '0',
            pointerEvents: 'none'
          });
          this.syncOverlayHost();
          this.observeStageSize();
        }
        if (normalizedGameId === '15') {
          // Register the SMC host before loading its sandboxed launcher.
          const random = new Uint8Array(24);
          if (!window.crypto || !window.crypto.getRandomValues) throw new Error('Secure randomness is unavailable.');
          window.crypto.getRandomValues(random);
          const channel = Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('');
          const bridge = SuperMarioConstructStorage.createHostBridge({ hostWindow: window, indexedDB: window.indexedDB, IDBKeyRange: window.IDBKeyRange });
          this.smcBridge = bridge;
          bridge.setActiveFrame(frame.contentWindow, channel, error => {
            if (this.frame === frame) this.lastStatus = `Super Mario Construct storage error: ${error.message || error}`;
          });
          this.lastStatus = 'Loading Super Mario Construct storage-enabled loader…';
          fetch('https://raw.githubusercontent.com/k1412483/ubutilsplus-games/refs/heads/main/loader.html', {
            mode: 'cors', credentials: 'omit', cache: 'no-store'
          }).then(response => {
            if (!response.ok) throw new Error(`Loader returned HTTP ${response.status}.`);
            return response.text();
          }).then(source => {
            if (this.frame !== frame) return;
            if (!source || source.length > 2 * 1024 * 1024) throw new Error('Invalid loader response.');
            frame.srcdoc = source;
            this.lastStatus = `Opened game 15 with ${this.currentBufferMode} buffering.`;
          }).catch(error => {
            if (this.frame !== frame) return;
            this.closeLoader();
            this.lastStatus = `Could not load Super Mario Construct: ${error.message || error}`;
          });
        } else if (normalizedGameId === '5') {
          // Register before navigating so the opaque loader cannot race its hello.
          const random = new Uint8Array(24);
          if (!window.crypto || !window.crypto.getRandomValues) throw new Error('Secure randomness is unavailable.');
          window.crypto.getRandomValues(random);
          const channel = Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('');
          const bridge = EaglerId5HostStorage.createHostBridge({ hostWindow: window, indexedDB: window.indexedDB, IDBKeyRange: window.IDBKeyRange });
          this.eaglerBridge = bridge;
          bridge.setActiveFrame(frame.contentWindow, channel, error => {
            if (this.frame === frame) this.lastStatus = `Eaglercraft storage error: ${error.message || error}`;
          });
          this.lastStatus = 'Loading Eaglercraft storage-enabled loader…';
          fetch('https://raw.githubusercontent.com/k1412483/ubutilsplus-games/refs/heads/main/loader.html', {
            mode: 'cors', credentials: 'omit', cache: 'no-store'
          }).then(response => {
            if (!response.ok) throw new Error(`Loader returned HTTP ${response.status}.`);
            return response.text();
          }).then(source => {
            if (this.frame !== frame) return;
            if (!source || source.length > 2 * 1024 * 1024) throw new Error('Invalid loader response.');
            frame.srcdoc = source;
            this.lastStatus = `Opened game 5 with ${this.currentBufferMode} buffering.`;
          }).catch(error => {
            if (this.frame !== frame) return;
            this.closeLoader();
            this.lastStatus = `Could not load Eaglercraft: ${error.message || error}`;
          });
        } else {
          frame.srcdoc = LOADER_HTML;
          this.lastStatus = frameName === 'penguinmod-game:catalog'
            ? 'Opened the bundled game catalog.'
            : `Opened game ${gameId} with ${this.currentBufferMode} buffering.`;
        }
      } catch (error) {
        const reason = error && error.message ? error.message : String(error);
        this.closeLoader();
        this.lastStatus = `Could not create the stage overlay: ${reason}`;
      }
    }

    hideLoader() {
      if (!this.frame) {
        this.lastStatus = 'Loader is closed';
        return;
      }
      this.visible = false;
      this.frame.style.display = 'none';
      this.lastStatus = 'Loader hidden';
    }

    showLoader() {
      if (!this.frame) {
        this.lastStatus = 'Loader is closed';
        return;
      }
      this.visible = true;
      this.frame.style.display = 'block';
      this.lastStatus = 'Loader shown';
    }

    closeLoader() {
      if (this.smcBridge) { this.smcBridge.dispose(); this.smcBridge = null; }
      if (this.eaglerBridge) { this.eaglerBridge.dispose(); this.eaglerBridge = null; }
      if (!this.frame && !this.overlayHost) return;
      const frame = this.frame;
      const renderer = this.renderer;
      const overlay = this.overlay;
      const host = this.overlayHost;
      const resizeObserver = this.stageResizeObserver;
      this.frame = null;
      this.renderer = null;
      this.overlay = null;
      this.overlayHost = null;
      this.stageResizeObserver = null;
      this.currentGameId = '';
      this.currentBufferMode = 'auto';
      this.visible = false;
      try { resizeObserver && resizeObserver.disconnect(); } catch (_) {}
      try { frame && renderer && renderer.removeOverlay(frame); } catch (_) {}
      try { overlay && overlay.container && overlay.container.remove(); } catch (_) {}
      try { frame && (frame.srcdoc = ''); } catch (_) {}
      try { frame && frame.remove(); } catch (_) {}
      try { host && host.remove(); } catch (_) {}
      this.lastStatus = 'Loader is closed';
    }

    getProperty(args) {
      switch (String(args.PROPERTY).toLowerCase()) {
        case 'x': return this.x;
        case 'y': return this.y;
        case 'width': return this.getEffectiveWidth();
        case 'height': return this.getEffectiveHeight();
        case 'visible': return Boolean(this.frame && this.visible);
        case 'interactive': return this.interactive;
        case 'resize behavior': return this.resizeBehavior;
        case 'buffer mode': return this.currentBufferMode;
        case 'game id': return this.currentGameId;
        default: return '';
      }
    }

    loaderIsOpen() {
      return Boolean(this.frame);
    }

    loaderStatus() {
      return this.lastStatus;
    }
  }

  Scratch.extensions.register(new RepoGameLoader());
})(Scratch);
