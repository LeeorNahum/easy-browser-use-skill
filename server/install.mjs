// Installs, checks and removes easy-browser-use for the current Windows user. The runtime is copied into one folder,
// appDir, and Chrome, the native host and each harness are pointed there, so nothing points at a skill folder, a
// checkout or a package cache, and an update only has to replace files in place. setup.mjs is the command line for
// this, and an automatic update runs the same install from the downloaded copy.
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { VERSION, appDir, connectServer, ensureStateDir, onJsonLines, readJson, repoDir, samePath, sendLine, serverJson, sleep, stateDir } from './common.mjs';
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

// Copies the runtime from a complete copy into appDir, and removes what an earlier version had and this one does not
export function copyRuntime(from, to = appDir) {
  const files = runtimeFiles(from);
  mkdirSync(to, { recursive: true });
  for (const rel of files) {
    mkdirSync(dirname(join(to, rel)), { recursive: true });
    copyFileSync(join(from, rel), join(to, rel));
  }
  const keep = new Set(files.map(f => f.toLowerCase()));
  const prune = rel => {
    const full = join(to, rel);
    if (statSync(full).isDirectory()) {
      for (const name of readdirSync(full)) prune(join(rel, name));
      if (rel && !readdirSync(full).length) rmdirSync(full);
    } else if (!keep.has(rel.toLowerCase())) rmSync(full, { force: true });
  };
  prune('');
}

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
    request(op, timeoutMs = 10000) {
      const id = next++;
      return new Promise(resolve => {
        const timer = setTimeout(() => { waiting.delete(id); resolve({ ok: false, timeout: true }); }, timeoutMs);
        waiting.set(id, answer => { clearTimeout(timer); resolve(answer); });
        if (!sendLine(socket, { type: 'control', id, op })) { waiting.delete(id); clearTimeout(timer); resolve({ ok: false, closed: true }); }
      });
    },
    close() { socket.destroy(); },
  };
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

// The command line a process was started with, from Windows itself
export async function commandLineOf(pid) {
  const r = await run(system32('WindowsPowerShell\\v1.0\\powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`], { timeout: 30000 });
  return r.ok ? r.out.trim() : '';
}

// A server that holds the pipe but does not answer is stopped only when Windows says it runs the installed copy's
// server.mjs, since its process id may by now belong to something else
async function stopUnansweringServer() {
  const pid = readJson(serverJson)?.pid;
  if (!pid || !alive(pid)) return undefined;
  const line = await commandLineOf(pid);
  if (!line.toLowerCase().includes(serverScript.toLowerCase())) return undefined;
  try { process.kill(pid); } catch { return undefined; }
  for (let i = 0; i < 50 && alive(pid); i++) await sleep(100);
  return pid;
}

async function untilGone(pid, ms) {
  for (const end = Date.now() + ms; pid && alive(pid) && Date.now() < end;) await sleep(100);
}

// The extension as the running server sees it: connected, not connected, or no server running
async function extensionState() {
  const link = await controlLink();
  if (!link) return { server: false };
  const r = await link.request('status');
  link.close();
  return { server: true, app: link.welcome?.app, connected: Boolean(r.extension?.connected) };
}

// ---------- the commands ----------

function loadStep() {
  return `in the everyday Chrome profile, open chrome://extensions, turn on Developer mode, choose Load unpacked and select "${extensionDir}"`;
}

// Installs the copy in `from` into appDir and registers it. Returns the report, one line each, and whether it worked.
export async function install({ from = repoDir, update = false } = {}) {
  const report = [];
  const failed = [];
  const version = versionOf(from);
  const before = versionOf(appDir);
  let copied = false;
  try {
    if (readJson(join(from, 'package.json'))?.name !== NAME) throw new Error(`${from} is not a copy of ${NAME}.`);
    if (samePath(from, appDir)) report.push(`${NAME} ${version} is installed in ${appDir}.`);
    else if (before && compareVersions(version, before) < 0) report.push(`${appDir} already holds ${before}, newer than this copy's ${version}, so it was kept.`);
    else {
      copyRuntime(from, appDir);
      copied = true;
      report.push(before ? `Installed ${version} in ${appDir}${before !== version ? `, replacing ${before}` : ''}.` : `Installed ${version} in ${appDir}.`);
    }
  } catch (error) {
    const message = `Could not install into ${appDir}: ${error.message}`;
    if (update) recordUpdate({ error: message });
    return { ok: false, report: [message] };
  }

  // The running server picks up the new files by restarting, and the extension by reloading
  let reloaded = false;
  if (copied) {
    const link = await controlLink();
    if (link && !samePath(link.welcome?.app ?? '', appDir)) {
      report.push(`A server from ${link.welcome?.app ?? 'another copy'} holds the pipe, so it was left running. Stop it, and the installed copy starts on the next call.`);
      link.close();
    } else if (link) {
      const pid = link.welcome?.pid;
      const r = await link.request('restart', 90000);
      link.close();
      if (r.ok) {
        reloaded = r.extension === 'reloaded';
        report.push(reloaded ? 'Restarted the server and reloaded the extension.' : 'Restarted the server.');
      } else if (!r.closed) report.push('The server did not answer the restart, so it keeps the old version until it restarts.');
      await untilGone(pid, 10000);
    } else {
      const stopped = await stopUnansweringServer();
      if (stopped) report.push(`Stopped the server (process ${stopped}), which did not answer.`);
    }
  }

  try { await registerHost(); report.push('Registered the native host with Chrome.'); } catch (error) { failed.push(error.message); }

  for (const harness of harnesses) {
    const cli = findOnPath(harness.command);
    if (!cli) continue;
    try {
      if (await harness.points(cli)) report.push(`${harness.label} already uses the installed copy.`);
      else { await harness.register(cli); report.push(`Registered the tools in ${harness.label}.`); }
    } catch (error) { failed.push(`${harness.label}: ${error.message}`); }
  }

  // After a reload, the extension starts the new server through the native host
  let ext = await extensionState();
  for (const end = Date.now() + 20000; reloaded && !ext.connected && Date.now() < end;) { await sleep(1000); ext = await extensionState(); }
  if (ext.connected) report.push('The extension is connected.');
  else if (profileInUse()) report.push(`The extension is not connected. One step is left for the person at this computer, or an agent that can use the desktop: ${loadStep()}. When Easy Browser Use is already listed there, turn it on and reload it.`);
  else report.push(`Chrome is closed, so the extension could not be checked. If Easy Browser Use is not yet in Chrome, the person at this computer, or an agent that can use the desktop, does one step: ${loadStep()}.`);

  if (update) recordUpdate(failed.length ? { error: `Installed ${version}, but ${failed.join(' ')}` } : { installed: version, from: before });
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

// Stops the server running from the installed copy, having the extension remove itself first. Says what it did.
async function stopForUninstall() {
  const pid = readJson(serverJson)?.pid;
  const link = await controlLink();
  if (link && !samePath(link.welcome?.app ?? '', appDir)) {
    link.close();
    return { other: link.welcome?.app ?? 'another copy' };
  }
  if (link) {
    const r = await link.request('uninstall', 90000);
    link.close();
    await untilGone(link.welcome?.pid ?? pid, 10000);
    return { stopped: true, removedExtension: r.extension === 'removed' };
  }
  return { stopped: Boolean(await stopUnansweringServer()) };
}

// Removes the extension (when it is connected), the server and helper, the registrations, and every file
export async function uninstall() {
  const report = [];
  const left = [];
  const first = await stopForUninstall();
  if (first.other) left.push(`A server from ${first.other} is running and was left alone.`);
  else if (first.removedExtension) report.push('The extension removed itself from Chrome, and the server stopped.');
  else if (first.stopped) report.push('Stopped the server.');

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
      if (!first.other) await stopForUninstall();
      // The helper stops a moment after the server that ran it, so its files may take a few tries
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
      error = undefined;
    } catch (failure) { error = failure; }
  }
  if (error) left.push(`${stateDir} could not be deleted (${error.code ?? error.message}). Delete it once nothing runs from it.`);
  else report.push(`Deleted ${stateDir}.`);

  const ok = !left.length;
  if (!first.removedExtension) left.push('If Easy Browser Use is still in chrome://extensions of the everyday Chrome profile, the person at this computer removes it there.');
  return { ok, report: [...report, ...left] };
}
