import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Client, started as running, testEnv, text } from './fakes.mjs';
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
  for (const thing of running) { try { thing.kill(); } catch {} }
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

test('status names the build the server runs and warns when the extension runs two builds at once', async () => {
  const { env } = setup();
  const client = new Client(env);
  await client.init();
  const extension = new FakeExtension(env).start();
  extension.helloExtra = { build: 'abc1234', contentBuild: 'def5678' };
  extension.send({ type: 'hello', extension: '3.0.0', browser: 'FakeChrome/1', browserSession: 'b1', build: 'abc1234', contentBuild: 'def5678' });
  let s;
  for (let i = 0; i < 25; i++) { s = await client.call('status'); if (s.structuredContent.extension.build) break; await sleep(200); }
  assert.match(s.structuredContent.server.build, /^([0-9a-f]{7}|3\.\d+\.\d+)$/);
  assert.equal(s.structuredContent.extension.build, 'abc1234');
  assert.ok(s.structuredContent.missing.some(m => m.includes('different builds')), JSON.stringify(s.structuredContent.missing));
  client.kill(); extension.stop();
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
  assert.ok(covered.isError && text(covered).startsWith('NOT_INTERACTABLE'), text(covered));
  assert.match(text(covered), /Cookie settings.*No click was sent/);
  const hit = extension.log.find(m => m.op === 'page.hit');
  assert.deepEqual([hit.params.id, hit.params.ref, hit.params.x, hit.params.y], [102, 'e1', 58, 50]);
  extension.handlers['page.hit'] = (p, reply) => reply({ tabActive: false });
  const switched = await client.call('click', { tab: 't102', ref: 'e1', real: true });
  assert.ok(switched.isError && text(switched).startsWith('NOT_VISIBLE'), text(switched));
  assert.match(text(switched), /no longer the tab showing.*No click was sent/);
  assert.ok(!helperLog(env).some(e => e.pressed), 'no press went out');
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
  assert.equal(r.structuredContent.focusRestored, false);
  assert.match(text(r), /Focus did not return to the previous window\. 'Notepad' came to the front meanwhile/);
  const pressed = await client.call('browser_prompts', { action: 'press', id: 5, button: 'Allow' });
  assert.ok(!pressed.isError, text(pressed));
  assert.equal(helperLog(env).find(e => e.op === 'prompts.press').params.id, 5);
  client.kill(); extension.stop();
});
