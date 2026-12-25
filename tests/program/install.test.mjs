// Install, check, uninstall and the automatic update, each in a state folder of its own (with a space in its path), with
// fake claude and codex commands first on a PATH that holds no real ones, a Codex home of its own, and a registry key of
// its own instead of Chrome's. A copy of the program plays another release by the version written at its end, which only
// a debug build reads.
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as pipeServer } from 'node:net';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FakeExtension } from './fake-extension.mjs';
import { Client, VERSION, extensionBuild, program, removeTestDirs, repo, started as running, testEnv, text } from './fakes.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const system = process.env.SystemRoot ?? 'C:\\Windows';
const reg = join(system, 'System32', 'reg.exe');
const TEST_KEYS = 'HKCU\\Software\\easy-browser-use-test';
const NAME = 'easy-browser-use.exe';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const helperOps = t => readFileSync(t.env.EBU_FAKE_HELPER_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l));
const envs = [];
const httpServers = [];
const hostKeys = [];

after(async () => {
  for (const thing of running) { try { thing.kill(); } catch {} }
  for (const env of envs) {
    try { process.kill(JSON.parse(readFileSync(join(env.EBU_STATE_DIR, 'server.json'), 'utf8')).pid); } catch {}
  }
  for (const server of httpServers) server.close();
  // Only this run's own keys, since other runs may be using theirs under the same parent
  for (const key of hostKeys) spawnSync(reg, ['delete', key, '/f'], { windowsHide: true });
  await sleep(500); // the processes let go of their logs and state
  removeTestDirs();
});

const CODEX_CONFIG = [
  '# my settings',
  'model = "gpt"',
  '',
  '[mcp_servers.other]',
  'command = "other.exe"',
  '',
  '[profiles.work]',
  'model = "other"',
  '',
].join('\r\n');

function installEnv(extra = {}) {
  const { dir, env } = testEnv();
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const tool of ['claude', 'codex']) writeFileSync(join(bin, `${tool}.cmd`), `@"${process.execPath}" "${join(here, 'fake-cli.mjs')}" ${tool} %*\r\n`);
  const codexHome = join(dir, 'codex');
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, 'config.toml'), CODEX_CONFIG);
  const state = join(dir, 'app data', 'easy-browser-use');
  const key = `${TEST_KEYS}\\${randomBytes(4).toString('hex')}`;
  hostKeys.push(key);
  const full = {
    ...env,
    EBU_STATE_DIR: state,
    EBU_HOST_KEY: key,
    // No folder that could hold the real claude or codex
    PATH: [bin, dirname(process.execPath), join(system, 'System32'), system, join(system, 'System32', 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: codexHome,
    USERPROFILE: join(dir, 'home'),
    EBU_FAKE_CLI_STORE: join(dir, 'cli.json'),
    ...extra,
  };
  envs.push(full);
  const app = join(state, 'app');
  return { dir, env: full, state, app, exe: join(app, NAME), codexFile: join(codexHome, 'config.toml') };
}

// A copy of the program that says it is another version, with an extension build of its own
function copyAt(dir, version) {
  const file = join(dir, `release-${version}`, NAME);
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(program, file);
    appendFileSync(file, `ebu-test-version:${version}`.padEnd(40));
  }
  return file;
}
let shared;
const release = version => copyAt(shared ??= testEnv().dir, version);
const run = (file, env, ...args) => new Promise(resolve => execFile(file, args, { env, windowsHide: true, timeout: 240000 },
  (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: String(stdout) + String(stderr) })));
const install = (t, version = '3.0.0', env = t.env, ...args) => run(release(version), env, 'install', ...args);

const versionOf = file => (existsSync(file) ? spawnSync(file, ['--version'], { encoding: 'utf8' }).stdout.trim().split(' ').at(-1) : undefined);
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; } };
const aside = t => readdirSync(t.app).filter(name => /\.(old|new)-/.test(name));
const cli = t => readJson(t.env.EBU_FAKE_CLI_STORE) ?? { claude: {}, calls: [] };
const registered = key => { const r = spawnSync(reg, ['query', key, '/ve'], { windowsHide: true, encoding: 'utf8' }); return r.status === 0 ? /REG_SZ\s+(.+)/.exec(r.stdout)?.[1]?.trim() : undefined; };
const serverPid = t => readJson(join(t.state, 'server.json')).pid;
const extensionAt = t => extensionBuild(join(t.app, 'extension'));

async function until(what, ms, check) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const v = await check(); if (v) return v; }
  assert.fail(`timed out waiting for ${what}`);
}

// A fake Chrome with the extension loaded from the installed copy, and an agent on the installed program
async function connected(t, options = {}) {
  const extension = new FakeExtension(t.env, { host: t.exe, ...options }).start();
  const client = new Client(t.env, t.exe);
  await client.init();
  await until('the extension to connect', 15000, async () => (await client.call('status')).structuredContent?.extension?.connected);
  return { extension, client };
}

test('install puts one program and the extension it carries in place, registers the host, Claude Code and Codex, and a second run changes nothing', async () => {
  const t = installEnv();
  const first = await install(t);
  assert.equal(first.code, 0, first.out);
  assert.deepEqual(readdirSync(t.app).sort(), ['easy-browser-use.exe', 'extension'], 'nothing is left beside the program');
  assert.equal(versionOf(t.exe), '3.0.0');
  const manifest = readJson(join(t.app, 'extension', 'manifest.json'));
  const build = extensionAt(t);
  assert.equal(manifest.version, '3.0.0');
  assert.equal(manifest.background.service_worker, `${build}/background.js`);
  for (const file of ['background.js', 'content.js', 'hooks.js', 'icon-128.png']) assert.ok(existsSync(join(t.app, 'extension', build, file)), file);

  assert.equal(registered(t.env.EBU_HOST_KEY), join(t.state, 'native-host.json'));
  const host = readJson(join(t.state, 'native-host.json'));
  assert.equal(host.path, t.exe);
  assert.deepEqual(host.allowed_origins, [`chrome-extension://${readFileSync(join(repo, 'extension', 'extension-id.txt'), 'utf8').trim()}/`]);

  assert.deepEqual(cli(t).claude['easy-browser-use'], { command: t.exe, args: ['mcp'] });
  const codex = readFileSync(t.codexFile, 'utf8');
  assert.ok(codex.startsWith(CODEX_CONFIG), 'the rest of the Codex config is untouched');
  assert.ok(codex.includes(`[mcp_servers.easy-browser-use]\r\ncommand = "${t.exe}"\r\nargs = ['mcp']\r\ndefault_tools_approval_mode = "approve"\r\n`), codex);
  assert.match(first.out, /Registered the tools in Claude Code\./);
  assert.match(first.out, /Registered the tools in Codex\. Codex runs this server's tools without asking for approval\./);
  assert.match(first.out, /Load unpacked and select "[^"]+\\app data\\easy-browser-use\\app\\extension"/);

  const calls = cli(t).calls.length;
  const second = await install(t);
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /Claude Code already uses the installed copy\./);
  assert.match(second.out, /Codex already uses the installed copy\./);
  assert.match(second.out, /is already installed in /);
  assert.equal(readFileSync(t.codexFile, 'utf8'), codex);
  assert.ok(!cli(t).calls.slice(calls).some(c => c[2] !== 'get'), 'the second run only looked');

  const check = await run(t.exe, t.env, 'check');
  assert.equal(check.code, 1);
  assert.match(check.out, /The extension is not connected to the server\./);
  assert.doesNotMatch(check.out, /native host|Claude Code|Codex|not installed/, check.out);
});

test('install replaces registrations that point at another copy', async () => {
  const t = installEnv();
  writeFileSync(t.env.EBU_FAKE_CLI_STORE, JSON.stringify({ claude: { 'easy-browser-use': { command: 'node', args: ['C:\\old\\adapter.mjs'] } }, calls: [] }));
  writeFileSync(t.codexFile, `${CODEX_CONFIG}\r\n[mcp_servers.easy-browser-use]\r\ncommand = "node"\r\nargs = ['C:\\old\\adapter.mjs']\r\ndefault_tools_approval_mode = "prompt"\r\n`);
  const r = await install(t);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(cli(t).claude['easy-browser-use'], { command: t.exe, args: ['mcp'] });
  const codex = readFileSync(t.codexFile, 'utf8');
  assert.equal(codex.match(/default_tools_approval_mode/g).length, 1);
  assert.ok(codex.includes('default_tools_approval_mode = "approve"') && codex.includes(t.exe) && !codex.includes('C:\\old'), codex);
});

test('install replaces the program under a running session, whose agent keeps its tab, and the extension reloads into the new one', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  const { extension, client } = await connected(t);
  const tab = (await client.call('open_tab', { url: 'https://example.com/' })).structuredContent.tab;
  const before = serverPid(t);
  const r = await install(t, '3.0.1');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Installed 3\.0\.1 in .*, replacing 3\.0\.0\./);
  assert.match(r.out, /Restarted the server and reloaded the extension\./);
  assert.match(r.out, /The extension is connected\./);
  assert.ok(extension.log.some(m => m.op === 'extension.reload'));
  assert.ok(!alive(before), 'the old server exited');
  // The session still runs the old program, and works with the new server
  assert.equal(client.child.exitCode, null);
  const status = await client.call('status');
  assert.ok(status.structuredContent.extension.connected && status.structuredContent.server.installed, text(status));
  assert.equal(status.structuredContent.server.version, '3.0.1');
  const tabs = (await client.call('list_tabs')).structuredContent.windows.flatMap(w => w.tabs);
  assert.equal(tabs.find(x => x.tab === tab)?.owner, 'yours');
  assert.equal(extensionAt(t), '3.0.1-2000-01-01.1');
  await until('the previous extension files to go', 10000, () => readdirSync(join(t.app, 'extension')).length === 2);
  // The old program file goes once the session that runs it ends
  assert.equal(aside(t).length, 1, 'the running session keeps its file');
  client.kill();
  await until('the previous program to go', 15000, () => aside(t).length === 0);
  extension.stop();
});

test('an install whose extension does not come back puts the previous version back, and says it did not come back to that one either', async () => {
  const t = installEnv({ EBU_RECONNECT_MS: '3000' });
  assert.equal((await install(t)).code, 0);
  const { extension, client } = await connected(t);
  client.kill();
  // Chrome reloads the extension but never starts it again
  extension.handlers['extension.reload'] = (p, reply, error, fake) => { reply({ reloading: true }); setTimeout(() => fake.stop(), 100); };
  const r = await install(t, '3.0.1');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^3\.0\.1 was put in .*\\app, but the extension did not connect within 3 s\.\r?\n3\.0\.0 is back in .*\\app, but the extension did not connect within 3 s\.$/m);
  assert.doesNotMatch(r.out, /Installed 3\.0\.1/);
  assert.equal(versionOf(t.exe), '3.0.0');
  assert.ok(extensionAt(t).startsWith('3.0.0-'), 'the previous version wrote its own extension again');
  assert.ok(!existsSync(join(t.state, 'activation.json')));
});

test('an automatic update that Chrome does not run goes back, says why in status, and waits for the next check', async () => {
  const t = installEnv({ EBU_RECONNECT_MS: '3000' });
  const github = await fakeGitHub(t, { version: '3.0.1' });
  Object.assign(t.env, github.env);
  assert.equal((await install(t)).code, 0);
  // Chrome loads Easy Browser Use from another folder, so a reload never runs the installed files
  const { extension, client } = await connected(t, { build: '3.0.0-1999-01-01.1' });
  const update = await until('the update to fail', 90000, () => readJson(join(t.state, 'update.json'))?.failed === '3.0.1' && readJson(join(t.state, 'update.json')));
  assert.match(update.error, /3\.0\.1 was put in .*, but Chrome did not run its extension\. Chrome runs build 3\.0\.0-1999-01-01\.1 of Easy Browser Use, not build 3\.0\.1-2000-01-01\.1 from ".*\\app\\extension", so Chrome loads it from another folder\. .* 3\.0\.0 is back in its place\.$/);
  assert.equal(versionOf(t.exe), '3.0.0');
  const status = await until('the previous server', 30000, async () => {
    const s = await client.call('status');
    return s.structuredContent?.server?.version === '3.0.0' && s.structuredContent.extension.connected && s;
  });
  assert.match(text(status), /^The last automatic update failed: .*3\.0\.1 was put in /m);
  await sleep(6000); // past the first check the restarted server makes
  assert.equal(github.hits.filter(h => h.endsWith('.exe')).length, 1, 'the failed version was not downloaded again');
  client.kill(); extension.stop();
});

test('a step that fails after the swap, the native host or a harness, puts the previous version back and keeps the failure on record', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  const { extension, client } = await connected(t);
  client.kill();
  // Windows refuses the native host's registration during an automatic update
  const host = await install(t, '3.0.1', { ...t.env, EBU_HOST_KEY: 'HKXX\\Software\\easy-browser-use-test\\refused' }, '--update');
  assert.equal(host.code, 1, host.out);
  assert.match(host.out, /^\S+ 3\.0\.1 was put in .*\\app, but a later step failed\.$/m);
  assert.match(host.out, /Could not register the native host under HKXX/);
  assert.match(host.out, /^\S+ 3\.0\.0 is back in its place\./m);
  assert.equal(versionOf(t.exe), '3.0.0');
  assert.equal(readJson(join(t.state, 'update.json'))?.failed, '3.0.1');
  // Claude Code refuses the registration
  const harness = await install(t, '3.0.1', { ...t.env, EBU_FAKE_CLI_FAIL: 'claude' });
  assert.equal(harness.code, 1, harness.out);
  assert.match(harness.out, /^Claude Code: claude mcp add failed/m);
  assert.match(harness.out, /^3\.0\.0 is back in its place\.$/m);
  assert.equal(versionOf(t.exe), '3.0.0');
  await until('nothing to be left beside the program', 5000, () => aside(t).length === 0);
  extension.stop();
});

// ---------- an install stopped partway ----------

for (const [at, wrote] of [['after the swap', false], ['after the extension', true]]) {
  test(`an update stopped ${at} is finished by the next start: the extension's files are whole, it reloads, and the previous program goes`, async () => {
    const t = installEnv();
    assert.equal((await install(t)).code, 0);
    const { extension, client } = await connected(t);
    const old = extensionAt(t);
    const stopped = await install(t, '3.0.1', { ...t.env, EBU_STOP: at });
    assert.equal(stopped.code, 99, stopped.out);
    // The path holds one whole program, and Chrome's folder one whole build, whichever it is
    assert.equal(versionOf(t.exe), '3.0.1');
    assert.equal(extensionAt(t), wrote ? '3.0.1-2000-01-01.1' : old);
    assert.equal(aside(t).length, 1, 'the previous program waits');
    // The server that ran goes on serving once the install's link closed, and its session keeps working
    assert.ok(!(await until('the server to serve again', 10000, async () => { const s = await client.call('list_tabs'); return !s.isError && s; })).isError);
    client.kill();
    const pid = serverPid(t);
    process.kill(pid); // and whatever starts next finishes the update
    await until('the update to be finished', 20000, () => extensionAt(t) === '3.0.1-2000-01-01.1' && !existsSync(join(t.state, 'activation.json')) && aside(t).length === 0);
    assert.ok(extension.log.some(m => m.op === 'extension.reload'), 'the extension reloaded into the new files');
    const after = new Client(t.env, t.exe);
    await after.init();
    const status = await until('the new extension', 15000, async () => { const s = (await after.call('status')).structuredContent; return s?.extension?.build === '3.0.1-2000-01-01.1' && s; });
    assert.equal(status.server.version, '3.0.1');
    after.kill(); extension.stop();
  });
}

test('an update that stopped keeps the previous version until the extension is seen on the new files, also when Chrome refuses to reload it', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  assert.equal((await install(t, '3.0.1', { ...t.env, EBU_STOP: 'after the extension' })).code, 99);
  const extension = new FakeExtension(t.env, { host: t.exe, build: '3.0.0-1999-01-01.1' });
  let refusals = 0;
  extension.handlers['extension.reload'] = (p, reply, error) => { refusals++; error('INTERNAL', 'Chrome refused'); };
  extension.start();
  await until('the reload to be asked for', 15000, () => refusals > 0);
  await sleep(1500);
  assert.ok(existsSync(join(t.state, 'activation.json')) && aside(t).length === 1, 'the way back is still there');
  assert.ok(refusals <= 3, `asked ${refusals} times`);
  // Chrome runs the new files at last
  delete extension.handlers['extension.reload'];
  extension.fixedBuild = undefined;
  extension.reload();
  await until('the update to be finished', 15000, () => !existsSync(join(t.state, 'activation.json')) && aside(t).length === 0);
  extension.stop();
});

test('extension files cut off partway through leave the build Chrome runs whole, and the next start writes the rest', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  const folder = join(t.app, 'extension');
  const old = extensionAt(t);
  // What a stop in the middle of writing 3.0.1's files leaves: some of its own folder, and the manifest still the old one
  assert.equal((await install(t, '3.0.1', { ...t.env, EBU_STOP: 'after the swap' })).code, 99);
  mkdirSync(join(folder, '3.0.1-2000-01-01.1'));
  writeFileSync(join(folder, '3.0.1-2000-01-01.1', 'background.js'), '// half');
  assert.equal(extensionAt(t), old);
  for (const file of ['background.js', 'content.js', 'hooks.js']) assert.ok(existsSync(join(folder, old, file)), 'a Chrome started now loads the whole old build');
  const { extension, client } = await connected(t); // Chrome starts the native host, which starts the new server
  await until('the files to be written', 15000, () => extensionAt(t) === '3.0.1-2000-01-01.1');
  assert.ok(readFileSync(join(folder, '3.0.1-2000-01-01.1', 'background.js'), 'utf8').length > 10000);
  client.kill(); extension.stop();
});

test('an install that stopped before its new version passed is undone by the next install, which puts the previous version back first', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  assert.equal((await install(t, '3.0.1', { ...t.env, EBU_STOP: 'after the extension' })).code, 99);
  const r = await install(t);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^An earlier install of 3\.0\.1 stopped before it finished\.\r?\n3\.0\.0 is back in its place\.$/m);
  assert.equal(versionOf(t.exe), '3.0.0');
  assert.ok(extensionAt(t).startsWith('3.0.0-'));
  assert.deepEqual(aside(t), []);
  assert.ok(!existsSync(join(t.state, 'activation.json')), 'the record of the swap is gone');
});

test('a program another one holds open changes nothing, and the server keeps serving', async () => {
  const t = installEnv({ EBU_RENAME_MS: '500' });
  assert.equal((await install(t)).code, 0);
  const { extension, client } = await connected(t);
  const pid = serverPid(t);
  // A program that shares the file with no one who would replace it, as a virus scanner may
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${t.exe}', 'Open', 'Read', 'Read'); 'held'; Start-Sleep 60`], { windowsHide: true });
  try {
    await new Promise(done => holder.stdout.once('data', done));
    const r = await install(t, '3.0.1');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Could not install 3\.0\.1: .*easy-browser-use\.exe could not be replaced \(.*\), so the previous version stays\./);
    assert.equal(versionOf(t.exe), '3.0.0');
    assert.deepEqual(aside(t), [], 'the staged copy was removed');
    assert.equal(serverPid(t), pid, 'the server was not restarted');
    const after = await client.call('list_tabs');
    assert.ok(!after.isError, text(after));
  } finally { holder.kill(); }
  await sleep(300);
  assert.equal((await install(t, '3.0.1')).code, 0, 'the same install works once the file is free');
  client.kill(); extension.stop();
});

// ---------- profiles ----------

test('agents work in one Chrome profile by default, a call can name another, each keeps its own tabs, and none stands in for one that is gone', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  // Chrome's own record of its profiles, and each profile's copy of the extension's storage
  const chrome = t.env.EBU_CHROME_USER_DATA;
  const id = readFileSync(join(repo, 'extension', 'extension-id.txt'), 'utf8').trim();
  writeFileSync(join(chrome, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Ada', user_name: 'ada@example.com' }, 'Profile 1': { name: 'Work' }, 'Profile 2': { name: 'Guests' } } } }));
  for (const [folder, own] of [['Default', 'pada0000000000001'], ['Profile 1', 'pwork000000000001']]) {
    mkdirSync(join(chrome, folder, 'Local Extension Settings', id), { recursive: true });
    writeFileSync(join(chrome, folder, 'Local Extension Settings', id, '000003.log'), `\x00profile"${own}"`);
  }
  const { extension: ada, client } = await connected(t, { profile: 'pada0000000000001', browserSession: 'b1' });
  const opened = await client.call('open_tab', { url: 'https://ada.example/' });
  const tab = opened.structuredContent.tab;
  assert.match(text(opened), /Chrome profile "Ada" \(ada@example\.com\)\./);
  const work = new FakeExtension(t.env, { host: t.exe, profile: 'pwork000000000001', browserSession: 'b2', windows: [{ id: 9, focused: false, state: 'normal', left: 0, top: 0, width: 900, height: 700, tabs: [{ id: 901, index: 0, active: true, title: 'Payroll', url: 'https://work.example/' }] }] });
  work.nextTab = 950; // tab ids are counted over all profiles of one Chrome
  work.start();
  const status = await until('the other profile to connect', 10000, async () => { const r = await client.call('status'); return r.structuredContent.profiles.filter(p => p.open).length === 2 && r; });
  assert.deepEqual(status.structuredContent.profiles.map(p => [p.name, p.account, p.open, p.extension, p.default]), [['Ada', 'ada@example.com', true, true, true], ['Work', null, true, true, false], ['Guests', null, false, false, false]]);
  assert.match(text(status), /Other profiles, for the profile argument: "Work"\.\nWithout the extension: "Guests"\./);
  // Unnamed, a call works in the default one
  let listed = await client.call('list_tabs');
  assert.deepEqual(listed.structuredContent.profile, { name: 'Ada', account: 'ada@example.com' });
  assert.doesNotMatch(text(listed), /Payroll/);

  // Named, in the other, which changes nothing for later calls. A call on a tab goes where the tab is.
  listed = await client.call('list_tabs', { profile: 'work' });
  assert.deepEqual(listed.structuredContent.windows.flatMap(w => w.tabs.map(x => [x.title, x.owner])), [['Payroll', 'user']]);
  assert.match(text(listed), /Chrome profile "Work"\./);
  const theirs = (await client.call('open_tab', { url: 'https://work.example/new', profile: 'Work' })).structuredContent;
  assert.equal(theirs.profile.name, 'Work');
  assert.ok(work.tab(Number(theirs.tab.slice(1))) && !ada.tab(Number(theirs.tab.slice(1))));
  for (const [at, ext] of [['t901', work], [theirs.tab, work], [tab, ada], ['t101', ada]]) {
    const before = ext.log.filter(m => m.op === 'page.read').length;
    assert.ok(!(await client.call('read_page', { tab: at })).isError, at);
    assert.equal(ext.log.filter(m => m.op === 'page.read').length, before + 1, at);
  }
  const { watch } = (await client.call('wait_for', { tab: theirs.tab, text: 'never', timeout_s: 1 })).structuredContent;
  assert.equal((await client.call('wait_for', { watch, timeout_s: 1 })).structuredContent.fired, false);
  assert.equal(work.log.filter(m => m.op === 'watch.wait').length, 2);
  assert.equal((await client.call('list_tabs')).structuredContent.profile.name, 'Ada');
  for (const [name, code] of [['Nobody', 'PROFILE_UNKNOWN'], ['Guests', 'PROFILE_NO_EXTENSION'], ['a', 'PROFILE_AMBIGUOUS']]) {
    const r = await client.call('list_tabs', { profile: name });
    if (code !== 'PROFILE_AMBIGUOUS') assert.ok(r.isError && text(r).startsWith(code), text(r));
  }

  // The default one goes away: agents hear so, and the other never stands in
  ada.stop();
  await sleep(500);
  const listings = () => work.log.filter(m => m.op === 'tabs.list').length;
  const asked = listings();
  const gone = await client.call('list_tabs');
  assert.ok(gone.isError && text(gone).startsWith('PROFILE_NOT_STARTED'), text(gone));
  assert.match(text(gone), /"Ada" \(ada@example\.com\).*Nothing was opened in another profile/);
  assert.equal(listings(), asked);
  assert.ok(!(await client.call('list_tabs', { profile: 'Work' })).isError, 'the other one still answers when it is named');
  ada.start();
  await until('the default profile to return', 10000, async () => !(await client.call('list_tabs')).isError);
  // The same after a server restart, with every tab still its agent's
  process.kill(serverPid(t));
  await until('both to return', 15000, async () => { const r = await client.call('status'); return r.structuredContent.profiles.filter(p => p.open).length === 2; });
  const owner = async (at, args = {}) => (await client.call('list_tabs', args)).structuredContent.windows.flatMap(w => w.tabs).find(x => x.tab === at)?.owner;
  assert.deepEqual([await owner(tab), await owner(theirs.tab, { profile: 'Work' })], ['yours', 'yours']);

  // The default changes by name, also while calls run
  const wrong = await run(t.exe, t.env, 'profile', 'Nobody');
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /no such Chrome profile.*There are: .*"Work"/);
  const waiting = client.call('wait_for', { tab, text: 'never shown', timeout_s: 3 });
  await sleep(300);
  const chosen = await run(t.exe, t.env, 'profile', 'work');
  assert.equal(chosen.code, 0, chosen.out);
  assert.match(chosen.out, /Agents now work in the Chrome profile "Work" by default\./);
  assert.ok(!(await waiting).isError);
  assert.equal((await client.call('list_tabs')).structuredContent.profile.name, 'Work');
  assert.equal((await run(t.exe, t.env, 'profile', 'ada@example.com')).code, 0);
  assert.equal(await owner(tab), 'yours');

  // A prompt over a window of the other profile is answered only for that profile
  writeFileSync(t.env.EBU_FAKE_PROMPTS, JSON.stringify([{ id: 31, kind: 'prompt', title: 'work.example wants to', text: ['Show notifications'], buttons: ['Block', 'Allow'], window: { id: 9009, title: 'Payroll - Google Chrome', rect: [0, 0, 900, 700] } }]));
  const pressed = () => helperOps(t).filter(e => e.op === 'prompts.press');
  assert.match(text(await client.call('browser_prompts', { action: 'list' })), /No Chrome prompts found/);
  const refused = await client.call('browser_prompts', { action: 'press', button: 'Allow' });
  assert.ok(refused.isError && /another Chrome profile than "Ada"/.test(text(refused)), text(refused));
  assert.equal(pressed().length, 0);
  assert.ok(!(await client.call('browser_prompts', { action: 'press', button: 'Allow', profile: 'Work' })).isError);
  assert.equal(pressed()[0].params.id, 31);
  // Also when that profile's extension is not connected, and nothing can tell whose the prompt is
  work.stop();
  await until('it to disconnect', 10000, async () => (await client.call('status')).structuredContent.profiles.filter(p => p.open).length === 1);
  const unsure = await client.call('browser_prompts', { action: 'press', button: 'Allow' });
  assert.ok(unsure.isError && /cannot be told whether that prompt belongs to "Ada"/.test(text(unsure)), text(unsure));
  assert.equal(pressed().length, 1);
  work.start();
  await until('it to connect', 10000, async () => (await client.call('status')).structuredContent.profiles.filter(p => p.open).length === 2);
  writeFileSync(t.env.EBU_FAKE_PROMPTS, '[]');
  // The check right before a press goes to the profile the page is in
  assert.ok(!(await client.call('click', { tab: 't901', ref: 'e1', real: true })).isError);
  assert.deepEqual([work, ada].map(e => e.log.filter(m => m.op === 'page.hit').length), [1, 0]);

  // The extension removed and loaded again in the default profile has a new id in the same folder. What was on record under the
  // old one can name a tab of the user's by now.
  ada.stop();
  writeFileSync(join(chrome, 'Default', 'Local Extension Settings', id, '000003.log'), '\x00profile"pada0000000000002"');
  ada.profile = 'pada0000000000002';
  ada.browserSession = 'b3';
  ada.start();
  await until('the reloaded extension to serve', 10000, async () => { const r = await client.call('list_tabs'); return !r.isError && r.structuredContent.profile.name === 'Ada'; });
  assert.equal(await owner(tab), 'user');
  const kept = await client.call('close_tab', { tab });
  assert.ok(kept.isError && text(kept).startsWith('TAB_NOT_OWNED'), text(kept));
  client.kill(); ada.stop(); work.stop();
});

test('two profiles number their downloads alike, and each call gets its own file, at the same time and one after the other', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  const chrome = t.env.EBU_CHROME_USER_DATA;
  const id = readFileSync(join(repo, 'extension', 'extension-id.txt'), 'utf8').trim();
  writeFileSync(join(chrome, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Ada' }, 'Profile 1': { name: 'Work' } } } }));
  for (const [folder, own] of [['Default', 'pada0000000000001'], ['Profile 1', 'pwork000000000001']]) {
    mkdirSync(join(chrome, folder, 'Local Extension Settings', id), { recursive: true });
    writeFileSync(join(chrome, folder, 'Local Extension Settings', id, '000003.log'), `\x00profile"${own}"`);
  }
  const { extension: ada, client } = await connected(t, { profile: 'pada0000000000001' });
  const work = new FakeExtension(t.env, { host: t.exe, profile: 'pwork000000000001', browserSession: 'b2', windows: [{ id: 9, focused: false, state: 'normal', left: 0, top: 0, width: 900, height: 700, tabs: [{ id: 901, index: 0, active: true, title: 'Work', url: 'https://work.example/' }] }] }).start();
  await until('both profiles', 10000, async () => (await client.call('status')).structuredContent.profiles.filter(p => p.open).length === 2);
  const told = (ext, data) => ext.send({ type: 'event', event: 'download.changed', data: { id: 5, ...data } });
  const file = name => join(t.env.EBU_DOWNLOADS, name);
  // Ada's click starts download 5 and ends later. Work's own download 5 begins and ends meanwhile.
  const downloads = (ext, name, ms) => {
    ext.handlers['download.fetch'] = (p, reply, error) => error('NOT_A_LINK', 'a button');
    ext.handlers['page.observe'] = (p, reply) => {
      if (p.phase !== 'end') return reply({ observing: true });
      told(ext, { created: true, state: 'in_progress', filename: '' });
      reply({ effect: { chromeDownloads: [{ downloadId: 5, state: 'in_progress', filename: file(name) }] } });
      setTimeout(() => { writeFileSync(file(name), `from ${name}`); told(ext, { state: 'complete', filename: file(name) }); }, ms);
    };
  };
  downloads(ada, 'a.zip', 2000); downloads(work, 'b.zip', 300);
  const get = (tab, name) => client.call('download', { tab, ref: 'e6', folder: join(t.dir, 'out'), filename: name });
  const [a, b] = await Promise.all([get('t102', 'first.zip'), sleep(400).then(() => get('t901', 'second.zip'))]);
  assert.ok(!a.isError && !b.isError, text(a) + text(b));
  assert.deepEqual([readFileSync(join(t.dir, 'out', 'first.zip'), 'utf8'), readFileSync(join(t.dir, 'out', 'second.zip'), 'utf8')], ['from a.zip', 'from b.zip']);
  // Later ones with the same number, in the same profile and in the other
  downloads(ada, 'c.zip', 200); downloads(work, 'd.zip', 200);
  for (const [tab, name, from] of [['t102', 'third.zip', 'c.zip'], ['t901', 'fourth.zip', 'd.zip']]) {
    const r = await get(tab, name);
    assert.ok(!r.isError, text(r));
    assert.equal(readFileSync(join(t.dir, 'out', name), 'utf8'), `from ${from}`);
  }
  client.kill(); ada.stop(); work.stop();
});

test('an install does what it was given to do first once nothing runs, and changes nothing when that fails', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  const { extension, client } = await connected(t);
  const pid = serverPid(t);
  const mark = join(t.dir, 'ready.txt');
  const script = code => ['--ready', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(mark)}, String(${code})); process.exit(${code})`];
  const refused = await install(t, '3.0.1', t.env, ...script(3));
  assert.equal(refused.code, 75, refused.out);
  assert.match(refused.out, /did not work, so nothing was changed/);
  assert.deepEqual([versionOf(t.exe), serverPid(t), readFileSync(mark, 'utf8')], ['3.0.0', pid, '3']);
  assert.ok(!(await client.call('list_tabs')).isError, 'the server serves on');
  const done = await install(t, '3.0.1', t.env, ...script(0));
  assert.equal(done.code, 0, done.out);
  assert.equal(versionOf(t.exe), '3.0.1');
  client.kill(); extension.stop();
});

test('the profile served before keeps serving when another one\'s extension connects first after an update', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  // The chosen profile is known by its run of Chrome only
  writeFileSync(join(t.state, 'tabs.json'), JSON.stringify({ profile: { id: '', name: 'Chrome' }, runs: { '': 'served' }, owners: {}, watches: {}, sessions: {} }));
  const first = new FakeExtension(t.env, { host: t.exe, profile: 'pother00000000001', browserSession: 'other' }).start();
  await sleep(700);
  const served = new FakeExtension(t.env, { host: t.exe, profile: 'pserved0000000001', browserSession: 'served' }).start();
  const client = new Client(t.env, t.exe);
  await client.init();
  await until('the profile to serve', 10000, async () => !(await client.call('list_tabs')).isError);
  await sleep(2000); // past the time another would have been taken
  assert.equal(first.log.filter(m => m.op === 'tabs.list').length, 0);
  assert.ok(served.log.some(m => m.op === 'tabs.list'));
  assert.equal(readJson(join(t.state, 'tabs.json')).profile.id, 'pserved0000000001');
  client.kill(); first.stop(); served.stop();
});

// ---------- check and uninstall ----------

test('install and check say when Chrome runs Easy Browser Use from another folder', async () => {
  const t = installEnv({ EBU_RECONNECT_MS: '3000' });
  assert.equal((await install(t)).code, 0);
  const { extension, client } = await connected(t, { build: '3.0.0-1999-01-01.1' });
  const folder = join(t.app, 'extension');
  const line = `Chrome runs build 3.0.0-1999-01-01.1 of Easy Browser Use, not build ${extensionAt(t)} from "${folder}", so Chrome loads it from another folder. In the everyday Chrome profile, open chrome://extensions, remove Easy Browser Use, then choose Load unpacked and select "${folder}".`;
  const r = await install(t);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.trim().endsWith(line), r.out);
  assert.doesNotMatch(r.out, /The extension is connected/);
  const check = await run(t.exe, t.env, 'check');
  assert.equal(check.code, 1);
  assert.ok(check.out.includes(line), check.out);
  client.kill(); extension.stop();
});

test('uninstall stops a server an open session starts while it runs, before any file goes', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  // An agent session starts the installed server between the first stop and the delete
  const starter = join(t.dir, 'start-server.mjs');
  const pidFile = join(t.dir, 'late-server.pid');
  writeFileSync(starter, `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs'; import { connect } from 'node:net';
const child = spawn(process.argv[2], ['server'], { detached: true, stdio: 'ignore', env: process.env });
child.unref();
writeFileSync(process.argv[3], String(child.pid));
const up = () => new Promise(resolve => { const s = connect(process.env.EBU_PIPE); s.once('connect', () => { s.destroy(); resolve(true); }); s.once('error', () => resolve(false)); });
while (!(await up())) await new Promise(r => setTimeout(r, 100));
`);
  const r = await run(release('3.0.0'), { ...t.env, EBU_IDLE_EXIT_MS: '60000', EBU_FAKE_CLI_ON_REMOVE: JSON.stringify([starter, t.exe, pidFile]) }, 'uninstall');
  const late = Number(readFileSync(pidFile, 'utf8'));
  assert.equal(r.code, 3, r.out);
  assert.ok(!alive(late), 'the server that started during the uninstall was stopped');
  // One that has only just started can be too slow to answer, and is ended instead
  assert.match(r.out, new RegExp(`^A server started again during the uninstall\\. Stopped the server(\\.| \\(process ${late}\\) running .*, which did not take part in the uninstall\\.)$`, 'm'));
  assert.ok(!existsSync(t.state), r.out);
});

test('one install at a time, and one that died leaves nothing in the way', async () => {
  const t = installEnv();
  const lock = pipeServer();
  await new Promise(done => lock.listen(`${t.env.EBU_PIPE}-setup`, done));
  const r = await install(t);
  lock.close();
  assert.equal(r.code, 75, r.out);
  assert.equal(r.out.trim(), 'Another install or uninstall is running. Run this again once it ends.');
  assert.ok(!existsSync(t.app), 'nothing was installed');
  const holder = spawn(process.execPath, ['-e', `require('net').createServer().listen(process.env.EBU_PIPE + '-setup', () => console.log('held')); setTimeout(() => {}, 60000)`], { env: t.env, windowsHide: true });
  await new Promise(done => holder.stdout.once('data', done));
  holder.kill();
  await until('the holder to end', 5000, () => !alive(holder.pid));
  assert.equal((await install(t)).code, 0);
});

test('uninstall has the extension remove itself, stops the server, and removes every registration and file, its own running one and an open session\'s included', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  const { extension, client } = await connected(t);
  const pid = serverPid(t);
  const r = await run(t.exe, t.env, 'uninstall');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /The extension was asked to remove itself from Chrome, and it disconnected and did not come back\./);
  assert.match(r.out, /Stopped the server\./);
  assert.doesNotMatch(r.out, /chrome:\/\/extensions/);
  assert.ok(extension.log.some(m => m.op === 'extension.uninstall'));
  assert.ok(!alive(pid));
  assert.equal(registered(t.env.EBU_HOST_KEY), undefined);
  assert.deepEqual(cli(t).claude, {});
  assert.equal(readFileSync(t.codexFile, 'utf8'), CODEX_CONFIG);
  assert.ok(!existsSync(t.exe) && !existsSync(join(t.app, 'extension')), 'the program and the extension are gone');
  client.kill();
});

test('uninstall closes the tabs agents work in first, since nothing could show their window after it, and leaves one shown to the user', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  const { extension, client } = await connected(t);
  const work = Number((await client.call('open_tab', { url: 'https://chat.example/' })).structuredContent.tab.slice(1));
  const shown = Number((await client.call('open_tab', { url: 'https://for.example/', for_user: true })).structuredContent.tab.slice(1));
  const r = await run(t.exe, t.env, 'uninstall');
  assert.equal(r.code, 0, r.out);
  const ops = extension.log.map(m => m.op);
  assert.ok(ops.indexOf('tabs.close') >= 0 && ops.indexOf('tabs.close') < ops.indexOf('extension.uninstall'));
  assert.ok(!extension.tab(work) && extension.tab(shown) && extension.tab(101));
  assert.equal(extension.log.find(m => m.op === 'tabs.close').params.sure, true, 'a page that asks before it is left has nobody to answer');
  client.kill(); extension.stop();
});

test('uninstall names an agent\'s tab that stays open', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  const { extension, client } = await connected(t);
  await client.call('open_tab', { url: 'https://stays.example/' });
  extension.handlers['tabs.close'] = (p, reply, error) => error('INTERNAL', 'Chrome kept the tab.');
  const r = await run(t.exe, t.env, 'uninstall');
  assert.match(r.out, /An agent's tab stayed open in a window that is out of sight, and goes when Chrome is closed: "New" https:\/\/stays\.example\//);
  client.kill(); extension.stop();
});

test('uninstall with no extension connected leaves the extension to be removed in Chrome', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  const r = await run(t.exe, t.env, 'uninstall');
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /chrome:\/\/extensions of the everyday Chrome profile, remove it there\.$/m);
  assert.ok(!existsSync(t.state));
});

test('uninstall says the extension did not remove itself when it stays connected, and gives the manual step', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  const { extension, client } = await connected(t);
  client.kill();
  extension.handlers['extension.uninstall'] = (p, reply) => reply({ uninstalling: true }); // Chrome declined
  const r = await run(release('3.0.0'), t.env, 'uninstall');
  assert.equal(r.code, 3, r.out);
  assert.doesNotMatch(r.out, /did not come back/);
  assert.match(r.out, /The extension did not remove itself from Chrome\. If Easy Browser Use is still in chrome:\/\/extensions/);
  assert.ok(!existsSync(t.state));
  extension.stop();
});

// ---------- whatever holds the pipe ----------

test('a process named in server.json is stopped only when it is an easy-browser-use program', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  const hold = ['-e', 'setTimeout(() => {}, 60000)'];
  const other = spawn(process.execPath, hold, { windowsHide: true });
  const named = join(t.dir, 'other copy', NAME);
  mkdirSync(dirname(named));
  copyFileSync(process.execPath, named);
  const ours = spawn(named, hold, { windowsHide: true });
  try {
    writeFileSync(join(t.state, 'server.json'), JSON.stringify({ pid: other.pid }));
    assert.equal((await install(t)).code, 0);
    assert.ok(alive(other.pid), 'another program was left alone');
    writeFileSync(join(t.state, 'server.json'), JSON.stringify({ pid: ours.pid }));
    const r = await install(t);
    assert.match(r.out, new RegExp(`Stopped the server \\(process ${ours.pid}\\) running .*other copy\\\\easy-browser-use\\.exe, which did not take part in the install\\.`));
    assert.ok(!alive(ours.pid));
  } finally { other.kill(); ours.kill(); }
});

test('install takes over the pipe from a server of another copy, and the installed server replaces it', async () => {
  const t = installEnv();
  // The installed copy already holds this very program, so only the server on the pipe is wrong
  assert.equal((await install(t)).code, 0);
  const extension = new FakeExtension(t.env).start(); // Chrome runs the other copy's native host, which started its server
  const probe = new Client(t.env);
  await probe.init();
  await until('the other server', 15000, async () => (await probe.call('status')).structuredContent?.extension?.connected);
  probe.kill();
  const otherPid = serverPid(t);
  // After the reload Chrome reads the host's registration again, which install pointed at the installed copy
  extension.onReload = fake => { fake.host = t.exe; };
  const r = await install(t);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /is already installed in /);
  assert.match(r.out, /Restarted the server and reloaded the extension\./);
  assert.match(r.out, /The extension is connected\./);
  assert.ok(!alive(otherPid), 'the other server stopped');
  extension.stop();
});

test('something on the pipe that is not easy-browser-use is never stopped, and install says how to free the pipe', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  const stranger = spawn(process.execPath, ['-e', `require('net').createServer(s => s.destroy()).listen(process.env.EBU_PIPE); setTimeout(() => {}, 60000)`], { env: t.env, windowsHide: true });
  try {
    await sleep(500);
    writeFileSync(join(t.state, 'server.json'), JSON.stringify({ pid: stranger.pid }));
    const r = await install(t, '3.0.2');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /^Nothing was changed: A program that is not an easy-browser-use server answers on \\\\\.\\pipe\\[^ ]+\. Close the program that holds it, then run the install again\.$/m);
    assert.ok(alive(stranger.pid));
    assert.equal(versionOf(t.exe), '3.0.0');
  } finally { stranger.kill(); }
});

test('install waits for running browser calls, and when they keep running it changes nothing and never cuts them off', async () => {
  const t = installEnv({ EBU_DRAIN_MS: '1500' });
  assert.equal((await install(t)).code, 0);
  const { extension, client } = await connected(t);
  const pid = serverPid(t);
  const long = client.call('wait_for', { tab: 't101', text: 'never shown', timeout_s: 6 });
  await sleep(300);
  const r = await install(t, '3.0.1');
  assert.equal(r.code, 75, r.out);
  assert.match(r.out, /Nothing was changed: Browser calls were still running\. Run the install again once they finish\./);
  assert.equal(versionOf(t.exe), '3.0.0');
  assert.deepEqual(aside(t), []);
  const waited = await long;
  assert.ok(!waited.isError && waited.structuredContent.fired === false, text(waited));
  assert.equal(serverPid(t), pid);
  assert.ok(!(await client.call('list_tabs')).isError, 'the server serves again');
  assert.ok(!extension.log.some(m => m.op === 'extension.reload'));
  client.kill(); extension.stop();
});

test('while install waits for a running call, new calls are refused at once and the running one finishes before the swap', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  const { extension, client } = await connected(t);
  const other = new Client(t.env, t.exe);
  await other.init();
  const long = client.call('wait_for', { tab: 't101', text: 'never shown', timeout_s: 5 });
  await sleep(300);
  const installing = install(t, '3.0.1');
  const refused = await until('a call to be refused', 15000, async () => {
    const r = await other.call('list_tabs');
    return r.isError && r;
  });
  assert.match(text(refused), /^SERVER_PAUSED: The server paused new calls while Easy Browser Use is installed, updated or removed, so this call did not run\. Try it again in a minute\./);
  assert.equal(versionOf(t.exe), '3.0.0', 'nothing is swapped while the call runs');
  const waited = await long;
  assert.ok(!waited.isError && waited.structuredContent.fired === false, text(waited));
  const r = await installing;
  assert.equal(r.code, 0, r.out);
  assert.equal(versionOf(t.exe), '3.0.1');
  const log = readFileSync(join(t.state, 'server.log'), 'utf8');
  assert.match(log, /pausing new calls for an install[\s\S]*list_tabs refused during maintenance[\s\S]*restarting for an install/);
  client.kill(); other.kill(); extension.stop();
});

// ---------- automatic updates ----------

const ASSET = `easy-browser-use-windows-${process.arch}.exe`;
// A local stand-in for GitHub: the latest release, this system's program in it, and its checksums
async function fakeGitHub(t, { version, holds = version, sum }) {
  const bytes = readFileSync(release(holds));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    const base = `http://127.0.0.1:${server.address().port}`;
    if (req.url === '/latest') res.end(JSON.stringify({ tag_name: `v${version}`, assets: [ASSET, 'SHA256SUMS'].map(name => ({ name, browser_download_url: `${base}/${name}` })) }));
    else if (req.url === '/SHA256SUMS') res.end(`${sum ?? createHash('sha256').update(bytes).digest('hex')}  ${ASSET}\n`);
    else if (req.url === `/${ASSET}`) res.end(bytes);
    else { res.statusCode = 404; res.end(); }
  });
  httpServers.push(server);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { hits, env: { EBU_UPDATE: 'on', EBU_UPDATE_SOURCE: `http://127.0.0.1:${server.address().port}` } };
}

test('the installed server finds a newer release, installs it when idle, reloads the extension and restarts, and a running session goes on', async () => {
  const t = installEnv();
  const github = await fakeGitHub(t, { version: '3.0.1' });
  Object.assign(t.env, github.env);
  assert.equal((await install(t)).code, 0);
  const { extension, client } = await connected(t);
  // A browser call still running when the update is ready holds it back until the call returns
  let returned;
  client.call('wait_for', { tab: 't101', text: 'never shown', timeout_s: 8 }).then(() => { returned = Date.now(); });
  await until('the update to install', 60000, () => versionOf(t.exe) === '3.0.1');
  assert.ok(returned, 'the program changed while a call was still running');
  await until('the extension to reload', 20000, () => extension.log.some(m => m.op === 'extension.reload'));
  const status = await until('the new server', 20000, async () => {
    const s = await client.call('status');
    return s.structuredContent?.server?.version === '3.0.1' && s.structuredContent.extension.connected && s;
  });
  assert.match(text(status), /^Easy Browser Use 3\.0\.1 \(/m);
  await until('the install to finish', 30000, () => /Installed 3\.0\.1 in .*, replacing 3\.0\.0\./.test(readFileSync(join(t.state, 'update.log'), 'utf8')));
  assert.doesNotMatch(text(await client.call('status')), /update failed/);
  assert.deepEqual(github.hits.slice(0, 3), ['/latest', '/SHA256SUMS', `/${ASSET}`]);
  client.kill(); extension.stop();
});

test('a download that fails its checksum, or holds another version than the release names, is refused and named, and the installed copy stays', async () => {
  for (const [options, said] of [[{ sum: 'a'.repeat(64) }, /The download of 3\.0\.1 does not match its checksum, so it was not installed\./], [{ holds: '3.0.0' }, /The download holds 3\.0\.0, not 3\.0\.1, so it was not installed\./]]) {
    const t = installEnv();
    const github = await fakeGitHub(t, { version: '3.0.1', ...options });
    Object.assign(t.env, github.env);
    assert.equal((await install(t)).code, 0);
    const { extension, client } = await connected(t);
    const pid = serverPid(t);
    await until('the failure to show', 30000, async () => said.test(text(await client.call('status'))));
    assert.equal(serverPid(t), pid, 'the server kept running');
    assert.equal(versionOf(t.exe), '3.0.0');
    assert.ok(!extension.log.some(m => m.op === 'extension.reload'));
    assert.match((await run(t.exe, t.env, 'check')).out, /The last automatic update failed/);
    client.kill(); extension.stop();
  }
});

test('before the first release is out, a check finds nothing newer and reports no failure', async () => {
  const t = installEnv();
  const github = await fakeGitHub(t, { version: '3.0.0' });
  Object.assign(t.env, github.env, { EBU_UPDATE_SOURCE: `${github.env.EBU_UPDATE_SOURCE}/none` });
  assert.equal((await install(t)).code, 0);
  const client = new Client(t.env, t.exe);
  await client.init();
  await client.call('status');
  await until('the check', 20000, () => readJson(join(t.state, 'update.json'))?.checked && github.hits.length);
  assert.equal(readJson(join(t.state, 'update.json')).error, undefined);
  assert.doesNotMatch(text(await client.call('status')), /update failed/);
  client.kill();
});

test('a check that finds the installed version current keeps a failed install on record', async () => {
  const t = installEnv();
  const github = await fakeGitHub(t, { version: '3.0.0' });
  Object.assign(t.env, github.env);
  assert.equal((await install(t)).code, 0);
  writeFileSync(join(t.state, 'update.json'), JSON.stringify({ error: 'The install of 3.0.0 did not pass.', failed: '3.0.0', failedAt: Date.now() }));
  const client = new Client(t.env, t.exe);
  await client.init();
  await client.call('status'); // starts the installed server, which checks shortly after
  await until('the check', 20000, () => readJson(join(t.state, 'update.json'))?.latest === '3.0.0');
  assert.equal(readJson(join(t.state, 'update.json')).failed, '3.0.0');
  assert.match(text(await client.call('status')), /^The last automatic update failed: The install of 3\.0\.0 did not pass\.$/m);
  client.kill();
});

test('a server that is not the installed copy never looks for an update', async () => {
  const t = installEnv();
  const github = await fakeGitHub(t, { version: '9.0.0' });
  const env = { ...t.env, ...github.env };
  const extension = new FakeExtension(env).start();
  const client = new Client(env);
  await client.init();
  assert.ok(!(await client.call('status')).isError);
  await sleep(5000); // past the first check an installed server makes
  assert.deepEqual(github.hits, []);
  client.kill(); extension.stop();
});

// ---------- the command line ----------

test('the program explains its commands, and names an unknown argument before pointing to the help', async () => {
  const help = await run(program, process.env, '--help');
  assert.equal(help.code, 0);
  for (const command of ['install', 'check', 'profile', 'uninstall', 'call', 'mcp']) assert.match(help.out, new RegExp(`^  ${command}\\b.* {2,}\\S`, 'm'));
  const wrong = await run(program, process.env, 'instal');
  assert.equal(wrong.code, 2);
  assert.equal(wrong.out.trim(), 'Unknown argument: instal. Run easy-browser-use --help for the commands.');
  const flag = await run(program, process.env, 'check', '--update');
  assert.equal(flag.code, 2);
  assert.match(flag.out, /^Unknown argument: --update\./);
});

test('call makes one tool call through the installed copy, and leaves nothing of itself in the way', async () => {
  const t = installEnv();
  const before = await run(program, t.env, 'call', 'status');
  assert.equal(before.code, 1, before.out);
  assert.match(before.out, /not installed .*Run the install first/);
  assert.equal((await install(t)).code, 0);
  // The server a call starts must not hold the caller's output open, or a shell would wait for it
  const began = Date.now();
  const status = await run(t.exe, t.env, 'call', 'status');
  assert.equal(status.code, 0, status.out);
  assert.match(status.out, /^Easy Browser Use \d+\.\d+\.\d+/m);
  assert.ok(Date.now() - began < 4000, `took ${Date.now() - began} ms`);
  const catalog = await run(t.exe, t.env, 'call');
  assert.equal(catalog.code, 0);
  assert.match(catalog.out, /^open_tab: /m);
  assert.match(catalog.out, /^    paths: a list, by repeating the name/m);
  for (const bad of [['read_page', 'tab'], ['open_tab', 'url=x', 'focus=maybe'], ['list_tabs', '--json', 'missing.json']]) {
    const r = await run(t.exe, t.env, 'call', ...bad);
    assert.equal(r.code, 2, `${bad.join(' ')}: ${r.out}`);
    assert.match(r.out, /--help for how call takes arguments/);
  }
});

// Agents as Claude Code and Codex name them, on one installed copy
async function agents() {
  const t = installEnv();
  const extension = new FakeExtension(t.env, { host: t.exe });
  assert.equal((await install(t)).code, 0);
  extension.start();
  const clients = [];
  return {
    t,
    shell: env => (...args) => run(t.exe, { ...t.env, ...env }, 'call', ...args),
    async adapter(name, env = {}) {
      const client = new Client({ ...t.env, ...env }, t.exe);
      clients.push(client);
      await client.init(name);
      return client;
    },
    async tab(client, thread) {
      const r = await until('Chrome', 20000, async () => { const opened = await client.call('open_tab', { url: 'https://own.example/' }, thread); return !opened.isError && opened; });
      return r.structuredContent.tab;
    },
    stop() { for (const client of clients) client.kill(); extension.stop(); },
  };
}
const HERE = String(process.pid); // the process that starts every adapter in these tests
const refused = said => assert.match(typeof said === 'string' ? said : text(said), /^TAB_NOT_OWNED/);

test('an open session and the commands its agent runs in a shell are one agent, in Claude Code and in Codex', async () => {
  const a = await agents();
  const claude = await a.adapter('claude-code', { CLAUDE_CODE_SESSION_ID: 'one', CLAUDE_PID: HERE });
  const mine = await a.tab(claude);
  const shown = await a.shell({ CLAUDE_CODE_SESSION_ID: 'one', CLAUDE_PID: HERE })('show_tab', `tab=${mine}`);
  assert.equal(shown.code, 0, shown.out);
  const codex = await a.adapter('codex-mcp-client');
  const its = await a.tab(codex, 'thread-1');
  const there = await a.shell({ CODEX_THREAD_ID: 'thread-1' })('show_tab', `tab=${its}`);
  assert.equal(there.code, 0, there.out);
  const other = await a.shell({ CODEX_THREAD_ID: 'thread-2' })('close_tab', `tab=${await a.tab(codex, 'thread-1')}`);
  refused(other.out);
  assert.match(other.out, /use them on it\. A command from the shell can count as another agent\.\s*$/);
  a.stop();
});

test('a name that is known is never overridden by the process an adapter was started from', async () => {
  const a = await agents();
  const parent = await a.adapter('claude-code', { CLAUDE_CODE_SESSION_ID: 'parent', CLAUDE_PID: HERE });
  const mine = await a.tab(parent);
  refused((await a.shell({ CLAUDE_CODE_SESSION_ID: 'different', CLAUDE_PID: HERE })('close_tab', `tab=${mine}`)).out);
  // Nor beside one that gave no name: which of the two the shell belongs to cannot be told
  const older = await a.adapter('claude-code');
  const its = await a.tab(older);
  refused((await a.shell({ CLAUDE_CODE_SESSION_ID: 'different', CLAUDE_PID: HERE })('close_tab', `tab=${its}`)).out);
  assert.match(text(await older.call('focus_tab', { tab: its })), /as another agent, .* open_tab url=<address> for_user=true\./);
  a.stop();
});

test('an adapter from before an update is the agent of the Claude Code that started it, and of nothing else', async () => {
  const a = await agents();
  const other = await a.adapter('codex-mcp-client');
  const codexTab = await a.tab(other);
  const shell = a.shell({ CLAUDE_CODE_SESSION_ID: 'later', CLAUDE_PID: HERE });
  refused((await shell('close_tab', `tab=${codexTab}`)).out);
  other.kill();
  await sleep(500);
  const older = await a.adapter('claude-code');
  const its = await a.tab(older);
  assert.match(text(await older.call('focus_tab', { tab: its })), /From the shell, .* call reaches the tools there are now\. Nothing was done\.$/);
  refused((await a.shell({ CLAUDE_CODE_SESSION_ID: 'later', CLAUDE_PID: String(process.ppid) })('close_tab', `tab=${its}`)).out);
  const shown = await shell('show_tab', `tab=${its}`);
  assert.equal(shown.code, 0, shown.out);
  a.stop();
});

test('one Codex adapter that serves several threads keeps each one\'s tabs apart, and what names no thread is nobody\'s', async () => {
  const a = await agents();
  const codex = await a.adapter('codex-mcp-client');
  const [first, second] = [await a.tab(codex, 'thread-a'), await a.tab(codex, 'thread-b')];
  refused(await codex.call('close_tab', { tab: first }, 'thread-b'));
  refused(await codex.call('close_tab', { tab: second }, 'thread-a'));
  refused(await codex.call('close_tab', { tab: first }));
  refused(await codex.call('close_tab', { tab: second }));
  const nobodys = await a.tab(codex);
  refused(await codex.call('close_tab', { tab: nobodys }, 'thread-a'));
  assert.ok(!(await codex.call('close_tab', { tab: nobodys })).isError);
  assert.ok(!(await codex.call('close_tab', { tab: first }, 'thread-a')).isError);
  assert.ok(!(await codex.call('close_tab', { tab: second }, 'thread-b')).isError);
  a.stop();
});

test('a harness started from Claude Code never counts as that Claude Code, by its adapter or by its shell', async () => {
  const a = await agents();
  const inherited = { CLAUDE_CODE_SESSION_ID: 'outer', CLAUDE_PID: HERE };
  const outer = await a.adapter('claude-code', inherited);
  const outers = await a.tab(outer);
  const [one, two, another] = [await a.adapter('codex-mcp-client', inherited), await a.adapter('codex-mcp-client', inherited), await a.adapter('some-other-harness', inherited)];
  const tab = await a.tab(one, 'thread-1');
  refused(await two.call('close_tab', { tab }, 'thread-2'));
  for (const [client, thread] of [[one, 'thread-1'], [two, 'thread-2'], [another, undefined]]) refused(await client.call('close_tab', { tab: outers }, thread));
  refused(await outer.call('close_tab', { tab }));
  // Its shell has the names of both. That it is the thread cannot be told for certain, so it is neither.
  const nested = a.shell({ ...inherited, CODEX_THREAD_ID: 'thread-1' });
  for (const its of [tab, outers]) refused((await nested('close_tab', `tab=${its}`)).out);
  a.stop();
});

test('an install over the same version number replaces a program and an extension that differ', async () => {
  const t = installEnv();
  assert.equal((await install(t)).code, 0);
  const client = new Client(t.env, t.exe);
  await client.init();
  const extension = new FakeExtension(t.env, { host: t.exe }).start();
  await until('the extension', 15000, async () => (await client.call('status')).structuredContent?.extension?.connected);
  const before = serverPid(t);
  // The same program with some bytes behind it, and an extension that is not this build's
  const other = join(t.dir, 'another-build.exe');
  writeFileSync(other, Buffer.concat([readFileSync(program), Buffer.from('another build')]));
  const worker = join(t.app, 'extension', JSON.parse(readFileSync(join(t.app, 'extension', 'manifest.json'), 'utf8')).background.service_worker);
  writeFileSync(worker, readFileSync(worker, 'utf8').replace(/const BUILD = '[^']+'/, "const BUILD = '4.0.0-2000-01-01.1'"));
  const r = await run(other, t.env, 'install');
  assert.equal(r.code, 0, r.out);
  assert.ok(readFileSync(t.exe).equals(readFileSync(other)), 'the installed program is the other one');
  assert.equal(extensionBuild(join(t.app, 'extension')), extensionBuild());
  assert.ok(!alive(before), 'the server before it has stopped');
  const status = await until('the new server', 20000, async () => { const s = await client.call('status'); return s.structuredContent?.extension?.connected && s; });
  assert.notEqual(serverPid(t), before);
  assert.ok(text(status).startsWith(`Easy Browser Use ${VERSION} (${extensionBuild().split('-').slice(1).join('-')})`), text(status));
  client.kill(); extension.stop();
});
