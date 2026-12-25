// Reading pages and acting on the right thing in them
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { here, openChrome, read, refOf, servePages, sleep } from './chrome.mjs';

let chrome, site, slow = false, frames = 0, reports = 0, sent = 0;
before(async () => { site = await servePages([join(here, 'pages')], { '/never': () => {}, '/frames.html': '<!doctype html><title>frames</title><iframe name=menu src="/menu.html" width=300 height=150></iframe><iframe name=main src="/part-of?old" width=300 height=150></iframe><iframe src="/never"></iframe>', '/menu.html': '<!doctype html><a href="/part-of?quick" target=main>Quick part</a> <a href="/part-of?slow" target=main>Slow part</a> <button onclick="parent.frames.main.location = `/part-of?script`">By script</button><form action="/part-of" method=post><button>Post here</button></form>', '/part-of': (req, res, url) => { const what = url.search.slice(1) || 'posted'; setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><p>This is the ${what} part</p>`); }, { quick: 700, slow: 2500, script: 700, posted: 700 }[what] ?? 0); }, '/stuck.html': '<!doctype html><title>stuck</title><button onclick="n.textContent = +n.textContent + 1">Count</button><p id=n>0</p><input aria-label="Name"><iframe src="/never"></iframe>', '/enter.html': (req, res, url) => { if (url.search) sent++; res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>enter</title><form><input name=q aria-label="Search"><button onclick="n.textContent = +n.textContent + 1; return false">Go</button></form><form id=b><input name=r aria-label="Outside"></form><button form=b onclick="n.textContent = 10 + +n.textContent; return false">Beside</button><form><input name=s aria-label="Alone"></form><div role=button tabindex=0 id=d>Send</div><p id=n>0</p><script>d.onclick = d.onkeydown = () => { d.dataset.n = +(d.dataset.n || 0) + 1; }</script>'); }, '/anew.html': '<!doctype html><title>anew</title><button onclick="document.open(); document.write(`<title>written</title><button onclick=&quot;n.textContent = +n.textContent + 1&quot;>Count</button><p id=n>0</p><input aria-label=Name>`); document.close()">Write</button>', '/holder.html': '<!doctype html><title>holder</title><iframe id=f src="/part.html" width=300 height=90></iframe><p>Beside it</p>', '/part.html': (req, res) => { const n = frames++; setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<title>part</title><button onclick="localStorage.hit = ${n}">Count</button>`); }, n ? 2000 : 0); }, '/named.html': '<!doctype html><title>named</title><a href="/report.html" target="report">Open report</a>', '/report.html': (req, res) => { reports++; res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>report</title>The report'); }, '/slow.html': (req, res) => { const late = slow; slow = true; setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>slow</title><button onclick="localStorage.n = +(localStorage.n || 0) + 1">Count</button>'); }, late ? 2500 : 0); }, '/words.html': '<!doctype html><title>Words</title><svg width=200 height=40><text x=5 y=20>Paid today</text></svg><div style="display:flex"><div>Payment</div><div>confirmed</div></div><button>Go</button><div id=s></div><p id=late></p><script>s.attachShadow({ mode: "open" }).innerHTML = "<p>Will be removed</p>"</script>', '/fading.html': '<!doctype html><title>Chat</title><style>@keyframes in { from { opacity: 0 } to { opacity: 1 } }</style><ol role=log><li style="animation:in 60s linear">Sam: are you there</li><li style="opacity:0">Not shown yet</li></ol><div id=s></div><script>s.attachShadow({ mode: "open" }).innerHTML = "<p>In a part of its own</p>"</script>' }); chrome = await openChrome(); });
after(async () => { await chrome?.close(); site?.close(); });
const open = (page, options) => chrome.open(`${site.url}/${page}.html`, options);
const act = (tab, params) => chrome.op('page.act', { id: tab, ...params });
const click = (tab, ref) => act(tab, { action: 'click', ref });
const names = async (tab, query) => (await chrome.op('page.find', { id: tab, query })).matches.map(m => `${m.role} ${m.name}`);

test('a focusable container is read through, and every control in it has a ref', async () => {
  const tab = await open('controls');
  const text = await read(chrome, tab);
  for (const words of ['# Weekly plan', 'link "Copy link"', 'Some words of the page body', 'clickable with no name, by "Buy milk"', 'checkbox', 'checkbox "Water plants" (unchecked)', 'checkbox "Pay rent" (unchecked)',
    'The post ends with these last words', 'button "Like"', 'button "Open"', 'button "Reply to all"', 'button "Older"', 'clickable "Settings"', 'button "Inside closed"']) assert.ok(text.includes(words), `${words} missing in:\n${text}`);
  assert.equal(text.split('last words').length, 2, 'said once');
  for (const mode of ['snapshot', 'text']) {
    const shown = await read(chrome, tab, { mode });
    assert.ok(shown.includes('Shown inside') && shown.includes('Words with no box'), shown);
    assert.ok(!/Hidden words|Faded/.test(shown), `${mode} gives only what shows:\n${shown}`);
  }
  await chrome.closeTab(tab);
});

test('controls with no role, a hidden field or a closed shadow root can be used', async () => {
  const tab = await open('controls');
  const bare = await refOf(chrome, tab, 'by "Buy milk"');
  await click(tab, bare);
  const text = await read(chrome, tab);
  const covered = /\[(\w+)\] checkbox[^\n]*Call Dana/.exec(text)?.[1] || /\[(\w+)\] checkbox (?!"Water|"Pay)/.exec(text)[1];
  for (const ref of [covered, await refOf(chrome, tab, 'Water plants'), await refOf(chrome, tab, 'Pay rent')]) {
    const r = await act(tab, { action: 'check', ref, value: true });
    assert.equal(r.effect?.did.now, true, JSON.stringify(r));
    assert.equal((await act(tab, { action: 'check', ref, value: true })).effect.did.already, true);
  }
  for (const words of ['Settings', 'Inside closed']) await click(tab, await refOf(chrome, tab, words));
  assert.equal(await chrome.main(tab, "document.getElementById('log').textContent"), 'bare true;covered true;sr true;none true;gear;closed;');
  // A bare clickable never claims to be on or off
  const boolean = await act(tab, { action: 'check', ref: bare, value: true });
  assert.equal(boolean.error.code, 'NOT_INTERACTABLE');
  await chrome.closeTab(tab);
});

test('find takes the words people use', async () => {
  const tab = await open('controls');
  for (const [query, first] of [['Reply', 'button Reply to all'], ['Send button', 'button Send'], ['Search', 'searchbox Search mail'], ['search field', 'searchbox Search mail'], ['Older', 'button Older'], ['button "open"', 'button Open'], ['settings icon', 'clickable Settings'], ['Water plants', 'checkbox Water plants'], ['last words', 'text The post ends with these last words.']]) {
    assert.equal((await names(tab, query))[0], first, query);
  }
  assert.deepEqual(await names(tab, 'zebra'), []);
  await chrome.closeTab(tab);
});

test('text never goes to another field than the one named', async () => {
  const tab = await open('targets');
  const first = await refOf(chrome, tab, 'First field');
  await act(tab, { action: 'fill', ref: first, value: 'mine' });
  for (const words of ['Off field', 'Inside a disabled set']) for (const action of [{ action: 'fill', value: 'x' }, { action: 'type', text: 'x' }, { action: 'press', key: 'x' }]) {
    const r = await act(tab, { ...action, ref: await refOf(chrome, tab, words) });
    assert.equal(r.error?.code, 'NOT_INTERACTABLE', JSON.stringify(r));
  }
  assert.equal(await chrome.main(tab, 'first.value'), 'mine');
  await chrome.closeTab(tab);
});

test('fields keep their own limits, and the result says what they hold', async () => {
  const tab = await open('targets');
  const fill = async (words, value) => (await act(tab, { action: 'fill', ref: await refOf(chrome, tab, words), value })).effect;
  const short = await fill('Short field', 'longer text');
  assert.equal(await chrome.main(tab, 'short.value'), 'longe');
  assert.match(short.did.note, /at most 5 characters and holds "longe"/);
  const digits = await fill('Digits only', 'abc');
  assert.equal(digits.did.unchanged, true, digits.did.note);
  assert.ok(!(await fill('Digits only', '123')).did.mismatch);
  assert.ok(!(await fill('Start date', '2027-02-03')).did.mismatch);
  const wrong = await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Start date'), value: '3 Feb' });
  assert.match(wrong.error.message, /takes a value like 2027-02-03/);
  assert.ok(!(await fill('Level', '7')).did.mismatch);
  assert.deepEqual((await fill('Size', 'large')).did.selected, ['Extra large']);
  assert.equal(await chrome.main(tab, '[date.value, level.value, size.value].join()'), '2027-02-03,7,Extra large');
  await chrome.closeTab(tab);
});

test('a password goes in and stays out of every answer', async () => {
  const tab = await open('targets');
  const ref = await refOf(chrome, tab, 'Password');
  const typed = await act(tab, { action: 'fill', ref, value: 'hunter2-Secret' });
  assert.equal(await chrome.main(tab, 'secret.value'), 'hunter2-Secret');
  assert.equal(typed.effect.did.secret, true);
  const more = await act(tab, { action: 'type', ref, text: '-more' });
  assert.equal(await chrome.main(tab, 'secret.value'), 'hunter2-Secret-more');
  assert.ok(!/hunter2|-more/.test(JSON.stringify([typed, more])), JSON.stringify([typed, more]));
  await chrome.closeTab(tab);
});

test('on and off is only for what can be on or off, and waits for a slow one', async () => {
  const tab = await open('targets');
  assert.equal((await act(tab, { action: 'check', ref: await refOf(chrome, tab, 'button "Save"'), value: true })).error.code, 'NOT_INTERACTABLE');
  assert.deepEqual(await chrome.main(tab, 'hits'), []);
  const slow = await act(tab, { action: 'check', ref: await refOf(chrome, tab, 'Slow box'), value: true });
  assert.equal(slow.effect.did.now, true);
  await chrome.closeTab(tab);
});

test('a ref never acts on another row that took over its element', async () => {
  const tab = await open('targets');
  const text = await read(chrome, tab);
  const second = text.split('\n')[text.split('\n').findIndex(l => l.includes('person 2')) + 1];
  const ref = /^\[(\w+)\]/.exec(second)[1];
  await chrome.main(tab, 'show(40)');
  const r = await click(tab, ref);
  assert.equal(r.error?.code, 'ELEMENT_STALE', JSON.stringify(r));
  assert.match(r.error.message, /person 2.*now uses that spot for \[(e\d+)\] button "Delete" in "Mail from person 41/);
  assert.deepEqual(await chrome.main(tab, 'hits'), []);
  await click(tab, /spot for \[(e\d+)\]/.exec(r.error.message)[1]);
  assert.deepEqual(await chrome.main(tab, 'hits'), ['delete 41']);
  await chrome.closeTab(tab);
});

test('a click says what changed, waits for a late answer, and is made once', async () => {
  const tab = await open('targets');
  const press = async words => (await click(tab, await refOf(chrome, tab, words))).effect;
  assert.deepEqual((await press('Send later')).newText, ['Message sent']);
  const nothing = await press('Does nothing');
  assert.deepEqual([nothing.changed, nothing.activity], [false, undefined]);
  const busy = await press('Works quietly');
  assert.deepEqual([busy.changed, busy.activity], [false, true]);
  assert.match((await press('Open dialog')).changes.join(), /Dialog "Share this" opened/);
  assert.match((await press('Close')).changes.join(), /Dialog "Share this" closed/);
  assert.match((await press('button "Follow"')).changes.join(), /button "Follow" now reads "Following"/);
  assert.deepEqual(await chrome.main(tab, 'hits'), ['late', 'nothing', 'busy']);
  await chrome.closeTab(tab);
});

test('a tab the click opened is named, also when the page cut the tie to it', async () => {
  const tab = await open('targets');
  for (const words of ['Open popup', 'Open cut off']) {
    const { effect } = await click(tab, await refOf(chrome, tab, words));
    assert.equal(effect.openedTabs?.length, 1, `${words}: ${JSON.stringify(effect)}`);
    await chrome.closeTab(effect.openedTabs[0].id);
  }
  await chrome.closeTab(tab);
});

test('a control two frames deep is filled, clicked and placed on the page', async () => {
  const tab = await open('frame-top', { active: true });
  await sleep(700);
  const email = await refOf(chrome, tab, 'Email');
  assert.match(email, /^f\d+e/);
  assert.ok(!(await act(tab, { action: 'fill', ref: email, value: 'a@b.co' })).effect.did.mismatch);
  const more = await act(tab, { action: 'type', text: 'm' });
  assert.ok(!more.error && !more.effect.did.mismatch, `typing goes to the focused field in the frame: ${JSON.stringify(more)}`);
  const place = await chrome.op('login.prepare', { id: tab, ref: email });
  // 30 margin + 3 border + 5 padding + 10 body + 0 border + 8 body, and the same downwards
  assert.equal(Math.round(place.rect.x), 56);
  assert.equal(place.frameUrl, `${site.url}/frame-login.html`);
  const button = await refOf(chrome, tab, 'Sign in');
  const { rect, window } = await chrome.op('page.rect', { id: tab, ref: button });
  const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  assert.deepEqual(await chrome.op('page.hit', { id: tab, ref: button, ...point, windowId: window.id }), { tabActive: true, hit: true });
  assert.equal((await chrome.op('page.hit', { id: tab, ref: button, x: 5, y: 5, windowId: window.id })).hit, false);
  const signed = await click(tab, button);
  assert.deepEqual(signed.effect.newText, ['Signed in as a@b.com'], JSON.stringify(signed));
  await chrome.closeTab(tab);
});

test('a drag moves a knob that captures the pointer, and drops a card where the page takes it', async () => {
  const tab = await open('drag', { active: true });
  const drag = async (words, to) => act(tab, { action: 'drag', ref: await refOf(chrome, tab, words), ...to });
  assert.match((await drag('Knob', { by: [200, 30] })).effect.changes.join(), /moved 200 px across and 30 px down/);
  assert.equal(await chrome.main(tab, '[knob.style.left, knob.style.top].join()'), '220px,50px');
  const dropped = await drag('Card A', { toRef: await refOf(chrome, tab, 'Bin') });
  assert.equal(await chrome.main(tab, "a.parentElement.id"), 'bin', JSON.stringify(dropped));
  assert.match((await drag('Card B', { toRef: await refOf(chrome, tab, 'Wall') })).effect.changes.join(), /did not accept/);
  await chrome.closeTab(tab);
});

test('scrolling an app moves its own list, brings the next rows and selects nothing', async () => {
  const tab = await open('list', { active: true });
  const first = await act(tab, { action: 'scroll', direction: 'bottom' });
  assert.equal(first.effect.did.moved, true);
  assert.match(first.effect.did.box, /Messages/);
  assert.ok(first.effect.newText?.includes('Row 21'), JSON.stringify(first.effect));
  assert.equal(await chrome.main(tab, 'window.selected'), null);
  await chrome.closeTab(tab);
});

test('files reach a field the page makes on the spot, a hidden one and a drop zone', async () => {
  const tab = await open('upload');
  const send = async (words, options = {}) => {
    const name = `${words.replace(/\W/g, '')}.txt`;
    await chrome.op('file.chunk', { transfer: name, seq: 0, data: Buffer.from('hello').toString('base64'), last: true });
    return chrome.op('upload.set', { id: tab, ref: await refOf(chrome, tab, words), files: [{ transfer: name, name, bytes: 5 }], ...options });
  };
  const closed = await send('button "Add"');
  assert.deepEqual([closed.error.code, closed.error.data.clicked], ['NOT_FILE_INPUT', true]);
  for (const [words, options] of [['From this computer'], ['Clip'], ['Bring files here', { drop: true }]]) {
    const r = await send(words, options);
    assert.equal(r.shown?.length, 1, `${words}: ${JSON.stringify(r)}`);
  }
  assert.equal((await send('Dead zone', { drop: true })).accepted, false);
  assert.equal(await chrome.main(tab, 'files.children.length'), 3);
  await chrome.closeTab(tab);
});

test('a reference to a password never becomes one to a public field, nor a row one to a longer name', async () => {
  const tab = await open('tricky');
  const text = await read(chrome, tab);
  const secret = /\[(\w+)\] textbox[^\n]*\(empty/.exec(text)[1];
  const ada = /\[(\w+)\] button "Delete"/.exec(text)[1];
  await chrome.main(tab, `(swap.innerHTML = '<input id="pub" placeholder="Say something public">', people.firstElementChild.firstChild.data = 'Ada Jr ')`);
  const r = await act(tab, { action: 'fill', ref: secret, value: 'hunter2-Secret' });
  assert.equal(r.error?.code, 'ELEMENT_STALE', JSON.stringify(r));
  assert.equal(await chrome.main(tab, 'pub.value'), '');
  assert.equal((await click(tab, ada)).error?.code, 'ELEMENT_STALE');
  await chrome.closeTab(tab);
});

test('a live field that becomes something else loses its reference, and one that only shows its password keeps it', async () => {
  const tab = await open('tricky');
  const ref = await refOf(chrome, tab, 'textbox "Password"');
  await chrome.main(tab, "(turns.type = 'text')");
  assert.ok(!(await act(tab, { action: 'fill', ref, value: 'x1' })).error, 'a shown password is the same field');
  await chrome.main(tab, "(turns.value = '', was.firstChild.data = 'Public comment ')");
  assert.equal((await act(tab, { action: 'fill', ref, value: 'hunter2-Secret' })).error?.code, 'ELEMENT_STALE');
  assert.equal(await chrome.main(tab, 'turns.value'), '');
  await chrome.closeTab(tab);
});

test('a page that moves focus while text goes in gets none of it anywhere', async () => {
  const tab = await open('tricky');
  const r = await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Hops away'), value: 'X' });
  assert.deepEqual(await chrome.main(tab, '[hop.value, other.value]'), ['', '']);
  assert.match(r.effect.did.note, /moved focus away/);
  // Two boxes of one character are no code
  const two = await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Middle initial'), value: 'AB' });
  assert.deepEqual(await chrome.main(tab, '[middle.value, grade.value]'), ['A', ''], JSON.stringify(two));
  const long = 'Long enough for a paste. '.repeat(6).trim();
  const pasted = await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Pastes elsewhere'), value: long });
  assert.deepEqual(await chrome.main(tab, '[target.textContent, elsewhere.textContent]'), ['old', ''], JSON.stringify(pasted));
  await chrome.closeTab(tab);
});

test('an edit the page undoes is made once, and a paste it carries out by itself is not doubled', async () => {
  const tab = await open('tricky', { active: true });
  const undone = await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Counts and clears'), value: 'X' });
  assert.equal(await chrome.main(tab, 'calls'), 1, JSON.stringify(undone));
  const trimmed = await act(tab, { action: 'type', ref: await refOf(chrome, tab, 'textbox "Trims"'), text: 'abc\n' });
  assert.equal(trimmed.effect.did.mismatch, true, trimmed.effect.did.note);
  const long = 'Long enough for a paste. '.repeat(6).trim();
  await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Refuses the paste'), value: long });
  await sleep(1200);
  assert.equal(await chrome.main(tab, 'refuses.textContent'), `old${long}`, 'once, and nothing of the user\'s is taken away');
  await chrome.closeTab(tab);
});

test('a code goes on through its single boxes', async () => {
  const tab = await open('tricky');
  const r = await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Digit 1'), value: '4071' });
  assert.equal(await chrome.main(tab, "[...boxes.children].map(b => b.value).join('')"), '4071');
  assert.ok(!r.effect.did.mismatch, r.effect.did.note);
  assert.ok(!JSON.stringify(r).includes('4071') && !/value "\d"/.test(await read(chrome, tab)), 'the code stays out of results');
  await chrome.closeTab(tab);
});

test('a code or a part of a password never comes back in a result', async () => {
  const tab = await open('tricky');
  const code = await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Verification code'), value: '839201' });
  const told = await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Tells on you'), value: 'Qx7mPz92' });
  assert.equal(told.effect.dialogs.length, 1);
  const camel = await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Six digits'), value: '551973' });
  const three = await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Echoes three'), value: 'Wk4rTz81' });
  assert.ok(!/551973|Wk4/.test(JSON.stringify([camel, three])), JSON.stringify([camel, three]));
  // Whatever the page says about a password stays out, however little of it that is
  await chrome.main(tab, "void alerts.addEventListener('input', e => { alert(`It starts with ${e.target.value.slice(0, 2)}, and ${e.target.value[0]}`); document.title = e.target.value; })");
  for (const secret of ['!?', 'Z#8kq1', 'Zq12345']) {
    const { effect } = await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Tells on you'), value: secret });
    assert.ok(effect.dialogs, JSON.stringify(effect));
    const said = JSON.stringify({ ...effect, did: { ...effect.did, note: '' } });
    assert.ok(effect.dialogs.length && effect.dialogs.every(d => d.message === '(hidden)'), said);
    assert.ok(!said.includes(secret.slice(0, 2)) && !effect.title && !effect.newText, said);
  }
  const key = await act(tab, { action: 'press', ref: await refOf(chrome, tab, 'Tells on you'), key: 'J' });
  assert.equal(key.effect?.did.pressed, '(hidden)', JSON.stringify(key));
  assert.ok(!/839201|Qx7m|"J"/.test(JSON.stringify([code, told, key])), JSON.stringify([code, told, key]));
  assert.ok(!(await read(chrome, tab)).includes('839201'));
  await chrome.closeTab(tab);
});

test('a field the page clears afterwards is not reported as filled', async () => {
  const tab = await open('tricky', { active: true }); // Chrome holds a page's timers for up to a second in the background
  for (const words of ['Clears on change', 'Clears late', 'Takes nothing']) {
    const { did } = (await act(tab, { action: 'fill', ref: await refOf(chrome, tab, words), value: 'kept?' })).effect;
    assert.equal(did.mismatch, true, `${words}: ${did.note}`);
  }
  assert.deepEqual(await chrome.main(tab, '[clears.value, late.value, zero.value]'), ['', '', '']);
  await chrome.closeTab(tab);
});

test('text at the caret is compared with exactly what should stand there', async () => {
  const tab = await open('tricky');
  await chrome.main(tab, 'caret(mid, 1, 1)');
  const line = await act(tab, { action: 'type', text: '\n' });
  assert.equal(await chrome.main(tab, 'mid.innerText'), 'a\nbc', JSON.stringify(line));
  assert.ok(!line.effect.did.mismatch, line.effect.did.note);
  await chrome.main(tab, 'caret(stuck, 1, 2)');
  const refused = await act(tab, { action: 'type', text: 'a' });
  assert.equal(refused.effect.did.unchanged, true, refused.effect.did.note);
  await chrome.closeTab(tab);
});

test('a file never goes to a field its button does not open', async () => {
  const tab = await open('tricky');
  await chrome.op('file.chunk', { transfer: 'cv', seq: 0, data: Buffer.from('hello').toString('base64'), last: true });
  const r = await chrome.op('upload.set', { id: tab, ref: await refOf(chrome, tab, 'Upload resume'), files: [{ transfer: 'cv', name: 'cv.txt', bytes: 5 }] });
  assert.deepEqual([r.error.code, r.error.data.clicked, r.error.data.asked], ['NOT_FILE_INPUT', true, false]);
  assert.deepEqual([await chrome.main(tab, 'avatar.files.length'), await chrome.main(tab, 'hits')], [0, ['resume']]);
  // Nor to one another button opened before
  await click(tab, await refOf(chrome, tab, 'button "Photo"'));
  await chrome.op('file.chunk', { transfer: 'cv2', seq: 0, data: Buffer.from('hello').toString('base64'), last: true });
  const cv = await chrome.op('upload.set', { id: tab, ref: await refOf(chrome, tab, 'Attach CV'), files: [{ transfer: 'cv2', name: 'cv.txt', bytes: 5 }] });
  assert.deepEqual(await chrome.main(tab, '[photoFile.files.length, cvFile.files.length]'), [0, 1], JSON.stringify(cv));
  await chrome.closeTab(tab);
});

test('typing with no reference finds the focused field in a frame of a background tab', async () => {
  const tab = await open('frame-top');
  await sleep(700);
  await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Email'), value: 'a@b.co' });
  const typed = await act(tab, { action: 'type', text: 'm' });
  assert.ok(typed.effect && !typed.effect.did.mismatch, JSON.stringify(typed));
  const sent = await act(tab, { action: 'press', key: 'Enter' });
  assert.deepEqual(sent.effect?.newText, ['Signed in as a@b.com'], JSON.stringify(sent));
  await chrome.closeTab(tab);
});

test('a picture of another tab that came in front is never given out', async () => {
  const red = await open('controls', { active: true });
  const blue = await open('targets');
  await chrome.js(`const real = chrome.tabs.captureVisibleTab; let n = 0; chrome.tabs.captureVisibleTab = async (...a) => { if (!n++) await chrome.tabs.update(${blue}, { active: true }); return real.apply(chrome.tabs, a); };`);
  const r = await chrome.op('page.screenshot', { id: red, transfer: 'shot' });
  assert.equal(r.error?.code, 'NOT_VISIBLE', JSON.stringify(r));
  await chrome.closeTab(red); await chrome.closeTab(blue);
});

test('what a hover opens stays open to be read and clicked, and closes when the pointer goes elsewhere', async () => {
  const tab = await open('hover');
  const point = async words => (await act(tab, { action: 'hover', ref: await refOf(chrome, tab, words) })).effect;
  assert.ok(!(await read(chrome, tab)).includes('Prices'));
  assert.ok((await point('button "Products"')).newText.includes('Prices'));
  await click(tab, await refOf(chrome, tab, 'button "Prices"'));
  assert.deepEqual(await chrome.main(tab, 'hits'), ['prices']);
  assert.ok((await point('button "Help"')).newText.join().includes("Tip from another site's sheet"));
  assert.ok(!(await read(chrome, tab)).includes('Prices'), 'the first menu closed');
  assert.ok((await point('button "Account"')).newText.join().includes('Shown by script'));
  await point('button "Products"');
  await click(tab, await refOf(chrome, tab, 'button "Away"'));
  assert.ok(!(await read(chrome, tab)).includes('Prices'));
  await chrome.closeTab(tab);
});

test('zoom stays with its tab through a navigation, and 100 puts it back', async () => {
  const tab = await open('controls');
  const other = await open('targets');
  assert.equal((await chrome.op('tabs.zoom', { id: tab, percent: 50 })).percent, 50);
  assert.equal(await chrome.js(`return chrome.tabs.getZoom(${other})`), 1);
  await chrome.op('tabs.navigate', { id: tab, url: `${site.url}/targets.html` });
  await sleep(300);
  assert.equal(await chrome.js(`return chrome.tabs.getZoom(${tab})`), 0.5);
  assert.equal((await chrome.op('tabs.zoom', { id: tab, percent: 100 })).percent, 100);
  assert.equal((await chrome.op('tabs.zoom', { id: tab, percent: 5 })).error.code, 'INVALID_ARGUMENT');
  await chrome.closeTab(tab); await chrome.closeTab(other);
});

test('an editor that kept its old text is left as it is and said to be so, and a picture can be found', async () => {
  const tab = await chrome.open(`${site.url}/late-editor.html`, { active: true });
  const text = 'One new line\nand another one';
  const { effect } = await chrome.op('page.act', { id: tab, action: 'fill', ref: await refOf(chrome, tab, 'Document'), value: text });
  assert.deepEqual(await chrome.main(tab, 'edits'), ['paste'], 'one edit and no other');
  assert.match(effect.did.note, /kept its old text beside it\. Empty it with press_key Control\+A and then Delete, and fill it again/);
  // What it says to do works
  for (const key of ['Control+A', 'Delete']) { await chrome.op('page.act', { id: tab, action: 'press', key }); await sleep(500); }
  const again = await chrome.op('page.act', { id: tab, action: 'fill', ref: await refOf(chrome, tab, 'Document'), value: text });
  assert.equal(await chrome.main(tab, 'model()'), text, again.effect.did.note);
  for (const query of ['User Avatar', 'image "User Avatar"']) {
    const { matches } = await chrome.op('page.find', { id: tab, query });
    assert.deepEqual(matches.map(m => [m.role, m.name]), [['image', 'User Avatar']], query);
    assert.match(matches[0].ref, /^e\d+$/);
    assert.equal((await chrome.op('page.act', { id: tab, action: 'hover', ref: matches[0].ref })).error, undefined, 'its reference can be used');
  }
  assert.deepEqual((await chrome.op('page.find', { id: tab, query: 'Settings' })).matches.map(m => m.role), ['button'], 'a picture in a button is the button');
  await chrome.closeTab(tab);
});

test('a step is not made on a page that is leaving, and one that never arrives is said', async () => {
  const tab = await open('targets', { active: true });
  await chrome.main(tab, "(window.kept = 0, document.querySelector('button').addEventListener('click', () => { localStorage.kept = Number(localStorage.kept || 0) + 1; }), localStorage.removeItem('kept'))");
  const ref = await refOf(chrome, tab, 'button "Save"');
  await chrome.main(tab, "void setTimeout(() => { location.href = '/never'; }, 50)");
  await sleep(300);
  const r = await chrome.op('page.act', { id: tab, action: 'click', ref });
  assert.equal(r.error?.code, 'NAVIGATION_PENDING', JSON.stringify(r));
  assert.equal(await chrome.main(tab, 'localStorage.kept ?? null'), null, 'nothing was clicked');
  await chrome.closeTab(tab);
});

test('a transforming editor keeps what was written in it', async () => {
  const tab = await open('late-editor', { active: true });
  // It turns what comes in into something longer of its own
  await chrome.main(tab, "void ed.addEventListener('paste', e => { e.preventDefault(); e.stopImmediatePropagation(); edits.push('own'); ed.textContent = 'New words of the user, ' + e.clipboardData.getData('text/plain'); }, true)");
  const { effect } = await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Document'), value: 'x\ny' });
  assert.deepEqual(await chrome.main(tab, '[ed.textContent, edits]'), ['New words of the user, x\ny', ['own']], effect.did.note);
  await chrome.closeTab(tab);
});

test('a video that was playing goes on when its picture fails', async () => {
  const tab = await open('video', { active: true });
  const made = await chrome.main(tab, 'make()');
  assert.ok(made > 4, `the film: ${made}`);
  await chrome.main(tab, '(v.muted = true, v.loop = true, v.play().then(() => 1))');
  await chrome.js("globalThis.__real = chrome.tabs.captureVisibleTab; chrome.tabs.captureVisibleTab = () => Promise.reject(new Error('no picture'))");
  const r = await chrome.op('page.screenshot', { id: tab, videoS: 2 });
  await chrome.js('chrome.tabs.captureVisibleTab = __real');
  assert.ok(r.error, JSON.stringify(r));
  await sleep(500);
  assert.equal(await chrome.main(tab, 'v.paused'), false);
  await chrome.closeTab(tab);
});

test('a wait and a read see the same words, also while they fade in on a page out of sight', async () => {
  const tab = await open('fading');
  for (const [words, there] of [['Sam: are you there', true], ['Not shown yet', false], ['In a part of its own', true]]) {
    const { watch } = await chrome.op('watch.start', { id: tab, until: { text: words } });
    const { fired } = await chrome.op('watch.wait', { watch, timeoutMs: 800 });
    assert.deepEqual([Boolean(fired), (await read(chrome, tab)).includes(words)], [there, there], words);
    await chrome.op('watch.stop', { watch });
  }
  await chrome.closeTab(tab);
});

test('a step waits for a page that is loading again at its own address', async () => {
  const tab = await open('slow', { active: true });
  await chrome.main(tab, "localStorage.removeItem('n')");
  const ref = await refOf(chrome, tab, 'Count');
  await chrome.js(`await chrome.tabs.reload(${tab})`);
  await sleep(300);
  const r = await chrome.op('page.act', { id: tab, action: 'click', ref });
  assert.ok(r.error, 'the reference was one of the page that left');
  assert.equal(await chrome.main(tab, 'localStorage.n ?? null'), null, 'nothing was clicked on it');
  await chrome.closeTab(tab);
});

test('a wait sees drawings, rows and later words, and nothing the reader adds or that is gone', async () => {
  const tab = await open('words', { active: true });
  const fires = async (words, ms = 700) => { const { watch } = await chrome.op('watch.start', { id: tab, until: { text: words } }); const { fired } = await chrome.op('watch.wait', { watch, timeoutMs: ms }); await chrome.op('watch.stop', { watch }); return Boolean(fired); };
  const text = await read(chrome, tab);
  for (const words of ['Paid today', 'Payment confirmed', 'Will be removed']) { assert.ok(await fires(words), words); assert.ok(text.replace(/\s+/g, ' ').includes(words), `${words} in:\n${text}`); }
  assert.equal(await fires('button'), false);
  await chrome.main(tab, "void s.shadowRoot.replaceChildren()");
  assert.equal(await fires('Will be removed'), false);
  await chrome.main(tab, "void document.body.append(...Array.from({ length: 5000 }, (_, i) => Object.assign(document.createElement('p'), { textContent: `Row ${i}` })))");
  assert.equal(await fires('Arrived at last', 300), false);
  setTimeout(() => chrome.main(tab, "void (late.textContent = 'Arrived at last')"), 200);
  const began = Date.now();
  assert.equal(await fires('Arrived at last', 5000), true);
  assert.ok(Date.now() - began < 2500, `${Date.now() - began} ms`);
  await chrome.closeTab(tab);
});

test('a step in a frame waits while that frame loads again', async () => {
  const tab = await open('holder', { active: true });
  await chrome.main(tab, "localStorage.removeItem('hit')");
  const ref = await refOf(chrome, tab, 'Count');
  assert.match(ref, /^f\d+e/);
  await chrome.main(tab, 'void f.contentWindow.location.reload()');
  await sleep(300);
  const r = await chrome.op('page.act', { id: tab, action: 'click', ref });
  assert.ok(r.error, JSON.stringify(r));
  assert.equal(await chrome.main(tab, 'localStorage.hit ?? null'), null, 'nothing was clicked on the page that left');
  await click(tab, await refOf(chrome, tab, 'Count'));
  assert.equal(await chrome.main(tab, 'localStorage.hit'), '1');
  await chrome.closeTab(tab);
});

test('a link that opens in the same named tab each time is asked for once each time', async () => {
  const tab = await open('named', { active: true });
  const ref = await refOf(chrome, tab, 'Open report');
  const first = await click(tab, ref);
  assert.equal(first.effect.openedTabs?.length, 1, JSON.stringify(first.effect));
  assert.equal(reports, 1);
  const again = await click(tab, ref);
  await sleep(500);
  assert.equal(reports, 2);
  assert.equal(again.effect.openedTabs, undefined);
  const { id } = first.effect.openedTabs[0];
  assert.match(JSON.stringify(again.effect.changes), new RegExp(`Its link opened in t${id}, a tab that was there already`));
  await chrome.closeTab(id); await chrome.closeTab(tab);
});

test('a wait and the reader agree word for word on parts that are hidden, slotted or side by side', async () => {
  const tab = await open('words', { active: true });
  const fires = async until => { const { watch } = await chrome.op('watch.start', { id: tab, until }); const { fired } = await chrome.op('watch.wait', { watch, timeoutMs: 300 }); await chrome.op('watch.stop', { watch }); return Boolean(fired); };
  await chrome.main(tab, `void (document.body.innerHTML = '<div>Payment <span style="opacity:0">confirmed</span></div><div id=h></div><div id=k><b>slotted</b></div><p><span style="display:block">Order</span><span style="display:block">shipped</span></p><p>half<b>way</b></p>', h.attachShadow({ mode: 'open' }).innerHTML = 'Hello shadow <b>world</b>', k.attachShadow({ mode: 'open' }).innerHTML = 'before <slot></slot> after')`);
  for (const [words, there] of [['Payment', true], ['Payment confirmed', false], ['Hello shadow', true], ['Hello shadow world', true], ['before slotted after', true], ['Order shipped', true], ['Ordershipped', false], ['halfway', true]]) {
    assert.equal(await fires({ text: words }), there, words);
    assert.equal(await fires({ textGone: words }), !there, `${words} gone`);
    assert.equal((await read(chrome, tab, { mode: 'text' })).replace(/\s+/g, ' ').includes(words), there, `${words} read`);
  }
  await chrome.closeTab(tab);
});

test('a step takes no longer because something else on the page never finishes loading', async () => {
  const tab = await open('holder', { active: true });
  await chrome.js(`await chrome.tabs.update(${tab}, { url: '${site.url}/stuck.html' })`);
  await sleep(1500);
  assert.equal(await chrome.js(`return (await chrome.tabs.get(${tab})).status`), 'loading');
  const began = Date.now();
  await click(tab, await refOf(chrome, tab, 'Count'));
  await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Name'), value: 'Ada' });
  assert.ok(Date.now() - began < 9000, `${Date.now() - began} ms`);
  assert.equal(await chrome.main(tab, 'n.textContent'), '1');
  await chrome.closeTab(tab);
});

test('Enter in a field presses the form\'s submit button, and a key on a made-up button is only a key', async () => {
  const tab = await open('enter', { active: true });
  const enter = async (words, key = 'Enter') => act(tab, { action: 'press', ref: await refOf(chrome, tab, words), key });
  await enter('Search');
  assert.deepEqual([await chrome.main(tab, 'n.textContent'), sent], ['1', 0], 'its own code ran, and nothing was sent');
  await enter('Outside');
  assert.equal(await chrome.main(tab, 'n.textContent'), '11', 'also for a button beside the form');
  for (const key of ['Enter', ' ']) await enter('Send', key === ' ' ? 'Space' : key);
  assert.equal(await chrome.main(tab, 'd.dataset.n'), '2', 'once for each key');
  await enter('Alone');
  await sleep(500);
  assert.equal(sent, 1, 'a form without a button is sent');
  await chrome.closeTab(tab);
});

test('a page that writes itself anew can be worked in, and its presses are heard', async () => {
  const tab = await open('anew', { active: true });
  await click(tab, await refOf(chrome, tab, 'Write'));
  const count = await refOf(chrome, tab, 'Count');
  for (let i = 0; i < 2; i++) assert.equal((await click(tab, count)).error, undefined);
  assert.equal((await act(tab, { action: 'fill', ref: await refOf(chrome, tab, 'Name'), value: 'Ada' })).error, undefined);
  assert.deepEqual(await chrome.main(tab, "[n.textContent, document.querySelector('input').value]"), ['2', 'Ada']);
  const listens = () => chrome.js(`return (await chrome.scripting.executeScript({ target: { tabId: ${tab} }, func: () => globalThis.__ebuEar.listens() }))[0].result`);
  assert.equal(await listens(), true);
  await chrome.main(tab, "void (document.open(), document.write('<p>again</p>'), document.close())");
  assert.equal(await listens(), false, 'and it is known when nobody listens');
  await chrome.closeTab(tab);
});

test('a control that only changed its words is not called gone', async () => {
  const tab = await open('enter', { active: true });
  await chrome.main(tab, "void (d.textContent = 'Uploading 10%')");
  const ref = await refOf(chrome, tab, 'Uploading 10%');
  const wait = async () => { const { watch } = await chrome.op('watch.start', { id: tab, until: { refGone: ref } }); return chrome.op('watch.wait', { watch, timeoutMs: 1500 }); };
  await chrome.main(tab, "void (d.textContent = 'Uploading 40%')");
  assert.match((await wait()).what, /is not gone: the page now shows button "Uploading 40%" there, as \[e\d+\]/);
  await chrome.main(tab, 'void d.remove()');
  assert.match((await wait()).what, /is gone$/);
  await chrome.closeTab(tab);
});

test('a step that loads another frame of the page waits for it and says so, whatever else is stuck there', async () => {
  const tab = await open('holder', { active: true });
  await chrome.js(`await chrome.tabs.update(${tab}, { url: '${site.url}/frames.html' })`);
  await sleep(1500);
  for (const [words, part, said, most] of [['Quick part', 'quick', /Its link opened in a frame of this page/, 3000], ['Slow part', 'slow', /Its link opened in a frame of this page/, 5000], ['By script', 'script', /A frame of this page loaded again/, 5000], ['Post here', 'posted', null, 5000]]) {
    const ref = await refOf(chrome, tab, words), began = Date.now();
    const { effect } = await click(tab, ref);
    const took = Date.now() - began;
    assert.match(await read(chrome, tab), new RegExp(`This is the ${part} part`), `${words}: read right after`);
    if (said) assert.match(JSON.stringify(effect.changes ?? []), said, JSON.stringify(effect));
    assert.ok(took < most, `${words} took ${took} ms`);
  }
  await chrome.closeTab(tab);
});
