import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { extensionBuild } from '../common.mjs';
import { errorText } from '../messages.mjs';
import { Client, VERSION, removeTestDirs, serverDir, started as running, testEnv, text } from './fakes.mjs';
import { FakeExtension } from './fake-extension.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const started = [];
const serverPid = env => JSON.parse(readFileSync(join(env.EBU_STATE_DIR, 'server.json'), 'utf8')).pid;
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

function setup(extra) {
  const t = testEnv(extra);
  started.push(t);
  return t;
}

after(async () => {
  for (const thing of running) { try { thing.kill(); } catch {} }
  for (const { env } of started) {
    try { process.kill(serverPid(env)); } catch {}
  }
  await sleep(500); // the processes let go of their logs and state
  removeTestDirs();
});

test('initialize and tools/list answer at once, with no server running', async () => {
  const { env } = setup();
  const client = new Client(env);
  const t0 = Date.now();
  const init = await client.init();
  const list = await client.request('tools/list', {});
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
  assert.equal(init.result.serverInfo.name, 'easy-browser-use');
  assert.equal(list.result.tools.length, 19);
  for (const tool of list.result.tools) assert.ok(tool.description && tool.inputSchema && tool.annotations, tool.name);
  client.kill();
});

test('a call starts the server, reaches the extension, and lists tabs in tab-bar order', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const r = await client.call('list_tabs');
  assert.ok(!r.isError, text(r));
  assert.deepEqual(r.structuredContent.windows[0].tabs.map(t => t.tab), ['t101', 't102']);
  assert.equal(r.structuredContent.windows[0].tabs[0].owner, 'user');
  client.kill(); extension.stop();
});

test('tab ownership: an agent closes its own tabs, not another agent\'s, and a user tab only with user_tab', async () => {
  const { env } = setup();
  const a = new Client(env); const b = new Client(env);
  await a.init(); await b.init();
  const extension = new FakeExtension(env).start();
  const opened = await a.call('open_tab', { url: 'https://example.com/' });
  const tab = opened.structuredContent.tab;
  const listed = await b.call('list_tabs');
  assert.equal(listed.structuredContent.windows[0].tabs.find(t => t.tab === tab).owner, 'agent');
  const refused = await b.call('close_tab', { tab });
  assert.ok(refused.isError && text(refused).startsWith('TAB_NOT_OWNED'), text(refused));
  const userRefused = await a.call('close_tab', { tab: 't101' });
  assert.ok(userRefused.isError && text(userRefused).startsWith('TAB_NOT_OWNED'));
  const closed = await a.call('close_tab', { tab });
  assert.ok(!closed.isError, text(closed));
  const userClosed = await a.call('close_tab', { tab: 't101', user_tab: true });
  assert.ok(!userClosed.isError, text(userClosed));
  a.kill(); b.kill(); extension.stop();
});

test('a killed server comes back on the next call, the native host reconnects, and the agent keeps its tab', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const tab = (await client.call('open_tab', { url: 'https://example.com/' })).structuredContent.tab;
  const first = serverPid(env);
  process.kill(first);
  await sleep(300);
  const t0 = Date.now();
  const r = await client.call('list_tabs');
  assert.ok(!r.isError, text(r));
  assert.notEqual(serverPid(env), first);
  assert.equal(r.structuredContent.windows[0].tabs.find(t => t.tab === tab).owner, 'yours');
  assert.ok(Date.now() - t0 < 8000, `recovery took ${Date.now() - t0} ms`);
  client.kill(); extension.stop();
});

test('an adapter killed mid-session: its tabs are closed after the grace period, and another agent can take one back first', async () => {
  const { env } = setup({ EBU_GRACE_MS: '3000' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const keep = (await a.call('open_tab', { url: 'https://a/' })).structuredContent.tab;
  const drop = (await a.call('open_tab', { url: 'https://b/' })).structuredContent.tab;
  a.kill();
  await sleep(300);
  const b = new Client(env); // the same agent after its harness restarted
  await b.init();
  const peek = await b.call('read_page', { tab: drop }); // reading does not take a tab over
  assert.ok(!peek.isError, text(peek));
  const acted = await b.call('click', { tab: keep, ref: 'e1' }); // acting does
  assert.ok(!acted.isError, text(acted));
  await sleep(4500); // well past the 3 s grace period, even on a loaded machine
  const tabs = (await b.call('list_tabs')).structuredContent.windows[0].tabs;
  assert.ok(tabs.some(t => t.tab === keep && t.owner === 'yours'), 'the tab taken back stays');
  assert.ok(!tabs.some(t => t.tab === drop), 'the left tab was closed');
  b.kill(); extension.stop();
});

test('no extension: a call fails fast with EXTENSION_NOT_CONNECTED', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const t0 = Date.now();
  const r = await client.call('list_tabs');
  assert.ok(r.isError && text(r).startsWith('EXTENSION_NOT_CONNECTED'), text(r));
  assert.ok(Date.now() - t0 < 15000, `took ${Date.now() - t0} ms`);
  client.kill();
});

test('download fetches in the page, saves to the named folder and confirms the file', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const folder = join(dir, 'Board');
  const r = await client.call('download', { tab: 't102', ref: 'e3', folder });
  assert.ok(!r.isError, text(r));
  assert.equal(r.structuredContent.path, join(folder, 'mission.ino'));
  assert.equal(readFileSync(join(folder, 'mission.ino'), 'utf8'), 'void setup() {}\nvoid loop() {}\n');
  assert.equal(r.structuredContent.how, 'page_fetch');
  if (process.platform === 'win32') assert.match(readFileSync(join(folder, 'mission.ino:Zone.Identifier'), 'utf8'), /ZoneId=3/);
  client.kill(); extension.stop();
});

test('a Save As raised by an agent click is answered and reported in the click result', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await client.call('status'); // starts the server and the helper
  const r = await client.call('click', { tab: 't102', ref: 'e9' });
  assert.ok(!r.isError, text(r));
  assert.equal(r.structuredContent.dialogs?.[0]?.kind, 'save', JSON.stringify(r.structuredContent));
  assert.ok(existsSync(r.structuredContent.dialogs[0].saved));
  client.kill(); extension.stop();
});

test('a Save As nobody\'s action raised is left alone', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  for (let i = 0; i < 25; i++) { const st = await client.call('status'); if (st.structuredContent.helper.running) break; await sleep(200); }
  writeFileSync(env.EBU_FAKE_DIALOG_TRIGGER, JSON.stringify({ id: 78, title: 'Docs - Google Chrome', rect: [0, 0, 1000, 800] }));
  let s;
  for (let i = 0; i < 25; i++) { s = await client.call('status'); if (s.structuredContent.dialogs.length) break; await sleep(200); }
  assert.equal(s.structuredContent.dialogs.length, 1);
  const helperLog = join(env.EBU_STATE_DIR, 'helper.log');
  assert.ok(!existsSync(helperLog) || !readFileSync(helperLog, 'utf8').includes('file_dialog.save'));
  client.kill(); extension.stop();
});

test('wait_for returns a watch id, and the next call catches the change', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await client.call('list_tabs'); // the server is up before the timed part, so its start cannot eat the watch's lead
  extension.fireWatchAfterMs = 2500;
  const first = await client.call('wait_for', { tab: 't102', text: 'Signed in', timeout_s: 1 });
  assert.ok(!first.isError, text(first));
  assert.equal(first.structuredContent.fired, false);
  const second = await client.call('wait_for', { watch: first.structuredContent.watch, timeout_s: 5 });
  assert.equal(second.structuredContent.fired, true);
  client.kill(); extension.stop();
});

test('upload sends the bytes to the extension for a file field', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const file = join(dir, 'launch.json');
  const r = await client.call('upload', { tab: 't102', ref: 'e4', paths: [file] });
  assert.ok(!r.isError, text(r));
  assert.equal(r.structuredContent.attached, 1);
  const sent = Buffer.concat([...extension.uploads.values()][0]).toString();
  assert.equal(sent, readFileSync(file, 'utf8'));
  client.kill(); extension.stop();
});

test('two servers started at once: one wins the pipe, the other exits', async () => {
  const { env } = setup();
  const { spawn } = await import('node:child_process');
  const { serverDir } = await import('./fakes.mjs');
  const one = spawn(process.execPath, [join(serverDir, 'server.mjs')], { env, stdio: 'ignore' });
  const two = spawn(process.execPath, [join(serverDir, 'server.mjs')], { env, stdio: 'ignore' });
  await sleep(1500);
  const running = [one, two].filter(c => c.exitCode === null);
  assert.equal(running.length, 1);
  assert.equal(serverPid(env), running[0].pid);
  running[0].kill();
});

test('a Save As from another window during an agent click is left alone, even with only one action in flight', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  extension.dialogWindow = { id: 79, title: 'Mail - Google Chrome', rect: [1920, 0, 1000, 800] };
  await client.call('status');
  const r = await client.call('click', { tab: 't102', ref: 'e9' });
  assert.ok(!r.isError, text(r));
  assert.equal(r.structuredContent.dialogs, undefined, JSON.stringify(r.structuredContent));
  const s = await client.call('status');
  assert.equal(s.structuredContent.dialogs.length, 1);
  client.kill(); extension.stop();
});

test('a file the page builds during a click is saved to Downloads and the click says where', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  extension.handlers['page.act'] = async (p, reply, error, fake) => {
    await fake.request('file.chunk', { transfer: 'ccap1', seq: 0, data: Buffer.from('generated').toString('base64'), last: true, name: 'report.csv', mime: 'text/csv' });
    reply({ effect: { did: 'clicked', download: { transfer: 'ccap1', name: 'report.csv', bytes: 9 } } });
  };
  const r = await client.call('click', { tab: 't102', ref: 'e5' });
  assert.ok(!r.isError, text(r));
  assert.equal(r.structuredContent.effect.download.saved, join(env.EBU_DOWNLOADS, 'report.csv'));
  assert.equal(readFileSync(join(env.EBU_DOWNLOADS, 'report.csv'), 'utf8'), 'generated');
  client.kill(); extension.stop();
});

test('an idle agent keeps its tabs through a server restart, since its adapter reconnects by itself', async () => {
  const { env } = setup({ EBU_GRACE_MS: '1500' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const tab = (await a.call('open_tab', { url: 'https://a/' })).structuredContent.tab;
  process.kill(serverPid(env));
  await sleep(4000); // longer than the grace period, with no call from the agent
  const tabs = (await a.call('list_tabs')).structuredContent.windows[0].tabs;
  assert.ok(tabs.some(t => t.tab === tab && t.owner === 'yours'), JSON.stringify(tabs));
  a.kill(); extension.stop();
});

test('a 300 KB upload goes through in chunks', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const file = join(dir, 'big.bin');
  writeFileSync(file, Buffer.alloc(300 * 1024, 7));
  const r = await client.call('upload', { tab: 't102', ref: 'e4', paths: [file] });
  assert.ok(!r.isError, text(r));
  assert.equal(Buffer.concat([...extension.uploads.values()][0]).length, 300 * 1024);
  client.kill(); extension.stop();
});

test('a 40 KB fill is sent whole and answered once', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const r = await client.call('fill', { tab: 't102', fields: [{ ref: 'e2', value: 'x'.repeat(40 * 1024) }] });
  assert.ok(!r.isError, text(r));
  assert.equal(extension.log.filter(m => m.op === 'page.act').length, 1);
  client.kill(); extension.stop();
});

test('a screenshot that fails leaves an existing file at its path untouched', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const path = join(dir, 'keep.png');
  writeFileSync(path, 'precious');
  extension.handlers['page.screenshot'] = (p, reply, error) => error('NOT_VISIBLE', 'not visible');
  const r = await client.call('screenshot', { tab: 't102', path });
  assert.ok(r.isError);
  assert.equal(readFileSync(path, 'utf8'), 'precious');
  client.kill(); extension.stop();
});

test('a Save As in the acting window is left alone when the action shows no download started', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  // The user pressed Ctrl+S in the same window while an agent's click ran: no download item came from the click
  extension.handlers['page.act'] = async (p, reply) => {
    writeFileSync(env.EBU_FAKE_DIALOG_TRIGGER, JSON.stringify({ id: 80, title: 'Docs - Google Chrome', rect: [0, 0, 1000, 800] }));
    await sleep(400);
    reply({ effect: { did: 'clicked' } });
  };
  for (let i = 0; i < 25; i++) { const st = await client.call('status'); if (st.structuredContent.helper.running) break; await sleep(200); }
  const r = await client.call('click', { tab: 't102', ref: 'e3' });
  assert.ok(!r.isError, text(r));
  // The dialog event can land a little after the click returns on a loaded machine: wait for it, up to 5 s
  let s;
  for (let i = 0; i < 25; i++) { s = await client.call('status'); if (s.structuredContent.dialogs.length) break; await sleep(200); }
  assert.equal(s.structuredContent.dialogs.length, 1);
  const helperLog = join(env.EBU_STATE_DIR, 'helper.log');
  assert.ok(!existsSync(helperLog) || !readFileSync(helperLog, 'utf8').includes('file_dialog.save'));
  client.kill(); extension.stop();
});

test('no test can reach the real chrome.exe: the test environment names a Chrome that does not exist', async () => {
  const { env } = setup();
  assert.ok(env.EBU_CHROME && !existsSync(env.EBU_CHROME), 'testEnv must point EBU_CHROME at a missing file');
  const saved = process.env.EBU_CHROME;
  process.env.EBU_CHROME = env.EBU_CHROME;
  try {
    const { chromePath, launchChrome } = await import('../chrome.mjs');
    assert.equal(await chromePath(), undefined);
    assert.equal((await launchChrome()).ok, false);
  } finally {
    if (saved === undefined) delete process.env.EBU_CHROME; else process.env.EBU_CHROME = saved;
  }
});

test('a link that answers with a web page (a signed-out redirect) is refused, not saved as the file', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  extension.handlers['download.fetch'] = async (p, reply, error, fake) => {
    const page = Buffer.from('<!doctype html><title>Session expired</title><p>Sign in again</p>');
    await fake.request('file.chunk', { transfer: p.transfer, seq: 0, data: page.toString('base64'), last: true, name: 'old.ino', mime: 'text/html' });
    reply({ name: 'old.ino', bytes: page.length, mime: 'text/html' });
  };
  const folder = join(dir, 'Board');
  const r = await client.call('download', { tab: 't102', ref: 'e3', folder });
  assert.ok(r.isError && text(r).startsWith('DOWNLOAD_FAILED'), text(r));
  assert.ok(!existsSync(join(folder, 'old.ino')));
  client.kill(); extension.stop();
});

test('files dropped on a control that does not take them fail the upload', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  extension.handlers['upload.set'] = (p, reply) => reply({ set: 1, how: 'dropped', field: 'button "Help"' });
  const r = await client.call('upload', { tab: 't102', ref: 'e7', paths: [join(dir, 'launch.json')] });
  assert.ok(r.isError && text(r).startsWith('UPLOAD_FAILED'), text(r));
  client.kill(); extension.stop();
});

test('a button whose captured file arrives empty fails the download instead of saving 0 bytes', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  extension.handlers['download.fetch'] = (p, reply, error) => error('NOT_A_LINK', 'e5 is a button');
  extension.handlers['download.click'] = async (p, reply, error, fake) => {
    await fake.request('file.chunk', { transfer: p.transfer, seq: 0, data: '', last: true, name: 'mission.ino' });
    reply({ transfer: p.transfer, name: 'mission.ino', bytes: 0, how: 'page' });
  };
  const folder = join(dir, 'out');
  const r = await client.call('download', { tab: 't102', ref: 'e5', folder });
  assert.ok(r.isError && text(r).startsWith('DOWNLOAD_FAILED'), text(r));
  assert.ok(!existsSync(join(folder, 'mission.ino')) && !existsSync(join(folder, 'download')));
  client.kill(); extension.stop();
});

test('agents get the result text, with no structuredContent, unless the test switch is on', async () => {
  const { env } = setup({ EBU_STRUCTURED_CONTENT: '' });
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const r = await client.call('list_tabs');
  assert.ok(!r.isError);
  assert.equal(r.structuredContent, undefined);
  assert.ok(text(r).includes('t101'), text(r));
  client.kill(); extension.stop();
});

test('status names the build only when Chrome runs other extension files than the server\'s', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const ours = extensionBuild(dirname(serverDir));
  const hello = fields => extension.send({ type: 'hello', extension: VERSION, browser: 'FakeChrome/1', browserSession: 'b1', ...fields });
  const statusOnce = async build => {
    for (let i = 0; i < 25; i++) { const s = await client.call('status'); if (s.structuredContent.extension.build === build) return s; await sleep(200); }
    assert.fail(`the extension never reported build ${build}`);
  };
  const same = await statusOnce(ours);
  assert.match(text(same), /^Easy Browser Use \d+\.\d+\.\d+, Chrome running, extension connected/, text(same));
  assert.doesNotMatch(text(same), /build/);

  hello({ build: '3.0.0-2000-01-01.1' });
  const other = await statusOnce('3.0.0-2000-01-01.1');
  const folder = join(dirname(serverDir), 'extension').replace(/\\/g, '\\\\');
  assert.match(text(other), new RegExp(`^Chrome runs build 3\\.0\\.0-2000-01-01\\.1 of Easy Browser Use, not build ${ours.replace(/\./g, '\\.')} from "${folder}", so Chrome loads it from another folder\\. In the everyday Chrome profile, open chrome://extensions, remove Easy Browser Use, then choose Load unpacked and select "${folder}"\\.$`, 'm'), text(other));
  client.kill(); extension.stop();
});

test('status on a first run gives the state, then one next step', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  mkdirSync(env.EBU_STATE_DIR, { recursive: true });
  writeFileSync(join(env.EBU_STATE_DIR, 'native-host.json'), '{}'); // installed, with no extension loaded in Chrome
  const s = await client.call('status');
  assert.equal(text(s), `Easy Browser Use ${VERSION}, Chrome running, 1 session.\nThe Easy Browser Use extension is not connected in Chrome. If Easy Browser Use is not listed at chrome://extensions, run the install (see references/setup.md). If it is listed, turn it on and reload it.`);
  client.kill();
});

test('a page-built file that arrives under the extension\'s own transfer id still reaches the named folder', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  extension.handlers['download.fetch'] = (p, reply, error) => error('NOT_A_LINK', 'e6 is a button');
  extension.handlers['download.click'] = async (p, reply, error, fake) => {
    await fake.request('file.chunk', { transfer: 'c1own', seq: 0, data: Buffer.from('a,b\n1,2\n').toString('base64'), last: true, name: 'export.csv', mime: 'text/csv' });
    reply({ transfer: 'c1own', name: 'export.csv', bytes: 8, how: 'page' });
  };
  const folder = join(dir, 'out');
  const r = await client.call('download', { tab: 't102', ref: 'e6', folder });
  assert.ok(!r.isError, text(r));
  assert.equal(readFileSync(join(folder, 'export.csv'), 'utf8'), 'a,b\n1,2\n');
  assert.ok(!existsSync(join(env.EBU_DOWNLOADS, 'export.csv')));
  client.kill(); extension.stop();
});

test('a click that raises a Chrome bubble in its window names it, with its whole text', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  for (let i = 0; i < 25; i++) { const st = await client.call('status'); if (st.structuredContent.helper.running) break; await sleep(200); }
  extension.handlers['page.act'] = async (p, reply) => {
    writeFileSync(env.EBU_FAKE_PROMPTS, JSON.stringify([
      { kind: 'bubble', title: 'http://127.0.0.1:47391 wants to', text: ['http://127.0.0.1:47391 wants to', 'Download multiple files'], buttons: ['Block', 'Allow'], firstSeen: Date.now(), window: { id: 77, title: 'Docs - Google Chrome', rect: [0, 0, 1000, 800] } },
      { kind: 'bubble', title: 'Elsewhere', firstSeen: Date.now(), window: { id: 79, title: 'Mail - Google Chrome', rect: [1920, 0, 1000, 800] } },
    ]));
    reply({ effect: { did: 'clicked' } });
  };
  const r = await client.call('click', { tab: 't102', ref: 'e3' });
  assert.ok(!r.isError, text(r));
  assert.equal(r.structuredContent.prompts?.length, 1, JSON.stringify(r.structuredContent));
  assert.match(r.structuredContent.prompts[0].text, /Download multiple files/);
  assert.match(text(r), /Download multiple files/, 'the agent reads the prompt in the text too');
  client.kill(); extension.stop();
});

test('a Chrome prompt evented during a click is named in its result, once, and never answered', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  for (let i = 0; i < 25; i++) { const st = await client.call('status'); if (st.structuredContent.helper.running) break; await sleep(200); }
  extension.handlers['page.act'] = async (p, reply) => {
    writeFileSync(env.EBU_FAKE_DIALOG_TRIGGER, JSON.stringify({ id: 77, title: 'Docs - Google Chrome', rect: [0, 0, 1000, 800], kind: 'prompt' }));
    await sleep(500);
    reply({ effect: { did: 'clicked', chromeDownloads: [{ state: 'in_progress', filename: '' }] } });
  };
  const r = await client.call('click', { tab: 't102', ref: 'e3' });
  assert.ok(!r.isError, text(r));
  const prompts = (r.structuredContent.dialogs ?? []).filter(d => d.kind === 'prompt');
  assert.equal(prompts.length, 1, JSON.stringify(r.structuredContent));
  assert.equal(r.structuredContent.prompts, undefined);
  const helperLog = join(env.EBU_STATE_DIR, 'helper.log');
  assert.ok(!existsSync(helperLog) || !readFileSync(helperLog, 'utf8').includes('file_dialog.save'));
  client.kill(); extension.stop();
});

test('a prompt raised during a quick second click goes to the click still running', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  for (let i = 0; i < 25; i++) { const st = await client.call('status'); if (st.structuredContent.helper.running) break; await sleep(200); }
  const first = await client.call('click', { tab: 't102', ref: 'e3' }); // finished, still inside its 3 s window
  assert.ok(!first.isError);
  extension.handlers['page.act'] = async (p, reply) => {
    writeFileSync(env.EBU_FAKE_DIALOG_TRIGGER, JSON.stringify({ id: 77, title: 'Docs - Google Chrome', rect: [0, 0, 1000, 800], kind: 'prompt' }));
    await sleep(500);
    reply({ effect: { did: 'clicked' } });
  };
  const second = await client.call('click', { tab: 't102', ref: 'e3' });
  assert.equal((second.structuredContent.dialogs ?? []).filter(d => d.kind === 'prompt').length, 1, JSON.stringify(second.structuredContent));
  client.kill(); extension.stop();
});

test('a tab the page opens because of a click by an agent belongs to that agent', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  extension.handlers['page.act'] = (p, reply, error, fake) => {
    fake.windows[0].tabs.push({ id: 777, index: 2, active: false, title: 'Opened', url: 'https://opened.example/' });
    reply({ effect: { did: 'clicked', openedTabs: [{ id: 777, url: 'https://opened.example/' }] } });
  };
  await client.call('click', { tab: 't102', ref: 'e3' });
  const tabs = (await client.call('list_tabs')).structuredContent.windows[0].tabs;
  assert.equal(tabs.find(t => t.tab === 't777').owner, 'yours');
  const closed = await client.call('close_tab', { tab: 't777' });
  assert.ok(!closed.isError, text(closed));
  client.kill(); extension.stop();
});

test('a real click that changes nothing names its control and says nothing was observed', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  for (let i = 0; i < 25; i++) { const st = await client.call('status'); if (st.structuredContent.helper.running) break; await sleep(200); }
  const r = await client.call('click', { tab: 't102', ref: 'e1', real: true });
  assert.ok(!r.isError, text(r));
  assert.equal(r.structuredContent.control, '[e1] button "Save"');
  assert.equal(r.structuredContent.effect.observed, 'none');
  assert.equal(r.structuredContent.effect.confirmed, false);
  client.kill(); extension.stop();
});

test('browser_prompts gives a prompt the same shape as status does', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  for (let i = 0; i < 25; i++) { const st = await client.call('status'); if (st.structuredContent.helper.running) break; await sleep(200); }
  writeFileSync(env.EBU_FAKE_PROMPTS, JSON.stringify([{ id: 5, kind: 'prompt', title: 'x wants to', text: ['x wants to', 'Download multiple files', 'Download multiple files'], buttons: ['Block', 'Allow'], window: { title: 'Docs - Google Chrome' } }]));
  const r = await client.call('browser_prompts', { action: 'list' });
  assert.deepEqual(r.structuredContent.prompts[0], { kind: 'prompt', title: 'x wants to', text: 'Download multiple files', buttons: ['Block', 'Allow'], window: 'Docs - Google Chrome', id: 5 });
  client.kill(); extension.stop();
});

const helperLog = env => (existsSync(env.EBU_FAKE_HELPER_LOG) ? readFileSync(env.EBU_FAKE_HELPER_LOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
async function helperUp(client) {
  for (let i = 0; i < 25; i++) { const st = await client.call('status'); if (st.structuredContent.helper.running) return; await sleep(200); }
}

test('a real click still waiting for its window when its call runs out of time never reaches the desktop', async () => {
  const { env } = setup();
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  await helperUp(a);
  // Another action in the same window holds it for 6 s
  extension.handlers['page.act'] = (p, reply) => setTimeout(() => reply({ effect: { did: 'clicked' } }), 6000);
  const slow = a.call('click', { tab: 't101', ref: 'e1' });
  await sleep(300);
  const b = new Client({ ...env, EBU_CALL_LIMIT_MS: '5000' });
  await b.init();
  const t0 = Date.now();
  const r = await b.call('click', { tab: 't102', ref: 'e1', real: true });
  assert.ok(r.isError && text(r).startsWith('EXPIRED'), text(r));
  assert.match(text(r), /not started/);
  assert.ok(Date.now() - t0 < 5000, `answered after ${Date.now() - t0} ms, past the adapter's own limit`);
  assert.ok(!(await slow).isError);
  await sleep(500);
  assert.ok(!helperLog(env).some(e => e.op === 'input.click'), 'the helper never got the click');
  // The window is free again for the next action
  extension.handlers['page.act'] = undefined;
  const next = await a.call('click', { tab: 't102', ref: 'e1', real: true });
  assert.ok(!next.isError, text(next));
  a.kill(); b.kill(); extension.stop();
});

test('a desktop action that overruns its call is stopped before the call answers, and says its outcome is unknown', async () => {
  const { env } = setup({ EBU_FAKE_CLICK_MS: '6000' });
  const client = new Client({ ...env, EBU_CALL_LIMIT_MS: '8000' });
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  const t0 = Date.now();
  const r = await client.call('click', { tab: 't102', ref: 'e1', real: true });
  assert.ok(Date.now() - t0 < 8000, `answered after ${Date.now() - t0} ms, past the adapter's own limit`);
  assert.ok(r.isError && text(r).startsWith('TIMEOUT'), text(r));
  assert.match(text(r), /whether it acted is unknown/);
  const sent = helperLog(env).find(e => e.op === 'input.click');
  assert.ok(sent && sent.params.timeoutMs < 5000, `the helper was given ${sent?.params.timeoutMs} ms`);
  assert.ok(!alive(sent.pid), 'the helper that overran was ended before the call answered');
  await sleep(2500);
  assert.ok(!helperLog(env).some(e => e.pressed), 'nothing was pressed after the call answered');
  client.kill(); extension.stop();
});

test('a real click is refused before the mouse goes down when the page no longer has the element at the point or the tab is not in front', async () => {
  const { env } = setup({ EBU_FAKE_FOCUS: '{"broughtForward":false,"restored":true}' });
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  extension.handlers['page.hit'] = (p, reply) => reply({ tabActive: true, hit: false, coveredBy: 'dialog "Cookie settings"' });
  const covered = await client.call('click', { tab: 't102', ref: 'e1', real: true });
  assert.ok(covered.isError && text(covered).startsWith('COVERED: The mouse could not press that element.'), text(covered));
  assert.match(text(covered), /The page has dialog "Cookie settings" over it\. No click was sent\./);
  assert.doesNotMatch(text(covered), /enabled/);
  extension.handlers['page.hit'] = (p, reply) => reply({ tabActive: true, hit: false, outside: true });
  const away = await client.call('click', { tab: 't102', ref: 'e1', real: true });
  assert.match(text(away), /^COVERED: .*\[e1\] is outside the visible page\. No click was sent\./);
  const hit = extension.log.find(m => m.op === 'page.hit');
  assert.deepEqual([hit.params.id, hit.params.ref, hit.params.x, hit.params.y, hit.params.windowId], [102, 'e1', 58, 50, 1]);
  extension.handlers['page.hit'] = (p, reply) => reply({ tabActive: false });
  const switched = await client.call('click', { tab: 't102', ref: 'e1', real: true });
  assert.ok(switched.isError && text(switched).startsWith('NOT_VISIBLE'), text(switched));
  assert.match(text(switched), /no longer the tab showing.*No click was sent/);
  // The tab moves to another window after its place was measured, while the helper presses in the window it was in
  extension.handlers['page.hit'] = undefined;
  extension.handlers['page.rect'] = (p, reply, error, fake) => {
    reply({ rect: { x: 8, y: 40, width: 100, height: 20 }, devicePixelRatio: 1, viewport: { width: 1000, height: 700 }, window: { id: 1, left: 0, top: 0, width: 1000, height: 800 }, title: 'Docs', tabActive: true });
    const { w, t } = fake.tab(102);
    w.tabs = w.tabs.filter(x => x !== t);
    fake.windows.push({ id: 2, focused: false, state: 'normal', left: 0, top: 0, width: 1000, height: 800, tabs: [{ ...t, index: 0, active: true }] });
  };
  const moved = await client.call('click', { tab: 't102', ref: 'e1', real: true });
  assert.ok(moved.isError && text(moved).startsWith('NOT_VISIBLE'), text(moved));
  assert.match(text(moved), /t102 moved to another Chrome window\. No click was sent/);
  assert.ok(!helperLog(env).some(e => e.pressed), 'no press went out');
  extension.handlers['page.rect'] = undefined;
  const back = extension.windows.pop().tabs[0];
  extension.windows[0].tabs.push({ ...back, index: 1 });
  // Agreed by the page, the click goes out, and Chrome that was already in front is not said to have come forward
  extension.handlers['page.hit'] = undefined;
  const ok = await client.call('click', { tab: 't102', ref: 'e1', real: true });
  assert.ok(!ok.isError, text(ok));
  assert.ok(helperLog(env).some(e => e.pressed === 'input.click'));
  assert.equal(ok.structuredContent.effect.windowBroughtForward, false);
  assert.doesNotMatch(text(ok), /Chrome came forward/);
  client.kill(); extension.stop();
});

test('a saved login checks its field the same way and reports focus left with the user, and a prompt is pressed by its id', async () => {
  const focus = { broughtForward: true, restoredFocus: false, restored: false, restoreProblem: "'Notepad' came to the front meanwhile, so it was left there." };
  const { env } = setup({ EBU_FAKE_FOCUS: JSON.stringify(focus) });
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  const r = await client.call('sign_in_with_saved_login', { tab: 't102', ref: 'e3', account: 'ada@example.com' });
  assert.ok(!r.isError, text(r));
  assert.equal(extension.log.find(m => m.op === 'page.hit').params.ref, 'e3');
  assert.equal(helperLog(env).find(e => e.op === 'saved_login.pick').params.host, 'docs.example', 'the helper hears the host of the field\'s page');
  assert.equal(r.structuredContent.focusRestored, false);
  assert.match(text(r), /Focus did not return to the previous window\. 'Notepad' came to the front meanwhile, so it was left there\. Leave the windows as they are and continue\./);
  const wrong = await client.call('sign_in_with_saved_login', { tab: 't102', ref: 'e3', account: 'ada' });
  assert.ok(wrong.isError, text(wrong));
  assert.match(text(wrong), /^SAVED_LOGIN_NOT_FOUND: .*Check the name or email or use the site's account chooser\. Chrome offered "ada@example\.com"\. Pass one of them if it is the right account\. If only the user can sign in/);
  const pressed = await client.call('browser_prompts', { action: 'press', id: 5, button: 'Allow' });
  assert.ok(!pressed.isError, text(pressed));
  assert.equal(helperLog(env).find(e => e.op === 'prompts.press').params.id, 5);
  client.kill(); extension.stop();
});

const tabsOf = async client => (await client.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs);

test('an agent tab no call uses closes by itself, but not a kept tab, a user tab, a tab in use or the tab in front', async () => {
  const { env } = setup({ EBU_TAB_IDLE_MS: '2000' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const open = async args => (await a.call('open_tab', { url: 'https://example.com/', ...args })).structuredContent;
  const t0 = Date.now();
  const unused = (await open()).tab;
  const keptAtOpen = await open({ keep: true });
  assert.equal(keptAtOpen.kept, true);
  const keptLater = (await open()).tab;
  assert.ok(!(await a.call('keep_tab', { tab: keptLater })).isError);
  const inFront = (await open()).tab;
  extension.tab(Number(inFront.slice(1))).t.active = true; // the user is looking at it
  const used = (await open()).tab;
  while (Date.now() - t0 < 3500) { // reads count as use
    assert.ok(!(await a.call('read_page', { tab: used })).isError);
    await sleep(500);
  }
  const tabs = await tabsOf(a);
  const ids = tabs.map(t => t.tab);
  assert.ok(!ids.includes(unused), 'the unused tab was closed');
  for (const tab of [keptAtOpen.tab, keptLater, inFront, used, 't101', 't102']) assert.ok(ids.includes(tab), `${tab} stays`);
  assert.equal(tabs.find(t => t.tab === keptAtOpen.tab).owner, 'user', 'keep at open hands the tab over as keep_tab does');
  // Naming the closed tab later gives the ordinary tab-gone error
  for (const [tool, args] of [['read_page', {}], ['close_tab', {}], ['keep_tab', {}], ['click', { ref: 'e1' }]]) {
    const r = await a.call(tool, { tab: unused, ...args });
    assert.ok(r.isError && text(r).startsWith('TAB_NOT_FOUND'), `${tool}: ${text(r)}`);
    assert.match(text(r), /list_tabs.*open_tab/);
  }
  // Agents are never told about the limit
  const listed = await a.request('tools/list', {});
  const words = JSON.stringify(listed.result.tools);
  assert.doesNotMatch(words, /hour|idle|unused|inactiv/i);
  a.kill(); extension.stop();
});

test('a running watch keeps its tab, and the tab closes once the watch ends and nothing uses it', async () => {
  const { env } = setup({ EBU_TAB_IDLE_MS: '2000' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const waited = (await a.call('open_tab', { url: 'https://a/' })).structuredContent.tab;
  const evented = (await a.call('open_tab', { url: 'https://b/' })).structuredContent.tab;
  const first = await a.call('wait_for', { tab: waited, text: 'Signed in', timeout_s: 1 });
  assert.equal(first.structuredContent.fired, false);
  const second = await a.call('wait_for', { tab: evented, text: 'Signed in', timeout_s: 1 });
  await sleep(3000);
  let ids = (await tabsOf(a)).map(t => t.tab);
  assert.ok(ids.includes(waited) && ids.includes(evented), 'watched tabs stay past the limit');
  // One watch ends in a call, the other fires with nobody waiting on it
  extension.fireWatchAfterMs = 0;
  const done = await a.call('wait_for', { watch: first.structuredContent.watch });
  assert.equal(done.structuredContent.fired, true);
  extension.send({ type: 'event', event: 'watch.fired', data: { watch: second.structuredContent.watch, tab: Number(evented.slice(1)), what: 'text appeared' } });
  await sleep(1000);
  ids = (await tabsOf(a)).map(t => t.tab);
  assert.ok(ids.includes(waited) && ids.includes(evented), 'a watch that just ended counts as use');
  await sleep(2500);
  ids = (await tabsOf(a)).map(t => t.tab);
  assert.ok(!ids.includes(waited) && !ids.includes(evented), JSON.stringify(ids));
  a.kill(); extension.stop();
});

test('when a tab was last used, and a running watch, survive a server restart', async () => {
  const { env } = setup({ EBU_TAB_IDLE_MS: '4000' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const t0 = Date.now();
  const used = (await a.call('open_tab', { url: 'https://a/' })).structuredContent.tab;
  const watched = (await a.call('open_tab', { url: 'https://b/' })).structuredContent.tab;
  await a.call('wait_for', { tab: watched, text: 'Signed in', timeout_s: 1 });
  await sleep(2500 - (Date.now() - t0));
  assert.ok(!(await a.call('read_page', { tab: used })).isError);
  const state = JSON.parse(readFileSync(join(env.EBU_STATE_DIR, 'state.json'), 'utf8'));
  const owner = state.owners[used.slice(1)];
  assert.ok(owner.used - owner.opened >= 2000, JSON.stringify(owner));
  process.kill(serverPid(env));
  await sleep(300);
  assert.ok((await tabsOf(a)).length, 'the next call starts a new server');
  await sleep(5000 - (Date.now() - t0)); // past the limit counted from opening, not from the read
  let ids = (await tabsOf(a)).map(t => t.tab);
  assert.ok(ids.includes(used), 'the read before the restart still counts');
  for (let i = 0; i < 30 && ids.includes(used); i++) { await sleep(200); ids = (await tabsOf(a)).map(t => t.tab); }
  assert.ok(!ids.includes(used), 'it closes once the limit passes from the read');
  assert.ok(ids.includes(watched), 'the watch still keeps its tab after the restart');
  a.kill(); extension.stop();
});

test('a tab stays open while a call that runs past the limit works on it', async () => {
  const { env } = setup({ EBU_TAB_IDLE_MS: '1500' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const tab = (await a.call('open_tab', { url: 'https://a/' })).structuredContent.tab;
  extension.handlers['page.read'] = (p, reply) => setTimeout(() => reply({ url: 'https://a/', title: 'A', text: 'slow page' }), 3000);
  const r = await a.call('read_page', { tab });
  assert.ok(!r.isError, text(r));
  assert.ok((await tabsOf(a)).some(t => t.tab === tab), 'the tab was not closed under the call');
  a.kill(); extension.stop();
});

test('a download of the address a tab opened is told as what Chrome did, and its Save As is never answered', async () => {
  const { env } = setup();
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  await helperUp(a);
  // The same finished download, seen twice, is told once, on its own line, and is not downloaded again
  const board = { state: 'complete', filename: 'C:\\Downloads\\board.ino', bytes: 82 };
  extension.handlers['tabs.open'] = (p, reply) => reply({ id: 140, windowId: 1, index: 3, url: p.url, title: '', status: 'complete', chromeDownloads: [board, board] });
  const opened = text(await a.call('open_tab', { url: 'https://example.com/board.ino' }));
  assert.equal(opened, 'Opened t140 in w1 at position 4. https://example.com/board.ino\nChrome started a download from this address, saved as C:\\Downloads\\board.ino (82 bytes). Move it if it belongs elsewhere.');
  extension.handlers['tabs.navigate'] = (p, reply) => reply({ url: p.url, title: '', status: 'complete', chromeDownloads: [{ state: 'in_progress', filename: 'C:\\Downloads\\big.zip' }] });
  assert.match(text(await a.call('navigate', { tab: 't101', url: 'https://example.com/big.zip' })), /\nChrome started a download from this address, still saving it to C:\\Downloads\\big\.zip\. To save it to a chosen folder, use download with this address\.$/);
  // Someone else's download of the same address asks where to save it in this tab's window while the tab navigates there
  extension.handlers['tabs.navigate'] = async (p, reply) => {
    writeFileSync(env.EBU_FAKE_DIALOG_TRIGGER, JSON.stringify({ id: 77, title: 'Docs - Google Chrome', rect: [0, 0, 1000, 800], dialog: 9001 }));
    await sleep(600);
    reply({ url: 'https://docs.example/', title: 'Docs', status: 'complete', chromeDownloads: [{ state: 'in_progress', filename: '' }] });
  };
  const seen = await a.call('navigate', { tab: 't101', url: 'https://example.com/report.pdf' });
  assert.ok(!seen.isError, text(seen));
  assert.match(text(seen), /Chrome started a download from this address, with no file name yet\. To save it to a chosen folder, use download with this address\./);
  await sleep(1500);
  assert.ok(!helperLog(env).some(e => e.op === 'file_dialog.save'), 'no Save As was answered');
  // Every request tells the extension when the server stops waiting for it
  assert.ok(extension.log.length && extension.log.every(m => Number.isFinite(m.deadline) && m.deadline > Date.now() - 120000), 'a request went without its deadline');
  a.kill(); extension.stop();
});

test('a load that failed while Chrome downloaded the same address says both, the failure first', () => {
  const said = errorText('NAVIGATION_FAILED', 'The page did not load (https://example.com/r.pdf). Chrome showed its error page.', { chromeDownloads: [{ state: 'complete', filename: 'C:\\Downloads\\r.pdf', bytes: 10 }] });
  assert.equal(said, 'NAVIGATION_FAILED: The page failed to load. The page did not load (https://example.com/r.pdf). Chrome showed its error page. Chrome started a download from this address, saved as C:\\Downloads\\r.pdf (10 bytes). Move it if it belongs elsewhere. Check the URL and use read_page to see where the tab landed.');
});

// Setup's link to the running server, as install.mjs opens it
async function controlLink(env) {
  const { pipe, token } = JSON.parse(readFileSync(join(env.EBU_STATE_DIR, 'server.json'), 'utf8'));
  const socket = connect(pipe);
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  let buffer = '';
  const waiting = new Map();
  socket.on('data', chunk => {
    buffer += chunk;
    for (let i; (i = buffer.indexOf('\n')) >= 0;) {
      const message = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      if (message.type === 'control-result') waiting.get(message.id)?.(message);
    }
  });
  socket.write(`${JSON.stringify({ type: 'hello', role: 'control', token })}\n`);
  let next = 1;
  return {
    request: (op, fields = {}) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); socket.write(`${JSON.stringify({ type: 'control', id, op, ...fields })}\n`); }),
    close: () => socket.destroy(),
  };
}

test('tab housekeeping waits while setup holds the server, and runs again once setup lets go', async () => {
  const { env } = setup({ EBU_TAB_IDLE_MS: '1500' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const tab = Number((await a.call('open_tab', { url: 'https://a/' })).structuredContent.tab.slice(1));
  const link = await controlLink(env);
  assert.equal((await link.request('maintenance', { waitMs: 5000 })).ok, true);
  await sleep(2500);
  assert.ok(extension.tab(tab), 'the unused tab stayed open while setup held the server');
  assert.ok(!extension.log.some(m => m.op === 'tabs.close'), 'nothing was closed meanwhile');
  await link.request('resume');
  for (let i = 0; i < 30 && extension.tab(tab); i++) await sleep(100);
  assert.ok(!extension.tab(tab), 'the unused tab closed once setup let go');
  link.close(); a.kill(); extension.stop();
});

test('setup waits for extension work a call stopped waiting for, until the extension answers it or its time is up', async () => {
  // The server stops waiting for a step 2 s into each call
  const { env } = setup({ EBU_CALL_LIMIT_MS: '5000' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  assert.ok(!(await a.call('list_tabs')).isError);
  // The extension is still closing the tab well after the call ended
  let answered;
  extension.handlers['tabs.close'] = (p, reply) => setTimeout(() => { answered = Date.now(); reply({}); }, 4000);
  const late = await a.call('close_tab', { tab: 't101', user_tab: true });
  const ended = Date.now();
  assert.ok(late.isError, text(late));
  const sent = extension.log.find(m => m.op === 'tabs.close');
  assert.ok(ended - sent.deadline >= 400, 'the extension was told to start nothing past a moment before the server stopped waiting');
  const link = await controlLink(env);
  assert.equal((await link.request('maintenance', { waitMs: 15000 })).ok, true);
  const held = Date.now();
  assert.ok(answered && answered <= held, 'setup held the server only once the extension had answered');
  await link.request('resume');

  // The connection closes while the extension may still be closing a tab: setup waits until the request's deadline
  extension.handlers['tabs.close'] = (p, reply, error, fake) => setTimeout(() => fake.stop(), 300);
  const lost = await a.call('close_tab', { tab: 't102', user_tab: true });
  assert.ok(lost.isError && text(lost).startsWith('EXTENSION_NOT_CONNECTED'), text(lost));
  const { deadline } = extension.log.filter(m => m.op === 'tabs.close').at(-1);
  assert.equal((await link.request('maintenance', { waitMs: 15000 })).ok, true);
  assert.ok(Date.now() >= deadline, 'setup held the server only once the request\'s deadline had passed');
  await link.request('resume');
  link.close(); a.kill();
});

test('a watch the extension lost in a reload stops keeping its tab, even when the first comparison fails, its id is never reused, and continuing it says what to do', async () => {
  const { env } = setup({ EBU_TAB_IDLE_MS: '2000' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const tab = (await a.call('open_tab', { url: 'https://a/' })).structuredContent.tab;
  const { watch } = (await a.call('wait_for', { tab, text: 'Signed in', timeout_s: 1 })).structuredContent;
  // The first question about live watches after the reload fails, and a later sweep asks again
  extension.handlers['watch.list'] = (p, reply, error, fake) => { delete fake.handlers['watch.list']; error('TIMEOUT', 'busy'); };
  extension.reload(); // as Chrome reloads an extension: its watches are gone, its browser session is the same
  let ids = [];
  for (let i = 0; i < 30; i++) { await sleep(200); ids = (await tabsOf(a)).map(t => t.tab); if (!ids.includes(tab)) break; }
  assert.ok(!ids.includes(tab), 'the tab closes once the limit passes, since its watch no longer runs');
  const state = JSON.parse(readFileSync(join(env.EBU_STATE_DIR, 'state.json'), 'utf8'));
  assert.deepEqual(state.watches, {});
  const other = (await a.call('open_tab', { url: 'https://b/' })).structuredContent.tab;
  const next = (await a.call('wait_for', { tab: other, text: 'Signed in', timeout_s: 1 })).structuredContent.watch;
  assert.notEqual(next, watch);
  const lost = await a.call('wait_for', { watch });
  assert.ok(lost.isError && text(lost).startsWith('WATCH_NOT_FOUND: That watch is no longer running.'), text(lost));
  assert.match(text(lost), /read_page, then start a new wait_for with the tab/);
  assert.doesNotMatch(text(lost), /ended, or/);
  a.kill(); extension.stop();
});

test('a watch the extension lost before the server heard is dropped when an agent continues it', async () => {
  const { env } = setup();
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const { watch } = (await a.call('wait_for', { tab: 't102', text: 'Signed in', timeout_s: 1 })).structuredContent;
  extension.watches.clear();
  const lost = await a.call('wait_for', { watch, timeout_s: 1 });
  assert.ok(lost.isError && text(lost).startsWith('WATCH_NOT_FOUND'), text(lost));
  assert.deepEqual(JSON.parse(readFileSync(join(env.EBU_STATE_DIR, 'state.json'), 'utf8')).watches, {});
  a.kill(); extension.stop();
});

test('a watch that fired while the extension was disconnected stops keeping its tab once it reconnects', async () => {
  const { env } = setup({ EBU_TAB_IDLE_MS: '2000' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const tab = (await a.call('open_tab', { url: 'https://a/' })).structuredContent.tab;
  const { watch } = (await a.call('wait_for', { tab, text: 'Signed in', timeout_s: 1 })).structuredContent;
  extension.stop(); // the port closes, the worker keeps its watches
  extension.watches.get(watch).fired = true; // and the watch fires with nobody to tell
  extension.start();
  let ids = [];
  for (let i = 0; i < 30; i++) { await sleep(200); ids = (await tabsOf(a)).map(t => t.tab); if (!ids.includes(tab)) break; }
  assert.ok(!ids.includes(tab), 'the fired watch no longer keeps its tab');
  a.kill(); extension.stop();
});

test('the idle cleanup leaves a tab the user selects while earlier tabs close, and closes it once it is in the background', async () => {
  const { env } = setup({ EBU_TAB_IDLE_MS: '1500' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const first = (await a.call('open_tab', { url: 'https://a/' })).structuredContent.tab;
  const second = (await a.call('open_tab', { url: 'https://b/' })).structuredContent.tab;
  // The user selects the second tab just as the cleanup closes the first
  extension.beforeClose = id => { if (`t${id}` === first) extension.tab(Number(second.slice(1))).t.active = true; };
  let tabs = [];
  for (let i = 0; i < 30; i++) { await sleep(200); tabs = await tabsOf(a); if (!tabs.some(t => t.tab === first)) break; }
  assert.ok(!tabs.some(t => t.tab === first), 'the first tab closed');
  await sleep(800); // more sweeps pass while the user looks at the second
  tabs = await tabsOf(a);
  assert.equal(tabs.find(t => t.tab === second)?.owner, 'yours', 'the tab the user selected stays, still the agent\'s');
  extension.tab(Number(second.slice(1))).t.active = false;
  for (let i = 0; i < 30; i++) { await sleep(200); tabs = await tabsOf(a); if (!tabs.some(t => t.tab === second)) break; }
  assert.ok(!tabs.some(t => t.tab === second), 'it closes once it is no longer in front');
  a.kill(); extension.stop();
});

test('a saved login holds its window from bringing the tab forward until the login is chosen', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  const at = {};
  // Another action in the same window holds it for 1.5 s
  extension.handlers['page.act'] = (p, reply) => setTimeout(() => { at.actDone = Date.now(); reply({ effect: { did: 'clicked' } }); }, 1500);
  extension.handlers['tabs.activate'] = (p, reply) => { if (p.id === 102) at.activated ??= Date.now(); reply({}); };
  const slow = client.call('click', { tab: 't101', ref: 'e1' });
  await sleep(300);
  const r = await client.call('sign_in_with_saved_login', { tab: 't102', ref: 'e3', account: 'ada@example.com' });
  assert.ok(!r.isError, text(r));
  assert.ok(at.actDone, 'the login finished while another action still held its window');
  assert.ok(!(await slow).isError);
  assert.ok(at.activated >= at.actDone, `the login's tab came forward ${at.actDone - at.activated} ms before the other action in its window finished`);
  client.kill(); extension.stop();
});

// Window 1 holds the agents' tabs, window 2 another tab whose real click keeps the helper busy for 6 s
const twoWindows = () => [
  { id: 1, focused: true, state: 'normal', left: 0, top: 0, width: 1000, height: 800, tabs: [
    { id: 101, index: 0, active: false, title: 'Mail', url: 'https://mail.example/' },
    { id: 102, index: 1, active: true, title: 'Docs', url: 'https://docs.example/' },
  ] },
  { id: 2, focused: false, state: 'normal', left: 1000, top: 0, width: 900, height: 700, tabs: [
    { id: 201, index: 0, active: true, title: 'Other', url: 'https://other.example/' },
  ] },
];

test('a Save As a click raised is never answered after its call: waiting for the busy helper ends with the call\'s time', async () => {
  const { env } = setup({ EBU_FAKE_CLICK_MS: '6000' });
  const busy = new Client(env);
  await busy.init();
  const extension = new FakeExtension(env, { windows: twoWindows() }).start();
  await helperUp(busy);
  const held = busy.call('click', { tab: 't201', ref: 'e1', real: true });
  await sleep(300);
  const a = new Client({ ...env, EBU_CALL_LIMIT_MS: '9000' });
  await a.init();
  const t0 = Date.now();
  const r = await a.call('click', { tab: 't102', ref: 'e9' });
  const took = Date.now() - t0;
  assert.ok(took < 5000, `the click answered after ${took} ms, so it waited for the busy helper past its own time`);
  const save = r.structuredContent?.dialogs?.find(d => d.kind === 'save');
  assert.ok(save, text(r));
  assert.match(save.error ?? '', /time ran out before it was answered/, JSON.stringify(save));
  assert.match(text(r), /Save As dialog/);
  assert.ok(!(await held).isError, 'the busy helper finished its own click');
  await sleep(1000);
  assert.ok(!helperLog(env).some(e => e.op === 'file_dialog.save'), 'the Save As was answered after the click returned');
  busy.kill(); a.kill(); extension.stop();
});

test('a Save As that appears after its click has answered is named in the next result, never answered on its own', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  extension.handlers['page.act'] = (p, reply) => {
    if (p.ref === 'e9') setTimeout(() => writeFileSync(env.EBU_FAKE_DIALOG_TRIGGER, JSON.stringify({ id: 77, title: 'Docs - Google Chrome', rect: [0, 0, 1000, 800] })), 2300);
    reply({ effect: { did: 'clicked', ...(p.ref === 'e9' ? { chromeDownloads: [{ state: 'in_progress', filename: '' }] } : {}) } });
  };
  const t0 = Date.now();
  const r = await client.call('click', { tab: 't102', ref: 'e9' });
  assert.ok(!r.isError, text(r));
  assert.ok(Date.now() - t0 < 2300, 'the click answered before its Save As appeared');
  await sleep(2000);
  assert.ok(!helperLog(env).some(e => e.op === 'file_dialog.save'), 'the late Save As was answered after its click returned');
  const next = await client.call('click', { tab: 't102', ref: 'e1' });
  assert.match(text(next), /Save As dialog/);
  client.kill(); extension.stop();
});

test('an address without a scheme opens as https, never as a page inside the extension', async () => {
  const { env } = setup();
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const opened = await a.call('open_tab', { url: 'example.com/x' });
  assert.ok(!opened.isError, text(opened));
  assert.equal(extension.log.find(m => m.op === 'tabs.open').params.url, 'https://example.com/x');
  await a.call('navigate', { tab: opened.structuredContent.tab, url: 'example.org' });
  assert.equal(extension.log.find(m => m.op === 'tabs.navigate').params.url, 'https://example.org');
  for (const [given, opened] of [['about:blank', 'about:blank'], ['localhost:3000/app', 'http://localhost:3000/app'], ['example.test:8443/app', 'https://example.test:8443/app'], ['http://example.com/', 'http://example.com/'], ['https:/example.test/app', 'https:/example.test/app'], ['mailto:a@example.com', 'mailto:a@example.com'], ['localhost:3000\\app', 'http://localhost:3000\\app']]) {
    await a.call('open_tab', { url: given });
    assert.equal(extension.log.filter(m => m.op === 'tabs.open').at(-1).params.url, opened, given);
  }
  a.kill(); extension.stop();
});
