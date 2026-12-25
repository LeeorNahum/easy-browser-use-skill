// The tools on a page over plain http that is not on this computer, as routers, printers and old sites are. Chrome leaves
// out there what needs a secure context: crypto.randomUUID, navigator.clipboard, the file pickers and more
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { here, openChrome, read, refOf, servePages, sleep } from './chrome.mjs';

const PAGE = `<!doctype html><title>Router</title><h1>Router</h1>
<button onclick="out.textContent = 'Restarted'">Restart</button><input aria-label="Name"><input type="file" aria-label="Firmware" onchange="out.textContent = 'Got ' + this.files[0].name">
<a href="/log.txt" download>Log</a><button onclick="save()">Save settings</button>
<button onclick="copy()">Copy key</button><input id="key" value="k-123" aria-label="Key"><p id="out"></p>
<iframe src="//other.test:PORT/part" width="400" height="120"></iframe><div style="height:3000px"></div><p>The end</p>
<script>
  window.real = 0;
  const run = Document.prototype.execCommand; Document.prototype.execCommand = function (c) { if (/copy|cut/i.test(c)) { real++; return true; } return run.apply(this, arguments); };
  // With no navigator.clipboard here, a page copies the old way
  const copy = () => { if (navigator.clipboard) navigator.clipboard.writeText(key.value); else { key.select(); document.execCommand('copy'); } out.textContent = 'Copied'; };
  const save = () => { const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob(['ssid=home'])), download: 'settings.txt' }); a.click(); };
  key.addEventListener('keydown', e => { if (e.key === 'Enter') out.textContent = 'Entered'; });
</script>`;
let chrome, site, at;
before(async () => {
  site = await servePages([join(here, 'pages')], {
    '/router': (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE.replace('PORT', site.port)); },
    '/part': '<!doctype html><title>Part</title><button onclick="this.textContent = \'Pressed\'">Inside</button><input aria-label="Inner">',
    '/log.txt': (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('all well'); },
  });
  at = `http://router.test:${site.port}`;
  chrome = await openChrome({ args: ['--host-resolver-rules=MAP *.test 127.0.0.1'] });
  const { targetId } = await chrome.link.send('Target.createTarget', { url: 'chrome://extensions/', background: true });
  const session = await chrome.link.attach(targetId);
  await sleep(1000);
  await chrome.link.eval(session, `new Promise(done => chrome.developerPrivate.updateExtensionConfiguration({ extensionId: '${chrome.id}', userScriptsAccess: true }, done))`);
  await chrome.link.send('Target.closeTarget', { targetId });
  await chrome.reattach();
});
after(async () => { await chrome?.close(); site?.close(); });

for (const visible of [true, false]) test(`every tool works over plain http, ${visible ? 'visible' : 'hidden'}`, async () => {
  const tab = await chrome.open(`${at}/router`, { active: visible });
  assert.deepEqual(await chrome.main(tab, '[isSecureContext, typeof crypto.randomUUID, typeof navigator.clipboard, document.hidden]'), [false, 'undefined', 'undefined', !visible]);
  const fine = r => { assert.equal(r.error, undefined, JSON.stringify(r)); return r; };
  const act = async (action, words, more) => fine(await chrome.op('page.act', { id: tab, action, ...(words ? { ref: await refOf(chrome, tab, words) } : {}), ...more })).effect;
  const out = () => chrome.main(tab, 'out.textContent');

  assert.match(await read(chrome, tab), /# Router[\s\S]*button "Restart"/);
  assert.equal(fine(await chrome.op('page.find', { id: tab, query: 'Restart' })).matches.length, 1);
  await act('click', 'Restart');
  assert.equal(await out(), 'Restarted');
  await act('fill', 'textbox "Name"', { value: 'Attic' });
  await act('type', 'textbox "Name"', { text: ' two' });
  assert.equal(await chrome.main(tab, 'document.querySelector("input").value'), 'Attic two');
  await act('press', 'textbox "Key"', { key: 'Enter' });
  assert.equal(await out(), 'Entered');
  await act('scroll', null, { direction: 'bottom' });
  assert.ok(await chrome.main(tab, 'scrollY') > 1000);

  const copied = await act('click', 'Copy key');
  assert.ok(copied.changes?.some(c => c.includes('The page copied "k-123"')), JSON.stringify(copied));
  assert.deepEqual([await out(), await chrome.main(tab, 'real')], ['Copied', 0], 'nothing reached the clipboard');

  await chrome.op('file.chunk', { transfer: `up${visible}`, seq: 0, data: Buffer.from('hello').toString('base64'), last: true });
  fine(await chrome.op('upload.set', { id: tab, ref: await refOf(chrome, tab, 'Firmware'), files: [{ transfer: `up${visible}`, name: 'fw.bin', bytes: 5 }] }));
  assert.equal(await out(), 'Got fw.bin');
  const got = async transfer => Buffer.concat((await chrome.js(`return __chunks['${transfer}'] ?? []`)).map(c => Buffer.from(c, 'base64'))).toString();
  fine(await chrome.op('download.fetch', { id: tab, ref: await refOf(chrome, tab, 'Log'), transfer: `log${visible}` }));
  assert.equal(await got(`log${visible}`), 'all well');
  fine(await chrome.op('download.click', { id: tab, ref: await refOf(chrome, tab, 'Save settings'), transfer: `save${visible}` }));
  assert.equal(await got(`save${visible}`), 'ssid=home');

  await act('click', 'Inside');
  await act('fill', 'Inner', { value: 'in the frame' });
  assert.match(await read(chrome, tab), /button "Pressed"[\s\S]*value "in the frame"/);

  for (const world of ['main', 'user']) for (const code of ['1 + 1', 'const n = 2; n', 'return await Promise.resolve(2)']) assert.equal(fine(await chrome.op('page.script', { id: tab, code, world })).value, 2, `${world}: ${code}`);
  const wrong = await chrome.op('page.script', { id: tab, code: 'let a = 1; throw new Error("no")' });
  assert.equal(wrong.error?.code, 'SCRIPT_ERROR', JSON.stringify(wrong));
  const { watch } = fine(await chrome.op('watch.start', { id: tab, until: { text: 'Got fw.bin' } }));
  assert.ok(fine(await chrome.op('watch.wait', { watch, timeoutMs: 2000 })).fired);
  if (visible) {
    fine(await chrome.op('page.screenshot', { id: tab, transfer: 'shot' }));
    assert.ok((await got('shot')).length > 1000);
  }
  await chrome.closeTab(tab);
});

test('lines are pasted into a page of blocks over plain http', async () => {
  const tab = await chrome.open(`${at}/blocks.html`);
  const { effect } = await chrome.op('page.act', { id: tab, action: 'fill', ref: await refOf(chrome, tab, 'Block 1'), value: 'one\n\nthree' });
  assert.ok(!effect.did.mismatch, effect.did.note);
  assert.deepEqual(await chrome.main(tab, 'texts()'), ['', 'one\n\nthree', 'Second block']);
  await chrome.closeTab(tab);
});

test('when the extension\'s script did not start, the answer says that and no navigation', async () => {
  const tab = await chrome.open(`${at}/router`);
  await chrome.js(`await chrome.scripting.executeScript({ target: { tabId: ${tab} }, args: ['${(await chrome.op('extension.info')).build}'], func: build => { globalThis.__ebu = { build }; } }); return 1`);
  const r = await chrome.op('page.read', { id: tab });
  assert.match(r.error?.message ?? JSON.stringify(r), /script failed to start in this page, so nothing was done/);
  await chrome.closeTab(tab);
});
