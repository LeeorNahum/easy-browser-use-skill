// run_script: the value of every way to write a script, and an error for every way one can fail
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { here, openChrome, servePages, sleep } from './chrome.mjs';

let chrome, site, tab;
before(async () => {
  site = await servePages([join(here, 'pages')], {
    '/plain': '<!doctype html><title>Plain</title><p id="n">0</p>',
    '/endless': (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.write('<!doctype html><title>Endless</title><p id="n">0</p>'); },
    // A page that lets no string run as code
    '/strict': (req, res) => { res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "script-src 'self'; default-src 'self'" }); res.end('<!doctype html><title>Strict</title><p id="n">0</p>'); },
  });
  chrome = await openChrome();
  const { targetId } = await chrome.link.send('Target.createTarget', { url: 'chrome://extensions/', background: true });
  const session = await chrome.link.attach(targetId);
  await sleep(1000);
  await chrome.link.eval(session, `new Promise(done => chrome.developerPrivate.updateExtensionConfiguration({ extensionId: '${chrome.id}', userScriptsAccess: true }, done))`);
  await chrome.link.send('Target.closeTarget', { targetId });
});
after(async () => { await chrome?.close(); site?.close(); });

const run = (code, more = {}) => chrome.op('page.script', { id: tab, code, ...more });

for (const path of ['/plain', '/strict']) for (const world of ['main', 'user']) {
  test(`a script gives its value or its error, ${path} in the ${world} world`, async () => {
    tab = await chrome.open(site.url + path);
    const values = [
      ['document.title;', path === '/plain' ? 'Plain' : 'Strict'],
      ['const a = 1;\na + 1', 2],
      ['return 5', 5],
      ['const a = [1, 2];\nreturn a // both', [1, 2]],
      ['await Promise.resolve(3)', 3],
      ['const r = await Promise.resolve({ b: 1 });\nreturn r.b;', 1],
      ['Promise.resolve("late")', 'late'],
      ['const b = 2;\nPromise.resolve(b)', 2],
      ['const c = [1];\nPromise\n  .resolve(c)\n  .then(x => x.length)', 1],
      // It is run as it is written, and a failed promise at its end gives no value, which the result explains
      ['const later = () => Promise.resolve\n(document.title += "")', undefined],
      ['const v = 1; Promise.reject(Error("missed")); // end', null],
      ['{ a: 1 }', { a: 1 }],
      ['for (const x of [1, 2]) x * 2', 4],
      ['null', null],
    ];
    for (const [code, value] of values) { const r = await run(code, { world }); if (value === undefined) assert.equal(r.error, undefined, code); else assert.deepEqual(r.value, value, code); }
    await run('const lazy = () => Promise.resolve\n(document.title = "ran")', { world });
    assert.notEqual((await run('document.title', { world })).value, 'ran', 'nothing the script never calls is run');
    const failures = [
      ['foo(((', /^SyntaxError: /],
      ['nosuch.x', /^ReferenceError: nosuch/],
      ['const a = 1;\na.b.c', /^TypeError: /],
      ['throw new Error("boom")', /^Error: boom$/],
      ['return nosuch', /^ReferenceError: nosuch/],
      ['Promise.reject(new Error("later"))', /^Error: later$/],
      ['const d = 1;\nawait Promise.reject(new Error("last line"))', /^Error: last line$/],
      ['throw "only words"', /^only words$/],
    ];
    for (const [code, message] of failures) {
      const { error } = await run(code, { world });
      assert.equal(error?.code, 'SCRIPT_ERROR', code);
      assert.match(error.message, message, code);
    }
    // Whatever way it is written, it runs once
    for (const code of ['n.textContent = +n.textContent + 1', 'const a = 1; n.textContent = +n.textContent + a', 'n.textContent = +n.textContent + 1; return 1', 'n.textContent = +n.textContent + 1; nosuch.x', 'n.textContent = +n.textContent + 1; Promise.reject(1)']) await run(code, { world });
    assert.equal((await run('n.textContent', { world })).value, '5');
    const gone = await run(`location.href = ${JSON.stringify(`${site.url}/controls.html`)}`, { world });
    assert.equal(gone.error, undefined, JSON.stringify(gone));
    await chrome.closeTab(tab);
  });
}

test('a short limit counts from the script itself on a busy page, and a script that did not run never answers like one that did', async () => {
  tab = await chrome.open(`${site.url}/plain`, { active: true });
  // Every step in this page waits for up to 400 ms, and there are several before the script itself
  await chrome.main(tab, '(window.runs = 0, setInterval(() => { const end = performance.now() + 400; while (performance.now() < end); }, 0), 1)');
  for (const code of ['++window.runs', 'const a = 1; ++window.runs', 'const a = 1; return ++window.runs']) for (const timeoutMs of [1000, 2000]) {
    const was = await chrome.main(tab, 'runs'), r = await chrome.ask('page.script', { id: tab, code, timeoutMs }, timeoutMs + 5000);
    const now = await chrome.main(tab, 'runs');
    // A value only from a script that ran
    if (r.error) assert.ok(r.error.code === 'EXPIRED' ? now === was : ['SCRIPT_RUNNING', 'TIMEOUT'].includes(r.error.code), JSON.stringify(r)); else assert.deepEqual([r.value, now], [was + 1, was + 1], code);
  }
  assert.ok(await chrome.main(tab, 'runs') > 0, 'and it does run on such a page');
  await chrome.closeTab(tab);
});

test('a script with the usual time gives its value on a page that never finishes loading', async () => {
  tab = await chrome.js(`return (await chrome.tabs.create({ url: '${site.url}/endless', active: true })).id`);
  await sleep(1000);
  // With the time the program gives it. Most of that goes by while Chrome waits for the page's end
  for (const world of ['main', 'user']) {
    const r = await chrome.ask('page.script', { id: tab, world, code: 'document.title', timeoutMs: 20_000 }, 23_000);
    assert.equal(r.value, 'Endless', JSON.stringify(r));
  }
  await chrome.closeTab(tab);
});
