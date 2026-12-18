// Installs, checks and removes easy-browser-use for the current Windows user. The runtime lives in one folder,
// appDir, and Chrome, the native host and each harness are pointed there, so nothing points at a skill folder, a
// checkout or a package cache. A new version is copied beside appDir and checked, and once the server has paused
// and finished its running calls, it takes appDir's place, so appDir always holds one whole version. setup.mjs is
// the command line for this, and an automatic update runs the same install from the downloaded copy.
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { VERSION, appDir, connectServer, ensureStateDir, onJsonLines, pipePath, readJson, repoDir, samePath, sendLine, serverJson, sleep, stateDir } from './common.mjs';
import { chromePath, profileInUse } from './chrome.mjs';
import { compareVersions, recordUpdate, updateFile } from './update.mjs';

const NAME = 'easy-browser-use';
// EBU_HOST_KEY exists for tests, so a test never replaces the real registration
const hostKey = process.env.EBU_HOST_KEY ?? 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\easy_browser_use';
const manifestFile = join(stateDir, 'native-host.json');
const launcherFile = join(stateDir, 'native-host.cmd');
export const adapterPath = join(appDir, 'server', 'adapter.mjs');
const hostScript = join(appDir, 'server', 'native-host.mjs');
const serverScript = join(appDir, 'server', 'server.mjs');
const extensionDir = join(appDir, 'extension');
const codexConfig = () => join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
const APPROVAL = 'default_tools_approval_mode = "approve"';

const system32 = name => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name);
const versionOf = dir => readJson(join(dir, 'package.json'))?.version;

function run(file, args, { timeout = 60000, verbatim = false } = {}) {
  // A neutral working folder, so a harness CLI never treats the caller's folder as its project
  const cwd = existsSync(stateDir) ? stateDir : tmpdir();
  return new Promise(done => execFile(file, args, { windowsHide: true, timeout, cwd, windowsVerbatimArguments: verbatim, maxBuffer: 4 * 1024 * 1024 },
    (error, stdout, stderr) => done({ ok: !error, out: String(stdout ?? ''), err: String(stderr ?? ''), error })));
}

// ---------- the runtime files ----------

// What the installed copy holds: what the server, the native host, the extension and the helper run from
const RUNTIME = ['package.json', 'server', 'extension', 'helper'];
const SKIP = new Set(['server\\test']);
const REQUIRED = ['server\\setup.mjs', 'server\\server.mjs', 'server\\adapter.mjs', 'server\\native-host.mjs', 'extension\\manifest.json', 'extension\\extension-id.txt', 'helper\\launch.json'];

function runtimeFiles(root) {
  const files = [];
  const walk = rel => {
    if (SKIP.has(rel)) return;
    const full = join(root, rel);
    if (statSync(full).isDirectory()) for (const name of readdirSync(full)) walk(join(rel, name));
    else files.push(rel);
  };
  for (const entry of RUNTIME) {
    if (!existsSync(join(root, entry))) throw new Error(`The copy in ${root} is incomplete: ${entry} is missing.`);
    walk(entry);
  }
  for (const file of REQUIRED) if (!files.includes(file)) throw new Error(`The copy in ${root} is incomplete: ${file} is missing.`);
  return files;
}

const sameFile = (a, b) => { try { return readFileSync(a).equals(readFileSync(b)); } catch { return false; } };

// Whether `to` holds exactly the runtime in `from`, file for file
export function sameRuntime(from, to) {
  let theirs;
  try { theirs = runtimeFiles(to); } catch { return false; }
  const ours = runtimeFiles(from);
  return ours.length === theirs.length && ours.every(rel => sameFile(join(from, rel), join(to, rel)));
}

// Copies the runtime of a complete copy into a new folder, and checks that every file arrived whole
export function copyRuntime(from, to) {
  const files = runtimeFiles(from);
  if (existsSync(to)) throw new Error(`${to} already exists.`);
  for (const rel of files) {
    mkdirSync(dirname(join(to, rel)), { recursive: true });
    copyFileSync(join(from, rel), join(to, rel));
  }
  if (!sameRuntime(from, to)) throw new Error(`The copy in ${to} does not match ${from}.`);
}

// A rename in the state folder fails while any program has a file or folder inside open, even for a moment, such as
// Chrome reading the extension or a virus scan of new files, so it is tried again for a while
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY', 'EEXIST']);
async function renameWithin(from, to, ms, rename) {
  for (const end = Date.now() + ms; ;) {
    try { rename(from, to); return; } catch (error) {
      if (!BUSY.has(error.code) || Date.now() >= end) throw error;
      await sleep(200);
    }
  }
}

// Puts the checked copy in `staged` in place of `target` with two renames in one folder, so Chrome's path to the
// extension stays the same and `target` never holds parts of two versions. When the second rename fails, the old
// runtime goes back. Throws with what happened, and what was left where.
export async function swapRuntime(staged, target, { rename = renameSync, retryMs = 5000 } = {}) {
  const old = `${target}.old`;
  const had = existsSync(target);
  if (had) {
    try { await renameWithin(target, old, retryMs, rename); } catch (error) {
      throw new Error(`${target} could not be replaced (${error.code ?? error.message}). A program has a file or folder in it open, such as a window or a command prompt opened there. Close it and install again.`);
    }
  }
  try { await renameWithin(staged, target, retryMs, rename); } catch (error) {
    if (!had) throw new Error(`The new version could not be put in ${target} (${error.code ?? error.message}).`);
    try { await renameWithin(old, target, 30000, rename); } catch (back) {
      throw new Error(`The new version could not be put in ${target} (${error.code ?? error.message}), and the previous version could not be put back (${back.code ?? back.message}). It is in ${old}, and the next install puts it back.`);
    }
    throw new Error(`The new version could not be put in ${target} (${error.code ?? error.message}), so the previous version stays.`);
  }
  if (had) { try { rmSync(old, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} }
}

// What an install that stopped partway left in the state folder: a previous version between the two renames goes
// back in place, and copies that were never put in place are removed
const leftover = /^app\.(old|new-[0-9a-f]+)$/i;
function recoverRuntime() {
  const old = `${appDir}.old`;
  if (existsSync(old) && !existsSync(appDir)) renameSync(old, appDir);
  for (const name of readdirSync(stateDir)) {
    if (leftover.test(name)) { try { rmSync(join(stateDir, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {} }
  }
}

// One install or uninstall at a time for this Windows user, also when no server runs to hold the others off
const lockFile = join(stateDir, 'setup.lock');
function takeLock() {
  ensureStateDir();
  for (let attempt = 0; attempt < 2; attempt++) {
    try { writeFileSync(lockFile, String(process.pid), { flag: 'wx' }); return true; } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(readJson(lockFile));
      if (pid && pid !== process.pid && alive(pid)) return false;
      rmSync(lockFile, { force: true });
    }
  }
  return false;
}
function dropLock() {
  try { if (Number(readJson(lockFile)) === process.pid) rmSync(lockFile, { force: true }); } catch {}
}
const locked = () => `Another install or uninstall is running (process ${readJson(lockFile)}). Run this again once it ends.`;

// ---------- the native host ----------

async function registeredManifest() {
  const { ok, out } = await run(system32('reg.exe'), ['query', hostKey, '/ve']);
  return ok ? /REG_SZ\s+(.+)/.exec(out)?.[1]?.trim() : undefined;
}

const extensionId = () => { try { return readFileSync(join(extensionDir, 'extension-id.txt'), 'utf8').trim() || undefined; } catch { return undefined; } };

async function registerHost() {
  const id = extensionId();
  if (!id) throw new Error(`The extension id is missing from ${join(extensionDir, 'extension-id.txt')}.`);
  ensureStateDir();
  // Chrome starts the host with its own working folder and environment, so every path here is absolute
  writeFileSync(launcherFile, `@echo off\r\n"${process.execPath}" "${hostScript}" %*\r\n`);
  writeFileSync(manifestFile, JSON.stringify({
    name: 'easy_browser_use',
    description: 'Easy Browser Use: connects the extension to the shared easy-browser-use server',
    path: launcherFile,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${id}/`],
  }, null, 2));
  const added = await run(system32('reg.exe'), ['add', hostKey, '/ve', '/t', 'REG_SZ', '/d', manifestFile, '/f']);
  if (!added.ok) throw new Error(`Could not register the native host under ${hostKey}: ${added.err.trim() || added.error?.message}`);
}

// What is wrong with the native host's registration, one line each
async function hostProblems() {
  const registered = await registeredManifest();
  if (!registered) return ['The native host is not registered with Chrome.'];
  if (!samePath(registered, manifestFile)) return [`The native host is registered from ${registered}, not ${manifestFile}.`];
  let manifest, launcher;
  try { manifest = JSON.parse(readFileSync(manifestFile, 'utf8')); launcher = readFileSync(manifest.path, 'utf8'); } catch {
    return [`The native host's files in ${stateDir} are missing or unreadable.`];
  }
  const problems = [];
  if (!launcher.toLowerCase().includes(hostScript.toLowerCase())) problems.push('The native host does not start the installed copy.');
  const id = extensionId();
  if (id && !manifest.allowed_origins?.includes(`chrome-extension://${id}/`)) problems.push('The native host expects a different extension id.');
  return problems;
}

// ---------- Claude Code and Codex ----------

// The harness's command on PATH, as Windows would find it
export function findOnPath(name) {
  const exts = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map(e => e.toLowerCase()).filter(e => ['.com', '.exe', '.bat', '.cmd'].includes(e));
  for (const dir of (process.env.PATH ?? '').split(delimiter).map(d => d.replace(/^"|"$/g, '')).filter(Boolean)) {
    for (const ext of exts) {
      const file = join(dir, name + ext);
      if (existsSync(file)) return file;
    }
  }
  return undefined;
}

// A .cmd or .bat (an npm shim) runs through cmd.exe, which takes the whole line quoted once more
function runCli(file, args) {
  if (!/\.(cmd|bat)$/i.test(file)) return run(file, args);
  const quote = a => (/[\s&|<>^()]/.test(a) ? `"${a}"` : a);
  return run(system32('cmd.exe'), ['/d', '/s', '/c', `"${[file, ...args].map(quote).join(' ')}"`], { verbatim: true });
}

const said = r => (r.err.trim() || r.out.trim() || r.error?.message || '').split(/\r?\n/).filter(Boolean).at(-1) ?? 'no output';

const claude = {
  label: 'Claude Code',
  missing: `Claude Code is not registered to use ${adapterPath}.`,
  async points(cli) {
    const r = await runCli(cli, ['mcp', 'get', NAME]);
    return r.ok && r.out.toLowerCase().includes(adapterPath.toLowerCase());
  },
  async register(cli) {
    await runCli(cli, ['mcp', 'remove', '--scope', 'user', NAME]); // a registration that points elsewhere
    const r = await runCli(cli, ['mcp', 'add', '--scope', 'user', NAME, '--', 'node', adapterPath]);
    if (!r.ok) throw new Error(`claude mcp add failed: ${said(r)}`);
    if (!(await this.points(cli))) throw new Error(`Claude Code still lists another ${NAME} server, from a project or local registration. Check claude mcp get ${NAME}.`);
  },
  async remove(cli) {
    if (!(await runCli(cli, ['mcp', 'get', NAME])).ok) return false;
    const r = await runCli(cli, ['mcp', 'remove', '--scope', 'user', NAME]);
    if (!r.ok) throw new Error(`claude mcp remove failed: ${said(r)}`);
    return true;
  },
};

const codex = {
  label: 'Codex',
  missing: `Codex is not registered to use ${adapterPath} with its tools approved.`,
  async points(cli) {
    const r = await runCli(cli, ['mcp', 'get', NAME, '--json']);
    let server;
    try { server = JSON.parse(r.out); } catch { return false; }
    const args = server?.transport?.args ?? [];
    let config = '';
    try { config = readFileSync(codexConfig(), 'utf8'); } catch {}
    return r.ok && server?.transport?.command === 'node' && args.length === 1 && samePath(args[0], adapterPath) && codexApproved(config);
  },
  async register(cli) {
    // Adding replaces the whole table, so the approval line is written after it
    const r = await runCli(cli, ['mcp', 'add', NAME, '--', 'node', adapterPath]);
    if (!r.ok) throw new Error(`codex mcp add failed: ${said(r)}`);
    const file = codexConfig();
    const text = readFileSync(file, 'utf8');
    const edited = setCodexApproval(text);
    if (edited === undefined) throw new Error(`codex mcp add wrote no [mcp_servers.${NAME}] table to ${file}.`);
    if (edited !== text) {
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, edited);
      renameSync(tmp, file);
    }
  },
  async remove(cli) {
    if (!(await runCli(cli, ['mcp', 'get', NAME, '--json'])).ok) return false;
    const r = await runCli(cli, ['mcp', 'remove', NAME]);
    if (!r.ok) throw new Error(`codex mcp remove failed: ${said(r)}`);
    return true;
  },
};

const HEADER = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*(?:${NAME}|"${NAME}"|'${NAME}')\\s*\\]\\s*(?:#.*)?$`);
const APPROVAL_LINE = /^\s*default_tools_approval_mode\s*=/;

// The lines of the [mcp_servers.easy-browser-use] table, from its header to the next table header
function serverTable(lines) {
  const start = lines.findIndex(l => HEADER.test(l));
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
  return { start, end };
}

// Codex runs this server's tools without asking when its table says so. Sets that one line in the table and leaves
// every other line of the file as it was. Undefined when the file has no such table.
export function setCodexApproval(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const table = serverTable(lines);
  if (!table) return undefined;
  const body = lines.slice(table.start + 1, table.end).filter(l => !APPROVAL_LINE.test(l));
  let last = body.length;
  while (last > 0 && !body[last - 1].trim()) last--;
  body.splice(last, 0, APPROVAL);
  return [...lines.slice(0, table.start + 1), ...body, ...lines.slice(table.end)].join(eol);
}

export function codexApproved(text) {
  const lines = text.split(/\r?\n/);
  const table = serverTable(lines);
  return Boolean(table) && lines.slice(table.start + 1, table.end).some(l => /^\s*default_tools_approval_mode\s*=\s*["']approve["']\s*(#.*)?$/.test(l));
}

const harnesses = [{ ...claude, command: 'claude' }, { ...codex, command: 'codex' }];

// ---------- the running server ----------

// A link to the running server that never starts one. Undefined when no server answers.
async function controlLink() {
  let socket, welcome;
  try { ({ socket, welcome } = await connectServer({ type: 'hello', role: 'control', version: VERSION }, { deadlineMs: 3000, start: false })); } catch { return undefined; }
  socket.on('error', () => {});
  const waiting = new Map();
  let next = 1;
  onJsonLines(socket, message => { if (message.type === 'control-result') { waiting.get(message.id)?.(message); waiting.delete(message.id); } });
  socket.on('close', () => { for (const done of waiting.values()) done({ ok: false, closed: true }); waiting.clear(); });
  return {
    welcome,
    request(op, timeoutMs = 10000, fields = {}) {
      const id = next++;
      return new Promise(resolve => {
        const timer = setTimeout(() => { waiting.delete(id); resolve({ ok: false, timeout: true }); }, timeoutMs);
        waiting.set(id, answer => { clearTimeout(timer); resolve(answer); });
        if (!sendLine(socket, { type: 'control', id, op, ...fields })) { waiting.delete(id); clearTimeout(timer); resolve({ ok: false, closed: true }); }
      });
    },
    close() { socket.destroy(); },
  };
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

async function untilGone(pid, ms) {
  for (const end = Date.now() + ms; pid && alive(pid) && Date.now() < end;) await sleep(100);
  return !pid || !alive(pid);
}

// Whether anything listens on the pipe, without saying hello to it
const pipeHeld = () => new Promise(resolve => {
  const socket = connect(pipePath);
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false));
});

// The command line a process was started with, from Windows itself
export async function commandLineOf(pid) {
  const r = await run(system32('WindowsPowerShell\\v1.0\\powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`], { timeout: 30000 });
  return r.ok ? r.out.trim() : '';
}

// The server.mjs a process runs, when Windows shows it runs one from a copy of easy-browser-use (a checkout, the
// installed copy or any other), since a process id in server.json may by now belong to something else
export async function serverScriptOf(pid) {
  const line = await commandLineOf(pid);
  for (const match of line.matchAll(/"([^"]*\\server\\server\.mjs)"|([^\s"]*\\server\\server\.mjs)/gi)) {
    const script = match[1] ?? match[2];
    if (readJson(join(dirname(dirname(script)), 'package.json'))?.name === NAME) return script;
  }
  return undefined;
}

// How long setup lets running browser calls finish. The longest call an agent can make ends well inside it.
const DRAIN_MS = Number(process.env.EBU_DRAIN_MS ?? 180000);

// Takes the server that owns the pipe out of service for setup. A server that takes part stops admitting tool calls,
// lets the running ones finish and holds there, so { link } comes back holding it. One that does not answer, or does
// not know this step, is stopped once Windows shows it runs an easy-browser-use server.mjs, and { stopped } names
// it. { busy } says why setup has to wait and changes nothing. {} means no server runs.
async function holdServer() {
  const link = await controlLink();
  if (link) {
    const r = await link.request('maintenance', DRAIN_MS + 15000, { waitMs: DRAIN_MS });
    if (r.ok) return { link };
    link.close();
    if (r.busy) return { busy: r.error };
  }
  const pid = link?.welcome?.pid ?? readJson(serverJson)?.pid;
  const script = pid && alive(pid) ? await serverScriptOf(pid) : undefined;
  let stopped;
  if (script) {
    try { process.kill(pid); } catch {}
    if (!(await untilGone(pid, 5000))) return { busy: `The server (process ${pid}) did not stop.` };
    stopped = { pid, script };
  }
  // A process reads as ended a moment before Windows closes its handles, the pipe among them
  let held = await pipeHeld();
  for (const end = Date.now() + (stopped ? 5000 : 0); held && Date.now() < end;) { await sleep(100); held = await pipeHeld(); }
  if (held) return { busy: `A program that is not an easy-browser-use server answers on ${pipePath}.` };
  return stopped ? { stopped } : {};
}

// Lets go of a server held for setup without changing anything, so it serves again
async function release(held) {
  if (!held?.link) return;
  await held.link.request('resume', 5000);
  held.link.close();
}

const stoppedLine = ({ pid, script }) => `Stopped the server (process ${pid}) running ${script}, which did not take part in setup.`;

// The extension as the running server sees it: connected, not connected, or no server running
async function extensionState() {
  const link = await controlLink();
  if (!link) return { server: false };
  const r = await link.request('status');
  link.close();
  return { server: true, app: link.welcome?.app, version: link.welcome?.server, connected: Boolean(r.extension?.connected) };
}

// The server that answers on the pipe within a few seconds, once whoever reconnects has started one
async function serverBack() {
  let state = await extensionState();
  for (const end = Date.now() + 5000; !state.server && Date.now() < end;) { await sleep(500); state = await extensionState(); }
  return state;
}

// ---------- the commands ----------

function loadStep() {
  return `in the everyday Chrome profile, open chrome://extensions, turn on Developer mode, choose Load unpacked and select "${extensionDir}"`;
}

// Restarts a held server: the extension reloads from appDir and the native host starts the new server. Says what
// happened, and whether the extension reloaded.
async function restart(held) {
  const pid = held.link.welcome?.pid;
  const r = await held.link.request('restart', 30000);
  held.link.close();
  await untilGone(pid, 10000);
  if (r.ok) return { reloaded: r.extension === 'reloaded', line: r.extension === 'reloaded' ? 'Restarted the server and reloaded the extension.' : 'Restarted the server.' };
  return { line: 'The server did not answer the restart, so it may still run the previous version until it restarts.' };
}

// Installs the copy in `from` into appDir and registers it. Returns the report, one line each, whether it worked,
// and whether it waited for browser calls and changed nothing (deferred).
export async function install({ from = repoDir, update = false } = {}) {
  if (!takeLock()) return { ok: false, deferred: true, report: [locked()] };
  try { return await installLocked(from, update); } finally { dropLock(); }
}

async function installLocked(from, update) {
  const report = [];
  const failed = [];
  const version = versionOf(from);
  let staged;
  const fail = message => {
    if (staged) { try { rmSync(staged, { recursive: true, force: true }); } catch {} }
    if (update) recordUpdate({ error: message });
    return { ok: false, report: [message] };
  };

  let installed; // the report line once the new files are in place
  let target;
  try {
    recoverRuntime();
    if (readJson(join(from, 'package.json'))?.name !== NAME) throw new Error(`${from} is not a copy of ${NAME}.`);
    const before = versionOf(appDir);
    target = version;
    if (samePath(from, appDir)) report.push(`${NAME} ${version} is installed in ${appDir}.`);
    else if (before && compareVersions(version, before) < 0) { target = before; report.push(`${appDir} already holds ${before}, newer than this copy's ${version}, so it was kept.`); }
    else if (sameRuntime(from, appDir)) report.push(`${NAME} ${version} is already installed in ${appDir}.`);
    else {
      staged = join(stateDir, `app.new-${randomBytes(4).toString('hex')}`);
      copyRuntime(from, staged);
      installed = before ? `Installed ${version} in ${appDir}${before !== version ? `, replacing ${before}` : ''}.` : `Installed ${version} in ${appDir}.`;
    }
  } catch (error) { return fail(`Could not install into ${appDir}: ${error.message}`); }
  const copy = Boolean(installed);
  const isCurrent = state => state.server && samePath(state.app ?? '', appDir) && state.version === target;

  // The server is taken out of service when the files change, and when the one running is not the installed copy at
  // this version, such as a checkout's server
  const running = await extensionState();
  const serverPid = readJson(serverJson)?.pid;
  const stale = running.server ? !isCurrent(running) : Boolean(serverPid && alive(serverPid));
  let held = {};
  if (copy || stale) {
    held = await holdServer();
    if (held.busy) {
      if (staged) { try { rmSync(staged, { recursive: true, force: true }); } catch {} }
      return { ok: false, deferred: true, report: [`Nothing was changed: ${held.busy} Run the install again once they finish.`] };
    }
    if (held.stopped) report.push(stoppedLine(held.stopped));
  }

  if (copy) {
    try { await swapRuntime(staged, appDir); } catch (error) {
      await release(held);
      return fail(`Could not install ${version}: ${error.message}`);
    }
    staged = undefined;
    report.push(installed);
  }

  // Registered before the restart, so the native host Chrome starts after the reload is the installed one
  try { await registerHost(); report.push('Registered the native host with Chrome.'); } catch (error) { failed.push(error.message); }

  let reloaded = false;
  if (held.link) {
    const r = await restart(held);
    reloaded = r.reloaded;
    report.push(r.line);
  }
  if (held.link || held.stopped) {
    // The native host or an agent session starts a server on the freed pipe. One from another copy is stopped once
    // more, and so is the installed one when the extension still runs the previous files.
    let next = await serverBack();
    if (next.server && (!isCurrent(next) || (copy && !reloaded && next.connected))) {
      const again = await holdServer();
      if (again.link) {
        const r = await restart(again);
        reloaded ||= r.reloaded;
        report.push(isCurrent(next) ? r.line : `Stopped a server from ${next.app ?? 'another copy'} that took the pipe. ${r.line}`);
      } else if (again.stopped) report.push(stoppedLine(again.stopped));
      next = await serverBack();
      if (next.server && !isCurrent(next)) failed.push(`A server from ${next.app ?? 'another copy'} keeps taking the pipe. Something registered to that copy starts it: reload Easy Browser Use in chrome://extensions, and restart agent sessions registered to that copy.`);
    }
  }

  for (const harness of harnesses) {
    const cli = findOnPath(harness.command);
    if (!cli) continue;
    try {
      const approval = harness.command === 'codex' ? ' Codex runs this server\'s tools without asking for approval.' : '';
      if (await harness.points(cli)) report.push(`${harness.label} already uses the installed copy.${approval}`);
      else { await harness.register(cli); report.push(`Registered the tools in ${harness.label}.${approval}`); }
    } catch (error) { failed.push(`${harness.label}: ${error.message}`); }
  }

  // After a reload, the extension starts the new server through the native host
  let ext = await extensionState();
  for (const end = Date.now() + 20000; reloaded && !ext.connected && Date.now() < end;) { await sleep(1000); ext = await extensionState(); }
  if (ext.connected) report.push('The extension is connected.');
  else if (profileInUse()) report.push(`The extension is not connected. One step is left for the person at this computer, or an agent that can use the desktop: ${loadStep()}. When Easy Browser Use is already listed there, turn it on and reload it.`);
  else report.push(`Chrome is closed, so the extension could not be checked. If Easy Browser Use is not yet in Chrome, the person at this computer, or an agent that can use the desktop, does one step: ${loadStep()}.`);

  if (update) recordUpdate(failed.length ? { error: `Installed ${version}, but ${failed.join(' ')}` } : { installed: version });
  return { ok: !failed.length, report: [...report, ...failed] };
}

// What is missing, one line each, changing nothing
export async function check() {
  const missing = [];
  const version = versionOf(appDir);
  if (!version) missing.push(`${NAME} is not installed in ${appDir}.`);
  else if (versionOf(repoDir) && !samePath(repoDir, appDir) && compareVersions(versionOf(repoDir), version) > 0) missing.push(`The installed copy is ${version}, older than this copy's ${versionOf(repoDir)}.`);
  missing.push(...await hostProblems());
  if (!(await chromePath())) missing.push('Chrome could not be found.');
  for (const harness of harnesses) {
    const cli = findOnPath(harness.command);
    if (cli && !(await harness.points(cli))) missing.push(harness.missing);
  }
  const ext = await extensionState();
  if (ext.server && ext.app && !samePath(ext.app, appDir)) missing.push(`The running server is from ${ext.app}, not the installed copy.`);
  if (!ext.connected) missing.push(profileInUse() ? 'The extension is not connected to the server.' : 'Chrome is closed, so the extension is not connected.');
  const error = readJson(updateFile)?.error;
  if (error) missing.push(`The last automatic update failed: ${error}`);
  return { ok: !missing.length, version, report: missing.length ? missing : [`${NAME} ${version} is installed, registered and connected.`] };
}

// Stops the server that owns the pipe once its running calls end, having the extension remove itself first. Says
// only what it saw: whether the extension went away after the request, and whether the server process ended.
async function stopForUninstall() {
  const held = await holdServer();
  if (held.busy) return { busy: held.busy };
  if (held.stopped) return { stopped: true, line: stoppedLine(held.stopped) };
  if (!held.link) return {};
  const pid = held.link.welcome?.pid;
  const r = await held.link.request('uninstall', 30000);
  held.link.close();
  const gone = await untilGone(pid, 10000);
  return { stopped: gone, pid, extension: r.extension, line: gone ? 'Stopped the server.' : undefined };
}

// Removes the extension (when it is connected), the server and helper, the registrations, and every file
export async function uninstall() {
  if (!takeLock()) return { ok: false, deferred: true, report: [locked()] };
  // The lock goes with the state folder
  try { return await uninstallLocked(); } finally { dropLock(); }
}

async function uninstallLocked() {
  const report = [];
  const left = [];
  const first = await stopForUninstall();
  if (first.busy) return { ok: false, deferred: true, report: [`Nothing was removed: ${first.busy} Run the uninstall again once they finish.`] };
  if (first.extension === 'gone') report.push('The extension was asked to remove itself from Chrome, and it disconnected and did not come back.');
  if (first.line) report.push(first.line);
  if (first.pid && !first.stopped) left.push(`The server (process ${first.pid}) is still running. End it in Task Manager before deleting ${stateDir}.`);

  if (await registeredManifest()) {
    const r = await run(system32('reg.exe'), ['delete', hostKey, '/f']);
    if (r.ok) report.push('Removed the native host registration.');
    else left.push(`The native host key ${hostKey} could not be removed: ${said(r)}`);
  }
  for (const harness of harnesses) {
    const cli = findOnPath(harness.command);
    if (!cli) continue;
    try { if (await harness.remove(cli)) report.push(`Removed the tools from ${harness.label}.`); } catch (error) { left.push(`${harness.label}: ${error.message}`); }
  }

  // An agent session still open restarts the server on its next call. With the installed copy gone first, no new one
  // can start, and one that started in the meantime is stopped before the state folder goes.
  let error;
  for (let attempt = 0; attempt < 3 && existsSync(stateDir); attempt++) {
    try {
      rmSync(appDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      await stopForUninstall();
      // The helper stops a moment after the server that ran it, so its files may take a few tries
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
      error = undefined;
    } catch (failure) { error = failure; }
  }
  if (error) left.push(`${stateDir} could not be deleted (${error.code ?? error.message}). Delete it once nothing runs from it.`);
  else report.push(`Deleted ${stateDir}.`);

  const ok = !left.length;
  const declined = ['stayed', 'reconnected', 'failed'].includes(first.extension) ? 'The extension did not remove itself from Chrome. ' : '';
  if (first.extension !== 'gone') left.push(`${declined}If Easy Browser Use is still in chrome://extensions of the everyday Chrome profile, the person at this computer removes it there.`);
  return { ok, report: [...report, ...left] };
}
