// Keeps the installed copy as current as the skill's instructions, which come from the main branch on GitHub. The
// server running from the installed copy reads the version in main's package.json at start and every few hours. When
// it is newer, it downloads and unpacks that branch's archive into the state folder, checks it, and once no browser
// call or transfer is running, runs the install from the new copy. That install pauses this server, swaps in the new
// files, has the extension reload and restarts the server. When browser calls start again before it can pause, it
// changes nothing and the update is tried again a little later. A server running from anywhere else, a checkout or a
// test, never updates.
import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { VERSION, installed, readJson, serverEnv, sleep, stateDir, writeJsonAtomic } from './common.mjs';

const REPO = 'LeeorNahum/easy-browser-use-skill';
// EBU_UPDATE_VERSION_URL and EBU_UPDATE_ARCHIVE_URL point tests at a local copy, and EBU_UPDATE=off turns updates off
const versionUrl = process.env.EBU_UPDATE_VERSION_URL ?? `https://raw.githubusercontent.com/${REPO}/main/package.json`;
const archiveUrl = process.env.EBU_UPDATE_ARCHIVE_URL ?? `https://github.com/${REPO}/archive/refs/heads/main.tar.gz`;
const enabled = installed && process.env.EBU_UPDATE !== 'off';
const EVERY_MS = 4 * 3600000;
const RETRY_MS = Number(process.env.EBU_UPDATE_RETRY_MS ?? 10 * 60000);
// The exit code of an install that waited for browser calls and changed nothing
const DEFERRED = 75;
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
export const updateFile = join(stateDir, 'update.json');
const workDir = join(stateDir, 'update');

const parts = v => (/^(\d+)\.(\d+)\.(\d+)/.exec(v ?? '')?.slice(1) ?? [0, 0, 0]).map(Number);
export const compareVersions = (a, b) => { const [x, y] = [parts(a), parts(b)]; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
const newer = (a, b) => compareVersions(a, b) > 0;

// The outcome of the last check or install. A record without an error clears the last one.
export function recordUpdate(fields) {
  try { writeJsonAtomic(updateFile, { checked: new Date().toISOString(), ...fields }); } catch {}
}

let pending; // the version waiting for the server to be idle, or being installed

// What status says about updates: the last failure, and a version that is about to be installed
export function updateStatus() {
  const error = readJson(updateFile)?.error;
  return { ...(error ? { error } : {}), ...(pending ? { pending } : {}) };
}

// Starts the checks. idle says whether no browser call or transfer is running.
export function scheduleUpdates({ log, idle }) {
  if (!enabled) return;
  let running = false;
  const tick = async () => {
    if (running || pending) return;
    running = true;
    try { await check({ log, idle }); } catch (error) {
      pending = undefined;
      log('update failed', error.message);
      recordUpdate({ error: error.message });
    } finally { running = false; }
  };
  setTimeout(tick, 3000).unref();
  setInterval(tick, EVERY_MS).unref();
  retry = () => setTimeout(tick, RETRY_MS).unref();
}

let retry = () => {};

async function check({ log, idle }) {
  let latest;
  try {
    const response = await fetch(versionUrl, { signal: AbortSignal.timeout(30000), cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    latest = (await response.json())?.version;
  } catch (error) { throw new Error(`Could not read the latest version from GitHub (${error.message}).`); }
  if (!newer(latest, VERSION)) { recordUpdate({ latest }); return; }
  log('a newer version is available', latest);
  const source = await download(latest);
  pending = source.version;
  while (!idle()) await sleep(5000);
  log('installing', source.version);
  install(source, log);
}

// Downloads and unpacks the archive, and returns the folder holding the new copy. A copy that is not easy-browser-use,
// is incomplete, or is not newer than the running one is refused.
async function download(latest) {
  rmSync(workDir, { recursive: true, force: true });
  const files = join(workDir, 'files');
  mkdirSync(files, { recursive: true });
  const archive = join(workDir, 'main.tar.gz');
  let bytes;
  try {
    const response = await fetch(archiveUrl, { signal: AbortSignal.timeout(300000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (error) { throw new Error(`Could not download ${latest} (${error.message}).`); }
  if (bytes.length > MAX_ARCHIVE_BYTES) throw new Error(`The archive for ${latest} is over ${MAX_ARCHIVE_BYTES / 1048576} MB, so it was not unpacked.`);
  writeFileSync(archive, bytes);
  // Windows' own tar, not one from another tool on PATH that reads C: as a remote host
  const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  await new Promise((resolve, reject) => execFile(tar, ['-xzf', archive, '-C', files], { windowsHide: true, timeout: 120000 },
    (error, stdout, stderr) => (error ? reject(new Error(`Could not unpack ${latest} (${String(stderr).trim() || error.message}).`)) : resolve())));
  const top = readdirSync(files);
  const root = top.length === 1 ? join(files, top[0]) : files;
  const pkg = readJson(join(root, 'package.json'));
  if (pkg?.name !== 'easy-browser-use' || !existsSync(join(root, 'server', 'setup.mjs'))) throw new Error(`The archive for ${latest} does not hold a copy of easy-browser-use.`);
  if (!newer(pkg.version, VERSION)) throw new Error(`The archive holds ${pkg.version}, which is not newer than ${VERSION}, so it was not installed.`);
  return { root, version: pkg.version };
}

// Runs the new copy's own install, detached, since it restarts this server. Its output goes to update.log. The install
// records its outcome in update.json, and an exit with no record is recorded here.
function install({ root, version }, log) {
  const out = openSync(join(stateDir, 'update.log'), 'a');
  const child = spawn(process.execPath, [join(root, 'server', 'setup.mjs'), 'install', '--update'], {
    cwd: stateDir, detached: true, stdio: ['ignore', out, out], windowsHide: true, env: serverEnv(),
  });
  closeSync(out);
  child.on('error', error => { pending = undefined; recordUpdate({ error: `Could not start the install of ${version} (${error.message}).` }); });
  child.on('exit', code => {
    pending = undefined;
    log('the install of', version, 'exited with', code);
    if (code === DEFERRED) { log('the install of', version, 'waited for browser calls, so it is tried again later'); retry(); return; }
    if (code !== 0 && !readJson(updateFile)?.error) recordUpdate({ error: `The install of ${version} stopped with exit code ${code}. See update.log in ${stateDir}.` });
  });
  child.unref();
}
