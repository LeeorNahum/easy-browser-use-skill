// The extension's service worker. It keeps one native messaging port to the
// easy-browser-use server (through the native host Chrome starts), answers the server's
// requests, and sends it tab, window, download and watcher events. The open port is
// also what keeps this worker alive.

const HOST = 'easy_browser_use';
// Changes with every change to any of the extension's files, so mixed versions show.
const BUILD = '3.1.0-2026-12-18.5';
const VERSION = chrome.runtime.getManifest().version;
const PAGE_TIMEOUT_MS = 20000;
globalThis.EBU_TIMING = false;

let port = null;
let backoff = 1000;
let reconnectTimer = null;
let nextOutId = 1;
const outPending = new Map(); // requests this extension sent the server
const incoming = new Map(); // transfer -> [base64 chunks] the server sent for uploads

// ---------- errors ----------

class Fail extends Error {
  constructor(code, message, extra) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Called right before a step that changes Chrome or a page, with nothing awaited between the
// check and the step. stopAt comes a moment before the server stops waiting, so a step started in
// time is heard. Past it the step does not start, since nobody would hear that it ran.
function beforeStop(stopAt) {
  if (!(Date.now() < stopAt)) throw new Fail('EXPIRED', 'Its next step in Chrome was not started.');
}

function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, reject) => {
      t = setTimeout(() => reject(new Fail('TIMEOUT', `${what} took longer than ${Math.round(ms / 1000)} s. The page may be busy or showing its own dialog.`)), ms);
    }),
  ]);
}

// ---------- connection ----------

function connect() {
  if (port) return;
  clearTimeout(reconnectTimer);
  let p;
  try {
    p = chrome.runtime.connectNative(HOST);
  } catch (e) {
    scheduleReconnect(String(e && e.message || e));
    return;
  }
  port = p;
  p.onMessage.addListener(msg => {
    backoff = 1000; // the host answered, so the connection works
    onMessage(msg);
  });
  p.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError ? chrome.runtime.lastError.message : 'closed';
    if (port === p) port = null;
    for (const [, pending] of outPending) pending.reject(new Fail('INTERNAL', `The connection to the server closed: ${reason}`));
    outPending.clear();
    scheduleReconnect(reason);
  });
  browserSession().then(session => send({
    type: 'hello',
    browserSession: session,
    extension: VERSION,
    build: BUILD,
    browser: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] || navigator.userAgent,
    id: chrome.runtime.id,
  }));
}

// One id per run of Chrome, since tab and window ids start over when Chrome restarts.
// Session storage keeps it while the worker sleeps and wakes. When session storage is
// empty, the extension was either reloaded or updated in a running Chrome, or Chrome
// itself just started. Tab ids tell the two apart: Chrome hands out new ones each run,
// so a tab recorded earlier that is still open means the same run.
let sessionPromise = null;
function browserSession() {
  if (sessionPromise) return sessionPromise;
  sessionPromise = (async () => {
    const cur = await chrome.storage.session.get('browserSession').catch(() => ({}));
    if (cur.browserSession) return cur.browserSession;
    const saved = await chrome.storage.local.get(['browserSession', 'sessionTabs']).catch(() => ({}));
    let id = null;
    if (saved.browserSession && Array.isArray(saved.sessionTabs) && saved.sessionTabs.length) {
      const live = await chrome.tabs.query({}).catch(() => []);
      const now = new Set(live.map(t => `${t.id}:${t.windowId}`));
      if (saved.sessionTabs.some(k => now.has(k))) id = saved.browserSession;
    }
    if (!id) id = `b${crypto.getRandomValues(new Uint32Array(2)).join('')}`;
    await chrome.storage.session.set({ browserSession: id }).catch(() => {});
    await chrome.storage.local.set({ browserSession: id }).catch(() => {});
    rememberSessionTabs();
    return id;
  })();
  return sessionPromise;
}
async function rememberSessionTabs() {
  const live = await chrome.tabs.query({}).catch(() => []);
  const keys = live.slice(-20).map(t => `${t.id}:${t.windowId}`);
  await chrome.storage.local.set({ sessionTabs: keys }).catch(() => {});
}
chrome.tabs.onCreated.addListener(() => { rememberSessionTabs(); });
chrome.tabs.onRemoved.addListener(() => { rememberSessionTabs(); });

function scheduleReconnect(reason) {
  clearTimeout(reconnectTimer);
  console.warn(`easy-browser-use: native host unavailable (${reason}), retrying in ${backoff} ms`);
  reconnectTimer = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 30000);
}

function send(msg) {
  if (!port) return false;
  try {
    port.postMessage(msg);
    return true;
  } catch {
    return false;
  }
}

function sendEvent(event, data) {
  send({ type: 'event', event, data });
}

function requestServer(op, params, timeoutMs = 30000) {
  const id = `x${nextOutId++}`;
  return withTimeout(new Promise((resolve, reject) => {
    outPending.set(id, { resolve, reject });
    if (!send({ type: 'request', id, op, params })) {
      outPending.delete(id);
      reject(new Fail('INTERNAL', 'No connection to the server.'));
    }
  }), timeoutMs, `The server's answer to ${op}`).finally(() => outPending.delete(id));
}

async function onMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'response') {
    const pending = outPending.get(msg.id);
    if (!pending) return;
    outPending.delete(msg.id);
    if (msg.ok) pending.resolve(msg.result);
    else pending.reject(new Fail(msg.error?.code || 'INTERNAL', msg.error?.message || 'The server refused it.'));
    return;
  }
  if (msg.type === 'welcome' || msg.type === 'ping') {
    if (msg.type === 'ping') send({ type: 'pong', id: msg.id });
    return;
  }
  if (msg.type !== 'request') return;
  const handler = OPS[msg.op];
  try {
    if (!handler) throw new Fail('UNSUPPORTED', `The extension has no op ${msg.op}.`);
    // deadline is when the server stops waiting for this request. Each op gets it as stopAt, and
    // nothing that changes Chrome or a page starts at or after it.
    if (!Number.isFinite(msg.deadline)) throw new Fail('INVALID_ARGUMENT', `The request for ${msg.op} came without a deadline.`);
    const stopAt = msg.deadline;
    beforeStop(stopAt);
    const result = await handler({ ...(msg.params || {}), stopAt });
    send({ type: 'response', id: msg.id, ok: true, result: result ?? {} });
  } catch (e) {
    send({ type: 'response', id: msg.id, ok: false, error: errorOf(e) });
  }
}

function errorOf(e) {
  if (e instanceof Fail) {
    const { code, message, ...rest } = e.extra || {};
    return { code: e.code, message: e.message, ...(Object.keys(rest).length ? { data: rest } : {}) };
  }
  return { code: 'INTERNAL', message: String(e && e.message || e) };
}

// ---------- tabs and windows ----------

const focusOrder = []; // window ids, most recently focused first

chrome.windows.onFocusChanged.addListener(id => {
  if (id === chrome.windows.WINDOW_ID_NONE) return;
  const i = focusOrder.indexOf(id);
  if (i >= 0) focusOrder.splice(i, 1);
  focusOrder.unshift(id);
  chrome.storage.session.set({ focusOrder }).catch(() => {});
});
chrome.storage.session.get('focusOrder').then(v => {
  if (Array.isArray(v.focusOrder)) for (const id of v.focusOrder) if (!focusOrder.includes(id)) focusOrder.push(id);
}).catch(() => {});

async function getTab(id) {
  try {
    return await chrome.tabs.get(Number(id));
  } catch {
    throw new Fail('TAB_NOT_FOUND', `No tab ${id}. It was probably closed.`);
  }
}

function tabInfo(t) {
  return {
    id: t.id, index: t.index, active: t.active, title: t.title || '', url: t.url || t.pendingUrl || '',
    status: t.status, pinned: t.pinned, groupId: t.groupId, discarded: t.discarded || false,
    audible: t.audible || false, windowId: t.windowId,
  };
}

async function waitForLoad(tabId, timeoutMs = 30000, sinceUrl) {
  const start = Date.now();
  // Give a navigation the action just started a moment to show up as loading.
  await sleep(150);
  while (Date.now() - start < timeoutMs) {
    let t;
    try { t = await chrome.tabs.get(tabId); } catch { throw new Fail('TAB_NOT_FOUND', `Tab ${tabId} closed while loading.`); }
    if (t.status === 'complete' && (!sinceUrl || t.url !== sinceUrl || Date.now() - start > 1500)) return t;
    await sleep(200);
  }
  const t = await chrome.tabs.get(tabId);
  return t;
}

function sameAddress(a, b) {
  if (!a || !b) return false;
  try {
    const x = new URL(a);
    const y = new URL(b);
    x.hash = '';
    y.hash = '';
    return x.href === y.href;
  } catch {
    return a === b;
  }
}

// Chrome downloads of exactly this address that began after t0. Chrome's download items name
// no tab, so any of them may be the user's or another agent's: the caller reports them as seen,
// never as its own file. Chrome reports a download after creating it, so one this call caused is
// never stamped before t0. A tab's url is its last committed page, so a tab whose navigation
// became a download still shows the page from before. Its download item can come a moment
// after the tab stops loading, so that case waits up to 1.5 s, and never past waitUntil.
async function downloadsOfAddress(url, t0, tab, before, waitUntil) {
  if (!url) return [];
  const found = () => [...recentDownloads.values()].filter(d => d.createdAt >= t0 && !d.byExtensionId && (sameAddress(d.url, url) || sameAddress(d.finalUrl, url)));
  const showsNoNewPage = !sameAddress(tab.url, url) && (!tab.url || tab.url === 'about:blank' || tab.url === before);
  for (const end = Math.min(Date.now() + (showsNoNewPage ? 1500 : 0), waitUntil); !found().length && Date.now() < end;) await sleep(200);
  // A small file finishes in a moment, so its name and size can be given. One Chrome is still
  // asking a place for (no name yet) or still writing is described as it is.
  const look = () => Promise.all(found().map(d => chrome.downloads.search({ id: d.id }).then(r => r[0] || d, () => d)));
  let items = await look();
  for (const end = Math.min(Date.now() + 3000, waitUntil); items.some(d => d.state === 'in_progress' && d.filename) && Date.now() < end; items = await look()) await sleep(300);
  return items.map(describeDownload);
}

const tabOps = {
  async 'tabs.list'() {
    const wins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal', 'popup', 'app'] });
    const rank = id => {
      const i = focusOrder.indexOf(id);
      return i < 0 ? 1e6 : i;
    };
    wins.sort((a, b) => (b.focused - a.focused) || rank(a.id) - rank(b.id));
    return {
      windows: wins.map(w => ({
        id: w.id, focused: w.focused, state: w.state, type: w.type, incognito: w.incognito, agentWindow: w.id === agentWindowId,
        left: w.left, top: w.top, width: w.width, height: w.height,
        tabs: (w.tabs || []).sort((a, b) => a.index - b.index).map(tabInfo),
      })),
    };
  },

  async 'tabs.open'({ url, windowId, newWindow, active = false, wait = 'load', where, budgetMs = 25000, stopAt }) {
    const target = url || 'about:blank';
    const t0 = Date.now();
    const deadline = Math.min(t0 + budgetMs, stopAt);
    let tab;
    if (newWindow) {
      beforeStop(stopAt);
      const w = await chrome.windows.create({ url: target, focused: !!active, type: 'normal' });
      tab = w.tabs[0];
    } else if (where === 'agents') {
      // On request: one window kept for agents' tabs. Chrome starves pages in a window
      // that is minimized or fully covered, so its pages answer slowly or not at all.
      tab = await openInAgentWindow(target, !!active, stopAt);
    } else {
      // By default a background tab in the window the user used last. The tab is
      // added at the end of that window's tab bar and does not take focus.
      let win = windowId;
      if (win == null) win = (await lastUserWindow())?.id;
      beforeStop(stopAt);
      tab = win == null
        ? (await chrome.windows.create({ url: target, focused: !!active, type: 'normal' })).tabs[0]
        : await chrome.tabs.create({ url: target, windowId: win, active: !!active });
    }
    // Return within 10 s so the caller owns the tab even when the page is slow.
    if (wait !== 'none' && url) tab = await waitForLoad(tab.id, Math.max(0, Math.min(10000, deadline - Date.now()))).catch(() => tab);
    // Put the content script in now, so the agent's first read does not wait for it.
    if (tab.status === 'complete') ensureInjected(tab.id).catch(() => {});
    const chromeDownloads = await downloadsOfAddress(url, t0, tab, '', deadline);
    return { id: tab.id, windowId: tab.windowId, index: tab.index, url: tab.url || tab.pendingUrl || target, title: tab.title || '', status: tab.status, agentWindow: tab.windowId === agentWindowId, ...(chromeDownloads.length ? { chromeDownloads } : {}) };
  },

  // unlessActive leaves the tab open while it is the one showing in its window, checked
  // right before Chrome closes it, so a tab the user just selected is never taken away.
  async 'tabs.close'({ id, unlessActive = false, stopAt }) {
    const t = await getTab(id);
    if (unlessActive && t.active) return { active: true };
    beforeStop(stopAt);
    await chrome.tabs.remove(t.id);
    return {};
  },

  async 'tabs.navigate'({ id, url, action, wait = 'load', budgetMs = 40000, stopAt }) {
    const tabId = Number(id);
    const before = await getTab(tabId);
    const t0 = Date.now();
    const deadline = Math.min(t0 + budgetMs, stopAt);
    beforeStop(stopAt);
    if (url) await chrome.tabs.update(tabId, { url });
    else if (action === 'back') await chrome.tabs.goBack(tabId).catch(() => { throw new Fail('NAVIGATION_FAILED', 'There is no page to go back to.'); });
    else if (action === 'forward') await chrome.tabs.goForward(tabId).catch(() => { throw new Fail('NAVIGATION_FAILED', 'There is no page to go forward to.'); });
    else if (action === 'reload') await chrome.tabs.reload(tabId);
    else throw new Fail('INVALID_ARGUMENT', 'navigate needs a url or an action of back, forward or reload.');
    const t = wait === 'none' ? await getTab(tabId) : await waitForLoad(tabId, Math.max(0, Math.min(30000, deadline - Date.now())), action === 'reload' ? null : before.url);
    const result = { url: t.url || t.pendingUrl, title: t.title || '', status: t.status };
    if (t.status !== 'complete') result.note = 'Still loading after 30 s.';
    const chromeDownloads = await downloadsOfAddress(url, t0, t, before.url, deadline);
    const seen = chromeDownloads.length ? { chromeDownloads } : {};
    const err = await frameError(tabId);
    // Chrome counts a navigation that became a download as interrupted, and the tab keeps showing
    // the page from before. A tab that shows this address with Chrome's error page failed to load
    // it, whatever download of the address another tab started, so that failure is the result and
    // the download is told beside it.
    if (err && (!chromeDownloads.length || sameAddress(t.url, url))) throw new Fail('NAVIGATION_FAILED', err, seen);
    return { ...result, ...seen };
  },

  async 'tabs.activate'({ id, focusWindow = true }) {
    const t = await getTab(id);
    await chrome.tabs.update(t.id, { active: true });
    const w = await chrome.windows.get(t.windowId);
    const wasMinimized = w.state === 'minimized';
    if (focusWindow) await chrome.windows.update(t.windowId, { focused: true, ...(wasMinimized ? { state: 'normal' } : {}) });
    return { wasMinimized, agentWindow: t.windowId === agentWindowId };
  },
};

// The agent window's id is kept with the browser session it belongs to, since window
// ids start over when Chrome restarts and an old id could name one of the user's windows.
let agentWindowId = null;
let agentWindowLoaded = null;
function loadAgentWindow() {
  if (!agentWindowLoaded) {
    agentWindowLoaded = (async () => {
      const [v, session] = await Promise.all([chrome.storage.local.get('agentWindow').catch(() => ({})), browserSession()]);
      if (v.agentWindow && v.agentWindow.session === session) agentWindowId = v.agentWindow.id;
    })();
  }
  return agentWindowLoaded;
}
loadAgentWindow();
async function rememberAgentWindow(id) {
  agentWindowId = id;
  if (id == null) await chrome.storage.local.remove('agentWindow').catch(() => {});
  else await chrome.storage.local.set({ agentWindow: { id, session: await browserSession() } }).catch(() => {});
}
chrome.windows.onRemoved.addListener(id => {
  if (id === agentWindowId) rememberAgentWindow(null);
});

async function lastUserWindow() {
  const normal = (await chrome.windows.getAll({ windowTypes: ['normal'] })).filter(w => !w.incognito && w.id !== agentWindowId);
  const rank = id => { const i = focusOrder.indexOf(id); return i < 0 ? 1e6 : i; };
  return normal.sort((a, b) => (b.focused - a.focused) || rank(a.id) - rank(b.id))[0] || null;
}

// One agent window at a time, even when several agents open their first tab at once.
let agentWindowQueue = Promise.resolve();
function openInAgentWindow(url, active, stopAt) {
  const run = agentWindowQueue.then(async () => {
    await loadAgentWindow();
    if (agentWindowId != null) {
      const there = await chrome.windows.get(agentWindowId).then(() => true, () => false);
      beforeStop(stopAt);
      try {
        if (!there) throw new Error('The agents\' window is closed.');
        const tab = await chrome.tabs.create({ url, windowId: agentWindowId, active: !!active });
        const win = await chrome.windows.get(agentWindowId).catch(() => null);
        if (active) await chrome.windows.update(agentWindowId, { state: 'normal', focused: true });
        else if (win && win.state === 'minimized') await chrome.windows.update(agentWindowId, { state: 'normal', focused: false }).catch(() => {});
        return tab;
      } catch {
        await rememberAgentWindow(null);
      }
    }
    // Not minimized: Chrome stops loading and running pages in a minimized window, so
    // agents' pages there would never answer. The window opens without taking focus.
    beforeStop(stopAt);
    const w = await chrome.windows.create({ url, type: 'normal', focused: !!active });
    await rememberAgentWindow(w.id);
    return w.tabs[0];
  });
  agentWindowQueue = run.catch(() => {});
  return run;
}

// page.observe: arm the same hooks around a click someone else makes (the desktop
// helper's real click), then report the same effect act reports.
const observations = new Map();
async function observe({ id, phase, transfer, dialogs, waitDownloadMs, stopAt }) {
  const tabId = Number(id);
  if (phase === 'start') {
    const arm = { ms: 20000, dialogs: dialogs === 'accept' ? 'accept' : 'dismiss' };
    let before;
    try {
      before = await page(tabId, 'observeStart', { arm }, 0);
    } catch (e) {
      if (e.code !== 'NEED_HOOKS') throw e;
      await injectHooks(tabId, 0);
      before = await page(tabId, 'observeStart', { arm }, 0);
    }
    observations.set(tabId, { tabBefore: await getTab(tabId), t0: Date.now(), before });
    return { observing: true };
  }
  if (phase === 'end') {
    const o = observations.get(tabId);
    if (!o) throw new Fail('INVALID_ARGUMENT', 'page.observe end came without a start for this tab.');
    observations.delete(tabId);
    return collect({ tabId, frameId: 0, tabBefore: o.tabBefore, t0: o.t0, did: { realClick: true }, before: o.before,
      params: { transfer, waitDownloadMs: waitDownloadMs || 3000, stopAt }, deadline: Date.now() + Math.min(20000, (stopAt - Date.now()) * 0.8), isClick: true });
  }
  throw new Fail('INVALID_ARGUMENT', 'page.observe needs phase start or end.');
}

async function frameError(tabId) {
  try {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    if (frame && frame.errorOccurred) return `The page did not load (${frame.url}). Chrome showed its error page.`;
  } catch {}
  return null;
}

// ---------- page calls ----------

function refFrame(ref) {
  const m = /^f(\d+)e\d+$/.exec(ref || '');
  return m ? Number(m[1]) : 0;
}

function scriptingError(e, tab) {
  const m = String(e && e.message || e);
  if (/Cannot access|cannot be scripted|chrome:\/\/|chrome-extension:|Missing host permission|file:\/\//i.test(m) || /extensions gallery/i.test(m)) {
    const where = tab ? ` (${tab.url})` : '';
    const files = tab && tab.url && tab.url.startsWith('file:') ? ' For a file on disk, turn on "Allow access to file URLs" for Easy Browser Use in chrome://extensions, or open it through a local server.' : '';
    return new Fail('PAGE_NOT_SCRIPTABLE', `Chrome keeps extensions out of this page${where}.${files}`);
  }
  if (/No tab with id/i.test(m) || (tab === null)) return new Fail('TAB_NOT_FOUND', 'That tab is closed. List the tabs again.');
  if (/No frame with id|Frame with ID .* was removed/i.test(m)) return new Fail('ELEMENT_STALE', 'The page navigated or the frame closed. Read the page again.');
  if (/showing error page/i.test(m)) return new Fail('NAVIGATION_FAILED', 'The tab is showing Chrome\'s error page.');
  return new Fail('INTERNAL', m);
}

async function ensureInjected(tabId, frameIds = [0], stopAt = Infinity) {
  const tab = await getTab(tabId);
  if (tab.discarded) {
    beforeStop(stopAt);
    await chrome.tabs.reload(tabId);
    await waitForLoad(tabId, 20000);
  }
  try {
    await withTimeout(chrome.scripting.executeScript({ target: { tabId, frameIds }, files: ['content.js'] }), PAGE_TIMEOUT_MS, 'Opening the page');
    if (frameIds[0] !== 0) {
      await chrome.scripting.executeScript({ target: { tabId, frameIds }, func: (p) => globalThis.__ebu.handle({ op: 'setFramePrefix', params: { prefix: p } }), args: [`f${frameIds[0]}`] });
    }
  } catch (e) {
    throw e instanceof Fail ? e : scriptingError(e, tab);
  }
  return tab;
}

async function injectHooks(tabId, frameId = 0) {
  try {
    await withTimeout(chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ['hooks.js'], world: 'MAIN', injectImmediately: true }), 5000, 'Preparing the page');
    return true;
  } catch {
    return false;
  }
}

// One script call per op: it runs the op when the content script is already in the
// frame, and injects it first only when it is not. An op that changes the page passes its
// request's stopAt, so a run delayed by injecting the script does not start after it. Chrome
// can hold a script until the document is ready, so the script itself starts the op only
// before startBy: while this worker still waits for its answer, and never past stopAt.
async function page(tabId, op, params = {}, frameId = 0, timeoutMs = PAGE_TIMEOUT_MS, stopAt = Infinity) {
  const run = ms => {
    beforeStop(stopAt);
    const startBy = Math.min(stopAt, Date.now() + ms);
    return withTimeout(chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: (m) => (!(Date.now() < m.startBy) ? { late: true } : globalThis.__ebu ? globalThis.__ebu.handle(m) : { missing: true }),
      args: [{ op, params, build: BUILD, startBy }],
    }), ms, `The page's answer to ${op}`);
  };
  const deadline = Date.now() + timeoutMs;
  let tab = null;
  let results;
  try {
    results = await run(timeoutMs);
    const first = results && results[0] && results[0].result;
    if (first && (first.missing || first.stale)) {
      tab = await ensureInjected(tabId, [frameId], stopAt);
      results = await run(Math.max(1000, deadline - Date.now()));
    }
  } catch (e) {
    if (e instanceof Fail) throw e;
    tab = tab || await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Fail('TAB_NOT_FOUND', `No tab ${tabId}. It was probably closed. List the tabs again.`);
    if (tab && tab.discarded) {
      await ensureInjected(tabId, [frameId], stopAt);
      return page(tabId, op, params, frameId, Math.max(1000, deadline - Date.now()), stopAt);
    }
    throw scriptingError(e, tab);
  }
  const r = results && results[0] && results[0].result;
  if (r && r.late) throw new Fail('EXPIRED', 'Its next step in Chrome was not started.');
  if (!r || r.missing) throw new Fail('ELEMENT_STALE', 'The page navigated while the extension worked on it. Read the page again.');
  if (r.stale) throw new Fail('INTERNAL', 'The page kept an older copy of the extension\'s script. Reload the page, then try again.');
  // The files on disk are newer than this worker: reload once to run them. The op itself
  // has run, so its result still goes back.
  if (r.build && buildRank(r.build) > buildRank(BUILD)) reloadForNewerFiles(r.build).catch(() => {});
  if (!r.ok) throw new Fail(r.error.code, r.error.message);
  return r.result;
}

// Builds are 3.0.0-YYYY-MM-DD.N. Compared by date, then by N as a number.
function buildRank(b) {
  const m = /(\d{4})-(\d{2})-(\d{2})\.(\d+)$/.exec(b || '');
  return m ? Number(`${m[1]}${m[2]}${m[3]}`) * 10000 + Number(m[4]) : 0;
}

async function reloadForNewerFiles(found) {
  const { staleReloadAt } = await chrome.storage.session.get('staleReloadAt').catch(() => ({}));
  if (staleReloadAt && Date.now() - staleReloadAt < 120000) return;
  await chrome.storage.session.set({ staleReloadAt: Date.now() }).catch(() => {});
  sendEvent('extension.reloading', { from: BUILD, to: found });
  setTimeout(() => chrome.runtime.reload(), 1500);
}

// ---------- reading ----------

// Every frame inside the page (same site or not) is read in its own document, after the
// page, under its own heading. Refs in a frame start with f<frameId>. All frames share
// one time budget, so one hung ad frame cannot stall the read.
async function subFrames(tabId) {
  let frames = [];
  try { frames = await chrome.webNavigation.getAllFrames({ tabId }); } catch {}
  // getAllFrames also lists frames of documents the tab is not showing (prerendered or
  // kept in the back-forward cache), so keep only live frames under the page shown.
  const live = (frames || []).filter(f => !f.documentLifecycle || f.documentLifecycle === 'active');
  const shown = new Set([0]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of live) if (!shown.has(f.frameId) && shown.has(f.parentFrameId)) { shown.add(f.frameId); grew = true; }
  }
  return live.filter(f => f.frameId !== 0 && shown.has(f.frameId) && (!f.frameType || f.frameType === 'sub_frame') && !f.errorOccurred && /^(https?:|about:blank|about:srcdoc)/.test(f.url)).slice(0, 12);
}

// All frames at once under one short budget, so slow ad frames cannot hold the read.
async function inFrames(tabId, frames, budgetMs, fn) {
  const settled = await Promise.all(frames.map(f => withTimeout(fn(f, budgetMs), budgetMs, 'A frame').then(result => ({ frame: f, result }), () => ({ frame: f, skipped: true }))));
  return { out: settled.filter(x => !x.skipped), skipped: settled.filter(x => x.skipped).map(x => x.frame) };
}

async function readPage({ id, mode = 'snapshot', scope, maxChars = 20000 }) {
  const tabId = Number(id);
  const frameId = scope ? refFrame(scope) : 0;
  const main = await page(tabId, 'read', { mode, scope, maxChars }, frameId);
  if (scope) return main;
  let budget = maxChars - main.text.length;
  const { out, skipped } = await inFrames(tabId, await subFrames(tabId), 2000, (f, ms) => page(tabId, 'read', { mode, maxChars: Math.max(200, budget) }, f.frameId, ms));
  for (const { frame, result: sub } of out) {
    if (!sub.text.trim()) continue;
    if (budget < 200) { main.truncated = true; break; }
    const where = frame.url.startsWith('about:') ? 'this page' : safeOrigin(frame.url);
    const block = `\n--- frame f${frame.frameId} from ${where} ---\n${sub.text}`;
    main.text += block;
    main.refs += sub.refs;
    budget -= block.length;
    if (sub.truncated) main.truncated = true;
  }
  if (skipped.length) {
    main.framesSkipped = skipped.map(f => safeOrigin(f.url) || f.url);
    main.text += `\n--- ${skipped.length === 1 ? 'a frame' : `${skipped.length} frames`} not read, too slow to answer: ${[...new Set(main.framesSkipped)].join(', ')} ---`;
  }
  return main;
}

async function findInPage({ id, query }) {
  const tabId = Number(id);
  const main = await page(tabId, 'find', { query });
  const { out } = await inFrames(tabId, await subFrames(tabId), 2000, (f, ms) => page(tabId, 'find', { query }, f.frameId, ms));
  for (const { result } of out) main.matches.push(...result.matches);
  main.matches = main.matches.slice(0, 30);
  return main;
}

function safeOrigin(u) {
  try { return new URL(u).origin; } catch { return ''; }
}

// ---------- actions and their effects ----------

const recentTabs = []; // { id, openerTabId, url, at }
const recentDownloads = new Map(); // downloadId -> item

chrome.tabs.onCreated.addListener(t => {
  recentTabs.push({ id: t.id, openerTabId: t.openerTabId, url: t.pendingUrl || t.url, at: Date.now() });
  if (recentTabs.length > 50) recentTabs.shift();
  sendEvent('tab.created', { tab: t.id, windowId: t.windowId, index: t.index, openerTabId: t.openerTabId ?? null, url: t.pendingUrl || t.url || '' });
});
chrome.tabs.onRemoved.addListener((tabId, info) => {
  sendEvent('tab.removed', { tab: tabId, windowId: info.windowId, windowClosing: info.isWindowClosing });
  onTabGoneForWatches(tabId);
});
chrome.tabs.onUpdated.addListener((tabId, change, t) => {
  if ('url' in change || 'title' in change || 'status' in change || 'discarded' in change) {
    const data = { tab: tabId };
    for (const k of ['url', 'title', 'status', 'discarded']) if (k in change) data[k] = change[k];
    sendEvent('tab.updated', data);
  }
  onTabUpdatedForWatches(tabId, change, t);
});
chrome.tabs.onMoved.addListener((tabId, info) => sendEvent('tab.moved', { tab: tabId, windowId: info.windowId, index: info.toIndex }));
chrome.tabs.onAttached.addListener((tabId, info) => sendEvent('tab.moved', { tab: tabId, windowId: info.newWindowId, index: info.newPosition }));
chrome.tabs.onActivated.addListener(info => sendEvent('tab.updated', { tab: info.tabId, active: true, windowId: info.windowId }));
chrome.windows.onRemoved.addListener(id => sendEvent('window.removed', { windowId: id }));
chrome.windows.onCreated.addListener(w => sendEvent('window.created', { windowId: w.id }));

chrome.downloads.onCreated.addListener(item => {
  recentDownloads.set(item.id, { ...item, createdAt: Date.now() });
  sendEvent('download.changed', { id: item.id, state: item.state, url: item.finalUrl || item.url, filename: item.filename, created: true });
});
chrome.downloads.onChanged.addListener(delta => {
  const prev = recentDownloads.get(delta.id) || { id: delta.id };
  const next = { ...prev };
  for (const [k, v] of Object.entries(delta)) if (k !== 'id' && v && 'current' in v) next[k] = v.current;
  recentDownloads.set(delta.id, next);
  const data = { id: delta.id };
  for (const k of ['state', 'filename', 'error', 'totalBytes', 'bytesReceived', 'exists']) if (delta[k]) data[k] = delta[k].current;
  sendEvent('download.changed', data);
});

function describeDownload(d) {
  return {
    downloadId: d.id, filename: d.filename || '', bytes: d.state === 'complete' ? (d.fileSize || d.bytesReceived || d.totalBytes || 0) : (d.bytesReceived || 0), totalBytes: d.totalBytes > 0 ? d.totalBytes : null,
    state: d.state, url: d.finalUrl || d.url, mime: d.mime || null, error: d.error || null, referrer: d.referrer || null,
  };
}

// Chrome downloads that belong to this action: started after it began, from this tab's
// page or the link it clicked. Another agent's download or the user's own does not match.
function downloadsFor(t0, pageUrls, linkUrl) {
  const pages = new Set(pageUrls.filter(Boolean));
  return [...recentDownloads.values()].filter(d => {
    if (!d.createdAt || d.createdAt < t0 - 50 || d.byExtensionId) return false;
    if (linkUrl && (d.url === linkUrl || d.finalUrl === linkUrl)) return true;
    return d.referrer && pages.has(d.referrer);
  });
}

const ACT_BUDGET_MS = 24000; // the server allows page.act 30 s

async function act(params) {
  const tabId = Number(params.id);
  const frameId = refFrame(params.ref);
  const { stopAt } = params;
  // The result is gathered within four fifths of the time the server still waits, so it
  // arrives while the server listens
  const deadline = Date.now() + Math.min(params.budgetMs || ACT_BUDGET_MS, (stopAt - Date.now()) * 0.8);
  const left = () => Math.max(500, deadline - Date.now());
  const isClick = params.action === 'click' || params.action === 'press';
  const arm = { ms: isClick ? 8000 : 3000, dialogs: params.dialogs === 'accept' ? 'accept' : 'dismiss' };
  const tabBefore = await getTab(tabId);
  const t0 = Date.now();
  let acted;
  try {
    acted = await page(tabId, 'act', { ...params, arm }, frameId, Math.min(PAGE_TIMEOUT_MS, left()), stopAt);
  } catch (e) {
    if (e.code !== 'NEED_HOOKS') throw e;
    // First action in this document: put the hooks in, then act.
    await injectHooks(tabId, frameId);
    acted = await page(tabId, 'act', { ...params, arm }, frameId, Math.min(PAGE_TIMEOUT_MS, left()), stopAt);
  }
  const { did, before } = acted;
  return collect({ tabId, frameId, tabBefore, t0, did, before, params, deadline, isClick });
}

// What followed an action: navigation, new tabs, downloads, dialogs, new text. Used after
// the extension's own action, and after a real click the desktop helper made.
async function collect({ tabId, frameId, tabBefore, t0, did, before, params, deadline, isClick }) {
  const left = () => Math.max(500, deadline - Date.now());

  // From here the action has run. Whatever goes wrong next, the caller gets what is
  // known, marked partial, so it never repeats an action that already happened.
  const effect = { did, pageUrl: tabBefore.url };
  try {
    await sleep(isClick ? 350 : 150);
    let tabAfter = await getTab(tabId);
    if (tabAfter.status === 'loading' || tabAfter.url !== tabBefore.url) {
      tabAfter = await waitForLoad(tabId, Math.min(10000, left() - 2000)).catch(() => tabAfter);
      if (tabAfter.url !== tabBefore.url) effect.navigated = { url: tabAfter.url, title: tabAfter.title || '' };
    }
    // Ask the page what happened, even after a same-page route change. A page that
    // really navigated has a new document, and the old one's events went with it.
    let pageInfo = await page(tabId, 'events', {}, frameId, Math.min(6000, left())).catch(() => null);
    const pageUrls = [tabBefore.url, tabAfter.url];
    const link = did && (did.newTabLink || did.link) || null;
    const pending = () => pageInfo && pageInfo.events.some(e => e.kind === 'download-pending');
    const waitMore = params.waitDownloadMs ? Math.min(params.waitDownloadMs, left() - 3000)
      : pending() ? Math.min(20000, left() - 3000)
      : isClick && did && did.mayDownload ? Math.min(3000, left() - 3000) : 0;
    let until = Date.now() + waitMore;
    const settled = () => pageInfo && (pageInfo.downloads > 0 || pageInfo.events.some(e => e.kind === 'download' || e.kind === 'download-error'));
    while (pageInfo && !settled() && !downloadsFor(t0, pageUrls, link).length && Date.now() < until) {
      await sleep(300);
      const more = await page(tabId, 'events', {}, frameId, 3000).catch(() => null);
      if (!more) break;
      pageInfo.events.push(...more.events);
      pageInfo.downloads = more.downloads;
      pageInfo.state = more.state;
      if (more.newText && more.newText.length) pageInfo.newText = more.newText;
      // A save the page has begun: wait for its bytes.
      if (pending()) until = Math.max(until, Math.min(Date.now() + 20000, deadline - 3000));
    }
    if (pageInfo && !effect.navigated && pageInfo.state.url !== before.url) effect.navigated = { url: pageInfo.state.url, title: pageInfo.state.title, samePage: true };

    // Links meant for a new tab, and popups Chrome blocked for lack of a user gesture,
    // open as background tabs next to this one.
    const extraTabs = [];
    const wanted = [];
    if (did && did.newTabLink) wanted.push({ url: did.newTabLink, why: 'link' });
    for (const e of (pageInfo ? pageInfo.events : [])) if (e.kind === 'popup-blocked' && e.url) wanted.push({ url: e.url, why: 'popup' });
    for (const w of wanted) {
      if (recentTabs.some(r => r.at >= t0 - 50 && r.openerTabId === tabId)) break;
      if (!/^https?:/i.test(w.url)) continue;
      beforeStop(params.stopAt);
      const t = await chrome.tabs.create({ url: w.url, active: false, windowId: tabAfter.windowId, index: tabAfter.index + 1, openerTabId: tabId });
      extraTabs.push({ id: t.id, url: w.url, ...(w.why === 'popup' ? { fromPopup: true, note: 'opened as a tab, so the page that asked for it cannot talk to it' } : {}) });
    }
    const opened = recentTabs.filter(r => r.at >= t0 - 50 && r.openerTabId === tabId && !extraTabs.some(x => x.id === r.id));
    const allOpened = [...opened.map(r => ({ id: r.id, url: r.url || '' })), ...extraTabs];
    if (allOpened.length) effect.openedTabs = allOpened;

    const mine = downloadsFor(t0, pageUrls, link);
    if (mine.length) {
      const look = () => Promise.all(mine.map(d => chrome.downloads.search({ id: d.id }).then(r => r[0] || d, () => d)));
      let fresh = await look();
      // A small file finishes in a moment: wait a few seconds so the result can name the
      // saved file and its size. A Save As (no name yet) or a big file returns as is.
      const waitUntil = Date.now() + Math.min(5000, left() - 2000);
      while (fresh.some(d => d.state === 'in_progress' && d.filename) && Date.now() < waitUntil) {
        await sleep(300);
        fresh = await look();
      }
      effect.chromeDownloads = fresh.map(describeDownload);
    }

    if (pageInfo) {
      const ev = pageInfo.events;
      const dialogs = ev.filter(e => e.kind === 'dialog');
      if (dialogs.length) effect.dialogs = dialogs.map(d => ({ type: d.type, message: d.message, answer: d.answer }));
      const pickers = ev.filter(e => e.kind === 'file-picker');
      if (pickers.length) effect.filePicker = pickers[0];
      const blocked = ev.filter(e => e.kind === 'popup-blocked' && !extraTabs.some(x => x.url === e.url));
      if (blocked.length) effect.popupBlocked = blocked.map(b => b.url);
      const dlErr = ev.filter(e => e.kind === 'download-error');
      if (dlErr.length) effect.downloadError = dlErr[0].message;
      if (pageInfo.downloads > 0) {
        const got = await page(tabId, 'sendCaptured', { transfer: params.transfer }, frameId, Math.max(1000, left())).catch(e => [{ error: e.message }]);
        const ok = got.filter(g => g.transfer);
        if (ok.length) {
          effect.download = ok[0];
          if (ok.length > 1) effect.downloads = ok;
        }
        const bad = got.find(g => g.error);
        if (bad) effect.downloadError = bad.error;
      }
      if (!effect.navigated && pageInfo.newText && pageInfo.newText.length) effect.newText = pageInfo.newText;
      if (!effect.navigated) {
        const st = pageInfo.state;
        effect.changed = st.mutations !== before.mutations || st.textLength !== before.textLength || st.title !== before.title;
        if (st.title !== before.title) effect.title = st.title;
        if (st.active !== before.active && st.active) effect.focus = st.active;
      }
    }
    if (did && did.needsTrustedInput) effect.needsTrustedInput = did.needsTrustedInput;
  } catch (e) {
    effect.partial = true;
    effect.note = `The action ran, but reading what followed failed: ${e.message}`;
  } finally {
    page(tabId, 'events', { disarm: true }, frameId, 3000).catch(() => {});
  }
  if (Date.now() > deadline) effect.partial = true;
  return { effect };
}

// ---------- downloads ----------

function nameFromUrl(u) {
  try { return decodeURIComponent(new URL(u).pathname.split('/').pop()) || 'download'; } catch { return 'download'; }
}

async function streamFromWorker(transfer, url, filename) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  const res = await fetch(url, { credentials: 'include', signal: ctl.signal }).finally(() => clearTimeout(timer));
  if (!res.ok) throw new Fail('FETCH_FAILED', `The request for the file failed: HTTP ${res.status}.`);
  {
    const type = (res.headers.get('content-type') || '').toLowerCase();
    let path = '';
    try { path = new URL(url).pathname.toLowerCase(); } catch {}
    if (type.startsWith('text/html') && !/attachment/i.test(res.headers.get('content-disposition') || '') && !/\.(html?|xhtml|php|aspx?|jsp)$/.test(path)) {
      throw new Fail('DOWNLOAD_FAILED', `The site answered with a web page instead of the file${res.redirected ? ` after a redirect to ${res.url}` : ''}, which usually means its sign-in expired. Sign in again, then download.`);
    }
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  const cd = res.headers.get('content-disposition') || '';
  const m = cd.match(/filename\*\s*=\s*[^']*'[^']*'([^;]+)/i) || cd.match(/filename\s*=\s*"?([^";]+)"?/i);
  const name = filename || (m ? decodeURIComponent(m[1].trim()) : nameFromUrl(res.url || url));
  const mime = (res.headers.get('content-type') || '').split(';')[0] || 'application/octet-stream';
  const size = 384 * 1024;
  let seq = 0;
  for (let off = 0; off < buf.length || seq === 0; off += size) {
    const last = off + size >= buf.length;
    await requestServer('file.chunk', { transfer, seq, data: b64(buf.subarray(off, off + size)), last, name, mime });
    seq++;
    if (last) break;
  }
  return { name, mime, bytes: buf.length, url: res.url || url, how: 'extension' };
}

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function downloadFetch({ id, ref, url, transfer, filename, stopAt }) {
  const tabId = Number(id);
  if (!transfer) throw new Fail('INVALID_ARGUMENT', 'download.fetch needs a transfer id.');
  const frameId = ref ? refFrame(ref) : 0;
  let target = url;
  if (ref) {
    const link = await page(tabId, 'linkOf', { ref }, frameId);
    if (!link.url) throw new Fail('NOT_A_LINK', `${ref} is not a link to a file, so it has to be clicked.`);
    target = link.url;
    if (!filename && link.download) filename = link.download;
  }
  if (!target) throw new Fail('INVALID_ARGUMENT', 'download.fetch needs a ref or a url.');
  // In the page first, so the request carries the page's own sign-in and origin.
  let pageError;
  try {
    const got = await page(tabId, 'fetchUrl', { url: target, transfer, filename }, frameId, 40000, stopAt);
    return { ...got, how: 'page', pageUrl: (await getTab(tabId)).url };
  } catch (e) {
    pageError = e;
  }
  // The page may not read a file from another site, but the extension can, with the
  // browser's own cookies. A file another route already began sending cannot restart.
  if (pageError.code === 'TRANSFER_STARTED') throw new Fail('FETCH_FAILED', pageError.message);
  // A sign-in page instead of the file is final: fetching again or clicking the link
  // would only lead to the same page.
  if (pageError.code === 'DOWNLOAD_FAILED') throw pageError;
  beforeStop(stopAt);
  try {
    return { ...(await streamFromWorker(transfer, target, filename)), pageUrl: (await getTab(tabId)).url };
  } catch (e) {
    if (e.code === 'DOWNLOAD_FAILED') throw e;
    throw new Fail('FETCH_FAILED', `The page could not fetch the file (${pageError.message}) and neither could the extension (${e.message}).`);
  }
}

async function downloadClick({ id, ref, dialogs, transfer, stopAt }) {
  // The caller wants a file from this click, so wait for one longer than a plain click
  // does. A file the page builds goes into the caller's transfer when it gave one.
  const { effect } = await act({ id, ref, action: 'click', dialogs, transfer, waitDownloadMs: 25000, budgetMs: 40000, stopAt });
  if (effect.download) return { ...effect.download, how: 'page', pageUrl: effect.pageUrl };
  const mine = effect.chromeDownloads || [];
  if (mine.length > 1) {
    throw new Fail('DOWNLOAD_AMBIGUOUS', `The click matched ${mine.length} downloads from this page, so the extension cannot tell which one is this agent's. Nothing was moved.`, { effect });
  }
  if (!mine.length) {
    const why = effect.downloadError ? ` The page's own save failed: ${effect.downloadError}.` : effect.navigated ? ` The page went to ${effect.navigated.url} instead.` : '';
    throw new Fail('DOWNLOAD_FAILED', `Clicking did not start a download.${why}`, { effect });
  }
  // A download Chrome itself started: follow it to the end, or until the server stops waiting.
  const item = mine[0];
  const end = Math.min(Date.now() + 25000, stopAt);
  while (Date.now() < end) {
    const [cur] = await chrome.downloads.search({ id: item.downloadId });
    if (!cur) break;
    if (cur.state === 'complete') return { ...describeDownload(cur), how: 'chrome', pageUrl: effect.pageUrl };
    if (cur.state === 'interrupted') throw new Fail('DOWNLOAD_FAILED', `Chrome stopped the download: ${cur.error}.`, { downloadId: cur.id });
    // While Chrome asks where to save, the download has no file name yet. Chrome names a
    // download as soon as the server answers, so a name still missing 2.5 s after the
    // download began means the Save As dialog is up.
    const created = recentDownloads.get(cur.id)?.createdAt || Date.now();
    if (!cur.filename && Date.now() - created > 2500) {
      return { ...describeDownload(cur), how: 'chrome', saveAsShown: true, pageUrl: effect.pageUrl };
    }
    await sleep(300);
  }
  const [cur] = await chrome.downloads.search({ id: item.downloadId });
  return { ...describeDownload(cur || { id: item.downloadId, state: 'in_progress' }), how: 'chrome', pageUrl: effect.pageUrl, note: 'Still downloading.' };
}

// ---------- uploads ----------

function takeChunk({ transfer, seq, data, last }) {
  let entry = incoming.get(transfer);
  if (!entry) incoming.set(transfer, (entry = { parts: [], done: false, at: Date.now() }));
  entry.parts[seq] = data;
  if (last) entry.done = true;
  // Drop transfers nobody used within ten minutes.
  for (const [k, v] of incoming) if (Date.now() - v.at > 600000) incoming.delete(k);
  return { ok: true };
}

async function uploadSet({ id, ref, files, drop, stopAt }) {
  const tabId = Number(id);
  const frameId = refFrame(ref);
  if (!Array.isArray(files) || !files.length) throw new Fail('INVALID_ARGUMENT', 'upload.set needs files.');
  const list = [];
  for (const f of files) {
    const entry = incoming.get(f.transfer);
    const total = entry ? entry.parts.length : 0;
    let complete = !!entry && entry.done && total > 0;
    for (let i = 0; complete && i < total; i++) if (typeof entry.parts[i] !== 'string') complete = false;
    if (!complete) throw new Fail('UPLOAD_FAILED', `The bytes of ${f.name} did not all arrive.`);
    const key = `${f.transfer}`;
    for (let i = 0; i < total; i++) {
      await page(tabId, 'uploadPart', { key, part: entry.parts[i], index: i, total, bytes: f.bytes }, frameId);
    }
    incoming.delete(f.transfer);
    list.push({ key, name: f.name, mime: f.mime });
  }
  const armed = await injectHooks(tabId, frameId);
  // Armed in its own call, so the page has taken the message before setFiles clicks.
  if (armed) await page(tabId, 'prepare', { armMs: 3000 }, frameId);
  try {
    return await page(tabId, 'setFiles', { ref, files: list, drop: !!drop, armed }, frameId, PAGE_TIMEOUT_MS, stopAt);
  } finally {
    page(tabId, 'disarm', {}, frameId, 2000).catch(() => {});
  }
}

// ---------- screenshots ----------

async function screenshot({ id, transfer }) {
  const t = await getTab(id);
  const w = await chrome.windows.get(t.windowId);
  if (!t.active || w.state === 'minimized') {
    throw new Fail('NOT_VISIBLE', `Tab ${t.id} is not the one showing in its window${w.state === 'minimized' ? ', and the window is minimized' : ''}, so Chrome cannot capture it without bringing it forward.`);
  }
  let url;
  try {
    url = await chrome.tabs.captureVisibleTab(t.windowId, { format: 'png' });
  } catch (e) {
    throw new Fail('NOT_VISIBLE', `Chrome refused the capture: ${e.message}`);
  }
  const data = url.slice(url.indexOf(',') + 1);
  const xfer = transfer || `x${Date.now().toString(36)}`;
  const size = 512 * 1024;
  let seq = 0;
  for (let off = 0; off < data.length; off += size) {
    const last = off + size >= data.length;
    await requestServer('file.chunk', { transfer: xfer, seq, data: data.slice(off, off + size), last, name: 'screenshot.png', mime: 'image/png' });
    seq++;
  }
  return { transfer: xfer, bytes: Math.floor(data.length * 3 / 4), mime: 'image/png', title: t.title, url: t.url };
}

// ---------- evaluate ----------

// Arbitrary page code can read anything on the page, saved passwords a browser filled
// in included, so it runs only when a developer turned it on for testing:
// chrome.storage.local.set({ devEval: true }) from the worker's console.
async function evaluate({ id, expression }) {
  const { devEval } = await chrome.storage.local.get('devEval').catch(() => ({}));
  if (!devEval) throw new Fail('UNSUPPORTED', 'Running page code is turned off in this extension. Read the page or act on its elements instead.');
  const tabId = Number(id);
  const tab = await getTab(tabId);
  let results;
  try {
    results = await withTimeout(chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: 'MAIN',
      func: async (expr) => {
        try {
          // eslint-disable-next-line no-eval
          let v = (0, eval)(expr);
          if (v && typeof v.then === 'function') v = await v;
          try {
            return { ok: true, value: JSON.parse(JSON.stringify(v === undefined ? null : v)) };
          } catch {
            return { ok: true, value: String(v) };
          }
        } catch (e) {
          return { ok: false, message: String(e && e.message || e), csp: e instanceof EvalError || /Content Security Policy|unsafe-eval/i.test(String(e && e.message)) };
        }
      },
      args: [String(expression)],
    }), PAGE_TIMEOUT_MS, 'Running the expression');
  } catch (e) {
    throw e instanceof Fail ? e : scriptingError(e, tab);
  }
  const r = results && results[0] && results[0].result;
  if (!r) throw new Fail('INTERNAL', 'The page returned nothing.');
  if (!r.ok && r.csp) throw new Fail('UNSUPPORTED', 'This page\'s security policy forbids running code it did not ship, so the expression could not run here.');
  if (!r.ok) throw new Fail('INVALID_ARGUMENT', `The expression threw: ${r.message}`);
  return { value: r.value };
}

// ---------- watchers ----------

// Session storage keeps watches while the worker sleeps. Chrome empties it when the
// extension reloads or updates, so the server asks for the live list on every connection,
// and ids are random so an id from before a reload never names a newer watch.
const watches = new Map(); // id -> { id, tabId, until, startUrl, startTitle, fired, waiters: [] }
const newWatchId = () => `watch-${[...crypto.getRandomValues(new Uint8Array(6))].map(b => b.toString(16).padStart(2, '0')).join('')}`;

function persistWatches() {
  const plain = [...watches.values()].map(({ waiters, ...w }) => w);
  chrome.storage.session.set({ watches: plain }).catch(() => {});
}
const watchesLoaded = chrome.storage.session.get('watches').then(v => {
  if (Array.isArray(v.watches)) for (const w of v.watches) if (!watches.has(w.id)) watches.set(w.id, { ...w, waiters: [] });
}).catch(() => {});

function fire(w, what, extra = {}) {
  if (w.fired) return;
  w.fired = { what, at: Date.now(), ...extra };
  for (const resolve of w.waiters.splice(0)) resolve();
  sendEvent('watch.fired', { watch: w.id, tab: w.tabId, what, ...extra });
  persistWatches();
}

function urlMatches(pattern, url) {
  if (!url) return false;
  const re = /^\/(.+)\/([a-z]*)$/.exec(pattern);
  if (re) {
    try { return new RegExp(re[1], re[2]).test(url); } catch { return false; }
  }
  return url.includes(pattern);
}

function onTabUpdatedForWatches(tabId, change, t) {
  for (const w of watches.values()) {
    if (w.tabId !== tabId || w.fired) continue;
    const u = w.until;
    if (change.url && u.urlMatches && urlMatches(u.urlMatches, change.url)) fire(w, `the address now matches ${u.urlMatches}`, { url: change.url, title: t.title });
    else if (change.title && u.titleChanges && change.title !== w.startTitle) fire(w, `the title changed to "${change.title}"`, { url: t.url, title: change.title });
    else if (change.url && u.anyChange && change.url !== w.startUrl) fire(w, 'the page navigated', { url: change.url, title: t.title });
    else if (change.status === 'complete' && needsPage(u)) {
      // A new document: put the page watcher back in it.
      armPageWatch(w).catch(() => {});
    }
  }
}

function onTabGoneForWatches(tabId) {
  for (const w of watches.values()) if (w.tabId === tabId && !w.fired) fire(w, 'the tab was closed', { closed: true });
}

const needsPage = u => u.text != null || u.textGone != null || u.ref || u.refGone || u.anyChange;

async function armPageWatch(w) {
  const frameId = refFrame(w.until.ref || w.until.refGone);
  const r = await page(w.tabId, 'watchStart', { watch: w.id, until: w.until, baseline: w.baseline }, frameId, 8000);
  if (w.until.anyChange && w.baseline === undefined) {
    w.baseline = r.baseline;
    persistWatches();
  }
  if (r.fired) {
    const t = await chrome.tabs.get(w.tabId).catch(() => null);
    fire(w, r.fired, { url: t?.url, title: t?.title });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.ebuWatchFired) {
    const w = watches.get(msg.watch);
    if (w && sender.tab && sender.tab.id === w.tabId) fire(w, msg.what, { url: msg.url, title: msg.title });
    return false;
  }
  if (msg && msg.ebuChunk) {
    requestServer('file.chunk', { transfer: msg.transfer, seq: msg.seq, data: msg.data, last: msg.last, name: msg.name, mime: msg.mime })
      .then(() => sendResponse({ ok: true }), e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  return false;
});

async function watchStart({ id, until }) {
  await watchesLoaded;
  const t = await getTab(id);
  if (!until || typeof until !== 'object' || !Object.keys(until).length) throw new Fail('INVALID_ARGUMENT', 'A watcher needs something to wait for.');
  const w = { id: newWatchId(), tabId: t.id, until, startUrl: t.url, startTitle: t.title, fired: null, waiters: [], startedAt: Date.now() };
  watches.set(w.id, w);
  if (until.urlMatches && urlMatches(until.urlMatches, t.url)) fire(w, `the address already matches ${until.urlMatches}`, { url: t.url, title: t.title });
  // Under load the page may be slow to take the watcher. The wait arms it again, so the
  // caller gets its watch id either way.
  if (!w.fired && needsPage(until)) await withTimeout(armPageWatch(w), 4000, 'Arming the watcher').catch(() => {});
  persistWatches();
  return { watch: w.id, fired: !!w.fired, ...(w.fired ? { what: w.fired.what } : {}) };
}

async function watchWait({ watch, timeoutMs = 40000, stopAt }) {
  await watchesLoaded;
  const w = watches.get(watch);
  if (!w) throw new Fail('WATCH_NOT_FOUND', `${watch} ended, or the extension restarted since it began.`);
  const limit = Math.min(Math.max(Number(timeoutMs) || 0, 0), 50000);
  const end = Math.min(Date.now() + limit, stopAt);
  while (!w.fired && Date.now() < end) {
    await new Promise(resolve => {
      const done = () => {
        const i = w.waiters.indexOf(done);
        if (i >= 0) w.waiters.splice(i, 1);
        resolve();
      };
      w.waiters.push(done);
      setTimeout(done, Math.min(1000, Math.max(0, end - Date.now())));
    });
    // Background tabs batch their page work, so check the page directly as well.
    if (!w.fired && needsPage(w.until)) {
      try {
        const r = await page(w.tabId, 'watchCheck', { watch: w.id }, refFrame(w.until.ref || w.until.refGone), 4000);
        if (r.known === false) await armPageWatch(w);
        else if (r.fired) {
          const t = await chrome.tabs.get(w.tabId).catch(() => null);
          fire(w, r.fired, { url: t?.url, title: t?.title });
        }
      } catch {}
    }
  }
  if (!w.fired) return { fired: false, watch: w.id };
  return { fired: true, watch: w.id, what: w.fired.what, url: w.fired.url, title: w.fired.title, closed: !!w.fired.closed };
}

async function watchStop({ watch }) {
  await watchesLoaded;
  const w = watches.get(watch);
  watches.delete(watch);
  persistWatches();
  if (w && needsPage(w.until)) page(w.tabId, 'watchStop', { watch }, refFrame(w.until.ref || w.until.refGone), 4000).catch(() => {});
  return {};
}

// ---------- the op table ----------

async function windowOf(tabId) {
  const t = await getTab(tabId);
  const w = await chrome.windows.get(t.windowId);
  return { tab: t, window: { id: w.id, left: w.left, top: w.top, width: w.width, height: w.height, state: w.state, focused: w.focused, activeTabTitle: t.active ? t.title : (await chrome.tabs.query({ windowId: w.id, active: true }))[0]?.title || '' } };
}

const OPS = {
  ...tabOps,
  'page.read': readPage,
  'page.find': findInPage,
  'page.act': act,
  'page.observe': observe,
  async 'page.rect'({ id, ref }) {
    if (refFrame(ref)) throw new Fail('UNSUPPORTED', `${ref} is inside a frame, and its position on screen cannot be given yet.`);
    const r = await page(Number(id), 'rect', { ref }, refFrame(ref));
    const { tab, window } = await windowOf(id);
    return { ...r, window, title: tab.title, tabActive: tab.active };
  },
  // The check the desktop helper makes just before it presses the mouse at a point it already
  // moved the pointer to: the tab still shows in windowId, the Chrome window the helper presses
  // in, and the element is what the page has under that point. Nothing scrolls or moves. The page
  // answers in the tab whether it shows or not, so the tab is checked again once it has answered.
  async 'page.hit'({ id, ref, x, y, windowId }) {
    if (refFrame(ref)) throw new Fail('UNSUPPORTED', `${ref} is inside a frame, and its position on screen cannot be given yet.`);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Fail('INVALID_ARGUMENT', 'page.hit needs x and y in CSS pixels of the viewport.');
    if (!Number.isFinite(windowId)) throw new Fail('INVALID_ARGUMENT', 'page.hit needs windowId, the Chrome window the helper presses in.');
    const shows = t => t.windowId !== windowId ? { tabActive: false, otherWindow: true } : t.active ? null : { tabActive: false };
    const before = shows(await getTab(Number(id)));
    if (before) return before;
    const hit = await page(Number(id), 'hitTest', { ref, x, y }, 0, 4000);
    return shows(await getTab(Number(id))) || { tabActive: true, ...hit };
  },
  'page.screenshot': screenshot,
  'page.eval': evaluate,
  'watch.start': watchStart,
  'watch.wait': watchWait,
  'watch.stop': watchStop,
  async 'watch.list'() {
    await watchesLoaded;
    return { watches: [...watches.values()].map(w => ({ watch: w.id, tab: w.tabId, fired: !!w.fired })) };
  },
  'download.fetch': downloadFetch,
  'download.click': downloadClick,
  'upload.set': uploadSet,
  'file.chunk': async p => takeChunk(p),
  async 'login.prepare'({ id, ref, stopAt }) {
    if (refFrame(ref)) throw new Fail('UNSUPPORTED', `${ref} is inside a frame, so the saved-login list cannot be opened from here yet. Open the frame's page in its own tab.`);
    const r = await page(Number(id), 'focusField', { ref }, refFrame(ref), PAGE_TIMEOUT_MS, stopAt);
    const { tab, window } = await windowOf(id);
    return { ...r, window, title: tab.title, url: tab.url, tabActive: tab.active };
  },
  async 'extension.reload'() {
    setTimeout(() => chrome.runtime.reload(), 100);
    return { reloading: true };
  },
  // Setup's uninstall. A self uninstall needs no management permission and shows no dialog.
  async 'extension.uninstall'() {
    setTimeout(() => chrome.management.uninstallSelf(), 100);
    return { uninstalling: true };
  },
  async 'download.cancel'({ downloadId }) {
    await chrome.downloads.cancel(Number(downloadId));
    const [d] = await chrome.downloads.search({ id: Number(downloadId) });
    return { state: d ? d.state : 'gone' };
  },
  async 'agentWindow.state'({ state = 'minimized', focused = false }) {
    await loadAgentWindow();
    if (agentWindowId == null) return { none: true };
    await chrome.windows.update(agentWindowId, { state, ...(state === 'minimized' ? {} : { focused }) });
    const w = await chrome.windows.get(agentWindowId);
    return { state: w.state, focused: w.focused };
  },
  async 'agentWindow.minimize'() {
    await loadAgentWindow();
    if (agentWindowId == null) return { minimized: false, none: true };
    await chrome.windows.update(agentWindowId, { state: 'minimized' });
    return { minimized: true, windowId: agentWindowId };
  },
  async 'extension.info'() {
    return { version: VERSION, build: BUILD, id: chrome.runtime.id, browser: navigator.userAgent };
  },
};

// ---------- start ----------

chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => connect());
chrome.alarms.create('ebu-keep-connected', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(a => {
  if (a.name === 'ebu-keep-connected' && !port) connect();
});
connect();
