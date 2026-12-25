import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { Client, VERSION, extensionBuild, program, removeTestDirs, repo, started as running, testEnv, text } from './fakes.mjs';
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

// An open_tab that gave no tab says why where the test reads its tab
const call = Client.prototype.call;
Client.prototype.call = async function (name, ...more) {
  const r = await call.call(this, name, ...more);
  if (name === 'open_tab' && r.isError) Object.defineProperty(r, 'structuredContent', { get() { throw new Error(`open_tab gave no tab: ${text(r)}`); } });
  return r;
};
// The logs of a test that failed, for whoever names a folder for them
let first = 0;
beforeEach(() => { first = started.length; });
afterEach(t => {
  const to = process.env.EBU_KEEP_LOGS;
  if (!to || t.passed) return;
  mkdirSync(to, { recursive: true });
  for (const [i, { env }] of started.slice(first).entries()) for (const log of ['server.log', 'host.log', 'adapter.log', 'helper.log']) {
    const from = join(env.EBU_STATE_DIR, log);
    if (existsSync(from)) copyFileSync(from, join(to, `${t.name.replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}-${i}-${log}`));
  }
});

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
  const catalog = JSON.parse(readFileSync(join(repo, 'program', 'text', 'tools.json'), 'utf8'));
  assert.deepEqual(list.result.tools.map(t => t.name), catalog.tools.map(t => t.name));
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
  assert.deepEqual(r.structuredContent.windows.flatMap(w => w.tabs).map(t => t.tab), ['t101', 't102']);
  assert.equal(r.structuredContent.windows.flatMap(w => w.tabs)[0].owner, 'user');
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
  assert.equal(listed.structuredContent.windows.flatMap(w => w.tabs).find(t => t.tab === tab).owner, 'agent');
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
  assert.equal(r.structuredContent.windows.flatMap(w => w.tabs).find(t => t.tab === tab).owner, 'yours');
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
  const tabs = (await b.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs);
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
  const one = spawn(program, ['server'], { env, stdio: 'ignore' });
  const two = spawn(program, ['server'], { env, stdio: 'ignore' });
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
  const tabs = (await a.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs);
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
  // With no Chrome on the profile, a call would launch one
  const client = new Client({ ...env, EBU_CHROME_USER_DATA: join(env.EBU_STATE_DIR, 'no-profile') });
  await client.init();
  const r = await client.call('list_tabs');
  assert.ok(r.isError && text(r).startsWith('CHROME_NOT_RUNNING'), text(r));
  client.kill();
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
  extension.handlers['page.observe'] = async (p, reply, error, fake) => {
    if (p.phase !== 'end') return reply({ observing: true });
    await fake.request('file.chunk', { transfer: 'c1own', seq: 0, data: '', last: true, name: 'mission.ino' });
    reply({ effect: { download: { transfer: 'c1own', name: 'mission.ino', bytes: 0 } } });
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
  const ours = extensionBuild();
  const hello = fields => extension.send({ type: 'hello', extension: VERSION, browser: 'FakeChrome/1', browserSession: 'b1', ...fields });
  const statusOnce = async build => {
    for (let i = 0; i < 25; i++) { const s = await client.call('status'); if (s.structuredContent.extension.build === build) return s; await sleep(200); }
    assert.fail(`the extension never reported build ${build}`);
  };
  const same = await statusOnce(ours);
  assert.match(text(same), /^Easy Browser Use \d+\.\d+\.\d+ \([\d.-]+\), Chrome running, extension connected/, text(same));
  assert.doesNotMatch(text(same), /build/);

  hello({ build: '3.0.0-2000-01-01.1' });
  const other = await statusOnce('3.0.0-2000-01-01.1');
  const folder = join(dirname(program), 'extension').replace(/\\/g, '\\\\');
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
  assert.match(text(s), /^Easy Browser Use \d+\.\d+\.\d+ \([\d.-]+\), Chrome running, 1 session\.\nThe Easy Browser Use extension is not connected in Chrome\. .*chrome:\/\/extensions/);
  client.kill();
});

test('a page-built file that arrives under the extension\'s own transfer id still reaches the named folder', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  extension.handlers['download.fetch'] = (p, reply, error) => error('NOT_A_LINK', 'e6 is a button');
  extension.handlers['page.observe'] = async (p, reply, error, fake) => {
    if (p.phase !== 'end') return reply({ observing: true });
    await fake.request('file.chunk', { transfer: 'c1own', seq: 0, data: Buffer.from('a,b\n1,2\n').toString('base64'), last: true, name: 'export.csv', mime: 'text/csv' });
    reply({ effect: { download: { transfer: 'c1own', name: 'export.csv', bytes: 8 } } });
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
  const tabs = (await client.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs);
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
// Ready, not only started. The server itself gives a helper 15 s for that.
async function helperUp(client) {
  for (let i = 0; i < 75; i++, await sleep(200)) {
    const { pid } = (await client.call('status')).structuredContent.helper;
    if (pid && readFileSync(join(client.env.EBU_STATE_DIR, 'server.log'), 'utf8').includes(`helper ready ${pid}`)) return;
  }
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
  assert.ok(!helperLog(env).some(e => e.op === 'input.post'), 'the helper never got the click');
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
  const sent = helperLog(env).find(e => e.op === 'input.post');
  assert.ok(sent && sent.params.timeoutMs < 5000, `the helper was given ${sent?.params.timeoutMs} ms`);
  assert.ok(!alive(sent.pid), 'the helper that overran was ended before the call answered');
  await sleep(2500);
  assert.ok(!helperLog(env).some(e => e.pressed), 'nothing was pressed after the call answered');
  client.kill(); extension.stop();
});

test('a real click is refused before the mouse goes down when the page no longer has the element at the point or the tab is not in front', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  extension.handlers['page.hit'] = (p, reply) => reply({ tabActive: true, hit: false, coveredBy: 'dialog "Cookie settings"' });
  const covered = await client.call('click', { tab: 't102', ref: 'e1', real: true });
  assert.ok(covered.isError && text(covered).startsWith('COVERED: '), text(covered));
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
  // Agreed by the page, the click goes out
  extension.handlers['page.hit'] = undefined;
  const ok = await client.call('click', { tab: 't102', ref: 'e1', real: true });
  assert.ok(!ok.isError, text(ok));
  assert.ok(helperLog(env).some(e => e.pressed === 'input.post'));
  client.kill(); extension.stop();
});

test('a saved login checks its field the same way, and a prompt is pressed by its id', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  const r = await client.call('sign_in_with_saved_login', { tab: 't102', ref: 'e3', account: 'ada@example.com' });
  assert.ok(!r.isError, text(r));
  assert.equal(extension.log.find(m => m.op === 'page.hit').params.ref, 'e3');
  assert.equal(helperLog(env).find(e => e.op === 'saved_login.pick').params.host, 'docs.example', 'the helper hears the host of the field\'s page');
  const wrong = await client.call('sign_in_with_saved_login', { tab: 't102', ref: 'e3', account: 'ada' });
  assert.ok(wrong.isError, text(wrong));
  assert.match(text(wrong), /^SAVED_LOGIN_NOT_FOUND: .*"ada@example\.com"/);
  const pressed = await client.call('browser_prompts', { action: 'press', id: 5, button: 'Allow' });
  assert.ok(!pressed.isError, text(pressed));
  assert.equal(helperLog(env).find(e => e.op === 'prompts.press').params.id, 5);
  client.kill(); extension.stop();
});

test('when Windows asks the user to confirm a saved login, it is chosen once, and the answer names it', async () => {
  const { env } = setup({ EBU_FAKE_VERIFY: '1' });
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  const r = await client.call('sign_in_with_saved_login', { tab: 't102', ref: 'e3', account: 'ada@example.com' });
  assert.ok(r.isError);
  assert.match(text(r), /^USER_ONLY_PROMPT: .*ada@example\.com/);
  await sleep(500);
  assert.equal(helperLog(env).filter(e => e.pressed === 'saved_login.pick').length, 1);
  client.kill(); extension.stop();
});

const tabsOf = async client => (await client.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs);

test('an agent tab no call uses closes by itself, also while it shows in its window, but not one shown to the user, a user tab or a tab in use', async () => {
  const { env } = setup({ EBU_TAB_IDLE_MS: '2000' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const open = async args => (await a.call('open_tab', { url: 'https://example.com/', ...args })).structuredContent;
  const t0 = Date.now();
  const unused = (await open()).tab;
  const shownAtOpen = await open({ for_user: true });
  assert.deepEqual([shownAtOpen.shown, extension.tab(Number(shownAtOpen.tab.slice(1))).w.id], [true, 1]);
  const shownLater = (await open()).tab;
  assert.ok(extension.tab(Number(shownLater.slice(1))).w.stage, 'a working tab opens out of sight');
  assert.ok(!(await a.call('show_tab', { tab: shownLater })).isError);
  assert.equal(extension.tab(Number(shownLater.slice(1))).w.id, 1);
  const inFront = (await open()).tab;
  extension.tab(Number(inFront.slice(1))).t.active = true; // the user looking at a tab is not use
  const used = (await open()).tab;
  const still = tab => extension.tab(Number(tab.slice(1)));
  // Reads count as use
  while (Date.now() - t0 < 3500 || (Date.now() - t0 < 10_000 && (still(unused) || still(inFront)))) {
    assert.ok(!(await a.call('read_page', { tab: used })).isError);
    await sleep(500);
  }
  const tabs = await tabsOf(a);
  const ids = tabs.map(t => t.tab);
  assert.ok(!ids.includes(unused) && !ids.includes(inFront), 'the unused tabs were closed');
  for (const tab of [shownAtOpen.tab, shownLater, used, 't101', 't102']) assert.ok(ids.includes(tab), `${tab} stays`);
  assert.equal(tabs.find(t => t.tab === shownAtOpen.tab).owner, 'shown');
  // Naming the closed tab later gives the ordinary tab-gone error
  for (const [tool, args] of [['read_page', {}], ['close_tab', {}], ['show_tab', {}], ['click', { ref: 'e1' }]]) {
    const r = await a.call(tool, { tab: unused, ...args });
    assert.ok(r.isError && text(r).startsWith('TAB_NOT_FOUND'), `${tool}: ${text(r)}`);
    assert.match(text(r), /closed after 15 minutes without use\. To go on there, open https:\/\/example\.com\/ again/);
  }
  assert.ok(!readFileSync(join(env.EBU_STATE_DIR, 'server.log'), 'utf8').includes('example.com'), 'the address stays out of the log');
  // The tools say nothing about the limit
  const listed = await a.request('tools/list', {});
  const words = JSON.stringify(listed.result.tools);
  assert.doesNotMatch(words, /\bhour|\bidle\b|inactiv/i);
  a.kill(); extension.stop();
});

test('a watch keeps its tab only for as long after its last wait_for as any call does', async () => {
  // The server notes a use before it writes its record, and a slow disk took 3 s for that once
  const { env } = setup({ EBU_TAB_IDLE_MS: '6000' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const left = (await a.call('open_tab', { url: 'https://a/' })).structuredContent.tab;
  const waited = (await a.call('open_tab', { url: 'https://b/' })).structuredContent.tab;
  await a.call('wait_for', { tab: left, text: 'Signed in', timeout_s: 1 });
  const { watch } = (await a.call('wait_for', { tab: waited, text: 'Signed in', timeout_s: 1 })).structuredContent;
  for (let i = 0; i < 5; i++) {
    await sleep(800);
    assert.equal((await a.call('wait_for', { watch, timeout_s: 1 })).structuredContent.fired, false);
  }
  const ids = (await tabsOf(a)).map(t => t.tab);
  assert.ok(!ids.includes(left) && ids.includes(waited), JSON.stringify(ids));
  a.kill(); extension.stop();
});

test('when a tab was last used survives a server restart', async () => {
  const { env } = setup({ EBU_TAB_IDLE_MS: '4000' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  let t0;
  const used = (await a.call('open_tab', { url: 'https://a/' })).structuredContent.tab;
  t0 = Date.now();
  await sleep(2500 - (Date.now() - t0));
  assert.ok(!(await a.call('read_page', { tab: used })).isError);
  const state = JSON.parse(readFileSync(join(env.EBU_STATE_DIR, 'tabs.json'), 'utf8'));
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
  assert.equal(opened, 'Opened t140. https://example.com/board.ino\nChrome started a download from this address, saved as C:\\Downloads\\board.ino (82 bytes). Move it if it belongs elsewhere.');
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

test('a load that failed while Chrome downloaded the same address says both, the failure first', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  extension.handlers['tabs.navigate'] = (p, reply, error, fake) => fake.send({ type: 'response', id: fake.log.at(-1).id, ok: false, error: { code: 'NAVIGATION_FAILED', message: 'The page did not load (https://example.com/r.pdf). Chrome showed its error page.', data: { chromeDownloads: [{ state: 'complete', filename: 'C:\\Downloads\\r.pdf', bytes: 10 }] } } });
  const said = text(await client.call('navigate', { tab: 't101', url: 'https://example.com/r.pdf' }));
  client.kill(); extension.stop();
  assert.equal(said, 'NAVIGATION_FAILED: The page failed to load. The page did not load (https://example.com/r.pdf). Chrome showed its error page. Chrome started a download from this address, saved as C:\\Downloads\\r.pdf (10 bytes). Move it if it belongs elsewhere. Check the URL and use read_page to see where the tab landed.');
});

// The install's link to the running server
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

test('setup waits for extension work a call stopped waiting for, until the extension answers it or its time is up', async t => {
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
  const at = { asked: Date.now() }, since = time => (time ? `${time - at.asked} ms` : 'never');
  extension.handlers['tabs.close'] = (p, reply, error, fake) => {
    at.arrived = Date.now();
    fake.child.once('exit', () => { at.gone = Date.now(); });
    setTimeout(() => { at.cut = Date.now(); fake.stop(); }, 300);
  };
  const lost = await a.call('close_tab', { tab: 't102', user_tab: true });
  at.answered = Date.now();
  // On which side a late one was late: on the way to the extension, or in the server that has to notice
  const noticed = () => Date.parse(/^(\S+) extension disconnected/m.exec(readFileSync(join(env.EBU_STATE_DIR, 'server.log'), 'utf8'))?.[1]);
  for (let i = 0; i < 50 && !((at.noticed = noticed()) && at.gone); i++) await sleep(100);
  t.diagnostic(`the request arrived after ${since(at.arrived)}, was cut after ${since(at.cut)}, the host was gone after ${since(at.gone)}, the server noticed after ${since(at.noticed)} and answered after ${since(at.answered)}`);
  assert.ok(lost.isError && text(lost).startsWith('EXTENSION_NOT_CONNECTED'), text(lost));
  const { deadline } = extension.log.filter(m => m.op === 'tabs.close').at(-1);
  assert.equal((await link.request('maintenance', { waitMs: 15000 })).ok, true);
  assert.ok(Date.now() >= deadline, 'setup held the server only once the request\'s deadline had passed');
  await link.request('resume');
  link.close(); a.kill();
});

test('a watch the extension lost in a reload is forgotten, even when the first comparison fails, its id is never reused, and continuing it says what to do', async () => {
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
  assert.ok(!ids.includes(tab), 'the tab closes once the limit passes');
  const state = JSON.parse(readFileSync(join(env.EBU_STATE_DIR, 'tabs.json'), 'utf8'));
  assert.deepEqual(state.watches, {});
  const other = (await a.call('open_tab', { url: 'https://b/' })).structuredContent.tab;
  const next = (await a.call('wait_for', { tab: other, text: 'Signed in', timeout_s: 1 })).structuredContent.watch;
  assert.notEqual(next, watch);
  const lost = await a.call('wait_for', { watch });
  assert.ok(lost.isError && text(lost).startsWith('WATCH_NOT_FOUND: That watch is no longer running.'), text(lost));
  assert.match(text(lost), /read_page, then start a new wait_for/);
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
  assert.deepEqual(JSON.parse(readFileSync(join(env.EBU_STATE_DIR, 'tabs.json'), 'utf8')).watches, {});
  a.kill(); extension.stop();
});

test('a saved login waits for another action in the same window of the user\'s', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  const at = {};
  // Another action in the same window holds it for 1.5 s
  extension.handlers['page.act'] = (p, reply) => setTimeout(() => { at.actDone = Date.now(); reply({ effect: { did: 'clicked' } }); }, 1500);
  extension.handlers['login.prepare'] = (p, reply, error, fake) => { at.began ??= Date.now(); delete fake.handlers['login.prepare']; fake.onMessage({ type: 'request', id: fake.log.at(-1).id, op: 'login.prepare', params: p }); };
  const slow = client.call('click', { tab: 't101', ref: 'e1' });
  await sleep(300);
  const r = await client.call('sign_in_with_saved_login', { tab: 't102', ref: 'e3', account: 'ada@example.com' });
  assert.ok(!r.isError, text(r));
  assert.ok(at.actDone, 'the login finished while another action still held its window');
  assert.ok(!(await slow).isError);
  assert.ok(at.began >= at.actDone, `the login began ${at.actDone - at.began} ms before the other action in its window finished`);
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

test('an argument a tool does not have and a tool there is not are refused before anything happens, with what there is', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  assert.ok(!(await client.call('list_tabs')).isError);
  const refused = async (tool, args) => { const r = await client.call(tool, args); assert.ok(r.isError, tool); return text(r); };
  assert.match(await refused('open_tab', { url: 'https://a.example/', keep: true }), /^INVALID_ARGUMENT: .*open_tab has no argument named keep\. Its arguments: .*for_user/);
  assert.match(await refused('open_tab', { url: 'https://a.example/', front: 'yes' }), /front takes true or false/);
  for (const tool of ['keep_tab', 'focus_tab']) assert.match(await refused(tool, { tab: 't102' }), new RegExp(`^UNKNOWN_TOOL: There is no such tool\\. ${tool} is not one of .*show_tab.* call reaches the tools there are now, but as another agent, .* Nothing was done\\.$`));
  assert.ok(!extension.log.some(m => ['tabs.open', 'tabs.show', 'stage.new'].includes(m.op)));
  // One left out may come as null
  assert.ok(!(await client.call('read_page', { tab: 't102', scope: null })).isError);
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

// ---------- one action, once, for the right tab ----------

const docs = { id: 77, title: 'Docs - Google Chrome', rect: [0, 0, 1000, 800] };
const openedBy = env => helperLog(env).filter(e => e.op === 'file_dialog.open');
const presses = env => helperLog(env).filter(e => e.pressed).length;

test('upload to a control with no file field presses it once as a person would and answers the Open dialog that press raised, however long that takes', async () => {
  const { env, dir } = setup({ EBU_FAKE_OPEN_MS: '5000' });
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  await client.call('click', { tab: 't102', ref: 'e6' }); // the menu the item is in, opened a moment before
  extension.handlers['upload.set'] = (p, reply, error) => error('NOT_FILE_INPUT', 'menuitem "Upload" is not a file field.');
  extension.shows = ['launch.json'];
  writeFileSync(env.EBU_FAKE_PRESS_DIALOG, JSON.stringify({ ...docs, kind: 'open', dialog: 9100 }));
  const r = await client.call('upload', { tab: 't102', ref: 'e7', paths: [join(dir, 'launch.json')] });
  assert.ok(!r.isError, text(r));
  assert.deepEqual([r.structuredContent.how, r.structuredContent.attached, r.structuredContent.shown], ['open_dialog', 1, ['launch.json']]);
  assert.equal(presses(env), 1);
  assert.equal(openedBy(env)[0].params.dialog, 9100);
  assert.equal(extension.log.find(m => m.op === 'upload.set').params.click, false, 'the extension made no click of its own first');
  client.kill(); extension.stop();
});

test('an Open dialog that comes after an upload stopped waiting for it is answered without a second press, as the answer says', async () => {
  await Promise.all([200, 3000].map(async late => {
    const { env, dir } = setup();
    const client = new Client(env);
    await client.init();
    const extension = new FakeExtension(env).start();
    await helperUp(client);
    writeFileSync(join(dir, 'launch.json'), '{}');
    extension.handlers['upload.set'] = (p, reply, error) => error('NOT_FILE_INPUT', 'button "Attach" is not a file field.');
    const paths = [join(dir, 'launch.json')], said = text(await client.call('upload', { tab: 't102', ref: 'e7', paths }));
    assert.match(said, /^UPLOAD_FAILED: The control was pressed, and no file picker opened within 3 s\. One can still open, so do not press it again yet\. .*browser_prompts.*without ref/);
    setTimeout(() => {
      const open = { ...docs, kind: 'open', dialog: 9150 };
      writeFileSync(env.EBU_FAKE_PROMPTS, JSON.stringify([{ id: 9150, kind: 'open', title: 'Open', window: docs }]));
      writeFileSync(env.EBU_FAKE_DIALOG_TRIGGER, JSON.stringify(open));
      extension.shows = ['launch.json'];
    }, late);
    // The agent does what the answer says
    let there = false;
    for (let i = 0; i < 60 && !(there = /Open dialog/.test(text(await client.call('browser_prompts', { action: 'list' })))); i++) await sleep(100);
    assert.ok(there, 'browser_prompts names the dialog');
    assert.equal(openedBy(env).length, 0, 'nothing else answered it');
    extension.before = true; // the page names no file until the dialog took it
    const answered = await client.call('upload', { tab: 't102', paths });
    assert.ok(!answered.isError && answered.structuredContent.confirmed, text(answered));
    assert.deepEqual([presses(env), openedBy(env).length], [1, 1], 'pressed once and attached once');
    client.kill(); extension.stop();
  }));
});

test('files Chrome\'s Open dialog took count as attached only when each of them is new on the page', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  extension.handlers['upload.set'] = (p, reply, error) => error('NOT_FILE_INPUT', 'menuitem "Upload" is not a file field.');
  writeFileSync(join(dir, 'launch.json'), '{}');
  // Chrome taking the files is no sign that the page did
  extension.shows = [];
  writeFileSync(env.EBU_FAKE_PRESS_DIALOG, JSON.stringify({ ...docs, kind: 'open', dialog: 9101 }));
  const quiet = await client.call('upload', { tab: 't102', ref: 'e7', paths: [join(dir, 'launch.json')] });
  assert.equal(quiet.structuredContent.confirmed, false);
  assert.match(text(quiet), /the page shows no sign of them/);
  // One of two files on the page is not both of them
  writeFileSync(join(dir, 'second.json'), '{}');
  extension.shows = ['launch.json'];
  writeFileSync(env.EBU_FAKE_PRESS_DIALOG, JSON.stringify({ ...docs, kind: 'open', dialog: 9102 }));
  const half = await client.call('upload', { tab: 't102', ref: 'e7', paths: [join(dir, 'launch.json'), join(dir, 'second.json')] });
  assert.deepEqual([half.structuredContent.confirmed, half.structuredContent.shown], [false, ['launch.json']]);
  // Named on the page before, a file is no sign that it came again
  extension.showed = ['launch.json'];
  writeFileSync(env.EBU_FAKE_PRESS_DIALOG, JSON.stringify({ ...docs, kind: 'open', dialog: 9103 }));
  assert.equal((await client.call('upload', { tab: 't102', ref: 'e7', paths: [join(dir, 'launch.json')] })).structuredContent.confirmed, false);
  // Nor is one that is new beside it
  extension.shows = ['launch.json', 'second.json'];
  writeFileSync(env.EBU_FAKE_PRESS_DIALOG, JSON.stringify({ ...docs, kind: 'open', dialog: 9104 }));
  assert.equal((await client.call('upload', { tab: 't102', ref: 'e7', paths: [join(dir, 'launch.json'), join(dir, 'second.json')] })).structuredContent.confirmed, false);
  client.kill(); extension.stop();
});

test('upload never answers an Open dialog that is not from its own press', async () => {
  // The helper asks, the page agrees, somebody else's dialog comes up in the same window, and the press is then refused
  const { env, dir } = setup({ EBU_FAKE_REFUSE_AFTER_YES: 'NOT_VISIBLE' });
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  extension.handlers['upload.set'] = (p, reply, error) => error('NOT_FILE_INPUT', 'button "Add" is not a file field.');
  writeFileSync(env.EBU_FAKE_PRESS_DIALOG, JSON.stringify({ ...docs, kind: 'open', dialog: 9200 }));
  const paths = [join(dir, 'launch.json')];
  const refused = await client.call('upload', { tab: 't102', ref: 'e7', paths });
  assert.ok(refused.isError && text(refused).startsWith('NOT_VISIBLE'), text(refused));
  await sleep(500);
  assert.deepEqual([openedBy(env).length, presses(env)], [0, 0]);
  client.kill(); extension.stop();
});

test('a press that opens no file dialog attaches nothing and says what it did', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  extension.handlers['upload.set'] = (p, reply, error) => error('NOT_FILE_INPUT', 'button "Add" is not a file field.');
  extension.handlers['page.observe'] = (p, reply) => reply(p.phase === 'end' ? { effect: { changes: ['menu "Add" opened'] } } : { observing: true });
  const menu = await client.call('upload', { tab: 't102', ref: 'e7', paths: [join(dir, 'launch.json')] });
  assert.ok(menu.isError && text(menu).startsWith('UPLOAD_FAILED'), text(menu));
  assert.match(text(menu), /menu "Add" opened/);
  assert.equal(presses(env), 1);
  client.kill(); extension.stop();
});

test('an Open dialog two agents could have raised on one tab is left alone', async () => {
  const { env, dir } = setup();
  const a = new Client(env); const b = new Client(env);
  await a.init(); await b.init();
  const extension = new FakeExtension(env).start();
  await helperUp(a);
  extension.handlers['page.act'] = (p, reply) => reply({ effect: { did: 'clicked', filePicker: { api: 'input' } } });
  extension.handlers['upload.set'] = (p, reply, error) => error('NOT_FILE_INPUT', 'button "Add" is not a file field.');
  await b.call('click', { tab: 't102', ref: 'e6' }); // its picker can still come
  writeFileSync(env.EBU_FAKE_PRESS_DIALOG, JSON.stringify({ ...docs, kind: 'open', dialog: 9400 }));
  const r = await a.call('upload', { tab: 't102', ref: 'e7', paths: [join(dir, 'launch.json')] });
  assert.ok(r.isError, text(r));
  assert.equal(openedBy(env).length, 0);
  a.kill(); b.kill(); extension.stop();
});

test('a Save As in the window a working tab was in before its page was drawn elsewhere is not its own', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  const tab = (await client.call('open_tab', { url: 'https://a/' })).structuredContent.tab;
  await sleep(4000); // its window has been let go
  extension.agentWindow().held = 'another tab'; // so its page is drawn in a second one
  extension.handlers['page.act'] = (p, reply) => setTimeout(() => {
    writeFileSync(env.EBU_FAKE_DIALOG_TRIGGER, JSON.stringify({ id: 4000 + extension.agentWindow().id, title: 'Easy Browser Use', rect: [0, 0, 1000, 800], dialog: 9500 }));
    setTimeout(() => reply({ effect: { did: 'clicked', chromeDownloads: [{ state: 'in_progress', filename: '' }] } }), 500);
  }, 200);
  await client.call('click', { tab, ref: 'e1' });
  assert.ok(!helperLog(env).some(e => e.op === 'file_dialog.save'), 'the other window\'s Save As was left alone');
  client.kill(); extension.stop();
});

test('download presses a button once, as a person would, takes only a download of its own, and leaves any other Save As alone', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  const folder = join(dir, 'out');
  extension.handlers['download.fetch'] = (p, reply, error) => error('NOT_A_LINK', 'e5 is a button');
  let after = {};
  extension.handlers['page.observe'] = async (p, reply) => { if (p.phase === 'end') await sleep(600); reply(p.phase === 'end' ? { effect: after } : { observing: true }); };
  // A Save As comes up in the window at the press, and no download of this click's does
  writeFileSync(env.EBU_FAKE_PRESS_DIALOG, JSON.stringify({ ...docs, dialog: 9300 }));
  const other = await client.call('download', { tab: 't102', ref: 'e5', folder });
  assert.ok(other.isError && text(other).startsWith('DOWNLOAD_FAILED'), text(other));
  assert.equal(presses(env), 1);
  assert.ok(!helperLog(env).some(e => e.op === 'file_dialog.save'), 'the Save As was not answered');
  // The same with a download that waits for its name
  after = { chromeDownloads: [{ downloadId: 5, state: 'in_progress', filename: '' }] };
  writeFileSync(env.EBU_FAKE_PRESS_DIALOG, JSON.stringify({ ...docs, dialog: 9301 }));
  const own = await client.call('download', { tab: 't102', ref: 'e5', folder });
  assert.ok(!own.isError, text(own));
  assert.equal(own.structuredContent.how, 'click_save_as');
  assert.equal(helperLog(env).find(e => e.op === 'file_dialog.save').params.dialog, 9301);
  assert.ok(!extension.log.some(m => m.op === 'download.click'), 'no scripted click came first');
  client.kill(); extension.stop();
});

test('an action whose answer is lost with the server is never made again, scrolling included, and a read is', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await client.call('list_tabs');
  for (const [tool, args, op, times] of [['scroll', {}, 'page.act', 1], ['click', { ref: 'e1' }, 'page.act', 1], ['read_page', {}, 'page.read', 2]]) {
    const before = extension.log.filter(m => m.op === op).length;
    let hold = true;
    extension.handlers[op] = (p, reply) => { if (!hold) reply({ effect: {}, text: 'x' }); };
    const call = client.call(tool, { tab: 't102', ...args });
    for (let i = 0; i < 80 && extension.log.filter(m => m.op === op).length === before; i++) await sleep(50);
    hold = false;
    process.kill(serverPid(env));
    const r = await call;
    assert.equal(Boolean(r.isError), times === 1, text(r));
    if (times === 1) assert.match(text(r), /^SERVER_RESTARTED/);
    await sleep(500);
    assert.equal(extension.log.filter(m => m.op === op).length - before, times, tool);
    delete extension.handlers[op];
  }
  client.kill(); extension.stop();
});

test('a Send whose page answers late is sent once, and the result says what is not known yet', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  extension.handlers['page.act'] = (p, reply) => setTimeout(() => reply({ effect: { did: { clicked: 'button "Send"' }, changed: false } }), 1300);
  const r = await client.call('click', { tab: 't102', ref: 'e1' });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /button "Send"/);
  assert.equal(extension.log.filter(m => m.op === 'page.act').length, 1);
  client.kill(); extension.stop();
});

test('a popup belongs to the agent whose action opened it, also when another agent acted on the same tab a moment before', async () => {
  const { env } = setup();
  const a = new Client(env); const b = new Client(env);
  await a.init(); await b.init();
  const extension = new FakeExtension(env).start();
  await a.call('click', { tab: 't102', ref: 'e1' });
  extension.handlers['page.act'] = async (p, reply, error, fake) => {
    fake.windows[0].tabs.push({ id: 880, index: 2, active: false, title: 'Popup', url: 'https://popup.example/' });
    fake.send({ type: 'event', event: 'tab.created', data: { tab: 880, openerTabId: 102, agent: true } });
    await sleep(100);
    reply({ effect: { did: 'clicked' } });
  };
  await b.call('click', { tab: 't102', ref: 'e1' });
  assert.equal((await tabsOf(b)).find(t => t.tab === 't880').owner, 'yours');
  assert.equal((await tabsOf(a)).find(t => t.tab === 't880').owner, 'agent');
  a.kill(); b.kill(); extension.stop();
});

test('whose a new tab is, the extension says: a late child of a working tab is its agent\'s, and one it does not name stays the user\'s', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const tab = Number((await client.call('open_tab', { url: 'https://work.example/' })).structuredContent.tab.slice(1));
  const born = (id, more) => { extension.windows[0].tabs.push({ id, index: 2, active: false, title: 'New', url: `https://${id}.example/` }); extension.send({ type: 'event', event: 'tab.created', data: { tab: id, windowId: 1, ...more } }); };
  born(880, { agent: true, openerTabId: tab, outside: true });
  await client.call('click', { tab: 't102', ref: 'e1' });
  born(881, { agent: false }); // the user's own click in the page the agent just acted in
  await sleep(300);
  const owner = async id => (await tabsOf(client)).find(t => t.tab === `t${id}`).owner;
  assert.deepEqual([await owner(880), await owner(881)], ['yours', 'user']);
  assert.ok(extension.marks.working.includes(880) && !extension.marks.working.includes(881), JSON.stringify(extension.marks));
  client.kill(); extension.stop();
});

test('the page that opened a popup is drawn for it again after a server that ended, before the popup is read', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env, { profile: 'p0000000000000001' }).start();
  const opener = Number((await client.call('open_tab', { url: 'https://site.example/' })).structuredContent.tab.slice(1));
  extension.windows.push({ id: 60, focused: false, state: 'normal', type: 'popup', left: 0, top: 0, width: 480, height: 560, tabs: [{ id: 960, index: 0, active: true, title: 'Provider', url: 'https://provider.example/' }] });
  extension.send({ type: 'event', event: 'tab.created', data: { tab: 960, windowId: 60, agent: true, openerTabId: opener, popup: true, bounds: { left: 0, top: 0, width: 480, height: 560 } } });
  await sleep(500);
  const taken = () => extension.log.filter(m => m.op === 'stage.take' && m.params.id === opener).length;
  const before = taken();
  for (const w of extension.windows) w.held = null;
  process.kill(serverPid(env));
  assert.ok(!(await client.call('read_page', { tab: 't960' })).isError);
  const read = extension.log.findLastIndex(m => m.op === 'page.read' && m.params.id === 960);
  assert.ok(extension.log.slice(0, read).filter(m => m.op === 'stage.take' && m.params.id === opener).length > before, 'the opener is drawn again first');
  client.kill(); extension.stop();
});

test('a Save As beside a click whose own download is done is not that click\'s, and is left alone', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  extension.handlers['page.act'] = async (p, reply) => {
    writeFileSync(env.EBU_FAKE_DIALOG_TRIGGER, JSON.stringify({ id: 77, title: 'Docs - Google Chrome', rect: [0, 0, 1000, 800] }));
    await sleep(400);
    reply({ effect: { did: 'clicked', chromeDownloads: [{ state: 'complete', filename: 'C:\\x\\done.pdf' }] } });
  };
  await client.call('click', { tab: 't102', ref: 'e1' });
  await sleep(1500);
  assert.ok(!helperLog(env).some(e => e.op === 'file_dialog.save'));
  client.kill(); extension.stop();
});

test('a drag by pixels takes two whole numbers, and files that never reached the page leave a shown tab shown', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  assert.ok(!(await client.call('click', { tab: 't102', ref: 'e1', drag_by: [200, 0] })).isError);
  assert.deepEqual(extension.log.find(m => m.op === 'page.act').params.by, [200, 0]);
  assert.match(text(await client.call('click', { tab: 't102', ref: 'e1', drag_by: [200] })), /drag_by takes a list of two whole numbers/);
  const tab = (await client.call('open_tab', { url: 'https://a.example/', for_user: true })).structuredContent.tab;
  writeFileSync(join(dir, 'a.txt'), 'a');
  const owner = async () => (await tabsOf(client)).find(t => t.tab === tab).owner;
  extension.handlers['upload.set'] = (p, reply, error) => error('UPLOAD_FAILED', 'The bytes of a.txt did not all arrive.', { untouched: true });
  assert.ok((await client.call('upload', { tab, ref: 'e1', paths: [join(dir, 'a.txt')] })).isError);
  assert.equal(await owner(), 'shown');
  extension.handlers['upload.set'] = (p, reply, error) => error('UPLOAD_FAILED', 'The page refused them.');
  assert.ok((await client.call('upload', { tab, ref: 'e1', paths: [join(dir, 'a.txt')] })).isError);
  assert.equal(await owner(), 'shown');
  client.kill(); extension.stop();
});

test('a popup is shown to the user after a server that ended too, and is theirs also when its window did not show in time', async () => {
  for (const [works, extra] of [[true, {}], [false, { EBU_FAKE_GIVE: 'no' }]]) {
    const { env } = setup(extra);
    const client = new Client(env);
    await client.init();
    const extension = new FakeExtension(env, { profile: 'p0000000000000001' }).start();
    const opener = Number((await client.call('open_tab', { url: 'https://site.example/' })).structuredContent.tab.slice(1));
    extension.windows.push({ id: 60, focused: false, state: 'normal', type: 'popup', left: 0, top: 0, width: 480, height: 560, tabs: [{ id: 960, index: 0, active: true, title: 'Provider', url: 'https://provider.example/' }] });
    extension.send({ type: 'event', event: 'tab.created', data: { tab: 960, windowId: 60, agent: true, openerTabId: opener, popup: true, bounds: { left: 0, top: 0, width: 480, height: 560 } } });
    await sleep(500);
    process.kill(serverPid(env));
    await sleep(300);
    for (const w of extension.windows) w.held = null;
    extension.reload();
    await sleep(700);
    for (let i = 0; i < 30 && (await client.call('list_tabs')).isError; i++) await sleep(200);
    const shown = await client.call('show_tab', { tab: 't960' });
    assert.equal(!shown.isError, works, text(shown));
    const asked = helperLog(env).filter(e => ['window.which', 'window.give'].includes(e.op)).slice(-2);
    assert.deepEqual(asked.map(e => e.op), ['window.which', 'window.give']);
    assert.deepEqual([asked[0].params.of, asked[0].params.nth, asked[1].params.window], [1, 0, 7001]);
    assert.equal((await tabsOf(client)).find(t => t.tab === 't960').owner, 'shown');
    client.kill(); extension.stop();
  }
});

test('a download that goes on after the click is followed to its end, and one that runs on is named as running', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  const file = join(env.EBU_DOWNLOADS, 'large.zip');
  extension.handlers['download.fetch'] = (p, reply, error) => error('NOT_A_LINK', 'e6 is a button');
  extension.handlers['page.observe'] = (p, reply) => {
    if (p.phase !== 'end') return reply({ observing: true });
    reply({ effect: { chromeDownloads: [{ downloadId: 5, state: 'in_progress', filename: file, bytes: 3 }] } });
    setTimeout(() => { writeFileSync(file, 'the whole file'); extension.send({ type: 'event', event: 'download.changed', data: { id: 5, state: 'complete', filename: file } }); }, 2500);
  };
  const r = await client.call('download', { tab: 't102', ref: 'e6', folder: join(dir, 'out') });
  assert.ok(!r.isError, text(r));
  assert.equal(readFileSync(join(dir, 'out', 'large.zip'), 'utf8'), 'the whole file');
  client.kill(); extension.stop();
});

test('a file Chrome holds back is told as that, with the user\'s Keep as the way, and with download for an address the agent gave', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  const file = join(env.EBU_DOWNLOADS, 'config.bin');
  const held = { downloadId: 5, state: 'in_progress', filename: file, bytes: 10, totalBytes: 10, url: 'http://router.example/save?token=abc' };
  extension.handlers['download.fetch'] = (p, reply, error) => error('NOT_A_LINK', 'e6 is a button');
  let after = held;
  extension.handlers['page.observe'] = (p, reply) => reply(p.phase === 'end' ? { effect: { chromeDownloads: [after] } } : { observing: true });
  // A button: it may have built the file or sent a form, so its address is not named
  const button = text(await client.call('download', { tab: 't102', ref: 'e6' }));
  assert.match(button, /^DOWNLOAD_HELD: .*until the user keeps it\. It has all of .*config\.bin\. Tell the user .* Do not press the control again/);
  assert.doesNotMatch(button, /token|router\.example|goes on by itself/);
  // The user keeps it while the call waits: it is saved like any other
  extension.handlers['page.observe'] = (p, reply) => {
    if (p.phase !== 'end') return reply({ observing: true });
    reply({ effect: { chromeDownloads: [{ ...held, downloadId: 6 }] } });
    setTimeout(() => { writeFileSync(file, '0123456789'); extension.send({ type: 'event', event: 'download.changed', data: { id: 6, state: 'complete', filename: file } }); }, 500);
  };
  const kept = await client.call('download', { tab: 't102', ref: 'e6' });
  assert.ok(!kept.isError, text(kept));
  // They discard it instead
  extension.handlers['page.observe'] = (p, reply) => {
    if (p.phase !== 'end') return reply({ observing: true });
    reply({ effect: { chromeDownloads: [{ ...held, downloadId: 7 }] } });
    setTimeout(() => extension.send({ type: 'event', event: 'download.changed', data: { id: 7, state: 'interrupted', error: 'USER_CANCELED' } }), 500);
  };
  const discarded = text(await client.call('download', { tab: 't102', ref: 'e6' }));
  assert.match(discarded, /^DOWNLOAD_FAILED: /);
  assert.doesNotMatch(discarded, /Keep/);
  // An address the agent gave can be fetched, and nothing else is said of it than of a finished one
  extension.handlers['tabs.navigate'] = (p, reply) => reply({ url: p.url, title: '', status: 'complete', chromeDownloads: [held] });
  const given = text(await client.call('navigate', { tab: 't101', url: 'http://router.example/config.bin' }));
  assert.match(given, /holds .*config\.bin back until the user keeps it .*To save it to a chosen folder, use download with this address\.$/);
  // The same from an address that is secure, or on this computer, is a download that goes on
  for (const url of ['https://router.example/x', 'http://localhost:8080/x', 'http://127.0.0.1/x']) {
    extension.handlers['tabs.navigate'] = (p, reply) => reply({ url: p.url, title: '', status: 'complete', chromeDownloads: [{ ...held, url }] });
    assert.match(text(await client.call('navigate', { tab: 't101', url: 'https://x.example/config.bin' })), /still saving it to .*config\.bin\./, url);
  }
  client.kill(); extension.stop();
});

test('a file over plain http that was not finished when Chrome was last asked is told as either still coming or held back', async () => {
  const { env } = setup({ EBU_CALL_LIMIT_MS: '17000' });
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  extension.handlers['download.fetch'] = (p, reply, error) => error('NOT_A_LINK', 'e6 is a button');
  const part = { downloadId: 5, state: 'in_progress', filename: join(env.EBU_DOWNLOADS, 'config.bin'), bytes: 3, totalBytes: 10, url: 'http://router.example/save?token=abc' };
  let late = 0;
  const press = async download => {
    extension.handlers['page.observe'] = (p, reply) => {
      reply(p.phase === 'end' ? { effect: { chromeDownloads: [download] } } : { observing: true });
      if (p.phase === 'end') setTimeout(() => { late = download.downloadId; extension.send({ type: 'event', event: 'download.changed', data: { id: late, state: 'in_progress', bytesReceived: 10, totalBytes: 10 } }); }, 300);
    };
    return text(await client.call('download', { tab: 't102', ref: 'e6' }));
  };
  // The rest comes while the call waits, or how much there is was never known
  for (const download of [part, { ...part, downloadId: 6, bytes: 10, totalBytes: null }]) {
    const said = await press(download);
    assert.match(said, /^DOWNLOAD_UNSURE: .*It goes to .*config\.bin\. It may still be downloading, or be waiting for the user to choose Keep .* Do not press the control again/);
    assert.doesNotMatch(said, /token|router\.example|goes on by itself|It has all/);
    assert.equal(late, download.downloadId); // told while the call waited
  }
  // From a secure address nothing is held back
  assert.match(await press({ ...part, downloadId: 7, url: 'https://router.example/save' }), /^DOWNLOAD_RUNNING: .*goes on by itself/);
  extension.handlers['tabs.navigate'] = (p, reply) => reply({ url: p.url, title: '', status: 'complete', chromeDownloads: [part] });
  assert.match(text(await client.call('navigate', { tab: 't101', url: 'http://router.example/config.bin' })), /not finished yet as .*config\.bin, and may hold it back until the user keeps it .*use download with this address\.$/);
  client.kill(); extension.stop();
});

test('while the helper takes long to start again, open_tab says so, and works as soon as it is back', async () => {
  const { env, dir } = setup();
  env.EBU_FAKE_SLOW_START = join(dir, 'slow-start');
  env.EBU_FAKE_HANG = join(dir, 'hang');
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  writeFileSync(env.EBU_FAKE_SLOW_START, '22000');
  const old = (await client.call('status')).structuredContent.helper.pid;
  process.kill(old);
  for (let i = 0; i < 100 && (await client.call('status')).structuredContent.helper.pid === old; i++) await sleep(100);
  const opened = () => extension.log.filter(m => m.op === 'tabs.open').length;
  const r = await client.call('open_tab', { url: 'https://a.example/' });
  assert.match(text(r), /^HELPER_STARTING: The desktop helper is not ready, and opening a page needs it\. .*Nothing was opened\. Try it again shortly\. If it goes on, status gives the reason\.$/);
  assert.equal(opened(), 0);
  // Nothing but another try is needed. One that comes before the helper is there waits for it.
  const again = await client.call('open_tab', { url: 'https://a.example/' });
  assert.ok(!again.isError, text(again));
  assert.equal(opened(), 1);
  // The same for one that hangs before the page is opened, and is ended for it
  rmSync(env.EBU_FAKE_SLOW_START);
  writeFileSync(env.EBU_FAKE_HANG, '');
  assert.match(text(await client.call('open_tab', { url: 'https://b.example/' })), /^HELPER_STARTING: .*Nothing was opened\. Try it again shortly\./);
  rmSync(env.EBU_FAKE_HANG);
  assert.equal(opened(), 1);
  assert.ok(!(await client.call('open_tab', { url: 'https://b.example/' })).isError);
  client.kill(); extension.stop();
});

test('when Chrome makes no window in time, open_tab says that nothing was opened', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  extension.handlers['stage.new'] = () => {}; // no answer
  const r = await client.call('open_tab', { url: 'https://a.example/' });
  assert.match(text(r), /^NO_AGENT_WINDOW: Chrome made no window for the page in time\. Nothing was opened or done/);
  assert.ok(!extension.log.some(m => m.op === 'tabs.open'));
  client.kill(); extension.stop();
});

test('a closed tab\'s window that another page has by now is not hidden by the late end of the first', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const first = (await client.call('open_tab', { url: 'https://a.example/' })).structuredContent.tab;
  extension.handlers['stage.release'] = async (p, reply) => { await sleep(1500); reply({}); };
  await client.call('close_tab', { tab: first });
  assert.ok(!(await client.call('open_tab', { url: 'https://b.example/' })).isError);
  assert.equal(extension.windows.filter(w => w.stage).length, 1, 'both had the same window');
  await sleep(2000);
  assert.ok(!helperLog(env).some(e => e.op === 'window.unlight'), 'the second page stays drawn');
  delete extension.handlers['stage.release'];
  await sleep(1500);
  assert.equal(helperLog(env).filter(e => e.op === 'window.unlight').length, 1, 'and is let go when its own time is up');
  client.kill(); extension.stop();
});

test('a page that asks before it is left closes when nobody is there to answer, and a tab that stays keeps its owner', async () => {
  const { env } = setup({ EBU_TAB_IDLE_MS: '1500' });
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const asks = Number((await client.call('open_tab', { url: 'https://draft.example/' })).structuredContent.tab.slice(1));
  const stays = Number((await client.call('open_tab', { url: 'https://stays.example/' })).structuredContent.tab.slice(1));
  extension.asking = new Set([asks]);
  extension.beforeClose = () => {};
  const close = p => { const found = extension.tab(p.id); found.w.tabs = found.w.tabs.filter(t => t.id !== p.id); extension.send({ type: 'event', event: 'tab.removed', data: { tab: p.id } }); };
  const sure = [];
  extension.handlers['tabs.close'] = (p, reply, error) => { sure.push([p.id, p.sure]); if (p.id === stays && sure.filter(([id]) => id === stays).length < 3) return error('INTERNAL', 'Chrome kept the tab.'); close(p); reply({}); };
  for (let i = 0; i < 60 && extension.tab(asks); i++) await sleep(100);
  assert.ok(!extension.tab(asks));
  assert.ok(sure.every(([, s]) => s === true));
  for (let i = 0; i < 80 && extension.tab(stays); i++) await sleep(100);
  assert.ok(!extension.tab(stays), 'it was asked again until it closed');
  // An agent's own close leaves the question to it
  const own = (await client.call('open_tab', { url: 'https://own.example/' })).structuredContent.tab;
  sure.length = 0;
  await client.call('close_tab', { tab: own });
  assert.equal(sure[0][1], undefined);
  client.kill(); extension.stop();
});

test('pages whose step is over are let go side by side, within four seconds, however long each takes', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const at = [];
  extension.handlers['stage.release'] = async (p, reply, error, fake) => { at.push(Date.now()); await sleep(1000); const w = fake.windows.find(w => w.held && w.tabs.some(t => t.id === p.id)); if (w) w.held = null; reply({}); };
  const opened = await Promise.all([1, 2, 3].map(i => client.call('open_tab', { url: `https://${i}.example/` })));
  assert.ok(opened.every(r => !r.isError));
  const done = Date.now();
  for (let i = 0; i < 60 && at.length < 3; i++) await sleep(100);
  assert.equal(at.length, 3);
  assert.ok(Math.max(...at) - done < 3000, `released after ${at.map(t => t - done)} ms`);
  client.kill(); extension.stop();
});

test('without the desktop helper a working tab opens beside the user\'s own, unselected, and closes with its agent', async () => {
  const { env } = setup({ EBU_HELPER_LAUNCH: 'none', EBU_GRACE_MS: '1000' });
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const tab = (await client.call('open_tab', { url: 'https://a.example/' })).structuredContent.tab;
  const { place, front } = extension.log.find(m => m.op === 'tabs.open').params;
  assert.deepEqual([place, front], ['user', false]);
  assert.ok(!(await client.call('read_page', { tab })).isError);
  assert.ok(!(await client.call('click', { tab, ref: 'e1' })).isError);
  assert.ok(!extension.log.some(m => m.op.startsWith('stage.')), 'no window is made for a step that needs none');
  assert.equal((await tabsOf(client)).find(t => t.tab === tab).owner, 'yours');
  client.kill();
  for (let i = 0; i < 50 && extension.tab(Number(tab.slice(1))); i++) await sleep(100);
  assert.ok(!extension.tab(Number(tab.slice(1))));
  extension.stop();
});

test('a tab an ended session left stays while another agent watches it', async () => {
  const { env } = setup({ EBU_GRACE_MS: '1000' });
  const a = new Client(env); const b = new Client(env);
  await a.init(); await b.init();
  const extension = new FakeExtension(env).start();
  const tab = (await a.call('open_tab', { url: 'https://a/' })).structuredContent.tab;
  const { watch } = (await b.call('wait_for', { tab, text: 'Done', timeout_s: 1 })).structuredContent;
  a.kill();
  await sleep(2500);
  assert.ok((await tabsOf(b)).some(t => t.tab === tab), 'the watched tab stays');
  extension.fireWatchAfterMs = 0;
  assert.equal((await b.call('wait_for', { watch })).structuredContent.fired, true);
  for (let i = 0; i < 30 && extension.tab(Number(tab.slice(1))); i++) await sleep(100);
  assert.ok(!extension.tab(Number(tab.slice(1))), 'it closes once the watch ends');
  b.kill(); extension.stop();
});

test('what an agent types reaches neither the log nor an error', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const secret = 'hunter2 "x" \\ é';
  extension.handlers['page.act'] = (p, reply, error) => error('NOT_INTERACTABLE', `The field did not take ${p.value ?? p.text}.`);
  for (const [tool, args] of [['fill', { fields: [{ ref: 'e2', value: secret }] }], ['press_key', { text: secret }]]) {
    const r = await client.call(tool, { tab: 't102', ...args });
    assert.ok(r.isError && !JSON.stringify(r).includes('hunter2'), text(r));
    assert.match(text(r), /did not take \(hidden\)/);
  }
  extension.handlers['page.act'] = (p, reply) => reply({ secret: true, effect: { did: { filled: 'textbox', value: secret }, changes: [`It now reads ${secret}`] } });
  const r = await client.call('fill', { tab: 't102', fields: [{ ref: 'e2', value: secret }] });
  assert.ok(!r.isError && !JSON.stringify(r).includes('hunter2'), JSON.stringify(r));
  for (const file of ['server.log', 'adapter.log', 'host.log', 'tabs.json']) {
    const path = join(env.EBU_STATE_DIR, file);
    assert.ok(!existsSync(path) || !readFileSync(path, 'utf8').includes('hunter2'), file);
  }
  client.kill(); extension.stop();
});

test('a tab shown to the user stays theirs, whatever any agent does in it afterwards', async () => {
  const { env, dir } = setup({ EBU_GRACE_MS: '6000', EBU_TAB_IDLE_MS: '2500' });
  const a = new Client(env); const b = new Client(env);
  await a.init(); await b.init();
  const extension = new FakeExtension(env, { profile: 'p0000000000000001' }).start();
  await helperUp(a);
  const owner = async (client, tab) => (await tabsOf(client)).find(t => t.tab === tab)?.owner;
  writeFileSync(join(dir, 'a.txt'), 'a');
  const steps = {
    click: { ref: 'e1' }, press_key: { key: 'Enter' }, fill: { fields: [{ ref: 'e2', value: 'x' }] }, navigate: { url: 'https://a/next' },
    run_script: { code: '1' }, upload: { ref: 'e1', paths: [join(dir, 'a.txt')] }, sign_in_with_saved_login: { ref: 'e2', account: 'ada@example.com' },
  };
  const shown = [];
  for (const [i, [tool, args]] of Object.entries(steps).entries()) {
    // Both ways a tab comes to the user
    const tab = (await a.call('open_tab', { url: 'https://a/', ...(i % 2 ? { for_user: true } : {}) })).structuredContent.tab;
    if (i % 2 === 0) assert.ok(!(await a.call('show_tab', { tab })).isError);
    const r = await a.call(tool, { tab, ...args });
    assert.ok(!/yours again|will close/.test(text(r)), text(r));
    assert.deepEqual([await owner(a, tab), await owner(b, tab)], ['shown', 'user'], `after ${tool}: ${text(r)}`);
    shown.push(tab);
  }
  // A step that failed on the way, and another agent acting there
  let nth = 0;
  extension.handlers['page.act'] = (p, reply, error) => nth++ ? error('ELEMENT_NOT_FOUND', 'gone') : reply({ effect: {} });
  assert.ok((await a.call('fill', { tab: shown[0], fields: [{ ref: 'e2', value: 'x' }, { ref: 'e3', value: 'y' }] })).isError);
  delete extension.handlers['page.act'];
  assert.ok(!(await b.call('click', { tab: shown[0], ref: 'e1' })).isError);
  assert.ok((await b.call('close_tab', { tab: shown[0] })).isError);
  // The limit passes, the server starts anew, the extension reloads, and its session ends
  const there = when => { for (const tab of shown) assert.ok(extension.tab(Number(tab.slice(1))), `${tab} ${when}`); };
  const working = (await a.call('open_tab', { url: 'https://b/' })).structuredContent.tab;
  const gone = async tab => { for (let i = 0; i < 80 && extension.tab(Number(tab.slice(1))); i++) await sleep(100); return !extension.tab(Number(tab.slice(1))); };
  assert.ok(await gone(working), 'one never shown closes');
  there('after the limit');
  process.kill(serverPid(env));
  await sleep(300);
  for (const w of extension.windows) w.held = null;
  extension.reload();
  await sleep(700);
  for (let i = 0; i < 30 && (await a.call('list_tabs')).isError; i++) await sleep(200);
  assert.equal(await owner(a, shown[0]), 'shown');
  assert.deepEqual(extension.marks.shown.toSorted(), shown.map(tab => Number(tab.slice(1))).toSorted());
  assert.ok(!(await a.call('close_tab', { tab: shown.pop() })).isError, 'its own agent can close it');
  const left = (await a.call('open_tab', { url: 'https://b/' })).structuredContent.tab;
  extension.asking = new Set([Number(left.slice(1))]);
  a.kill();
  assert.ok(await gone(left), 'one never shown closes with its session, also when its page asks');
  await sleep(1500);
  there('after its session');
  assert.equal(await owner(b, shown[0]), 'user');
  b.kill(); extension.stop();
});

test('a handover that goes wrong leaves the tab with the user, unless it certainly never came before them', async () => {
  const { env } = setup({ EBU_TAB_IDLE_MS: '1500' });
  const client = new Client({ ...env, EBU_CALL_LIMIT_MS: '9000' });
  await client.init();
  const extension = new FakeExtension(env).start();
  const owner = async tab => (await tabsOf(client)).find(t => t.tab === tab)?.owner;
  const open = async () => (await client.call('open_tab', { url: 'https://a/' })).structuredContent.tab;
  const there = tab => Boolean(extension.tab(Number(tab.slice(1))));
  const gone = async (tab, ms) => { for (const end = Date.now() + ms; there(tab) && Date.now() < end;) await sleep(100); return !there(tab); };
  const move = id => { const { w, t } = extension.tab(id); w.tabs = w.tabs.filter(x => x.id !== id); w.held = null; extension.windows[0].tabs.push(t); };
  // Moved, and the answer lost
  const lost = await open();
  extension.handlers['tabs.show'] = p => move(p.id);
  assert.ok((await client.call('show_tab', { tab: lost })).isError);
  assert.equal(await owner(lost), 'shown');
  // Moved, and refused after that
  const late = await open();
  extension.handlers['tabs.show'] = (p, reply, error) => { move(p.id); error('INTERNAL', 'Chrome did not bring it forward.'); };
  assert.ok((await client.call('show_tab', { tab: late })).isError);
  assert.equal(await owner(late), 'shown');
  // Refused before it moved: it is a working tab again at once, and closes like one
  const refused = await open();
  extension.handlers['tabs.show'] = (p, reply, error) => error('INTERNAL', 'Chrome did not move the tab.');
  assert.ok((await client.call('show_tab', { tab: refused })).isError);
  assert.equal(await owner(refused), 'yours');
  assert.ok(await gone(refused, 6000));
  // No answer, and not moved either: theirs until that is certain
  const silent = await open();
  extension.handlers['tabs.show'] = () => {};
  const asked = Date.now();
  assert.ok((await client.call('show_tab', { tab: silent })).isError);
  assert.equal(await owner(silent), 'shown');
  assert.ok(await gone(silent, 40000));
  assert.ok(Date.now() - asked > 29000, 'not while Chrome could still have moved it');
  // One that is shown on a second try is theirs for good
  delete extension.handlers['tabs.show'];
  assert.ok(there(lost) && there(late));
  assert.ok(!(await client.call('show_tab', { tab: late })).isError);
  // Opened for the user, with the answer lost, and known first as a tab an agent's page opened
  const opener = await open();
  extension.handlers['tabs.open'] = p => {
    const id = extension.nextTab++;
    extension.windows[0].tabs.push({ id, index: 3, active: false, title: 'New', url: p.url });
    extension.send({ type: 'event', event: 'tab.created', data: { tab: id, windowId: 1, agent: true, openerTabId: Number(opener.slice(1)), url: p.url } });
    extension.send({ type: 'event', event: 'tab.opened', data: { open: p.open, tab: id, windowId: 1 } });
  };
  assert.ok((await client.call('open_tab', { url: 'https://for.user/', for_user: true })).isError);
  assert.equal((await tabsOf(client)).find(t => t.url === 'https://for.user/').owner, 'shown');
  await sleep(2500);
  assert.ok(extension.windows[0].tabs.some(t => t.url === 'https://for.user/'));
  client.kill(); extension.stop();
});

test('a popup shown to the user stays theirs when the click that opened it answers late', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const opener = (await client.call('open_tab', { url: 'https://site.example/' })).structuredContent.tab;
  let answer;
  extension.handlers['page.act'] = (p, reply) => {
    extension.windows.push({ id: 60, focused: false, state: 'normal', type: 'popup', left: 0, top: 0, width: 480, height: 560, tabs: [{ id: 960, index: 0, active: true, title: 'Provider', url: 'https://provider.example/' }] });
    extension.send({ type: 'event', event: 'tab.created', data: { tab: 960, windowId: 60, agent: true, openerTabId: p.id, popup: true, bounds: { left: 0, top: 0, width: 480, height: 560 } } });
    answer = () => reply({ effect: { openedTabs: [{ id: 960, url: 'https://provider.example/' }] } });
  };
  const click = client.call('click', { tab: opener, ref: 'e1' });
  for (let i = 0; i < 50 && !(await tabsOf(client)).some(t => t.tab === 't960' && t.owner === 'yours'); i++) await sleep(50);
  const shown = await client.call('show_tab', { tab: 't960' });
  assert.ok(!shown.isError, text(shown));
  answer();
  assert.ok(!(await click).isError);
  assert.equal((await tabsOf(client)).find(t => t.tab === 't960').owner, 'shown');
  client.kill(); extension.stop();
});

test('a fill that stops says how each field was left, and a script that ran out of time that it may go on', async () => {
  const { env } = setup();
  const client = new Client({ ...env, EBU_CALL_LIMIT_MS: '9000' });
  await client.init();
  const extension = new FakeExtension(env).start();
  const fields = ['e1', 'e2', 'e3'].map(ref => ({ ref, value: 'x' }));
  const second = answer => (p, reply, error) => p.ref === 'e2' ? answer(error) : reply({ effect: {} });
  for (const [answer, left] of [
    [error => error('EXPIRED', 'Its time ran out.', { part: true }), /Set before this: \[e1\]\. \[e2\] holds only a part\. Not begun: \[e3\]\./],
    [() => {}, /Set before this: \[e1\]\. \[e2\] may hold only a part\. Not begun: \[e3\]\./],
    [error => error('EXPIRED', 'Its time ran out.'), /Set before this: \[e1\]\. Not begun: \[e2\], \[e3\]\./],
    [error => error('ELEMENT_NOT_FOUND', 'e2 is gone.'), /Set before this: \[e1\]\. Not begun: \[e3\]\./],
  ]) {
    extension.handlers['page.act'] = second(answer);
    const said = text(await client.call('fill', { tab: 't102', fields }));
    assert.match(said, left);
    assert.equal(/a part/.test(said), /a part/.test(String(left)), said);
  }
  // Another call that does not wait for the fill, while the first field is being filled in
  let other;
  extension.handlers['page.act'] = async (p, reply) => { other ??= await client.call('navigate', { tab: 't102', url: 'https://elsewhere/' }); reply({ effect: {} }); };
  const acts = extension.log.filter(m => m.op === 'page.act').length;
  assert.match(text(await client.call('fill', { tab: 't102', fields })), /^FILL_STOPPED: .*Set before this: \[e1\]\. Not begun: \[e2\], \[e3\]\./);
  assert.equal(extension.log.filter(m => m.op === 'page.act').length, acts + 1);
  extension.handlers['page.script'] = () => {};
  assert.match(text(await client.call('run_script', { tab: 't102', code: '1' })), /^TIMEOUT: .*The script may still be running in the page\./);
  client.kill(); extension.stop();
});

test('a call that ran out of time says that trying again is safe only while nothing of it had gone out', async () => {
  const { env, dir } = setup();
  const client = new Client({ ...env, EBU_CALL_LIMIT_MS: '9000' }), longer = new Client({ ...env, EBU_CALL_LIMIT_MS: '16000' });
  await client.init(); await longer.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  writeFileSync(join(dir, 'a.txt'), 'a');
  const never = () => {}, safe = /^EXPIRED: /, may = /^TIMEOUT: /, login = { ref: 'e2', account: 'ada@example.com' }, upload = { ref: 'e1', paths: [join(dir, 'a.txt')] };
  const expired = (p, reply, error) => error('EXPIRED', 'Its time ran out.');
  for (const [op, answer, tool, args, want] of [
    ['page.rect', never, 'click', { ref: 'e1', real: true }, safe], // before the helper is asked
    ['page.hit', never, 'click', { ref: 'e1', real: true }, safe], // while it asks whether to go on, with time left after that
    ['login.prepare', never, 'sign_in_with_saved_login', login, safe],
    ['download.fetch', expired, 'download', { ref: 'e6' }, safe],
    ['page.act', expired, 'click', { ref: 'e1' }, safe], // the extension says that it never began
    ['page.act', never, 'click', { ref: 'e1' }, may],
    ['page.script', never, 'run_script', { code: '1' }, may],
    ['download.fetch', never, 'download', { ref: 'e6' }, may], // what only takes long goes on by itself
    ['download.fetch', never, 'download', { url: 'https://docs.example/large.zip' }, may],
    ['file.chunk', never, 'upload', upload, may],
    ['tabs.navigate', never, 'navigate', { url: 'https://docs.example/next' }, may],
    ['tabs.zoom', never, 'navigate', { zoom: 50 }, may],
    ['upload.set', never, 'upload', upload, may],
  ]) {
    const usual = extension.handlers[op];
    extension.handlers[op] = answer;
    const said = text(await (op === 'page.hit' ? longer : client).call(tool, { tab: 't102', ...args }));
    assert.match(said, want, `${tool}, ${op}: ${said}`);
    if (usual) extension.handlers[op] = usual; else delete extension.handlers[op];
  }
  // One field is in, so the call as a whole is not one to simply repeat
  let nth = 0;
  extension.handlers['page.act'] = (p, reply, error) => nth++ ? expired(p, reply, error) : reply({ effect: {} });
  assert.match(text(await client.call('fill', { tab: 't102', fields: ['e1', 'e2'].map(ref => ({ ref, value: 'x' })) })), /^TIMEOUT: .*Set before this: \[e1\]\. Not begun: \[e2\]\./);
  // A button is no link, so nothing was fetched, and it was not pressed either
  extension.handlers['download.fetch'] = (p, reply, error) => error('NOT_A_LINK', 'e6 is a button');
  extension.handlers['page.rect'] = never;
  assert.match(text(await client.call('download', { tab: 't102', ref: 'e6' })), safe);
  // A tab that is being opened or shown, and a watch that runs
  for (const [op, tool, args] of [['tabs.open', 'open_tab', { url: 'https://a/', for_user: true }], ['tabs.show', 'show_tab', { tab: 't102' }], ['watch.wait', 'wait_for', { tab: 't102', text: 'x', timeout_s: 5 }]]) {
    extension.handlers[op] = never;
    assert.doesNotMatch(text(await client.call(tool, args)), /trying again is safe|Nothing was started/, tool);
  }
  client.kill(); longer.kill(); extension.stop();
});

test('when the extension refuses a step in a page that hangs, nothing is pressed or attached, and no other field is set', async () => {
  const { env, dir } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  writeFileSync(join(dir, 'a.txt'), 'a');
  const hangs = (p, reply, error) => error('PAGE_HANGS', '');
  const presses = () => helperLog(env).filter(e => ['input.post', 'saved_login.pick'].includes(e.op)).length;
  const refused = () => helperLog(env).filter(e => e.refused).length;
  const run = {
    click: { ref: 'e1', real: true }, upload: { ref: 'e1', paths: [join(dir, 'a.txt')] },
    sign_in_with_saved_login: { ref: 'e2', account: 'ada@example.com' }, download: { ref: 'e6' },
  };
  extension.handlers['download.fetch'] = (p, reply, error) => error('NOT_A_LINK', 'e6 is a button');
  // Before the helper is asked at all
  for (const op of ['page.observe', 'upload.set', 'login.prepare', 'page.act']) extension.handlers[op] = hangs;
  const before = presses();
  for (const [tool, args] of Object.entries(run)) assert.match(text(await client.call(tool, { tab: 't102', ...args })), /^PAGE_HANGS/, tool);
  assert.equal(presses(), before);
  const fields = ['e1', 'e2'].map(ref => ({ ref, value: 'x' }));
  assert.match(text(await client.call('fill', { tab: 't102', fields })), /^PAGE_HANGS.*Not begun: \[e1\], \[e2\]\./);
  // And at the last moment, when the helper asks whether to go on. The real button of an upload is pressed the same way.
  for (const op of ['upload.set', 'login.prepare']) delete extension.handlers[op];
  extension.handlers['page.observe'] = (p, reply, error) => p.phase === 'press' ? hangs(p, reply, error) : reply(p.phase === 'end' ? { effect: {} } : { observing: true });
  extension.handlers['upload.set'] = (p, reply, error) => error('NOT_FILE_INPUT', 'e1 is a button');
  let no = refused();
  for (const [tool, args] of Object.entries(run)) {
    assert.match(text(await client.call(tool, { tab: 't102', ...args })), /^PAGE_HANGS/, tool);
    assert.equal(refused(), ++no, `${tool}: the helper was told not to press`);
  }
  client.kill(); extension.stop();
});

test('Chrome hears at once that the server is gone, so nothing of a step goes on that nobody waits for', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  const heard = [], usual = extension.onMessage.bind(extension);
  extension.onMessage = m => { heard.push(m.type); return usual(m); };
  extension.handlers['page.act'] = () => {};
  const typing = client.call('press_key', { tab: 't102', ref: 'e2', text: 'words' });
  for (let i = 0; i < 100 && !extension.log.some(m => m.op === 'page.act'); i++) await sleep(50);
  process.kill(serverPid(env));
  assert.match(text(await typing), /^SERVER_RESTARTED/);
  for (let i = 0; i < 40 && !heard.includes('server-gone'); i++) await sleep(50);
  assert.equal(heard.filter(type => type === 'server-gone').length, 1, `${heard}`);
  delete extension.handlers['page.act'];
  for (let i = 0; i < 30 && (await client.call('list_tabs')).isError; i++) await sleep(200);
  assert.ok(!(await client.call('press_key', { tab: 't102', ref: 'e2', text: 'words' })).isError, 'and the next server is served as ever');
  client.kill(); extension.stop();
});

test('a page Chrome is too slow to draw is told as that, and as safe to try again only before anything was done', async () => {
  const { env } = setup();
  const client = new Client({ ...env, EBU_CALL_LIMIT_MS: '14000' });
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  const { tab } = (await client.call('open_tab', { url: 'https://a/' })).structuredContent;
  await sleep(3500); // its page is let go
  const login = { ref: 'e2', account: 'ada@example.com' }, names = /stage\.|page\.|login\.|watch\./;
  extension.handlers['stage.show'] = () => {};
  for (const [tool, args] of [['screenshot', {}], ['sign_in_with_saved_login', login]]) {
    const said = text(await client.call(tool, { tab, ...args }));
    assert.match(said, /^PAGE_NOT_DRAWN: Chrome could not draw the page in time, most likely because the computer is busy\. Nothing was chosen, typed or clicked, so it is safe to try again shortly\.$/, tool);
  }
  // A watch runs by the time its page is drawn
  const watched = text(await client.call('wait_for', { tab, text: 'x', on_screen: true, timeout_s: 5 }));
  assert.match(watched, /^TIMEOUT: .*could not draw the page in time/);
  assert.doesNotMatch(watched, /Nothing was|safe to try/);
  delete extension.handlers['stage.show'];
  // In the middle of the step
  extension.handlers['page.screenshot'] = () => {};
  extension.handlers['page.hit'] = () => {};
  const shot = text(await client.call('screenshot', { tab }));
  assert.match(shot, /^TIMEOUT: /);
  assert.doesNotMatch(shot, /Nothing was|safe to try/);
  // By then the login has only put the focus in its field. The press that opens Chrome's list waits for this very answer.
  const signed = text(await client.call('sign_in_with_saved_login', { tab, ...login }));
  assert.match(signed, /^EXPIRED: .*No click was sent\. Nothing was started for this step, so trying again is safe\.$/);
  for (const said of [shot, signed]) assert.doesNotMatch(said, names);
  const log = readFileSync(join(env.EBU_STATE_DIR, 'server.log'), 'utf8');
  for (const op of ['stage.show', 'page.screenshot', 'page.hit']) assert.ok(log.includes(`Chrome did not finish ${op} within`), op);
  client.kill(); extension.stop();
});

test('a tab is its agent\'s before its page has loaded', async () => {
  const { env } = setup();
  const a = new Client(env); const b = new Client(env);
  await a.init(); await b.init();
  const extension = new FakeExtension(env).start();
  extension.openAfterMs = 1500;
  const opening = a.call('open_tab', { url: 'https://slow/' });
  let seen;
  for (let i = 0; i < 40 && !seen; i++, await sleep(50)) seen = (await tabsOf(b)).find(t => t.url === 'https://slow/');
  assert.equal(seen.owner, 'agent');
  assert.equal((await opening).structuredContent.tab, seen.tab);
  a.kill(); b.kill(); extension.stop();
});

test('a real click waits for the user to stop typing in Chrome', async () => {
  const { env } = setup({ EBU_FAKE_BUSY_MS: '3000' });
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  await helperUp(client);
  const r = await client.call('click', { tab: 't102', ref: 'e1', real: true });
  assert.ok(!r.isError, text(r));
  assert.ok(helperLog(env).filter(e => e.op === 'input.post').length > 2);
  assert.equal(presses(env), 1);
  client.kill(); extension.stop();
});
