#!/usr/bin/env node
// Sets up easy-browser-use on this computer for the current Windows user: writes the native messaging host's
// launcher and manifest into the state folder and registers it with Chrome under HKCU. Run it once, and again after
// the skill moves. It says in one line what is still missing, and prints the line each harness registers.
//   node server/setup.mjs            set up, then check
//   node server/setup.mjs --check    check only, changing nothing
//   node server/setup.mjs --remove   remove the registration and the files it wrote
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureStateDir, repoDir, serverDir, stateDir } from './common.mjs';
import { chromePath } from './chrome.mjs';

const HOST = 'easy_browser_use';
const KEY = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST}`;
const manifestFile = join(stateDir, 'native-host.json');
const launcherFile = join(stateDir, 'native-host.cmd');
const reg = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
const run = args => new Promise(done => execFile(reg, args, { windowsHide: true }, (error, stdout) => done({ ok: !error, out: String(stdout ?? '') })));

const mode = process.argv.includes('--remove') ? 'remove' : process.argv.includes('--check') ? 'check' : 'setup';

function extensionId() {
  const file = process.env.EBU_EXTENSION_ID_FILE ?? join(repoDir, 'extension', 'extension-id.txt');
  try { return readFileSync(file, 'utf8').trim() || undefined; } catch { return undefined; }
}

async function registeredPath() {
  const { ok, out } = await run(['query', KEY, '/ve']);
  return ok ? /REG_SZ\s+(.+)/.exec(out)?.[1]?.trim() : undefined;
}

if (process.platform !== 'win32') {
  console.log('Easy Browser Use needs Windows. Run setup on the Windows computer that runs Chrome.');
  process.exit(1);
}

if (mode === 'remove') {
  await run(['delete', KEY, '/f']);
  for (const file of [manifestFile, launcherFile]) { try { unlinkSync(file); } catch {} }
  if (await registeredPath()) {
    console.log(`The native host is still registered. Check write access to ${KEY} and run node server/setup.mjs --remove again.`);
    process.exit(1);
  }
  console.log('The native host is no longer registered.');
  process.exit(0);
}

const id = extensionId();
if (mode === 'setup') {
  if (!id) {
    console.log('The extension id is missing. Restore extension/extension-id.txt from this version of the skill and run setup again.');
    process.exit(1);
  }
  ensureStateDir();
  // Chrome starts the host with its own working folder and environment, so every path here is absolute
  writeFileSync(launcherFile, `@echo off\r\n"${process.execPath}" "${join(serverDir, 'native-host.mjs')}" %*\r\n`);
  writeFileSync(manifestFile, JSON.stringify({
    name: HOST,
    description: 'Easy Browser Use: connects the extension to the shared easy-browser-use server',
    path: launcherFile,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${id}/`],
  }, null, 2));
  const added = await run(['add', KEY, '/ve', '/t', 'REG_SZ', '/d', manifestFile, '/f']);
  if (!added.ok) { console.log(`Could not register the native host. Check write access to ${KEY} and run setup again.`); process.exit(1); }
}

// Check
const missing = [];
if (!(await chromePath())) missing.push('Chrome could not be found. Check the Windows installation of Chrome and rerun setup.');
const registered = await registeredPath();
if (!registered) missing.push('The native host is not registered. Run node server/setup.mjs.');
else if (!existsSync(registered)) missing.push(`The native host manifest at ${registered} is missing. Run node server/setup.mjs.`);
else {
  // A manifest or launcher that cannot be read is a stale registration, reported in one line like the rest
  let manifest, script;
  try { manifest = JSON.parse(readFileSync(registered, 'utf8')); script = readFileSync(manifest.path, 'utf8'); } catch {
    missing.push(`The native host registration at ${registered} is stale or unreadable. Run node server/setup.mjs.`);
  }
  if (script !== undefined) {
    if (!script.includes(join(serverDir, 'native-host.mjs'))) missing.push('The native host points at another copy of the skill. Run node server/setup.mjs from this copy.');
    if (id && !manifest.allowed_origins?.includes(`chrome-extension://${id}/`)) missing.push('The native host expects a different extension id. Run node server/setup.mjs.');
  }
}
if (!id) missing.push('The extension id is missing. Restore extension/extension-id.txt from this version of the skill and rerun setup.');

const adapter = join(serverDir, 'adapter.mjs');
// The registration lines only once nothing is missing, so nobody registers a tool that cannot work yet
if (missing.length) { console.log(missing.join(' ')); process.exit(1); }
console.log('Native host registered. In the everyday Chrome profile, check chrome://extensions for Easy Browser Use.');
console.log(`If missing, turn on Developer mode and use Load unpacked to select "${join(repoDir, 'extension')}".`);
console.log('Run the command for each harness you use.');
console.log(`  claude mcp add --scope user easy-browser-use -- node "${adapter}"`);
console.log(`  codex mcp add easy-browser-use -- node "${adapter}"`);
console.log('For Codex, add this line under [mcp_servers.easy-browser-use] in config.toml so codex exec can run actions without a prompt.');
console.log('  default_tools_approval_mode = "approve"');
console.log('Reload the tools or start a new session. Run status, then list_tabs to check the profile.');
process.exit(0);
