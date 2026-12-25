// Two Chrome profiles, one of them closed: a call that names it starts it out of sight, and no other stands in for it
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromePath, openChrome, servePages, sleep } from '../extension/chrome.mjs';
import { Client, text } from '../program/fakes.mjs';
import { startLab } from './lab.mjs';

let lab, pages, client;
const data = mkdtempSync(join(process.env.EBU_TEST_ROOT ?? tmpdir(), 'ebu-profiles-'));

before(async () => {
  pages = await servePages([], { '/one': '<!doctype html><title>One</title>Page one', '/two': '<!doctype html><title>Two</title>Page two' });
  mkdirSync(join(data, 'Default'), { recursive: true });
  lab = await startLab({
    profile: data,
    env: { EBU_CHROME: chromePath(), EBU_CHROME_ARGS: JSON.stringify([`--user-data-dir=${data}`]), EBU_FAST: '' },
    // The second profile gets the extension in a run of its own, the way a person adds it: what the debugging protocol loads is
    // gone at the next start
    prepare: async open => {
      const chrome = await open({ args: ['--profile-directory=Profile 1'] });
      await chrome.developerMode();
      await chrome.link.send('Extensions.uninstall', { id: chrome.id });
      const page = await chrome.link.send('Target.createTarget', { url: 'chrome://extensions/' });
      const at = await chrome.link.attach(page.targetId);
      await sleep(1500);
      const answered = new Promise(done => execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(import.meta.dirname, 'folder.ps1'), String(chrome.pid), chrome.dir], (error, out) => done(out.trim())));
      const loaded = await chrome.link.send('Runtime.evaluate', { expression: "new Promise(done => chrome.developerPrivate.loadUnpacked({ failQuietly: true, populateError: true }, error => done(JSON.stringify(error ?? null))))", awaitPromise: true, returnByValue: true, userGesture: true }, at);
      assert.equal(loaded.result.value, 'null', `${await answered}: ${JSON.stringify(loaded)}`);
      await sleep(12000); // Chrome writes its settings down after a while
      await chrome.close({ keep: true });
    },
    chrome: { args: ['--profile-directory=Default'] },
  });
  client = new Client(lab.env, lab.exe);
  await client.init();
  for (let i = 0; i < 100; i++, await sleep(200)) if ((await client.call('status')).structuredContent.profiles.some(p => p.open)) break;
  // The one the extension was added to first is the default until another is chosen. Chrome writes the new one down after a while.
  let said;
  for (let i = 0; i < 40; i++, await sleep(500)) { said = spawnSync(lab.exe, ['profile', 'Person 1'], { env: lab.env, encoding: 'utf8' }); if (said.status === 0) break; }
  assert.equal(said.status, 0, said.stdout + said.stderr);
});
after(async () => {
  client?.kill(); pages?.close();
  await lab?.stop();
  for (let i = 0; i < 10; i++) { try { rmSync(data, { recursive: true, force: true }); break; } catch { await sleep(300); } }
});

test('a closed profile is started with nothing to see, works beside the open one, and changes nothing for calls that name none', async t => {
  await lab.desktop.shown(); await lab.desktop.front();
  const first = await client.call('open_tab', { url: `${pages.url}/one` });
  assert.ok(!first.isError, text(first));
  const status = (await client.call('status')).structuredContent;
  t.diagnostic(JSON.stringify(status.profiles));
  const closed = status.profiles.find(p => !p.open);
  assert.ok(closed?.extension, 'the second profile is listed, with its extension');
  const began = Date.now();
  const second = await client.call('open_tab', { url: `${pages.url}/two`, profile: closed.name });
  t.diagnostic(`started in ${Date.now() - began} ms`);
  assert.ok(!second.isError, text(second));
  assert.equal(second.structuredContent.profile.name, closed.name);
  const tab = second.structuredContent.tab;
  assert.match(text(await client.call('read_page', { tab })), /Page two/);
  assert.ok(!(await client.call('screenshot', { tab })).isError);
  assert.match(text(await client.call('read_page', { tab: first.structuredContent.tab })), /Page one/);
  const listed = await client.call('list_tabs');
  assert.notEqual(listed.structuredContent.profile.name, closed.name);
  assert.ok(!listed.structuredContent.windows.flatMap(w => w.tabs).some(x => x.tab === tab));
  // The agents' window is made minimized, which is outside every monitor, and a window there can only show as a button in the taskbar
  const seen = (await lab.desktop.shown()).filter(w => !w.covered), outside = w => w.place[0] <= -32000 && w.place[1] <= -32000 && !w.painted;
  for (const w of seen.filter(outside)) t.diagnostic(`minimized and not yet out of sight for ${w.ms} ms: ${w.title}`);
  assert.deepEqual(seen.filter(w => w.ms > (outside(w) ? 100 : 16)), [], 'nothing of it could be seen');
  assert.deepEqual(await lab.desktop.front(), []);
  for (const at of [tab, first.structuredContent.tab]) assert.ok(!(await client.call('close_tab', { tab: at })).isError);
});
