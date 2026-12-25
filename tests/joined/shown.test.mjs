// A tab an agent showed the user, with words in it that they typed and never sent. Nothing an agent does in it afterwards, and
// nothing that tidies up after agents, may close it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { servePages, sleep } from '../extension/chrome.mjs';
import { Client, text } from '../program/fakes.mjs';
import { startLab } from './lab.mjs';

const GRACE = 5000, IDLE = 25000; // instead of 5 and 15 minutes
const DRAFT = 'words of the user\'s';
const form = extra => `<!doctype html><title>post</title><textarea id=post aria-label="Post"></textarea><input aria-label="Note"><button>Do nothing</button><input type=file aria-label="Picture">${extra}`;
const SIGN_IN = '<form><label>Email <input type=email autocomplete=username></label><label>Password <input id=p type=password autocomplete=current-password></label></form>';

let lab, link, pages, client, picture, count = 0;
const agent = async () => { const c = new Client(lab.env, lab.exe); await c.init(); return c; };
before(async () => {
  pages = await servePages([], {
    // It hangs for 30 s at the eighth letter, and Enter would send what is in the field. The second agent's step first waits some 10 s for
    // the page to be drawn and then 5 s for the text to end, and has to be refused before the page wakes.
    '/hangs': '<!doctype html><title>hangs</title><textarea id=post aria-label="Post"></textarea><script>window.sent = []; let n = 0; post.oninput = () => { if (++n === 8) for (const end = Date.now() + 30000; Date.now() < end;); }; post.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); sent.push(post.value); post.value = ""; } };</script>',
    '/post': form(''), '/login': form(SIGN_IN), '/asks': form('<script>addEventListener("beforeunload", e => { e.preventDefault(); e.returnValue = "x"; });</script>') });
  lab = await startLab({ env: { EBU_GRACE_MS: String(GRACE), EBU_TAB_IDLE_MS: String(IDLE), EBU_FAST: '1' } });
  link = lab.browser.link;
  picture = join(lab.root, 'picture.txt');
  writeFileSync(picture, 'x');
  client = await agent();
  for (let i = 0; i < 100; i++, await sleep(200)) { const s = (await client.call('status')).structuredContent; if (s.extension.connected && s.helper.running) break; }
  const { targetId } = await link.send('Target.createTarget', { url: 'chrome://password-manager/passwords', background: true });
  const session = await link.attach(targetId);
  await sleep(1500);
  await link.eval(session, `chrome.passwordsPrivate.addPassword({ url: '${pages.url}/login', username: 'ada@example.com', password: 'pw', note: '', useAccountStore: false }).then(() => 1)`);
  await link.send('Target.closeTarget', { targetId });
});
after(async () => { client?.kill(); pages?.close(); await lab?.stop(); });

// By the page's address, which stays when Chrome gives a tab another number, and attached to only for the moment
async function at(c, run) {
  const target = (await link.send('Target.getTargets')).targetInfos.find(t => t.type === 'page' && t.url.endsWith(`c=${c}`));
  if (!target) return null;
  const session = await link.attach(target.targetId).catch(() => null);
  // One that closes while it is looked at is gone, like one that was gone before
  const gone = async error => { if ((await link.send('Target.getTargets')).targetInfos.some(t => t.targetId === target.targetId)) throw error; return null; };
  if (!session) return gone(new Error('It could not be attached to.'));
  try { return await run(session).catch(gone); } finally { await link.send('Target.detachFromTarget', { sessionId: session }).catch(() => {}); }
}
// As a person types, so Chrome counts the page as one somebody was on. They can only type in the tab that is selected, so it is.
const type = async (c, words, tab) => {
  if (tab) await lab.browser.js(`await chrome.tabs.update(${tab.slice(1)}, { active: true })`);
  return at(c, async s => {
    await link.send('Emulation.setFocusEmulationEnabled', { enabled: true }, s);
    // Chrome fills a saved login by itself as the page loads, and takes the focus along
    if (await link.eval(s, 'location.pathname') === '/login') await sleep(2500);
    for (let i = 0; i < 40 && !await link.eval(s, "document.readyState === 'complete' && (post.focus(), document.hasFocus() && document.activeElement === post)"); i++) await sleep(50);
    for (const key of words) for (const kind of ['keyDown', 'keyUp']) await link.send('Input.dispatchKeyEvent', { type: kind, key, ...(kind === 'keyDown' ? { text: key } : {}) }, s);
    return link.eval(s, 'post.value');
  });
};
const draft = c => at(c, s => link.eval(s, 'post.value'));
const ref = async (a, tab, query) => (await a.call('find', { tab, query })).structuredContent.matches.find(m => m.ref).ref;
const READ = 'document.getElementById("post").value.length';
const steps = {
  'a script that only reads': (a, tab) => a.call('run_script', { tab, code: READ }),
  'a click': async (a, tab) => a.call('click', { tab, ref: await ref(a, tab, 'Do nothing') }),
  'a real click': async (a, tab) => a.call('click', { tab, ref: await ref(a, tab, 'Do nothing'), real: true }),
  'a key': (a, tab) => a.call('press_key', { tab, key: 'Shift' }),
  'a fill': async (a, tab) => a.call('fill', { tab, fields: [{ ref: await ref(a, tab, 'Note'), value: 'hi' }] }),
  'an upload': async (a, tab) => a.call('upload', { tab, ref: await ref(a, tab, 'Picture'), paths: [picture] }),
  'a saved login': async (a, tab) => a.call('sign_in_with_saved_login', { tab, ref: await ref(a, tab, 'Email'), account: 'ada@example.com' }),
};
async function show(a, { page = 'post', forUser = false } = {}) {
  const c = `n${++count}`, url = `${pages.url}/${page}?c=${c}`;
  const opened = await a.call('open_tab', { url, ...(forUser ? { for_user: true } : {}) });
  assert.ok(!opened.isError, text(opened));
  const { tab } = opened.structuredContent;
  if (!forUser) assert.ok(!(await a.call('show_tab', { tab })).isError);
  return { c, tab, url };
}
const kept = async (all, when) => { for (const { c, what } of all) assert.ok((await draft(c))?.startsWith(DRAFT), `${what}: the tab and its words are there ${when}`); };

test('a tab shown to the user stays with what they typed, after every step of an agent, the time limit, a new server and the end of its session', async t => {
  const a = await agent(), all = [];
  const add = async (what, options, step, { late = false } = {}) => {
    const one = { what, ...await show(a, options) };
    if (!late) assert.equal(await type(one.c, DRAFT, one.tab), DRAFT);
    const said = await step(a, one.tab, one.url);
    assert.ok(!said.isError, `${what}: ${text(said)}`);
    if (late) assert.equal(await type(one.c, DRAFT, one.tab), DRAFT);
    all.push(one);
  };
  for (const [i, [what, step]] of Object.entries(steps).entries()) await add(what, { forUser: i % 2 === 1, page: what === 'a saved login' ? 'login' : 'post' }, step);
  // It loads the page anew, so the user types after it
  await add('a new address', {}, async (a, tab, url) => { const r = await a.call('navigate', { tab, url }); await sleep(1500); return r; }, { late: true });
  await add('a page that asks before it is left', { page: 'asks' }, steps['a script that only reads']);
  await add('the tab the user is in', {}, steps['a script that only reads']);
  const typing = all.at(-1);
  // One never shown closes as ever, also when its page asks
  const working = (await a.call('open_tab', { url: `${pages.url}/asks?c=w` })).structuredContent.tab;
  await type('w', DRAFT);
  assert.ok(!(await a.call('run_script', { tab: working, code: READ })).isError);
  for (const end = Date.now() + IDLE + 60000; await draft('w') != null; await type(typing.c, '.')) assert.ok(Date.now() < end, 'the tab never shown closes');
  await sleep(3000);
  await kept(all, 'after the limit');
  process.kill((await a.call('status')).structuredContent.server.pid);
  await sleep(3000);
  for (let i = 0; i < 50 && (await a.call('list_tabs')).isError; i++) await sleep(300);
  await kept(all, 'with a new server');
  assert.equal((await a.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs).filter(x => x.owner === 'shown').length, all.length);
  const other = (await a.call('open_tab', { url: `${pages.url}/post?c=x` })).structuredContent.tab;
  a.kill();
  for (const end = Date.now() + GRACE + 60000; await draft('x') != null; await sleep(300)) assert.ok(Date.now() < end, `${other}, never shown, closes with its session`);
  await sleep(1500);
  await kept(all, 'after its session');
  t.diagnostic(`${all.length} tabs kept: ${all.map(x => x.what).join(', ')}`);
});

test('an agent\'s Enter is refused while the page hangs with the text of another agent, and nothing of either arrives later', async () => {
  const words = 'a text that is never sent in part', first = new Client({ ...lab.env, EBU_CALL_LIMIT_MS: '9000' }, lab.exe);
  await first.init();
  const { c, tab } = await show(first, { page: 'hangs', forUser: true }), field = await ref(first, tab, 'Post');
  const typed = await first.call('press_key', { tab, ref: field, text: words });
  assert.match(text(typed), /^TIMEOUT/);
  const enter = () => client.call('press_key', { tab, ref: field, key: 'Enter' });
  assert.match(text(await enter()), /^PAGE_HANGS: .*nothing was sent/);
  const look = () => at(c, s => link.eval(s, 'JSON.stringify([sent, post.value])'));
  const [sent, held] = JSON.parse(await look()); // answered once the page has woken
  assert.deepEqual(sent, []);
  assert.ok(words.startsWith(held) && held.length < words.length, held);
  await sleep(3000);
  assert.deepEqual(JSON.parse(await look()), [[], held], 'and nothing more came');
  assert.ok(!(await enter()).isError);
  assert.deepEqual(JSON.parse(await look()), [[held], '']);
  await first.call('close_tab', { tab });
  first.kill();
});

test('an uninstall closes the tabs agents work in and leaves those they showed the user', async () => {
  const all = [];
  for (const page of ['post', 'asks']) {
    const one = { what: page, ...await show(client, { page }) };
    assert.equal(await type(one.c, DRAFT, one.tab), DRAFT);
    assert.ok(!(await steps['a script that only reads'](client, one.tab)).isError);
    all.push(one);
  }
  await client.call('open_tab', { url: `${pages.url}/post?c=u` });
  const done = spawnSync(lab.exe, ['uninstall'], { env: lab.env, encoding: 'utf8' });
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(await draft('u'), null);
  await kept(all, 'after the uninstall');
});
