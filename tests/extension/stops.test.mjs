// After an answer nothing of that call goes into a page any more, however slow the page is: not when its time is up, not
// when the page hangs, not when the program is gone, and not when the next step has come
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { here, openChrome, read, refOf, servePages, sleep } from './chrome.mjs';

const TEXT = 'one two three four five six seven eight nine ten eleven twelve thirteen';
const texts = JSON.parse(readFileSync(join(here, '..', '..', 'program', 'text', 'messages.json'), 'utf8')).errors;
let chrome, site;
before(async () => {
  site = await servePages([join(here, 'editors')], {
    '/login': '<!doctype html><title>Login</title><input type="password" aria-label="Password">',
    '/outer': (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><title>Outer</title><button onclick="this.textContent = 'Pressed'">Outside</button><iframe src="http://localhost:${site.port}/inner" width="500" height="200"></iframe>`); },
    '/inner': '<!doctype html><title>Inner</title><textarea aria-label="Inside"></textarea><script>let n = 0; addEventListener("beforeinput", () => { if (n++ === 4) { const end = performance.now() + 14000; while (performance.now() < end); } }, true)</script>',
    '/work': '<!doctype html><title>Work</title><p id="out">0</p>',
  });
  chrome = await openChrome();
  const { targetId } = await chrome.link.send('Target.createTarget', { url: 'chrome://extensions/', background: true });
  const session = await chrome.link.attach(targetId);
  await sleep(1000);
  await chrome.link.eval(session, `new Promise(done => chrome.developerPrivate.updateExtensionConfiguration({ extensionId: '${chrome.id}', userScriptsAccess: true }, done))`);
  await chrome.link.send('Target.closeTarget', { targetId });
  await chrome.reattach();
});
after(async () => { await chrome?.close(); site?.close(); });

const model = tab => chrome.main(tab, 'fixture.model()');
const sent = tab => chrome.main(tab, 'fixture.sent');
const act = (id, action, more, ms) => chrome.ask('page.act', { id, action, ...more }, ms);
// A page that takes ms over each character, and hang ms over the character number at
async function slow(name, { ms = 300, at = -1, hang = 0 } = {}) {
  const tab = await chrome.open(`${site.url}/?editor=${name}`, { active: true });
  await chrome.main(tab, `(window.slow = ${ms}, window.count = 0, addEventListener('beforeinput', () => { const end = performance.now() + (count++ === ${at} ? ${hang} : slow); while (performance.now() < end); }, true), 1)`);
  return { tab, ref: await refOf(chrome, tab, 'Message') };
}
const still = async (tab, what) => { const was = await model(tab); await sleep(3000); assert.equal(await model(tab), was, `${what}: nothing more goes in`); return was; };
// The rest, then Enter, on a page that is quick again: all of it is there once, in order, and sent once
async function goOn(tab, rest, whole, what) {
  await chrome.main(tab, '(slow = 0, 1)');
  const more = await act(tab, 'type', { text: rest });
  assert.ok(!more.error && !more.effect.did.mismatch, `${what}: ${JSON.stringify(more)}`);
  await act(tab, 'press', { key: 'Enter' });
  await sleep(300);
  assert.deepEqual([await sent(tab), await model(tab)], [[whole], ''], what);
}

for (const action of ['fill', 'type']) test(`the time is up in the middle of a text: ${action}`, async () => {
  for (const name of ['chat', 'prosemirror']) {
    const { tab, ref } = await slow(name);
    const began = Date.now(), { error } = await act(tab, action, { ref, [action === 'fill' ? 'value' : 'text']: TEXT }, 10_000);
    assert.ok(Date.now() - began < 10_000);
    assert.deepEqual([error?.code, error?.data], ['TYPED_IN_PART', { part: true }], JSON.stringify(error));
    const holds = await still(tab, name), [, count] = /(\d+) of the 71 characters went in/.exec(error.message);
    assert.equal(holds, TEXT.slice(0, Number(count)), error.message);
    assert.ok(holds.length > 3 && holds.length < TEXT.length, holds);
    assert.ok(error.message.includes(`textbox "Message" holds "${holds}"`), error.message);
    if (name === 'chat') await goOn(tab, TEXT.slice(holds.length), TEXT, name);
    await chrome.closeTab(tab);
  }
});

test('the page hangs in the middle of a text until after the answer', async () => {
  for (const action of ['fill', 'type']) {
    const { tab, ref } = await slow('chat', { ms: 0, at: 8, hang: 9000 });
    const { error } = await act(tab, action, { ref, [action === 'fill' ? 'value' : 'text']: TEXT }, 6000);
    assert.equal(error?.code, 'TIMEOUT', JSON.stringify(error));
    assert.match(error.message, /A part of it may be in\. Only the character the page was busy with can still come, and nothing after it/);
    const holds = await still(tab, action);
    assert.ok(holds.length === 9, holds);
    await goOn(tab, TEXT.slice(holds.length), TEXT, action);
    await chrome.closeTab(tab);
  }
  // A shorter one the text just waits out
  const { tab, ref } = await slow('chat', { ms: 0, at: 8, hang: 5000 });
  const r = await act(tab, 'type', { ref, text: TEXT }, 25_000);
  assert.ok(!r.error && !r.effect.did.mismatch, JSON.stringify(r));
  assert.equal(await model(tab), TEXT);
  await chrome.closeTab(tab);
});

test('the program or the connection is gone in the middle of a text', async () => {
  for (const gone of ["__say({ type: 'server-gone' })", '__cutOff()']) {
    const { tab, ref } = await slow('chat');
    const asked = act(tab, 'type', { ref, text: TEXT }, 25_000);
    await sleep(2500);
    await chrome.js(`${gone}; return 1`);
    if (gone.includes('server')) assert.equal((await asked).error?.code, 'TYPED_IN_PART'); else await sleep(600);
    const holds = await still(tab, gone);
    assert.ok(holds.length > 1 && TEXT.startsWith(holds) && holds.length < TEXT.length, holds);
    await goOn(tab, TEXT.slice(holds.length), TEXT, gone);
    await chrome.closeTab(tab);
  }
});

test('the next step in the page ends the text before it: a text, Enter, a click and a script', async () => {
  const steps = {
    text: [tab => act(tab, 'type', { text: 'NEXT' }), h => [[], `${h}NEXT`]],
    Enter: [tab => act(tab, 'press', { key: 'Enter' }), h => [[h], '']],
    click: [async tab => act(tab, 'click', { ref: await refOf(chrome, tab, 'After') }), h => [[], h]],
    script: [tab => chrome.ask('page.script', { id: tab, code: 'fixture.sent.push(fixture.model())' }), h => [[h], h]],
  };
  for (const [name, [step, want]] of Object.entries(steps)) {
    const { tab, ref } = await slow('chat');
    const first = act(tab, 'type', { ref, text: TEXT }, 25_000);
    await sleep(2500);
    const second = await step(tab), { error } = await first;
    assert.equal(second.error, undefined, `${name}: ${JSON.stringify(second)}`);
    assert.equal(error?.code, 'TYPED_IN_PART', `${name}: ${JSON.stringify(error)}`);
    const holds = TEXT.slice(0, Number(/(\d+) of the 71 characters/.exec(error.message)[1]));
    assert.ok(holds.length > 1 && error.message.includes(`holds "${holds}"`), error.message);
    await sleep(3000);
    assert.deepEqual([await sent(tab), await model(tab)], want(holds), name);
    await chrome.closeTab(tab);
  }
});

// The page hangs for longer than a step waits. Nothing of a step that was refused may arrive when it wakes.
test('a step is refused while the page still hangs with an earlier text, and goes through once it has woken', async () => {
  const steps = {
    Enter: [tab => act(tab, 'press', { key: 'Enter' }, 9000), h => [[h], '']],
    click: [(tab, after) => act(tab, 'click', { ref: after }, 9000), h => [[], h]],
    'real click': [async (tab, after) => { const rect = await chrome.ask('page.rect', { id: tab, ref: after }, 9000); return rect.error ? rect : chrome.ask('page.hit', { id: tab, ref: after, x: rect.rect.x + 5, y: rect.rect.y + 5, windowId: rect.window.id }, 9000); }, h => [[], h]],
    script: [tab => chrome.ask('page.script', { id: tab, code: 'fixture.sent.push(fixture.model())' }, 9000), h => [[h], h]],
    fill: [(tab, after, ref) => act(tab, 'fill', { ref, value: 'NEW' }, 9000), () => [[], 'NEW']],
  };
  for (const [name, [step, want]] of Object.entries(steps)) {
    const { tab, ref } = await slow('chat', { ms: 0, at: 8, hang: 14_000 }), after = await refOf(chrome, tab, 'After');
    const began = Date.now();
    assert.equal((await act(tab, 'type', { ref, text: TEXT }, 5000)).error?.code, 'TIMEOUT', name);
    const refused = await step(tab, after, ref);
    assert.equal(refused.error?.code, 'PAGE_HANGS', `${name}: ${JSON.stringify(refused)}`);
    assert.ok(Date.now() - began < 12_000, `${name}: refused while it still hung`);
    await sleep(17_000 - (Date.now() - began));
    const holds = TEXT.slice(0, 9);
    assert.deepEqual([await sent(tab), await model(tab)], [[], holds], `${name}: nothing of the refused step arrived`);
    const through = await step(tab, after, ref);
    assert.equal(through.error, undefined, `${name}: ${JSON.stringify(through)}`);
    await sleep(300);
    assert.deepEqual([await sent(tab), await model(tab)], want(holds), `${name}, once more`);
    await chrome.closeTab(tab);
  }
  assert.match(texts.PAGE_HANGS.message, /still hangs with an earlier text in it, so nothing was sent/);
});

// A long text goes in by one event, so all of it comes when the page wakes. The answer says that, and the next step waits
test('a long text that is still in a page that hangs is told as one that can appear whole', async () => {
  const LONG = `${TEXT}, and a good deal more than a hundred characters in one go`;
  assert.ok(LONG.length > 100);
  for (const [name, event] of [['chat', 'paste'], ['textarea', 'beforeinput']]) {
    const { tab, ref } = await slow(name, { ms: 0 }), began = Date.now();
    await chrome.main(tab, `(addEventListener('${event}', () => { const end = performance.now() + 14000; while (performance.now() < end); }, { capture: true, once: true }), 1)`);
    const { error } = await act(tab, 'fill', { ref, value: LONG }, 5000);
    assert.equal(error?.code, 'TIMEOUT', JSON.stringify(error));
    assert.match(error.message, /in one piece, so the whole text can still appear\. Read the field before typing anything\.$/);
    assert.doesNotMatch(error.message + texts.TIMEOUT.message + texts.TIMEOUT.hint, /go on|from there|Only the character/i);
    assert.equal((await act(tab, 'press', { key: 'Enter' }, 9000)).error?.code, 'PAGE_HANGS');
    await sleep(17_000 - (Date.now() - began));
    assert.equal(await model(tab), LONG, name);
    if (name === 'chat') { assert.deepEqual(await sent(tab), []); await act(tab, 'press', { key: 'Enter' }); await sleep(300); assert.deepEqual(await sent(tab), [LONG]); }
    await chrome.closeTab(tab);
  }
});

test('a text whose first way went out is never told as one that did not begin', async () => {
  const tab = await chrome.open(`${site.url}/?editor=plain`, { active: true }), ref = await refOf(chrome, tab, 'Message');
  // The page keeps the keys to itself, and hangs when the second way sets out
  await chrome.main(tab, `(window.keysSeen = 0, addEventListener('beforeinput', e => e.preventDefault(), true), addEventListener('keydown', () => { if (++keysSeen === 1) setTimeout(() => { const end = performance.now() + 9000; while (performance.now() < end); }, 300); }, true), 1)`);
  const { error } = await act(tab, 'type', { ref, text: 'ab' }, 6000);
  assert.ok(await chrome.main(tab, 'keysSeen') > 0);
  assert.notEqual(error?.code, 'EXPIRED', JSON.stringify(error));
  await chrome.closeTab(tab);
});

test('back and forward leave a page that hangs where it is, and say that it can still go', async () => {
  for (const action of ['back', 'forward']) {
    const tab = await chrome.open(`${site.url}/work`, { active: true });
    for (const page of ['?editor=textarea', 'login']) await chrome.ask('tabs.navigate', { id: tab, url: `${site.url}/${page}` });
    await chrome.ask('tabs.navigate', { id: tab, action: 'back' });
    await act(tab, 'fill', { ref: await refOf(chrome, tab, 'Message'), value: 'unsent' });
    await chrome.main(tab, '(setTimeout(() => { const end = performance.now() + 7000; while (performance.now() < end); }, 0), 1)');
    const { error } = await chrome.ask('tabs.navigate', { id: tab, action }, 20_000);
    assert.equal(error?.code, 'TIMEOUT');
    assert.equal(error.message, `The page does not answer and can still go ${action}.`);
    await sleep(6000);
    assert.equal(await model(tab), 'unsent', `${action}: the page stayed, and what is in it too`);
    assert.equal((await chrome.ask('tabs.navigate', { id: tab, action })).url, `${site.url}/${action === 'back' ? 'work' : 'login'}`);
    await chrome.closeTab(tab);
  }
});

test('a question of the page gets no yes once the call has its answer', async () => {
  const tab = await chrome.open(`${site.url}/work`, { active: true });
  await chrome.main(tab, `(document.body.insertAdjacentHTML('beforeend', '<button>Delete</button>'), document.querySelector('button').onclick = () => { const end = performance.now() + 6000; while (performance.now() < end); document.querySelector('#out').textContent = confirm('Delete?') ? 'deleted' : 'kept'; }, 1)`);
  assert.equal((await act(tab, 'click', { ref: await refOf(chrome, tab, 'Delete'), dialogs: 'accept' }, 5000)).error?.code, 'TIMEOUT');
  await sleep(4000);
  assert.equal(await chrome.main(tab, 'document.querySelector("#out").textContent'), 'kept');
  await chrome.closeTab(tab);
});

test('so is a step in another frame than the text', async () => {
  const tab = await chrome.open(`${site.url}/outer`, { active: true }), ref = await refOf(chrome, tab, 'Inside'), outside = await refOf(chrome, tab, 'Outside'), began = Date.now();
  assert.equal((await act(tab, 'type', { ref, text: 'abcdefgh' }, 5000)).error?.code, 'TIMEOUT');
  assert.equal((await act(tab, 'click', { ref: outside }, 9000)).error?.code, 'PAGE_HANGS');
  await sleep(17_000 - (Date.now() - began));
  assert.equal(await chrome.main(tab, 'document.querySelector("button").textContent'), 'Outside');
  assert.equal((await act(tab, 'click', { ref: outside })).error, undefined);
  assert.equal(await chrome.main(tab, 'document.querySelector("button").textContent'), 'Pressed');
  await chrome.closeTab(tab);
});

test('a page that hangs can be left and closed, and the text of an old page never holds up a new one', async () => {
  for (const way of ['another address', 'close']) {
    const { tab, ref } = await slow('chat', { ms: 0, at: 8, hang: 14_000 });
    assert.equal((await act(tab, 'type', { ref, text: TEXT }, 5000)).error?.code, 'TIMEOUT');
    if (way === 'close') {
      assert.equal((await chrome.ask('tabs.close', { id: tab }, 9000)).error, undefined);
      assert.equal(await chrome.js(`return Boolean(await chrome.tabs.get(${tab}).catch(() => null))`), false);
      continue;
    }
    const went = await chrome.ask('tabs.navigate', { id: tab, url: `http://localhost:${site.port}/login` }, 40_000);
    assert.equal(went.error, undefined, JSON.stringify(went));
    const next = await act(tab, 'fill', { ref: await refOf(chrome, tab, 'Password'), value: 'abc' }, 9000);
    assert.equal(next.error, undefined, JSON.stringify(next));
    await chrome.closeTab(tab);
  }
  // A page that is left in the middle of a text that only takes long
  const { tab, ref } = await slow('chat');
  const first = act(tab, 'type', { ref, text: TEXT }, 25_000);
  await sleep(1500);
  assert.equal((await chrome.ask('tabs.navigate', { id: tab, url: `${site.url}/login` }, 20_000)).error, undefined);
  assert.ok((await first).error, 'the text says that it was cut off');
  assert.equal((await act(tab, 'fill', { ref: await refOf(chrome, tab, 'Password'), value: 'abc' }, 9000)).error, undefined);
  await chrome.closeTab(tab);
});

test('a password that went in only in part is told without a word of it', async () => {
  const tab = await chrome.open(`${site.url}/login`, { active: true });
  await chrome.main(tab, "(addEventListener('beforeinput', () => { const end = performance.now() + 400; while (performance.now() < end); }, true), 1)");
  const { error } = await act(tab, 'fill', { ref: await refOf(chrome, tab, 'Password'), value: 'correct horse battery staple' }, 8000);
  assert.deepEqual([error?.code, error?.data], ['TYPED_IN_PART', { part: true }]);
  assert.doesNotMatch(JSON.stringify(error), /corr|horse|\d+ of|characters/);
  await chrome.closeTab(tab);
});

test('a script whose time is up goes on, the answer says so, and a reload ends it', async () => {
  for (const world of ['main', 'user']) {
    const tab = await chrome.open(`${site.url}/work`, { active: true });
    const { error } = await chrome.ask('page.script', { id: tab, world, timeoutMs: 1000, code: 'for (let i = 1; i < 40; i++) { await new Promise(done => setTimeout(done, 200)); document.getElementById("out").textContent = i; sessionStorage.last = i; }' });
    assert.equal(error?.code, 'SCRIPT_RUNNING', JSON.stringify(error));
    assert.match(error.message, /took longer than 1 s/);
    assert.match(texts.SCRIPT_RUNNING.message, /was not stopped and may still be running in the page, so what it does can still happen/);
    assert.match(texts.SCRIPT_RUNNING.hint, /Look at the page before running it again\..*Reloading the page ends it/);
    const now = () => chrome.main(tab, 'Number(sessionStorage.last)');
    const was = await now(); await sleep(1000);
    assert.ok(await now() > was, `${world}: it does go on`);
    await chrome.ask('tabs.navigate', { id: tab, action: 'reload' });
    const then = await now(); await sleep(1200);
    assert.equal(await now(), then, `${world}: a reload ends it`);
    assert.match(await read(chrome, tab), /\b0\b/);
    await chrome.closeTab(tab);
  }
});
