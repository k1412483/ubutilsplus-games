/* Super Mario Construct runtime bridge. Installed only in its game frame. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SuperMarioConstructRuntime = api;
})(globalThis, function () {
  'use strict';
  function installGame(target, secret) {
    if (!target || typeof secret !== 'string' || secret.length < 16) throw new Error('Invalid Super Mario Construct storage session.');
    let nextId = 0;
    let failed = false;
    const pending = new Map();
    function fail(error) {
      if (failed) return;
      failed = true;
      const message = String(error && error.message || error);
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error(message)); }
      pending.clear();
      target.parent.postMessage({ type: 'pm-smc-fatal', secret, message }, '*');
    }
    function call(op, fields) {
      if (failed) return Promise.reject(new Error('Super Mario Construct storage is unavailable.'));
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => fail(new Error('Storage request timed out.')), 60000);
        pending.set(id, { resolve, reject, timer });
        try { target.parent.postMessage({ ...fields, type: 'pm-smc-request', secret, id, op }, '*'); }
        catch (error) { fail(error); }
      });
    }
    target.addEventListener('message', event => {
      const data = event.data;
      if (event.source !== target.parent || !data || data.type !== 'pm-smc-response' || data.secret !== secret) return;
      const item = pending.get(data.id);
      if (!item) return;
      if (!data.ok) { fail(new Error(String(data.error || 'Storage operation failed.'))); return; }
      pending.delete(data.id); clearTimeout(item.timer); item.resolve(data.result);
    });
    target.addEventListener('beforeunload', event => { if (pending.size) { event.preventDefault(); event.returnValue = ''; } });
    class RemoteStorage {
      constructor(name) { if (typeof name !== 'string' || !name) throw new TypeError('Invalid store name'); this.name = name; }
      ready() { return Promise.resolve(); }
      get(key) { return call('get', { container: this.name, key }); }
      set(key, value) { return call('set', { container: this.name, key, value }); }
      delete(key) { return call('delete', { container: this.name, key }); }
      clear() { return call('clear', { container: this.name }); }
      keys() { return call('keys', { container: this.name }); }
      values() { return call('values', { container: this.name }); }
      entries() { return call('entries', { container: this.name }); }
    }
    // This exact Construct export executes c3main on the window, not a worker.
    // Replace its key-value container before localforage captures the class.
    target.__pmSMCKVStorage = RemoteStorage;
    Object.defineProperty(target, 'indexedDB', { configurable: true, value: {} });
    let embedded;
    Object.defineProperty(target, 'c3_base64files', {
      configurable: true,
      get() { return embedded; },
      set(files) {
        try {
          const runtime = files && files['scripts/c3main.js'];
          const marker = 'self.KVStorageContainer=Jr';
          if (!runtime || typeof runtime.str !== 'string' || !runtime.str.includes(marker)) throw new Error('Unsupported Construct runtime: storage adapter could not be installed.');
          runtime.str = runtime.str.replace(marker, 'self.KVStorageContainer=window.__pmSMCKVStorage');
          embedded = files;
          Object.defineProperty(target, 'c3_base64files', { configurable: true, enumerable: true, writable: true, value: files });
        } catch (error) { fail(error); throw error; }
      }
    });
    // The optional online account integration reads localStorage directly. This
    // opaque frame cannot access it; keep it usable for this session only.
    const values = new Map();
    const local = {
      get length() { return values.size; },
      getItem(key) { key = String(key); return values.has(key) ? values.get(key) : null; },
      setItem(key, value) { values.set(String(key), String(value)); },
      removeItem(key) { values.delete(String(key)); },
      clear() { values.clear(); },
      key(index) { return Array.from(values.keys())[Number(index)] ?? null; }
    };
    Object.defineProperty(target, 'localStorage', { configurable: true, value: local });
  }
  return { installGame };
});
