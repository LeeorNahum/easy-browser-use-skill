// Runs the desktop helper as a child process, restarts it when it exits, and sends it one request at a time.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ensureStateDir, onJsonLines, repoDir, sendLine, sleep, stateDir } from './common.mjs';

export class HelperClient {
  constructor({ log, logHelper, onEvent }) {
    this.log = log;
    this.logHelper = logHelper;
    this.onEvent = onEvent;
    this.child = undefined;
    this.ready = undefined; // a promise that settles when the helper says ready
    this.queue = Promise.resolve();
    this.pending = new Map();
    this.nextId = 1;
    this.restarts = [];
    this.lastError = undefined;
    this.stopped = false;
  }

  launchSpec() {
    const file = process.env.EBU_HELPER_LAUNCH ?? join(repoDir, 'helper', 'launch.json');
    if (!existsSync(file)) return undefined;
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; }
  }

  state() {
    return {
      running: Boolean(this.child && this.child.exitCode === null),
      pid: this.child?.pid,
      restartsLastHour: this.restarts.filter(t => Date.now() - t < 3600000).length,
      lastError: this.lastError,
    };
  }

  start() {
    if (this.stopped) return Promise.reject(new Error('stopped'));
    if (this.ready) return this.ready;
    const spec = this.launchSpec();
    if (!spec?.command) {
      this.lastError = 'helper/launch.json is missing or has no command';
      return Promise.reject(new Error(this.lastError));
    }
    ensureStateDir();
    const command = spec.command === 'node' ? process.execPath : spec.command;
    // Paths in launch.json are relative to the package. The helper works in the state folder, so it never holds the
    // installed copy's folder open while setup replaces or removes it.
    const args = (spec.args ?? []).map((arg, i) => (i === 0 && spec.command === 'node' ? resolve(repoDir, arg) : arg));
    const child = spawn(command, args, { cwd: stateDir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the helper did not say ready within 15 s')), 15000);
      child.once('error', error => { clearTimeout(timer); this.lastError = error.message; reject(error); });
      onJsonLines(child.stdout, message => {
        if (message.type === 'ready') { clearTimeout(timer); this.log('helper ready', child.pid); resolve(); return; }
        if (message.type === 'event') { this.onEvent?.(message); return; }
        // The helper could not start, and says why before it exits
        if (message.type === 'unavailable') { this.lastError = `${message.code ?? 'UNAVAILABLE'}: ${message.message ?? 'the helper could not start'}`; this.log('helper unavailable', this.lastError); return; }
        if (message.type === 'response') {
          const call = this.pending.get(message.id);
          if (call) { this.pending.delete(message.id); call(message); }
        }
      }, line => this.logHelper(`stdout: ${line.slice(0, 500)}`));
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => this.logHelper(chunk.trimEnd()));
      child.once('exit', code => {
        clearTimeout(timer);
        this.log('helper exited', code);
        if (!this.lastError?.includes(':') || code !== 3) this.lastError = `the helper exited with code ${code}`;
        reject(new Error(this.lastError));
        for (const [id, call] of this.pending) {
          this.pending.delete(id);
          call({ ok: false, error: { code: 'HELPER_UNAVAILABLE', message: 'The desktop helper exited during the request.' } });
        }
        this.child = undefined;
        this.ready = undefined;
        this.restarts.push(Date.now());
        // It comes back by itself, sooner after a rare exit and slower when it keeps failing
        const recent = this.restarts.filter(t => Date.now() - t < 60000).length;
        // A helper that cannot be built on this computer (no compiler) is not retried, since it cannot succeed
        if (!this.stopped && !this.lastError?.startsWith('NO_COMPILER')) setTimeout(() => this.start().catch(() => {}), Math.min(1000 * 2 ** (recent - 1), 30000));
      });
    });
    this.ready.catch(() => {});
    return this.ready;
  }

  // One request at a time: each waits for the one before it to answer. A request that waits in line past its own
  // time limit is not run at all, so no desktop action happens after its caller has given up.
  request(op, params = {}, timeoutMs = 20000) {
    const queued = Date.now();
    const run = async () => {
      if (Date.now() - queued > timeoutMs) {
        return { ok: false, error: { code: 'DESKTOP_BUSY', message: `Another desktop action held the helper for over ${Math.round(timeoutMs / 1000)} s, so ${op} was not started.` } };
      }
      try { await this.start(); } catch (error) {
        return { ok: false, error: { code: 'HELPER_UNAVAILABLE', message: error.message } };
      }
      const id = `h${this.nextId++}`;
      return new Promise(resolve => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          resolve({ ok: false, error: { code: 'TIMEOUT', message: `The desktop helper did not finish ${op} within ${Math.round(timeoutMs / 1000)} s.` } });
          // A helper stuck on one action would hold every later one, so it is restarted
          this.child?.kill();
        }, timeoutMs + 2000);
        this.pending.set(id, answer => { clearTimeout(timer); resolve(answer); });
        if (!this.child || !sendLine(this.child.stdin, { type: 'request', id, op, params })) {
          clearTimeout(timer);
          this.pending.delete(id);
          resolve({ ok: false, error: { code: 'HELPER_UNAVAILABLE', message: 'The desktop helper is not running.' } });
        }
      });
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  async stop() {
    this.stopped = true;
    if (this.child) { this.child.kill(); await sleep(100); }
  }
}
