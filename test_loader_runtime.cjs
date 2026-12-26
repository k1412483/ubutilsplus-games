'use strict';
// Baseline invariants only: see TODOs for the missing end-to-end bridge.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync(require('node:path').join(__dirname, 'loader.html'), 'utf8');

test('loader script parses and preserves ID 5 mapping and sandbox', () => {
  const outer = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/i);
  assert.ok(outer);
  new vm.Script(outer[1]);
  assert.match(outer[1], /\{\s*id:\s*'5',\s*path:\s*'eaglercraft-26\.2-0\.5\.html'/);
  const frame = html.match(/<iframe id="game"[^>]*>/i);
  assert.ok(frame);
  assert.match(frame[0], /sandbox=/);
  assert.doesNotMatch(frame[0], /allow-same-origin/);
});

test.todo('ID 5 preflight, adapter injection, handshake and ArrayBuffer relay are implemented');

test('new development files are not discovered as games', async () => {
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/i)[1];
  const files = [
    'eaglercraft-26.2-0.5.html', 'loader.html', 'penguinmod_repo_game_loader.js',
    'package.json', 'package-lock.json', '.gitignore', 'README_eagler_id5_storage.md',
    'test_loader_runtime.cjs', 'test_eagler_storage_bridge.cjs', 'test_eagler_browser_probe.cjs',
    'new-game.html'
  ];
  const context = {
    Blob, TextEncoder, URL, URLSearchParams, AbortController, setTimeout, clearTimeout,
    window: { location: { search: '' }, addEventListener() {} },
    document: { getElementById() { return {}; } },
    fetch: async () => ({ ok: true, json: async () => ({ tree: files.map(path => ({ type: 'blob', path })) }) })
  };
  vm.runInNewContext(script.replace('  initializeLoader();', '  globalThis.discoverGameCatalog = discoverGameCatalog;'), context);
  const catalog = await context.discoverGameCatalog();
  assert.equal(catalog['5'].path, 'eaglercraft-26.2-0.5.html');
  assert.deepEqual(Array.from(Object.values(catalog), value => value.path).sort(),
    ['eaglercraft-26.2-0.5.html', 'new-game.html'].sort());
});
