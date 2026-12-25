// Closing a tab no agent waits for any more, also when its page asks before it is left
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openChrome, servePages, sleep } from './chrome.mjs';

let chrome, site;
before(async () => {
  const asks = how => `<!doctype html><title>Asks</title><textarea style="width:600px;height:400px"></textarea><script>${how}</script>`;
  site = await servePages([], {
    '/asks': asks("addEventListener('beforeunload', e => { e.preventDefault(); e.returnValue = 'x'; })"),
    '/framed': '<!doctype html><title>Framed</title><body style="margin:0"><iframe src="/asks" style="width:700px;height:500px;border:0"></iframe>',
    '/plain': '<!doctype html><title>Plain</title>Plain',
  });
  chrome = await openChrome();
});
after(async () => { await chrome?.close(); site?.close(); });

const there = part => chrome.js(`return (await chrome.tabs.query({})).filter(t => (t.url || '').includes('${part}')).length`);
// A tab in the agents' window, or a popup, that an agent works in and a real click and typing have touched
async function touched(path, { popup = false } = {}) {
  const url = `${site.url}/${path}`;
  const id = popup ? await chrome.js(`return (await chrome.windows.create({ url: '${url}', type: 'popup', focused: false })).tabs[0].id`) : (await chrome.op('tabs.open', { url, noHelper: true })).id;
  await chrome.op('tabs.marks', { working: [id], shown: [] });
  await sleep(300);
  const session = await chrome.link.attach((await chrome.link.send('Target.getTargets')).targetInfos.find(t => t.url === url).targetId);
  for (const type of ['mousePressed', 'mouseReleased']) await chrome.link.send('Input.dispatchMouseEvent', { type, x: 60, y: 60, button: 'left', clickCount: 1 }, session);
  await chrome.link.send('Input.insertText', { text: 'half a message' }, session);
  await chrome.link.send('Target.detachFromTarget', { sessionId: session });
  return id;
}
const select = (id, page) => chrome.js(`const t = await chrome.tabs.get(${id}); const to = ${page} ? __in.stages.get(t.windowId).page : t.id; await chrome.tabs.update(to, { active: true }); return 1`);

test('a page that asks before it is left closes for sure, selected or not, in a frame and in a popup', async () => {
  for (const [path, how] of [['asks?1', 'behind'], ['asks?2', 'selected'], ['framed?3', 'selected'], ['asks?4', 'popup']]) {
    const id = await touched(path, { popup: how === 'popup' });
    if (how !== 'popup') await select(id, how === 'behind');
    await chrome.js('__events.length = 0');
    const began = Date.now(), answer = await chrome.op('tabs.close', { id, sure: true }, 10_000);
    assert.equal(answer.error, undefined, `${path}: ${JSON.stringify(answer)}`);
    assert.ok(Date.now() - began < 3000, `${path}: ${Date.now() - began} ms`);
    assert.equal(await there(path), 0, path);
    assert.ok(await chrome.js(`return __events.some(e => e.event === 'tab.removed' && e.data.tab === ${id})`), `${path}: the program hears it under the number it knows`);
  }
  for (let i = 0; i < 40 && await there('stage.html'); i++) await sleep(50);
  assert.equal(await there('stage.html'), 0, 'the empty window of the agents goes too');
});

test('when Chrome refuses to discard the selected tab, another is selected first', async () => {
  const id = await touched('asks?refused');
  await select(id, false);
  await chrome.js(`globalThis.__discard = chrome.tabs.discard; globalThis.__refused = 0;
    chrome.tabs.discard = async id => { if ((await chrome.tabs.get(id)).active) { __refused++; throw new Error('Cannot discard tab'); } return __discard.call(chrome.tabs, id); }`);
  try {
    const answer = await chrome.op('tabs.close', { id, sure: true }, 10_000);
    assert.equal(answer.error, undefined, JSON.stringify(answer));
    assert.equal(await chrome.js('return __refused'), 1);
    assert.equal(await there('asks?refused'), 0);
  } finally { await chrome.js('chrome.tabs.discard = __discard'); }
});

test('a close Chrome puts off is tried again, also in a later call with the same number', async () => {
  const id = await touched('asks?dragged');
  await chrome.js("globalThis.__remove = chrome.tabs.remove; chrome.tabs.remove = async () => { throw new Error('Tabs cannot be edited right now (user may be dragging a tab).'); }");
  try { assert.equal((await chrome.op('tabs.close', { id, sure: true }, 1500)).error?.code, 'INTERNAL'); } finally { await chrome.js('chrome.tabs.remove = __remove'); }
  assert.equal(await there('asks?dragged'), 1);
  assert.equal((await chrome.op('tabs.close', { id, sure: true }, 10_000)).error, undefined);
  assert.equal(await there('asks?dragged'), 0);
});

test('a tab of the user, or one they were shown, is never closed this way', async () => {
  const users = await chrome.open(`${site.url}/plain?users`), shown = await chrome.open(`${site.url}/plain?shown`);
  await chrome.op('tabs.marks', { working: [], shown: [shown] });
  for (const id of [users, shown]) assert.equal((await chrome.op('tabs.close', { id, sure: true })).error?.code, 'TAB_NOT_OWNED');
  assert.equal(await chrome.js(`return (await Promise.all([${users}, ${shown}].map(id => chrome.tabs.get(id)))).filter(t => !t.discarded).length`), 2);
  await chrome.closeTab(users); await chrome.closeTab(shown);
});

test('the reopening of closed tabs passes over one that was discarded first', async () => {
  const users = await chrome.open(`${site.url}/plain?reopen`);
  await chrome.closeTab(users);
  const id = await touched('asks?reopen');
  await chrome.op('tabs.close', { id, sure: true }, 10_000);
  await sleep(500);
  await chrome.js('await chrome.sessions.restore((await chrome.sessions.getRecentlyClosed())[0].tab?.sessionId ?? (await chrome.sessions.getRecentlyClosed())[0].window.sessionId); return 1');
  for (let i = 0; i < 80 && !(await there('plain?reopen') === 1 && await there('asks?reopen') === 0); i++) await sleep(50);
  assert.equal(await there('plain?reopen'), 1, 'the newest of the user opens');
  assert.equal(await there('asks?reopen'), 0);
});

test('reopening never closes a tab of the user\'s at the same address, however fresh it is', async () => {
  const url = `${site.url}/asks?twin`;
  // Another tab keeps the agents' window open, so the newest closed one is the tab and not that window
  const other = (await chrome.op('tabs.open', { url: `${site.url}/plain?other`, noHelper: true })).id;
  await chrome.op('stage.release', { id: other });
  for (const by of ['the user', 'an agent for them']) {
    const id = await touched('asks?twin');
    await chrome.op('tabs.marks', { working: [id, other], shown: [] });
    await chrome.op('stage.release', { id });
    await chrome.op('tabs.close', { id, sure: true }, 10_000);
    await sleep(500);
    // Theirs opens now, with words in it that nothing has saved, and then the agents' one is reopened
    const mine = by === 'the user' ? await chrome.open(url) : (await chrome.op('tabs.open', { url, place: 'user' })).id;
    await chrome.main(mine, "(document.querySelector('textarea').value = 'unsent', 1)");
    assert.equal(await chrome.js('const [x] = await chrome.sessions.getRecentlyClosed(); return (await chrome.sessions.restore(x.tab.sessionId)).tab.url'), url);
    await sleep(2500);
    assert.equal(await chrome.main(mine, "document.querySelector('textarea').value"), 'unsent', by);
    assert.equal(await there('asks?twin'), 2, 'which one came back is not clear, so both stay');
    await chrome.js(`for (const t of await chrome.tabs.query({})) if ((t.url || '').includes('twin')) { const d = await chrome.tabs.discard(t.id).catch(() => null); await chrome.tabs.remove(d?.id ?? t.id).catch(() => {}); } return 1`);
  }
  await chrome.closeTab(other);
});

test('Chrome never empties a tab the user was shown, also after a step in it and a reload of the extension', async () => {
  const own = await openChrome();
  try {
    await own.developerMode();
    const kept = async id => !(await own.js(`return (await chrome.tabs.get(${id})).autoDiscardable`));
    const open = async more => (await own.op('tabs.open', { url: `${site.url}/plain`, noHelper: true, ...more })).id;
    const users = await own.open(`${site.url}/plain?own`), working = await open(), handed = await open();
    const given = await open({ place: 'user' }), front = await open({ place: 'user', front: true });
    assert.deepEqual(await Promise.all([users, working, handed, given, front].map(kept)), [false, false, false, true, true]);
    assert.equal((await own.op('tabs.show', { id: handed })).error, undefined);
    await own.op('tabs.marks', { working: [working], shown: [handed, given, front] });
    for (const op of ['stage.take', 'stage.show', 'stage.release']) assert.equal((await own.op(op, { id: handed, agentTab: false, noHelper: true })).error, undefined, op);
    assert.deepEqual(await Promise.all([users, working, handed, given, front].map(kept)), [false, false, true, true, true]);
    // As Chrome could give them back after a start, and then the program sends its marks
    await own.js(`for (const id of [${handed}, ${given}]) await chrome.tabs.update(id, { autoDiscardable: true }); setTimeout(() => chrome.runtime.reload(), 50); return 1`);
    await sleep(1500);
    await own.reattach();
    assert.equal(await kept(front), true, 'a reload changes nothing');
    await own.op('tabs.marks', { working: [working], shown: [handed, given, front] });
    await sleep(300);
    assert.deepEqual(await Promise.all([users, working, handed, given, front].map(kept)), [false, false, true, true, true]);
  } finally { await own.close(); }
});
