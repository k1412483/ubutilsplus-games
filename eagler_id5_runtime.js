/* ID 5 runtime: page/worker transport and preference bridge. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.EaglerId5Runtime = api;
})(globalThis, function () {
  'use strict';
  const TIMEOUT = 30000;
  // A plain setTimeout fires immediately when a slept machine wakes, even
  // though the request has had almost no active time and may complete
  // moments later -- which used to fail the whole session as a false
  // storage timeout. Discount wall-clock time that advanced far beyond
  // the monotonic clock (system suspend) and keep waiting on active time.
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
          const cancelTimer = sleepAwareTimeout(TIMEOUT, () => {
            if (!pending.has(id)) return;
            pending.delete(id);
            const error = new Error('Persistent storage request timed out.');
            reject(error); fail(error);
          });
          pending.set(id, { resolve, reject, timer: cancelTimer });
          try { send({ id, op, payload: payload || {} }, transfers(payload)); }
          catch (error) { cancelTimer(); pending.delete(id); reject(error); fail(error); }
        });
      },
      receive(data) {
        if (!data || !Number.isSafeInteger(data.id) || typeof data.ok !== 'boolean') return;
        const item = pending.get(data.id);
        if (!item) return;
        pending.delete(data.id); item.timer();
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
  // The game ships an adaptive mesh pool (meshWorkerCount: -1) that starts
  // with one worker, trials another only under sustained queue saturation,
  // and rolls it back -- learning a lower ceiling -- if frame times worsen
  // during the trial. In this hosted layout that trial is easy to fail for
  // reasons unrelated to steady-state meshing: the trial worker boots while
  // chunk-load bursts are also competing for the client main thread (which
  // relays every server-worker storage RPC), so the pool can learn a
  // ceiling of one worker and never retry, leaving chunk meshing serial.
  // On clearly capable devices, skip the trial trap with an explicit floor
  // of two mesh workers (three on very wide machines). Everything else --
  // smaller or unknown devices -- keeps the game's adaptive pool untouched.
  function installMeshOptimization(target, hardware) {
    const cores = Number(hardware && hardware.hardwareConcurrency);
    const memory = Number(hardware && hardware.deviceMemory);
    // deviceMemory is a coarse Chrome-only hint (undefined in Firefox and
    // Safari, capped at 8 where present). Reject only known-low memory;
    // unknown memory on an eight-core device is treated as capable.
    const memoryKnownLow = Number.isFinite(memory) && memory > 0 && memory < 8;
    if (!Number.isFinite(cores) || cores < 8 || memoryKnownLow ||
        Object.prototype.hasOwnProperty.call(target, 'eaglercraftXOpts')) return false;
    const workers = cores >= 16 ? 3 : 2;
    try {
      Object.defineProperty(target, 'eaglercraftXOpts', {
        configurable: true, enumerable: true,
        set(options) {
          try {
            if (options && options.meshWorkers === true && options.meshWorkerCount === -1) options.meshWorkerCount = workers;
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
      // The init message carries a direct MessagePort to the host bridge
      // (ports[0]) and the legacy frame-relayed port (ports[1]). Relayed
      // storage round-trips through the game frame's main thread -- the
      // renderer -- so a long frame (chunk meshing, GC) stalls every
      // server storage request, including the integrated server's
      // synchronous chunk fetches on its tick thread. Prefer the direct
      // port when the host acknowledges it; until the choice is made,
      // requests are buffered (their buffers are not yet transferred).
      // A loader/host without direct-port support never acknowledges, so
      // after a short wait the buffered requests fall back to the relay
      // port, preserving the previous behaviour exactly. A single-port
      // init (older frame) is treated as the relay and used immediately.
      const direct = event.ports[0];
      const relay = event.ports[1] || null;
      let failed = false;
      function fatal(error) {
        if (failed) return; failed = true;
        const message = { type: 'fatal', message: String(error && error.message || error) };
        try { if (relay) relay.postMessage(message); } catch (_) {}
        try { direct.postMessage(message); } catch (_) {}
      }
      let chosen = relay ? null : direct;
      const buffered = [];
      function choose(port) {
        if (chosen) return;
        chosen = port;
        for (const [request, buffers] of buffered.splice(0)) {
          try { port.postMessage({ type: 'request', ...request }, buffers); }
          catch (error) { fatal(error); }
        }
      }
      const calls = pendingCalls((request, buffers) => {
        if (!chosen) { buffered.push([request, buffers]); return; }
        try { chosen.postMessage({ type: 'request', ...request }, buffers); }
        catch (error) { fatal(error); }
      }, fatal);
      function onPortMessage(e) {
        const d = e.data;
        if (!d) return;
        if (d.type === 'pm-id5-port-ready') choose(direct);
        else if (d.type === 'response') calls.receive(d);
      }
      direct.onmessage = onPortMessage;
      if (relay && relay !== direct) relay.onmessage = onPortMessage;
      try {
        Object.defineProperty(self, 'indexedDB', {
          configurable: true, value: EaglerId5IndexedDB.createAdapter({ rpc: (op, data) => calls.call(op, data), onFatal: fatal })
        });
        if (relay) relay.postMessage({ type: 'ready' });
        else direct.postMessage({ type: 'ready' });
        if (relay) {
          direct.postMessage({ type: 'pm-id5-port-hello' });
          sleepAwareTimeout(2500, () => choose(relay));
        }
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
          // Direct port to the host bridge (registered with the loader
          // below). The worker prefers it over the frame relay above so
          // server storage stops waiting on renderer frames; if the host
          // never acknowledges the port, the worker falls back to this
          // relay channel unchanged.
          const direct = new MessageChannel();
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
          try { worker.postMessage({ type: 'pm-id5-worker-init' }, [direct.port2, channel.port2]); }
          catch (error) { worker.terminate(); fatal(error); throw error; }
          try {
            parent.postMessage({ type: 'pm-id5-worker-port', secret: config.secret }, '*', [direct.port1]);
          } catch (_) { /* The worker falls back to the frame relay. */ }
          return worker;
        }
      });
    } catch (error) { fatal(error); throw error; }
  }
  return { installGame, installWorker, installMeshOptimization, sleepAwareTimeout, storage };
});
