'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'loader.html'), 'utf8');
const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/i)[1];

function harness(width, height, dpr = 1) {
  const elements = { game: { style: {} }, notice: {} };
  const handlers = {};
  const window = { name: '', location: { search: '' }, innerWidth: width, innerHeight: height, devicePixelRatio: dpr,
    addEventListener(type, fn) { handlers[type] = fn; } };
  const context = { Blob, TextEncoder, URL, URLSearchParams, window, document: { getElementById: id => elements[id] } };
  vm.runInNewContext(script.replace('  initializeLoader();', '  globalThis.configureGameDisplay = configureGameDisplay;'), context);
  return { context, elements, window, handlers };
}

test('display menu is removed and small viewports fit the oversized games', () => {
  assert.doesNotMatch(html, /id="display-controls"/);
  for (const path of ['Sandboxels.html', 'mausland-sharks.html']) {
    const { context, elements } = harness(640, 360);
    context.configureGameDisplay({ path });
    assert.equal(elements.game.style.width, '125vw');
    assert.equal(elements.game.style.height, '125vh');
    assert.equal(elements.game.style.transform, 'scale(0.8)');
    assert.equal(elements.game.style.transformOrigin, 'top left');
  }
});

test('native resolution and unrelated games stay at normal scale', () => {
  for (const [width, height, dpr, path] of [
    [1920, 1080, 1, 'Sandboxels.html'],
    [640, 360, 2, 'Sandboxels.html'],
    [640, 360, 1, 'other.html']
  ]) {
    const { context, elements } = harness(width, height, dpr);
    context.configureGameDisplay({ path });
    assert.equal(elements.game.style.width, '100vw');
    assert.equal(elements.game.style.height, '100vh');
    assert.equal(elements.game.style.transform, '');
  }
});

test('resize and browser zoom recheck without changing the game URL', () => {
  const { context, elements, window, handlers } = harness(640, 360);
  elements.game.src = 'blob:game';
  context.configureGameDisplay({ path: 'Sandboxels.html' });
  window.devicePixelRatio = 2;
  handlers.resize();
  assert.equal(elements.game.style.width, '100vw');
  assert.equal(elements.game.style.transform, '');
  window.devicePixelRatio = 1;
  handlers.resize();
  assert.equal(elements.game.style.width, '125vw');
  assert.equal(elements.game.src, 'blob:game');
  assert.equal(window.devicePixelRatio, 1);
});

test('missing viewport information and local test filenames are handled safely', () => {
  const { context, elements, window, handlers } = harness(0, 0, 0);
  context.configureGameDisplay({ path: 'Sandboxels.html' });
  assert.equal(elements.game.style.transform, '');
  window.innerWidth = 640;
  window.innerHeight = 360;
  handlers.resize();
  assert.equal(elements.game.style.transform, 'scale(0.8)');
  context.configureGameDisplay({ path: 'new-game.html' });
  assert.equal(elements.game.style.transform, '');
});
