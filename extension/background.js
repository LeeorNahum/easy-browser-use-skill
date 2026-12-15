// The extension's service worker. It keeps one native messaging port to the
// easy-browser-use server (through the native host Chrome starts), answers the server's
// requests, and sends it tab, window, download and watcher events. The open port is
// also what keeps this worker alive. Protocol: INTERFACES.md in the build folder.

const HOST = 'easy_browser_use';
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
  p.onMessage.addListener(onMessage);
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
    browser: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] || navigator.userAgent,
    id: chrome.runtime.id,
  }));
  backoff = 1000;
}

// One id per run of Chrome: session storage survives worker restarts and clears when
// Chrome closes, which is also when tab ids start over.
async function browserSession() {
  const got = await chrome.storage.session.get('browserSession').catch(() => ({}));
  if (got.browserSession) return got.browserSession;
  const id = `b${crypto.getRandomValues(new Uint32Array(2)).join('')}`;
  await chrome.storage.session.set({ browserSession: id }).catch(() => {});
  return id;
}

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
    const result = await handler(msg.params || {});
    send({ type: 'response', id: msg.id, ok: true, result: result ?? {} });
  } catch (e) {
    send({ type: 'response', id: msg.id, ok: false, error: errorOf(e) });
  }
}

function errorOf(e) {
  if (e instanceof Fail) return { code: e.code, message: e.message, ...(e.extra || {}) };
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

  async 'tabs.open'({ url, windowId, newWindow, active = false, wait = 'load', where }) {
    const target = url || 'about:blank';
    let tab;
    if (newWindow) {
      const w = await chrome.windows.create({ url: target, focused: !!active, type: 'normal' });
      tab = w.tabs[0];
    } else if (windowId != null || where === 'user') {
      // Into a window the call names, or the window he used last when it asks for that.
      let win = windowId;
      if (win == null) win = (await lastUserWindow())?.id;
      tab = win == null
        ? (await chrome.windows.create({ url: target, focused: !!active, type: 'normal' })).tabs[0]
        : await chrome.tabs.create({ url: target, windowId: win, active: !!active });
    } else {
      // By default agents' tabs go into one window kept minimized for them, so they never
      // crowd the tab bar he is working in.
      tab = await openInAgentWindow(target, !!active);
    }
    if (wait !== 'none' && url) tab = await waitForLoad(tab.id, 30000);
    return { id: tab.id, windowId: tab.windowId, index: tab.index, url: tab.url || tab.pendingUrl || target, title: tab.title || '', status: tab.status, agentWindow: tab.windowId === agentWindowId };
  },

  async 'tabs.close'({ id }) {
    await getTab(id);
    await chrome.tabs.remove(Number(id));
    return {};
  },

  async 'tabs.navigate'({ id, url, action, wait = 'load' }) {
    const tabId = Number(id);
    const before = await getTab(tabId);
    if (url) await chrome.tabs.update(tabId, { url });
    else if (action === 'back') await chrome.tabs.goBack(tabId).catch(() => { throw new Fail('NAVIGATION_FAILED', 'There is no page to go back to.'); });
    else if (action === 'forward') await chrome.tabs.goForward(tabId).catch(() => { throw new Fail('NAVIGATION_FAILED', 'There is no page to go forward to.'); });
    else if (action === 'reload') await chrome.tabs.reload(tabId);
    else throw new Fail('INVALID_ARGUMENT', 'navigate needs a url or an action of back, forward or reload.');
    const t = wait === 'none' ? await getTab(tabId) : await waitForLoad(tabId, 30000, action === 'reload' ? null : before.url);
    const result = { url: t.url || t.pendingUrl, title: t.title || '', status: t.status };
    if (t.status !== 'complete') result.note = 'Still loading after 30 s.';
    const err = await frameError(tabId);
    if (err) throw new Fail('NAVIGATION_FAILED', err);
    return result;
  },

  async 'tabs.activate'({ id, focusWindow = true }) {
    const t = await getTab(id);
    await chrome.tabs.update(t.id, { active: true });
    if (focusWindow) {
      const w = await chrome.windows.get(t.windowId);
      await chrome.windows.update(t.windowId, { focused: true, ...(w.state === 'minimized' ? { state: 'normal' } : {}) });
    }
    return {};
  },
};

let agentWindowId = null;
chrome.storage.session.get('agentWindowId').then(v => { if (v.agentWindowId) agentWindowId = v.agentWindowId; }).catch(() => {});
chrome.windows.onRemoved.addListener(id => {
  if (id === agentWindowId) {
    agentWindowId = null;
    chrome.storage.session.remove('agentWindowId').catch(() => {});
  }
});

async function lastUserWindow() {
  const normal = (await chrome.windows.getAll({ windowTypes: ['normal'] })).filter(w => !w.incognito && w.id !== agentWindowId);
  const rank = id => { const i = focusOrder.indexOf(id); return i < 0 ? 1e6 : i; };
  return normal.sort((a, b) => (b.focused - a.focused) || rank(a.id) - rank(b.id))[0] || null;
}

async function openInAgentWindow(url, active) {
  if (agentWindowId != null) {
    try {
      await chrome.windows.get(agentWindowId);
      const tab = await chrome.tabs.create({ url, windowId: agentWindowId, active: true });
      if (active) await chrome.windows.update(agentWindowId, { state: 'normal', focused: true });
      return tab;
    } catch {
      agentWindowId = null;
    }
  }
  const w = await chrome.windows.create({ url, type: 'normal', ...(active ? { focused: true } : { focused: false, state: 'minimized' }) });
  agentWindowId = w.id;
  chrome.storage.session.set({ agentWindowId }).catch(() => {});
  return w.tabs[0];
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
  if (/No frame with id|Frame with ID .* was removed|No tab with id/i.test(m)) return new Fail('ELEMENT_STALE', 'The page navigated or the frame closed. Read the page again.');
  if (/showing error page/i.test(m)) return new Fail('NAVIGATION_FAILED', 'The tab is showing Chrome\'s error page.');
  return new Fail('INTERNAL', m);
}

async function ensureInjected(tabId, frameIds = [0]) {
  const tab = await getTab(tabId);
  if (tab.discarded) {
    await chrome.tabs.reload(tabId);
    await waitForLoad(tabId, 20000);
  }
  try {
    await withTimeout(chrome.scripting.executeScript({ target: { tabId, frameIds }, files: ['content.js'] }), PAGE_TIMEOUT_MS, 'Opening the page');
  } catch (e) {
    throw e instanceof Fail ? e : scriptingError(e, tab);
  }
  return tab;
}

async function injectHooks(tabId, frameId = 0) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ['hooks.js'], world: 'MAIN', injectImmediately: true });
  } catch {}
}

async function page(tabId, op, params = {}, frameId = 0, timeoutMs = PAGE_TIMEOUT_MS) {
  const tab = await ensureInjected(tabId, [frameId]);
  let results;
  try {
    results = await withTimeout(chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: (m) => globalThis.__ebu.handle(m),
      args: [{ op, params }],
    }), timeoutMs, `The page's answer to ${op}`);
  } catch (e) {
    throw e instanceof Fail ? e : scriptingError(e, tab);
  }
  const r = results && results[0] && results[0].result;
  if (!r) throw new Fail('ELEMENT_STALE', 'The page navigated while the extension worked on it. Read the page again.');
  if (!r.ok) throw new Fail(r.error.code, r.error.message, r.error);
  return r.result;
}

// ---------- reading ----------

async function readPage({ id, mode = 'snapshot', scope, maxChars = 20000 }) {
  const tabId = Number(id);
  const frameId = scope ? refFrame(scope) : 0;
  const main = await page(tabId, 'read', { mode, scope, maxChars }, frameId);
  if (scope) return main;
  // Frames from another site are read in their own documents and added after the page.
  let frames = [];
  try { frames = await chrome.webNavigation.getAllFrames({ tabId }); } catch {}
  const topOrigin = safeOrigin(main.url);
  const extra = (frames || []).filter(f => f.frameId !== 0 && !f.errorOccurred && /^https?:/.test(f.url) && safeOrigin(f.url) !== topOrigin).slice(0, 8);
  let budget = maxChars - main.text.length;
  for (const f of extra) {
    if (budget < 200) { main.truncated = true; break; }
    try {
      await ensureInjected(tabId, [f.frameId]);
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [f.frameId] }, func: (p) => globalThis.__ebu.handle({ op: 'setFramePrefix', params: { prefix: p } }), args: [`f${f.frameId}`] });
      const sub = await page(tabId, 'read', { mode, maxChars: budget }, f.frameId, 8000);
      if (!sub.text.trim()) continue;
      const block = `\n--- frame from ${safeOrigin(f.url)} ---\n${sub.text}`;
      main.text += block;
      main.refs += sub.refs;
      budget -= block.length;
      if (sub.truncated) main.truncated = true;
    } catch {}
  }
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
    downloadId: d.id, filename: d.filename || '', bytes: d.fileSize || d.bytesReceived || d.totalBytes || 0,
    state: d.state, url: d.finalUrl || d.url, mime: d.mime, error: d.error || null,
  };
}

async function act(params) {
  const tabId = Number(params.id);
  const frameId = refFrame(params.ref);
  const tm = [Date.now()];
  const mark = () => tm.push(Date.now());
  await ensureInjected(tabId, [frameId]);
  mark();
  await injectHooks(tabId, frameId);
  mark();
  const armMs = params.action === 'click' || params.action === 'press' ? 8000 : 3000;
  const before = await page(tabId, 'prepare', { armMs }, frameId);
  mark();
  const tabBefore = await getTab(tabId);
  const t0 = Date.now();
  const did = await page(tabId, 'act', params, frameId);
  mark();

  // Let the page answer: a navigation, a new tab, a download, a dialog or a change.
  const isClick = params.action === 'click' || params.action === 'press';
  await sleep(isClick ? 350 : 150);
  let tabAfter = await getTab(tabId);
  let navigated = false;
  if (tabAfter.status === 'loading' || (tabAfter.url !== tabBefore.url)) {
    navigated = true;
    tabAfter = await waitForLoad(tabId, 15000);
  }
  let pageInfo = null;
  if (!navigated) {
    try { pageInfo = await page(tabId, 'events', {}, frameId, 5000); } catch {}
    // A file the page builds may take a moment, so wait longer only after a control
    // that looks like it saves something.
    const waitMore = isClick && did && did.mayDownload ? 3000 : 0;
    const until = Date.now() + waitMore;
    while (pageInfo && pageInfo.downloads === 0 && !pageInfo.events.some(e => e.kind === 'download' || e.kind === 'download-error') && !hasNewDownload(t0) && Date.now() < until) {
      await sleep(300);
      const more = await page(tabId, 'events', {}, frameId, 5000).catch(() => null);
      if (!more) break;
      pageInfo.events.push(...more.events);
      pageInfo.downloads = more.downloads;
      pageInfo.state = more.state;
    }
  }
  // Links meant for a new tab, and popups Chrome blocked for lack of a user gesture,
  // open as background tabs next to this one.
  const extraTabs = [];
  const wanted = [];
  if (did && did.newTabLink) wanted.push({ url: did.newTabLink, why: 'link' });
  for (const e of (pageInfo ? pageInfo.events : [])) if (e.kind === 'popup-blocked' && e.url) wanted.push({ url: e.url, why: 'popup' });
  for (const w of wanted) {
    if (recentTabs.some(r => r.at >= t0 - 50 && r.openerTabId === tabId)) break;
    if (!/^https?:/i.test(w.url)) continue;
    const t = await chrome.tabs.create({ url: w.url, active: false, windowId: tabAfter.windowId, index: tabAfter.index + 1, openerTabId: tabId });
    extraTabs.push({ id: t.id, url: w.url, ...(w.why === 'popup' ? { fromPopup: true } : {}) });
  }
  mark();
  const effect = { did };
  if (globalThis.EBU_TIMING) effect.timing = tm.map((t, i) => (i ? t - tm[i - 1] : 0)).slice(1);
  if (navigated || (pageInfo && pageInfo.state.url !== before.url)) {
    effect.navigated = { url: tabAfter.url, title: tabAfter.title || '' };
  }
  const opened = recentTabs.filter(r => r.at >= t0 - 50 && r.openerTabId === tabId && !extraTabs.some(x => x.id === r.id));
  const allOpened = [...opened.map(r => ({ id: r.id, url: r.url || '' })), ...extraTabs];
  if (allOpened.length) effect.openedTabs = allOpened;
  const chromeDownloads = [...recentDownloads.values()].filter(d => d.createdAt >= t0 - 50);
  if (chromeDownloads.length) effect.chromeDownloads = chromeDownloads.map(describeDownload);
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
      const transfer = params.transfer || `x${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      try {
        const got = await page(tabId, 'sendCaptured', { transfer }, frameId, 120000);
        if (got) effect.download = { transfer, ...got };
      } catch (e) {
        effect.downloadError = e.message;
      }
    }
    if (!effect.navigated) {
      const s = pageInfo.state;
      effect.changed = s.mutations !== before.mutations || s.textLength !== before.textLength || s.title !== before.title;
      if (s.title !== before.title) effect.title = s.title;
      if (s.active !== before.active && s.active) effect.focus = s.active;
    }
  }
  return { effect };
}

function hasNewDownload(t0) {
  for (const d of recentDownloads.values()) if (d.createdAt >= t0 - 50) return true;
  return false;
}

// ---------- downloads ----------

function nameFromUrl(u) {
  try { return decodeURIComponent(new URL(u).pathname.split('/').pop()) || 'download'; } catch { return 'download'; }
}

async function streamFromWorker(transfer, url, filename) {
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) throw new Fail('FETCH_FAILED', `The request for the file failed: HTTP ${res.status}.`);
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
  return { name, mime, bytes: buf.length, how: 'extension' };
}

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function downloadFetch({ id, ref, url, transfer, filename }) {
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
    const got = await page(tabId, 'fetchUrl', { url: target, transfer, filename }, frameId, 120000);
    return { ...got, how: 'page' };
  } catch (e) {
    pageError = e;
  }
  // The page may not read a file from another site, but the extension can, with the
  // browser's own cookies. A file another route already began sending cannot restart.
  if (pageError.code === 'TRANSFER_STARTED') throw new Fail('FETCH_FAILED', pageError.message);
  try {
    return await streamFromWorker(transfer, target, filename);
  } catch (e) {
    throw new Fail('FETCH_FAILED', `The page could not fetch the file (${pageError.message}) and neither could the extension (${e.message}).`);
  }
}

async function downloadClick({ id, ref, transfer }) {
  const t0 = Date.now();
  const { effect } = await act({ id, ref, action: 'click', transfer });
  if (effect.download) return { ...effect.download, how: 'page' };
  // A download Chrome itself started: follow it to the end.
  let item = null;
  const deadline = t0 + 8000;
  while (!item && Date.now() < deadline) {
    item = [...recentDownloads.values()].find(d => d.createdAt >= t0 - 50);
    if (!item) await sleep(250);
  }
  if (!item) {
    const why = effect.downloadError ? ` The page's own save failed: ${effect.downloadError}.` : effect.navigated ? ` The page navigated to ${effect.navigated.url} instead.` : '';
    throw new Fail('DOWNLOAD_FAILED', `Clicking did not start a download.${why}`, { effect });
  }
  const end = Date.now() + 25000;
  let sawPrompt = false;
  while (Date.now() < end) {
    const [cur] = await chrome.downloads.search({ id: item.id });
    if (!cur) break;
    if (cur.state === 'complete') return { ...describeDownload(cur), how: 'chrome' };
    if (cur.state === 'interrupted') throw new Fail('DOWNLOAD_FAILED', `Chrome stopped the download: ${cur.error}.`);
    // While Chrome asks where to save, the download has no file name yet.
    if (!cur.filename && Date.now() - t0 > 2500) {
      sawPrompt = true;
      return { downloadId: cur.id, saveAsShown: true, url: cur.finalUrl || cur.url, state: cur.state };
    }
    await sleep(300);
  }
  const [cur] = await chrome.downloads.search({ id: item.id });
  return { ...describeDownload(cur || item), saveAsShown: sawPrompt, note: 'Still downloading after 25 s.' };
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

async function uploadSet({ id, ref, files }) {
  const tabId = Number(id);
  const frameId = refFrame(ref);
  if (!Array.isArray(files) || !files.length) throw new Fail('INVALID_ARGUMENT', 'upload.set needs files.');
  const list = [];
  for (const f of files) {
    const entry = incoming.get(f.transfer);
    if (!entry || !entry.done || entry.parts.some(p => p == null)) throw new Fail('UPLOAD_FAILED', `The bytes of ${f.name} did not all arrive.`);
    const key = `${f.transfer}`;
    for (let i = 0; i < entry.parts.length; i++) {
      await page(tabId, 'uploadPart', { key, part: entry.parts[i], index: i, total: entry.parts.length }, frameId);
    }
    incoming.delete(f.transfer);
    list.push({ key, name: f.name, mime: f.mime });
  }
  await injectHooks(tabId, frameId);
  // Armed in its own call, so the page has taken the message before setFiles clicks.
  await page(tabId, 'prepare', { armMs: 3000 }, frameId);
  return page(tabId, 'setFiles', { ref, files: list }, frameId);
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

const watches = new Map(); // id -> { id, tabId, until, startUrl, startTitle, fired, waiters: [] }
let nextWatch = 1;

function persistWatches() {
  const plain = [...watches.values()].map(({ waiters, ...w }) => w);
  chrome.storage.session.set({ watches: plain, nextWatch }).catch(() => {});
}
chrome.storage.session.get(['watches', 'nextWatch']).then(v => {
  if (Array.isArray(v.watches)) for (const w of v.watches) if (!watches.has(w.id)) watches.set(w.id, { ...w, waiters: [] });
  if (v.nextWatch > nextWatch) nextWatch = v.nextWatch;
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
  const t = await getTab(id);
  if (!until || typeof until !== 'object' || !Object.keys(until).length) throw new Fail('INVALID_ARGUMENT', 'A watcher needs something to wait for.');
  const w = { id: `watch-${nextWatch++}`, tabId: t.id, until, startUrl: t.url, startTitle: t.title, fired: null, waiters: [], startedAt: Date.now() };
  watches.set(w.id, w);
  if (until.urlMatches && urlMatches(until.urlMatches, t.url)) fire(w, `the address already matches ${until.urlMatches}`, { url: t.url, title: t.title });
  if (!w.fired && needsPage(until)) await armPageWatch(w);
  persistWatches();
  return { watch: w.id, fired: !!w.fired, ...(w.fired ? { what: w.fired.what } : {}) };
}

async function watchWait({ watch, timeoutMs = 40000 }) {
  const w = watches.get(watch);
  if (!w) throw new Fail('INVALID_ARGUMENT', `No watcher ${watch}. It may have been stopped, or the browser restarted.`);
  const limit = Math.min(Math.max(Number(timeoutMs) || 0, 0), 50000);
  const end = Date.now() + limit;
  while (!w.fired && Date.now() < end) {
    await new Promise(resolve => {
      w.waiters.push(resolve);
      setTimeout(resolve, Math.min(1000, Math.max(0, end - Date.now())));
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
  const w = watches.get(watch);
  watches.delete(watch);
  persistWatches();
  if (w && !w.fired) page(w.tabId, 'watchStop', { watch }, refFrame(w.until.ref || w.until.refGone), 4000).catch(() => {});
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
  async 'page.find'({ id, query }) {
    return page(Number(id), 'find', { query });
  },
  'page.act': act,
  async 'page.rect'({ id, ref }) {
    const r = await page(Number(id), 'rect', { ref }, refFrame(ref));
    const { tab, window } = await windowOf(id);
    return { ...r, window, title: tab.title, tabActive: tab.active };
  },
  'page.screenshot': screenshot,
  'page.eval': evaluate,
  'watch.start': watchStart,
  'watch.wait': watchWait,
  'watch.stop': watchStop,
  'download.fetch': downloadFetch,
  'download.click': downloadClick,
  'upload.set': uploadSet,
  'file.chunk': async p => takeChunk(p),
  async 'login.prepare'({ id, ref }) {
    const r = await page(Number(id), 'focusField', { ref }, refFrame(ref));
    const { tab, window } = await windowOf(id);
    return { ...r, window, title: tab.title, tabActive: tab.active };
  },
  async 'extension.reload'() {
    setTimeout(() => chrome.runtime.reload(), 100);
    return { reloading: true };
  },
  async 'download.cancel'({ downloadId }) {
    await chrome.downloads.cancel(Number(downloadId));
    const [d] = await chrome.downloads.search({ id: Number(downloadId) });
    return { state: d ? d.state : 'gone' };
  },
  async 'extension.info'() {
    return { version: VERSION, id: chrome.runtime.id, browser: navigator.userAgent };
  },
};

// ---------- start ----------

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.alarms.create('ebu-keep-connected', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(a => {
  if (a.name === 'ebu-keep-connected' && !port) connect();
});
connect();
