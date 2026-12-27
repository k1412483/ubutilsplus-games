/* ID 5 runtime: page/worker transport and preference bridge. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.EaglerId5Runtime = api;
})(globalThis, function () {
  'use strict';
  const TIMEOUT = 30000;
  function transfers(payload) {
    const buffers = [];
    if (payload && payload.bytes instanceof ArrayBuffer) buffers.push(payload.bytes);
    for (const item of (payload && payload.operations) || []) {
      if (item && item.bytes instanceof ArrayBuffer) buffers.push(item.bytes);
    }
    return buffers;
  }
  function pendingCalls(send, fail) {
    let nextId = 0;
    const pending = new Map();
    return {
      call(op, payload) {
        return new Promise((resolve, reject) => {
          const id = ++nextId;
          const timer = setTimeout(() => {
            if (!pending.has(id)) return;
            pending.delete(id);
            const error = new Error('Persistent storage request timed out.');
            reject(error); fail(error);
          }, TIMEOUT);
          pending.set(id, { resolve, reject, timer });
          try { send({ id, op, payload: payload || {} }, transfers(payload)); }
          catch (error) { clearTimeout(timer); pending.delete(id); reject(error); fail(error); }
        });
      },
      receive(data) {
        if (!data || !Number.isSafeInteger(data.id) || typeof data.ok !== 'boolean') return;
        const item = pending.get(data.id);
        if (!item) return;
        pending.delete(data.id); clearTimeout(item.timer);
        if (data.ok) item.resolve(data.result);
        else { const error = new Error(String(data.error || 'Persistent storage failed.')); item.reject(error); fail(error); }
      },
      size() { return pending.size; }
    };
  }
  function storage(initial, write) {
    const values = new Map(Object.entries(initial || {}).map(([k, v]) => [String(k), String(v)]));
    const methods = {
      getItem(k) { k = String(k); return values.has(k) ? values.get(k) : null; },
      setItem(k, v) { k = String(k); v = String(v); values.set(k, v); if (write) write('pref-put', { key: k, value: v }); },
      removeItem(k) { k = String(k); values.delete(k); if (write) write('pref-delete', { key: k }); },
      clear() { values.clear(); if (write) write('pref-clear', {}); },
      key(i) { return Array.from(values.keys())[Number(i)] ?? null; }
    };
    return new Proxy(Object.create(null), {
      get(target, k) {
        if (k === 'length') return values.size;
        if (Object.prototype.hasOwnProperty.call(methods, k)) return methods[k];
        return typeof k === 'string' && values.has(k) ? values.get(k) : Reflect.get(target, k);
      },
      set(_target, k, v) { if (typeof k !== 'string') return false; methods.setItem(k, v); return true; },
      deleteProperty(_target, k) { if (typeof k !== 'string') return false; methods.removeItem(k); return true; },
      ownKeys() { return Array.from(values.keys()); },
      getOwnPropertyDescriptor(_target, k) {
        return typeof k === 'string' && values.has(k) ? { configurable: true, enumerable: true, writable: true, value: values.get(k) } : undefined;
      }
    });
  }
  // The bundled game supports a positive meshWorkerCount override. Its
  // adaptive default starts with one worker; on clearly capable devices,
  // prewarm two to let chunk meshes be built in parallel sooner. Unknown or
  // smaller devices retain the game's own adaptive resource safeguards.
  function installMeshOptimization(target, hardware) {
    const cores = Number(hardware && hardware.hardwareConcurrency);
    const memory = Number(hardware && hardware.deviceMemory);
    if (!Number.isFinite(cores) || cores < 8 || !Number.isFinite(memory) || memory < 8 ||
        Object.prototype.hasOwnProperty.call(target, 'eaglercraftXOpts')) return false;
    try {
      Object.defineProperty(target, 'eaglercraftXOpts', {
        configurable: true, enumerable: true,
        set(options) {
          try {
            if (options && options.meshWorkers === true && options.meshWorkerCount === -1) options.meshWorkerCount = 2;
          } catch (_) { /* Frozen or unusual options retain their existing value. */ }
          Object.defineProperty(target, 'eaglercraftXOpts', { configurable: true, enumerable: true, writable: true, value: options });
        }
      });
      return true;
    } catch (_) { return false; }
  }
  function installWorker() {
    self.addEventListener('message', function init(event) {
      if (!event.data || event.data.type !== 'pm-id5-worker-init' || !event.ports || !event.ports[0]) return;
      event.stopImmediatePropagation();
      self.removeEventListener('message', init);
      const port = event.ports[0];
      let failed = false;
      function fatal(error) {
        if (failed) return; failed = true;
        try { port.postMessage({ type: 'fatal', message: String(error && error.message || error) }); } catch (_) {}
      }
      const calls = pendingCalls((request, buffers) => port.postMessage({ type: 'request', ...request }, buffers), fatal);
      port.onmessage = e => { if (e.data && e.data.type === 'response') calls.receive(e.data); };
      try {
        Object.defineProperty(self, 'indexedDB', {
          configurable: true, value: EaglerId5IndexedDB.createAdapter({ rpc: (op, data) => calls.call(op, data), onFatal: fatal })
        });
        port.postMessage({ type: 'ready' });
      } catch (error) { fatal(error); }
    });
  }
  function installGame(config) {
    if (!config || typeof config.secret !== 'string' || !config.adapterSource || !config.runtimeSource)
      throw new Error('Invalid ID 5 storage bridge configuration.');
    let failed = false;
    function fatal(error) {
      if (failed) return; failed = true;
      try { parent.postMessage({ type: 'pm-id5-fatal', secret: config.secret, message: String(error && error.message || error) }, '*'); } catch (_) {}
    }
    const calls = pendingCalls((request, buffers) => parent.postMessage({ type: 'pm-id5-request', secret: config.secret, ...request }, '*', buffers), fatal);
    addEventListener('message', event => {
      const d = event.data;
      if (event.source === parent && d && d.type === 'pm-id5-response' && d.secret === config.secret) calls.receive(d);
    });
    addEventListener('beforeunload', event => { if (calls.size()) { event.preventDefault(); event.returnValue = ''; } });
    try {
      installMeshOptimization(window, window.navigator);
      Object.defineProperty(window, 'indexedDB', {
        configurable: true, value: EaglerId5IndexedDB.createAdapter({ rpc: (op, data) => calls.call(op, data), onFatal: fatal })
      });
      Object.defineProperty(window, 'localStorage', {
        configurable: true, value: storage(config.preferences, (op, data) => { calls.call(op, data).catch(() => {}); })
      });
      Object.defineProperty(window, 'sessionStorage', { configurable: true, value: storage(null, null) });
      Object.defineProperty(window, 'caches', { configurable: true, value: undefined });
      const blobs = new Map();
      const create = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = function (blob) { const url = create(blob); if (blob && blob.type === 'text/javascript') blobs.set(url, blob); return url; };
      URL.revokeObjectURL = function (url) { blobs.delete(String(url)); return revoke(url); };
      const OriginalWorker = window.Worker;
      if (typeof OriginalWorker !== 'function') throw new Error('Worker support is required for persistent ID 5 worlds.');
      window.Worker = new Proxy(OriginalWorker, {
        construct(target, args, newTarget) {
          const originalURL = String(args[0]);
          const server = typeof window.__eaglerWasmServerWorkerBootstrapURL === 'string' && originalURL === window.__eaglerWasmServerWorkerBootstrapURL;
          if (!server) return Reflect.construct(target, args, newTarget);
          const blob = blobs.get(originalURL);
          if (!blob) { const error = new Error('The integrated-server worker bootstrap could not be secured.'); fatal(error); throw error; }
          const bootstrap = create(new Blob([config.adapterSource, '\n', config.runtimeSource, '\nEaglerId5Runtime.installWorker();\n', blob], { type: 'text/javascript' }));
          let worker;
          try { worker = Reflect.construct(target, [bootstrap, ...args.slice(1)], newTarget); }
          catch (error) { revoke(bootstrap); fatal(error); throw error; }
          const channel = new MessageChannel();
          channel.port1.onmessage = async event => {
            const d = event.data;
            if (!d) return;
            if (d.type === 'fatal') { fatal(new Error(d.message || 'Server worker storage failed.')); return; }
            if (d.type !== 'request' || !Number.isSafeInteger(d.id) || d.id <= 0 || typeof d.op !== 'string') return;
            try {
              const value = await calls.call(d.op, d.payload);
              channel.port1.postMessage({ type: 'response', id: d.id, ok: true, result: value }, value instanceof ArrayBuffer ? [value] : []);
            } catch (error) {
              try { channel.port1.postMessage({ type: 'response', id: d.id, ok: false, error: String(error && error.message || error) }); } catch (_) {}
            }
          };
          worker.addEventListener('error', () => fatal(new Error('The integrated-server worker failed.')));
          const terminate = worker.terminate.bind(worker);
          worker.terminate = function () { channel.port1.close(); revoke(bootstrap); return terminate(); };
          try { worker.postMessage({ type: 'pm-id5-worker-init' }, [channel.port2]); }
          catch (error) { worker.terminate(); fatal(error); throw error; }
          return worker;
        }
      });
    } catch (error) { fatal(error); throw error; }
  }
  return { installGame, installWorker, installMeshOptimization, storage };
});
