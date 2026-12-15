// What the adapter, the native host and the server share: where state lives, the pipe's name, JSON-lines framing,
// and connecting to the one server per Windows user, starting it when it is not running.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export const serverDir = dirname(fileURLToPath(import.meta.url));
export const repoDir = dirname(serverDir);

// EBU_STATE_DIR and EBU_PIPE exist for tests, so a test server never meets the real one
export const stateDir = process.env.EBU_STATE_DIR
  ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'easy-browser-use', 'v3');
const user = (process.env.USERNAME ?? process.env.USER ?? 'user').toLowerCase().replace(/[^a-z0-9._-]/g, '_');
export const pipePath = process.env.EBU_PIPE
  ?? (process.platform === 'win32' ? `\\\\.\\pipe\\easy-browser-use-v3-${user}` : join(stateDir, 'server.sock'));
export const serverJson = join(stateDir, 'server.json');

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

export function sendLine(stream, message) {
  if (stream.destroyed || stream.writableEnded) return false;
  return stream.write(`${JSON.stringify(message)}\n`);
}

// Starts the server detached and hidden, so it outlives the process that started it. Its stdio goes nowhere: the
// server keeps its own log. Two starts at once are harmless, since the one that cannot listen exits.
export function startServer(log = () => {}) {
  const child = spawn(process.execPath, [join(serverDir, 'server.mjs')], {
    detached: true, stdio: 'ignore', windowsHide: true, env: process.env,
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

// Connects to the server, starting it if no one is listening, and says hello. Resolves with the socket and the
// server's welcome, after which the caller owns the socket. Gives up after deadlineMs.
export async function connectServer(hello, { deadlineMs = 15000, log = () => {} } = {}) {
  const start = Date.now();
  let started = false;
  let lastError;
  for (let attempt = 0; Date.now() - start < deadlineMs; attempt++) {
    let socket;
    try {
      socket = await tryConnect();
    } catch (error) {
      lastError = error;
      if (!started) { startServer(log); started = true; }
      await sleep(Math.min(100 * 2 ** attempt, 1000));
      continue;
    }
    const token = readJson(serverJson)?.token;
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
    if (welcome?.type === 'welcome') return { socket, welcome };
    lastError = new Error('the server refused the hello');
    socket.destroy();
    await sleep(Math.min(100 * 2 ** attempt, 1000));
  }
  throw lastError ?? new Error('could not reach the server');
}
