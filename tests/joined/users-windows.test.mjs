// Windows of the user's that come up while agents' windows do: with a title like the extension's own, at the place of a popup, and
// while the helper dies. Each has to show as Chrome made it.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { chromePath, servePages, sleep } from '../extension/chrome.mjs';
import { Agent } from './agent.mjs';
import { startLab } from './lab.mjs';

let lab, site, agent, chrome, desk, hands;
const answers = [], tell = line => new Promise(done => { answers.push(done); hands.stdin.write(`${line}\n`); });
before(async () => {
  site = await servePages([], {
    '/named': (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><title>${decodeURIComponent(req.url.split('?')[1])}</title>a page of the user's`); },
    '/work': '<!doctype html><title>work</title><button id=go>Sign in</button><script>go.onclick = () => window.open("/provider", "provider", "popup,width=480,height=560")</script>',
    '/plain': '<!doctype html><title>plain</title><button>Do nothing</button>',
    '/provider': '<!doctype html><title>provider</title><button>Continue</button>',
  });
  lab = await startLab();
  ({ browser: chrome, desktop: desk } = lab);
  agent = await new Agent(lab.exe, lab.env).start();
  await agent.call('list_tabs');
  hands = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(import.meta.dirname, 'windows.ps1')], { windowsHide: true });
  createInterface({ input: hands.stdout }).on('line', line => answers.shift()?.(JSON.parse(line)));
  await sleep(1000);
});
after(async () => { agent?.close(); hands?.kill(); await lab?.stop(); site?.close(); });

const open = (title, at = { left: 760, top: 340, width: 420, height: 320 }, type = 'normal') => chrome.js(`return (await chrome.windows.create({ url: ${JSON.stringify(`${site.url}/named?${encodeURIComponent(title)}`)}, type: '${type}', focused: false, ...${JSON.stringify(at)} })).id`);
const close = id => chrome.js(`await chrome.windows.remove(${id})`);
// How the user's window stands on the desktop, and how long it took to stand so
async function shows(title, limit = 6000) {
  const from = Date.now();
  let seen, all;
  do {
    all = await desk.windows(chrome.pid);
    seen = all.filter(w => [title, `${title} - Google Chrome`].includes(w.title));
    if (seen.length === 1 && seen[0].visible && !seen[0].clear && !seen[0].tool) return Date.now() - from;
    await sleep(50);
  } while (Date.now() - from < limit);
  assert.fail(`"${title}" does not show as it should: ${JSON.stringify(all)}`);
}

test('a window of the user\'s with a title like the extension\'s own shows, and goes on showing while pages are drawn and let go', async t => {
  const titles = ['Easy Browser Use releases', 'Easy Browser Use 12345678 downloads', 'Easy Browser Use'];
  const took = [];
  for (const [i, title] of titles.entries()) {
    // The agents' window for this page and the user's come up together
    const [tabs, id] = await Promise.all([Promise.all([1, 2].map(() => agent.open(`${site.url}/work`))), sleep(i * 40).then(() => open(title))]);
    took.push(await shows(title));
    for (const tab of tabs) await agent.call('screenshot', { tab });
    await shows(title, 200);
    await sleep(3500); // the pages are let go
    await shows(title, 200);
    for (const tab of tabs) await agent.call('close_tab', { tab });
    await sleep(500);
    await shows(title, 200);
    await close(id);
  }
  t.diagnostic(`shown after ${took.join(', ')} ms`);
});

test('a window of the user\'s at the place of an agent\'s popup shows', async t => {
  const took = [];
  for (let i = 0; i < 4; i++) {
    const tab = await agent.open(`${site.url}/work`);
    const ref = await agent.ref(tab, 'Sign in');
    const before = await chrome.js('return (await chrome.windows.getAll()).map(w => w.id)');
    // Every other time it has the popup's own size and place
    const at = i % 2 ? { left: 0, top: 0, width: 496, height: 633 } : { left: 30, top: 30, width: 496, height: 633 };
    const [, id] = await Promise.all([agent.call('click', { tab, ref, real: true }), sleep(300 + i * 60).then(() => open(`mine ${i}`, at, 'popup'))]);
    took.push(await shows(`mine ${i}`));
    const popups = await chrome.js(`return (await chrome.windows.getAll({ windowTypes: ['popup'] })).filter(w => !${JSON.stringify(before)}.includes(w.id) && w.id !== ${id}).length`);
    assert.equal(popups, 1, 'the page opened its popup');
    await sleep(3500);
    await shows(`mine ${i}`, 200);
    await agent.call('close_tab', { tab });
    await close(id);
    await chrome.js(`for (const w of await chrome.windows.getAll({ windowTypes: ['popup'] })) await chrome.windows.remove(w.id)`);
  }
  t.diagnostic(`shown after ${took.join(', ')} ms`);
});

test('popups of three agents at one place and moment each go out of sight, and each stays the one its agent works in', async t => {
  const agents = [agent, ...await Promise.all([1, 2].map(() => new Agent(lab.exe, lab.env).start()))];
  for (let i = 0; i < 3; i++) {
    const pages = await Promise.all(agents.map(async a => { const tab = await a.open(`${site.url}/work`); return { a, tab, ref: await a.ref(tab, 'Sign in') }; }));
    await desk.shown(); await desk.front();
    const mine = open(`mine too ${i}`, { left: 0, top: 0, width: 496, height: 633 }, 'popup');
    const [, ...clicks] = await Promise.all([mine, ...pages.map(({ a, tab, ref }) => a.call('click', { tab, ref, real: true }))]);
    assert.deepEqual(clicks.filter(c => !c.ok).map(c => c.text), [], 'each agent\'s click opened its popup');
    await shows(`mine too ${i}`);
    await sleep(4000);
    const popups = (await desk.windows(chrome.pid)).filter(w => w.title.startsWith('provider'));
    assert.equal(popups.length, 3);
    assert.deepEqual(popups.filter(w => w.visible && !w.clear), [], 'none of them can be seen');
    const seen = (await desk.shown()).filter(w => !w.title.startsWith('mine too'));
    t.diagnostic(`seen for ${seen.map(w => `${w.ms} ms${w.painted ? '' : ' unpainted'}`).join(', ') || 'no time'}, in front ${JSON.stringify(await desk.front())}`);
    // Each agent reads and draws its own
    for (const { a, tab } of pages) {
      const own = (await a.call('list_tabs')).text.split('\n').filter(l => /\| yours \|/.test(l) && /provider/.test(l)).map(l => /\bt\d+/.exec(l)[0]);
      assert.equal(own.length, 1, `one popup is this agent's: ${own}`);
      await chrome.main(Number(own[0].slice(1)), '(window.drawn = 0, function draw() { drawn++; requestAnimationFrame(draw); }())');
      assert.ok((await a.call('screenshot', { tab: own[0] })).ok);
      assert.ok(await chrome.main(Number(own[0].slice(1)), 'drawn') > 0, 'its own window was drawn');
      await a.call('close_tab', { tab: own[0] }); await a.call('close_tab', { tab });
    }
    await shows(`mine too ${i}`, 200);
    await chrome.js(`for (const w of await chrome.windows.getAll({ windowTypes: ['popup'] })) await chrome.windows.remove(w.id)`);
  }
  for (const a of agents.slice(1)) a.close();
});

test('a window of the user\'s that comes up as the helper dies shows with the next one', async t => {
  const took = [];
  for (let i = 0; i < 4; i++) {
    const tab = await agent.open(`${site.url}/work`); // a page drawn, so a new window is held back until it is known whose it is
    const helper = Number(/.*helper ready (\d+)/s.exec(lab.log('server.log'))[1]);
    const [id] = await Promise.all([open(`survivor ${i}`), sleep(15 + i * 30).then(() => process.kill(helper))]);
    took.push(await shows(`survivor ${i}`, 10000));
    await sleep(1500);
    await shows(`survivor ${i}`, 200);
    await agent.call('close_tab', { tab });
    await close(id);
  }
  t.diagnostic(`shown after ${took.join(', ')} ms`);
});

test('a window of the user\'s that a helper leaves out of sight comes back with the next one, and one hidden or minimized meanwhile stays so', async () => {
  for (const how of ['leave', 'hide', 'minimize']) {
    let tab, drawn, id, window;
    // The extension says within some 30 ms that the window is the user's, so it can take many tries to end the helper before that
    for (let i = 0; i < 20 && !window; i++) {
      if (tab) { await close(id); await drawn; await agent.call('close_tab', { tab }); }
      tab = await agent.open(`${site.url}/work`);
      const helper = Number(/.*helper ready (\d+)/s.exec(lab.log('server.log'))[1]);
      drawn = agent.call('run_script', { tab, code: 'await new Promise(done => setTimeout(done, 6000))' }); // a window is looked for meanwhile
      await sleep(800);
      const held = tell(`held ${chrome.pid} ${helper} ${how}`);
      await sleep(100);
      id = await open(`kept ${how}`); window = await held;
    }
    assert.ok(window, `in 20 tries it was out of sight once when the helper ended, ${how}`);
    const now = async () => (await tell(`list ${chrome.pid}`)).find(w => w.id === window);
    if (how === 'leave') await shows('kept leave', 6000);
    else {
      for (let i = 0; i < 120 && (await now()).clear; i++) await sleep(50);
      await sleep(3000);
      const { clear, visible, minimized } = await now();
      assert.deepEqual({ clear, visible, minimized }, { clear: false, visible: how === 'minimize', minimized: how === 'minimize' }, how);
    }
    // The helper takes it off the record right after it has seen the window as it was
    const record = join(lab.state, `window-${window}.json`);
    for (let i = 0; i < 20 && existsSync(record); i++) await sleep(50);
    assert.ok(!existsSync(record), 'nothing of it is on record any more');
    await close(id);
    await drawn;
    await agent.call('close_tab', { tab });
  }
});

// Another browser is nothing to an agent: a second Chrome with a folder of its own, Edge, and the one EBU_OTHER_BROWSER names
const others = [['a second Chrome', chromePath()], ['Edge', join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')], ['another browser', process.env.EBU_OTHER_BROWSER ?? '']].filter(([, exe]) => existsSync(exe));
for (const [what, exe] of others) {
  test(`a new window of ${what} is left as it is, and keeps the front, while a page is pressed and drawn`, async t => {
    const data = mkdtempSync(join(process.env.EBU_TEST_ROOT ?? tmpdir(), 'ebu-other-'));
    const start = title => spawn(exe, [`--user-data-dir=${data}`, '--no-first-run', '--no-default-browser-check', '--disable-sync', '--window-size=420,320', '--window-position=760,340', '--new-window', `${site.url}/named?${encodeURIComponent(title)}`], { stdio: 'ignore' });
    const was = (await tell('now')).id;
    const other = start('first'), windows = () => tell(`list ${other.pid}`);
    try {
      for (let i = 0; i < 100 && !(await windows()).some(w => w.visible && w.title.startsWith('first')); i++) await sleep(100);
      const tab = await agent.open(`${site.url}/plain`), ref = await agent.ref(tab, 'Do nothing');
      const old = new Set((await windows()).map(w => w.id)), changed = [], front = [];
      for (let i = 0; i < 4; i++) {
        // After a real press for two seconds, and while a window for agents is on its way, one that takes the front could be theirs
        const work = i % 2 ? agent.open(`${site.url}/plain`) : agent.call('click', { tab, ref, real: true });
        if (i % 2 === 0) await work;
        start(`new ${i}`);
        let mine, raised;
        for (let end = Date.now() + 10000; Date.now() < end; await sleep(5)) {
          const now = (await windows()).find(w => mine ? w.id === mine.id : !old.has(w.id));
          if (!now) continue;
          if (!mine) { mine = now; end = Date.now() + 2500; }
          if (now.clear) changed.push(`new ${i}: ${JSON.stringify(now)}`);
          if (now.visible && !raised) { raised = await tell(`raise ${now.id}`); await sleep(250); if (raised) front.push((await tell('now')).id === now.id); }
        }
        assert.ok(mine, 'its window came');
        old.add(mine.id);
        const opened = await work;
        if (i % 2) await agent.call('close_tab', { tab: opened });
      }
      t.diagnostic(`kept the front ${front.filter(Boolean).length} of ${front.length} times`);
      assert.deepEqual(changed, []);
      assert.ok(front.length > 1 && front.every(Boolean), `kept the front: ${front}`);
      await agent.call('close_tab', { tab });
    } finally {
      await tell(`raise ${was}`);
      spawnSync('taskkill.exe', ['/PID', String(other.pid), '/T', '/F'], { windowsHide: true }); // Edge leaves processes that hold its folder
      for (let i = 0; i < 20; i++) { try { rmSync(data, { recursive: true, force: true }); break; } catch { await sleep(300); } }
    }
  });
}
