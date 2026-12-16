'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const loader = fs.readFileSync(path.join(__dirname, '..', 'loader.html'), 'utf8');
const script = loader.match(/<script>\s*([\s\S]*?)\s*<\/script>/i)[1];

function createHarness(search) {
  const handlers = {};
  const elements = {
    game: {}, notice: { hidden: true, textContent: '' },
    'local-test': { hidden: true },
    'local-test-form': { addEventListener(type, fn) { handlers[type] = fn; } },
    'local-test-file': { files: [] },
    'local-test-submit': { disabled: false },
    'local-test-error': { hidden: true, textContent: '' }
  };
  const requests = [], created = [], revoked = [];
  class TrackedURL extends URL {
    static createObjectURL(file) { const url = URL.createObjectURL(file); created.push(url); return url; }
    static revokeObjectURL(url) { revoked.push(url); URL.revokeObjectURL(url); }
  }
  const context = {
    Blob, Response, TextEncoder, TextDecoder, URL: TrackedURL, URLSearchParams,
    AbortController, DOMException, setTimeout, clearTimeout,
    fetch: async (url, options) => { requests.push(url); return fetch(url, options); },
    window: { location: { search }, name: '', addEventListener() {} },
    document: { getElementById(id) { return elements[id]; } }
  };
  vm.runInNewContext(script.replace('  initializeLoader();', '  globalThis.ready = initializeLoader();'), context);
  return { elements, handlers, requests, created, revoked, ready: context.ready };
}

function localFile(name, content) {
  const file = new Blob([content], { type: 'text/html' });
  Object.defineProperty(file, 'name', { value: name });
  return file;
}

test('?0 fetches a local HTML Blob through the game loader', async () => {
  const h = createHarness('?0');
  await h.ready;
  assert.equal(h.elements['local-test'].hidden, false);
  assert.equal(h.requests.length, 0);
  h.elements['local-test-file'].files = [localFile('new-game.html', '<!doctype html><html><head></head><body>TEST GAME</body></html>')];
  await h.handlers.submit({ preventDefault() {} });
  assert.equal(h.requests.length, 1);
  assert.match(h.requests[0], /^blob:/);
  assert.deepEqual(h.created, h.revoked);
  assert.equal(h.elements['local-test'].hidden, true);
  assert.equal(h.elements.notice.hidden, true);
  assert.match(h.elements.game.srcdoc, /TEST GAME/);
  assert.match(h.elements.game.srcdoc, /<base href="https:\/\/raw\.githubusercontent\.com\/k1412483\/ubutilsplus-games\/refs\/heads\/main\/">/);
});

test('invalid selections and fetch failures allow a retry', async () => {
  const h = createHarness('?game=0');
  await h.ready;
  h.elements['local-test-file'].files = [localFile('bad.txt', 'hello')];
  await h.handlers.submit({ preventDefault() {} });
  assert.equal(h.requests.length, 0);
  assert.match(h.elements['local-test-error'].textContent, /\.html/);
  h.elements['local-test-file'].files = [localFile('Rolling-Sky.html', '<html><head></head><body>incomplete')];
  await h.handlers.submit({ preventDefault() {} });
  assert.equal(h.elements['local-test'].hidden, false);
  assert.equal(h.elements['local-test-submit'].disabled, false);
  assert.match(h.elements['local-test-error'].textContent, /incomplete/);
  assert.deepEqual(h.created, h.revoked);
});

test('a 32 MiB-plus local game uses auto buffering by default', async () => {
  const h = createHarness('?0');
  await h.ready;
  const file = new Blob(['<html><head></head><body>', new Uint8Array(32 * 1024 * 1024), '</body></html>'], { type: 'text/html' });
  Object.defineProperty(file, 'name', { value: 'large.html' });
  h.elements['local-test-file'].files = [file];
  await h.handlers.submit({ preventDefault() {} });
  assert.equal(h.elements['local-test'].hidden, true);
  assert.match(h.elements.game.src, /^blob:/);
  assert.equal(h.revoked.includes(h.requests[0]), true);
  URL.revokeObjectURL(h.elements.game.src);
});
