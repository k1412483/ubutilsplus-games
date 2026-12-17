'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'loader.html'), 'utf8');
const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/i)[1];

function harness(search = '') {
  const elements = {
    game: { style: {} }, notice: {},
    'display-controls': { hidden: true },
    'display-scale': {}, 'display-fullscreen': {}, 'display-message': {}
  };
  const document = { getElementById: id => elements[id], documentElement: {} };
  const context = { Blob, TextEncoder, URL, URLSearchParams, document,
    window: { name: '', location: { search }, addEventListener() {} } };
  vm.runInNewContext(script.replace('  initializeLoader();', '  globalThis.configureGameDisplay = configureGameDisplay;'), context);
  return { context, elements, document };
}

test('Sandboxels and Mausland default to a larger layout viewport without cropping', () => {
  for (const path of ['Sandboxels.html', 'mausland-sharks.html']) {
    const { context, elements } = harness();
    context.configureGameDisplay({ path });
    assert.equal(elements['display-controls'].hidden, false);
    assert.equal(elements['display-scale'].value, '0.8');
    assert.equal(elements.game.style.width, '125vw');
    assert.equal(elements.game.style.height, '125vh');
    assert.equal(elements.game.style.transform, 'scale(0.8)');
    assert.equal(elements.game.style.transformOrigin, 'top left');
  }
});

test('other games keep native zoom and the user can adjust without reloading', () => {
  const { context, elements } = harness();
  elements.game.src = 'blob:game';
  context.configureGameDisplay({ path: 'example.html' });
  assert.equal(elements['display-scale'].value, '1');
  assert.equal(elements.game.style.width, '100vw');
  elements['display-scale'].value = '0.5';
  elements['display-scale'].onchange();
  assert.equal(elements.game.style.width, '200vw');
  assert.equal(elements.game.style.height, '200vh');
  assert.equal(elements.game.style.transform, 'scale(0.5)');
  assert.equal(elements.game.src, 'blob:game');
});

test('explicit zoom is honored and fullscreen support is handled', async () => {
  const { context, elements, document } = harness('?9&zoom=0.7');
  context.configureGameDisplay({ path: 'Sandboxels.html' });
  assert.equal(elements['display-scale'].value, '0.7');
  await elements['display-fullscreen'].onclick();
  assert.match(elements['display-message'].textContent, /unavailable/i);
  document.documentElement.requestFullscreen = async () => { document.fullscreenElement = document.documentElement; };
  document.exitFullscreen = async () => { document.fullscreenElement = null; };
  await elements['display-fullscreen'].onclick();
  assert.equal(document.fullscreenElement, document.documentElement);
  assert.equal(elements['display-message'].textContent, '');
  await elements['display-fullscreen'].onclick();
  assert.equal(document.fullscreenElement, null);
});
