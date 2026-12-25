// Agents' tabs out of the user's sight, with the real program, helper and Chrome: drawn, usable and never seen
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { servePages, sleep } from '../extension/chrome.mjs';
import { repo } from '../program/fakes.mjs';
import { Agent, pixel } from './agent.mjs';
import { startLab } from './lab.mjs';

let lab, site, agent, chrome, user, desk;
const held = []; // answers of the page that never finishes
before(async () => {
  site = await servePages([join(repo, 'tests', 'extension', 'pages')], { '/endless.html': (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.write('<title>endless</title><p>First words</p>'); held.push(res); } });
  lab = await startLab();
  ({ browser: chrome, desktop: desk } = lab);
  user = await chrome.js(`return (await chrome.tabs.query({ windowId: ${chrome.window} }))[0].id`);
  agent = await new Agent(lab.exe, lab.env).start();
  await agent.call('list_tabs');
  await sleep(1000);
  await desk.front(); await desk.shown();
});
after(async () => { for (const r of held) r.end(); agent?.close(); await lab?.stop(); site?.close(); });

const id = tab => Number(tab.slice(1));
const at = tab => chrome.js(`const t = await chrome.tabs.get(${typeof tab === 'string' ? id(tab) : tab}); return { hidden: t.windowId !== ${chrome.window}, index: t.index, active: t.active }`);
const tabs = () => chrome.js("return (await chrome.tabs.query({})).filter(t => !t.url.includes('stage.html')).map(t => t.id)");
// Nothing of Chrome was to be seen, nothing came to the front, and the user's tab stayed selected
// flash passes over the moment a page's own popup shows before the helper can have it out of sight, by the popup's width
async function unseen({ flash = 0 } = {}) {
  // A window changes far more of its place than something else on the screen, such as a blinking cursor
  assert.deepEqual((await desk.shown()).filter(w => w.part > 0.02 && !(w.ms < 300 && w.place[2] <= flash)), [], 'the screen showed nothing of any window');
  assert.deepEqual(await desk.front(), [], 'none came to the front');
  assert.equal((await at(user)).active, true, 'the user\'s tab is still selected');
}

test('a page opens out of sight in one step, and a link in it opens once, there too', async () => {
  const tab = await agent.open(`${site.url}/targets.html`);
  assert.equal((await at(tab)).hidden, true);
  const before = await tabs();
  const clicked = await agent.call('click', { tab, ref: await agent.ref(tab, 'Plain new tab link') });
  await sleep(1000);
  const added = (await tabs()).filter(t => !before.includes(t));
  assert.equal(added.length, 1, clicked.text);
  assert.ok(clicked.text.includes(`Opened t${added[0]}`), clicked.text);
  assert.equal((await at(added[0])).hidden, true);
  for (const color of [120, 60]) {
    await chrome.main(id(tab), `(document.body.style.background = 'rgb(10,${color},30)')`);
    const shot = await agent.call('screenshot', { tab });
    assert.deepEqual(pixel(shot.image, 480, 5), [10, color, 30], 'the picture shows the page as it is now');
  }
  await unseen();
  assert.ok((await agent.call('close_tab', { tab })).ok);
  assert.ok((await agent.call('close_tab', { tab: `t${added[0]}` })).ok, 'the agent closes what its click opened');
  await sleep(1500);
  assert.equal((await chrome.js('return chrome.windows.getAll()')).length, 1, 'the window goes with its last tab');
  await unseen(); // closing is not to be seen either
});

test('two agents\' pages load at once, each drawn, and one that never finishes lets go', async () => {
  const other = await new Agent(lab.exe, lab.env).start();
  const t0 = Date.now();
  const [endless, list] = await Promise.all([agent.call('open_tab', { url: `${site.url}/endless.html` }).then(r => ({ ...r, ms: Date.now() - t0 })), (async () => {
    await sleep(600);
    const t1 = Date.now(); const tab = await other.open(`${site.url}/list.html`);
    const scrolled = await other.call('scroll', { tab, direction: 'bottom' });
    return { tab, scrolled, ms: Date.now() - t1 };
  })()]);
  assert.match(list.scrolled.text, /"Row (21|41)"/, 'drawn while the other one still loads');
  assert.ok(list.ms < 6000, `it did not wait for the other: ${list.ms} ms`);
  assert.match(endless.text, /still loading/);
  assert.ok(endless.ms < 20000, `${endless.ms} ms`);
  const tab = /\bt\d+/.exec(endless.text)[0];
  assert.match((await agent.call('read_page', { tab })).text, /First words/);
  await unseen();
  await agent.call('close_tab', { tab }); await other.call('close_tab', { tab: list.tab });
  other.close();
});

test('a sign-in popup works through to the page that opened it, and never takes the front', async () => {
  const tab = await agent.open(`${site.url}/sign-in.html`);
  const before = await tabs();
  const clicked = await agent.call('click', { tab, ref: await agent.ref(tab, 'Sign in with Example'), real: true });
  await sleep(1200);
  const [popup] = (await tabs()).filter(t => !before.includes(t));
  assert.ok(popup, clicked.text);
  assert.equal(await chrome.js(`return (await chrome.windows.get((await chrome.tabs.get(${popup})).windowId)).type`), 'popup', 'still a window of its own');
  const p = `t${popup}`;
  assert.ok((await agent.call('fill', { tab: p, fields: [{ ref: await agent.ref(p, 'Email'), value: 'dana@example.com' }] })).ok);
  assert.match((await agent.call('click', { tab: p, ref: await agent.ref(p, 'Continue') })).text, new RegExp(`The tab closed after that\\. The page that opened it is ${tab}`));
  assert.match((await agent.call('wait_for', { tab, text: 'Signed in as dana@example.com', timeout_s: 5 })).text, /Watch ended/);
  await unseen({ flash: 520 });
  await agent.call('close_tab', { tab });
});

test('a video plays without sound and shows the second asked for', async () => {
  const tab = await agent.open(`${site.url}/video.html`);
  const waiting = agent.call('wait_for', { tab, text: 'The film is over', on_screen: true, timeout_s: 45 });
  await sleep(1500);
  const made = await chrome.main(id(tab), 'make()'), waited = await waiting;
  assert.ok(made > 4, `the film: ${made}. While it was made, the agent heard: ${waited.text}`);
  const film = { 1: await chrome.main(id(tab), 'greenAt(1)'), 3: await chrome.main(id(tab), 'greenAt(3)') };
  assert.ok(film[3] - film[1] > 50, JSON.stringify(film));
  assert.match((await agent.call('click', { tab, ref: await agent.ref(tab, 'button "Play"') })).text, /plays without sound/);
  for (const second of [1, 3]) {
    const shot = await agent.call('screenshot', { tab, video_s: second });
    assert.match(shot.text, new RegExp(`The video at ${second}(\\.\\d+)? s of`));
    const green = pixel(shot.image, 100, 60)[1];
    assert.ok(Math.abs(green - film[second]) < 6, `second ${second} is green ${green}, in the film ${film[second]}`);
  }
  await chrome.main(id(tab), '(v.currentTime = 0, v.play())');
  const start = await chrome.main(id(tab), 'v.currentTime');
  await agent.call('wait_for', { tab, text: 'never there', on_screen: true, timeout_s: 3 });
  const now = await chrome.main(id(tab), 'v.currentTime');
  assert.ok(now - start > 1.5, `it ran on from ${start} to ${now}`);
  await unseen();
  await agent.call('close_tab', { tab });
});

test('a tab shown to the user stays theirs, also after its agent acts on it, and goes back to its place each time', async () => {
  const other = await new Agent(lab.exe, lab.env).start();
  const tab = await agent.open(`${site.url}/targets.html`);
  await chrome.main(id(tab), "(window.mark = 'same page')");
  assert.match((await agent.call('show_tab', { tab })).text, /in the user's window at position 2 and stays open/);
  assert.deepEqual(await at(tab), { hidden: false, index: 1, active: false });
  assert.equal(await chrome.main(id(tab), 'window.mark'), 'same page');
  // Looking changes nothing, and it goes back to its place
  await agent.call('screenshot', { tab });
  await agent.call('read_page', { tab });
  assert.deepEqual(await at(tab), { hidden: false, index: 1, active: false });
  assert.match((await agent.call('list_tabs')).text, new RegExp(`${tab} \\| yours, shown to the user`));
  assert.match((await other.call('list_tabs')).text, new RegExp(`${tab} \\| user`));
  assert.equal((await other.call('close_tab', { tab })).ok, false, 'to another agent it is the user\'s');
  const refused = await agent.call('click', { tab, ref: 'e1' });
  assert.ok(!refused.ok, refused.text);
  const acted = await agent.call('click', { tab, ref: await agent.ref(tab, 'button "Save"') });
  assert.ok(acted.ok && !/will close/.test(acted.text), acted.text);
  assert.match((await agent.call('list_tabs')).text, new RegExp(`${tab} \\| yours, shown to the user`));
  assert.deepEqual(await at(tab), { hidden: false, index: 1, active: false });
  assert.deepEqual(await chrome.main(id(tab), 'hits'), ['save']);
  await agent.call('close_tab', { tab });
  const direct = await agent.call('open_tab', { url: `${site.url}/drag.html`, for_user: true });
  const mine = /\bt\d+/.exec(direct.text)[0];
  assert.match(direct.text, /in the user's window at position 2/);
  assert.deepEqual(await at(mine), { hidden: false, index: 1, active: false });
  await agent.call('close_tab', { tab: mine });
  other.close();
  await unseen();
});

// The last one, since it ends the Chrome the others use
test('after a crash with a tab of the user\'s and one of an agent\'s in the agents\' window, the user\'s comes back and the agent\'s is gone', async t => {
  const mine = await chrome.open(`${site.url}/frame-login.html`);
  await chrome.op('tabs.navigate', { id: mine, url: `${site.url}/targets.html?theirs` });
  await agent.open(`${site.url}/controls.html`);
  agent.call('wait_for', { tab: `t${mine}`, text: 'never there', on_screen: true, timeout_s: 20 }).catch(() => {});
  await sleep(6000); // Chrome writes its session a moment later
  assert.equal((await at(mine)).hidden, true, 'both are in the agents\' window');
  chrome = await lab.crash();
  await sleep(6000);
  t.diagnostic(`shown after the restart: ${JSON.stringify((await desk.shown()).map(w => [w.title, w.ms, w.part, w.place]))}`);
  const now = await chrome.js('return (await chrome.windows.getAll({ populate: true })).map(w => w.tabs.map(t => t.url || t.pendingUrl))');
  assert.equal(now.flat().filter(u => u.endsWith('targets.html?theirs')).length, 1, `the user's page is there once: ${JSON.stringify(now)}`);
  assert.ok(!now.flat().some(u => /controls\.html|stage\.html/.test(u)), `nothing of the agents' is: ${JSON.stringify(now)}`);
  const [back] = await chrome.js("return (await chrome.tabs.query({})).filter(t => t.url.endsWith('targets.html?theirs')).map(t => t.id)");
  assert.ok(await chrome.main(back, 'history.length') > 1, 'with its history');
  assert.match((await agent.call('list_tabs')).text, new RegExp(`t${back} \\| user`));
});
