import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Client, testEnv, text } from './fakes.mjs';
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

after(() => {
  for (const { env } of started) {
    try { process.kill(serverPid(env)); } catch {}
  }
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
  const { env } = setup({ EBU_GRACE_MS: '1500' });
  const a = new Client(env);
  await a.init();
  const extension = new FakeExtension(env).start();
  const keep = (await a.call('open_tab', { url: 'https://a/' })).structuredContent.tab;
  const drop = (await a.call('open_tab', { url: 'https://b/' })).structuredContent.tab;
  a.kill();
  await sleep(300);
  const b = new Client(env); // the same agent after its harness restarted
  await b.init();
  const read = await b.call('read_page', { tab: keep });
  assert.ok(!read.isError, text(read));
  await sleep(2500);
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
  await client.call('status');
  writeFileSync(env.EBU_FAKE_DIALOG_TRIGGER, JSON.stringify({ id: 78, title: 'Docs - Google Chrome', rect: [0, 0, 1000, 800] }));
  await sleep(800);
  const s = await client.call('status');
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
    await fake.request('file.chunk', { transfer: 'xcap1', seq: 0, data: Buffer.from('generated').toString('base64'), last: true, name: 'report.csv', mime: 'text/csv' });
    reply({ effect: { did: 'clicked', download: { transfer: 'xcap1', name: 'report.csv', bytes: 9 } } });
  };
  const r = await client.call('click', { tab: 't102', ref: 'e5' });
  assert.ok(!r.isError, text(r));
  assert.equal(r.structuredContent.effect.download.saved, join(env.EBU_DOWNLOADS, 'report.csv'));
  assert.equal(readFileSync(join(env.EBU_DOWNLOADS, 'report.csv'), 'utf8'), 'generated');
  client.kill(); extension.stop();
});
