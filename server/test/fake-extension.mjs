// Plays Chrome and the extension: starts the real native host the way Chrome does, speaks Chrome's framing to it,
// and answers the server's ops from an in-memory set of windows and tabs.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { extensionBuild } from '../common.mjs';
import { VERSION, serverDir, started } from './fakes.mjs';

export class FakeExtension {
  // host is the native host Chrome would start: the checkout's, or the installed copy's for setup tests. Chrome loads
  // the extension from the copy beside that host unless build names the build of one loaded from somewhere else.
  constructor(env, { browserSession = 'b1', windows, host = join(serverDir, 'native-host.mjs'), build } = {}) {
    this.env = env;
    this.host = host;
    this.fixedBuild = build;
    this.browserSession = browserSession;
    this.windows = windows ?? [{ id: 1, focused: true, state: 'normal', left: 0, top: 0, width: 1000, height: 800, tabs: [
      { id: 101, index: 0, active: false, title: 'Mail', url: 'https://mail.example/' },
      { id: 102, index: 1, active: true, title: 'Docs', url: 'https://docs.example/' },
    ] }];
    this.nextTab = 500;
    this.log = [];
    this.uploads = new Map();
    this.handlers = {};
    this.watches = new Map();
  }

  start() {
    started.add(this);
    this.child = spawn(process.execPath, [this.host, 'chrome-extension://fake/'], { env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = Buffer.alloc(0);
    this.child.stdout.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readUInt32LE(0);
        if (buffer.length < 4 + length) break;
        const message = JSON.parse(buffer.subarray(4, 4 + length).toString('utf8'));
        buffer = buffer.subarray(4 + length);
        this.onMessage(message).catch(error => console.error(error));
      }
    });
    // Chrome reads the extension's files again each time it starts it
    this.build = this.fixedBuild ?? extensionBuild(dirname(dirname(this.host)));
    this.send({ type: 'hello', extension: this.version ?? VERSION, build: this.build, browser: 'FakeChrome/1', browserSession: this.browserSession });
    return this;
  }

  send(message) {
    const body = Buffer.from(JSON.stringify(message));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    this.child.stdin.write(Buffer.concat([header, body]));
  }

  stop() { this.child?.stdin.end(); this.child?.kill(); }
  // Chrome reloading the extension: the port closes, session storage and with it every watch is emptied, and the new
  // worker connects again under the same browser session
  reload() { this.stop(); this.watches.clear(); return this.start(); }
  kill() { this.stop(); }

  tab(id) {
    for (const w of this.windows) for (const t of w.tabs) if (t.id === id) return { w, t };
    return undefined;
  }

  pending = new Map();
  nextReq = 1;
  request(op, params) {
    const id = `e${this.nextReq++}`;
    return new Promise(resolve => { this.pending.set(id, resolve); this.send({ type: 'request', id, op, params }); });
  }

  async onMessage(message) {
    if (message.type === 'response') { this.pending.get(message.id)?.(message); this.pending.delete(message.id); return; }
    if (message.type !== 'request') return;
    this.log.push(message);
    const reply = (result) => this.send({ type: 'response', id: message.id, ok: true, result });
    const error = (code, msg) => this.send({ type: 'response', id: message.id, ok: false, error: { code, message: msg } });
    const p = message.params;
    if (this.handlers[message.op]) return this.handlers[message.op](p, reply, error, this);
    switch (message.op) {
      case 'tabs.list': return reply({ windows: this.windows });
      case 'tabs.open': {
        const w = p.newWindow ? (this.windows.push({ id: this.windows.length + 1, tabs: [] }), this.windows.at(-1)) : this.windows[0];
        const t = { id: this.nextTab++, index: w.tabs.length, active: false, title: 'New', url: p.url };
        w.tabs.push(t);
        return reply({ id: t.id, windowId: w.id, index: t.index });
      }
      case 'tabs.close': {
        const found = this.tab(p.id);
        if (!found) return error('TAB_NOT_FOUND', 'no tab');
        this.beforeClose?.(p.id); // a test's user acting while the close is on its way
        if (p.unlessActive && found.t.active) return reply({ active: true });
        found.w.tabs = found.w.tabs.filter(t => t.id !== p.id);
        this.send({ type: 'event', event: 'tab.removed', data: { tab: p.id } });
        return reply({});
      }
      case 'tabs.activate': return this.tab(p.id) ? reply({}) : error('TAB_NOT_FOUND', 'no tab');
      // The page agrees only while the tab is in the window the helper presses in
      case 'page.hit': return reply(this.tab(p.id)?.w.id === p.windowId ? { tabActive: true, hit: true } : { tabActive: false, otherWindow: true });
      case 'login.prepare':
      case 'page.rect': return reply({ rect: { x: 8, y: 40, width: 100, height: 20 }, devicePixelRatio: 1, viewport: { width: 1000, height: 700 }, window: { id: this.tab(p.id).w.id, left: 0, top: 0, width: 1000, height: 800 }, title: this.tab(p.id).t.title, url: this.tab(p.id).t.url, tabActive: true });
      case 'page.read': return this.tab(p.id) ? reply({ url: this.tab(p.id).t.url, title: this.tab(p.id).t.title, text: '[e1] button "Save"', refs: 1 }) : error('TAB_NOT_FOUND', 'no tab');
      case 'page.act': {
        if (!this.tab(p.id)) return error('TAB_NOT_FOUND', 'no tab');
        // e9 is a link whose click makes Chrome ask where to save, in the window this.dialogWindow describes
        if (p.ref === 'e9' && this.env.EBU_FAKE_DIALOG_TRIGGER) {
          const { writeFileSync } = await import('node:fs');
          writeFileSync(this.env.EBU_FAKE_DIALOG_TRIGGER, JSON.stringify(this.dialogWindow ?? { id: 77, title: 'Docs - Google Chrome', rect: [0, 0, 1000, 800] }));
          await new Promise(r => setTimeout(r, 400));
          return reply({ effect: { did: 'clicked', chromeDownloads: [{ state: 'in_progress', filename: '' }] } });
        }
        return reply({ effect: { did: 'clicked' } });
      }
      case 'file.chunk': {
        const parts = this.uploads.get(p.transfer) ?? [];
        parts.push(Buffer.from(p.data, 'base64'));
        this.uploads.set(p.transfer, parts);
        return reply({});
      }
      case 'upload.set': return reply({ set: p.files.length });
      case 'download.fetch': {
        const content = Buffer.from('void setup() {}\nvoid loop() {}\n');
        await this.request('file.chunk', { transfer: p.transfer, seq: 0, data: content.subarray(0, 10).toString('base64'), last: false, name: 'mission.ino' });
        await this.request('file.chunk', { transfer: p.transfer, seq: 1, data: content.subarray(10).toString('base64'), last: true });
        return reply({ name: 'mission.ino', bytes: content.length, mime: 'text/plain' });
      }
      case 'watch.start': { const w = `watch-${randomBytes(6).toString('hex')}`; this.watches.set(w, { ...p, at: Date.now() }); return reply({ watch: w }); }
      case 'watch.wait': {
        if (!this.watches.has(p.watch)) return error('WATCH_NOT_FOUND', `${p.watch} ended, or the extension restarted since it began.`);
        const fireAt = this.watches.get(p.watch).fired ? 0 : this.fireWatchAfterMs === undefined ? Infinity : this.watches.get(p.watch).at + this.fireWatchAfterMs;
        const wait = Math.min(p.timeoutMs, Math.max(0, fireAt - Date.now()));
        setTimeout(() => reply(Date.now() >= fireAt ? { fired: true, what: 'text appeared', url: 'https://x/', title: 'Signed in' } : { fired: false }), wait);
        return;
      }
      case 'watch.stop': this.watches.delete(p.watch); return reply({});
      case 'watch.list': return reply({ watches: [...this.watches].map(([watch, w]) => ({ watch, tab: w.id, fired: Boolean(w.fired) })) });
      // Chrome closes the port, and after a reload starts the native host again. onReload lets a test play Chrome
      // reading the host's registration again.
      case 'extension.reload': reply({ reloading: true }); setTimeout(() => { this.stop(); this.watches.clear(); this.onReload?.(this); this.start(); }, 100); return;
      case 'extension.uninstall': reply({ uninstalling: true }); setTimeout(() => { this.stop(); this.removed = true; }, 100); return;
      default: return error('UNSUPPORTED', `fake has no ${message.op}`);
    }
  }
}
