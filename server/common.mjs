// What the adapter, the native host, the server and setup share: where state and the installed copy live, the pipe's
// name, JSON-lines framing, and connecting to the one server per Windows user, starting it when it is not running.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export const serverDir = dirname(fileURLToPath(import.meta.url));
export const repoDir = dirname(serverDir);

// EBU_STATE_DIR and EBU_PIPE exist for tests, so a test server never meets the real one
export const stateDir = process.env.EBU_STATE_DIR
  ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'easy-browser-use');
// The one installed copy of the runtime. Chrome loads the extension from here and every registration points here, so
// these paths stay the same across updates.
export const appDir = join(stateDir, 'app');
export const samePath = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
// Whether this code runs from the installed copy. Only that copy updates itself.
export const installed = samePath(repoDir, appDir);
// The account name from Windows itself, so a harness that trims the environment still finds the same server
const user = (() => { try { return userInfo().username; } catch { return process.env.USERNAME ?? 'user'; } })()
  .toLowerCase().replace(/[^a-z0-9._-]/g, '_');
export const pipePath = process.env.EBU_PIPE
  ?? (process.platform === 'win32' ? `\\\\.\\pipe\\easy-browser-use-${user}` : join(stateDir, 'server.sock'));
export const serverJson = join(stateDir, 'server.json');

// The extension build a copy holds, from the BUILD constant in its worker. Chrome's running extension reports its own
// in its hello, so the two show whether Chrome runs the files in that copy.
export function extensionBuild(root) {
  try { return /\bconst BUILD = '([^']+)'/.exec(readFileSync(join(root, 'extension', 'background.js'), 'utf8'))?.[1]; } catch { return undefined; }
}

export function ensureStateDir() { mkdirSync(stateDir, { recursive: true }); }

export function logTo(name) {
  const file = join(stateDir, name);
  return (...parts) => {
    try {
      ensureStateDir();
      appendFileSync(file, `${new Date().toISOString()} ${parts.map(p => typeof p === 'string' ? p : JSON.stringify(p)).join(' ')}\n`);
    } catch { /* a log that cannot be written never stops the work */ }
  };
}

export function writeJsonAtomic(file, value) {
  ensureStateDir();
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, file);
}

export function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; }
}

export const newToken = () => randomBytes(32).toString('hex');
export const sleep = ms => new Promise(done => setTimeout(done, ms));

// Splits a stream into JSON objects, one per line. A line that is not JSON is passed to onBad and skipped.
export function onJsonLines(stream, onMessage, onBad = () => {}) {
  let buffer = '';
  stream.setEncoding?.('utf8');
  stream.on('data', chunk => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { onBad(line); continue; }
      onMessage(message);
    }
  });
}

// Queues one line. True unless the stream is already closed. Node buffers what the pipe cannot take yet, so a full
// buffer is not a failure, and a broken pipe shows up as the stream's close.
export function sendLine(stream, message) {
  if (stream.destroyed || stream.writableEnded) return false;
  stream.write(`${JSON.stringify(message)}\n`);
  return true;
}

// Starts the server detached and hidden, so it outlives the process that started it. Its stdio goes nowhere: the
// server keeps its own log. Two starts at once are harmless, since the one that cannot listen exits.
// What the server keeps of the environment of whoever started it: what Windows, Node and Chrome need, and the
// EBU_ settings tests use, and where Claude Code and Codex keep their settings, which an automatic update registers
// in. An agent's own variables, tokens included, stay with that agent.
const KEEP = /^(SystemRoot|SystemDrive|windir|ComSpec|PATH|PATHEXT|TEMP|TMP|USERPROFILE|USERNAME|USERDOMAIN|HOMEDRIVE|HOMEPATH|LOCALAPPDATA|APPDATA|ProgramData|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|CommonProgramFiles|CommonProgramFiles\(x86\)|PUBLIC|ALLUSERSPROFILE|COMPUTERNAME|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|CODEX_HOME|CLAUDE_CONFIG_DIR|EBU_.*)$/i;
export const serverEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => KEEP.test(key)));

export function startServer(log = () => {}, script = join(serverDir, 'server.mjs')) {
  ensureStateDir();
  // Its own working folder, so a server that runs all day never holds an agent's folder open
  const child = spawn(process.execPath, [script], {
    detached: true, stdio: 'ignore', windowsHide: true, env: serverEnv(), cwd: stateDir,
  });
  child.on('error', error => log('could not start the server', error.message));
  child.unref();
  log('started the server', child.pid);
}

function tryConnect() {
  return new Promise((resolve, reject) => {
    const socket = connect(pipePath);
    socket.once('connect', () => { socket.removeAllListeners('error'); resolve(socket); });
    socket.once('error', reject);
  });
}

// Connects to the server, starting it if no one is listening (unless start is false), and says hello. Resolves with
// the socket and the server's welcome, after which the caller owns the socket. Gives up after deadlineMs.
export async function connectServer(hello, { deadlineMs = 15000, log = () => {}, start: startIfNeeded = true } = {}) {
  const start = Date.now();
  let started = false;
  let lastError;
  for (let attempt = 0; Date.now() - start < deadlineMs; attempt++) {
    let socket;
    try {
      socket = await tryConnect();
    } catch (error) {
      lastError = error;
      if (!startIfNeeded) break;
      if (!started) { startServer(log); started = true; }
      await sleep(Math.min(100 * 2 ** attempt, 1000));
      continue;
    }
    const token = readJson(serverJson)?.token;
    // A server that drops the connection shows up as its close below, never as an error that ends this process
    const ignore = () => {};
    socket.on('error', ignore);
    const welcome = await new Promise(resolve => {
      const timer = setTimeout(() => resolve(undefined), 3000);
      const onData = chunk => {
        const nl = chunk.indexOf('\n');
        if (nl < 0) return; // a welcome is short, so one chunk holds it
        clearTimeout(timer);
        socket.off('data', onData);
        const rest = chunk.slice(nl + 1);
        if (rest.length) socket.unshift(rest);
        try { resolve(JSON.parse(chunk.slice(0, nl).toString('utf8'))); } catch { resolve(undefined); }
      };
      socket.on('data', onData);
      socket.once('close', () => { clearTimeout(timer); resolve(undefined); });
      sendLine(socket, { ...hello, token });
    });
    socket.off('error', ignore);
    if (welcome?.type === 'welcome') return { socket, welcome };
    lastError = new Error('the server refused the hello');
    socket.destroy();
    await sleep(Math.min(100 * 2 ** attempt, 1000));
  }
  throw lastError ?? new Error('could not reach the server');
}
