// Back and forward in a tab nobody ever clicked in, where Chrome's own buttons find nowhere to go
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openChrome, refOf, servePages } from './chrome.mjs';

let chrome, site;
before(async () => {
  site = await servePages([], { '/first': '<!doctype html><title>First</title><a href="/second">Next</a><form action="/second"><button>Send</button></form><button onclick="history.pushState(1, \'\', \'?view=2\')">View</button>', '/second': '<!doctype html><title>Second</title>Second page <a href="/third">On</a>', '/third': '<!doctype html><title>Third</title>Third page', '/endless': (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.write('<title>Endless</title><p>First words</p>'); }, '/holder': '<!doctype html><title>Holder</title><a href="/second" target=part>Into the frame</a><iframe name=part src="/third"></iframe>' });
  chrome = await openChrome();
});
after(async () => { await chrome?.close(); site?.close(); });

test('back and forward work after a link, a form, a view and an address, and say so when there is nothing', async () => {
  const go = (id, more) => chrome.op('tabs.navigate', { id, ...more });
  for (const words of ['Next', 'Send', 'View', null]) {
    const tab = await chrome.open(`${site.url}/first`);
    if (words) await chrome.op('page.act', { id: tab, action: 'click', ref: await refOf(chrome, tab, words) });
    else await go(tab, { url: `${site.url}/second` });
    const there = (await chrome.js(`return (await chrome.tabs.get(${tab})).url`));
    const back = await go(tab, { action: 'back' });
    assert.equal(back.url, `${site.url}/first`, `${words}: ${JSON.stringify(back)}`);
    const forward = await go(tab, { action: 'forward' });
    assert.equal(forward.url, there, `${words}: ${JSON.stringify(forward)}`);
    const none = await go(tab, { action: 'forward' });
    assert.equal(none.error?.code, 'NAVIGATION_FAILED', JSON.stringify(none));
    await chrome.closeTab(tab);
  }
});

test('back goes one page at a time, also when a person clicked in one further back', async () => {
  const tab = await chrome.open(`${site.url}/first`, { active: true });
  const session = await chrome.link.attach((await chrome.link.send('Target.getTargets')).targetInfos.find(t => t.url.endsWith('/first')).targetId);
  for (const type of ['mousePressed', 'mouseReleased']) await chrome.link.send('Input.dispatchMouseEvent', { type, x: 300, y: 200, button: 'left', clickCount: 1 }, session);
  for (const words of ['Next', 'On']) await chrome.op('page.act', { id: tab, action: 'click', ref: await refOf(chrome, tab, words) });
  for (const page of ['/second', '/first']) assert.equal((await chrome.op('tabs.navigate', { id: tab, action: 'back' })).url, site.url + page);
  await chrome.closeTab(tab);
});

test('back works from a page that never finishes loading and in a frame, and an error page says what to do', async () => {
  const wait = ms => new Promise(done => setTimeout(done, ms));
  const tab = await chrome.open(`${site.url}/first`);
  await chrome.js(`await chrome.tabs.update(${tab}, { url: '${site.url}/endless' })`);
  await wait(800);
  const began = Date.now();
  assert.equal((await chrome.op('tabs.navigate', { id: tab, action: 'back' })).url, `${site.url}/first`);
  assert.ok(Date.now() - began < 5000, `${Date.now() - began} ms`);
  // No script runs on Chrome's error page, and Chrome finds no way back from it when nobody clicked before
  await chrome.js(`await chrome.tabs.update(${tab}, { url: 'http://127.0.0.1:1/' })`);
  await wait(800);
  const asked = Date.now(), stuck = await chrome.op('tabs.navigate', { id: tab, action: 'back' });
  assert.match(stuck.error?.message, /Give the address with url instead/);
  assert.ok(Date.now() - asked < 1500, 'and says so at once');
  await chrome.js(`await chrome.tabs.update(${tab}, { url: '${site.url}/holder' })`);
  await wait(800);
  const part = () => chrome.js(`return (await chrome.webNavigation.getAllFrames({ tabId: ${tab} })).filter(f => f.frameId).map(f => f.url.split('/').pop()).join()`);
  await chrome.op('page.act', { id: tab, action: 'click', ref: await refOf(chrome, tab, 'Into the frame') });
  assert.equal(await part(), 'second');
  const back = await chrome.op('tabs.navigate', { id: tab, action: 'back' });
  assert.equal(back.error, undefined, JSON.stringify(back));
  await wait(300);
  assert.equal(await part(), 'third');
  await chrome.closeTab(tab);
});
