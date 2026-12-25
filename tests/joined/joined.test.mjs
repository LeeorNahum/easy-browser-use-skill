// The program, its desktop helper and the real extension together, on a disposable Chrome on this desktop. What the fakes
// elsewhere only play is real here: a page drawn out of sight, presses a page takes as a person's, Chrome's own dialogs,
// and what is left on the desktop when a part dies in the middle.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { createInterface } from 'node:readline';
import { servePages, sleep } from '../extension/chrome.mjs';
import { Client, text } from '../program/fakes.mjs';
import { startLab } from './lab.mjs';

const GRACE = 5000; // instead of five minutes
const IDLE = 25000; // instead of an hour
let lab, pages, client, desk, own, was, focused;
const answers = [];

const PAGE = `<!doctype html><title>joined</title><style>body{margin:8px}button{display:block;margin:6px}</style>
<p id=out>start</p><p id=clock></p>
<button id=trusted>Trusted only</button>
<button id=pick>Attach from disk</button>
<button id=save>Export table</button>
<button id=file>Get the archive</button>
<button id=pop>Open popup</button>
<button id=menu>Sort by</button>
<button id=note>Turn on notifications</button>
<button id=mic>Use microphone</button>
<button id=geo>Use my location</button>
<button id=field>Choose a photo</button>
<div style="height:3000px"></div>
<script>
const say = t => { out.textContent = t; };
let frames = 0; (function draw() { frames++; clock.textContent = 'frames ' + (frames > 5 ? 'run' : 'wait'); requestAnimationFrame(draw); })();
trusted.onclick = e => say(e.isTrusted && navigator.userActivation.isActive ? 'taken as a person' : 'refused');
pick.onclick = async e => { if (!e.isTrusted) return; const [f] = await showOpenFilePicker(); const x = await f.getFile(); say('attached ' + x.name + ' ' + x.size); };
save.onclick = e => { if (!e.isTrusted) return; const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['a,b\\n1,2\\n'])); a.download = 'table.csv'; a.click(); };
file.onclick = e => { if (e.isTrusted) location.href = '/archive.bin'; };
menu.onclick = () => requestAnimationFrame(() => { const m = document.createElement('div'); m.setAttribute('role', 'menu'); m.innerHTML = '<div role=menuitem tabindex=0>Newest first</div>'; m.style = 'opacity:0;transition:opacity .15s'; menu.after(m); requestAnimationFrame(() => { m.style.opacity = 1; }); });
field.onclick = e => { if (!e.isTrusted) return say('refused, click yourself'); const f = document.createElement('input'); f.type = 'file'; f.onchange = () => say('got ' + f.files[0].name + ' ' + f.files[0].size); f.click(); };
mic.onclick = () => navigator.mediaDevices.getUserMedia({ audio: true }).then(() => say('microphone given'), e => say('microphone ' + e.name));
geo.onclick = () => navigator.geolocation.getCurrentPosition(() => say('location given'), e => say('location answered ' + e.code));
note.onclick = async () => say('notifications ' + await Notification.requestPermission());
let keys = 0, held = 0, unattended = 0; addEventListener('keydown', e => { if (e.key === 'F24') { keys++; held += e.ctrlKey; unattended += !document.hasFocus(); } });
pop.onclick = () => window.open('/other', '_blank');
</script>`;

const LOGIN = `<!doctype html><title>Sign in</title><form><label>Email <input id=u type=email autocomplete=username></label><label>Password <input id=p type=password autocomplete=current-password></label></form><p id=out></p><p id=log></p>
<script>let keys = 0; const fills = [], pressed = []; const show = () => { log.textContent = 'filled ' + fills.join(', ') + ' and keys [' + pressed + ']'; };
addEventListener('keydown', e => { keys += e.key === 'F24'; if (e.key) pressed.push(e.key); show(); }); addEventListener('input', e => { out.textContent = u.value + ' with ' + p.value.length; fills.push(e.target === u ? u.value : p.value.length); show(); });</script>`;

// Stops answering for a while, before the user's window is without the front or right as the field is pressed
const BUSY = LOGIN.replace('</script>', "const stop = ms => { for (const end = Date.now() + ms; Date.now() < end;); }; addEventListener('mousedown', () => { if (location.hash === '#press') stop(6000); if (location.hash === '#list') setTimeout(stop, 700, 6000); }); addEventListener('focusin', () => { if (location.hash === '#focus') { fetch('/focused'); const end = Date.now() + 5000; (function slow() { stop(700); if (Date.now() < end) setTimeout(slow); })(); } }, { once: true });</script>");
const ASKS = `<!doctype html><title>asks</title><button onclick="out.textContent = 'written'">Write</button><p id=out></p>
<script>addEventListener('beforeunload', e => { e.preventDefault(); e.returnValue = 'x'; });</script>`;

before(async () => {
  // EBU_LAB_SCALE=1.5 plays a display with another scale
  // plain.test is this computer under a name of its own, so its pages are plain http as on a router or an old site
  const chrome = { args: ['--host-resolver-rules=MAP plain.test 127.0.0.1', ...(process.env.EBU_LAB_SCALE ? [`--force-device-scale-factor=${process.env.EBU_LAB_SCALE}`] : [])] };
  lab = await startLab({ env: { EBU_GRACE_MS: String(GRACE), EBU_TAB_IDLE_MS: String(IDLE), EBU_FAST: '1' }, chrome });
  pages = await servePages([], {
    '/page': PAGE,
    '/framed': '<!doctype html><title>framed</title><p>Above</p><iframe src="/page" width=420 height=300></iframe>',
    '/login': LOGIN,
    '/busy-login': BUSY,
    '/focused': (req, res) => { focused?.(); res.end(); },
    '/framed-busy': '<!doctype html><title>framed</title><p>Above</p><iframe src="/busy-login#press" width=420 height=200></iframe>',
    '/asks': ASKS,
    '/framed-login': '<!doctype html><title>framed</title><p>Above</p><iframe src="/login" width=420 height=200></iframe>',
    '/other': '<!doctype html><title>other</title>Another page',
    '/archive.bin': (req, res) => { res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="archive.bin"' }); res.end('0123456789'); },
  });
  desk = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(import.meta.dirname, 'windows.ps1')], { windowsHide: true });
  createInterface({ input: desk.stdout }).on('line', line => answers.shift()?.(JSON.parse(line)));
  client = new Client(lab.env, lab.exe);
  await client.init();
  for (let i = 0; i < 100; i++, await sleep(200)) { const s = (await client.call('status')).structuredContent; if (s.extension.connected && s.helper.running) break; }
  // Chrome's first window can take the front as it opens
  own = (await ask('list')).find(w => !/^Easy Browser Use/.test(w.title)); // the one that stands for the user's
  for (await ask('front'); (await sleep(700), await ask('front')).length;);
  await ask('solid');
  was = (await tell('now')).id;
  // Two saved logins for the page that asks for one
  const page = await lab.browser.link.send('Target.createTarget', { url: 'chrome://password-manager/passwords', background: true });
  const session = await lab.browser.link.attach(page.targetId);
  await sleep(1500);
  for (const user of ['ada@example.com', 'grace@example.com']) await lab.browser.link.eval(session, `chrome.passwordsPrivate.addPassword({ url: '${pages.url}/login', username: '${user}', password: 'pw-${user}', note: '', useAccountStore: false }).then(() => 1)`);
  await lab.browser.link.send('Target.closeTarget', { targetId: page.targetId });
});
// The user is in their own Chrome window, the hardest place for it: Chrome has one window at a time that it takes for active
beforeEach(async t => {
  if (!(await tell(`raise ${own.id}`))) t.diagnostic('another program has the front, not the user\'s Chrome');
  await ask('solid'); await ask('front');
});
after(async () => {
  if (was) await tell(`raise ${was}`);
  client?.kill();
  pages?.close();
  desk?.kill();
  await lab?.stop();
});

const tell = line => new Promise(done => { answers.push(done); desk.stdin.write(`${line}\n`); });
const ask = what => tell(`${what} ${lab.browser.pid}`);
// What of Chrome is in another state than it was: a window still drawn out of sight on top, or closed to input
const changed = async () => (await ask('list')).filter(w => w.visible && w.id !== own?.id && (w.clear || w.top || !w.enabled));
const settled = async () => {
  let held;
  await until('every page to be let go', 12000, async () => { held = [await changed(), records().map(n => { try { return readFileSync(join(lab.state, n), 'utf8').replace(/\s+/g, ' '); } catch (error) { return `${n} ${error.code}`; } })]; return !held[0].length && !held[1].length; })
    .catch(error => { throw Error(`${error.message}: ${JSON.stringify(held)}`); });
};
// Nothing of Chrome reached the screen or kept the front, since the last question. Windows can count a window as shown for some
// milliseconds before it is transparent, in which Chrome has painted nothing yet, so the screen itself is looked at.
async function unseen(t) {
  // Chrome tells of a finished download for some seconds in the window that was active last, which is the user's
  const [solid, front] = [(await ask('solid')).filter(w => w.id !== own?.id && !/^Recent download history/.test(w.title)), await ask('front')];
  t?.diagnostic(`seen ${JSON.stringify(solid.map(w => [w.title, w.ms, w.painted]))}, in front ${JSON.stringify(front.map(w => [w.title, w.ms]))}`);
  assert.deepEqual(solid.filter(w => w.painted || w.ms > 100), [], 'no window could be seen');
  // Chrome gives the front to the window it raises, and takes 30 to 70 ms to let go of it again, more on a busy computer
  assert.deepEqual(front.filter(w => w.ms > 200 && w.id !== own?.id), [], 'none kept the front');
}
async function until(what, ms, check) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await check(); if (v) return v; }
  assert.fail(`timed out waiting for ${what}`);
}
async function open() {
  const r = await client.call('open_tab', { url: `${pages.url}/page` });
  assert.ok(!r.isError, text(r));
  return r.structuredContent.tab;
}
async function refOf(tab, words) {
  const r = await client.call('find', { tab, query: words });
  const m = r.structuredContent.matches.find(x => x.ref);
  assert.ok(m, `${words}: ${text(r)}`);
  return m.ref;
}
const helperPid = async () => (await client.call('status')).structuredContent.helper.pid;
const serverPid = () => JSON.parse(readFileSync(join(lab.state, 'server.json'), 'utf8')).pid;
const records = () => readdirSync(lab.state).filter(n => n.startsWith('window-'));

test('a background tab is captured, and nothing is left on the desktop or came to the front', async () => {
  const tab = await open();
  const r = await client.call('screenshot', { tab });
  assert.ok(!r.isError, text(r));
  assert.ok(r.structuredContent.bytes > 1000);
  await settled();
  const listed = (await client.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs);
  assert.equal(listed.find(t => t.tab === tab)?.owner, 'yours', 'the tab is still listed while it waits in the agents\' window');
  await unseen();
  await client.call('close_tab', { tab });
});

test('a real click is taken as a person\'s, from a background tab and again from the agents\' window, without the mouse or the front', async () => {
  const tab = await open();
  const ref = await refOf(tab, 'Trusted only');
  assert.match(text(await client.call('click', { tab, ref })), /refused/);
  for (let i = 0; i < 2; i++) {
    await client.call('run_script', { tab, code: "document.getElementById('out').textContent = 'start'" });
    const r = await client.call('click', { tab, ref, real: true });
    assert.ok(!r.isError, text(r));
    assert.match(text(r), /taken as a person/);
  }
  await unseen();
  await client.call('close_tab', { tab });
});

test('with the user typing in another window of the same Chrome, a real click waits until they pause, and none of their keys reaches the agent\'s page', async t => {
  // The user's own window with a page that counts the keys it gets
  const theirs = (await client.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs).find(x => x.owner === 'user').tab;
  await client.call('navigate', { tab: theirs, url: `${pages.url}/page` });
  const tab = await open();
  const ref = await refOf(tab, 'Trusted only');
  const keysAt = async at => Number((await client.call('run_script', { tab: at, code: 'keys' })).structuredContent.value);
  await client.call('click', { tab, ref, real: true }); // its page waits in the agents' window from here on
  const reset = () => client.call('run_script', { tab, code: "document.getElementById('out').textContent = 'start'" });
  await reset();
  if (!(await tell(`raise ${own.id}`))) return t.skip('another program kept the front');
  await client.call('click', { tab: theirs, ref: await refOf(theirs, 'Trusted only'), real: true }); // the caret goes to their page
  await ask('front');
  // They type for four seconds, and a click is asked for one second in
  const typing = tell(`keys ${own.id} 4000`);
  await sleep(1000);
  const began = Date.now();
  const r = await client.call('click', { tab, ref, real: true });
  const took = Date.now() - began;
  const sent = await typing;
  assert.match(text(r), /taken as a person/);
  assert.ok(took > 3200, `the click waited for the pause, ${took} ms`);
  const stays = await ask('front');
  t.diagnostic(`the front left the user's window for ${JSON.stringify(stays.filter(s => s.id !== own.id).map(s => s.ms))} ms, after they paused`);
  assert.equal(stays.at(-1)?.id, own.id, 'their window has the front');
  assert.deepEqual([await keysAt(tab), await keysAt(theirs)], [0, sent], 'every key reached their page');
  // For somebody who never pauses nothing is pressed, and the result says so
  await reset();
  if (!(await tell(`raise ${own.id}`))) return t.diagnostic('another program took the front, so typing without a pause was not tried');
  await ask('front');
  const nonstop = tell(`keys ${own.id} 32000`);
  await sleep(300);
  const busy = await client.call('click', { tab, ref, real: true });
  const all = await nonstop;
  if (all < 450) return t.diagnostic(`another program took the front, so only ${all} keys went out, and typing without a pause was not tried`);
  assert.ok(busy.isError && text(busy).startsWith('USER_BUSY'), text(busy));
  t.diagnostic(`typing without a pause: ${all} keys, the front was away ${JSON.stringify((await ask('front')).filter(s => s.id !== own.id).map(s => s.ms))} ms`);
  assert.deepEqual([await keysAt(tab), /start/.test(text(await client.call('read_page', { tab })))], [0, true], 'no key and no click reached the agent\'s page');
  await client.call('close_tab', { tab });
});

test('upload finds the way through Chrome\'s Open dialog by itself, out of sight', async t => {
  const tab = await open();
  const file = join(lab.root, 'to attach.txt');
  writeFileSync(file, 'twelve bytes');
  const r = await client.call('upload', { tab, ref: await refOf(tab, 'Attach from disk'), paths: [file] });
  assert.ok(!r.isError, text(r));
  assert.deepEqual([r.structuredContent.how, r.structuredContent.confirmed, r.structuredContent.shown], ['open_dialog', true, ['to attach.txt']]);
  await until('the page to take it', 5000, async () => /attached to attach\.txt 12/.test(text(await client.call('read_page', { tab }))));
  // A file field that is not on the page, opened only for a person
  const field = await client.call('upload', { tab, ref: await refOf(tab, 'Choose a photo'), paths: [file] });
  assert.ok(!field.isError && field.structuredContent.confirmed, text(field));
  assert.match(text(await client.call('read_page', { tab })), /got to attach\.txt 12/);
  // The two steps apart: the dialog a click opened waits for its answer
  const opened = await client.call('click', { tab, ref: await refOf(tab, 'Choose a photo'), real: true });
  assert.match(text(opened), /Open dialog|asked for a file/);
  await sleep(4000);
  const other = join(lab.root, 'another one.txt'); // the page names the first already, so that would be no sign of anything
  writeFileSync(other, 'twelve bytes');
  const answered = await client.call('upload', { tab, paths: [other] });
  assert.ok(!answered.isError && answered.structuredContent.confirmed, text(answered));
  await unseen(t);
  await client.call('close_tab', { tab });
});

test('download finds the way for buttons that build a file or start one only for a person', async () => {
  const tab = await open();
  const folder = join(lab.root, 'out');
  const table = await client.call('download', { tab, ref: await refOf(tab, 'Export table'), folder });
  assert.ok(!table.isError, text(table));
  assert.equal(readFileSync(join(folder, 'table.csv'), 'utf8'), 'a,b\n1,2\n');
  const archive = await client.call('download', { tab, ref: await refOf(tab, 'Get the archive'), folder });
  assert.ok(!archive.isError, text(archive));
  assert.equal(readFileSync(join(folder, 'archive.bin'), 'utf8'), '0123456789');
  await client.call('close_tab', { tab });
});

test('a page on plain http is read, clicked for real, given a file through Chrome\'s dialog, and downloaded from', async () => {
  const tab = (await client.call('open_tab', { url: `${pages.url.replace('127.0.0.1', 'plain.test')}/page` })).structuredContent.tab;
  assert.equal((await client.call('run_script', { tab, code: 'isSecureContext' })).structuredContent.value, false);
  assert.match(text(await client.call('read_page', { tab })), /button "Trusted only"/);
  assert.match(text(await client.call('click', { tab, ref: await refOf(tab, 'Trusted only'), real: true })), /taken as a person/);
  const file = join(lab.root, 'for the router.txt');
  writeFileSync(file, 'twelve bytes');
  const given = await client.call('upload', { tab, ref: await refOf(tab, 'Choose a photo'), paths: [file] });
  assert.ok(!given.isError && given.structuredContent.confirmed, text(given));
  assert.match(text(await client.call('read_page', { tab })), /got for the router\.txt 12/);
  // Chrome keeps what a button there downloads until the user agrees. With the address it is saved.
  const held = await client.call('download', { tab, ref: await refOf(tab, 'Get the archive') });
  assert.match(text(held), /^DOWNLOAD_HELD: .*It has all of .*archive\.bin\. Tell the user/);
  const folder = join(lab.root, 'from plain http');
  const saved = await client.call('download', { tab, url: `${pages.url.replace('127.0.0.1', 'plain.test')}/archive.bin`, folder });
  assert.ok(!saved.isError, text(saved));
  assert.equal(readFileSync(join(folder, 'archive.bin'), 'utf8'), '0123456789');
  await client.call('close_tab', { tab });
});

test('a menu that finishes opening in a frame is there right after the click that opens it', async () => {
  const tab = await open();
  const r = await client.call('click', { tab, ref: await refOf(tab, 'Sort by') });
  assert.match(text(r), /Newest first/);
  assert.ok(await refOf(tab, 'Newest first'));
  await client.call('close_tab', { tab });
});

test('a popup an agent\'s click opens is that agent\'s', async () => {
  const tab = await open();
  const r = await client.call('click', { tab, ref: await refOf(tab, 'Open popup') });
  const opened = r.structuredContent.effect.openedTabs?.[0]?.id;
  assert.ok(opened, text(r));
  const listed = (await client.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs);
  assert.equal(listed.find(t => t.tab === `t${opened}`)?.owner, 'yours');
  for (const t of [tab, `t${opened}`]) await client.call('close_tab', { tab: t });
});

test('tabs in the agents\' hidden window are listed, and close with their session and when nothing uses them, and the window goes with the last one', async () => {
  const other = new Client(lab.env, lab.exe);
  await other.init();
  const tabs = [];
  for (let i = 0; i < 3; i++) {
    const r = await other.call('open_tab', { url: `${pages.url}/page` });
    tabs.push(r.structuredContent.tab);
    await other.call('screenshot', { tab: tabs.at(-1) });
  }
  const hidden = async () => (await ask('list')).filter(w => w.id !== own.id).length;
  const listed = async () => (await client.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs);
  assert.ok(await hidden() >= 1);
  const seen = await listed();
  for (const tab of tabs) assert.equal(seen.find(t => t.tab === tab)?.owner, 'agent', `${tab} is listed`);
  await client.call('show_tab', { tab: tabs[0] }).then(r => assert.ok(r.isError, 'not another agent\'s to show'));
  assert.ok(!(await other.call('show_tab', { tab: tabs[0] })).isError);
  other.kill();
  await until('the ended session\'s tabs to close', 40000 + GRACE, async () => { const now = await listed(); return tabs.slice(1).every(tab => !now.some(t => t.tab === tab)); });
  assert.equal((await listed()).find(t => t.tab === tabs[0])?.owner, 'user', 'the shown one stays, in the user\'s window');
  await until('the hidden window to go', 10000, async () => await hidden() === 0);
  await client.call('close_tab', { tab: tabs[0], user_tab: true });
  // And one nothing uses, in a session that goes on
  const idle = await open();
  await client.call('screenshot', { tab: idle });
  assert.ok(await hidden() >= 1);
  await until('the unused tab to close', IDLE + 70000, async () => !(await listed()).some(t => t.tab === idle));
  await until('the hidden window to go', 10000, async () => await hidden() === 0);
});

test('permission prompts wait in the hidden window until they are answered, each kind takes the answer, and the page hears it', async t => {
  const tab = await open();
  await unseen();
  for (const [control, asks, choice, heard] of [
    ['Turn on notifications', /notifications/i, 'Allow', /notifications granted/],
    // These two give one-time choices and take no press but the mouse's. What the page gets also depends on the computer.
    ['Use microphone', /microphone/i, 'Allow this time', /microphone (given|\w+)/],
    ['Use my location', /location/i, 'Allow this time', /location (given|answered)/],
  ]) {
    let said = text(await client.call('click', { tab, ref: await refOf(tab, control) }));
    // Chrome can take seconds to ask, and the next look at the page tells of it
    for (let i = 0; i < 16 && !/Chrome prompt \| .*wants to/.test(said); i++, await sleep(500)) said = text(await client.call('read_page', { tab }));
    assert.match(said, /Chrome prompt \| .*wants to/, control);
    await sleep(4000); // an agent takes its time
    const { prompts } = (await client.call('browser_prompts', { action: 'list' })).structuredContent;
    const prompt = prompts.find(p => asks.test(p.text));
    assert.ok(prompt, `${control}: ${JSON.stringify(prompts)}`);
    // The user is in another program for the ones that take the front as they are pressed
    const elsewhere = choice !== 'Allow' && await tell(`raise ${await tell('other')}`) && await tell('other');
    // Meanwhile some program says that a window of its has the front, which is gone at once
    if (elsewhere) await tell('passing');
    else if (choice !== 'Allow') t.diagnostic(`${control}: the other window did not take the front, so giving it back was not tried`);
    const pressed = await client.call('browser_prompts', { action: 'press', id: prompt.id, button: choice });
    if (elsewhere && !(await theirsAgain(elsewhere))) t.diagnostic(`${control}: some other program took the front meanwhile, so whether that window had it back is not known`);
    assert.ok(!pressed.isError && pressed.structuredContent.closed, `${control}: ${text(pressed)} ${JSON.stringify((await client.call('browser_prompts', { action: 'list' })).structuredContent.prompts)}`);
    await until('the page to hear', 8000, async () => heard.test(text(await client.call('read_page', { tab }))));
  }
  // Chrome may add that the computer's own switch is off, which nobody has to answer
  for (const p of (await client.call('browser_prompts', { action: 'list' })).structuredContent.prompts) await client.call('browser_prompts', { action: 'press', id: p.id, button: 'Close' });
  await settled();
  await unseen(t);
  await client.call('close_tab', { tab });
});

// The front is where it was, and true. With a program that has nothing to do with this and took it in the meantime, false.
async function theirsAgain(front) {
  const ours = [lab.browser.pid, await helperPid()];
  let now;
  const began = Date.now();
  while (now = await tell('now'), now.id !== front && ours.includes(now.pid) && Date.now() - began < 5000) await sleep(20);
  const took = Date.now() - began, whose = now.id === own.id ? 'the user\'s Chrome' : JSON.stringify({ ...now, title: (await ask('list')).find(w => w.id === now.id)?.title });
  assert.ok(took < 500, `the front was theirs again after ${took} ms, and is with ${whose}`);
  return now.id === front;
}
async function signIn(at, inTheMiddle) {
  const tab = (await client.call('open_tab', { url: `${pages.url}/${at}` })).structuredContent.tab;
  const ref = await refOf(tab, 'Email');
  const listed = await client.call('sign_in_with_saved_login', { tab, ref });
  assert.ok(!listed.isError, text(listed));
  assert.deepEqual(listed.structuredContent.accounts, ['ada@example.com', 'grace@example.com'], text(listed));
  if (inTheMiddle) await tell(`raise ${own.id}`);
  const during = inTheMiddle && tell(inTheMiddle);
  const signed = await client.call('sign_in_with_saved_login', { tab, ref, account: 'grace@example.com' });
  return { tab, ref, signed, during: await during };
}
// Another program can take the front just then, and there is no such moment. It is tried again.
async function signInWith(what) {
  for (let i = 0; ; i++) {
    const r = await signIn('login', what);
    if (r.during !== null || i === 3) return r;
    await client.call('close_tab', { tab: r.tab });
  }
}
// What the page heard: each value a field was given, in order, and every key. Chrome itself fills one login as the page loads, which here
// is ada's, and sends nameless key events with every fill.
const onceAndNoKey = async (t, tab) => {
  const heard = /filled .* and keys \[.*\]/.exec(text(await client.call('read_page', { tab })))?.[0];
  t.diagnostic(`the page: ${heard}`);
  assert.match(heard ?? '', /^filled (ada@example\.com, 18, )?grace@example\.com, 20 and keys \[\]$/);
};
const signedIn = async tab => /grace@example\.com with 20/.test(text(await client.call('read_page', { tab })));

for (const where of ['the user\'s own Chrome', 'another program']) {
  test(`a saved login is listed and filled out of sight, on a page and in a frame, with ${where} in front`, async t => {
    if (where === 'another program' && !(await tell(`raise ${await tell('other')}`))) return t.skip('the other window did not take the front');
    const front = (await tell('now')).id;
    await ask('solid'); await ask('front');
    for (const at of ['login', 'framed-login']) {
      const { tab, signed } = await signIn(at);
      assert.ok(!signed.isError, text(signed));
      assert.ok(await signedIn(tab));
      await onceAndNoKey(t, tab);
      await theirsAgain(front);
      await client.call('close_tab', { tab });
    }
    await unseen(t);
  });
}

test('a key the user presses in the middle of a saved login reaches their page and no other, alone or with Control, and the login goes through after it', async t => {
  const theirs = (await client.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs).find(x => x.owner === 'user').tab;
  await client.call('navigate', { tab: theirs, url: `${pages.url}/page` });
  await client.call('click', { tab: theirs, ref: await refOf(theirs, 'Trusted only'), real: true }); // the caret goes to their page
  const value = async (tab, code) => (await client.call('run_script', { tab, code })).structuredContent.value;
  const helper = await helperPid();
  for (const [how, expected] of [['', [1, 0]], [' ctrl', [2, 1]]]) {
    const { tab, signed, during } = await signInWith(`key ${helper} ${own.id} 150${how}`);
    t.diagnostic(`the front was back after ${during} ms`);
    assert.ok(during !== null && during >= 0 && during < 100, `the front went back at once: ${during}`);
    assert.ok(!signed.isError, text(signed));
    assert.ok(await signedIn(tab));
    assert.deepEqual([await value(theirs, 'keys'), await value(theirs, 'held')], expected, 'their page got it');
    assert.equal(await value(tab, 'keys'), 0, 'the agent\'s page got nothing');
    await theirsAgain(own.id);
    await client.call('close_tab', { tab });
  }
  await unseen(t);
});

test('keys around the end of a saved login reach the user\'s page and no other, and one pressed as they go to another program reaches nobody else', async t => {
  const theirs = (await client.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs).find(x => x.owner === 'user').tab;
  await client.call('navigate', { tab: theirs, url: `${pages.url}/page` });
  await client.call('click', { tab: theirs, ref: await refOf(theirs, 'Trusted only'), real: true });
  const value = async (tab, code) => (await client.call('run_script', { tab, code })).structuredContent.value;
  const helper = await helperPid();
  // How long the program's window stands is seen first, and then a key comes from shortly before its end to shortly after
  // A tab for three keys, since Chrome keeps a list open that is asked for again and again
  let tab, ref, agents = 0;
  const fresh = async () => {
    if (tab) { agents += await value(tab, 'keys'); await client.call('close_tab', { tab }); }
    tab = (await client.call('open_tab', { url: `${pages.url}/login` })).structuredContent.tab;
    ref = await refOf(tab, 'Email');
    await client.call('sign_in_with_saved_login', { tab, ref });
    await sleep(800); await tell(`raise ${own.id}`);
  };
  await fresh();
  await tell(`front ${helper}`);
  await client.call('sign_in_with_saved_login', { tab, ref });
  const stood = Math.max(...(await tell(`front ${helper}`)).map(s => s.ms), 0);
  let pressed = 0;
  for (const [i, early] of [40, 25, 15, 10, 5, 0, -10].entries()) {
    if (i % 3 === 0) await fresh();
    await sleep(800);
    await tell(`raise ${own.id}`);
    const key = tell(`key ${helper} ${own.id} ${Math.max(20, Math.round((stood || 400) - early))}`);
    const listed = await client.call('sign_in_with_saved_login', { tab, ref });
    assert.ok(!listed.isError, text(listed));
    if (await key !== null) pressed++;
  }
  await sleep(300);
  t.diagnostic(`the window stood for ${stood} ms, ${pressed} keys were pressed around its end`);
  // One that falls into the very moment in which the front goes back can be lost, since Chrome's page has no focus yet
  const got = await value(theirs, 'keys');
  if (got < pressed) t.diagnostic(`${pressed - got} of them came in the moment of the change and was lost`);
  assert.ok(got <= pressed && got >= pressed - 1, `their page got ${got} of ${pressed}`);
  assert.equal(agents + await value(tab, 'keys'), 0, 'the agent\'s page got none');
  await fresh();
  await tell('other');
  await tell(`raise ${own.id}`);
  await sleep(800);
  const away = tell(`key ${helper} ${own.id} 150 away`);
  await client.call('sign_in_with_saved_login', { tab, ref });
  t.diagnostic(`another program was raised right after a key: ${await away}`);
  await sleep(300);
  assert.equal(await value(theirs, 'unattended'), 0, 'their page got no key without having the focus');
  assert.equal(await value(tab, 'keys'), 0);
  await client.call('close_tab', { tab });
});

test('with a key held down for long the front stays with the user, and the login goes through once it is let go', async t => {
  const tab = (await client.call('open_tab', { url: `${pages.url}/login` })).structuredContent.tab;
  const ref = await refOf(tab, 'Email');
  await client.call('screenshot', { tab }); // its page is drawn already, so that nothing but the login follows
  await tell(`raise ${own.id}`); await sleep(300);
  const helper = await helperPid();
  const holding = tell(`hold ${own.id} 6000 ${helper}`);
  await sleep(1200); // the hands are still for longer than it asks for
  const began = Date.now();
  const signed = await client.call('sign_in_with_saved_login', { tab, ref, account: 'grace@example.com' });
  const took = Date.now() - began;
  const away = await holding;
  if (away === null) return t.skip('another program had the front');
  assert.ok(!signed.isError, text(signed));
  assert.ok(await signedIn(tab));
  t.diagnostic(`it went through ${took} ms after it was asked for, with Shift let go after about 4800 ms. The front was away for ${away} ms while it was down`);
  assert.ok(away < 100, `the front stayed while Shift was down: away ${away} ms`);
  assert.ok(took > 4800, `nothing was done while Shift was down: ${took} ms`);
  assert.equal(await helperPid(), helper);
  await client.call('close_tab', { tab });
});

test('a helper that hangs in the middle of a saved login is ended, and the user has the front back although they pressed a key', async t => {
  const helper = await helperPid();
  const { tab, signed, during } = await signInWith(`freeze ${helper} ${own.id}`);
  if (during === null) return t.skip('another program had the front each time');
  t.diagnostic(`the front was back ${during} ms after its end, and the agent heard: ${text(signed).slice(0, 160)}`);
  assert.ok(signed.isError);
  assert.ok(during >= 0 && during < 1000, `the front went back: ${during}`);
  await theirsAgain(own.id);
  await until('the record to go', 5000, () => !existsSync(join(lab.state, 'front.json')));
  await settled();
  await client.call('close_tab', { tab });
});

test('a page or a computer that is slow never keeps the front from the user for long, and nothing is chosen after that', async t => {
  const helper = await helperPid();
  const away = async (run, where = own.id) => { await tell(`raise ${where}`); await sleep(800); await tell(`front ${helper}`); const said = await run(); return [said, (await tell(`front ${helper}`)).reduce((n, s) => n + s.ms, 0)]; };
  // It answers nothing for 6 s as the login is asked for: the front is taken only once it does, or not at all
  const tab = (await client.call('open_tab', { url: `${pages.url}/busy-login` })).structuredContent.tab;
  const field = await refOf(tab, 'Email');
  void client.call('run_script', { tab, code: 'setTimeout(() => stop(6000), 300); 1' });
  await sleep(500);
  const [first, one] = await away(() => client.call('sign_in_with_saved_login', { tab, ref: field, account: 'grace@example.com' }));
  t.diagnostic(`silent before: the front was away ${one} ms, ${text(first).slice(0, 120)}`);
  assert.ok(one < 2600, `away ${one} ms`);
  assert.ok(!first.isError || /^CHROME_SLOW/.test(text(first)), text(first));
  if (!first.isError) await onceAndNoKey(t, tab);
  await client.call('close_tab', { tab });
  // And on the press itself, on a page and in a frame
  for (const [at, where] of [['busy-login#press', own.id], ['framed-busy', own.id], ['busy-login#press', await tell('other')]]) {
    const slow = (await client.call('open_tab', { url: `${pages.url}/${at}` })).structuredContent.tab;
    const email = await refOf(slow, 'Email');
    const asked = Date.now();
    const [said, ms] = await away(() => client.call('sign_in_with_saved_login', { tab: slow, ref: email, account: 'grace@example.com' }), where);
    t.diagnostic(`silent on the press, ${at}, ${where === own.id ? 'the user\'s Chrome' : 'another program'} in front: the front was away ${ms} ms, ${text(said).slice(0, 160)}`);
    // A login that had to wait its turn can find the page answering again, and then it is the one asked for
    if (!said.isError && Date.now() - asked > 7000) { assert.ok(ms < 3500, `away ${ms} ms`); if (!(await theirsAgain(where))) t.diagnostic('another program had the front then'); assert.ok(await signedIn(slow), 'the login asked for'); await onceAndNoKey(t, slow); await client.call('close_tab', { tab: slow }); continue; }
    assert.match(text(said), /^CHROME_SLOW/);
    // Not taken at all when another program had the front by then
    assert.ok(ms === 0 || ms > 2000 && ms < 3500, `away ${ms} ms`);
    await theirsAgain(where);
    await sleep(6000); // it answers again. Chrome fills one login by itself on such a page and shows it after any press.
    assert.ok(!(await signedIn(slow)));
    await client.call('close_tab', { tab: slow });
  }
  // Silent once the list is open: what is left to do needs no answer from the page
  const last = (await client.call('open_tab', { url: `${pages.url}/busy-login#list` })).structuredContent.tab;
  const email = await refOf(last, 'Email');
  const [chosen, ms] = await away(() => client.call('sign_in_with_saved_login', { tab: last, ref: email, account: 'grace@example.com' }));
  t.diagnostic(`silent with the list open: the front was away ${ms} ms, ${text(chosen).slice(0, 120)}`);
  assert.ok(!chosen.isError, text(chosen));
  assert.ok(ms < 2600, `away ${ms} ms`);
  await until('the page to show it', 12000, () => signedIn(last));
  await onceAndNoKey(t, last);
  await client.call('close_tab', { tab: last });
  await unseen(t);
});

test('a user who goes to another program while the page is asked keeps the front there, and the login goes through', async t => {
  const helper = await helperPid();
  // The page says when the login has put the caret in its field, and from then on answers one question in 700 ms
  const tab = (await client.call('open_tab', { url: `${pages.url}/busy-login#focus` })).structuredContent.tab;
  const ref = await refOf(tab, 'Email');
  const other = await tell('other');
  await tell(`raise ${own.id}`); await sleep(1500);
  const asked = new Promise(done => { focused = done; });
  await tell(`front ${helper}`);
  const signing = client.call('sign_in_with_saved_login', { tab, ref, account: 'grace@example.com' });
  await asked;
  await sleep(1100);
  if (!(await tell(`raise ${other}`))) return t.skip('the other window did not take the front');
  const signed = await signing;
  const took = (await tell(`front ${helper}`)).map(s => s.ms);
  t.diagnostic(`the program's window had the front for ${JSON.stringify(took)} ms, ${text(signed).slice(0, 100)}`);
  assert.deepEqual(took, [], 'nothing was taken from the other program');
  assert.ok(!signed.isError, text(signed));
  await theirsAgain(other);
  assert.ok(await signedIn(tab));
  await client.call('close_tab', { tab });
});

test('the helper killed in the middle of a saved login: the user has the front back, and the next try goes through', async t => {
  const helper = await helperPid();
  const { tab, ref, signed, during } = await signInWith(`end ${helper} ${own.id}`);
  t.diagnostic(`the front was back after ${during} ms, and the agent heard: ${text(signed).slice(0, 200)}`);
  assert.ok(during !== null && during >= 0, `the front went back: ${during}`);
  await theirsAgain(own.id);
  await settled();
  if (signed.isError) assert.ok(!(await client.call('sign_in_with_saved_login', { tab, ref, account: 'grace@example.com' })).isError);
  assert.ok(await signedIn(tab));
  await client.call('close_tab', { tab });
});

test('a page that asks before it is left closes with its session and when nothing uses it, and the question is never seen', async t => {
  const hidden = async () => (await ask('list')).filter(w => w.id !== own.id).length;
  const gone = async tab => !(await client.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs).some(x => x.tab === tab);
  for (const left of (await client.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs).filter(x => x.owner === 'yours')) await client.call('close_tab', { tab: left.tab });
  await until('no agents\' window from before', 10000, async () => await hidden() === 0);
  const other = new Client(lab.env, lab.exe);
  await other.init();
  for (const [agent, why, ms] of [[other, 'the ended session\'s tab', 40000 + GRACE], [client, 'the unused tab', IDLE + 70000]]) {
    const { tab } = (await agent.call('open_tab', { url: `${pages.url}/asks` })).structuredContent;
    const ref = (await agent.call('find', { tab, query: 'Write' })).structuredContent.matches.find(m => m.ref).ref;
    assert.match(text(await agent.call('click', { tab, ref, real: true })), /written/); // Chrome asks only once a person was on the page
    assert.ok(await hidden() >= 1);
    if (agent === other) other.kill();
    await until(`${why} to close`, ms, () => gone(tab));
    await until('the hidden window to go', 10000, async () => await hidden() === 0);
    await unseen(t);
  }
});

test('a real click reaches the user\'s selected tab, a popup window and a frame', async () => {
  // Another program's window can cover the user's Chrome just then, which stops drawing the page. Nothing is pressed, and the answer says
  // to try once more.
  const click = async (tab, ref) => {
    for (let i = 0; ; i++) {
      const said = text(await client.call('click', { tab, ref, real: true }));
      if (i === 3 || !/^NOT_VISIBLE.*Try once more/.test(said)) return said;
    }
  };
  const id = await lab.browser.open(`${pages.url}/page`, { active: true });
  const theirs = `t${id}`;
  await sleep(500);
  assert.match(await click(theirs, await refOf(theirs, 'Trusted only')), /taken as a person/);
  await lab.browser.closeTab(id);
  const popup = await lab.browser.js(`return (await chrome.windows.create({ url: '${pages.url}/page', type: 'popup', focused: false, width: 500, height: 400 })).tabs[0].id`);
  await sleep(1000);
  assert.match(await click(`t${popup}`, await refOf(`t${popup}`, 'Trusted only')), /taken as a person/);
  await lab.browser.closeTab(popup);
  const framed = (await client.call('open_tab', { url: `${pages.url}/framed` })).structuredContent.tab;
  await client.call('click', { tab: framed, ref: await refOf(framed, 'Trusted only'), real: true });
  assert.match(text(await client.call('read_page', { tab: framed })), /taken as a person/);
  await client.call('close_tab', { tab: framed });
});

// ---------- a part that dies while a page is drawn out of sight ----------

async function whileDrawn(tab, run) {
  const waiting = client.call('wait_for', { tab, text: 'never shown', timeout_s: 20, on_screen: true });
  await sleep(1000); // until the wait holds the window itself, and not only the step before it
  await until('the window to be out of sight', 8000, async () => (await changed()).length >= 1 && records().length >= 1);
  await run();
  return waiting;
}

test('the helper killed while a page is drawn: the server starts another, and the window is put back', async () => {
  const tab = await open();
  const waiting = await whileDrawn(tab, async () => {
    process.kill(await helperPid());
    await until('the window to be put back', 5000, async () => (await changed()).length === 0 && records().length === 0);
  });
  void waiting;
  assert.ok(!(await client.call('screenshot', { tab })).isError, 'the next capture works');
  await client.call('close_tab', { tab });
});

test('the server and the helper killed together: whatever starts next puts the window back', async () => {
  const tab = await open();
  await whileDrawn(tab, async () => {
    const helper = await helperPid();
    spawnSync('taskkill', ['/F', '/PID', String(serverPid()), '/PID', String(helper)]);
    await until('the window to be put back', 10000, async () => (await changed()).length === 0 && records().length === 0);
  });
  await until('the tools to work again', 15000, async () => !(await client.call('screenshot', { tab })).isError);
  await client.call('close_tab', { tab });
});

test('Chrome gone while a page is drawn leaves no window and no record', async () => {
  const tab = await open();
  await whileDrawn(tab, async () => { process.kill(lab.browser.pid); });
  await until('the record to go', 90000, () => records().length === 0);
  assert.ok(existsSync(lab.exe));
});
