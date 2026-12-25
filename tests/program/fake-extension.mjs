// Plays Chrome and the extension: starts the real native host the way Chrome does, speaks Chrome's framing to it,
// and answers the server's ops from an in-memory set of windows and tabs.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { VERSION, extensionBuild, program, started } from './fakes.mjs';

export class FakeExtension {
  // host is the program Chrome would start as the native host: the one under test, or the installed copy for install
  // tests. Chrome loads the extension from the folder beside an installed copy, unless build names the build of one
  // loaded from somewhere else. profile is the id the extension keeps in its Chrome profile.
  constructor(env, { browserSession = 'b1', windows, host = program, build, profile } = {}) {
    this.env = env;
    this.host = host;
    this.fixedBuild = build;
    this.profile = profile;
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
    this.child = spawn(this.host, [...(this.launch ?? []), 'chrome-extension://fake/', '--parent-window=0'], { env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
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
    this.build = this.fixedBuild ?? (this.host === program ? extensionBuild() : extensionBuild(join(dirname(this.host), 'extension')));
    this.send({ type: 'hello', extension: this.version ?? VERSION, build: this.build, browser: 'FakeChrome/1', browserSession: this.browserSession, ...(this.profile ? { profile: this.profile } : {}) });
    return this;
  }

  send(message) {
    if (!this.child?.stdin.writable) return; // stopped while an answer was on its way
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

  agentWindow() { return this.windows.find(w => w.stage); }
  addWindow(more = {}) {
    const w = { id: Math.max(0, ...this.windows.map(x => x.id)) + 1, focused: false, state: 'normal', left: 0, top: 0, width: 1000, height: 800, tabs: [], ...more };
    this.windows.push(w);
    return w;
  }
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
    const error = (code, msg, data) => this.send({ type: 'response', id: message.id, ok: false, error: { code, message: msg, ...(data ? { data } : {}) } });
    const p = message.params;
    // What the page names before the upload is not of that upload
    if (message.op === 'upload.set') this.before = true;
    if (this.handlers[message.op]) return this.handlers[message.op](p, reply, error, this);
    switch (message.op) {
      case 'tabs.list': return reply({ windows: this.windows });
      // A tab of an agent's own opens in a window the server took for it
      case 'tabs.open': {
        const w = p.place === 'agents' ? this.windows.find(w => w.id === p.windowId) : p.newWindow ? this.addWindow() : this.windows[0];
        const t = { id: this.nextTab++, index: w.tabs.length, active: Boolean(p.front), title: 'New', url: p.url };
        w.tabs.push(t);
        if (w.held) w.held = t.id;
        this.send({ type: 'event', event: 'tab.opened', data: { open: p.open, tab: t.id, windowId: w.id } });
        if (this.openAfterMs) await new Promise(r => setTimeout(r, this.openAfterMs));
        return reply({ id: t.id, windowId: w.id, index: t.index });
      }
      case 'tabs.show': {
        const found = this.tab(p.id);
        if (!found) return error('TAB_NOT_FOUND', 'no tab');
        if (found.w.stage) {
          found.w.tabs = found.w.tabs.filter(t => t.id !== p.id);
          this.windows[0].tabs.push({ ...found.t, index: this.windows[0].tabs.length });
        }
        const now = this.tab(p.id);
        if (p.front) now.w.tabs.forEach(t => { t.active = t.id === p.id; });
        return reply({ windowId: now.w.id, index: now.w.tabs.indexOf(now.t), ...(now.w.type === 'popup' ? { popup: true } : {}) });
      }
      case 'tabs.marks': this.marks = p; return reply({});
      case 'tabs.zoom': return reply({ percent: p.percent });
      // One tab at a time holds a window kept for agents, and the server makes another with stage.new when none is free
      case 'stage.new': { const w = this.addWindow({ stage: true, state: 'minimized' }); return reply({ windowId: w.id, window: { title: `Easy Browser Use ${w.id}` } }); }
      case 'stage.take': {
        const found = p.id == null ? null : this.tab(p.id);
        if (p.id != null && !found) return error('TAB_NOT_FOUND', 'no tab');
        if (found && !found.w.stage) return reply({ onScreen: true });
        const w = [found?.w, ...this.windows].find(w => w?.stage && !w.held);
        if (!w) return reply({ needsWindow: true });
        if (found && found.w !== w) { found.w.tabs = found.w.tabs.filter(t => t !== found.t); w.tabs.push(found.t); }
        w.held = p.id ?? 'open';
        return reply({ onScreen: false, windowId: w.id, window: { title: `Easy Browser Use ${w.id}`, own: false } });
      }
      case 'stage.show': return reply({ visible: true });
      case 'stage.release': { const w = this.windows.find(w => w.id === p.windowId || (w.held && w.tabs.some(t => t.id === p.id))); if (w) w.held = null; return reply({}); }
      case 'tabs.close': {
        const found = this.tab(p.id);
        if (!found) return error('TAB_NOT_FOUND', 'no tab');
        if (this.asking?.has(p.id) && !p.sure) return; // a page that asks before it is left, with nobody to answer
        this.beforeClose?.(p.id); // a test's user acting while the close is on its way
        found.w.tabs = found.w.tabs.filter(t => t.id !== p.id);
        if (found.w.held === p.id) found.w.held = null;
        this.send({ type: 'event', event: 'tab.removed', data: { tab: p.id } });
        return reply({});
      }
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
      case 'upload.check': if (this.before) { this.before = false; return reply({ held: false, shown: this.showed ?? [] }); } return reply({ held: Boolean(this.held), shown: this.shows ?? [] });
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
