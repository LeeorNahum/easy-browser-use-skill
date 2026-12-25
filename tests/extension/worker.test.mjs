// Runs the extension's own service worker with a stand-in for Chrome's extension APIs, so an op can be checked
// against tab changes that happen while it waits on the page, with real timing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extensionDir } from './chrome.mjs';
import { test } from 'node:test';
import vm from 'node:vm';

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

// globals are put in the worker's own global scope, where a page script it hands Chrome runs in these tests
function worker(apis, globals = {}) {
  const source = readFileSync(join(extensionDir, 'background.js'), 'utf8');
  assert.ok(!/^import /m.test(source), 'background.js runs as a plain script');
  const context = vm.createContext({
    chrome: chromeStub({
      'runtime.getManifest': () => ({ version: '4.0.0' }), 'runtime.id': 'test', 'runtime.lastError': undefined,
      'runtime.connectNative': () => chromeStub({}), ...apis,
    }),
    self: { location: { href: 'chrome-extension://test/background.js' } }, console, crypto: globalThis.crypto, navigator: { userAgent: 'Chrome/140.0.0.0' }, URL, TextEncoder, TextDecoder, atob, btoa,
    setTimeout: (...a) => unref(setTimeout(...a)), clearTimeout, setInterval: (...a) => unref(setInterval(...a)), clearInterval,
    ...globals,
  });
  vm.runInContext(`${source}\n;globalThis.__ops = OPS;`, context, { filename: 'background.js' });
  return context.__ops;
}

// A tab in front of window 1, and a page whose hit test takes 300 ms. during says what Chrome does to the tab while
// the page answers. The helper presses in window 1.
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
  assert.deepEqual(await hitOf(ops, { id: 7, ref: 'e1', x: 10, y: 10, windowId: 1 }), { tabActive: false });
  assert.equal(calls(), 1, 'the page was asked');
});

test('the page check fails when its tab is in another window than the helper presses in, before or after the page answers', async () => {
  const { ops } = setup(tab => { tab.windowId = 2; });
  assert.deepEqual(await hitOf(ops, { id: 7, ref: 'e1', x: 10, y: 10, windowId: 1 }), { tabActive: false, otherWindow: true });
  // The tab moved while the helper waited its turn, and shows in front of its new window
  const moved = setup();
  moved.tab.windowId = 2;
  assert.deepEqual(await hitOf(moved.ops, { id: 7, ref: 'e1', x: 10, y: 10, windowId: 1 }), { tabActive: false, otherWindow: true });
  assert.equal(moved.calls(), 0, 'the page in the other window was never asked');
});

test('the page check passes when its tab shows throughout, and never asks a hidden tab', async () => {
  const shown = setup();
  assert.deepEqual(await hitOf(shown.ops, { id: 7, ref: 'e1', x: 10, y: 10, windowId: 1 }), { tabActive: true, hit: true });
  const hidden = setup();
  hidden.tab.active = false;
  assert.deepEqual(await hitOf(hidden.ops, { id: 7, ref: 'e1', x: 10, y: 10, windowId: 1 }), { tabActive: false });
  assert.equal(hidden.calls(), 0);
});

test('the worker and the page script carry the same BUILD, which setup and status read', () => {
  const build = file => /\bconst BUILD = '([^']+)'/.exec(readFileSync(join(extensionDir, file), 'utf8'))?.[1];
  assert.ok(build('background.js'), 'background.js sets BUILD');
  assert.equal(build('content.js'), build('background.js'));
});

// The worker as Chrome runs it: requests arrive on its native port, and its answers go back there
function connected(apis) {
  const answers = [];
  let deliver;
  const port = {
    onMessage: { addListener: fn => { deliver = fn; } },
    onDisconnect: { addListener() {} },
    postMessage: message => answers.push(message),
  };
  worker({ 'runtime.connectNative': () => port, ...apis });
  const ask = async (op, params, deadline) => {
    deliver({ type: 'request', id: `q${answers.length}`, op, params, ...(deadline === undefined ? {} : { deadline }) });
    for (let i = 0; i < 100 && !answers.some(a => a.type === 'response'); i++) await sleep(20);
    const i = answers.findIndex(a => a.type === 'response');
    return JSON.parse(JSON.stringify(answers.splice(i, 1)[0]));
  };
  return { ask };
}

test('a request whose time ran out never acts in Chrome, and one without a deadline is refused', async () => {
  let created = 0;
  let removed = 0;
  const { ask } = connected({
    'tabs.create': async () => { created++; return { id: 9, windowId: 1, index: 0 }; },
    'tabs.get': async id => ({ id, windowId: 1, active: false }),
    'tabs.remove': async () => { removed++; },
  });
  for (const [op, params] of [['tabs.open', { url: 'https://example.com/' }], ['tabs.close', { id: 9 }]]) {
    assert.equal((await ask(op, params, Date.now() - 1)).error.code, 'EXPIRED', op);
    assert.equal((await ask(op, params)).error.code, 'INVALID_ARGUMENT', op);
  }
  assert.equal(created + removed, 0, 'nothing was created or closed');
  // With time left, the same close goes through
  assert.equal((await ask('tabs.close', { id: 9 }, Date.now() + 5000)).ok, true);
  assert.equal(removed, 1);
});

test('a click whose page needs its script again is not made once the request\'s time runs out meanwhile', async () => {
  const acts = [];
  const ops = worker({
    'tabs.get': async () => ({ id: 7, windowId: 1, active: true, url: 'https://example.com/', status: 'complete' }),
    'scripting.executeScript': async call => {
      if (call.files) { await sleep(400); return []; } // putting the script back in takes longer than the request has
      acts.push(call.args[0].op);
      return [{ result: { missing: true } }];
    },
  });
  await assert.rejects(ops['page.act']({ id: 7, ref: 'e1', action: 'click', stopAt: Date.now() + 200 }), e => e.code === 'EXPIRED');
  assert.deepEqual(acts, ['act'], 'the click ran only as the first try, which found no script');
});

test('a link meant for a new tab is not opened once the request\'s time has run out', async () => {
  let created = 0;
  const ops = worker({
    'tabs.get': async () => ({ id: 7, windowId: 1, index: 0, active: true, url: 'https://example.com/', status: 'complete' }),
    'tabs.create': async () => { created++; return { id: 9 }; },
    'scripting.executeScript': async call => {
      const { op } = call.args[0];
      if (op === 'act') return [{ result: { ok: true, result: { did: { newTabLink: 'https://example.com/next' }, before: { url: 'https://example.com/' } } } }];
      await sleep(150); // the page's report of what followed arrives after the request's time
      return [{ result: { ok: true, result: { events: [], downloads: 0, state: { url: 'https://example.com/' } } } }];
    },
  });
  const { effect } = JSON.parse(JSON.stringify(await ops['page.act']({ id: 7, ref: 'e1', action: 'click', stopAt: Date.now() + 400 })));
  assert.equal(created, 0, 'no tab was created');
  assert.equal(effect.partial, true);
  // With time left, the same click opens the link's tab
  await ops['page.act']({ id: 7, ref: 'e1', action: 'click', stopAt: Date.now() + 10000 });
  assert.equal(created, 1);
});

test('a tab for the agents\' window is not created once the request\'s time ran out while its window was looked up', async () => {
  let created = 0;
  const ops = worker({
    'storage.session.get': async () => ({ browserSession: 'b1', stages: [[5, { page: 4, title: 'Easy Browser Use x' }]] }),
    'windows.get': async id => { await sleep(300); return { id, state: 'normal', type: 'normal' }; },
    'tabs.create': async ({ url }) => { if (url === 'https://example.com/') created++; return { id: 9, windowId: 5, index: 0, status: 'complete', url }; },
    'tabs.get': async id => ({ id, windowId: 5, index: 0, status: 'complete', url: 'https://example.com/' }),
  });
  await assert.rejects(ops['tabs.open']({ url: 'https://example.com/', stopAt: Date.now() + 150 }), e => e.code === 'EXPIRED');
  assert.equal(created, 0, 'no tab was created');
  // With time left, the same open creates the tab
  await ops['tabs.open']({ url: 'https://example.com/', stopAt: Date.now() + 5000 });
  assert.equal(created, 1);
});

test('a tab is not closed once the request\'s time ran out while the tab was looked up', async () => {
  let removed = 0;
  const ops = worker({
    'tabs.get': async id => { await sleep(300); return { id, windowId: 1, active: false }; },
    'tabs.remove': async () => { removed++; },
  });
  await assert.rejects(ops['tabs.close']({ id: 9, stopAt: Date.now() + 150 }), e => e.code === 'EXPIRED');
  assert.equal(removed, 0, 'nothing was closed');
});

test('a page script Chrome holds until its document is ready does not act once the worker stopped waiting for it', async () => {
  const acted = [];
  // Chrome runs the script only 300 ms after it was handed over, as it does for a document still loading
  const executeScript = async call => {
    await sleep(300);
    return [{ result: await call.func(call.args[0]) }];
  };
  const ops = worker({
    'tabs.get': async () => ({ id: 7, windowId: 1, active: true, url: 'https://example.com/', status: 'complete' }),
    'scripting.executeScript': executeScript,
  }, { __ebu: { handle: m => { acted.push(m.op); return { ok: true, result: { did: { clicked: 'it' }, before: {} } }; } } });
  await assert.rejects(ops['page.act']({ id: 7, ref: 'e1', action: 'click', stopAt: Date.now() + 150 }), e => e.code === 'EXPIRED');
  await sleep(400);
  assert.deepEqual(acted, [], 'the click never ran');
  // With time left, the same script acts
  await ops['page.act']({ id: 7, ref: 'e1', action: 'click', stopAt: Date.now() + 10000 });
  assert.equal(acted[0], 'act');
});

// A tab sent to an address while Chrome downloads that same address: onCreated is the worker's own download listener
function navigation({ shows, error }) {
  let downloadListener;
  const ops = worker({
    'downloads.onCreated.addListener': fn => { downloadListener = fn; },
    'downloads.search': async ({ id }) => [{ id, url: 'https://example.com/report.pdf', state: 'complete', filename: 'C:\\Downloads\\report.pdf', fileSize: 10 }],
    'tabs.get': async id => ({ id, windowId: 1, status: 'complete', url: shows, title: '' }),
    'tabs.update': async () => { downloadListener({ id: 1, url: 'https://example.com/report.pdf', state: 'in_progress', filename: '' }); },
    'webNavigation.getFrame': async () => ({ frameId: 0, url: shows, errorOccurred: error }),
    // Chrome keeps scripts out of its own error page
    'scripting.executeScript': async () => { if (error) throw new Error('Frame with ID 0 is showing error page'); return []; },
  });
  return ops['tabs.navigate']({ id: 7, url: 'https://example.com/report.pdf', stopAt: Date.now() + 10000 }).then(r => JSON.parse(JSON.stringify(r)));
}

test('a navigation Chrome shows its error page for fails, with a download of the same address told beside it', async () => {
  await assert.rejects(navigation({ shows: 'https://example.com/report.pdf', error: true }), e => e.code === 'NAVIGATION_FAILED' && e.extra.chromeDownloads?.[0]?.filename === 'C:\\Downloads\\report.pdf');
  // A navigation that became the download leaves the tab on the page from before
  const became = await navigation({ shows: 'https://example.com/', error: true });
  assert.equal(became.chromeDownloads[0].filename, 'C:\\Downloads\\report.pdf');
});

test('an agents\' window Chrome makes only after the caller gave up is closed again, and the next one stays', async () => {
  const closed = [];
  let slow = 250, next = 40;
  const ops = worker({
    'windows.create': async ({ url }) => { await sleep(slow); const id = ++next; return { id, tabs: [{ id: id * 10, url }] }; },
    'windows.remove': async id => { closed.push(id); },
    'tabs.get': async id => ({ id, windowId: id / 10, title: 'x', url: '' }),
  });
  await assert.rejects(ops['stage.new']({ state: 'minimized', stopAt: Date.now() + 100 }), e => e.code === 'EXPIRED');
  assert.deepEqual(closed, [41]);
  slow = 0;
  assert.equal((await ops['stage.new']({ state: 'minimized', stopAt: Date.now() + 9000 })).windowId, 42);
  assert.deepEqual(closed, [41]);
});
