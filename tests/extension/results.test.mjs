// What a result says: a form that posts to its own address, a password with common letters, a long heading
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openChrome, read, refOf, servePages } from './chrome.mjs';

const HEADING = `Enter your name and the code from the letter. ${'It explains itself over more than one line. '.repeat(4)}The code ends in 7.`;
const form = said => `<!doctype html><title>Sign in</title><h2>${HEADING}</h2><p>${said}</p><form method=post action="/form"><input aria-label="Name"><input type=password aria-label="Password"><button>Sign in</button></form><button type=button onclick="location.reload()">Again</button>`;
let chrome, site;
before(async () => {
  site = await servePages([], { '/search': '<!doctype html><title>Search</title><h2>SEARCH</h2><label><input type=radio checked>Search</label><input role=combobox aria-label="Search with us"><button>Search now</button><ul><li>Item 1</li></ul><script>document.querySelector("ul").onclick = e => { document.title = `pressed ${e.target.textContent}`; }</script>', '/tone.wav': (req, res) => { const n = 8000, b = Buffer.alloc(44 + n, 128); b.write('RIFF'); b.writeUInt32LE(36 + n, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24); b.writeUInt32LE(8000, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); b.writeUInt32LE(n, 40); res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(b); }, '/around': '<!doctype html><title>Around</title><p>Outside</p><div draggable=true>Card A</div><input type=file aria-label="Papers"><iframe srcdoc="<p>Inside the frame</p>" width=300 height=100></iframe>', '/form': (req, res) => { req.resume(); res.writeHead(200, { 'content-type': 'text/html' }); res.end(form(req.method === 'POST' ? 'That password is wrong.' : 'Welcome.')); } });
  chrome = await openChrome({ patch: s => `${s}\n;Object.assign(globalThis, { __take: onMessage, __incoming: incoming, __port: () => port });` });
});
after(async () => { await chrome?.close(); site?.close(); });
const act = (id, action, more) => chrome.op('page.act', { id, action, ...more });

test('a form that posts to its own address says what the page says now', async () => {
  const tab = await chrome.open(`${site.url}/form`);
  const { effect } = await act(tab, 'click', { ref: await refOf(chrome, tab, '"Sign in"') });
  assert.ok(effect.navigated, JSON.stringify(effect));
  assert.deepEqual(effect.newText, ['That password is wrong.']);
  const again = await act(tab, 'click', { ref: await refOf(chrome, tab, 'Again') });
  assert.ok(again.effect.navigated, 'a reload is seen too');
  await chrome.closeTab(tab);
});

test('a filled password field says it took the value, whatever letters it shares with its name', async () => {
  const tab = await chrome.open(`${site.url}/form`);
  const { effect } = await act(tab, 'fill', { ref: await refOf(chrome, tab, 'Password'), value: 'MyPassword-value9' });
  assert.match(effect.changes.join(' '), /Password" took the value/);
  assert.ok(!JSON.stringify(effect).includes('MyPassword-value9'));
  await chrome.closeTab(tab);
});

test('a long heading is read whole', async () => {
  const tab = await chrome.open(`${site.url}/form`);
  assert.ok((await read(chrome, tab)).includes(HEADING.trim()));
  await chrome.closeTab(tab);
});

test('a read as the program sends it, with an argument left out as null, holds the frames too', async () => {
  const tab = await chrome.open(`${site.url}/around`);
  const answer = await chrome.js(`return await new Promise(done => {
    const port = __port(), real = port.postMessage;
    port.postMessage = m => { port.postMessage = real; done(m); };
    __take({ type: 'request', id: 'q1', op: 'page.read', params: { id: ${tab}, mode: 'snapshot', scope: null, maxChars: null }, deadline: Date.now() + 9000 });
  })`);
  assert.match(answer.result.text, /Inside the frame/);
  assert.equal(answer.result.truncated, false);
  await chrome.closeTab(tab);
});

test('a plain file field that shows the name counts as listed, and a draggable item has a ref', async () => {
  const tab = await chrome.open(`${site.url}/around`);
  assert.match(await read(chrome, tab), /\[\w+\] clickable "Card A"/);
  const ref = await refOf(chrome, tab, 'Papers');
  await chrome.js(`__incoming.set('u1', { parts: ['aGk='], done: true })`);
  const set = await chrome.op('upload.set', { id: tab, ref, files: [{ transfer: 'u1', name: 'a.txt', mime: 'text/plain', bytes: 2 }] });
  assert.deepEqual(set.shown, ['a.txt'], JSON.stringify(set));
  await chrome.closeTab(tab);
});

test('a sound file opened on its own is a page, and a dead address is not', async () => {
  const tab = await chrome.open('about:blank');
  const went = await chrome.op('tabs.navigate', { id: tab, url: `${site.url}/tone.wav` });
  assert.equal(went.error, undefined, JSON.stringify(went));
  const dead = await chrome.op('tabs.navigate', { id: tab, url: 'http://127.0.0.1:1/' });
  assert.equal(dead.error?.code, 'NAVIGATION_FAILED', JSON.stringify(dead));
  await chrome.closeTab(tab);
});

test('find puts the field first when a field is asked for, and gives plain words a reference', async () => {
  const tab = await chrome.open(`${site.url}/search`);
  const find = async query => (await chrome.op('page.find', { id: tab, query })).matches;
  for (const query of ['search box', 'search field', 'searchbox']) assert.equal((await find(query))[0].role, 'combobox', query);
  assert.equal((await find('search button'))[0].name, 'Search now');
  const [item] = await find('Item 1');
  assert.equal(item.role, 'text');
  await act(tab, 'click', { ref: item.ref });
  assert.equal(await chrome.main(tab, 'document.title'), 'pressed Item 1');
  await chrome.closeTab(tab);
});
