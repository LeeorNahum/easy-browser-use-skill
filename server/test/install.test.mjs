// Install, check, uninstall and the automatic update, each in a state folder of its own (with a space in its path),
// with fake claude and codex commands first on a PATH that holds no real ones, a Codex home of its own, and a
// registry key of its own under HKCU instead of Chrome's.
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as pipeServer } from 'node:net';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { argumentsOf } from '../call.mjs';
import { extensionBuild } from '../common.mjs';
import { codexApproved, commandLineOf, commandWords, copyRuntime, putBack, setCodexApproval, swapRuntime } from '../install.mjs';
import { FakeExtension } from './fake-extension.mjs';
import { Client, removeTestDirs, serverDir, started as running, testEnv, text } from './fakes.mjs';

const checkout = dirname(serverDir);
const system = process.env.SystemRoot ?? 'C:\\Windows';
const reg = join(system, 'System32', 'reg.exe');
const TEST_KEYS = 'HKCU\\Software\\easy-browser-use-test';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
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
  for (const tool of ['claude', 'codex']) writeFileSync(join(bin, `${tool}.cmd`), `@"${process.execPath}" "${join(serverDir, 'test', 'fake-cli.mjs')}" ${tool} %*\r\n`);
  const codexHome = join(dir, 'codex');
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, 'config.toml'), CODEX_CONFIG);
  const state = join(dir, 'app data', 'easy-browser-use');
  const full = {
    ...env,
    EBU_STATE_DIR: state,
    EBU_HOST_KEY: hostKey(),
    // No folder that could hold the real claude or codex
    PATH: [bin, dirname(process.execPath), join(system, 'System32'), system, join(system, 'System32', 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: codexHome,
    USERPROFILE: join(dir, 'home'),
    EBU_FAKE_CLI_STORE: join(dir, 'cli.json'),
    ...extra,
  };
  envs.push(full);
  const app = join(state, 'app');
  return { dir, env: full, state, app, adapter: join(app, 'server', 'adapter.mjs'), host: join(app, 'server', 'native-host.mjs'), codexFile: join(codexHome, 'config.toml') };
}

function hostKey() {
  const key = `${TEST_KEYS}\\${randomBytes(4).toString('hex')}`;
  hostKeys.push(key);
  return key;
}

// Runs setup from the checkout, or from another copy given as from. An install from the checkout installs a copy of it
// that says it is 3.0.0, so the tests' older and newer versions stay fixed whatever the package's own version is.
let baselineCopy;
function baseline() {
  if (!baselineCopy) {
    baselineCopy = join(testEnv().dir, 'baseline');
    copyRuntime(checkout, baselineCopy);
    const pkg = JSON.parse(readFileSync(join(baselineCopy, 'package.json'), 'utf8'));
    writeFileSync(join(baselineCopy, 'package.json'), JSON.stringify({ ...pkg, version: '3.0.0' }, null, 2));
  }
  return baselineCopy;
}
function setup(env, ...args) { return setupFrom(args[0] === 'install' ? baseline() : dirname(serverDir), env, ...args); }
function setupFrom(from, env, ...args) {
  return new Promise(resolve => execFile(process.execPath, [join(from, 'server', 'setup.mjs'), ...args], { env, windowsHide: true, timeout: 240000 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: String(stdout) + String(stderr) })));
}

// A copy of the checkout's runtime that says it is another version, with an extension build of its own
function sourceAt(t, version) {
  const dir = join(t.dir, `source-${version}`);
  copyRuntime(checkout, dir);
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...pkg, version }, null, 2));
  const worker = join(dir, 'extension', 'background.js');
  writeFileSync(worker, readFileSync(worker, 'utf8').replace(/\bconst BUILD = '[^']+'/, `const BUILD = '${version}-2000-01-01.1'`));
  return dir;
}
const appVersion = t => JSON.parse(readFileSync(join(t.app, 'package.json'), 'utf8')).version;
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; } };
const leftovers = t => readdirSync(t.state).filter(name => /^app\./i.test(name));

const cli = t => (existsSync(t.env.EBU_FAKE_CLI_STORE) ? JSON.parse(readFileSync(t.env.EBU_FAKE_CLI_STORE, 'utf8')) : { claude: {}, calls: [] });
const registered = key => { const r = spawnSync(reg, ['query', key, '/ve'], { windowsHide: true, encoding: 'utf8' }); return r.status === 0 ? /REG_SZ\s+(.+)/.exec(r.stdout)?.[1]?.trim() : undefined; };
const serverPid = t => JSON.parse(readFileSync(join(t.state, 'server.json'), 'utf8')).pid;

async function until(what, ms, check) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) { const v = await check(); if (v) return v; }
  assert.fail(`timed out waiting for ${what}`);
}

// A fake Chrome with the extension loaded from the installed copy, and an agent on the installed adapter
async function connected(t) {
  const extension = new FakeExtension(t.env, { host: t.host }).start();
  const client = new Client(t.env, t.adapter);
  await client.init();
  await until('the extension to connect', 15000, async () => (await client.call('status')).structuredContent?.extension?.connected);
  return { extension, client };
}

test('install copies only the runtime, registers the host, Claude Code and Codex, and a second run changes nothing', async () => {
  const t = installEnv();
  // What an earlier version left: a file this version no longer has, and a folder it no longer uses
  mkdirSync(join(t.app, 'server'), { recursive: true });
  mkdirSync(join(t.app, 'scripts'));
  writeFileSync(join(t.app, 'server', 'gone.mjs'), '');
  writeFileSync(join(t.app, 'scripts', 'old.ps1'), '');

  const first = await setup(t.env, 'install');
  assert.equal(first.code, 0, first.out);
  for (const file of ['package.json', 'server/server.mjs', 'server/setup.mjs', 'extension/manifest.json', 'helper/launch.json', 'helper/src/Helper.cs']) assert.ok(existsSync(join(t.app, file)), file);
  for (const gone of ['server/test', 'server/gone.mjs', 'scripts', 'SKILL.md', 'references']) assert.ok(!existsSync(join(t.app, gone)), gone);

  assert.equal(registered(t.env.EBU_HOST_KEY), join(t.state, 'native-host.json'));
  const manifest = JSON.parse(readFileSync(join(t.state, 'native-host.json'), 'utf8'));
  assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${readFileSync(join(checkout, 'extension', 'extension-id.txt'), 'utf8').trim()}/`]);
  assert.ok(readFileSync(manifest.path, 'utf8').includes(t.host));

  assert.deepEqual(cli(t).claude['easy-browser-use'], { command: 'node', args: [t.adapter] });
  const codex = readFileSync(t.codexFile, 'utf8');
  assert.ok(codex.startsWith(CODEX_CONFIG), 'the rest of the Codex config is untouched');
  assert.ok(codex.includes(`[mcp_servers.easy-browser-use]\r\ncommand = "node"\r\nargs = ['${t.adapter}']\r\ndefault_tools_approval_mode = "approve"\r\n`), codex);
  assert.match(first.out, /Registered the tools in Claude Code\./);
  assert.match(first.out, /Registered the tools in Codex\. Codex runs this server's tools without asking for approval\./);
  assert.deepEqual(leftovers(t), [], 'no staged copy or previous version is left beside app');
  assert.match(first.out, /Load unpacked and select "[^"]+\\app data\\easy-browser-use\\app\\extension"/);

  const calls = cli(t).calls.length;
  const second = await setup(t.env, 'install');
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /Claude Code already uses the installed copy\./);
  assert.match(second.out, /Codex already uses the installed copy\./);
  assert.match(second.out, /is already installed in /);
  assert.equal(readFileSync(t.codexFile, 'utf8'), codex);
  assert.ok(!cli(t).calls.slice(calls).some(c => c[2] !== 'get'), 'the second run only looked');

  const check = await setup(t.env, 'check');
  assert.equal(check.code, 1);
  assert.match(check.out, /The extension is not connected to the server\./);
  assert.doesNotMatch(check.out, /native host|Claude Code|Codex|not installed/, check.out);
});

test('install replaces registrations that point at another copy', async () => {
  const t = installEnv();
  writeFileSync(t.env.EBU_FAKE_CLI_STORE, JSON.stringify({ claude: { 'easy-browser-use': { command: 'node', args: ['C:\\old\\adapter.mjs'] } }, calls: [] }));
  writeFileSync(t.codexFile, `${CODEX_CONFIG}\r\n[mcp_servers.easy-browser-use]\r\ncommand = "node"\r\nargs = ['C:\\old\\adapter.mjs']\r\ndefault_tools_approval_mode = "prompt"\r\n`);
  const r = await setup(t.env, 'install');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(cli(t).claude['easy-browser-use'].args, [t.adapter]);
  const codex = readFileSync(t.codexFile, 'utf8');
  assert.equal(codex.match(/default_tools_approval_mode/g).length, 1);
  assert.ok(codexApproved(codex) && codex.includes(t.adapter) && !codex.includes('C:\\old'), codex);
});

test('install restarts the server running from the installed copy, and the extension reloads into the new one', async () => {
  const t = installEnv();
  assert.equal((await setup(t.env, 'install')).code, 0);
  const { extension, client } = await connected(t);
  const before = serverPid(t);
  const r = await setupFrom(sourceAt(t, '3.0.1'), t.env, 'install');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Installed 3\.0\.1 in .*, replacing 3\.0\.0\./);
  assert.match(r.out, /Restarted the server and reloaded the extension\./);
  assert.deepEqual(leftovers(t), []);
  assert.match(r.out, /The extension is connected\./);
  assert.ok(extension.log.some(m => m.op === 'extension.reload'));
  assert.ok(!alive(before), 'the old server exited');
  assert.notEqual(serverPid(t), before);
  const status = await client.call('status');
  assert.ok(status.structuredContent.extension.connected && status.structuredContent.server.installed, text(status));
  assert.equal(status.structuredContent.server.version, '3.0.1');
  client.kill(); extension.stop();
});

test('an install whose extension does not come back puts the previous version back, and says it did not come back to that one either', async () => {
  const t = installEnv({ EBU_RECONNECT_MS: '3000' });
  assert.equal((await setup(t.env, 'install')).code, 0);
  const { extension, client } = await connected(t);
  client.kill();
  // Chrome reloads the extension but never starts it again
  extension.handlers['extension.reload'] = (p, reply, error, fake) => { reply({ reloading: true }); setTimeout(() => fake.stop(), 100); };
  const r = await setupFrom(sourceAt(t, '3.0.1'), t.env, 'install');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^3\.0\.1 was put in .*\\app, but the extension did not connect within 3 s\.\r?\n3\.0\.0 is back in .*\\app, but the extension did not connect within 3 s\.$/m);
  assert.doesNotMatch(r.out, /Installed 3\.0\.1/);
  assert.equal(appVersion(t), '3.0.0');
  assert.deepEqual(leftovers(t), [], 'neither the new version nor a copy of the old one is left beside app');
});

test('an automatic update that Chrome does not run goes back, says why in status, and waits for the next check', async () => {
  const t = installEnv({ EBU_RECONNECT_MS: '3000' });
  const github = await fakeGitHub(t, { advertised: '3.0.1', archived: '3.0.1', build: true });
  Object.assign(t.env, github.env);
  assert.equal((await setup(t.env, 'install')).code, 0);
  // Chrome loads Easy Browser Use from another folder, so a reload never runs the installed files
  const extension = new FakeExtension(t.env, { host: t.host, build: '3.0.0-1999-01-01.1' }).start();
  const client = new Client(t.env, t.adapter);
  await client.init();
  const update = await until('the update to fail', 90000, () => readJson(join(t.state, 'update.json'))?.failed === '3.0.1' && readJson(join(t.state, 'update.json')));
  assert.match(update.error, /^3\.0\.1 was put in .*, but Chrome did not run its extension\. Chrome runs build 3\.0\.0-1999-01-01\.1 of Easy Browser Use, not build 3\.0\.1-2000-01-01\.1 from ".*\\app\\extension", so Chrome loads it from another folder\. .* 3\.0\.0 is back in its place\.$/);
  assert.equal(appVersion(t), '3.0.0');
  const status = await until('the previous server', 30000, async () => {
    const s = await client.call('status');
    return s.structuredContent?.server?.version === '3.0.0' && s.structuredContent.extension.connected && s;
  });
  assert.match(text(status), /^The last automatic update failed: 3\.0\.1 was put in /m);
  assert.match(text(status), new RegExp(`^Chrome runs build 3\\.0\\.0-1999-01-01\\.1 of Easy Browser Use, not build ${extensionBuild(t.app).replaceAll('.', '\\.')} `, 'm'));
  await sleep(6000); // past the first check the restarted server makes
  assert.equal(github.hits.filter(h => h.endsWith('.tar.gz')).length, 1, 'the failed version was not downloaded again');
  client.kill(); extension.stop();
});

test('a step that fails after the swap, the native host or a harness, puts the previous version back and keeps the failure on record', async () => {
  const t = installEnv();
  assert.equal((await setup(t.env, 'install')).code, 0);
  const { extension, client } = await connected(t);
  client.kill();
  const source = sourceAt(t, '3.0.1');
  // Windows refuses the native host's registration during an automatic update
  const host = await setupFrom(source, { ...t.env, EBU_HOST_KEY: 'HKXX\\Software\\easy-browser-use-test\\refused' }, 'install', '--update');
  assert.equal(host.code, 1, host.out);
  assert.match(host.out, /^\S+ 3\.0\.1 was put in .*\\app, but a later step failed\.$/m);
  assert.match(host.out, /Could not register the native host under HKXX/);
  assert.match(host.out, /^\S+ 3\.0\.0 is back in its place\./m);
  assert.equal(appVersion(t), '3.0.0');
  assert.deepEqual(leftovers(t), [], 'neither version is left beside app');
  assert.equal(readJson(join(t.state, 'update.json'))?.failed, '3.0.1');
  // Claude Code refuses the registration
  const harness = await setupFrom(source, { ...t.env, EBU_FAKE_CLI_FAIL: 'claude' }, 'install');
  assert.equal(harness.code, 1, harness.out);
  assert.match(harness.out, /^Claude Code: claude mcp add failed/m);
  assert.match(harness.out, /^3\.0\.0 is back in its place\.$/m);
  assert.equal(appVersion(t), '3.0.0');
  assert.deepEqual(leftovers(t), []);
  extension.stop();
});

test('an install stopped before its new version passed is undone by the next install, which puts the previous version back first', async () => {
  const t = installEnv();
  assert.equal((await setup(t.env, 'install')).code, 0);
  const { extension, client } = await connected(t);
  client.kill();
  // What an install of 3.0.1 stopped while it waited for the extension leaves: 3.0.1 in app, 3.0.0 beside it, and
  // the record of the swap
  const staged = join(t.state, 'app.new-0a1b');
  copyRuntime(sourceAt(t, '3.0.1'), staged);
  renameSync(t.app, `${t.app}.old`);
  renameSync(staged, t.app);
  writeFileSync(join(t.state, 'activation.json'), JSON.stringify({ from: '3.0.0', to: '3.0.1' }));
  const r = await setup(t.env, 'install');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^An earlier install of 3\.0\.1 stopped before it finished\.\r?\n3\.0\.0 is back in its place\.$/m);
  assert.equal(appVersion(t), '3.0.0');
  assert.deepEqual(leftovers(t), []);
  assert.ok(!existsSync(join(t.state, 'activation.json')), 'the record of the swap is gone');
  extension.stop();
});

test('install and check say when Chrome runs Easy Browser Use from another folder', async () => {
  const t = installEnv({ EBU_RECONNECT_MS: '3000' });
  assert.equal((await setup(t.env, 'install')).code, 0);
  const extension = new FakeExtension(t.env, { host: t.host, build: '3.0.0-1999-01-01.1' }).start();
  const client = new Client(t.env, t.adapter);
  await client.init();
  await until('the extension to connect', 15000, async () => (await client.call('status')).structuredContent?.extension?.connected);
  const folder = join(t.app, 'extension');
  const line = `Chrome runs build 3.0.0-1999-01-01.1 of Easy Browser Use, not build ${extensionBuild(checkout)} from "${folder}", so Chrome loads it from another folder. In the everyday Chrome profile, open chrome://extensions, remove Easy Browser Use, then choose Load unpacked and select "${folder}".`;
  const r = await setup(t.env, 'install');
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.trim().endsWith(line), r.out);
  assert.doesNotMatch(r.out, /The extension is connected/);
  const check = await setup(t.env, 'check');
  assert.equal(check.code, 1);
  assert.ok(check.out.includes(line), check.out);
  client.kill(); extension.stop();
});

test('uninstall stops a server an open session starts while it runs, before any file goes', async () => {
  const t = installEnv();
  assert.equal((await setup(t.env, 'install')).code, 0);
  // An agent session starts the installed server between the first stop and the delete
  const starter = join(t.dir, 'start-server.mjs');
  const pidFile = join(t.dir, 'late-server.pid');
  writeFileSync(starter, `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs'; import { connect } from 'node:net';
const child = spawn(process.execPath, [process.argv[2]], { detached: true, stdio: 'ignore', env: process.env });
child.unref();
writeFileSync(process.argv[3], String(child.pid));
const up = () => new Promise(resolve => { const s = connect(process.env.EBU_PIPE); s.once('connect', () => { s.destroy(); resolve(true); }); s.once('error', () => resolve(false)); });
while (!(await up())) await new Promise(r => setTimeout(r, 100));
`);
  const r = await setup({ ...t.env, EBU_FAKE_CLI_ON_REMOVE: JSON.stringify([starter, join(t.app, 'server', 'server.mjs'), pidFile]) }, 'uninstall');
  const late = Number(readFileSync(pidFile, 'utf8'));
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /^A server started again during the uninstall\. Stopped the server\.$/m);
  assert.ok(!alive(late), 'the server that started during the uninstall was stopped');
  assert.ok(!existsSync(t.state), r.out);
});

test('one setup at a time, and a setup that died leaves nothing in the way', async () => {
  const t = installEnv();
  const lock = pipeServer();
  await new Promise(done => lock.listen(`${t.env.EBU_PIPE}-setup`, done));
  const r = await setup(t.env, 'install');
  lock.close();
  assert.equal(r.code, 75, r.out);
  assert.equal(r.out.trim(), 'Another install or uninstall is running. Run this again once it ends.');
  assert.ok(!existsSync(t.app), 'nothing was installed');
  // A setup process that holds the lock and dies
  const holder = spawn(process.execPath, ['-e', `require('net').createServer().listen(process.env.EBU_PIPE + '-setup', () => console.log('held')); setTimeout(() => {}, 60000)`], { env: t.env, windowsHide: true });
  await new Promise(done => holder.stdout.once('data', done));
  holder.kill();
  await until('the holder to end', 5000, () => !alive(holder.pid));
  assert.equal((await setup(t.env, 'install')).code, 0);
});

test('uninstall has the extension remove itself, stops the server, and removes every registration and file', async () => {
  const t = installEnv();
  assert.equal((await setup(t.env, 'install')).code, 0);
  const { extension, client } = await connected(t);
  const pid = serverPid(t);
  client.kill();
  const r = await setup(t.env, 'uninstall');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /The extension was asked to remove itself from Chrome, and it disconnected and did not come back\./);
  assert.match(r.out, /Stopped the server\./);
  assert.doesNotMatch(r.out, /chrome:\/\/extensions/);
  assert.ok(extension.log.some(m => m.op === 'extension.uninstall'));
  assert.ok(!alive(pid));
  assert.equal(registered(t.env.EBU_HOST_KEY), undefined);
  assert.deepEqual(cli(t).claude, {});
  assert.equal(readFileSync(t.codexFile, 'utf8'), CODEX_CONFIG);
  assert.ok(!existsSync(t.state), 'the state folder and the installed copy are gone');
});

test('uninstall with no extension connected leaves the extension to the person', async () => {
  const t = installEnv();
  assert.equal((await setup(t.env, 'install')).code, 0);
  const r = await setup(t.env, 'uninstall');
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /removes it there\.$/m);
  assert.ok(!existsSync(t.state));
});

test('the Codex approval line goes into its server\'s table only, once, keeping the file\'s line endings', () => {
  const text = '[mcp_servers.easy-browser-use]\r\ncommand = "node"\r\nargs = [\'C:\\a\']\r\n\r\n[mcp_servers.other]\r\ndefault_tools_approval_mode = "prompt"\r\n';
  const set = setCodexApproval(text);
  assert.equal(set, '[mcp_servers.easy-browser-use]\r\ncommand = "node"\r\nargs = [\'C:\\a\']\r\ndefault_tools_approval_mode = "approve"\r\n\r\n[mcp_servers.other]\r\ndefault_tools_approval_mode = "prompt"\r\n');
  assert.equal(setCodexApproval(set), set);
  assert.ok(codexApproved(set) && !codexApproved(text));
  const quoted = '[mcp_servers."easy-browser-use"] # browser\ndefault_tools_approval_mode = "writes"\ncommand = "node"\n[mcp_servers."easy-browser-use".tools.x]\napproval_mode = "prompt"';
  assert.equal(setCodexApproval(quoted), '[mcp_servers."easy-browser-use"] # browser\ncommand = "node"\ndefault_tools_approval_mode = "approve"\n[mcp_servers."easy-browser-use".tools.x]\napproval_mode = "prompt"');
  assert.equal(setCodexApproval('[mcp_servers.other]\ncommand = "x"\n'), undefined);
});

// A stand-in server.mjs in a copy of easy-browser-use, which holds the pipe when given one and otherwise just waits
function standInServer(t, name, body = 'setTimeout(() => {}, 60000);') {
  const root = join(t.dir, name);
  mkdirSync(join(root, 'server'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'easy-browser-use', version: '3.0.0' }));
  writeFileSync(join(root, 'server', 'server.mjs'), body);
  return join(root, 'server', 'server.mjs');
}

test('a process named in server.json is stopped only when Node runs an easy-browser-use server.mjs as its script', async () => {
  const t = installEnv();
  assert.equal((await setup(t.env, 'install')).code, 0);
  const script = standInServer(t, 'stand-in');
  const hold = 'setTimeout(() => {}, 60000)';
  // Node running something else that takes the server file as an argument, as an editor or test runner might
  const other = spawn(process.execPath, ['-e', hold, script], { windowsHide: true });
  const ours = spawn(process.execPath, [script], { windowsHide: true });
  try {
    writeFileSync(join(t.state, 'server.json'), JSON.stringify({ pid: other.pid }));
    assert.equal((await setup(t.env, 'install')).code, 0);
    assert.ok(alive(other.pid), 'a process that only names the server file was left alone');
    writeFileSync(join(t.state, 'server.json'), JSON.stringify({ pid: ours.pid }));
    const r = await setup(t.env, 'install');
    assert.match(r.out, new RegExp(`Stopped the server \\(process ${ours.pid}\\) running .*server\\.mjs, which did not take part in setup\\.`));
    assert.ok(!alive(ours.pid));
  } finally { other.kill(); ours.kill(); }
});

test('command lines split into the words a program receives', () => {
  assert.deepEqual(commandWords('"C:\\Program Files\\nodejs\\node.exe" "C:\\a b\\server\\server.mjs"'), ['C:\\Program Files\\nodejs\\node.exe', 'C:\\a b\\server\\server.mjs']);
  assert.deepEqual(commandWords('node.exe -e x C:\\s\\server.mjs'), ['node.exe', '-e', 'x', 'C:\\s\\server.mjs']);
});

test('the command line check finds a process by the script it runs', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', join(serverDir, 'server.mjs')], { windowsHide: true });
  try {
    assert.ok((await commandLineOf(child.pid)).toLowerCase().includes(join(serverDir, 'server.mjs').toLowerCase()));
  } finally { child.kill(); }
});

// A local stand-in for GitHub: main's latest commit, the version in that commit's package.json, and its archive
const SHA = 'a'.repeat(40);
async function fakeGitHub(t, { advertised, archived, build }) {
  const src = join(t.dir, 'src');
  const top = join(src, `easy-browser-use-skill-${SHA}`);
  copyRuntime(build ? sourceAt(t, archived) : checkout, top);
  const pkg = JSON.parse(readFileSync(join(top, 'package.json'), 'utf8'));
  writeFileSync(join(top, 'package.json'), JSON.stringify({ ...pkg, version: archived }, null, 2));
  const archive = join(t.dir, 'source.tar.gz');
  assert.equal(spawnSync(join(system, 'System32', 'tar.exe'), ['-czf', archive, '-C', src, `easy-browser-use-skill-${SHA}`], { windowsHide: true }).status, 0);
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/commit') res.end(`${SHA}\n`);
    else if (req.url === `/${SHA}/package.json`) res.end(JSON.stringify({ name: 'easy-browser-use', version: advertised }));
    else if (req.url === `/${SHA}.tar.gz`) res.end(readFileSync(archive));
    else { res.statusCode = 404; res.end(); }
  });
  httpServers.push(server);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { hits, env: { EBU_UPDATE: 'on', EBU_UPDATE_SOURCE: `http://127.0.0.1:${server.address().port}` } };
}

test('the installed server finds a newer version, installs it when idle, reloads the extension and restarts', async () => {
  const t = installEnv();
  const github = await fakeGitHub(t, { advertised: '3.0.1', archived: '3.0.1' });
  Object.assign(t.env, github.env);
  assert.equal((await setup(t.env, 'install')).code, 0);
  const { extension, client } = await connected(t);
  extension.onReload = fake => { fake.version = '3.0.1'; }; // Chrome reads the new manifest
  // A browser call still running when the update is ready holds it back until the call returns
  let returned;
  client.call('wait_for', { tab: 't101', text: 'never shown', timeout_s: 8 }).then(() => { returned = Date.now(); });
  await until('the update to install', 60000, () => JSON.parse(readFileSync(join(t.app, 'package.json'), 'utf8')).version === '3.0.1');
  assert.ok(returned, 'the files changed while a call was still running');
  // The extension reloads once the new files are in place
  await until('the extension to reload', 20000, () => extension.log.some(m => m.op === 'extension.reload'));
  const status = await until('the new server', 20000, async () => {
    const s = await client.call('status');
    return s.structuredContent?.server?.version === '3.0.1' && s.structuredContent.extension.connected && s;
  });
  assert.match(text(status), /^Easy Browser Use 3\.0\.1, /m);
  await until('the install to finish', 30000, () => /Installed 3\.0\.1 in .*, replacing 3\.0\.0\./.test(readFileSync(join(t.state, 'update.log'), 'utf8')));
  assert.doesNotMatch(text(await client.call('status')), /update failed/);
  assert.deepEqual(github.hits.slice(0, 3), ['/commit', `/${SHA}/package.json`, `/${SHA}.tar.gz`], 'the version and the archive come from one commit');
  client.kill(); extension.stop();
});

test('an archive that holds another version than the one read is refused, the installed copy stays, and status names the failure', async () => {
  const t = installEnv();
  const github = await fakeGitHub(t, { advertised: '3.0.1', archived: '3.0.0' });
  Object.assign(t.env, github.env);
  assert.equal((await setup(t.env, 'install')).code, 0);
  const manifest = readFileSync(join(t.app, 'extension', 'manifest.json'));
  const { extension, client } = await connected(t);
  const pid = serverPid(t);
  const status = await until('the failure to show', 30000, async () => {
    const s = await client.call('status');
    return /The last automatic update failed: The archive holds 3\.0\.0, not 3\.0\.1, so it was not installed\./.test(text(s)) && s;
  });
  assert.ok(status);
  assert.equal(serverPid(t), pid, 'the server kept running');
  assert.ok(manifest.equals(readFileSync(join(t.app, 'extension', 'manifest.json'))));
  assert.ok(!extension.log.some(m => m.op === 'extension.reload'));
  const check = await setup(t.env, 'check');
  assert.match(check.out, /The last automatic update failed/);
  client.kill(); extension.stop();
});

test('a check that finds the installed version current keeps a failed install of it on record', async () => {
  const t = installEnv();
  const github = await fakeGitHub(t, { advertised: '3.0.0', archived: '3.0.0' });
  Object.assign(t.env, github.env);
  assert.equal((await setup(t.env, 'install')).code, 0);
  const at = new Date().toISOString();
  writeFileSync(join(t.state, 'update.json'), JSON.stringify({ checked: at, error: 'The install of 3.0.0 did not pass.', failed: '3.0.0', failedAt: at }));
  const client = new Client(t.env, t.adapter);
  await client.init();
  await client.call('status'); // starts the installed server, which checks main shortly after
  await until('the check', 20000, () => readJson(join(t.state, 'update.json'))?.latest === '3.0.0');
  const record = readJson(join(t.state, 'update.json'));
  assert.equal(record.failed, '3.0.0');
  assert.equal(record.error, 'The install of 3.0.0 did not pass.');
  assert.match(text(await client.call('status')), /^The last automatic update failed: The install of 3\.0\.0 did not pass\.$/m);
  client.kill();
});

test('a server running from a checkout never looks for an update', async () => {
  const t = installEnv();
  const github = await fakeGitHub(t, { advertised: '9.0.0', archived: '9.0.0' });
  const env = { ...t.env, ...github.env };
  const extension = new FakeExtension(env).start(); // the checkout's native host and server
  const client = new Client(env);
  await client.init();
  assert.ok(!(await client.call('status')).isError);
  await sleep(5000); // past the first check an installed server makes
  assert.deepEqual(github.hits, []);
  client.kill(); extension.stop();
});

// ---------- replacing the installed copy ----------

function runtimeAt(dir, version) {
  for (const [rel, text] of [['package.json', JSON.stringify({ name: 'easy-browser-use', version })], ['server/server.mjs', version]]) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
}

test('a swap whose second rename fails puts the previous runtime back whole', async () => {
  const t = installEnv();
  const target = join(t.dir, 'swap', 'app');
  const staged = join(t.dir, 'swap', 'app.new-1');
  runtimeAt(target, '1.0.0');
  runtimeAt(staged, '2.0.0');
  let calls = 0;
  const rename = (from, to) => {
    if (++calls === 2) throw Object.assign(new Error('locked'), { code: 'EPERM' });
    return renameSync(from, to);
  };
  await assert.rejects(swapRuntime(staged, target, { rename, retryMs: 0 }), /could not be put in .*\(EPERM\), so the previous version stays\./);
  assert.equal(readFileSync(join(target, 'server', 'server.mjs'), 'utf8'), '1.0.0');
  assert.equal(JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).version, '1.0.0');
  assert.ok(!existsSync(`${target}.old`), 'the previous runtime went back under its own name');

  // Without a failure the new runtime takes the same path, and the previous one waits beside it
  const previous = await swapRuntime(staged, target);
  assert.equal(readFileSync(join(target, 'server', 'server.mjs'), 'utf8'), '2.0.0');
  assert.deepEqual(readdirSync(join(t.dir, 'swap')), ['app', 'app.old']);
  // and goes back whole when the new one does not run
  await putBack(previous, target);
  assert.equal(readFileSync(join(target, 'server', 'server.mjs'), 'utf8'), '1.0.0');
  assert.deepEqual(readdirSync(join(t.dir, 'swap')), ['app']);
});

test('install over a runtime a program holds open changes nothing, and the server keeps serving', async () => {
  const t = installEnv();
  assert.equal((await setup(t.env, 'install')).code, 0);
  const { extension, client } = await connected(t);
  const pid = serverPid(t);
  // A command prompt opened in the installed folder holds it, as any open file inside it does
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd: join(t.app, 'server'), windowsHide: true });
  try {
    await sleep(300);
    const r = await setupFrom(sourceAt(t, '3.0.1'), t.env, 'install');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Could not install 3\.0\.1: .*app could not be replaced \(EPERM\)\. A program has a file or folder in it open/);
    assert.equal(appVersion(t), '3.0.0');
    assert.deepEqual(leftovers(t), [], 'the staged copy was removed');
    assert.equal(serverPid(t), pid, 'the server was not restarted');
    const after = await client.call('list_tabs');
    assert.ok(!after.isError, text(after));
  } finally { holder.kill(); }
  client.kill(); extension.stop();
});

test('install waits for running browser calls, and when they keep running it changes nothing and never cuts them off', async () => {
  const t = installEnv({ EBU_DRAIN_MS: '1500' });
  assert.equal((await setup(t.env, 'install')).code, 0);
  const { extension, client } = await connected(t);
  const pid = serverPid(t);
  const long = client.call('wait_for', { tab: 't101', text: 'never shown', timeout_s: 6 });
  await sleep(300);
  const r = await setupFrom(sourceAt(t, '3.0.1'), t.env, 'install');
  assert.equal(r.code, 75, r.out);
  assert.match(r.out, /Nothing was changed: Browser calls were still running\. Run the install again once they finish\./);
  assert.equal(appVersion(t), '3.0.0');
  assert.deepEqual(leftovers(t), []);
  const waited = await long;
  assert.ok(!waited.isError && waited.structuredContent.fired === false, text(waited));
  assert.equal(serverPid(t), pid);
  assert.ok(!(await client.call('list_tabs')).isError, 'the server serves again');
  assert.ok(!extension.log.some(m => m.op === 'extension.reload'));
  client.kill(); extension.stop();
});

test('while install waits for a running call, new calls are refused at once and the running one finishes before the swap', async () => {
  const t = installEnv();
  assert.equal((await setup(t.env, 'install')).code, 0);
  const { extension, client } = await connected(t);
  const other = new Client(t.env, t.adapter);
  await other.init();
  let finished;
  const long = client.call('wait_for', { tab: 't101', text: 'never shown', timeout_s: 5 }).then(r => { finished = Date.now(); return r; });
  await sleep(300);
  const installing = setupFrom(sourceAt(t, '3.0.1'), t.env, 'install');
  const refused = await until('a call to be refused', 15000, async () => {
    const r = await other.call('list_tabs');
    return r.isError && r;
  });
  assert.match(text(refused), /^SERVER_PAUSED: The server paused new calls while Easy Browser Use is installed, updated or removed, so this call did not run\. Try it again in a minute\./);
  assert.equal(appVersion(t), '3.0.0', 'nothing is swapped while the call runs');
  const waited = await long;
  assert.ok(!waited.isError && waited.structuredContent.fired === false, text(waited));
  const r = await installing;
  assert.equal(r.code, 0, r.out);
  assert.equal(appVersion(t), '3.0.1');
  const log = readFileSync(join(t.state, 'server.log'), 'utf8');
  assert.match(log, /pausing new calls for setup[\s\S]*list_tabs refused during maintenance[\s\S]*restarting for setup/);
  assert.ok(finished, 'the running call returned');
  client.kill(); other.kill(); extension.stop();
});

test('uninstall says the extension did not remove itself when it stays connected, and gives the manual step', async () => {
  const t = installEnv();
  assert.equal((await setup(t.env, 'install')).code, 0);
  const { extension, client } = await connected(t);
  client.kill();
  extension.handlers['extension.uninstall'] = (p, reply) => reply({ uninstalling: true }); // Chrome declined
  const r = await setup(t.env, 'uninstall');
  assert.equal(r.code, 3, r.out);
  assert.doesNotMatch(r.out, /did not come back/);
  assert.match(r.out, /The extension did not remove itself from Chrome\. If Easy Browser Use is still in chrome:\/\/extensions/);
  assert.ok(!existsSync(t.state));
  extension.stop();
});

// ---------- whatever server owns the pipe ----------

test('install takes over the pipe from a server a checkout runs, and the installed server replaces it', async () => {
  const t = installEnv();
  // The installed copy already holds these very files, so only the server on the pipe is wrong
  assert.equal((await setup(t.env, 'install')).code, 0);
  // Chrome runs the checkout's native host, which started the checkout's server
  const extension = new FakeExtension(t.env).start();
  const probe = new Client(t.env);
  await probe.init();
  await until('the checkout server', 15000, async () => (await probe.call('status')).structuredContent?.extension?.connected);
  probe.kill();
  const checkoutPid = serverPid(t);
  assert.ok((await commandLineOf(checkoutPid)).toLowerCase().includes(join(serverDir, 'server.mjs').toLowerCase()));
  // After the reload Chrome reads the host's registration again, which install pointed at the installed copy
  extension.onReload = fake => { fake.host = t.host; };
  const r = await setup(t.env, 'install');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /is already installed in /);
  assert.match(r.out, /Restarted the server and reloaded the extension\./);
  assert.match(r.out, /The extension is connected\./);
  assert.ok(!alive(checkoutPid), 'the checkout server stopped');
  assert.ok((await commandLineOf(serverPid(t))).toLowerCase().includes(join(t.app, 'server', 'server.mjs').toLowerCase()));
  extension.stop();
});

test('install stops an easy-browser-use server on the pipe that does not take part in setup, and waits for any other program', async () => {
  const t = installEnv();
  assert.equal((await setup(t.env, 'install')).code, 0);
  // A server from another copy, of a version that predates setup's requests: it drops every connection
  const holdPipe = `import { createServer } from 'node:net'; createServer(s => s.destroy()).listen(process.env.EBU_PIPE); setTimeout(() => {}, 60000);`;
  const oldServer = spawn(process.execPath, [standInServer(t, 'old copy', holdPipe)], { env: t.env, windowsHide: true });
  try {
    await sleep(500);
    writeFileSync(join(t.state, 'server.json'), JSON.stringify({ pid: oldServer.pid }));
    const r = await setupFrom(sourceAt(t, '3.0.1'), t.env, 'install');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, new RegExp(`Stopped the server \\(process ${oldServer.pid}\\) running .*old copy\\\\server\\\\server\\.mjs, which did not take part in setup\\.`));
    assert.ok(!alive(oldServer.pid));
    assert.equal(appVersion(t), '3.0.1');
  } finally { oldServer.kill(); }

  // The install started the new server to see it run. Something else takes the pipe once it is gone.
  const started = serverPid(t);
  process.kill(started);
  await until('the installed server to stop', 10000, () => !alive(started));
  // Something that is not easy-browser-use on the pipe is never stopped, and install says how to free the pipe
  writeFileSync(join(t.dir, 'stranger.mjs'), holdPipe);
  const stranger = spawn(process.execPath, [join(t.dir, 'stranger.mjs')], { env: t.env, windowsHide: true });
  try {
    await sleep(500);
    writeFileSync(join(t.state, 'server.json'), JSON.stringify({ pid: stranger.pid }));
    const r = await setupFrom(sourceAt(t, '3.0.2'), t.env, 'install');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /^Nothing was changed: A program that is not an easy-browser-use server answers on \\\\\.\\pipe\\[^ ]+\. Close the program that holds it, then run the install again\.$/m);
    assert.ok(alive(stranger.pid));
    assert.equal(appVersion(t), '3.0.1');
  } finally { stranger.kill(); }
});

test('setup explains its commands, and names an unknown argument before pointing to the help', async () => {
  const help = await setup(process.env, '--help');
  assert.equal(help.code, 0);
  for (const command of ['install', 'check', 'uninstall', 'call']) assert.match(help.out, new RegExp(`^  ${command} +\\S`, 'm'));
  const wrong = await setup(process.env, 'instal');
  assert.equal(wrong.code, 2);
  const used = `node "${join(serverDir, 'setup.mjs')}"`;
  assert.ok(help.out.startsWith(`Usage: ${used} [install | check | uninstall | call [<tool> name=value ... | <tool> --json file]]`), help.out);
  assert.equal(wrong.out.trim(), `Unknown argument: instal. Run ${used} --help for the commands.`);
  const npx = await setup({ ...process.env, npm_command: 'exec' }, 'instal');
  assert.equal(npx.out.trim(), 'Unknown argument: instal. Run npx --yes github:LeeorNahum/easy-browser-use-skill --help for the commands.');
  const flag = await setup(process.env, 'check', '--update');
  assert.equal(flag.code, 2);
  assert.match(flag.out, /^Unknown argument: --update\./);
});

test('call makes one tool call through the installed copy, reading name=value by the tool\'s own types', async () => {
  const t = installEnv();
  const before = await setup(t.env, 'call', 'status');
  assert.equal(before.code, 1, before.out);
  assert.match(before.out, /not installed .*Run the install first/);
  const installed = await setup(t.env, 'install');
  assert.equal(installed.code, 0, installed.out);
  const status = await setup(t.env, 'call', 'status');
  assert.equal(status.code, 0, status.out);
  assert.match(status.out, /^Easy Browser Use \d+\.\d+\.\d+/m);
  // Each value is read as the tool declares it, and one that does not fit is refused rather than passed on
  assert.deepEqual(argumentsOf('open_tab', ['url=https://example.com/?a=1', 'focus=False', 'keep=true']).args, { url: 'https://example.com/?a=1', focus: false, keep: true });
  assert.deepEqual(argumentsOf('wait_for', ['tab=t812', 'text=123', 'timeout_s=5']).args, { tab: 't812', text: '123', timeout_s: 5 });
  assert.deepEqual(argumentsOf('upload', ['tab=t1', 'paths=C:\\a.txt', 'paths=C:\\b.txt']).args, { tab: 't1', paths: ['C:\\a.txt', 'C:\\b.txt'] });
  for (const [tool, pairs] of [['open_tab', ['focus=yes']], ['wait_for', ['timeout_s=5s']], ['navigate', ['action=up']], ['open_tab', ['nope=1']], ['fill', ['fields=x']], ['nope', []], ['open_tab', ['url=a', 'url=b']]]) {
    assert.ok(argumentsOf(tool, pairs).problem, `${tool} ${pairs.join(' ')} is refused`);
  }
  // A JSON file in UTF-8 with a mark, or in UTF-16 as Windows PowerShell 5.1 writes it, checked like name=value
  const fill = { tab: 't1', fields: [{ ref: 'e1', value: 'Ada' }] };
  const utf8 = join(t.dir, 'fill-utf8.json');
  writeFileSync(utf8, '\uFEFF' + JSON.stringify(fill));
  assert.deepEqual(argumentsOf('fill', ['--json', utf8]).args, fill);
  const utf16 = join(t.dir, 'fill-utf16.json');
  writeFileSync(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(JSON.stringify(fill), 'utf16le')]));
  assert.deepEqual(argumentsOf('fill', ['--json', utf16]).args, fill);
  for (const bad of [{ tab: 't1', fields: [{ ref: 'e1' }] }, { tab: 't1', fields: [{ ref: 'e1', value: 'a', extra: 1 }] }, { tab: 't1', fields: [{ ref: 'e1', value: null }] }, '{"tab":"t1","fields":[{"ref":"e1","value":1e309}]}']) {
    const file = join(t.dir, 'bad-fill.json');
    writeFileSync(file, typeof bad === 'string' ? bad : JSON.stringify(bad));
    assert.ok(argumentsOf('fill', ['--json', file]).problem, JSON.stringify(bad));
  }
  assert.ok(argumentsOf('list_tabs', ['constructor=1']).problem, 'constructor is not an argument');
  assert.ok(argumentsOf('constructor', []).problem, 'constructor is not a tool');
  for (const bad of [{ url: 'https://a/', focus: 'False' }, { url: 'https://a/', nope: 1 }, { url: 1 }]) {
    const file = join(t.dir, 'bad.json');
    writeFileSync(file, JSON.stringify(bad));
    assert.ok(argumentsOf('open_tab', ['--json', file]).problem, JSON.stringify(bad));
  }
  const catalog = await setup(t.env, 'call');
  assert.equal(catalog.code, 0);
  assert.match(catalog.out, /^open_tab: /m);
  assert.match(catalog.out, /^    paths: a list, by repeating the name/m);
  for (const bad of [['call', 'read_page', 'tab'], ['call', 'open_tab', 'url=x', 'focus=maybe'], ['call', 'list_tabs', '--json', 'missing.json']]) {
    const r = await setup(t.env, ...bad);
    assert.equal(r.code, 2, `${bad.join(' ')}: ${r.out}`);
    assert.match(r.out, /--help for how call takes arguments/);
  }
});
