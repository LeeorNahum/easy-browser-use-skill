// The program under test, an environment that keeps it away from the real one, and an MCP client over it. The fake
// extension and helper stand in for Chrome and the desktop. Build the program first (cargo build in program/), or name
// one with EBU_PROGRAM.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const repo = dirname(dirname(here));
const exe = process.platform === 'win32' ? 'easy-browser-use.exe' : 'easy-browser-use';
export const program = process.env.EBU_PROGRAM ?? join(process.env.CARGO_TARGET_DIR ?? join(repo, 'program', 'target'), 'debug', exe);
if (!existsSync(program)) throw new Error(`No program at ${program}. Run cargo build in program/ first.`);
export const VERSION = execFileSync(program, ['--version'], { encoding: 'utf8' }).trim().split(' ').at(-1);
// The build a folder's extension names, as Chrome would load it: from the folder the manifest's worker is in
export function extensionBuild(folder = join(repo, 'extension')) {
  const worker = JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8')).background.service_worker;
  return /\bconst BUILD = '([^']+)'/.exec(readFileSync(join(folder, worker), 'utf8'))[1];
}

// Which agent a harness says it starts this for. Tests say that themselves, whoever runs them.
export const nobody = { CLAUDE_CODE_SESSION_ID: '', CLAUDE_PID: '', CODEX_THREAD_ID: '' };

// Every folder and lockfile testEnv made in this test file, so removeTestDirs can take them away
const made = [];

export function testEnv(extra = {}) {
  const base = process.env.EBU_TEST_ROOT ?? tmpdir();
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'ebu-test-'));
  const entry = { dir, fds: [] };
  made.push(entry);
  const env = {
    ...process.env, ...nobody,
    EBU_STATE_DIR: join(dir, 'state'),
    EBU_PIPE: `\\\\.\\pipe\\ebu-test-${randomBytes(6).toString('hex')}`,
    EBU_FAST: '1',
    EBU_STRUCTURED_CONTENT: '1', // the tests read results as data
    EBU_IDLE_EXIT_MS: '4000', // a test server left behind leaves by itself
    EBU_CHROME_USER_DATA: join(dir, 'profile'), // a fake profile whose lockfile the tests hold open
    EBU_CHROME: join(dir, 'no-chrome-here.exe'), // a test can never launch the real Chrome
    EBU_HELPER_LAUNCH: join(dir, 'launch.json'),
    EBU_DOWNLOADS: join(dir, 'Downloads'),
    EBU_HOST_KEY: 'HKCU\\Software\\easy-browser-use-test\\none', // no test reads or writes the real registration
    EBU_FAKE_DIALOG_TRIGGER: join(dir, 'dialog-trigger.json'),
    EBU_FAKE_PROMPTS: join(dir, 'prompts.json'),
    EBU_FAKE_PRESS_DIALOG: join(dir, 'press-dialog.json'),
    EBU_FAKE_HELPER_LOG: join(dir, 'helper-log.jsonl'),
    EBU_UPDATE: 'off', // no test server ever asks GitHub for a release
    ...extra,
  };
  mkdirSync(env.EBU_DOWNLOADS, { recursive: true });
  // Chrome holds its profile's lockfile open with no sharing while it runs. This test process does the same, so the
  // server sees "Chrome" running on the fake profile.
  mkdirSync(env.EBU_CHROME_USER_DATA, { recursive: true });
  entry.fds.push(openSync(join(env.EBU_CHROME_USER_DATA, 'lockfile'), constants.O_RDWR | constants.O_CREAT | (constants.UV_FS_O_EXLOCK ?? 0x10000000)));
  if (env.EBU_HELPER_LAUNCH !== 'none') writeFileSync(env.EBU_HELPER_LAUNCH, JSON.stringify({ command: 'node', args: [join(here, 'fake-helper.mjs')] }));
  return { dir, env };
}

// Removes every folder testEnv made, once the processes using them are stopped. A process still letting go of a file
// gets a few retries.
export function removeTestDirs() {
  for (const { dir, fds } of made.splice(0)) {
    for (const fd of fds) { try { closeSync(fd); } catch {} }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  }
}

// Everything a test starts, so teardown stops it even when an assertion fails first
export const started = new Set();

// An MCP client over one session of the program: the one under test, or the installed copy for install tests
export class Client {
  constructor(env, file = program, args = ['mcp']) {
    started.add(this);
    this.env = env;
    this.child = spawn(file, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.next = 1;
    this.pending = new Map();
    let buffer = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
        const message = JSON.parse(line);
        const done = this.pending.get(message.id);
        if (done) { this.pending.delete(message.id); done(message); }
      }
    });
  }
  request(method, params) {
    const id = this.next++;
    return new Promise(resolve => {
      this.pending.set(id, resolve);
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  async init(name = 'test') {
    const r = await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '0' } });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return r;
  }
  // thread is the agent as Codex names it with each call
  async call(name, args = {}, thread) {
    const r = await this.request('tools/call', { name, arguments: args, ...(thread ? { _meta: { threadId: thread } } : {}) });
    return r.result;
  }
  kill() { this.child.kill(); }
}

export const text = result => result.content.map(c => c.text ?? '').join('\n');
