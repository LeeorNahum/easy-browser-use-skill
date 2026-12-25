// Where tabs end up around the agents' own window, through a quit, a crash and the user closing their last window
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { here, openChrome, refOf, servePages, sleep } from './chrome.mjs';

let site;
before(async () => { site = await servePages([join(here, 'pages')], { '/endless.html': (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.write('<title>endless</title><p>First words</p>'); } }); });
after(() => site?.close());

const show = async (chrome, tab, agentTab = true) => {
  const taken = await chrome.op('stage.take', { id: tab, agentTab, noHelper: true });
  assert.ok(!taken.error, JSON.stringify(taken));
  const shown = await chrome.op('stage.show', { id: tab });
  assert.ok(!shown.error, JSON.stringify(shown));
};
const place = (chrome, tab) => chrome.js(`const t = await chrome.tabs.get(${tab}); return { windowId: t.windowId, index: t.index, active: t.active }`);
const addresses = chrome => chrome.js(`return (await chrome.windows.getAll({ populate: true })).map(w => w.tabs.map(t => (t.url || t.pendingUrl).replace(/^.*\\//, '')))`);

// Opens as the program does, on a computer without the desktop helper
const openHidden = async (chrome, page) => {
  const { windowId } = await chrome.op('stage.take', { noHelper: true });
  const r = await chrome.op('tabs.open', { url: `${site.url}/${page}.html`, windowId, open: 'o1', noHelper: true });
  assert.ok(!r.error, JSON.stringify(r));
  await chrome.op('stage.release', { id: r.id });
  return r.id;
};
const allTabs = chrome => chrome.js('return (await chrome.tabs.query({})).filter(t => !t.url.includes("stage.html")).map(t => t.id)');

test('an agent\'s tab opens out of the user\'s window, is the agent\'s from its first moment, and goes to the user when shown', async () => {
  const chrome = await openChrome();
  try {
    const user = await chrome.js(`return (await chrome.tabs.query({ windowId: ${chrome.window} }))[0].id`);
    assert.deepEqual(await chrome.op('stage.take', {}), { needsWindow: true }, 'with a helper the program asks for the window first');
    const tab = await openHidden(chrome, 'targets');
    const events = await chrome.js('return __events.filter(e => e.event.startsWith("tab.")).map(e => [e.event, e.data.open, e.data.tab])');
    assert.deepEqual(events.find(e => e[2] === tab), ['tab.opened', 'o1', tab], 'said before anything else about it');
    assert.notEqual((await place(chrome, tab)).windowId, chrome.window);
    await chrome.main(tab, "(window.mark = 'same page')");
    await sleep(600);
    assert.notEqual((await place(chrome, tab)).windowId, chrome.window, 'never taken for a tab of the user\'s');
    // Two at once each get a window
    const [a, b] = await Promise.all([chrome.op('stage.take', { noHelper: true }), chrome.op('stage.take', { noHelper: true })]);
    assert.notEqual(a.windowId, b.windowId);
    for (const w of [a, b]) await chrome.op('stage.release', { windowId: w.windowId });
    const seen = await chrome.op('tabs.show', { id: tab });
    assert.deepEqual([seen.windowId, seen.index, (await place(chrome, tab)).active], [chrome.window, 1, false]);
    assert.equal(await chrome.main(tab, 'window.mark'), 'same page');
    assert.equal((await place(chrome, user)).active, true);
    await chrome.op('tabs.show', { id: tab, front: true });
    assert.equal((await place(chrome, tab)).active, true);
    await sleep(400);
    assert.equal((await addresses(chrome)).length, 1, 'the agents\' windows closed when nothing was left in them');
    // With no window of the user's open, showing makes one
    const last = await openHidden(chrome, 'drag');
    await show(chrome, last);
    await chrome.js(`await chrome.windows.create({ url: 'about:blank' })`);
  } finally { await chrome.close(); }
});

test('a link meant for a new tab opens once, for the agent, and selects nothing', async () => {
  const chrome = await openChrome();
  try {
    const hidden = await openHidden(chrome, 'targets');
    const mine = await chrome.open(`${site.url}/targets.html`);
    for (const [tab, agent] of [[hidden, true], [mine, false]]) {
      const before = await allTabs(chrome);
      if (agent) await show(chrome, tab);
      const { effect } = await chrome.op('page.act', { id: tab, action: 'click', ref: await refOf(chrome, tab, 'Plain new tab link') });
      if (agent) await chrome.op('stage.release', { id: tab });
      await sleep(900);
      const added = (await allTabs(chrome)).filter(id => !before.includes(id));
      assert.equal(added.length, 1, `opened ${added.length} times`);
      assert.deepEqual(effect.openedTabs.map(t => t.id), added, JSON.stringify(effect));
      const at = await place(chrome, added[0]);
      assert.equal(at.active, false, 'it is not selected');
      assert.equal(at.windowId === chrome.window, !agent, agent ? 'it stays out of the user\'s window' : 'it opened beside its page');
    }
  } finally { await chrome.close(); }
});

test('a link from outside is the user\'s, also when Chrome will not move it at first, and whole groups come back whole', async () => {
  const chrome = await openChrome();
  try {
    const tab = await chrome.open(`${site.url}/controls.html`);
    await show(chrome, tab);
    await chrome.op('stage.release', { id: tab });
    const { windowId } = await place(chrome, tab);
    await chrome.js("const real = chrome.tabs.move; let n = 0; chrome.tabs.move = (...a) => (n++ < 2 ? Promise.reject(new Error('Tabs cannot be edited right now')) : real.apply(chrome.tabs, a))");
    const outside = await chrome.js(`return (await chrome.tabs.create({ windowId: ${windowId}, url: '${site.url}/drag.html' })).id`);
    await sleep(2500);
    assert.deepEqual(await chrome.js(`const t = await chrome.tabs.get(${outside}); return [t.windowId, t.active]`), [chrome.window, true]);
    const pair = [await chrome.open(`${site.url}/list.html`), await chrome.open(`${site.url}/targets.html`)];
    await chrome.js(`const g = await chrome.tabs.group({ tabIds: ${JSON.stringify(pair)}, createProperties: { windowId: ${chrome.window} } }); await chrome.tabGroups.update(g, { title: 'Pair', color: 'red' })`);
    for (const id of pair) await show(chrome, id, false);
    for (const id of pair) await chrome.op('stage.release', { id });
    const groups = await chrome.js(`return Promise.all(${JSON.stringify(pair)}.map(async id => { const t = await chrome.tabs.get(id); const g = await chrome.tabGroups.get(t.groupId); return [t.groupId, g.title]; }))`);
    assert.equal(groups[0][0], groups[1][0], 'one group');
    assert.equal(groups[0][1], 'Pair');
  } finally { await chrome.close(); }
});

test('what an agent\'s click opens stays out of the user\'s window when the program is slow to say whose it is', async () => {
  const chrome = await openChrome();
  try {
    const user = await chrome.js(`return (await chrome.tabs.query({ windowId: ${chrome.window} }))[0].id`);
    const tab = await openHidden(chrome, 'targets');
    // What the program knew before it heard of the new tab, said again and again meanwhile
    await chrome.js(`globalThis.__late = setInterval(() => __ops['tabs.marks']({ working: [${tab}], shown: [] }), 40)`);
    for (const words of ['Open popup', 'Plain new tab link']) {
      const { effect } = await chrome.op('page.act', { id: tab, action: 'click', ref: await refOf(chrome, tab, words) });
      assert.equal(effect.openedTabs?.length, 1, JSON.stringify(effect));
      const [opened] = effect.openedTabs;
      assert.match(opened.url, /controls\.html$/, 'with its address');
      await sleep(1200);
      assert.notEqual((await place(chrome, opened.id)).windowId, chrome.window, words);
      assert.equal((await place(chrome, user)).active, true);
    }
    // The same when Chrome is slow to answer the extension's own questions
    await chrome.js("const real = chrome.tabs.get; chrome.tabs.get = async id => { await new Promise(d => setTimeout(d, 350)); return real.call(chrome.tabs, id); }");
    const slowly = await chrome.op('page.act', { id: tab, action: 'click', ref: await refOf(chrome, tab, 'Plain new tab link') });
    await sleep(2500);
    const last = slowly.effect.openedTabs?.[0]?.id;
    assert.ok(last, JSON.stringify(slowly.effect));
    assert.deepEqual(await chrome.js(`const all = await chrome.tabs.query({ windowId: ${chrome.window} }); return all.map(t => [t.id, t.active])`), [[user, true]]);
  } finally { await chrome.close(); }
});

test('a link the user or another program opens while an agent works is never the agent\'s', async () => {
  // Chrome says so in the event itself, which a tab made by an extension does not get
  const line = 'const known = { id: t.id, url:';
  const chrome = await openChrome({ patch: code => { assert.ok(code.includes(line)); return code.replace(line, `if (globalThis.__named) t = { ...t, openerTabId: __named };\n  ${line}`); } });
  try {
    const tab = await openHidden(chrome, 'targets');
    const stage = (await place(chrome, tab)).windowId;
    const mine = id => chrome.js(`const t = await chrome.tabs.get(${id}); return [t.windowId === ${chrome.window}, t.active]`);
    const opener = id => chrome.js(`return __events.filter(e => e.event === 'tab.created' && e.data.tab === ${id}).map(e => e.data.openerTabId)`);
    // Another program hands Chrome a link: Chrome puts it in the window used last and names the selected tab as its opener
    const step = chrome.op('page.act', { id: tab, action: 'click', ref: await refOf(chrome, tab, 'Open dialog') });
    const handed = await chrome.js(`globalThis.__named = ${tab}; return (await chrome.tabs.create({ windowId: ${stage}, url: '${site.url}/drag.html' })).id`);
    assert.ok(!(await step).effect.openedTabs, 'nor does the step claim it');
    await sleep(1500);
    assert.deepEqual([await mine(handed), await opener(handed)], [[true, true], [null]], 'during a step');
    await chrome.js('globalThis.__named = null');
    // The same while a page is being opened for an agent
    const [one, two] = await chrome.js(`const r = await Promise.all([__ops['tabs.open']({ url: '${site.url}/list.html', place: 'agents', windowId: ${stage}, open: 'o2', noHelper: true, budgetMs: 9000, stopAt: Date.now() + 9000 }), chrome.tabs.create({ windowId: ${stage}, url: '${site.url}/controls.html' })]); return r.map(t => t.id)`);
    await sleep(1500);
    assert.deepEqual(await mine(two), [true, true], 'while one opens');
    assert.equal((await place(chrome, one)).windowId, stage, 'and that one is the agent\'s');
    assert.deepEqual(await chrome.js("return __events.filter(e => e.event === 'tab.opened' && e.data.open === 'o2').map(e => e.data.tab)"), [one]);
    // On a page of the user's an agent clicked something in, the user clicks a link themselves a little later
    const theirs = await chrome.open(`${site.url}/targets.html?theirs`);
    await chrome.op('page.act', { id: theirs, action: 'click', ref: await refOf(chrome, theirs, 'Open dialog') });
    // At once after the step, with a real click of theirs on a link
    const page = (await chrome.link.send('Target.getTargets')).targetInfos.find(t => t.url.endsWith('?theirs'));
    const session = await chrome.link.attach(page.targetId);
    await chrome.js(`await chrome.tabs.update(${theirs}, { active: true })`);
    const spot = await chrome.main(theirs, "(() => { const r = [...document.links].find(a => a.textContent === 'Plain new tab link').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
    await chrome.op('page.act', { id: theirs, action: 'click', ref: await refOf(chrome, theirs, 'Open dialog') });
    const had = await allTabs(chrome);
    for (const type of ['mousePressed', 'mouseReleased']) await chrome.link.send('Input.dispatchMouseEvent', { type, ...spot, button: 'left', clickCount: 1 }, session);
    await sleep(800);
    const [clicked] = (await allTabs(chrome)).filter(t => !had.includes(t));
    assert.deepEqual([await mine(clicked), await opener(clicked), await chrome.js(`return __events.filter(e => e.event === 'tab.source' && e.data.tab === ${clicked}).length`)], [[true, true], [null], 0], 'the user\'s click right after a step');
    await sleep(3200);
    await chrome.link.send('Runtime.evaluate', { expression: "void window.open('/drag.html?late')", userGesture: true }, session);
    await sleep(800);
    const late = await chrome.js("return (await chrome.tabs.query({})).find(t => (t.pendingUrl || t.url).endsWith('?late')).id");
    assert.deepEqual(await mine(late), [true, true], 'it stays selected, as Chrome does for a click of the user\'s');
  } finally { await chrome.close(); }
});

test('the user\'s own tabs keep their order and group while several are away at once', async () => {
  const chrome = await openChrome();
  try {
    const ids = [];
    for (const p of ['controls', 'targets', 'drag', 'list']) ids.push(await chrome.open(`${site.url}/${p}.html`));
    await chrome.js(`const g = await chrome.tabs.group({ tabIds: ${ids[2]}, createProperties: { windowId: ${chrome.window} } }); await chrome.tabGroups.update(g, { title: 'Mine', color: 'green' })`);
    const row = () => chrome.js(`return (await chrome.tabs.query({ windowId: ${chrome.window} })).sort((a, b) => a.index - b.index).map(t => t.id)`);
    const was = await row();
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2]]) {
      for (const i of [0, 1, 2]) await show(chrome, ids[i], false);
      for (const i of order) await chrome.op('stage.release', { id: ids[i] });
      assert.deepEqual(await row(), was, `back in the order ${order}`);
    }
    assert.deepEqual(await chrome.js(`const t = await chrome.tabs.get(${ids[2]}); const g = await chrome.tabGroups.get(t.groupId); return [g.title, g.color]`), ['Mine', 'green']);
  } finally { await chrome.close(); }
});

// A press the way Chrome tells a page of a person's
const pageOf = async (chrome, end) => chrome.link.attach((await chrome.link.send('Target.getTargets')).targetInfos.find(t => t.url.endsWith(end)).targetId);
const press = async (chrome, session, spot, button = 'left') => { for (const type of ['mousePressed', 'mouseReleased']) await chrome.link.send('Input.dispatchMouseEvent', { type, ...spot, button, clickCount: 1 }, session); };
const spotOf = (chrome, tab, words) => chrome.main(tab, `(() => { const r = [...document.querySelectorAll('a, button')].find(a => a.textContent === ${JSON.stringify(words)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);

test('a link the user clicks just before an agent\'s step, with any button, is not named as the step\'s', async () => {
  const chrome = await openChrome();
  try {
    const theirs = await chrome.open(`${site.url}/targets.html?theirs`, { active: true });
    const ref = await refOf(chrome, theirs, 'Open dialog');
    const session = await pageOf(chrome, '?theirs'), spot = await spotOf(chrome, theirs, 'Plain new tab link');
    for (const button of ['left', 'middle']) {
      await chrome.js(`await chrome.tabs.update(${theirs}, { active: true }); __events.length = 0`);
      const had = await allTabs(chrome);
      await press(chrome, session, spot, button);
      const { effect } = await chrome.op('page.act', { id: theirs, action: 'click', ref });
      await sleep(600);
      const [opened] = (await allTabs(chrome)).filter(t => !had.includes(t));
      assert.ok(opened, 'the link opened');
      assert.equal(effect.openedTabs, undefined, `${button}: ${JSON.stringify(effect.openedTabs)}`);
      assert.deepEqual(await chrome.js(`return __events.filter(e => /^tab\\.(created|source)$/.test(e.event) && e.data.tab === ${opened}).map(e => [e.event, e.data.agent, e.data.openerTabId])`), [['tab.created', false, null]], button);
      assert.equal(await chrome.js(`return __in.working.has(${opened}) || __in.byAgents.has(${opened})`), false);
    }
  } finally { await chrome.close(); }
});

test('what an agent\'s page out of sight opens long after a step is the agent\'s, also when the program is late to name it', async () => {
  const chrome = await openChrome();
  try {
    const tab = await openHidden(chrome, 'targets');
    await chrome.op('tabs.marks', { working: [tab], shown: [] });
    await sleep(4000);
    await chrome.link.send('Runtime.evaluate', { expression: "void window.open('/drag.html?late')", userGesture: true }, await pageOf(chrome, 'targets.html'));
    await sleep(700);
    const child = (await chrome.js("return (await chrome.tabs.query({})).find(t => (t.pendingUrl || t.url).endsWith('?late')).id"));
    assert.deepEqual(await chrome.js(`return __events.filter(e => e.event === 'tab.source' && e.data.tab === ${child}).map(e => [e.data.agent, e.data.openerTabId])`), [[true, tab]]);
    await chrome.op('tabs.marks', { working: [tab], shown: [] });
    assert.equal(await chrome.js(`return __in.working.has(${child})`), true, 'marks that do not know it yet change nothing');
    await chrome.op('tabs.marks', { working: [tab, child], shown: [] });
    await chrome.op('tabs.marks', { working: [tab], shown: [child] });
    assert.deepEqual(await chrome.js(`return [__in.working.has(${child}), __in.shown.has(${child})]`), [false, true], 'and once named, the program\'s word counts');
  } finally { await chrome.close(); }
});

test('a tab the user goes to while a step is about to borrow it stays where they look at it', async () => {
  const chrome = await openChrome();
  try {
    const mine = await chrome.open(`${site.url}/targets.html`);
    await chrome.op('stage.take', { id: mine, agentTab: false, noHelper: true });
    await chrome.js(`await chrome.tabs.update(${mine}, { active: true })`);
    const before = await place(chrome, mine);
    assert.equal((await chrome.op('stage.show', { id: mine })).visible, true);
    assert.deepEqual(await place(chrome, mine), before);
    await chrome.op('stage.release', { id: mine });
    assert.deepEqual(await place(chrome, mine), before);
    // The same for an agent's tab that is in their window
    const shown = await chrome.open(`${site.url}/list.html`);
    await chrome.op('stage.take', { id: shown, agentTab: true, noHelper: true });
    await chrome.js(`await chrome.tabs.update(${shown}, { active: true })`);
    await chrome.op('stage.show', { id: shown });
    assert.equal((await place(chrome, shown)).windowId, chrome.window);
  } finally { await chrome.close(); }
});

test('after the extension is reloaded the user\'s tab goes home and the agents\' stay known', async () => {
  const chrome = await openChrome();
  try {
    await chrome.developerMode(); // without it Chrome does not start an unpacked extension again
    const profile = await chrome.js('return __hello.profile');
    const mine = await chrome.open(`${site.url}/drag.html`);
    const tab = await openHidden(chrome, 'targets');
    await chrome.op('tabs.marks', { working: [tab], shown: [] });
    await show(chrome, mine, false);
    const { windowId } = await place(chrome, mine);
    assert.notEqual(windowId, chrome.window);
    await sleep(500);
    await chrome.js('setTimeout(() => chrome.runtime.reload(), 50)');
    await sleep(1500);
    await chrome.reattach();
    await sleep(1500);
    assert.deepEqual(await place(chrome, mine), { windowId: chrome.window, index: 1, active: false }, 'the user\'s tab is home');
    assert.deepEqual(await chrome.js(`return [__in.working.has(${tab}), __in.stages.has((await chrome.tabs.get(${tab})).windowId)]`), [true, true]);
    const row = await chrome.js(`return (await chrome.tabs.query({ windowId: (await chrome.tabs.get(${tab})).windowId })).map(t => [t.url.includes('stage.html'), t.active])`);
    assert.deepEqual(row, [[true, true], [false, false]], 'the window shows its own page again');
    assert.equal(await chrome.js('return __hello.profile'), profile, 'the profile keeps its id');
  } finally { await chrome.close(); }
});

test('an agent\'s click on the user\'s selected page opens its link in the agents\' window, or says that it is still outside', async () => {
  const chrome = await openChrome();
  try {
    const mine = await chrome.open(`${site.url}/targets.html`, { active: true });
    const step = async () => { const { effect } = await chrome.op('page.act', { id: mine, action: 'click', ref: await refOf(chrome, mine, 'Plain new tab link') }); return effect.openedTabs[0]; };
    const first = await step();
    assert.equal(first.outside, true, 'no window of the agents\' is there yet');
    assert.deepEqual([(await place(chrome, first.id)).active, (await place(chrome, mine)).active], [false, true]);
    const { windowId } = await chrome.op('stage.new', {});
    const second = await step();
    assert.equal(second.outside, undefined);
    assert.equal((await place(chrome, second.id)).windowId, windowId);
    assert.equal((await place(chrome, mine)).active, true);
  } finally { await chrome.close(); }
});

test('a page is let go at once, also one that keeps loading, and when the connection ends', async () => {
  const chrome = await openChrome();
  try {
    const tab = await openHidden(chrome, 'endless');
    const seen = () => chrome.js(`return (await chrome.tabs.get(${tab})).active`);
    await show(chrome, tab);
    const began = Date.now();
    await chrome.op('stage.release', { id: tab });
    assert.ok(Date.now() - began < 1200, `${Date.now() - began} ms`);
    assert.equal(await seen(), false);
    await show(chrome, tab);
    assert.equal(await seen(), true);
    await chrome.js('__cutOff()');
    await sleep(500);
    assert.equal(await seen(), false, 'with the connection gone');
  } finally { await chrome.close(); }
});

test('a window of the agents\' that comes back other than it was noted is the user\'s, tab for tab', async () => {
  const chrome = await openChrome();
  try {
    const tab = await openHidden(chrome, 'controls');
    await chrome.op('tabs.marks', { working: [tab], shown: [] });
    await sleep(600); // noted
    const { windowId } = await place(chrome, tab);
    // One more tab at the same address, which nobody knows of. Then all is forgotten but what was noted, as after a restart.
    const other = await chrome.js(`__in.still(); const { inside } = await chrome.storage.local.get('inside'); const t = await chrome.tabs.create({ windowId: ${windowId}, url: '${site.url}/controls.html' }); __in.stages.clear(); __in.working.clear(); __in.still(); await chrome.storage.local.set({ inside }); return t.id`);
    await sleep(400);
    await chrome.js('await __in.clearStrayStages()');
    assert.deepEqual([(await place(chrome, tab)).windowId, (await place(chrome, other)).windowId], [chrome.window, chrome.window], 'both are open, in the user\'s window');
  } finally { await chrome.close(); }
});

test('after a restart a window without the extension\'s own page is never touched, nor are two that claim to be the same one', async () => {
  const chrome = await openChrome();
  try {
    const tab = await openHidden(chrome, 'controls');
    await chrome.op('tabs.marks', { working: [tab], shown: [] });
    await sleep(600); // noted
    const { windowId } = await place(chrome, tab);
    const again = async code => chrome.js(`__in.still(); const { inside } = await chrome.storage.local.get('inside'); ${code}; __in.stages.clear(); __in.working.clear(); __in.byAgents.clear(); __in.still(); await chrome.storage.local.set({ inside }); await __in.clearStrayStages(); return inside`);
    // The user's own window with only that same page in it, and the agents' window did not come back
    const theirs = await chrome.js(`return (await chrome.windows.create({ url: '${site.url}/controls.html' })).tabs[0].id`);
    await sleep(500);
    const own = await chrome.js(`return (await chrome.tabs.query({ windowId: ${windowId} })).find(t => t.url.includes('stage.html')).url`);
    const noted = await again(`await chrome.windows.remove(${windowId})`);
    assert.equal(Object.values(noted)[0][0].working, true, 'the note says that page was an agent\'s');
    assert.ok(await place(chrome, theirs), 'the user\'s page is open');
    // Two windows with the same mark
    const pair = await chrome.js(`const out = []; for (let i = 0; i < 2; i++) { const w = await chrome.windows.create({ url: ['${own}', '${site.url}/controls.html'] }); out.push(w.tabs[1].id); } return out`);
    await sleep(500);
    await chrome.js(`await chrome.storage.local.set({ inside: ${JSON.stringify(noted)} }); await __in.clearStrayStages()`);
    for (const id of pair) assert.ok(await place(chrome, id), 'both stay open');
  } finally { await chrome.close(); }
});

test('the note of what was in a window counts for nothing once something changed', async () => {
  const chrome = await openChrome();
  try {
    const tab = await openHidden(chrome, 'controls');
    await chrome.op('tabs.marks', { working: [tab], shown: [] });
    await sleep(600);
    const mine = await chrome.open(`${site.url}/controls.html`);
    await show(chrome, mine, false);
    await chrome.closeTab(tab);
    await sleep(100); // Chrome crashes here, before anything new is noted
    await chrome.js('__in.still(); __in.stages.clear(); __in.working.clear(); __in.byAgents.clear(); __in.homes.clear(); await __in.clearStrayStages()');
    assert.equal((await place(chrome, mine)).windowId, chrome.window, 'the user\'s tab is open and with them');
  } finally { await chrome.close(); }
});

test('on a page of the user\'s only the document a step worked in opens anything for the agent', async () => {
  const site2 = await servePages([join(here, 'pages')], { '/framed.html': '<!doctype html><title>framed</title><button onclick="n.textContent = +n.textContent + 1">Count</button><p id=n>0</p><a href="/list.html" target=_blank>Agent link</a><br><iframe id=f src="/inner.html" width=300 height=80></iframe>', '/inner.html': '<a href="/drag.html" target=_blank style="font-size:30px">Inner link</a>' });
  const chrome = await openChrome();
  try {
    const mine = await chrome.open(`${site2.url}/framed.html`, { active: true });
    const session = await pageOf(chrome, 'framed.html');
    const count = await refOf(chrome, mine, 'Count'), link = await refOf(chrome, mine, 'Agent link');
    const born = async run => { const had = await allTabs(chrome); await run(); await sleep(700); return (await allTabs(chrome)).filter(t => !had.includes(t)); };
    const isAgents = id => chrome.js(`return __in.working.has(${id}) || __in.byAgents.has(${id})`);
    // A frame that loaded again since the page was read has nobody to tell of a press in it
    await chrome.main(mine, "void (f.src = '/inner.html?again')");
    await sleep(500);
    const inner = await chrome.main(mine, '(() => { const r = f.getBoundingClientRect(); return { x: r.x + 40, y: r.y + 30 }; })()');
    const [a] = await born(async () => { await chrome.op('page.act', { id: mine, action: 'click', ref: count }); await press(chrome, session, inner); });
    assert.equal(await isAgents(a), false);
    await chrome.js(`await chrome.tabs.update(${mine}, { active: true })`);
    // While the helper presses one thing, the user presses another
    await sleep(1700);
    const spot = await spotOf(chrome, mine, 'Agent link');
    await chrome.op('page.observe', { id: mine, phase: 'start', ref: count, marksPress: true });
    const [b] = await born(async () => { await chrome.op('page.observe', { id: mine, phase: 'press' }); await press(chrome, session, await spotOf(chrome, mine, 'Count')); await press(chrome, session, spot); await chrome.op('page.observe', { id: mine, phase: 'pressed' }); });
    const seen = await chrome.op('page.observe', { id: mine, phase: 'end' });
    assert.equal(await isAgents(b), false);
    assert.equal(seen.effect.openedTabs, undefined, JSON.stringify(seen.effect.openedTabs));
    await chrome.js(`await chrome.tabs.update(${mine}, { active: true })`);
    // The user presses something, and at once an agent clicks a link there: it opens once
    await sleep(1700);
    const both = await born(async () => { await press(chrome, session, await spotOf(chrome, mine, 'Count')); const { effect } = await chrome.op('page.act', { id: mine, action: 'click', ref: link }); assert.match(JSON.stringify(effect.changes), /opened in t\d+, which counts as the user's/); });
    assert.equal(both.length, 1, `opened ${both.length} times`);
  } finally { await chrome.close(); site2.close(); }
});

test('a press of the user\'s counts also on a page that keeps presses to itself', async () => {
  const deaf = await servePages([], { '/deaf.html': '<!doctype html><title>deaf</title><script>for (const t of ["pointerdown", "mousedown", "auxclick", "keydown"]) addEventListener(t, e => e.stopImmediatePropagation(), true);</script><button onclick="n.textContent = +n.textContent + 1">Count</button><p id=n>0</p><a href="/other.html" target=_blank>Their link</a>', '/other.html': '<title>other</title>Other' });
  const chrome = await openChrome();
  try {
    const mine = await chrome.open(`${deaf.url}/deaf.html`, { active: true });
    const count = await refOf(chrome, mine, 'Count'), link = await refOf(chrome, mine, 'Their link'), session = await pageOf(chrome, 'deaf.html');
    const had = await allTabs(chrome);
    await chrome.op('page.act', { id: mine, action: 'click', ref: count });
    await press(chrome, session, await spotOf(chrome, mine, 'Their link'));
    await sleep(900);
    const [opened] = (await allTabs(chrome)).filter(t => !had.includes(t));
    assert.deepEqual(await place(chrome, opened).then(p => [p.windowId === chrome.window, p.active]), [true, true], 'where the user\'s click left it');
    assert.equal(await chrome.js(`return __in.working.has(${opened}) || __in.byAgents.has(${opened})`), false);
    // The agent's own click there still counts as the agent's
    await chrome.js(`await chrome.tabs.update(${mine}, { active: true })`);
    await sleep(1700);
    const { effect } = await chrome.op('page.act', { id: mine, action: 'click', ref: link });
    assert.equal(effect.openedTabs?.length, 1, JSON.stringify(effect));
  } finally { await chrome.close(); deaf.close(); }
});

test('a tab the user goes to in the very moment it is moved comes back selected', async () => {
  const chrome = await openChrome();
  try {
    for (const agentTab of [false, true]) {
      const tab = await chrome.open(`${site.url}/list.html`);
      const before = await place(chrome, tab);
      await chrome.op('stage.take', { id: tab, agentTab, noHelper: true });
      // The user selects it as the move is asked for
      await chrome.js(`const real = chrome.tabs.move; chrome.tabs.move = async (...a) => { chrome.tabs.move = real; await chrome.tabs.update(${tab}, { active: true }); return real.apply(chrome.tabs, a); }`);
      await chrome.op('stage.show', { id: tab });
      const now = await place(chrome, tab);
      assert.deepEqual([now.windowId, now.index, now.active], [before.windowId, before.index, true], agentTab ? 'an agent\'s' : 'the user\'s');
      await chrome.op('stage.release', { id: tab });
      await chrome.closeTab(tab);
    }
  } finally { await chrome.close(); }
});

test('a note read before a change is not written after it', async () => {
  const chrome = await openChrome();
  try {
    const tab = await openHidden(chrome, 'controls');
    await chrome.op('tabs.marks', { working: [tab], shown: [] });
    await sleep(600);
    const inside = await chrome.js(`const real = chrome.tabs.query; let go; const held = new Promise(d => { go = d; });
      chrome.tabs.query = async q => { const r = await real.call(chrome.tabs, q); if (q.windowId) await held; return r; };
      __in.noteMarks(); await new Promise(d => setTimeout(d, 450)); __in.noteMarks(); chrome.tabs.query = real; go(); await new Promise(d => setTimeout(d, 60));
      return (await chrome.storage.local.get('inside')).inside ?? null`);
    assert.equal(inside, null);
  } finally { await chrome.close(); }
});

test('reopening closed tabs gives the user their own, whatever agents opened and closed since', async () => {
  const chrome = await openChrome();
  try {
    const pages = () => chrome.js(`return (await chrome.tabs.query({})).filter(t => !t.url.startsWith('about:')).map(t => [t.windowId === ${chrome.window}, (t.url || t.pendingUrl).replace(/^.*\\//, '')])`);
    const reopen = async () => { await chrome.js('await chrome.sessions.restore()'); await sleep(1800); };
    const agentsVisit = async page => { const tab = await openHidden(chrome, page); await chrome.op('tabs.close', { id: tab }); await sleep(350); };
    for (const page of ['controls', 'targets']) { await chrome.closeTab(await chrome.open(`${site.url}/${page}.html?theirs`)); await sleep(200); }
    for (const page of ['drag', 'list']) await agentsVisit(page);
    await reopen();
    assert.deepEqual(await pages(), [[true, 'targets.html?theirs']]);
    await reopen();
    assert.deepEqual((await pages()).map(p => p[1]).sort(), ['controls.html?theirs', 'targets.html?theirs']);
    // One they choose from the list by itself is the one they get
    for (const page of ['drag', 'list']) await agentsVisit(page);
    await chrome.js("const s = (await chrome.sessions.getRecentlyClosed()).find(s => s.tab?.url.endsWith('drag.html')); await chrome.sessions.restore(s.tab.sessionId)");
    await sleep(1800);
    assert.ok((await pages()).some(p => p[1] === 'drag.html'));
    // So many of agents' that Chrome dropped the user's own
    await chrome.closeTab(await chrome.open(`${site.url}/words.html?dropped`));
    await sleep(300);
    const ids = await chrome.js(`const ids = []; for (let i = 0; i < 26; i++) ids.push((await chrome.tabs.create({ windowId: ${chrome.window}, url: '${site.url}/list.html?' + i, active: false })).id); return ids`);
    await sleep(1500);
    await chrome.op('tabs.marks', { working: ids, shown: [] });
    for (const id of ids) await chrome.op('tabs.close', { id });
    await sleep(800);
    assert.ok(!(await chrome.js('return JSON.stringify(await chrome.sessions.getRecentlyClosed())')).includes('dropped'));
    await reopen();
    assert.ok((await pages()).some(p => p[1] === 'words.html?dropped'), JSON.stringify(await pages()));
  } finally { await chrome.close(); }
});

test('with no window of the user\'s open, a popup that closes leaves the page that opened it', async () => {
  const chrome = await openChrome();
  try {
    const tab = await openHidden(chrome, 'targets');
    await chrome.js(`globalThis.__kept = chrome.windows.getAll; chrome.windows.getAll = async q => (await __kept.call(chrome.windows, q)).filter(w => w.id !== ${chrome.window})`);
    await chrome.js("const w = await chrome.windows.create({ url: 'about:blank', type: 'popup' }); await new Promise(d => setTimeout(d, 200)); await chrome.windows.remove(w.id)");
    await sleep(500);
    assert.ok(await place(chrome, tab));
  } finally { await chrome.close(); }
});

test('closed tabs that go from Chrome\'s list without coming back open nothing', async () => {
  const chrome = await openChrome();
  try {
    // chrome.sessions as it is after the user deleted history: the entries are gone and no tab came
    await chrome.js("globalThis.__list = null; const real = chrome.sessions.getRecentlyClosed; chrome.sessions.getRecentlyClosed = async () => __list ?? real.call(chrome.sessions); globalThis.__restored = 0; const back = chrome.sessions.restore; chrome.sessions.restore = async (...a) => { __restored++; return back.apply(chrome.sessions, a); }");
    await chrome.closeTab(await chrome.open(`${site.url}/controls.html?theirs`));
    await sleep(300);
    const tab = await openHidden(chrome, 'drag');
    await chrome.op('tabs.close', { id: tab });
    await sleep(900);
    const before = (await allTabs(chrome)).length;
    await chrome.js("const all = await chrome.sessions.getRecentlyClosed(); __list = all.filter(s => s.tab?.url.endsWith('?theirs')); await __in.lookAtClosed()");
    assert.deepEqual([await chrome.js('return __restored'), (await allTabs(chrome)).length], [0, before], 'the newest deleted');
    await chrome.js('__list = []; await __in.lookAtClosed()');
    assert.deepEqual([await chrome.js('return __restored'), (await allTabs(chrome)).length], [0, before], 'all of them cleared');
  } finally { await chrome.close(); }
});

// The user has Chrome open the pages of last time. An agent's tab is in the hidden window when Chrome ends.
for (const how of ['quits', 'crashes', 'loses the user\'s last window']) {
  test(`when Chrome ${how}, the user's pages come back and the agents' window does not`, async () => {
    const root = mkdtempSync(join(process.env.EBU_TEST_TMP || tmpdir(), 'ebu-restart-'));
    const profile = join(root, 'profile');
    let chrome = await openChrome({ profile });
    try {
      const { dir } = chrome;
      const mine = await chrome.open(`${site.url}/frame-login.html`, { active: true });
      await chrome.op('tabs.navigate', { id: mine, url: `${site.url}/targets.html` });
      await openHidden(chrome, 'controls'); // an agent's
      const lent = await chrome.open(`${site.url}/drag.html`); // the user's, there for one step
      await show(chrome, lent, false);
      if (how === 'loses the user\'s last window') await chrome.op('stage.release', { id: lent });
      await sleep(3500); // Chrome writes its session a moment later
      if (how === 'quits') await chrome.close({ keep: true });
      else if (how === 'crashes') {
        // On a busy computer it can take a minute to be gone, and until then it holds the profile
        const ended = new Promise(done => chrome.proc.once('exit', done));
        chrome.proc.kill('SIGKILL');
        await ended;
      } else {
        await chrome.js(`await chrome.windows.remove(${chrome.window})`).catch(() => {});
        for (let i = 0; i < 100 && chrome.proc.exitCode === null; i++) await sleep(100);
        if (chrome.proc.exitCode === null) await chrome.close({ keep: true });
      }
      await sleep(1500); // its last processes let go of the profile
      const first = chrome;
      chrome = await openChrome({ profile, extension: dir, args: ['--restore-last-session'], window: false });
      await sleep(3500);
      const back = await addresses(chrome);
      assert.ok(!JSON.stringify(back).includes('stage.html'), `no window of the agents': ${JSON.stringify(back)}`);
      // After a crash Chrome asks before it opens anything, so there is nothing to compare then
      if (how !== 'crashes') {
        assert.ok(JSON.stringify(back).includes('targets.html') && JSON.stringify(back).includes('drag.html'), `the user's pages are back: ${JSON.stringify(back)}`);
        assert.ok(!JSON.stringify(back).includes('controls.html'), `the agent's page closed: ${JSON.stringify(back)}`);
        const [tab] = await chrome.js("return (await chrome.tabs.query({})).filter(t => t.url.endsWith('targets.html')).map(t => t.id)");
        assert.ok(await chrome.main(tab, 'history.length') > 1, 'with its history');
      }
      first.forget();
    } finally { await chrome.close(); for (let i = 0; i < 20; i++) { try { rmSync(root, { recursive: true, force: true }); break; } catch { await sleep(500); } } }
  });
}
