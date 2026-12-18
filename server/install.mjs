// Installs, checks and removes easy-browser-use for the current Windows user. The runtime lives in one folder,
// appDir, and Chrome, the native host and each harness are pointed there, so nothing points at a skill folder, a
// checkout or a package cache. A new version is copied beside appDir and checked, and once the server has paused
// and finished its running calls, it takes appDir's place, so appDir always holds one whole version. The previous
// version waits beside it until every step of the install has passed, the new server runs and the extension is back
// on the new files, and goes back in place when any of that fails, or at the next install when this one was stopped
// before it finished. setup.mjs is the command line for this, and an automatic update runs the same install from the
// downloaded copy.
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { VERSION, appDir, connectServer, ensureStateDir, extensionBuild, onJsonLines, pipePath, readJson, repoDir, samePath, sendLine, serverJson, sleep, startServer, stateDir, writeJsonAtomic } from './common.mjs';
import { extensionElsewhere } from './messages.mjs';
import { chromePath, profileInUse } from './chrome.mjs';
import { compareVersions, recordFailure, recordUpdate, updateFile } from './update.mjs';

const NAME = 'easy-browser-use';
// EBU_HOST_KEY exists for tests, so a test never replaces the real registration
const hostKey = process.env.EBU_HOST_KEY ?? 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\easy_browser_use';
const manifestFile = join(stateDir, 'native-host.json');
const launcherFile = join(stateDir, 'native-host.cmd');
export const adapterPath = join(appDir, 'server', 'adapter.mjs');
const hostScript = join(appDir, 'server', 'native-host.mjs');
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
// extension stays the same and `target` never holds parts of two versions. Returns where the previous runtime waits,
// `target`.old, until the new one is known to run. When the second rename fails, the old runtime goes back. Throws
// with what happened, and what was left where.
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
  return had ? old : undefined;
}

// Puts the previous runtime back in place of a new one that did not run. The new one is left beside it under a name
// the next install removes.
export async function putBack(previous, target, { rename = renameSync, retryMs = 5000 } = {}) {
  const failed = `${target}.new-${randomBytes(4).toString('hex')}`;
  await renameWithin(target, failed, retryMs, rename);
  try { await renameWithin(previous, target, 30000, rename); } catch (error) {
    await renameWithin(failed, target, 30000, rename);
    throw error;
  }
  try { rmSync(failed, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}

// While a new version is in appDir and the previous one waits beside it, this record says so: { from, to }. It goes
// once the new version has passed every step or the previous one is back.
const activationFile = join(stateDir, 'activation.json');
const dropActivation = () => { try { unlinkSync(activationFile); } catch {} };

// What an install that stopped partway left in the state folder. A previous version between the two renames goes back
// in place. One still waiting beside a new version that never passed, as the activation record shows, is returned
// as { from, to, previous }, for the install to put back before anything else. Copies never put in place are removed.
const leftover = /^app\.(old|removed|new-[0-9a-f]+)$/i;
function recoverRuntime() {
  const old = `${appDir}.old`;
  if (existsSync(old) && !existsSync(appDir)) renameSync(old, appDir);
  const record = readJson(activationFile);
  const unfinished = record && existsSync(old) ? { ...record, previous: old } : undefined;
  if (!unfinished) dropActivation();
  for (const name of readdirSync(stateDir)) {
    if (unfinished && name.toLowerCase() === 'app.old') continue;
    if (leftover.test(name)) { try { rmSync(join(stateDir, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {} }
  }
  return unfinished;
}

// One install or uninstall at a time for this Windows user, also when no server runs to hold the others off. Only one
// process can listen on a named pipe, and Windows closes it when that process ends, however it ends, so a setup that
// dies never leaves the lock behind. Resolves with the lock to close, or undefined when another setup holds it.
const lockPipe = `${pipePath}-setup`;
function takeLock() {
  return new Promise((resolve, reject) => {
    const lock = createServer(socket => socket.destroy());
    lock.once('error', error => (error.code === 'EADDRINUSE' ? resolve(undefined) : reject(error)));
    lock.listen(lockPipe, () => { lock.unref(); resolve(lock); });
  });
}
const locked = 'Another install or uninstall is running. Run this again once it ends.';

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

// The words of a Windows command line, as a program started by Node or a shell receives them
export const commandWords = line => [...line.matchAll(/"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2]);

// The server.mjs a process runs, when Windows shows that Node runs it as its script from a copy of easy-browser-use (a
// checkout, the installed copy or any other), since a process id in server.json may by now belong to something else.
// A process that only takes such a path as an argument is never taken for the server.
export async function serverScriptOf(pid) {
  const [exe, script] = commandWords(await commandLineOf(pid));
  if (!exe || !script || !/^node(\.exe)?$/i.test(basename(exe)) || !/\\server\\server\.mjs$/i.test(script)) return undefined;
  return readJson(join(dirname(dirname(script)), 'package.json'))?.name === NAME ? script : undefined;
}

// How long setup lets running browser calls finish. The longest call an agent can make ends well inside it.
const DRAIN_MS = Number(process.env.EBU_DRAIN_MS ?? 180000);

// Takes the server that owns the pipe out of service for setup. A server that takes part stops admitting tool calls,
// lets the running ones finish and holds there, so { link } comes back holding it. One that does not answer, or does
// not know this step, is stopped once Windows shows it runs an easy-browser-use server.mjs, and { stopped } names
// it. {} means no server runs. Nothing changes when setup cannot go on: { wait } names work that ends by itself, with
// { until } saying when, and { blocked } something that does not, with { next } giving the step for a person.
async function holdServer() {
  const link = await controlLink();
  if (link) {
    const r = await link.request('maintenance', DRAIN_MS + 15000, { waitMs: DRAIN_MS });
    if (r.ok) return { link };
    link.close();
    if (r.busy) return { wait: r.error, until: r.waitFor === 'calls' ? 'they finish' : 'it ends' };
  }
  const pid = link?.welcome?.pid ?? readJson(serverJson)?.pid;
  const script = pid && alive(pid) ? await serverScriptOf(pid) : undefined;
  let stopped;
  if (script) {
    try { process.kill(pid); } catch {}
    if (!(await untilGone(pid, 5000))) return { blocked: `The server (process ${pid}) did not stop.`, next: verb => `End it in Task Manager, then run the ${verb} again.` };
    stopped = { pid, script };
  }
  // A process reads as ended a moment before Windows closes its handles, the pipe among them
  let held = await pipeHeld();
  for (const end = Date.now() + (stopped ? 5000 : 0); held && Date.now() < end;) { await sleep(100); held = await pipeHeld(); }
  if (held) return { blocked: `A program that is not an easy-browser-use server answers on ${pipePath}.`, next: verb => `Close the program that holds it, then run the ${verb} again.` };
  return stopped ? { stopped } : {};
}

// Says why setup changed nothing, when holdServer could not take the server
const refusal = (held, verb, changed) => (held.wait
  ? `${changed}: ${held.wait} Run the ${verb} again once ${held.until}.`
  : `${changed}: ${held.blocked} ${held.next(verb)}`);

// Lets go of a server held for setup without changing anything, so it serves again
async function release(held) {
  if (!held?.link) return;
  await held.link.request('resume', 5000);
  held.link.close();
}

const stoppedLine = ({ pid, script }) => `Stopped the server (process ${pid}) running ${script}, which did not take part in setup.`;

// The extension as the running server sees it: connected and on which build, not connected, or no server running
async function extensionState() {
  const link = await controlLink();
  if (!link) return { server: false };
  const r = await link.request('status');
  link.close();
  return { server: true, app: link.welcome?.app, version: link.welcome?.server, connected: Boolean(r.extension?.connected), build: r.extension?.build };
}

// The server that answers on the pipe within a while, once whoever reconnects has started one
async function serverBack(ms = 5000) {
  let state = await extensionState();
  for (const end = Date.now() + ms; !state.server && Date.now() < end;) { await sleep(500); state = await extensionState(); }
  return state;
}

// ---------- the commands ----------

function loadStep() {
  return `in the everyday Chrome profile, type chrome://extensions into the address bar (Chrome does not open it from the command line), turn on Developer mode, choose Load unpacked and select "${extensionDir}"`;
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

// How long a reloaded extension gets to connect to the new server
const RECONNECT_MS = Number(process.env.EBU_RECONNECT_MS ?? 20000);

// Installs the copy in `from` into appDir and registers it. Returns the report, one line each, whether it worked,
// and whether it waited for work to end and changed nothing (deferred).
export async function install({ from = repoDir, update = false } = {}) {
  let lock;
  try { lock = await takeLock(); } catch (error) { return { ok: false, report: [`Could not start the install: ${error.message}`] }; }
  if (!lock) return { ok: false, deferred: true, report: [locked] };
  try { return await installLocked(from, update); } finally { lock.close(); }
}

async function installLocked(from, update) {
  const report = [];
  const failed = [];
  const version = versionOf(from);
  let staged;
  const dropStaged = () => { if (staged) { try { rmSync(staged, { recursive: true, force: true }); } catch {} } staged = undefined; };
  const fail = message => {
    dropStaged();
    if (update) recordFailure(message, version);
    return { ok: false, report: [message] };
  };

  // A new version an earlier install left in appDir without seeing it pass goes back first, so the previous version
  // is never discarded for one that may not run
  let unfinished;
  try { ensureStateDir(); unfinished = recoverRuntime(); } catch (error) { return fail(`Could not install into ${appDir}: ${error.message}`); }
  if (unfinished) {
    const back = await rollBack(unfinished.previous, { version: unfinished.from, expect: expectedBack(await extensionState()) });
    const lines = [`An earlier install of ${unfinished.to} stopped before it finished.`, back.line];
    if (!back.restored) {
      if (update && !back.deferred) recordFailure(lines.join(' '), version);
      return { ok: false, deferred: back.deferred, report: lines };
    }
    report.push(...lines);
  }

  let installed; // the report line once the new files run
  let target;
  let before;
  try {
    if (readJson(join(from, 'package.json'))?.name !== NAME) throw new Error(`${from} is not a copy of ${NAME}.`);
    before = versionOf(appDir);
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
    if (held.wait || held.blocked) {
      dropStaged();
      const message = refusal(held, 'install', 'Nothing was changed');
      if (update && held.blocked) recordFailure(message, version);
      return { ok: false, deferred: Boolean(held.wait), report: [...report, message] };
    }
    if (held.stopped) report.push(stoppedLine(held.stopped));
  }

  let previous; // the version that was installed, kept beside appDir until the new one has passed every step
  // What the extension has to come back to if the previous version goes back
  const expectBack = expectedBack(running);
  if (copy) {
    if (before) writeJsonAtomic(activationFile, { from: before, to: version });
    try { previous = await swapRuntime(staged, appDir); } catch (error) {
      if (!existsSync(`${appDir}.old`)) dropActivation();
      await release(held);
      return fail(`Could not install ${version}: ${error.message}`);
    }
    staged = undefined;
    // A folder with no version in it is nothing to go back to
    if (previous && !before) { try { rmSync(previous, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} previous = undefined; }
  }

  // Registered before the restart, so the native host Chrome starts after the reload is the installed one
  try { await registerHost(); report.push('Registered the native host with Chrome.'); } catch (error) { failed.push(error.message); }

  const build = extensionBuild(appDir);
  let reloaded = false;
  if (held.link) {
    const r = await restart(held);
    reloaded = r.reloaded;
    report.push(r.line);
  }
  if (held.link || held.stopped || previous) {
    // The native host or an agent session starts a server on the freed pipe. When nobody does after an update, setup
    // starts the installed one, so the new version is seen running before the previous one goes.
    let next = await serverBack();
    if (!next.server && previous) {
      startServer(() => {}, join(appDir, 'server', 'server.mjs'));
      next = await serverBack(10000);
    }
    // One from another copy is stopped once more, and so is the installed one when the extension still runs other
    // files than the new ones
    if (next.server && (!isCurrent(next) || (copy && !reloaded && next.connected && next.build !== build))) {
      const again = await holdServer();
      if (again.link) {
        const r = await restart(again);
        reloaded ||= r.reloaded;
        report.push(isCurrent(next) ? r.line : `Stopped a server from ${next.app ?? 'another copy'} that took the pipe. ${r.line}`);
      } else if (again.stopped) report.push(stoppedLine(again.stopped));
      next = await serverBack();
      if (next.server && !isCurrent(next) && !previous) failed.push(`A server from ${next.app ?? 'another copy'} keeps taking the pipe. Something registered to that copy starts it: reload Easy Browser Use in chrome://extensions, and restart agent sessions registered to that copy.`);
    }
  }

  // After a reload, the extension starts the new server through the native host. It has to come back on the
  // installed files when it was connected before.
  const expectExtension = reloaded || running.connected;
  let ext = await extensionState();
  for (const end = Date.now() + RECONNECT_MS; expectExtension && !(ext.connected && ext.build === build) && Date.now() < end;) { await sleep(1000); ext = await extensionState(); }
  // Files that still differ come from another folder, unless the extension may still run the previous files from
  // appDir because Chrome did not reload it
  const differs = ext.connected && ext.build !== build;
  const elsewhere = differs && (reloaded || !copy || !before) ? extensionElsewhere({ running: ext.build, installed: build, folder: extensionDir }) : undefined;
  const stillOld = differs && !elsewhere;

  // The new version counts as installed only once its server runs from appDir and the extension is back on its files
  const why = !previous ? undefined
    : !ext.server ? 'no server started from it'
    : !isCurrent(ext) ? `the server that answers runs ${ext.version ?? 'another version'} from ${ext.app ?? 'another copy'}`
    : elsewhere ? 'Chrome did not run its extension'
    : stillOld ? 'Chrome did not reload the extension'
    : expectExtension && !ext.connected ? `the extension did not connect within ${Math.round(RECONNECT_MS / 1000)} s`
    : undefined;

  if (!why) {
    for (const harness of harnesses) {
      const cli = findOnPath(harness.command);
      if (!cli) continue;
      try {
        const approval = harness.command === 'codex' ? ' Codex runs this server\'s tools without asking for approval.' : '';
        if (await harness.points(cli)) report.push(`${harness.label} already uses the installed copy.${approval}`);
        else { await harness.register(cli); report.push(`Registered the tools in ${harness.label}.${approval}`); }
      } catch (error) { failed.push(`${harness.label}: ${error.message}`); }
    }
  }

  // Any step that failed after the swap puts the previous version back
  if (previous && (why || failed.length)) {
    const back = await rollBack(previous, { version: before, expect: expectBack });
    const lines = [`${version} was put in ${appDir}, but ${why ?? 'a later step failed'}.`, ...(elsewhere ? [elsewhere] : []), ...failed, back.line];
    if (stillOld && !back.restored) lines.push('Reload Easy Browser Use at chrome://extensions of the everyday Chrome profile, then run the install again.');
    if (update) recordFailure(lines.join(' '), version);
    return { ok: false, report: [...report, ...lines] };
  }
  if (previous) {
    dropActivation();
    try { rmSync(previous, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
  if (copy) report.push(installed);

  if (elsewhere) failed.push(elsewhere);
  else if (ext.connected) report.push('The extension is connected.');
  else if (profileInUse()) report.push(`The extension is not connected. One step is left for the person at this computer, or an agent that can use the desktop: ${loadStep()}. When Easy Browser Use is already listed there, turn it on and reload it.`);
  else report.push(`Chrome is closed, so the extension could not be checked. If Easy Browser Use is not yet in Chrome, the person at this computer, or an agent that can use the desktop, does one step: ${loadStep()}.`);

  // Only an install that passed clears a failed one on record, an automatic one or one run by hand that saw the
  // extension on the installed files
  if (update) {
    if (failed.length) recordFailure(`Installed ${version}, but ${failed.join(' ')}`, version);
    else recordUpdate({ installed: version });
  } else if (!failed.length && ext.connected && ext.build === build && readJson(updateFile)?.error) recordUpdate({ installed: target });
  return { ok: !failed.length, report: [...report, ...failed] };
}

// What the extension has to come back to once the previous version is in appDir again: connected on the files there
// when it ran the files appDir held, connected when it ran files from another folder, or nothing when it was not
// connected. installedBuild is the build in appDir when the state was seen.
function expectedBack(state, installedBuild = extensionBuild(appDir)) {
  if (!state.connected) return undefined;
  return state.build === installedBuild ? 'installed' : 'connected';
}

// Puts the previous runtime back in place of a new one that did not pass: the server that now holds the pipe is
// paused, the files and the native host go back, the restart has the extension reload them, and the previous version
// is then looked for running. expect says what the extension has to come back to. Returns whether the files went
// back (restored), whether it waited for work that ends by itself (deferred), and the line that says how it ended.
async function rollBack(previous, { version, expect }) {
  const kept = `It waits in ${previous}, and the next install puts it back.`;
  const held = await holdServer();
  if (held.wait) return { deferred: true, line: `${version} could not be put back yet: ${held.wait} ${kept} Run the install again once ${held.until}.` };
  if (held.blocked) return { line: `${version} could not be put back: ${held.blocked} ${kept} ${held.next('install')}` };
  try { await putBack(previous, appDir); } catch (error) {
    await release(held);
    return { line: `${version} could not be put back (${error.code ?? error.message}). ${kept} Close what has files in ${appDir} open, then run the install again.` };
  }
  dropActivation();
  const problems = [];
  try { await registerHost(); } catch (error) { problems.push(error.message); }
  if (held.link) await restart(held);
  const build = extensionBuild(appDir);
  let state = await serverBack();
  if (!state.server) {
    startServer(() => {}, join(appDir, 'server', 'server.mjs'));
    state = await serverBack(10000);
  }
  const back = s => s.connected && (expect !== 'installed' || s.build === build);
  for (const end = Date.now() + RECONNECT_MS; expect && state.server && !back(state) && Date.now() < end;) { await sleep(1000); state = await extensionState(); }
  const why = !state.server ? 'no server started from it'
    : !(samePath(state.app ?? '', appDir) && state.version === version) ? `the server that answers runs ${state.version ?? 'another version'} from ${state.app ?? 'another copy'}`
    : expect && !state.connected ? `the extension did not connect within ${Math.round(RECONNECT_MS / 1000)} s`
    : expect && !back(state) ? `the extension runs build ${state.build ?? '(none reported)'}, not ${build}`
    : undefined;
  return { restored: true, line: [why ? `${version} is back in ${appDir}, but ${why}.` : `${version} is back in its place.`, ...problems].join(' ') };
}

// What is missing, one line each, changing nothing. installCommand is how the person runs the install.
export async function check({ installCommand = 'the install' } = {}) {
  const version = versionOf(appDir);
  if (!version) return { ok: false, report: [`${NAME} is not installed in ${appDir}. To install it, run ${installCommand}.`] };
  const missing = [];
  if (versionOf(repoDir) && !samePath(repoDir, appDir) && compareVersions(versionOf(repoDir), version) > 0) missing.push(`The installed copy is ${version}, older than this copy's ${versionOf(repoDir)}.`);
  missing.push(...await hostProblems());
  if (!(await chromePath())) missing.push('Chrome could not be found.');
  for (const harness of harnesses) {
    const cli = findOnPath(harness.command);
    if (cli && !(await harness.points(cli))) missing.push(harness.missing);
  }
  const ext = await extensionState();
  if (ext.server && ext.app && !samePath(ext.app, appDir)) missing.push(`The running server is from ${ext.app}, not the installed copy.`);
  const build = extensionBuild(appDir);
  if (!ext.connected) missing.push(profileInUse() ? 'The extension is not connected to the server.' : 'Chrome is closed, so the extension is not connected.');
  else if (ext.build !== build) missing.push(extensionElsewhere({ running: ext.build, installed: build, folder: extensionDir }));
  const error = readJson(updateFile)?.error;
  if (error) missing.push(`The last automatic update failed: ${error}`);
  return { ok: !missing.length, version, report: missing.length ? missing : [`${NAME} ${version} is installed, registered and connected.`] };
}

// Stops the server that owns the pipe once its running calls end, having the extension remove itself first. Says
// only what it saw: whether the extension went away after the request, and whether the server process ended.
async function stopForUninstall() {
  const held = await holdServer();
  if (held.wait || held.blocked) return held;
  if (held.stopped) return { line: stoppedLine(held.stopped) };
  if (!held.link) return {};
  const pid = held.link.welcome?.pid;
  const r = await held.link.request('uninstall', 30000);
  held.link.close();
  if (!(await untilGone(pid, 10000))) return { extension: r.extension, blocked: `The server (process ${pid}) did not stop.`, next: verb => `End it in Task Manager, then run the ${verb} again.` };
  return { extension: r.extension, line: 'Stopped the server.' };
}

// Removes the extension (when it is connected), the server and helper, the registrations, and every file. Stops
// before deleting anything while a server still runs.
export async function uninstall() {
  let lock;
  try { lock = await takeLock(); } catch (error) { return { ok: false, report: [`Could not start the uninstall: ${error.message}`] }; }
  if (!lock) return { ok: false, deferred: true, report: [locked] };
  try { return await uninstallLocked(); } finally { lock.close(); }
}

async function uninstallLocked() {
  const report = [];
  const first = await stopForUninstall();
  const gone = first.extension === 'gone';
  if (gone) report.push('The extension was asked to remove itself from Chrome, and it disconnected and did not come back.');
  if (first.wait) return { ok: false, deferred: true, report: [refusal(first, 'uninstall', 'Nothing was removed')] };
  if (first.blocked) return { ok: false, report: [...report, refusal(first, 'uninstall', first.extension ? 'Nothing else was removed' : 'Nothing was removed')] };
  if (first.line) report.push(first.line);

  const left = [];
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

  // An agent session still open starts the server again on its next call. Once appDir is moved aside no server can
  // start from it, and one that started before is stopped, the same checked way, before any file goes. The pipe is
  // checked again after the delete for a server that started while it ran.
  const filesLeft = await removeFiles(report);
  if (filesLeft) left.push(filesLeft);
  else report.push(`Deleted ${stateDir}.`);

  const declined = ['stayed', 'reconnected', 'failed'].includes(first.extension) ? 'The extension did not remove itself from Chrome. ' : '';
  const extensionLeft = !gone;
  if (extensionLeft) left.push(`${declined}If Easy Browser Use is still in chrome://extensions of the everyday Chrome profile, the person at this computer removes it there.`);
  return { ok: !left.length, extensionLeft: extensionLeft && left.length === 1, report: [...report, ...left] };
}

// Deletes the state folder with no server running from it. Returns what is left, if anything.
async function removeFiles(report) {
  const aside = join(stateDir, 'app.removed');
  if (existsSync(appDir)) {
    try { await renameWithin(appDir, aside, 5000, renameSync); } catch (error) {
      return `${appDir} could not be deleted (${error.code ?? error.message}). A program has a file or folder in it open. Close it, then run the uninstall again.`;
    }
    await sleep(1000); // a server that was starting from appDir when it moved is listening by now
  }
  let error;
  for (let attempt = 0; attempt < 3; attempt++) {
    const late = await stopForUninstall();
    if (late.wait || late.blocked) return `A server started again during the uninstall. ${refusal(late, 'uninstall', `${stateDir} was not deleted`)}`;
    if (late.line) report.push(`A server started again during the uninstall. ${late.line}`);
    try {
      // The helper stops a moment after the server that ran it, so its files may take a few tries
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
      error = undefined;
    } catch (failure) { error = failure; }
    if (!(await pipeHeld())) break;
  }
  if (await pipeHeld()) return `A server keeps starting on ${pipePath}. Close the agent sessions that use Easy Browser Use, then run the uninstall again.`;
  return error ? `${stateDir} could not be deleted (${error.code ?? error.message}). Delete it once nothing runs from it.` : undefined;
}
