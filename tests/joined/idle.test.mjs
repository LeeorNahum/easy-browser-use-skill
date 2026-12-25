// A chat an agent left open does not take the user for present: within 4 seconds of a step its page is hidden and has no
// focus, and what arrives from then on stays unread
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { servePages, sleep } from '../extension/chrome.mjs';
import { repo } from '../program/fakes.mjs';
import { Agent } from './agent.mjs';
import { startLab } from './lab.mjs';

let lab, site, agent, chrome;
before(async () => {
  site = await servePages([join(repo, 'tests', 'extension', 'pages')]);
  lab = await startLab();
  chrome = lab.browser;
  agent = await new Agent(lab.exe, lab.env).start();
  await agent.call('list_tabs');
});
after(async () => { agent?.close(); await lab?.stop(); site?.close(); });

const page = (tab, code) => chrome.main(Number(tab.slice(1)), code);
const tabs = () => chrome.js('return (await chrome.tabs.query({})).map(t => t.id)');
const open = async () => { const tab = await agent.open(`${site.url}/chat.html`); await sleep(4000); await page(tab, 'chat.heard.splice(0)'); return tab; };

// Called as soon as a step has answered
async function gone(tab, step) {
  await page(tab, `chat.receive('just after ${step}')`);
  await sleep(4000);
  const now = await page(tab, `(chat.receive('later'), { seen: document.visibilityState, focus: document.hasFocus(), last: chat.heard.map(h => h[1]).filter(h => h === 'focus' || h === 'blur').at(-1) ?? null })`);
  assert.deepEqual([now.seen, now.focus], ['hidden', false], `4 s after ${step}`);
  assert.notEqual(now.last, 'focus', `after ${step} the page heard that its focus is gone`);
  await sleep(2500); // its own look comes once a second while it is hidden
  const [first, later] = await page(tab, 'chat.messages.splice(0).slice(-2)');
  assert.ok(!later.polling && !later.events, `a message after ${step} stays unread: ${JSON.stringify(later)}`);
  await page(tab, 'chat.heard.splice(0)');
  return first;
}

async function steps(tab, where) {
  const ref = words => agent.ref(tab, words);
  assert.ok((await agent.call('read_page', { tab })).ok);
  const first = await gone(tab, `a read${where}`);
  assert.ok(!first.polling && !first.events, `a read gives the page no focus: ${JSON.stringify(first)}`);
  assert.ok((await agent.call('fill', { tab, fields: [{ ref: await ref('Message Sam'), value: 'Hi' }] })).ok);
  await gone(tab, `a fill${where}`);
  assert.equal((await agent.call('click', { tab, ref: await ref('button "Call"') })).ok, false);
  await gone(tab, `a refused click${where}`);
  assert.match((await agent.call('click', { tab, ref: await ref('button "Send"'), real: true })).text, /You: Hi/);
  await gone(tab, `a real click${where}`);
}

test('a chat is left as nobody is there after each kind of step', async () => {
  const tab = await open();
  await steps(tab, '');
  await page(tab, "chat.receive('during a wait')");
  assert.match((await agent.call('wait_for', { tab, text: 'never there', timeout_s: 5 })).text, /Still waiting/);
  const first = await gone(tab, 'a wait');
  assert.ok(!first.polling && !first.events, 'waiting for words does not read the chat');
  await agent.call('close_tab', { tab });
});

// Of an ordinary field the page may miss the field's own blur, and nothing else
test('a step in an ordinary field leaves no window that heard its focus and not the end of it', async () => {
  const tab = await open();
  const call = async (name, args) => { const r = await agent.call(name, { tab, ref: await agent.ref(tab, 'Find in chat'), ...args }); assert.ok(r.ok, r.text); };
  for (const [step, run] of [
    ['a fill', async () => call('fill', { ref: undefined, fields: [{ ref: await agent.ref(tab, 'Find in chat'), value: 'One' }] })],
    ['typed text', () => call('press_key', { text: ' two' })],
    ['a scripted click', () => call('click', {})],
    ['a real click', () => call('click', { real: true })],
  ]) {
    await page(tab, 'chat.heard.splice(0)');
    await run();
    await sleep(4000);
    const heard = await page(tab, 'chat.heard.map(h => h[1])');
    assert.ok(heard.lastIndexOf('blur') >= heard.lastIndexOf('focus'), `the window after ${step}: ${heard}`);
    assert.ok(heard.lastIndexOf('hidden') >= heard.lastIndexOf('visible'), `the page after ${step}: ${heard}`);
    assert.deepEqual(await page(tab, '[document.visibilityState, document.hasFocus()]'), ['hidden', false], step);
  }
  assert.equal(await page(tab, 'document.querySelector("input").value'), 'One two');
  await agent.call('close_tab', { tab });
});

test('an editor a real click went into hears that its focus is over, whatever is open elsewhere on the page', async () => {
  const tab = await agent.open(`${site.url}/chat.html?box=editor`);
  await sleep(4000);
  await page(tab, "void (more.setAttribute('aria-expanded', 'true'), chat.box.splice(0))");
  const r = await agent.call('click', { tab, ref: await agent.ref(tab, 'Message Sam'), real: true });
  assert.ok(r.ok, r.text);
  await sleep(4000);
  const heard = await page(tab, 'chat.box.map(h => h[1])');
  const after = heard.slice(heard.lastIndexOf('focus') + 1);
  assert.ok(heard.includes('focus') && after.includes('blur') && after.includes('focusout'), `the editor heard ${heard}`);
  assert.deepEqual(await page(tab, '[document.visibilityState, document.hasFocus(), chat.there]'), ['hidden', false, false]);
  await agent.call('close_tab', { tab });
});

test('so is one in a window of its own that an agent\'s click opened', async () => {
  const tab = await open();
  const before = await tabs();
  await agent.call('click', { tab, ref: await agent.ref(tab, 'Open in a window'), real: true });
  await sleep(4000);
  const popup = `t${(await tabs()).find(t => !before.includes(t))}`;
  await steps(popup, ' in a popup');
  await agent.call('close_tab', { tab: popup });
  await agent.call('close_tab', { tab });
});

test('a question the page asks after the step does not hold it, and a menu stays open to choose from', async () => {
  const tab = await open();
  assert.doesNotMatch((await agent.call('click', { tab, ref: await agent.ref(tab, 'Ask later') })).text, /Leave this chat/);
  await gone(tab, 'a step with a late question');
  assert.equal(await page(tab, 'chat.answer'), false, 'Chrome takes the question back with the page, as a no');

  await agent.call('click', { tab, ref: await agent.ref(tab, 'button "More"'), real: true });
  await sleep(4000);
  const state = () => page(tab, '[!document.querySelector("[role=menu]").hidden, document.visibilityState, document.hasFocus(), chat.heard.map(h => h[1]).filter(h => /focus|blur/.test(h)).join()]');
  assert.deepEqual(await state(), [true, 'hidden', false, 'focus,blur'], 'the window knows that nobody is there, the menu\'s button does not');
  await page(tab, 'void document.querySelector("[role=menuitem]").remove()');
  assert.equal((await state())[0], true);
  await page(tab, 'void (document.querySelector("[role=menu]").hidden = true, more.setAttribute("aria-expanded", false))');
  assert.deepEqual(await state(), [false, 'hidden', false, 'focus,blur,button blur'], 'once the menu is closed the button hears it too');
  await agent.call('close_tab', { tab });
});
