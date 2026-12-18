// Runs the desktop helper as a child process, restarts it when it exits, and sends it one request at a time.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ensureStateDir, onJsonLines, repoDir, sendLine, sleep, stateDir } from './common.mjs';
import { deadlineAt, msLeft, outsideCall, withDeadline } from './deadline.mjs';

// The helper's own deadline ends this long before the call's, so it has time to put focus back and answer
const HELPER_GRACE_MS = 2500;
// A desktop step is not started with less time than this left
const MIN_START_MS = 500;
// How long a helper that overran is given to exit after it is ended
const EXIT_WAIT_MS = 2000;

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

export class HelperClient {
  constructor({ log, logHelper, onEvent }) {
    this.log = log;
    this.logHelper = logHelper;
    this.onEvent = onEvent;
    this.child = undefined;
    this.exePid = undefined; // the helper itself, which the launcher in launch.json starts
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

  // The helper and its events belong to the server, never to the call that happened to start it
  start() { return outsideCall(() => this.startNow()); }

  startNow() {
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
    this.exePid = undefined;
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the helper did not say ready within 15 s')), 15000);
      child.once('error', error => { clearTimeout(timer); this.lastError = error.message; reject(error); });
      onJsonLines(child.stdout, message => {
        if (message.type === 'ready') { clearTimeout(timer); this.exePid = message.pid; this.log('helper ready', child.pid, message.pid); resolve(); return; }
        if (message.type === 'event') { this.onEvent?.(message); return; }
        if (message.type === 'confirm') { this.confirm(child, message); return; }
        // The helper could not start, and says why before it exits
        if (message.type === 'unavailable') { this.lastError = `${message.code ?? 'UNAVAILABLE'}: ${message.message ?? 'the helper could not start'}`; this.log('helper unavailable', this.lastError); return; }
        if (message.type === 'response') {
          const call = this.pending.get(message.id);
          if (call) { this.pending.delete(message.id); call.done(message); }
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
          call.done({ ok: false, error: { code: 'HELPER_UNAVAILABLE', message: 'The desktop helper exited during the request, so whether it acted is unknown.', data: { outcomeUnknown: true } } });
        }
        if (this.child === child) { this.child = undefined; this.ready = undefined; }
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

  // The helper asks, just before it presses the mouse, whether the page still agrees. The request's own check answers,
  // within the deadline of the call that sent it. With no check, or a check that fails, the answer is no.
  confirm(child, message) {
    const call = this.pending.get(message.id);
    const answer = reply => { if (child.exitCode === null) sendLine(child.stdin, { type: 'confirm', id: message.id, ...reply }); };
    if (!call?.onConfirm) { answer({ go: false, code: 'INTERNAL', message: 'The server had no check for this step.' }); return; }
    withDeadline(call.at, () => Promise.resolve().then(() => call.onConfirm(message.point)))
      .then(reply => answer(reply?.go ? { go: true } : { go: false, code: reply?.code, message: reply?.message }),
        error => answer({ go: false, code: error.code ?? 'INTERNAL', message: error.detail ?? error.message }));
  }

  // Ends a helper that overran, the helper itself and its launcher, and waits until both are gone, so nothing it was
  // doing can still happen after its caller hears back
  async abandon(child) {
    const pid = this.exePid;
    const exited = child.exitCode === null ? new Promise(resolve => child.once('exit', resolve)) : Promise.resolve();
    if (pid) { try { process.kill(pid); } catch {} }
    child.kill();
    const until = Date.now() + EXIT_WAIT_MS;
    await Promise.race([exited, sleep(EXIT_WAIT_MS)]);
    while (pid && alive(pid) && Date.now() < until) await sleep(50);
    if (pid && alive(pid)) this.log('the helper did not exit after it was ended', pid);
  }

  // One request at a time: each waits for the one before it to answer. The call's deadline (deadline.mjs) bounds the
  // wait in line and what the helper is given, and limitMs bounds the request itself. A request whose call has too
  // little time left is not sent at all, and its caller stops waiting in line once it could no longer be sent.
  // onConfirm answers the helper's check before a mouse press.
  request(op, params = {}, { limitMs = 20000, onConfirm } = {}) {
    const at = deadlineAt();
    const expired = message => ({ ok: false, error: { code: 'EXPIRED', message } });
    const held = expired('Another desktop action held the helper the whole time, so nothing was done.');
    const notReady = expired('The desktop helper was not ready in time, so nothing was done.');
    let turn = false; // the wait in line is over
    let sent = false;
    let gaveUp = false;
    const run = async () => {
      turn = true;
      if (gaveUp || msLeft() - HELPER_GRACE_MS < MIN_START_MS) return held;
      try { await this.start(); } catch (error) {
        return { ok: false, error: { code: 'HELPER_UNAVAILABLE', message: error.message } };
      }
      // What the helper gets is worked out now, after the wait in line
      const budget = Math.min(limitMs, msLeft() - HELPER_GRACE_MS);
      if (gaveUp || budget < MIN_START_MS) return notReady;
      sent = true;
      const child = this.child;
      const id = `h${this.nextId++}`;
      return new Promise(resolve => {
        const timer = setTimeout(async () => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          // A helper stuck on one action would hold every later one, and could still act, so it is ended first
          await this.abandon(child);
          resolve({ ok: false, error: { code: 'TIMEOUT', message: `The desktop helper did not finish ${op} within ${Math.round(budget / 1000)} s and was stopped, so whether it acted is unknown.`, data: { outcomeUnknown: true } } });
        }, budget + HELPER_GRACE_MS - 500);
        this.pending.set(id, { at, onConfirm, done: answer => { clearTimeout(timer); resolve(answer); } });
        if (!child || !sendLine(child.stdin, { type: 'request', id, op, params: { ...params, timeoutMs: budget } })) {
          clearTimeout(timer);
          this.pending.delete(id);
          resolve({ ok: false, error: { code: 'HELPER_UNAVAILABLE', message: 'The desktop helper is not running.' } });
        }
      });
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    const left = msLeft();
    if (!Number.isFinite(left)) return result;
    // The moment a request still in line could no longer be sent, its caller hears so and the request never goes out
    let timer;
    const late = new Promise(resolve => {
      timer = setTimeout(() => { if (!sent) { gaveUp = true; resolve(turn ? notReady : held); } }, Math.max(0, left - HELPER_GRACE_MS - MIN_START_MS));
    });
    return Promise.race([result, late]).finally(() => clearTimeout(timer));
  }

  async stop() {
    this.stopped = true;
    if (this.child) { this.child.kill(); await sleep(100); }
  }
}
