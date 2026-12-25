// A click or a key whose time is up does not go out any more, wherever the page hung. The agent here looks at the page after a
// timeout and tries again when nothing had arrived, and the site counts what really did.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openChrome, refOf, servePages, sleep } from './chrome.mjs';

const HANG = 9000, WAIT = 5000; // how long the page hangs, and how long a call may take
const PAGE = `<!doctype html><title>Desk</title><style>#card,#zone{width:120px;height:40px;border:1px solid}#zone{margin-top:120px}</style>
<button id="send">Send</button><form id="form"><input id="name" aria-label="Name" value="Sam"><button id="go">Submit</button></form>
<div id="chat" contenteditable="true" role="textbox" aria-label="Message">hello</div><input id="letter" aria-label="Letter">
<label><input type="checkbox" id="box"> Agree</label>
<div id="card" role="button" tabindex="0" aria-label="Card">Card</div><div id="zone" role="button" tabindex="0" aria-label="Zone">Zone</div>
<script>
  const hang = () => { const end = performance.now() + ${HANG}; while (performance.now() < end); };
  const at = new URLSearchParams(location.search).get('at');
  // Hangs once, at the place the test names
  let hung = false;
  // Or it only takes its time over everything it hears
  const slow = () => { if (at !== 'slow') return; const end = performance.now() + 500; while (performance.now() < end); };
  for (const type of ['pointerover', 'pointerdown', 'pointermove', 'pointerup', 'focusin', 'keydown', 'keypress', 'click']) document.addEventListener(type, slow, true);
  const here = place => { if (place === at && !hung) { hung = true; hang(); } };
  const post = what => fetch('/sent?id=' + new URLSearchParams(location.search).get('id') + '&what=' + what, { keepalive: true });
  const heard = [];
  send.onclick = () => { here('click'); post('click'); };
  form.onsubmit = e => { e.preventDefault(); here('submit'); post('submit'); };
  chat.onkeydown = e => { if (e.key !== 'Enter') return; e.preventDefault(); here('enter'); post(chat.textContent); chat.textContent = ''; };
  // A page that hangs a moment after its box got the caret
  if (at === 'focus wait') document.addEventListener('selectionchange', () => { if (chat.contains(getSelection().anchorNode)) setTimeout(() => here('focus wait'), 10); });
  document.addEventListener('pointerdown', () => here('pointerdown'), true);
  document.addEventListener('focusin', () => here('focus'), true);
  document.addEventListener('keydown', () => here('keydown'), true);
  letter.oninput = () => post('letter');
  box.onchange = () => post('box ' + box.checked);
  let from = null;
  card.onpointerdown = () => { from = card; };
  document.addEventListener('pointerup', e => { if (from && zone.contains(document.elementFromPoint(e.clientX, e.clientY))) post('dropped'); from = null; });
  for (const type of ['pointercancel', 'pointerup', 'mouseup', 'click']) document.addEventListener(type, () => heard.push(type), true);
</script>`;
let chrome, site;
const arrived = [];
before(async () => {
  site = await servePages([], { '/desk': PAGE, '/sent': (req, res, url) => { arrived.push([url.searchParams.get('id'), url.searchParams.get('what')]); res.writeHead(204); res.end(); } });
  chrome = await openChrome();
});
after(async () => { await chrome?.close(); site?.close(); });

const act = (words, action, more = {}) => async tab => { const ref = await refOf(chrome, tab, words); return () => chrome.ask('page.act', { id: tab, action, ref, ...more }, WAIT); };
const enter = act('Message', 'press', { key: 'Enter' }), submit = act('button "Submit"', 'click');

// what it is, where the page hangs, the step, and what arrives in the end
const click = act('button "Send"', 'click');
const CASES = [
  ['a click', 'already', click, 'click'], ['Enter', 'already', enter, 'hello'], ['a submit', 'already', submit, 'submit'], ['Enter', 'focus wait', enter, 'hello'],
  ['a click', 'pointerdown', click, 'click'], ['a click', 'focus', click, 'click'], ['a checkbox', 'pointerdown', act('Agree', 'fill', { value: true }), 'box true'],
  ['Enter in a form', 'keydown', act('textbox "Name"', 'press', { key: 'Enter' }), 'submit'],
  ['a letter', 'keydown', act('textbox "Letter"', 'press', { key: 'a' }), 'letter'],
  ['a click', 'click', click, 'click'], ['Enter', 'enter', enter, 'hello'], ['a submit', 'submit', submit, 'submit'],
];
// Four pages at a time, each in a window and a process of its own
for (let i = 0; i < CASES.length; i += 4) test(`one arrives, when the agent looks before trying again: ${CASES.slice(i, i + 4).map(([what, at]) => `${what} (${at})`).join(', ')}`, async () => {
  const done = await Promise.allSettled(CASES.slice(i, i + 4).map(async ([what, at, prepare, comes], n) => {
    const name = `${what} (${at})`, id = String(i + n), mine = () => arrived.filter(a => a[0] === id).map(a => a[1]);
    const windowId = await chrome.js("return (await chrome.windows.create({ url: 'about:blank', focused: false, width: 900, height: 700 })).id");
    const tab = await chrome.open(`${site.url}/desk?id=${id}&at=${encodeURIComponent(at)}`, { active: true, windowId });
    const step = await prepare(tab);
    if (at === 'already') await chrome.main(tab, '(setTimeout(hang, 0), 1)');
    const awake = async () => { for (let k = 0; k < 60; k++) if (await Promise.race([chrome.main(tab, '1').catch(() => 0), sleep(500)])) return; };
    let first = null;
    for (let tries = 0; tries < 6; tries++) {
      const code = (await step()).error?.code ?? 'done';
      first ??= code;
      if (code === 'done') break;
      await awake();
      await sleep(700);
      // Only what the page itself had begun to handle can come after the answer. A step it hung before is over
      if (!['click', 'enter', 'submit'].includes(at)) assert.deepEqual(mine(), [], `${name}: nothing came late`);
      if (mine().length) break;
    }
    await sleep(1500);
    assert.equal(first, 'TIMEOUT', `${name}: the first answer`);
    assert.deepEqual(mine(), [comes], name);
    // A press that was broken off is over for the page, and nothing was clicked by it
    if (at === 'pointerdown') assert.deepEqual((await chrome.main(tab, 'heard')).slice(0, 2), ['pointercancel', 'mouseup'], name);
    await chrome.js(`await chrome.windows.remove(${windowId}); return 1`);
  }));
  assert.deepEqual(done.filter(d => d.status === 'rejected').map(d => d.reason.message), []);
});

test('a page that is only slow gets every step as before, once', async () => {
  const windowId = await chrome.js("return (await chrome.windows.create({ url: 'about:blank', focused: false, width: 900, height: 700 })).id");
  const tab = await chrome.open(`${site.url}/desk?id=slow&at=slow`, { active: true, windowId });
  const slowly = (action, more) => chrome.ask('page.act', { id: tab, action, ...more }, 28_000);
  const ref = words => refOf(chrome, tab, words);
  for (const [action, more, comes] of [['click', { ref: await ref('button "Send"') }, 'click'], ['press', { ref: await ref('Message'), key: 'Enter' }, 'hello'], ['drag', { ref: await ref('Card'), toRef: await ref('Zone') }, 'dropped'], ['fill', { ref: await ref('Agree'), value: true }, 'box true']]) {
    const began = Date.now(), r = await slowly(action, more);
    assert.equal(r.error, undefined, `${action} after ${Date.now() - began} ms: ${JSON.stringify(r.error)}`);
    await sleep(300);
    assert.deepEqual(arrived.filter(a => a[0] === 'slow').map(a => a[1]), [comes], action);
    arrived.length = 0;
  }
  await chrome.js(`await chrome.windows.remove(${windowId}); return 1`);
});
