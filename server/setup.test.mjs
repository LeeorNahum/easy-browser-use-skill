// The move from 3.1 to this release, end to end: the real 3.1.0 code from this repository's history, installed and running
// with an open session, updates itself from stand-ins for GitHub.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FakeExtension } from '../tests/program/fake-extension.mjs';
import { VERSION, extensionBuild, program, removeTestDirs, repo, started as running, testEnv, text } from '../tests/program/fakes.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const system = process.env.SystemRoot ?? 'C:\\Windows';
const tar = join(system, 'System32', 'tar.exe');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; } };
const cleanups = [];

after(async () => {
  for (const thing of running) { try { thing.kill(); } catch {} }
  for (const clean of cleanups) { try { clean(); } catch {} }
  await sleep(500);
  removeTestDirs();
});

async function until(what, ms, check) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const v = await check(); if (v) return v; }
  assert.fail(`timed out waiting for ${what}`);
}

const SHA = 'b'.repeat(40);
const ASSET = `easy-browser-use-windows-${process.arch}.exe`;

// 3.1.0 installed as a user has it, with its extension connected and an agent session open
async function installed31(extra = {}) {
  const { dir, env } = testEnv();
  const old = join(dir, '3.1');
  mkdirSync(old);
  execFileSync('git', ['-C', repo, 'archive', '-o', join(dir, '3.1.tar'), 'v3.1.0', 'package.json', 'server', 'extension', 'helper']);
  execFileSync(tar, ['-xf', join(dir, '3.1.tar'), '-C', old]);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const tool of ['claude', 'codex']) writeFileSync(join(bin, `${tool}.cmd`), `@"${process.execPath}" "${join(repo, 'tests', 'program', 'fake-cli.mjs')}" ${tool} %*\r\n`);
  mkdirSync(join(dir, 'codex'));
  writeFileSync(join(dir, 'codex', 'config.toml'), 'model = "gpt"\r\n');

  // main's latest commit, its package.json and its archive, which the 3.1 updater asks for, and this release's files
  const top = join(dir, 'src', `easy-browser-use-skill-${SHA}`);
  mkdirSync(join(top, 'server'), { recursive: true });
  cpSync(join(repo, 'package.json'), join(top, 'package.json'));
  cpSync(join(here, 'setup.mjs'), join(top, 'server', 'setup.mjs'));
  execFileSync(tar, ['-czf', join(dir, 'main.tar.gz'), '-C', join(dir, 'src'), `easy-browser-use-skill-${SHA}`]);
  const bytes = readFileSync(program);
  const options = { sum: createHash('sha256').update(bytes).digest('hex') };
  const github = createServer((req, res) => {
    if (req.url === '/commit') res.end(SHA);
    else if (req.url === `/${SHA}/package.json`) res.end(readFileSync(join(repo, 'package.json')));
    else if (req.url === `/${SHA}.tar.gz`) res.end(readFileSync(join(dir, 'main.tar.gz')));
    else if (req.url === '/SHA256SUMS') res.end(`${options.sum}  ${ASSET}\n`);
    else if (req.url === '/source/package.json') res.end(readFileSync(join(repo, 'package.json')));
    else if (req.url === '/source/server/setup.mjs') res.end(readFileSync(join(here, 'setup.mjs')));
    else if (req.url === `/${ASSET}`) { options.asked = (options.asked ?? 0) + 1; res.end(bytes); }
    else { res.statusCode = 404; res.end(); }
  });
  await new Promise(done => github.listen(0, '127.0.0.1', done));
  const source = `http://127.0.0.1:${github.address().port}`;

  const state = join(dir, 'app data', 'easy-browser-use');
  const key = `HKCU\\Software\\easy-browser-use-test\\${randomBytes(4).toString('hex')}`;
  const full = {
    ...env, EBU_STATE_DIR: state, EBU_HOST_KEY: key, CODEX_HOME: join(dir, 'codex'), USERPROFILE: join(dir, 'home'), EBU_FAKE_CLI_STORE: join(dir, 'cli.json'),
    PATH: [bin, dirname(process.execPath), join(system, 'System32'), system, join(system, 'System32', 'WindowsPowerShell', 'v1.0')].join(';'),
    EBU_UPDATE: 'on', EBU_UPDATE_SOURCE: source, EBU_RELEASE_SOURCE: source, ...extra,
  };
  cleanups.push(() => github.close(), () => spawnSync('reg.exe', ['delete', key, '/f']), () => process.kill(readJson(join(state, 'server.json')).pid));
  const setup = (...args) => new Promise(done => execFile(process.execPath, [join(old, 'server', 'setup.mjs'), ...args], { env: full }, (error, out, err) => done({ code: error?.code ?? 0, out: out + err })));
  const first = await setup('install');
  assert.equal(first.code, 0, first.out);
  const app = join(state, 'app');
  const t = { dir, env: full, state, app, key, exe: join(app, 'easy-browser-use.exe'), options };
  return t;
}

// Chrome as it runs 3.1's extension: the native host is what the registration names at each start, 3.1's or the program
function chrome(t, options = {}) {
  const old = join(t.app, 'server', 'native-host.mjs');
  const extension = new FakeExtension(t.env, { host: old, ...options });
  const start = extension.start.bind(extension);
  extension.start = () => {
    const registered = readJson(join(t.state, 'native-host.json')).path;
    extension.host = registered;
    if (registered.endsWith('.exe')) { extension.fixedBuild = options.build; return start(); }
    // 3.1's launcher is a .cmd file, which Node does not start by itself, so its program is started as the launcher would
    extension.host = process.execPath;
    extension.fixedBuild = /BUILD = '([^']+)'/.exec(readFileSync(join(t.app, 'extension', 'background.js'), 'utf8'))[1];
    extension.launch = [old];
    const r = start();
    extension.launch = undefined;
    return r;
  };
  return extension;
}

class OldClient {
  constructor(t) {
    this.t = t;
  }
  async start() {
    const { Client } = await import('../tests/program/fakes.mjs');
    this.client = new Client(this.t.env, process.execPath, [join(this.t.app, 'server', 'adapter.mjs')]);
    await this.client.init('claude-code');
    return this.client;
  }
}

test('3.1 updates itself to this release: the extension and its folder stay, the registrations move, and an open 3.1 session keeps its tab', async () => {
  const t = await installed31();
  const extension = chrome(t).start();
  const session = await new OldClient(t).start();
  await until('3.1 to serve', 20000, async () => !(await session.call('list_tabs')).isError);
  const tab = (await session.call('open_tab', { url: 'https://example.com/' })).structuredContent.tab;
  const given = (await session.call('open_tab', { url: 'https://example.com/for-the-user' })).structuredContent.tab;
  // Given to the user while the move is under way, before 3.1 takes no more calls
  await until('the move to begin', 60000, () => existsSync(join(t.state, 'tabs.json')) || existsSync(join(t.state, 'before-4.0')));
  const kept = await session.call('keep_tab', { tab: given });

  await until('this release to be installed', 90000, () => existsSync(t.exe) && !existsSync(join(t.state, 'before-4.0')) && readJson(join(t.state, 'update.json'))?.installed === VERSION);
  assert.equal(extensionBuild(join(t.app, 'extension')), extensionBuild());
  assert.equal(readJson(join(t.state, 'native-host.json')).path, t.exe);
  const cli = readJson(t.env.EBU_FAKE_CLI_STORE);
  assert.deepEqual(cli.claude['easy-browser-use'], { command: t.exe, args: ['mcp'] });
  const codex = readFileSync(join(t.env.CODEX_HOME, 'config.toml'), 'utf8');
  assert.ok(codex.includes(t.exe) && codex.includes("args = ['mcp']") && codex.startsWith('model = "gpt"'), codex);
  for (const gone of ['app\\helper', 'helper', 'native-host.cmd']) assert.ok(!existsSync(join(t.state, gone)), gone);

  const status = await until('the new server with the new extension', 30000, async () => {
    const s = await session.call('status');
    return s.structuredContent?.server?.version === VERSION && s.structuredContent.extension.build === extensionBuild() && s;
  });
  assert.match(text(status), new RegExp(`^Easy Browser Use ${VERSION.replaceAll('.', '\\.')}`));
  const tabs = (await session.call('list_tabs')).structuredContent.windows[0].tabs;
  assert.equal(tabs.find(x => x.tab === tab)?.owner, 'yours', 'the session that began on 3.1 still owns its tab');
  assert.ok(kept.isError || tabs.find(x => x.tab === given)?.owner === 'user', `the tab given to the user is theirs: ${text(kept)}`);

  // The server goes while only that session is open: it starts the program again, never 3.1
  extension.stop();
  process.kill(readJson(join(t.state, 'server.json')).pid);
  await until('the program to serve that session', 20000, async () => (await session.call('status')).structuredContent?.server?.version === VERSION);
  // Its list still has 3.1's tools. The way out the answer names works on its own tab, from the shell of the Claude Code it runs in.
  assert.match(text(await session.call('focus_tab', { tab })), /From the shell, .* call reaches the tools there are now\./);
  extension.start();
  const show = () => new Promise(done => execFile(t.exe, ['call', 'show_tab', `tab=${tab}`], { env: { ...t.env, CLAUDE_CODE_SESSION_ID: 'the one it runs in', CLAUDE_PID: String(process.pid) } }, (error, out, err) => done(out + err)));
  await until('the extension', 20000, async () => (await session.call('status')).structuredContent?.extension?.connected);
  assert.match(await show(), new RegExp(`^${tab} `));
  extension.stop();
  session.kill();
  // The 3.1 installer, which agents may still run, puts nothing older over it, also with Chrome closed
  const again = await new Promise(done => execFile(process.execPath, [join(t.dir, '3.1', 'server', 'setup.mjs'), 'install'], { env: t.env }, (error, out, err) => done(out + err)));
  assert.match(again, new RegExp(`already holds ${VERSION.replaceAll('.', '\\.')}, newer than this copy's 3\\.1\\.0, so it was kept`));
  assert.ok(existsSync(t.exe));
  // It registered its own adapter again. A session that begins with that works with the program's server all the same.
  const registered = readJson(t.env.EBU_FAKE_CLI_STORE).claude['easy-browser-use'];
  assert.deepEqual(registered, { command: 'node', args: [join(t.app, 'server', 'adapter.mjs')] });
  const { Client } = await import('../tests/program/fakes.mjs');
  const later = new Client(t.env, process.execPath, registered.args);
  await later.init();
  extension.start();
  assert.equal((await until('the program to serve', 20000, async () => { const s = (await later.call('status')).structuredContent; return s?.extension?.connected && s; })).server.version, VERSION, again);
  const opened = (await later.call('open_tab', { url: 'https://later.example/' })).structuredContent.tab;
  assert.match(text(await later.call('read_page', { tab: opened })), /button "Save"/);
  assert.ok(!(await later.call('close_tab', { tab: opened })).isError);
  assert.match(text(await later.call('keep_tab', { tab: 't102' })), /^UNKNOWN_TOOL: .*show_tab/);
  later.kill(); extension.stop();
});

test('a release that does not pass goes back to 3.1, which works as before and says why', async () => {
  const t = await installed31({ EBU_RECONNECT_MS: '9000' });
  const extension = chrome(t).start();
  const session = await new OldClient(t).start();
  await until('3.1 to serve', 20000, async () => !(await session.call('list_tabs')).isError);
  // Chrome does not run the new extension: it comes back on 3.1's build whatever the folder holds, until 3.1's own files are back
  extension.handlers['extension.reload'] = (p, reply, error, fake) => {
    reply({ reloading: true });
    const back = !existsSync(join(t.state, 'before-4.0'));
    setTimeout(() => fake.stop(), 100);
    setTimeout(() => { fake.start(); if (!back) fake.send({ type: 'hello', extension: '3.1.0', build: '3.1.0-other', browser: 'FakeChrome/1', browserSession: 'b1' }); }, back ? 5000 : 200); // late the second time, so that 3.1 looks for updates before its install is over
  };
  await until('the move to fail and 3.1 to be put back', 90000, () => { const u = readJson(join(t.state, 'update.json')); return u?.failed === VERSION && u.error && !existsSync(join(t.state, 'before-4.0')); });
  await until('3.1 to be back', 60000, async () => { const s = (await session.call('status')).structuredContent; return s?.server?.version === '3.1.0'; });
  await until('the program to go', 20000, () => !existsSync(t.exe));
  await sleep(4000);
  assert.equal(t.options.asked, 1, '3.1 does not try the same release again at once');
  assert.match(readFileSync(join(t.app, 'extension', 'manifest.json'), 'utf8'), /"version": "3\.1\.0"/);
  assert.match(readFileSync(join(t.app, 'server', 'server.mjs'), 'utf8'), /The one easy-browser-use server per Windows user/);
  assert.match(JSON.stringify(readJson(t.env.EBU_FAKE_CLI_STORE).claude), /adapter\.mjs/);
  session.kill(); extension.stop();
});

test('a program that does not match its checksum is never run, and 3.1 stays as it was', async () => {
  const t = await installed31();
  t.options.sum = 'c'.repeat(64);
  const before = readFileSync(join(t.app, 'server', 'server.mjs'), 'utf8');
  const session = await new OldClient(t).start();
  await session.call('status');
  await until('the refusal', 60000, () => /does not match its checksum/.test(readJson(join(t.state, 'update.json'))?.error ?? ''));
  assert.ok(!existsSync(t.exe));
  assert.equal(readFileSync(join(t.app, 'server', 'server.mjs'), 'utf8'), before);
  session.kill();
});

// This release's bridge, run by hand from a folder of its own, with changes for one test
function bridge(t, { version = VERSION, patch = x => x } = {}) {
  const from = join(t.dir, `bridge-${randomBytes(3).toString('hex')}`);
  mkdirSync(join(from, 'server'), { recursive: true });
  writeFileSync(join(from, 'package.json'), JSON.stringify({ ...readJson(join(repo, 'package.json')), version }));
  writeFileSync(join(from, 'server', 'setup.mjs'), patch(readFileSync(join(here, 'setup.mjs'), 'utf8')));
  return () => new Promise(done => execFile(process.execPath, [join(from, 'server', 'setup.mjs'), 'install'], { env: t.env }, (error, out, err) => done({ code: error?.code ?? 0, out: out + err })));
}
const manual = { EBU_UPDATE: 'off' };
const ownerOf = async (session, tab) => (await session.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs).find(x => x.tab === tab)?.owner;

test('a tab given to the user in the last call before the move is theirs after it, however slow the bridge is', async () => {
  const t = await installed31(manual);
  const extension = chrome(t).start();
  const session = await new OldClient(t).start();
  await until('3.1 to serve', 20000, async () => !(await session.call('list_tabs')).isError);
  const given = (await session.call('open_tab', { url: 'https://example.com/given' })).structuredContent.tab;
  const working = (await session.call('open_tab', { url: 'https://example.com/working' })).structuredContent.tab;
  // The bridge has begun and waits before it starts the install. An agent hands its tab over in between, and whatever the bridge does
  // while the install runs takes seconds.
  const go = join(t.dir, 'go');
  const slow = source => source
    .replace('const code = ', `for (; !existsSync(${JSON.stringify(go)});) await new Promise(r => setTimeout(r, 50));\nconst code = `)
    .replace('}, 5);', '}, 4000);');
  const moving = bridge(t, { patch: slow })();
  await until('the bridge to begin', 30000, () => existsSync(join(t.state, 'before-4.0')));
  const kept = await session.call('keep_tab', { tab: given });
  assert.ok(!kept.isError, text(kept));
  writeFileSync(go, '');
  const r = await moving;
  assert.equal(r.code, 0, r.out);
  await until('the program to serve', 20000, async () => (await session.call('status')).structuredContent?.server?.version === VERSION);
  assert.deepEqual([await ownerOf(session, given), await ownerOf(session, working)], ['user', 'yours']);
  session.kill(); extension.stop();
});

test('a move that was done and stopped in its cleaning is finished by the next one, and keeps what changed since', async () => {
  const t = await installed31(manual);
  const extension = chrome(t).start();
  const session = await new OldClient(t).start();
  await until('3.1 to serve', 20000, async () => !(await session.call('list_tabs')).isError);
  // It stops with everything done but the last: the files it kept are still there
  const stops = source => source.replace(/^\s*rmSync\(kept, .*$/m, line => `process.exit(9);\n${line}`).replace(') rmSync(old, { recursive: true, force: true });', ') { if (old === kept) process.exit(9); rmSync(old, { recursive: true, force: true }); }');
  assert.equal((await bridge(t, { patch: stops })()).code, 9);
  assert.ok(existsSync(join(t.state, 'before-4.0')));
  await until('the program to serve', 20000, async () => (await session.call('status')).structuredContent?.server?.version === VERSION);
  const later = (await session.call('open_tab', { url: 'https://example.com/later' })).structuredContent.tab;
  // The computer starts again in between, so what is on disk counts
  extension.stop();
  process.kill(readJson(join(t.state, 'server.json')).pid);
  await sleep(500);
  const r = await bridge(t)();
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(readFileSync(join(t.app, 'server', 'server.mjs'), 'utf8'), /The one easy-browser-use server per Windows user/, 'no 3.1 server comes back');
  extension.start();
  assert.ok(!existsSync(join(t.state, 'before-4.0')) && !existsSync(join(t.state, 'state.json')));
  await until('the program to serve on', 20000, async () => (await session.call('status')).structuredContent?.server?.version === VERSION);
  assert.equal(await ownerOf(session, later), 'yours');
  session.kill(); extension.stop();
});

test('a move that stopped after the tabs were handed over and before the program was in place keeps what 3.1 promised since', async () => {
  const t = await installed31({ ...manual, EBU_GRACE_MS: '3000' });
  const extension = chrome(t).start();
  const session = await new OldClient(t).start();
  await until('3.1 to serve', 20000, async () => !(await session.call('list_tabs')).isError);
  const given = (await session.call('open_tab', { url: 'https://example.com/given' })).structuredContent.tab;
  const working = (await session.call('open_tab', { url: 'https://example.com/working' })).structuredContent.tab;
  // The bridge and the install it started end right after the mark is written
  const stops = source => source
    .replace("const args = process.argv.slice(2);", "const args = process.argv.slice(2);\nif (args[0] === 'install') process.env.EBU_TEST_BRIDGE = process.pid;")
    .replace(/(put\(handedOver, .*?\);) process\.exit\(0\);/, '$1 process.kill(Number(process.env.EBU_TEST_BRIDGE)); process.kill(process.ppid); process.exit(1);');
  await bridge(t, { patch: stops })();
  assert.ok(existsSync(join(t.state, 'before-4.0', 'handed-over')) && !existsSync(t.exe), 'stopped in between');
  await until('3.1 to serve on', 20000, async () => !(await session.call('list_tabs')).isError);
  const kept = await session.call('keep_tab', { tab: given });
  assert.ok(!kept.isError, text(kept));
  const seen = extension.log.length;
  const r = await bridge(t)();
  assert.equal(r.code, 0, r.out);
  await until('the program to serve', 20000, async () => (await session.call('status')).structuredContent?.server?.version === VERSION);
  assert.deepEqual([await ownerOf(session, given), await ownerOf(session, working)], ['user', 'yours']);
  session.kill();
  const after = await new OldClient(t).start();
  await until('the ended session\'s own tab to close', 40000, async () => !(await ownerOf(after, working)));
  await sleep(4000); // another round of the same
  assert.equal(await ownerOf(after, given), 'user');
  assert.deepEqual(extension.log.slice(seen).filter(m => m.op === 'tabs.close').map(m => `t${m.params.id}`), [working], 'only the working tab was asked to close');
  after.kill(); extension.stop();
});

for (const [what, spoil] of [['goes on from there', () => {}], ['starts over when the program is not there any more', t => rmSync(t.exe, { force: true })]]) {
  test(`a move that stopped before it was on record as done, while the program served, ${what}, and a tab given to the user since then stays`, async () => {
    const t = await installed31({ ...manual, EBU_GRACE_MS: '3000' });
    const extension = chrome(t).start();
    const session = await new OldClient(t).start();
    await until('3.1 to serve', 20000, async () => !(await session.call('list_tabs')).isError);
    const given = (await session.call('open_tab', { url: 'https://example.com/given' })).structuredContent.tab;
    const working = (await session.call('open_tab', { url: 'https://example.com/working' })).structuredContent.tab;
    const stops = source => source.replace('function finish() {', 'function finish() {\n  process.exit(9);');
    assert.equal((await bridge(t, { patch: stops })()).code, 9);
    await until('the program to serve', 20000, async () => (await session.call('status')).structuredContent?.server?.version === VERSION);
    assert.equal(readJson(join(t.app, 'package.json')).version, '3.1.0', 'not on record as done');
    const shown = await session.call('show_tab', { tab: given });
    assert.ok(!shown.isError, text(shown));
    session.kill();
    extension.stop();
    process.kill(readJson(join(t.state, 'server.json')).pid);
    await sleep(500);
    spoil(t);
    const seen = extension.log.length;
    const r = await bridge(t)();
    assert.equal(r.code, 0, r.out);
    assert.ok(!existsSync(join(t.state, 'before-4.0')) && !existsSync(join(t.state, 'state.json')));
    assert.equal(readJson(join(t.app, 'package.json')).version, VERSION);
    extension.start();
    const after = await new OldClient(t).start();
    await until('the ended session\'s own tab to close', 40000, async () => !(await ownerOf(after, working)));
    await sleep(4000); // another round of the same
    assert.equal(await ownerOf(after, given), 'user');
    assert.ok(!extension.log.slice(seen).some(m => m.op === 'tabs.close' && `t${m.params.id}` === given), 'nobody asked for it to be closed');
    after.kill(); extension.stop();
  });
}

test('a program of another version than the release names is refused before anything changes, with a right checksum too', async () => {
  const t = await installed31(manual);
  const r = await bridge(t, { version: '4.0.1' })();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, new RegExp(`4\\.0\\.1 was not installed: the download holds ${VERSION.replaceAll('.', '\\.')}`));
  assert.ok(!existsSync(t.exe));
  assert.equal(readJson(join(t.app, 'package.json')).version, '3.1.0');
});

test('the public install line moves a 3.1 copy like its own update does', async () => {
  const t = await installed31(manual);
  const extension = chrome(t).start();
  const session = await new OldClient(t).start();
  await until('3.1 to serve', 20000, async () => !(await session.call('list_tabs')).isError);
  const working = (await session.call('open_tab', { url: 'https://example.com/working' })).structuredContent.tab;
  const line = `Get-Content -Raw '${join(repo, 'install.ps1')}' | Invoke-Expression; exit $LASTEXITCODE`;
  const r = await new Promise(done => execFile(join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', line], { cwd: t.dir, env: { ...process.env, ...t.env } }, (error, out, err) => done({ code: error?.code ?? 0, out: out + err })));
  assert.equal(r.code, 0, r.out);
  await until('the program to serve', 20000, async () => (await session.call('status')).structuredContent?.server?.version === VERSION);
  assert.equal(await ownerOf(session, working), 'yours');
  assert.equal(readJson(join(t.app, 'package.json')).version, VERSION);
  // The server goes, and what the open session starts is the program
  extension.stop();
  process.kill(readJson(join(t.state, 'server.json')).pid);
  await until('the program to serve that session', 20000, async () => (await session.call('status')).structuredContent?.server?.version === VERSION);
  session.kill();
});
