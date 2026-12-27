/*
 * ID 5 IndexedDB subset for the game client and integrated-server worker.
 * The caller supplies an asynchronous, ordered, persistent RPC transport.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.EaglerId5IndexedDB = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createAdapter({ rpc, onFatal = () => {} }) {
    if (typeof rpc !== 'function') throw new TypeError('A persistent storage RPC is required.');
    // Cursor callbacks need separate tasks, but a chain of timers is clamped
    // by browsers to several milliseconds per entry. MessageChannel keeps
    // callbacks asynchronous without that per-file delay when listing worlds.
    // Transaction/open startup uses the same turn instead of setTimeout(0):
    // nested timers can be clamped to >=4ms each (and throttled in hidden
    // tabs), which taxed every single-file filesystem operation, while
    // message turns are neither clamped nor timer-throttled. The fallback
    // inside nextCursorTurn keeps a timer only where MessageChannel is absent.
    const timerDefer = fn => setTimeout(fn, 0);
    let cursorChannel = null;
    let cursorChannelUnavailable = false;
    const cursorWaiters = [];
    function nextCursorTurn() {
      return new Promise(resolve => {
        if (!cursorChannel && !cursorChannelUnavailable) {
          try {
            if (typeof MessageChannel !== 'function') throw new Error('MessageChannel unavailable');
            cursorChannel = new MessageChannel();
            const channel = cursorChannel;
            channel.port1.onmessage = () => {
              const next = cursorWaiters.shift();
              if (!cursorWaiters.length && channel.port1.unref) channel.port1.unref();
              if (next) next();
            };
            if (channel.port1.unref) channel.port1.unref();
            if (channel.port2.unref) channel.port2.unref();
          } catch (_) { cursorChannelUnavailable = true; cursorChannel = null; }
        }
        if (!cursorChannel) { timerDefer(resolve); return; }
        cursorWaiters.push(resolve);
        if (cursorChannel.port1.ref) cursorChannel.port1.ref();
        try { cursorChannel.port2.postMessage(0); }
        catch (_) {
          cursorWaiters.pop();
          if (!cursorWaiters.length && cursorChannel.port1.unref) cursorChannel.port1.unref();
          timerDefer(resolve);
        }
      });
    }
    // Fast path for starting work on a microtask instead of spending a
    // full task turn first. Filesystem callers queue their requests
    // synchronously right after creating a transaction (or attaching
    // handlers after open()), so by the time a microtask runs the work
    // list is complete and the RPC can be issued immediately -- saving one
    // event-loop hop per operation, which matters when chunk loading
    // performs thousands of single-file transactions. If nothing has been
    // queued yet, fall back to a task turn so requests added from a later
    // microtask still land inside the transaction, matching real
    // IndexedDB lifetime rules.
    function deferWhenReady(isReady, fn) {
      // Two microtask hops: requests added synchronously, or from a
      // continuation queued at creation time, are visible by the check.
      Promise.resolve().then(() => Promise.resolve()).then(() => {
        if (isReady()) fn();
        else nextCursorTurn().then(fn);
      });
    }
    function report(error) { try { onFatal(error); } catch (_) {} }
    // Transaction RPCs must reach the host in transaction-creation order.
    // The host bridge executes immediately, so real IndexedDB can only
    // serialize transactions it has seen, in the order it sees them. A
    // readwrite transaction batches its operations and may not issue its
    // batch until a later task turn (see deferWhenReady), while a readonly
    // transaction created after it can fast-start on a microtask --
    // without an issuance gate the read would overtake the pending write
    // and observe stale data, and two overlapping writes could land in
    // reverse order. Gate issuance (not completion) on every previously
    // created transaction having issued: pipelining is preserved because
    // the host's own transactions still serialize completion.
    let issuanceChain = Promise.resolve();
    function key(value) {
      const result = Array.isArray(value) && value.length === 1 ? value[0] : value;
      if (typeof result !== 'string') throw new TypeError('Only string filesystem keys are supported.');
      return result;
    }
    function bounds(range) {
      if (range == null) return {};
      if (typeof range === 'string' || Array.isArray(range)) {
        const path = key(range);
        return { lower: path, upper: path };
      }
      if (typeof range !== 'object' || !('lower' in range) || !('upper' in range))
        throw new TypeError('Unsupported filesystem key range.');
      const result = {};
      if (range.lower !== undefined) result.lower = key(range.lower);
      if (range.upper !== undefined) result.upper = key(range.upper);
      result.lowerOpen = !!range.lowerOpen;
      result.upperOpen = !!range.upperOpen;
      return result;
    }
    class Events {
      constructor() { this.listeners = Object.create(null); }
      addEventListener(type, callback) {
        if (typeof callback === 'function' || (callback && typeof callback.handleEvent === 'function'))
          (this.listeners[type] || (this.listeners[type] = [])).push(callback);
      }
      removeEventListener(type, callback) {
        this.listeners[type] = (this.listeners[type] || []).filter(fn => fn !== callback);
      }
      emit(type, extra = {}) {
        const event = { type, target: this, currentTarget: this, ...extra };
        const handlers = (this.listeners[type] || []).slice();
        if (typeof this['on' + type] === 'function') handlers.push(this['on' + type]);
        for (const handler of handlers) {
          if (typeof handler === 'function') handler.call(this, event);
          else handler.handleEvent(event);
        }
      }
    }
    class Request extends Events {
      constructor() { super(); this.result = undefined; this.error = null; this.readyState = 'pending'; }
      success(value) { this.result = value; this.readyState = 'done'; this.emit('success'); }
      failure(error) { this.error = error; this.readyState = 'done'; this.emit('error'); }
    }
    class Transaction extends Events {
      constructor(databaseName, mode) {
        super(); this.databaseName = databaseName; this.mode = mode; this.jobs = []; this.started = false; this.error = null;
        this.priorIssued = issuanceChain;
        this.issued = new Promise(resolve => { this.resolveIssued = resolve; });
        issuanceChain = this.issued;
        deferWhenReady(() => this.jobs.length > 0, () => this.run());
      }
      objectStore(name) {
        if (name !== 'filesystem') throw new Error('Unknown filesystem object store.');
        return new Store(this);
      }
      add(kind, data) {
        if (this.started) throw new Error('Transaction is no longer accepting requests.');
        const request = new Request();
        this.jobs.push({ kind, data, request });
        return request;
      }
      async run() {
        this.started = true;
        try {
          await this.priorIssued;
          if (this.mode === 'readwrite') {
            const operations = this.jobs.map(job => {
              if (job.kind === 'put') return { op: 'put', path: job.data.path, bytes: job.data.bytes };
              if (job.kind === 'delete') return { op: 'delete', path: job.data.path };
              if (job.kind === 'delete-range') return { op: 'delete-range', ...job.data };
              throw new Error('Unsupported operation in a write transaction.');
            });
            const batch = rpc('batch', { databaseName: this.databaseName, operations });
            this.resolveIssued();
            await batch;
            for (const job of this.jobs) job.request.success(undefined);
          } else {
            // Issue every job's RPC up front so a multi-request transaction
            // pays one relay round trip instead of one per request (a direct
            // IndexedDB transaction pipelines its queued requests), then
            // deliver successes in the original job order. Single-request
            // transactions -- the game's norm -- behave exactly as before.
            const started = this.jobs.map(job => {
              let promise;
              if (job.kind === 'get') {
                promise = rpc('get', { databaseName: this.databaseName, path: job.data.path });
              } else if (job.kind === 'count') {
                promise = rpc('count', { databaseName: this.databaseName, ...job.data });
              } else if (job.kind === 'cursor') {
                promise = rpc('list', { databaseName: this.databaseName, ...job.data });
              } else {
                throw new Error('Unsupported operation in a read transaction.');
              }
              promise.catch(() => {}); // Delivered in job order below; avoid unhandled-rejection noise meanwhile.
              return promise;
            });
            this.resolveIssued();
            for (let index = 0; index < this.jobs.length; index++) {
              const job = this.jobs[index];
              const value = await started[index];
              if (job.kind === 'get') {
                job.request.success(value == null ? undefined : { path: [job.data.path], data: value });
              } else if (job.kind === 'count') {
                job.request.success(value);
              } else if (job.kind === 'cursor') {
                await this.iterate(job.request, value, job.data.direction);
              }
            }
          }
          this.emit('complete');
        } catch (error) {
          this.resolveIssued();
          this.error = error;
          for (const job of this.jobs) {
            if (job.request.readyState !== 'done') {
              try { job.request.failure(error); } catch (_) {}
            }
          }
          try { this.emit('error'); this.emit('abort'); } finally { report(error); }
        }
      }
      async iterate(request, paths, direction) {
        let index = 0;
        let sinceYield = 0;
        while (index < paths.length) {
          const current = paths[index];
          let next = null;
          const cursor = {
            key: [current], primaryKey: [current],
            continue(value) {
              if (next !== null) throw new Error('Cursor has already advanced.');
              if (value === undefined) next = index + 1;
              else {
                const target = key(value);
                if ((direction === 'prev' && target >= current) || (direction !== 'prev' && target <= current))
                  throw new Error('Cursor continuation must advance.');
                next = index + 1;
                while (next < paths.length && (direction === 'prev' ? paths[next] > target : paths[next] < target)) next++;
              }
            }
          };
          request.success(cursor);
          if (next === null) return;
          index = next;
          // Deliver entries in batches between task turns instead of one
          // turn per entry. Listing a chunk directory in a large world
          // yields thousands of entries; a turn per entry dominated the
          // listing time. The cursor contract already requires continue()
          // to be called synchronously from the success handler, so
          // batching only removes scheduling hops. Yielding periodically
          // still keeps long listings from starving other tasks.
          if (++sinceYield >= 256) { sinceYield = 0; await nextCursorTurn(); }
        }
        request.success(null);
      }
    }
    class Store {
      constructor(tx) { this.tx = tx; }
      get(value) {
        if (this.tx.mode !== 'readonly') throw new Error('Unsupported readwrite get.');
        return this.tx.add('get', { path: key(value) });
      }
      count(value) {
        if (this.tx.mode !== 'readonly') throw new Error('Unsupported readwrite count.');
        return this.tx.add('count', bounds(value));
      }
      openCursor(value, direction = 'next') {
        if (this.tx.mode !== 'readonly' || !['next', 'prev'].includes(direction)) throw new Error('Unsupported cursor mode.');
        return this.tx.add('cursor', { ...bounds(value), direction });
      }
      put(value) {
        if (this.tx.mode !== 'readwrite') throw new Error('Transaction is read-only.');
        if (!value || !(value.data instanceof ArrayBuffer)) throw new TypeError('File data must be an ArrayBuffer.');
        return this.tx.add('put', { path: key(value.path), bytes: value.data.slice(0) });
      }
      delete(value) {
        if (this.tx.mode !== 'readwrite') throw new Error('Transaction is read-only.');
        if (value == null) throw new TypeError('A key or range is required.');
        if (typeof value === 'string' || Array.isArray(value)) return this.tx.add('delete', { path: key(value) });
        return this.tx.add('delete-range', bounds(value));
      }
    }
    class Database {
      constructor(name) { this.name = name; this.version = 1; }
      createObjectStore(name) { if (name !== 'filesystem') throw new Error('Unsupported object store.'); return {}; }
      transaction(name, mode = 'readonly') {
        if (name !== 'filesystem' || !['readonly', 'readwrite'].includes(mode)) throw new Error('Unsupported transaction.');
        return new Transaction(this.name, mode);
      }
      close() {}
    }
    return {
      open(name, version = 1) {
        if (typeof name !== 'string' || !name || version !== 1) throw new TypeError('Unsupported filesystem database.');
        const request = new Request();
        deferWhenReady(() => true, async () => {
          try {
            const schema = await rpc('open-schema', { databaseName: name });
            if (!schema || typeof schema.created !== 'boolean') throw new Error('Invalid filesystem schema response.');
            const db = new Database(name);
            request.result = db;
            if (schema.created) {
              request.emit('upgradeneeded', { oldVersion: 0, newVersion: 1 });
              await rpc('commit-schema', { databaseName: name });
            }
            request.success(db);
          } catch (error) {
            try { request.failure(error); } finally { report(error); }
          }
        });
        return request;
      }
    };
  }
  return { createAdapter };
});
