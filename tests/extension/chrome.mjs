// A disposable Chrome with the real extension in it, for the extension's tests. It has its own profile, and the
// extension's connection to the program is a stand-in inside the worker, so it never meets an installed copy.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const here = import.meta.dirname;
export const extensionDir = join(here, '..', '..', 'extension');
export const sleep = ms => new Promise(r => setTimeout(r, ms));

export function chromePath() {
  const at = [process.env.EBU_TEST_CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'];
  const found = at.find(p => p && existsSync(p));
  if (!found) throw new Error('No Chrome found. Set EBU_TEST_CHROME to its path.');
  return found;
}

// Chrome's debugging protocol over the pipe Chrome opens for it
class Link {
  constructor(proc) {
    Object.assign(this, { proc, id: 0, waiting: new Map() });
    let buffer = Buffer.alloc(0);
    proc.stdio[4].on('data', data => {
      buffer = Buffer.concat([buffer, data]);
      for (let i; (i = buffer.indexOf(0)) >= 0; buffer = buffer.subarray(i + 1)) {
        const m = JSON.parse(buffer.subarray(0, i).toString('utf8'));
        const w = this.waiting.get(m.id);
        if (!w) continue;
        this.waiting.delete(m.id);
        if (m.error) w.reject(new Error(`${w.method}: ${m.error.message}`)); else w.resolve(m.result);
      }
    });
    proc.on('exit', () => { for (const w of this.waiting.values()) w.reject(new Error(`Chrome ended with ${proc.exitCode ?? proc.signalCode}`)); this.waiting.clear(); });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.proc.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject, method }));
  }
  async attach(targetId) { return (await this.send('Target.attachToTarget', { targetId, flatten: true })).sessionId; }
  async eval(session, expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, session);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
}

const STAND_IN = `
globalThis.__chunks = {}; globalThis.__events = []; globalThis.__answers = new Map(); globalThis.__say = m => {}; globalThis.__hello = null;
chrome.runtime.connectNative = () => {
  const on = [];
  return {
    onMessage: { addListener: f => { on.push(f); globalThis.__say = m => on.forEach(f => f(m)); } }, onDisconnect: { addListener: f => { globalThis.__cutOff = f; } },
    postMessage(m) {
      if (m.type === 'hello') __hello = m;
      if (m.type === 'event') __events.push(m);
      if (m.type === 'response') globalThis.__answers?.get(m.id)?.(m);
      if (m.type !== 'request') return;
      if (m.op === 'file.chunk') (__chunks[m.params.transfer] ??= [])[m.params.seq] = m.params.data;
      setTimeout(() => on.forEach(f => f({ type: 'response', id: m.id, ok: true, result: {} })), 0);
    },
  };
};
`;

// window: false starts Chrome as a person does, with its own first window or the pages of last time
// started: called with Chrome's process id before its first window
// host: the name of a native host to connect to for real, in place of the stand-in
export async function openChrome({ headless = true, profile, extension, args = [], patch = s => s, host, env = {}, window = true, started } = {}) {
  const root = mkdtempSync(join(process.env.EBU_TEST_TMP || tmpdir(), 'ebu-extension-'));
  const dir = extension || join(root, 'extension');
  if (!extension) {
    cpSync(extensionDir, dir, { recursive: true });
    const worker = join(dir, 'background.js');
    const source = patch(readFileSync(worker, 'utf8'));
    writeFileSync(worker, `${host ? source.replace("const HOST = 'easy_browser_use'", `const HOST = '${host}'`) : STAND_IN + source}\n;globalThis.__ops = OPS;\nglobalThis.__in = { stages, homes, working, shown, byAgents, clearStrayStages, still: () => { clearTimeout(marksTimer); noteRun++; }, picked, noteMarks, lookAtClosed };\n`);
  }
  const profileDir = profile || join(root, 'profile');
  // The Chrome that had this profile last can take many seconds to end, and holds this file until then
  for (let i = 0; i < 150 && existsSync(join(profileDir, 'lockfile')); i++) await sleep(200);
  const proc = spawn(chromePath(), [`--user-data-dir=${profileDir}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--mute-audio', ...(window ? ['--no-startup-window'] : []),
    // On a busy computer Windows gives background pages so little time that a 3 ms read takes seconds. Pages in
    // background tabs still count as hidden with these.
    '--disable-renderer-backgrounding', '--disable-features=UseEcoQoSForBackgroundProcess', ...(headless ? ['--headless=new'] : []), ...args],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  const link = new Link(proc);
  await link.send('Browser.getVersion');
  await started?.(proc.pid); // before it has any window
  const { id } = await link.send('Extensions.loadUnpacked', { path: dir });
  const worker = async () => {
    for (let i = 0; i < 100; i++, await sleep(100)) {
      const t = (await link.send('Target.getTargets')).targetInfos.find(x => x.type === 'service_worker' && x.url.includes(id));
      if (!t) continue;
      const s = await link.attach(t.targetId).catch(() => null);
      await sleep(200);
      // In a profile that had the extension already, the first worker can be one that is about to end
      if (s && await Promise.race([link.eval(s, 'typeof __ops').catch(() => null), sleep(2000)]) === 'object') return s;
    }
    throw new Error('The extension\'s worker did not start.');
  };
  let session = await worker();
  const browser = {
    proc, link, id, root, dir, profileDir, pid: proc.pid,
    async reattach() { session = await worker(); },
    // Runs code in the extension's worker
    js: code => link.eval(session, `(async () => { ${code} })()`),
    // An op as the program asks for it: the result, or { error: { code, message, data } }
    op: (name, params = {}, ms = 45000) => link.eval(session, `(async () => { try { return await __ops[${JSON.stringify(name)}]({ ...${JSON.stringify(params)}, stopAt: Date.now() + ${ms} }) ?? {}; } catch (e) { return { error: { code: e.code || 'THROWN', message: e.message, data: e.extra } }; } })()`),
    // The same as a message over the connection, with all that happens around an op there
    ask: (name, params = {}, ms = 45000) => link.eval(session, `new Promise(done => { const id = 't' + Math.random(); __answers.set(id, m => done(m.ok ? m.result : { error: m.error })); __say({ type: 'request', id, op: ${JSON.stringify(name)}, params: ${JSON.stringify(params)}, deadline: Date.now() + ${ms} }); })`),
    // Code in the page's own world
    main: (tab, code, frameId = 0) => browser.js(`const [r] = await chrome.scripting.executeScript({ target: { tabId: ${tab}, frameIds: [${frameId}] }, world: 'MAIN', func: async () => (${code}) }); return r.result;`),
    async open(url, { active = false, windowId } = {}) {
      const tab = await browser.js(`return (await chrome.tabs.create({ url: ${JSON.stringify(url)}, active: ${active}, windowId: ${windowId ?? browser.window} })).id`);
      for (let i = 0; i < 100; i++, await sleep(50)) if (await browser.js(`const t = await chrome.tabs.get(${tab}); return t.status === 'complete' && t.title !== 'loading'`)) break;
      return tab;
    },
    // The switch at chrome://extensions, without which Chrome turns an unpacked extension off at its next start
    async developerMode() {
      const page = await link.send('Target.createTarget', { url: 'chrome://extensions/', background: true });
      const at = await link.attach(page.targetId);
      await sleep(1000);
      await link.eval(at, 'new Promise(done => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, done))');
      await link.send('Target.closeTarget', { targetId: page.targetId });
    },
    async closeTab(tab) { await browser.js(`await chrome.tabs.remove(${tab}).catch(() => {})`); },
    forget() { try { rmSync(root, { recursive: true, force: true }); } catch {} },
    async close({ keep = false } = {}) {
      await Promise.race([link.send('Browser.close').catch(() => {}), sleep(3000)]);
      for (let i = 0; i < 30 && proc.exitCode === null; i++) await sleep(100);
      proc.kill();
      for (let i = 0; i < 150 && proc.exitCode === null && proc.signalCode === null; i++) await sleep(200);
      if (!keep) for (let i = 0; i < 10; i++) { try { rmSync(root, { recursive: true, force: true }); break; } catch { await sleep(300); } }
    },
  };
  // Nobody at this computer sees the window
  const aside = window && !headless && !started && process.platform === 'win32' ? spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'aside.ps1'), String(proc.pid)], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] }) : null;
  if (aside) await new Promise(done => aside.stdout.once('data', done));
  browser.window = window ? await browser.js(`const make = at => chrome.windows.create({ url: 'about:blank', focused: false, ...at }); const w = await make({ ${headless ? 'width: 1000, height: 800' : 'left: 700, top: 300, width: 520, height: 400'} }).catch(() => make({ width: 520, height: 400 })); return w.id`) : (await browser.js('return (await chrome.windows.getAll())[0]?.id'));
  if (aside && aside.exitCode === null) await new Promise(done => aside.once('exit', done));
  return browser;
}

// The page as an agent reads it, and the ref on the line that has these words
export async function read(browser, tab, params = {}) { return (await browser.op('page.read', { id: tab, ...params })).text; }
export async function refOf(browser, tab, words) {
  const text = await read(browser, tab);
  const line = text.split('\n').find(l => l.startsWith('[') && l.includes(words));
  if (!line) throw new Error(`No control with "${words}" in:\n${text}`);
  return /^\[(\w+)\]/.exec(line)[1];
}

const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', txt: 'text/plain' };
export async function servePages(dirs, extra = {}) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const own = extra[url.pathname];
    if (typeof own === 'function') { own(req, res, url); return; }
    if (own !== undefined) { res.writeHead(200, { 'content-type': TYPES.html }); res.end(own); return; }
    const name = decodeURIComponent(url.pathname.slice(1)) || 'index.html';
    const file = dirs.map(d => join(d, name)).find(f => !name.includes('..') && existsSync(f));
    if (!file) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': TYPES[name.split('.').pop()] || 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${server.address().port}`, port: server.address().port, close: () => { server.closeAllConnections?.(); server.close(); } };
}
export const pagesIn = dir => readdirSync(dir).filter(f => f.endsWith('.html'));
