#!/usr/bin/env node
// Moves a 3.x copy of easy-browser-use, which runs on Node, to the program this release is. The 3.x updater downloads
// this repository, and runs `node server/setup.mjs install --update` from it. This file downloads the program of the same
// version from the GitHub release, checks it, and has it install itself. Everything this release does otherwise is in the
// program. This file, its test and package.json exist for that move alone, and the release after it removes them.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const windows = process.platform === 'win32';
const system = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform];
const asset = `easy-browser-use-${system}-${process.arch}${windows ? '.exe' : ''}`;
const release = process.env.EBU_RELEASE_SOURCE ?? `https://github.com/LeeorNahum/easy-browser-use-skill/releases/download/v${version}`;

const state = process.env.EBU_STATE_DIR ?? (windows ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'easy-browser-use')
  : process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'easy-browser-use')
  : join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'easy-browser-use'));
const app = join(state, 'app');
const program = join(app, windows ? 'easy-browser-use.exe' : 'easy-browser-use');
const oldServer = join(app, 'server', 'server.mjs');
const oldCopy = join(app, 'server', 'server-3.mjs'); // the same file beside itself, where its imports still resolve
const kept = join(state, 'before-4.0'); // the 3.x files this changes, until the move has passed
// From here on the program can have served, so whose the tabs are is read from its record. This holds that record's checksum as it was
// handed over, since one that has not changed says that 3.x may have served on.
const handedOver = join(kept, 'handed-over');

const args = process.argv.slice(2);
const update = args.includes('--update');
const say = line => console.log(update ? `${new Date().toISOString()} ${line}` : line);
const put = (file, content) => { writeFileSync(`${file}.new`, content); renameSync(`${file}.new`, file); };
const run = (file, list) => spawnSync(file, list, { stdio: 'inherit', windowsHide: true }).status ?? 1;

// The install runs this once 3.x takes no more calls and before it changes anything. Without it nothing is installed.
if (args[0] === 'move-tabs') {
  try { moveTabs(); put(handedOver, tabsNow()); process.exit(0); } catch (error) { console.error(`Which agent works in which tab could not be read: ${error.message}`); process.exit(1); }
}
if (args[0] && args[0] !== 'install') {
  if (existsSync(program)) process.exit(run(program, args));
  say('Easy Browser Use has a new installer. Run this again with install.');
  process.exit(1);
}

async function download(name) {
  const response = await fetch(`${release}/${name}`, { signal: AbortSignal.timeout(300000) });
  if (!response.ok) throw new Error(`${name} could not be downloaded (HTTP ${response.status}).`);
  return Buffer.from(await response.arrayBuffer());
}

// 3.x reads the reason from here and shows it in status
function failed(reason) {
  say(reason);
  if (update) { try { writeFileSync(join(state, 'update.json'), JSON.stringify({ checked: new Date().toISOString(), error: reason, failed: version, failedAt: new Date().toISOString() })); } catch {} }
  process.exit(1);
}

let installer;
try {
  const sums = String(await download('SHA256SUMS'));
  const expected = sums.split('\n').map(line => line.trim().split(/\s+\*?/)).find(([, name]) => name === asset)?.[0];
  if (!expected) throw new Error(`the release has no program for this system (${asset}).`);
  const bytes = await download(asset);
  if (createHash('sha256').update(bytes).digest('hex') !== expected.toLowerCase()) throw new Error(`${asset} does not match its checksum.`);
  const folder = join(state, 'update-program');
  mkdirSync(folder, { recursive: true });
  installer = join(folder, windows ? 'easy-browser-use.exe' : 'easy-browser-use');
  writeFileSync(installer, bytes, { mode: 0o755 });
  if (holds(installer) !== version) throw new Error(`the download holds ${holds(installer) || 'no version'}.`);
} catch (error) { failed(`${version} was not installed: ${error.message}`); }

// A move that stopped partway: one on record as done only has its cleaning left. One that handed over and has this program in place
// goes on from there, with the tabs as they are. Any other starts over from the files it kept, which are under this name only once all
// are there.
const done = () => /^[4-9]/.test(installedVersion());
if (existsSync(kept) && done()) finish();
const goesOn = existsSync(handedOver) && holds(program) === version;
if (existsSync(kept) && !goesOn) restoreFiles();
// A copy that has moved already keeps a file of that name, for sessions that were open
const moving = existsSync(oldServer) && !done();
if (moving && !goesOn) {
  const copying = `${kept}.new`;
  rmSync(copying, { recursive: true, force: true });
  cpSync(oldServer, join(copying, 'server.mjs'));
  cpSync(join(app, 'extension'), join(copying, 'extension'), { recursive: true });
  cpSync(oldServer, oldCopy);
  renameSync(copying, kept);
  // An agent session still open from 3.x starts this file when the server is gone. From here on it starts the program, so
  // no 3.x server comes back and the session keeps working, or the 3.x server while there is no program yet.
  put(oldServer, `import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
const program = ${JSON.stringify(program)};
if (existsSync(program)) spawn(program, ['server'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
else await import('./server-3.mjs');
`);
}
const code = run(installer, ['install', ...(update ? ['--update'] : []), ...(moving && !goesOn ? ['--ready', process.execPath, fileURLToPath(import.meta.url), 'move-tabs'] : [])]);
if (code === 0) {
  finish();
} else if (moving && !(goesOn && code === 75)) {
  restoreFiles();
  // Nothing changed when it only waited for browser calls. Otherwise the 3.x copy installs itself over the program, which
  // takes the server over, has the extension reload and puts the registrations back.
  if (code !== 75) {
    // 3.x looks for a new version seconds after it starts, and tries one that failed again only hours later. Its own install clears a
    // record that holds an error, so that comes after it.
    const now = new Date().toISOString();
    put(join(state, 'update.json'), JSON.stringify({ checked: now, failed: version, failedAt: now }));
    // Out of the way first, since what still holds it, such as an open session, would start its server again
    const aside = join(state, 'update-program', `unused-${process.pid}${windows ? '.exe' : ''}`);
    if (existsSync(program)) renameSync(program, aside);
    if (run(process.execPath, [join(app, 'server', 'setup.mjs'), 'install']) !== 0) failed(`${version} did not pass its install, and the version before it did not pass its own either. update.log in ${state} says why. To install again, follow references/setup.md in the skill.`);
    try { rmSync(aside, { force: true, maxRetries: 20, retryDelay: 250 }); } catch {}
    failed(`${version} did not pass its install, so the version before it is back. update.log in ${state} says why.`);
  }
}
process.exit(code);

// The version a program names, or nothing
function holds(file) {
  return existsSync(file) ? spawnSync(file, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 20000 }).stdout?.trim().split(' ').at(-1) : undefined;
}
function finish() {
  // First what says that the move is done. The 3.x installer reads here what is installed, and installs nothing over a newer version.
  // Agents may still run it until their instructions name the new one.
  put(join(app, 'package.json'), JSON.stringify({ name: 'easy-browser-use', version, type: 'module' }));
  for (const old of [join(state, 'state.json'), oldCopy, join(state, 'helper'), join(state, 'native-host.cmd'), join(app, 'helper'), kept]) rmSync(old, { recursive: true, force: true });
}

function installedVersion() {
  try { return String(JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')).version); } catch { return ''; }
}

// Which agent works in which tab, in the form the program keeps. A tab an agent kept for the user is theirs, and leaves the list.
// 3.x served one Chrome profile and did not know which, so that one is named by its run of Chrome.
function moveTabs() {
  const file = join(state, 'state.json');
  if (!existsSync(file)) return; // no agent has worked here yet
  const old = JSON.parse(readFileSync(file, 'utf8'));
  const each = (from, to) => Object.fromEntries(Object.entries(from ?? {}).map(([id, v]) => [id, to(v)]).filter(([, v]) => v));
  const tabs = {
    profile: { id: '', name: 'Chrome' }, profiles: [], runs: old.browserSession ? { '': old.browserSession } : {}, sessions: old.sessions ?? {},
    owners: each(old.owners, o => o.kept ? null : { profile: '', session: o.session, opened: o.opened, ...(o.used ? { used: o.used } : {}) }),
    watches: each(old.watches, w => ({ profile: '', session: w.session, tab: w.tab, fired: Boolean(w.fired) })),
  };
  put(join(state, 'tabs.json'), JSON.stringify(tabs));
}
function tabsNow() {
  const file = join(state, 'tabs.json');
  return existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : 'none';
}
// The same back in 3.x's form, when the program does not stay. A tab given to the user meanwhile is theirs. When the program has added
// nothing, 3.x's own record is the newer one.
function tabsBack() {
  if (readFileSync(handedOver, 'utf8') === tabsNow()) return;
  const now = JSON.parse(readFileSync(join(state, 'tabs.json'), 'utf8'));
  const at = now.profile?.id ?? '';
  const owners = Object.fromEntries(Object.entries(now.owners ?? {}).filter(([, o]) => o.profile === at && !o.shown)
    .map(([tab, o]) => [tab, { session: o.session, opened: o.opened, ...(o.used ? { used: o.used } : {}) }]));
  put(join(state, 'state.json'), JSON.stringify({ browserSession: now.runs?.[at], owners, watches: {}, sessions: now.sessions ?? {} }));
}

function restoreFiles() {
  if (existsSync(handedOver) && existsSync(join(state, 'tabs.json'))) tabsBack();
  rmSync(join(state, 'tabs.json'), { force: true });
  cpSync(join(kept, 'server.mjs'), oldServer);
  rmSync(oldCopy, { force: true });
  if (existsSync(join(kept, 'extension'))) {
    rmSync(join(app, 'extension'), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    renameSync(join(kept, 'extension'), join(app, 'extension'));
  }
  rmSync(kept, { recursive: true, force: true });
}
