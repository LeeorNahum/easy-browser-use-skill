// Runs the extension's own service worker with a stand-in for Chrome's extension APIs, so an op can be checked
// against tab changes that happen while it waits on the page, with real timing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { serverDir } from './fakes.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const unref = timer => { timer?.unref?.(); return timer; };
// What an op returns, as plain data, since objects made inside the worker's context have that context's prototypes
const hitOf = async (ops, params) => JSON.parse(JSON.stringify(await ops['page.hit'](params)));

// Any API the op does not name answers with an empty list. The worker's own listeners and its connection attempt go
// to that stand-in too.
function chromeStub(apis) {
  const make = path => new Proxy(function api() {}, {
    get(_, key) {
      if (key === 'then') return undefined;
      const name = [...path, key].join('.');
      return Object.hasOwn(apis, name) ? apis[name] : make([...path, key]);
    },
    apply() { return Promise.resolve([]); },
  });
  return make([]);
}

function worker(apis) {
  // A script context has no module loader, so the worker's one import is put in front of it as plain functions
  const extensionDir = join(serverDir, '..', 'extension');
  const imported = readFileSync(join(extensionDir, 'address-download.js'), 'utf8').replace(/^export /gm, '');
  const body = readFileSync(join(extensionDir, 'background.js'), 'utf8').replace(/^import \{[^}]*\} from '\.\/address-download\.js';$/m, '');
  assert.ok(!/^import /m.test(body), 'background.js imports only address-download.js');
  const source = `${imported}\n${body}`;
  const context = vm.createContext({
    chrome: chromeStub({
      'runtime.getManifest': () => ({ version: '3.0.0' }), 'runtime.id': 'test', 'runtime.lastError': undefined,
      'runtime.connectNative': () => chromeStub({}), ...apis,
    }),
    console, crypto: globalThis.crypto, navigator: { userAgent: 'Chrome/140.0.0.0' }, URL, TextEncoder, TextDecoder, atob, btoa,
    setTimeout: (...a) => unref(setTimeout(...a)), clearTimeout, setInterval: (...a) => unref(setInterval(...a)), clearInterval,
  });
  vm.runInContext(`${source}\n;globalThis.__ops = OPS;`, context, { filename: 'background.js' });
  return context.__ops;
}

// A tab in front of window 1, and a page whose hit test takes 300 ms. during says what Chrome does to the tab while
// the page answers.
function setup(during) {
  const tab = { id: 7, windowId: 1, active: true, title: 'Sign in' };
  let pageCalls = 0;
  const ops = worker({
    'tabs.get': async id => { assert.equal(id, 7); return { ...tab }; },
    'scripting.executeScript': async () => {
      pageCalls++;
      setTimeout(() => during?.(tab), 100);
      await sleep(300);
      return [{ result: { ok: true, result: { hit: true } } }];
    },
  });
  return { tab, ops, calls: () => pageCalls };
}

test('the page check fails when its tab stops showing while the page answers', async () => {
  const { ops, calls } = setup(tab => { tab.active = false; });
  assert.deepEqual(await hitOf(ops, { id: 7, ref: 'e1', x: 10, y: 10 }), { tabActive: false });
  assert.equal(calls(), 1, 'the page was asked');
});

test('the page check fails when its tab moves to another window while the page answers', async () => {
  const { ops } = setup(tab => { tab.windowId = 2; });
  assert.deepEqual(await hitOf(ops, { id: 7, ref: 'e1', x: 10, y: 10 }), { tabActive: false });
});

test('the page check passes when its tab shows throughout, and never asks a hidden tab', async () => {
  const shown = setup();
  assert.deepEqual(await hitOf(shown.ops, { id: 7, ref: 'e1', x: 10, y: 10 }), { tabActive: true, hit: true });
  const hidden = setup();
  hidden.tab.active = false;
  assert.deepEqual(await hitOf(hidden.ops, { id: 7, ref: 'e1', x: 10, y: 10 }), { tabActive: false });
  assert.equal(hidden.calls(), 0);
});

test('the worker and the page script carry the same BUILD, which setup and status read', () => {
  const build = file => /\bconst BUILD = '([^']+)'/.exec(readFileSync(join(serverDir, '..', 'extension', file), 'utf8'))?.[1];
  assert.ok(build('background.js'), 'background.js sets BUILD');
  assert.equal(build('content.js'), build('background.js'));
});
