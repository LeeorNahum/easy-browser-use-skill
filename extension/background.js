// The extension's service worker. It keeps one native messaging port to the
// easy-browser-use server (through the native host Chrome starts), answers the server's
// requests, and sends it tab, window, download and watcher events. The open port is
// also what keeps this worker alive.

const HOST = 'easy_browser_use';
// Changes with every change to any of the extension's files, so mixed versions show.
const BUILD = '4.0.0-2026-12-25.5';
const VERSION = chrome.runtime.getManifest().version;
const PAGE_TIMEOUT_MS = 20000;
// The folder this worker runs from, inside the extension, which its other files lie in too
const HERE = new URL('.', self.location.href).pathname.slice(1);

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
    stopAllTyping();
    // The steps under way ended with it, so their pages are let go
    parkAll();
    for (const [, pending] of outPending) pending.reject(new Fail('INTERNAL', `The connection to the server closed: ${reason}`));
    outPending.clear();
    scheduleReconnect(reason);
  });
  Promise.all([browserSession(), profileId()]).then(([session, profile]) => send({
    type: 'hello',
    browserSession: session,
    profile,
    userScripts: (lastScripts = scriptsAllowed()),
    extension: VERSION,
    build: BUILD,
    browser: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] || navigator.userAgent,
    id: chrome.runtime.id,
  }));
}

// One id per Chrome profile, made once. It stays the same through reloads, updates and restarts, so the
// server can tell the profile chosen for agents from any other that has the extension.
let profilePromise = null;
function profileId() {
  profilePromise ??= (async () => {
    const { profile } = await chrome.storage.local.get('profile').catch(() => ({}));
    if (profile) return profile;
    const made = `p${[...crypto.getRandomValues(new Uint8Array(8))].map(n => n.toString(16).padStart(2, '0')).join('')}`;
    await chrome.storage.local.set({ profile: made });
    return made;
  })();
  return profilePromise;
}

// Whether run_script can work now: true, false while the extension's Allow User Scripts switch or Developer
// mode is off, null where Chrome is too old to have it
let lastScripts;
function scriptsAllowed() {
  if (Number(/Chrome\/(\d+)/.exec(navigator.userAgent)?.[1] || 0) < 135) return null;
  try { return typeof chrome.userScripts?.execute === 'function'; } catch { return false; }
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
  // The program behind the host is gone, and the agents have their answers
  if (msg.type === 'server-gone') { stopAllTyping(); return; }
  if (msg.type !== 'request') return;
  const handler = OPS[msg.op];
  let typing;
  try {
    if (!handler) throw new Fail('UNSUPPORTED', `The extension has no op ${msg.op}.`);
    // deadline is when the server stops waiting for this request. Each op gets it as stopAt, and
    // nothing that changes Chrome or a page starts at or after it.
    if (!Number.isFinite(msg.deadline)) throw new Fail('INVALID_ARGUMENT', `The request for ${msg.op} came without a deadline.`);
    const stopAt = msg.deadline;
    beforeStop(stopAt);
    // The program sends an argument the agent left out as null, and an op's default covers only a missing one
    const params = Object.fromEntries(Object.entries(msg.params || {}).filter(([, v]) => v !== null));
    typing = await afterTyping(msg.op, params, stopAt);
    const result = await handler({ ...params, stopAt, ...(typing ? { typing } : {}) });
    send({ type: 'response', id: msg.id, ok: true, result: result ?? {} });
  } catch (e) {
    // The checks before a real click and a saved login do nothing in the page themselves
    const check = ['page.rect', 'page.hit', 'login.prepare'].includes(msg.op) || (msg.op === 'page.observe' && msg.params?.phase !== 'end');
    send({ type: 'response', id: msg.id, ok: false, error: errorOf(check && e.code === 'TIMEOUT' ? new Fail('EXPIRED', 'The page did not answer in time.') : e) });
  } finally { typing?.finish(); }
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
        id: w.id, focused: w.focused, state: w.state, type: w.type, incognito: w.incognito,
        left: w.left, top: w.top, width: w.width, height: w.height,
        tabs: (w.tabs || []).filter(t => !isStagePage(t)).sort((a, b) => a.index - b.index).map(tabInfo),
        ...(stages.has(w.id) ? { stage: true } : {}),
      })),
    };
  },

  // An agent's tab opens in the agents' window the caller holds, selected there so that Chrome draws it while it
  // loads. place 'user' opens it in the user's window instead, unselected, or in front of them.
  async 'tabs.open'({ url, place = 'agents', windowId, front = false, newWindow = false, noHelper = false, budgetMs = 25000, stopAt, open = 'open' }) {
    const target = url || 'about:blank';
    const t0 = Date.now();
    const deadline = Math.min(t0 + budgetMs, stopAt);
    await stagesLoaded;
    let tab;
    if (place === 'agents') {
      let held = windowId;
      if (held == null) {
        const taken = await stageTake({ noHelper, stopAt });
        if (taken.needsWindow) return taken;
        held = taken.windowId;
      }
      const s = stages.get(held);
      if (!s) throw new Fail('NO_WINDOW', 'The agents\' window is gone. Try once more.');
      // The program hears of this tab before anything else about it. Another one that opens here meanwhile is not the agent's.
      try {
        beforeStop(stopAt);
        // Chrome brings a window to the front when a tab opens selected in it, and not when one is selected afterwards
        const made = chrome.tabs.create({ url: target, windowId: held, active: false });
        s.opening = { open, made: made.then(t => t.id, () => null) };
        tab = await made;
        await chrome.tabs.update(tab.id, { active: true });
      } catch (e) {
        s.held = null; // free for the next one
        throw e;
      } finally { s.opening = null; }
      s.held = tab.id;
      working.add(tab.id);
    } else {
      const win = newWindow ? null : (await lastUserWindow())?.id;
      beforeStop(stopAt);
      tab = win == null
        ? (await chrome.windows.create({ url: target, focused: Boolean(front), type: 'normal' })).tabs[0]
        : await chrome.tabs.create({ url: target, windowId: win, active: Boolean(front) });
      sendEvent('tab.opened', { open, tab: tab.id, windowId: tab.windowId });
      await nowShown(tab.id);
      if (front) await bringForward(tab);
    }
    // Return within 10 s so the caller has the tab even when the page is slow.
    if (url) tab = await waitForLoad(tab.id, Math.max(0, Math.min(10000, deadline - Date.now()))).catch(() => tab);
    // Put the content script in now, so the agent's first read does not wait for it.
    if (tab.status === 'complete') ensureInjected(tab.id).catch(() => {});
    const chromeDownloads = await downloadsOfAddress(url, t0, tab, '', deadline);
    return { id: tab.id, windowId: tab.windowId, index: tab.index, url: tab.url || tab.pendingUrl || target, title: tab.title || '', status: tab.status, ...(chromeDownloads.length ? { chromeDownloads } : {}) };
  },

  async 'tabs.close'({ id, sure = false, stopAt }) {
    if (sure) return closeSurely(Number(id), stopAt);
    const t = await getTab(id);
    beforeStop(stopAt);
    // A tab the user was shown is one they may want back
    if (stages.has(t.windowId) || ((working.has(t.id) || byAgents.has(t.id)) && !shown.has(t.id))) await closeOurs([t.id]); else await chrome.tabs.remove(t.id);
    return {};
  },

  async 'tabs.navigate'({ id, url, action, wait = 'load', budgetMs = 40000, stopAt }) {
    const tabId = Number(id);
    const before = await getTab(tabId);
    const t0 = Date.now();
    const deadline = Math.min(t0 + budgetMs, stopAt);
    beforeStop(stopAt);
    if (url) await chrome.tabs.update(tabId, { url });
    else if (action === 'back') await stepInHistory(tabId, 'back', deadline);
    else if (action === 'forward') await stepInHistory(tabId, 'forward', deadline);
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

  // Puts a tab in the user's window: at the end of the tab bar and unselected, or in front of them
  async 'tabs.show'({ id, front = false, stopAt }) {
    await stagesLoaded;
    let t = await getTab(id);
    const w = await chrome.windows.get(t.windowId);
    beforeStop(stopAt);
    if (stages.has(t.windowId)) {
      const to = (await lastUserWindow())?.id;
      if (to == null) await chrome.windows.create({ tabId: t.id, focused: Boolean(front) });
      else await chrome.tabs.move(t.id, { windowId: to, index: -1 });
      homes.delete(t.id);
      t = await getTab(id);
      if (stages.has(t.windowId)) throw new Fail('INTERNAL', 'Chrome did not move the tab to the user\'s window.');
      await closeEmptyStages();
    }
    await nowShown(t.id);
    if (front) t = await bringForward(t);
    return { windowId: t.windowId, index: t.index, ...(w.type === 'popup' ? { popup: true } : {}) };
  },
};

// Known here before the program's marks say it
async function nowShown(id) {
  working.delete(id); byAgents.delete(id); shown.add(id);
  saveStages();
  await keepWhole(id);
}

async function bringForward(t) {
  const now = await chrome.tabs.update(t.id, { active: true });
  const w = await chrome.windows.get(now.windowId);
  await chrome.windows.update(w.id, { focused: true, ...(w.state === 'minimized' ? { state: 'normal' } : {}) });
  return now;
}

async function lastUserWindow() {
  const normal = (await chrome.windows.getAll({ windowTypes: ['normal'] })).filter(w => !w.incognito && !stages.has(w.id));
  const rank = id => { const i = focusOrder.indexOf(id); return i < 0 ? 1e6 : i; };
  return normal.sort((a, b) => (b.focused - a.focused) || rank(a.id) - rank(b.id))[0] || null;
}

// ---------- the agents' window ----------
// Chrome draws a page only while its tab shows in a window that shows. For a screenshot, a scroll, a drag or a
// video, an agent's tab is put in a window of the extension's own, which the server's desktop helper keeps
// hidden and puts on top fully transparent for that moment. Nothing is taken from the user's window: the tab was
// not selected there, and it goes back at once. An agent's tab stays there, so the user's tab bar changes once and
// not at every step, until it is kept or shown to the user.

const STAGE_HOLD_MS = 40000; // a hold nobody released is let go
const stages = new Map(); // window id -> { page: tab id of the extension's page, title, held: tab id or null, since }
const homes = new Map(); // tab id -> where one of the user's tabs, or one shown to them, belongs: { windowId, index, pinned, groupId, ... }
// Which tabs are agents' at work and which they showed the user, as the program says. It alone changes them. The copy
// here answers for the moment before the program does, and for a Chrome that starts again.
const working = new Set();
const shown = new Set();
const STAGE_URL = () => chrome.runtime.getURL(`${HERE}stage.html`);
const isStagePage = t => { const u = t.pendingUrl || t.url || ''; return u.startsWith(chrome.runtime.getURL('')) && /\/stage\.html(#|$)/.test(u); };

const saveStages = () => {
  const gone = noteMarks();
  const now = { stages: [...stages], homes: [...homes], working: [...working], shown: [...shown], byAgents: [...byAgents] };
  // Session storage is empty after the extension was reloaded or updated, while Chrome and its tabs go on
  browserSession().then(id => chrome.storage.local.set({ run: { id, ...now } })).catch(() => {});
  return Promise.all([chrome.storage.session.set(now), gone]).then(() => true, () => false);
};
// What was in the agents' windows, with addresses, for the next start: tab ids mean nothing then
let marksTimer = null;
let ending = false; // the user's last window closed, and what was written down then stays
let noted = true, noteRun = 0;
// What was read before a change is never written after it. Resolves once the last note is gone, and rejects when Chrome
// could not remove it.
function noteMarks() {
  clearTimeout(marksTimer);
  const run = ++noteRun;
  marksTimer = setTimeout(async () => {
    const inside = await insideNow();
    if (ending || run !== noteRun) return;
    noted = true;
    chrome.storage.local.set({ inside }).catch(() => {});
  }, 300);
  if (!noted || ending) return forgotten;
  noted = false;
  forgotten = chrome.storage.local.remove('inside').catch(e => { noted = true; throw e; });
  forgotten.catch(() => {});
  return forgotten;
}
let forgotten = Promise.resolve();
// Chrome lists the last 25 tabs and windows that closed, and reopening one gives the newest. Agents' own are in that list
// too, and Chrome has no way to leave one out. So it is known here which are theirs. When the user reopens the newest and
// that was an agents' one, it closes again and the newest of the user's own opens instead. One of theirs that Chrome
// dropped because the list was full of agents' opens by its address.
let closedList = [], closedLoaded = null, closedQueue = Promise.resolve(); // Chrome's list as it was last: { id, urls, ours }
let strayAt = 0; // when a window of the agents' last came back by itself
const pushedOut = []; // addresses of the user's own that fell off its end
const closesNow = []; // { url, at }: agents' tabs being closed
async function closeOurs(ids) {
  for (const id of ids) {
    const t = await chrome.tabs.get(id).catch(() => null);
    if (t) closesNow.push({ url: t.url || t.pendingUrl || '', at: Date.now() });
    await chrome.tabs.remove(id);
  }
}
// For a close no agent waits for. A page that asks before it is left holds Chrome's own close up without end, and nobody
// sees it ask. A discarded tab asks nothing. It has to be an agents' tab by the marks here, whatever the program says.
const renumbered = new Map(); // tab id -> the one Chrome gave the same tab when it was discarded
async function closeSurely(id, stopAt) {
  await stagesLoaded;
  const t = await getTab(renumbered.get(id) ?? id);
  const allowed = () => {
    if (!(working.has(id) || byAgents.has(id)) || shown.has(id) || homes.has(id)) throw new Fail('TAB_NOT_OWNED', `t${id} is not a tab agents work in, so it stays.`);
    beforeStop(stopAt);
  };
  allowed();
  let now = t.id;
  if (!t.discarded) {
    const swap = (added, removed) => { if (removed === t.id) now = added; };
    chrome.tabs.onReplaced.addListener(swap);
    try {
      let done = await chrome.tabs.discard(t.id).catch(() => null);
      const page = stages.get(t.windowId)?.page;
      if (!done && page != null) { // perhaps because it is the one selected there
        await chrome.tabs.update(page, { active: true }).catch(() => {});
        allowed();
        done = await chrome.tabs.discard(t.id).catch(() => null);
      }
      if (done && now === t.id) now = done.id;
    } finally { chrome.tabs.onReplaced.removeListener(swap); }
    if (now !== t.id) {
      renumbered.set(id, now); byAgents.add(now); working.add(now);
      for (const s of stages.values()) if (s.held === t.id) s.held = now;
    }
  }
  const mark = { url: t.url || t.pendingUrl || '', at: 0 };
  closesNow.push(mark);
  // Chrome refuses for a moment while the user drags a tab
  let ask = true, gone = false;
  for (const end = Math.min(Date.now() + 8000, stopAt - 300); !gone && Date.now() < end;) {
    if (ask) { allowed(); ask = false; mark.at = Date.now(); chrome.tabs.remove(now).catch(() => { ask = true; }); }
    await sleep(30);
    gone = !await chrome.tabs.get(now).catch(() => null);
  }
  if (!gone) throw new Fail('INTERNAL', `Chrome did not close t${id}.`);
  // Under its old number Chrome never says that it closed
  if (now !== id) {
    renumbered.delete(id); byAgents.delete(id); working.delete(id);
    sendEvent('tab.removed', { tab: id, windowId: t.windowId, windowClosing: false });
    onTabGoneForWatches(id);
    saveStages();
  }
  return {};
}
const lookAtClosed = () => (closedQueue = closedQueue.then(async () => {
  await (closedLoaded ??= chrome.storage.session.get('closed').then(v => { if (v.closed) { closedList = v.closed.list; pushedOut.push(...v.closed.pushedOut); } }, () => {}));
  const before = closedList, full = 25;
  const found = await chrome.sessions.getRecentlyClosed().catch(() => null);
  if (!found) return;
  const now = found.map(x => ({ id: (x.tab ?? x.window).sessionId, urls: x.tab ? [x.tab.url] : x.window.tabs.map(t => t.url) }));
  for (const x of now) {
    const old = before.find(y => y.id === x.id);
    const i = old ? -1 : closesNow.findIndex(c => x.urls.includes(c.url) && Date.now() - c.at < 5000);
    if (i >= 0) closesNow.splice(i, 1);
    x.ours = old ? old.ours : i >= 0 || x.urls.some(u => u.startsWith(chrome.runtime.getURL('')) && /\/stage\.html(#|$)/.test(u));
  }
  const gone = before.filter(x => !now.some(y => y.id === x.id));
  for (const x of gone) if (!x.ours && before.indexOf(x) > 0 && now.length >= full) { pushedOut.push(...x.urls); pushedOut.splice(0, pushedOut.length - full); }
  // Several gone at once and nothing new: the user cleared them, and what they cleared does not come back
  if (gone.length > 1 && now.every(x => before.some(y => y.id === x.id))) pushedOut.length = 0;
  closedList = now;
  chrome.storage.session.set({ closed: { list: closedList, pushedOut } }).catch(() => {});
  // The newest went, and nothing pushed it out: the user reopened it, or deleted it from their history. Any other they
  // chose from the list by itself.
  const newest = before[0];
  if (newest?.ours && gone.includes(newest)) await giveTheirsBack(newest);
}).catch(e => console.warn('easy-browser-use: the list of closed tabs:', e.message)));
async function giveTheirsBack(opened) {
  // Only when it is really seen to come back. A window of the agents' is closed by clearStrayStages.
  const stage = opened.urls.some(u => u.includes('/stage.html'));
  // Never one of the user's or one they were shown. With a second tab at that address nobody can say for certain which
  // came back, and one tab too many is better than one of theirs closed.
  const reopened = all => {
    const [t, ...others] = all.filter(t => opened.urls.includes(t.url || t.pendingUrl) && !working.has(t.id));
    return t && !others.length && !shown.has(t.id) && !homes.has(t.id) && recentTabs.some(r => r.id === t.id && Date.now() - r.at < 3000 && r.by == null) ? t : null;
  };
  let back = false;
  for (const end = Date.now() + 1500; !back && Date.now() < end; await sleep(30)) {
    const all = await chrome.tabs.query({}).catch(() => []);
    const t = stage ? all.find(t => isStagePage(t) && stages.has(t.windowId) && stages.get(t.windowId).page !== t.id)
      : reopened(all);
    back = Boolean(t) || (stage && Date.now() - strayAt < 3000);
    if (!t) continue;
    byAgents.add(t.id); // it is no link from outside either
    await closeOurs([t.id]).catch(() => {});
  }
  if (!back) { pushedOut.length = 0; return; }
  if (stage) await sleep(300);
  const theirs = closedList.find(x => !x.ours);
  if (theirs) await chrome.sessions.restore(theirs.id).catch(() => {});
  else if (pushedOut.length) {
    const url = pushedOut.pop(), win = (await lastUserWindow())?.id;
    await (win == null ? chrome.windows.create({ url }) : chrome.tabs.create({ url, windowId: win, active: true })).catch(() => {});
  }
}
chrome.sessions.onChanged.addListener(lookAtClosed);
lookAtClosed();
// Each agents' window by its mark, with its tabs in order
async function insideNow() {
  const inside = {};
  for (const [windowId, s] of stages) {
    const row = (await chrome.tabs.query({ windowId }).catch(() => [])).filter(t => !isStagePage(t)).sort((x, y) => x.index - y.index);
    inside[markOf(s)] = row.map(t => ({ url: t.url || t.pendingUrl || '', working: working.has(t.id) && !homes.has(t.id) }));
  }
  return inside;
}
const markOf = s => s.title.split(' ').pop();
for (const event of ['onRemoved', 'onMoved', 'onAttached']) chrome.tabs[event].addListener(() => { if (stages.size) noteMarks(); });
chrome.tabs.onUpdated.addListener((_, change, t) => { if (change.url && stages.has(t.windowId)) noteMarks(); });
// Chrome's Memory Saver empties tabs nobody looks at, and with one the user was shown goes what they wrote in it
const keepWhole = id => chrome.tabs.update(id, { autoDiscardable: false }).catch(() => {});
async function setMarks({ working: w = [], shown: s = [] }) {
  await stagesLoaded;
  working.clear(); shown.clear();
  for (const id of w) working.add(Number(id));
  for (const id of s) { shown.add(Number(id)); keepWhole(Number(id)); }
  // The program can be late with a tab an agent's page opened. It stays one until the program names it.
  for (const id of byAgents) if (working.has(id) || shown.has(id)) byAgents.delete(id); else working.add(id);
  await saveStages();
  return {};
}
const stagesLoaded = (async () => {
  let v = await chrome.storage.session.get(['stages', 'homes', 'working', 'shown', 'byAgents']).catch(() => ({}));
  if (!v.stages) {
    const { run } = await chrome.storage.local.get('run').catch(() => ({}));
    if (run && run.id === await browserSession()) v = run;
  }
  for (const id of v.working || []) working.add(id);
  for (const id of v.shown || []) shown.add(id);
  for (const id of v.byAgents || []) byAgents.add(id);
  for (const [k, h] of v.homes || []) if (!homes.has(k)) homes.set(k, h);
  for (const [k, s] of v.stages || []) if (!stages.has(k) && await chrome.windows.get(k).then(() => true, () => false)) stages.set(k, { ...s, held: null });
  await clearStrayStages();
})().catch(() => {});
// Whatever a step that is over left behind: the window's own page shows again, and the user's tabs go home
async function parkAll() {
  await stagesLoaded;
  for (const [windowId, s] of stages) {
    s.held = null;
    // A reload of the extension closes its pages
    const page = (await chrome.tabs.query({ windowId }).catch(() => [])).find(isStagePage) ?? await chrome.tabs.create({ windowId, url: `${STAGE_URL()}#${markOf(s)}`, index: 0, active: false }).catch(() => null);
    if (!page) continue;
    s.page = page.id;
    await chrome.tabs.update(page.id, { active: true }).catch(() => {});
  }
  for (const [tabId, h] of [...homes]) await (h.outside ? showOutside(tabId) : goHome(tabId)).catch(() => {});
  saveStages();
}
stagesLoaded.then(() => { if (stages.size || homes.size) parkAll(); });

// A window of the agents' that Chrome opened again after a restart or crash. Tab ids mean nothing then, and an address
// can be the user's as well. So agents' tabs close only when the window came back just as it was noted, tab for tab.
// Otherwise every tab in it goes to the user. When it came back in the place of the user's last window, their pages
// open again first.
async function clearStrayStages() {
  const strays = (await chrome.tabs.query({}).catch(() => [])).filter(t => isStagePage(t) && !stages.has(t.windowId));
  if (!strays.length) return;
  strayAt = Date.now();
  const { lastWindow, inside = {} } = await chrome.storage.local.get(['lastWindow', 'inside']).catch(() => ({}));
  await chrome.storage.local.remove(['lastWindow', 'inside']).catch(() => {});
  const ordinary = async () => (await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => [])).find(w => !w.incognito && !stages.has(w.id) && !strays.some(s => s.windowId === w.id));
  if (lastWindow?.length && !(await ordinary())) await reopenLast(lastWindow);
  for (const t of strays) {
    const row = (await chrome.tabs.query({ windowId: t.windowId }).catch(() => [])).filter(x => x.id !== t.id && !isStagePage(x)).sort((x, y) => x.index - y.index);
    const mark = x => (x.pendingUrl || x.url).split('#')[1];
    const noted = inside[mark(t)] ?? [];
    const same = strays.filter(x => mark(x) === mark(t)).length === 1 && noted.length === row.length && row.every((x, i) => (x.url || x.pendingUrl) === noted[i].url);
    const theirs = same ? row.filter((_, i) => noted[i].working) : [];
    if (theirs.length) await closeOurs(theirs.map(x => x.id)).catch(() => {});
    const others = row.filter(x => !theirs.includes(x));
    // With no other window to go to, this one stays as an ordinary window without the extension's page
    const to = others.length ? await ordinary() : null;
    if (to) await chrome.tabs.move(others.map(x => x.id), { windowId: to.id, index: -1 }).catch(() => {});
    await closeOurs([t.id]).catch(() => {});
  }
}
// Chrome keeps the windows closed last, with each tab's history. Where it no longer has this one, the addresses open.
async function reopenLast(tabs) {
  const urls = tabs.map(t => t.url);
  const closed = await chrome.sessions.getRecentlyClosed().catch(() => []);
  const same = closed.find(s => s.window && s.window.tabs.length === urls.length && s.window.tabs.every((t, i) => t.url === urls[i]))
    || (urls.length === 1 && closed.find(s => s.tab && s.tab.url === urls[0]));
  if (same && await chrome.sessions.restore((same.window || same.tab).sessionId).then(() => true, () => false)) return;
  const w = await chrome.windows.create({ url: urls, focused: true }).catch(() => null);
  for (const [i, t] of (w ? tabs : []).entries()) if (w.tabs[i] && (t.pinned || t.active)) await chrome.tabs.update(w.tabs[i].id, { ...(t.pinned ? { pinned: true } : {}), ...(t.active ? { active: true } : {}) }).catch(() => {});
}
let making = 0; // windows of the agents' being made now
chrome.tabs.onUpdated.addListener((_, change, t) => { if (change.url && isStagePage(t) && !making) stagesLoaded.then(() => { if (!stages.has(t.windowId)) clearStrayStages(); }); });

let stageQueue = Promise.resolve(); // one change to the set of windows at a time
const inStageQueue = run => { const r = stageQueue.then(run, run); stageQueue = r.catch(() => {}); return r; };

// bounds is where the window in front covers it, for the moment before the helper has it out of sight
async function newStage(noHelper, bounds, state) {
  const mark = [...crypto.getRandomValues(new Uint8Array(4))].map(n => n.toString(16).padStart(2, '0')).join('');
  making++;
  let w;
  // Asked for minimized and unfocused at once, Chrome shows it at its ordinary size first
  const make = at => chrome.windows.create({ url: `${STAGE_URL()}#${mark}`, type: 'normal', ...(at.state ? {} : { focused: false }), ...at });
  try { w = await (bounds || state ? make({ ...bounds, ...(state ? { state } : {}) }).catch(() => make({})) : make({})); } catch (e) { making--; throw e; }
  const s = { page: w.tabs[0].id, title: `Easy Browser Use ${mark}`, held: null, since: 0 };
  stages.set(w.id, s);
  making--;
  // The helper puts it out of sight. Minimizing would make Windows bring another window to the front, so that is
  // only for a computer without the helper.
  if (noHelper) await chrome.windows.update(w.id, { state: 'minimized' }).catch(() => {});
  for (let i = 0; i < 40 && (await chrome.tabs.get(s.page).catch(() => ({}))).title !== s.title; i++) await sleep(50);
  saveStages();
  return w.id;
}

async function pageShows(tabId) {
  try {
    const [r] = await withTimeout(chrome.scripting.executeScript({ target: { tabId }, func: () => document.visibilityState, injectImmediately: true }), 3000, 'The page');
    return r.result === 'visible';
  } catch { return null; }
}

const windowInfo = async windowId => {
  const w = await chrome.windows.get(windowId, { populate: true });
  return { id: w.id, left: w.left, top: w.top, width: w.width, height: w.height, state: w.state, activeTabTitle: w.tabs.find(t => t.active)?.title || '', tabs: w.tabs.map(t => t.title || '') };
};

// Holds an agents' window for one step: for a tab that has to be drawn, or with no id for one about to open
async function stageTake({ id = null, agentTab = true, noHelper = false, stopAt }) {
  await stagesLoaded;
  const tabId = id == null ? null : Number(id);
  // Asked again while it holds one, a tab keeps it for another while
  const held = tabId == null ? null : stageOf(tabId);
  if (held) { held[1].since = Date.now(); return { onScreen: false, windowId: held[0], window: { title: held[1].title, own: false } }; }
  let from = null;
  if (tabId != null) {
    const t = await getTab(tabId);
    const w = await chrome.windows.get(t.windowId);
    from = t.windowId;
    if (!stages.has(w.id)) {
      if (t.active && w.state !== 'minimized') {
        const shows = await pageShows(tabId);
        if (shows === true || (shows === null && w.focused)) return { onScreen: true };
      }
      // A sign-in popup stays a window of its own, which keeps the tie to the page that opened it
      if (w.type === 'popup') return { onScreen: false, popup: true, window: { ...(await windowInfo(w.id)), own: !agentTab } };
      // The tab selected in the user's window is drawn where it is, whoever's it is
      if (t.active) return { onScreen: false, window: { ...(await windowInfo(w.id)), own: true } };
    }
  }
  return inStageQueue(async () => {
    beforeStop(stopAt);
    const now = Date.now();
    for (const s of stages.values()) if (s.held && now - s.since > STAGE_HOLD_MS) s.held = null;
    let windowId = stages.has(from) && !stages.get(from).held ? from : null;
    for (const [k, s] of stages) if (windowId == null && !s.held && (await chrome.windows.get(k).then(() => true, () => false))) windowId = k;
    if (windowId == null && !noHelper) return { needsWindow: true };
    windowId ??= await newStage(true);
    const s = stages.get(windowId);
    Object.assign(s, { held: tabId ?? 'open', since: now, agent: agentTab, noHelper });
    // Its own page shows while nobody uses it, so the helper finds the window by a title only it has
    await chrome.tabs.update(s.page, { active: true });
    if (noHelper) await chrome.windows.update(windowId, { state: 'normal', focused: false });
    saveStages();
    return { onScreen: false, windowId, window: { title: s.title, own: false } };
  });
}

const picked = new Map(); // tab id -> where and when it was last selected
const stageOf = tabId => [...stages].find(([, s]) => s.held === tabId);

async function stageShow({ id, stopAt }) {
  const tabId = Number(id);
  const held = stageOf(tabId);
  if (held) {
    const [windowId] = held;
    const t = await getTab(tabId);
    // The user went to this tab since, whoever's it is, so it stays where they look at it
    const stays = async () => { held[1].held = null; saveStages(); return { visible: Boolean(await pageShows(tabId)) }; };
    if (t.windowId !== windowId && t.active) return stays();
    // Or goes to it while it is being moved. Chrome says so before it says that the move is done.
    const began = Date.now();
    const wanted = () => { const p = picked.get(tabId); return Boolean(p && p.windowId === t.windowId && p.at >= began); };
    const move = async () => {
      if (wanted() || (await getTab(tabId)).active) return false;
      await chrome.tabs.move(tabId, { windowId, index: -1 });
      return !wanted();
    };
    if (t.windowId !== windowId && held[1].agent) {
      beforeStop(stopAt);
      working.add(tabId);
      if (!await move()) {
        if ((await getTab(tabId)).windowId !== t.windowId) await chrome.tabs.move(tabId, { windowId: t.windowId, index: t.index });
        await chrome.tabs.update(tabId, { active: true });
        return stays();
      }
    } else if (t.windowId !== windowId) {
      beforeStop(stopAt);
      const row = await wholeRow(t.windowId);
      const at = row.indexOf(tabId);
      const group = t.groupId > -1 && chrome.tabGroups ? await chrome.tabGroups.get(t.groupId).then(g => ({ title: g.title, color: g.color, collapsed: g.collapsed }), () => null) : null;
      homes.set(tabId, { windowId: t.windowId, index: t.index, before: row.slice(0, at).reverse(), after: row.slice(at + 1), pinned: t.pinned, groupId: t.groupId, group });
      // On record before the tab leaves its place
      if (!(await saveStages())) { homes.delete(tabId); throw new Fail('INTERNAL', 'Chrome could not keep a record of where the tab belongs, so it was not moved.'); }
      if (!await move()) {
        if ((await getTab(tabId)).windowId !== t.windowId) await goHome(tabId); else homes.delete(tabId);
        await chrome.tabs.update(tabId, { active: true });
        return stays();
      }
    }
    await chrome.tabs.update(tabId, { active: true });
    saveStages();
  }
  for (const end = Date.now() + 700; Date.now() < end; await sleep(30)) if (await pageShows(tabId) === true) {
    await page(tabId, 'drawn', {}, 0, 4000).catch(() => {});
    return { visible: true };
  }
  // Chrome's own error page takes no script and cannot say whether it shows
  return { visible: Boolean(await frameError(tabId)) };
}

async function stageRelease({ id = null, windowId: at = null }) {
  const tabId = id == null ? null : Number(id);
  const held = tabId != null ? stageOf(tabId) : stages.has(Number(at)) ? [Number(at), stages.get(Number(at))] : undefined;
  if (!held) return {};
  const [windowId, s] = held;
  // All frames at once, and no page can hold this up
  if (tabId != null) await Promise.race([sleep(300), chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, args: [BUILD], func: build => { globalThis.__ebu?.handle({ op: 'quiet', params: { ms: 1500 }, build }); } }).catch(() => {})]);
  await chrome.tabs.update(s.page, { active: true }).catch(() => {});
  if (s.noHelper) await chrome.windows.update(windowId, { state: 'minimized' }).catch(() => {});
  s.held = null;
  if (homes.has(tabId)) { try { await goHome(tabId); } catch { await sleep(300); await goHome(tabId).catch(() => setTimeout(tidyStages, 2000)); } }
  saveStages();
  return {};
}

// The tabs of a window in order, with those that are away for a moment in their places
async function wholeRow(windowId) {
  const row = (await chrome.tabs.query({ windowId })).sort((x, y) => x.index - y.index).map(x => x.id);
  for (const [id, h] of homes) if (h.windowId === windowId && !row.includes(id)) row.splice(placeIn(row, h), 0, id);
  return row;
}
// Where in a row of tab ids a tab belongs: after its nearest old neighbor on the left, or before the one on the right
function placeIn(row, h) {
  const left = (h.before || []).find(x => row.includes(x)), right = (h.after || []).find(x => row.includes(x));
  return left != null ? row.indexOf(left) + 1 : right != null ? row.indexOf(right) : Math.min(h.index, row.length);
}

// Puts one of the user's tabs back in the window it came from, unselected, between its old neighbors and in its
// group. The page is moved, never reloaded. The record of its home stays until
// the tab is seen there.
let homeQueue = Promise.resolve(); // one tab goes home at a time, so order and groups hold
function goHome(tabId) { const r = homeQueue.then(() => takeHome(tabId)); homeQueue = r.catch(() => {}); return r; }
async function takeHome(tabId) {
  await stagesLoaded;
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (!t) { homes.delete(tabId); return; }
  if (!stages.has(t.windowId)) { homes.delete(tabId); saveStages(); return; }
  const h = homes.get(tabId);
  if (!h) return;
  const there = h.windowId == null ? null : await chrome.windows.get(h.windowId).catch(() => null);
  const to = there && there.type === 'normal' ? there.id : (await lastUserWindow())?.id;
  if (to == null) {
    // The user closed every window meanwhile, so their tab gets one
    await chrome.windows.create({ tabId, focused: false });
  } else {
    let index = -1;
    if (to === h.windowId) {
      const row = (await chrome.tabs.query({ windowId: to })).sort((x, y) => x.index - y.index).map(x => x.id);
      index = placeIn(row, h);
    }
    await chrome.tabs.move(tabId, { windowId: to, index: h.pinned ? -1 : index });
    if (h.pinned) { await chrome.tabs.update(tabId, { pinned: true }).catch(() => {}); if (index >= 0) await chrome.tabs.move(tabId, { index }).catch(() => {}); }
    if (h.groupId > -1 && to === h.windowId) {
      const joined = await chrome.tabs.group({ groupId: h.groupId, tabIds: tabId }).then(() => true, () => false);
      // Chrome drops a group with its last tab, so that one is made again
      if (!joined) {
        const made = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId: to } }).catch(() => null);
        if (made != null) {
          // The rest of the group, still away, comes back into this one
          for (const other of homes.values()) if (other.windowId === h.windowId && other.groupId === h.groupId && other !== h) other.groupId = made;
          if (h.group) await chrome.tabGroups?.update(made, h.group).catch(() => {});
        }
      }
    }
  }
  const now = await chrome.tabs.get(tabId).catch(() => null);
  if (now && stages.has(now.windowId)) throw new Fail('INTERNAL', `Tab ${tabId} could not be put back in its window yet.`);
  homes.delete(tabId);
  saveStages();
  await closeEmptyStages();
}

// Chrome opens a link from another program in the window it used last, which can be the agents' one after a real
// click there. No page asked for such a tab, so it is the user's: it goes to their window and shows there.
// Tabs a step of an agent's opened. Kept here apart from the program's list, which can name them late.
const byAgents = new Set();
let openingForAgent = 0; // tabs being opened here for an agent, which have no id yet
chrome.tabs.onRemoved.addListener(id => { byAgents.delete(id); });
chrome.tabs.onCreated.addListener(async t => {
  await stagesLoaded;
  if (!stages.has(t.windowId) || isStagePage(t) || working.has(t.id)) return;
  await sleep(250); // Chrome names the page that opened a tab a moment later
  // And whose doing that was takes a few looks. However long, it is settled before this tab is taken for a link from outside
  const known = recentTabs.find(r => r.id === t.id);
  for (const end = Date.now() + 10000; (openingForAgent || (known?.from != null && !known.sure)) && Date.now() < end;) await sleep(20);
  if (byAgents.has(t.id) || working.has(t.id) || homes.has(t.id) || !stages.has((await chrome.tabs.get(t.id).catch(() => ({}))).windowId)) return;
  homes.set(t.id, { windowId: (await lastUserWindow())?.id ?? null, index: 1e6, outside: true });
  saveStages();
  await showOutside(t.id);
});
async function showOutside(tabId) {
  for (let i = 0; i < 5; i++) {
    try {
      await goHome(tabId);
      const t = await chrome.tabs.update(tabId, { active: true });
      await chrome.windows.update(t.windowId, { focused: true });
      return;
    } catch { await sleep(400); }
  }
}

// What a worker that slept or a caller that died left undone: holds nobody released, and the user's own tabs
async function tidyStages() {
  await stagesLoaded;
  for (const s of stages.values()) if (s.held && Date.now() - s.since > STAGE_HOLD_MS) { const id = s.held; await stageRelease({ id }).catch(() => {}); }
  for (const [tabId, h] of [...homes]) if (!stageOf(tabId)) await (h.outside ? showOutside(tabId) : goHome(tabId)).catch(() => {});
  await closeEmptyStages();
}

// One that Chrome made only after the caller had given up. Nobody else can have it yet.
async function closeEmptyStage(windowId) {
  stages.delete(windowId);
  saveStages();
  await chrome.windows.remove(windowId).catch(() => {});
}
const closeEmptyStages = () => inStageQueue(async () => {
  for (const [windowId, s] of [...stages]) {
    if (s.held) continue;
    const tabs = await chrome.tabs.query({ windowId }).catch(() => []);
    if (tabs.some(t => t.id !== s.page)) continue;
    stages.delete(windowId);
    await closeOurs([s.page]).catch(() => chrome.windows.remove(windowId).catch(() => {}));
  }
  saveStages();
});

chrome.tabs.onRemoved.addListener(tabId => {
  homes.delete(tabId);
  for (const s of stages.values()) if (s.held === tabId) s.held = null;
  if (stages.size) closeEmptyStages();
});
// The user closed their last window: the agents' window goes too, so Chrome ends as it would without it
const popups = new Set(); // popup windows, whose end says nothing about the user's own
chrome.windows.getAll({ windowTypes: ['popup'] }).then(all => { for (const w of all) popups.add(w.id); }, () => {});
chrome.windows.onCreated.addListener(w => { if (w.type === 'popup') popups.add(w.id); });
chrome.windows.onRemoved.addListener(async id => {
  await stagesLoaded;
  if (popups.delete(id)) return;
  if (stages.delete(id) || !stages.size) { saveStages(); return; }
  const rest = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  if (!rest.length || !rest.every(w => stages.has(w.id))) return;
  // Chrome takes the window that closes last for the one to open again next time, and that is now the agents' own.
  // So the user's pages are noted, and come back in its place when Chrome opens it.
  const mine = userRows.get(id);
  ending = true;
  await chrome.storage.local.set({ inside: await insideNow(), ...(mine?.length ? { lastWindow: mine } : {}) }).catch(() => {});
  // Any tab in there that is not known to be an agent's gets a window of its own first
  const inside = [];
  for (const w of rest) inside.push(...await chrome.tabs.query({ windowId: w.id }).catch(() => []));
  for (const t of inside) if (!isStagePage(t) && (homes.has(t.id) || !working.has(t.id))) {
    if (!homes.has(t.id)) homes.set(t.id, { windowId: null, index: 0 });
    await goHome(t.id).catch(() => {});
  }
  const left = await chrome.windows.getAll({ windowTypes: ['normal'], populate: true }).catch(() => []);
  for (const w of left) if (stages.has(w.id) && w.tabs.every(t => isStagePage(t) || (working.has(t.id) && !homes.has(t.id)))) chrome.windows.remove(w.id).catch(() => {});
});

// The addresses in each of the user's windows, as they were a moment ago
const userRows = new Map(); // window id -> [{ url, pinned, active }]
let rowsTimer = null;
function noteRows() {
  clearTimeout(rowsTimer);
  rowsTimer = setTimeout(async () => {
    const wins = await chrome.windows.getAll({ windowTypes: ['normal'], populate: true }).catch(() => []);
    for (const w of wins) if (!w.incognito && !stages.has(w.id)) userRows.set(w.id, w.tabs.map(t => ({ url: t.url || t.pendingUrl || '', pinned: t.pinned, active: t.active })).filter(t => t.url));
  }, 400);
}
chrome.tabs.onUpdated.addListener((_, change) => { if (change.url) noteRows(); });
chrome.tabs.onActivated.addListener(noteRows);
chrome.tabs.onRemoved.addListener((_, info) => { if (!info.isWindowClosing) noteRows(); });
noteRows();

// ---------- zoom ----------
// For one tab only. Chrome drops it at each navigation, so it is set again.

const zooms = new Map(); // tab id -> factor
chrome.storage.session.get('zooms').then(v => { if (Array.isArray(v.zooms)) for (const [k, z] of v.zooms) if (!zooms.has(k)) zooms.set(k, z); }).catch(() => {});
async function setZoom({ id, percent, stopAt }) {
  const t = await getTab(id);
  const p = Number(percent);
  if (!(p >= 25 && p <= 500)) throw new Fail('INVALID_ARGUMENT', 'zoom is a percentage from 25 to 500.');
  beforeStop(stopAt);
  if (p === 100) {
    if (zooms.delete(t.id)) { await chrome.tabs.setZoom(t.id, 0).catch(() => {}); await chrome.tabs.setZoomSettings(t.id, { mode: 'automatic', scope: 'per-origin' }).catch(() => {}); }
  } else {
    await chrome.tabs.setZoomSettings(t.id, { mode: 'automatic', scope: 'per-tab' });
    await chrome.tabs.setZoom(t.id, p / 100);
    zooms.set(t.id, p / 100);
  }
  chrome.storage.session.set({ zooms: [...zooms] }).catch(() => {});
  return { percent: Math.round(100 * await chrome.tabs.getZoom(t.id)) };
}
chrome.tabs.onUpdated.addListener((tabId, change) => {
  const z = change.status && zooms.get(tabId);
  if (z) chrome.tabs.setZoomSettings(tabId, { mode: 'automatic', scope: 'per-tab' }).then(() => chrome.tabs.setZoom(tabId, z)).catch(() => {});
});
chrome.tabs.onRemoved.addListener(tabId => { zooms.delete(tabId); acting.delete(tabId); touched.delete(tabId); working.delete(tabId); shown.delete(tabId); });

// page.observe: arm the same hooks around a click someone else makes (the desktop
// helper's real click), then report the same effect act reports.
const observations = new Map();
async function observe({ id, ref, phase, marksPress = false, transfer, dialogs, waitDownloadMs, stopAt }) {
  const tabId = Number(id);
  const frameId = refFrame(ref);
  if (phase === 'press' || phase === 'pressed') {
    const o = observations.get(tabId);
    if (o) o.pressUntil = phase === 'press' ? Infinity : Date.now() + 300;
    return {};
  }
  if (phase === 'start') {
    await arrived(tabId, stopAt, frameId);
    const arm = { ms: 20000, dialogs: dialogs === 'accept' ? 'accept' : 'dismiss' };
    let before;
    try {
      before = await page(tabId, 'observeStart', { arm, ref }, frameId);
    } catch (e) {
      if (e.code !== 'NEED_HOOKS') throw e;
      await injectHooks(tabId, frameId);
      before = await page(tabId, 'observeStart', { arm, ref }, frameId);
    }
    await startsActing(tabId, frameId, Date.now() + 30000);
    observations.set(tabId, { tabBefore: await getTab(tabId), t0: Date.now(), before, frameId, marksPress, pressUntil: 0 });
    return { observing: true };
  }
  if (phase === 'end') {
    const o = observations.get(tabId);
    if (!o) throw new Fail('INVALID_ARGUMENT', 'page.observe end came without a start for this tab.');
    observations.delete(tabId);
    return collect({ tabId, frameId: o.frameId, tabBefore: o.tabBefore, t0: o.t0, did: { realClick: true, ...(o.before.mayDownload ? { mayDownload: true } : {}) }, before: o.before,
      params: { transfer, waitDownloadMs, stopAt }, deadline: Date.now() + Math.min(20000, (stopAt - Date.now()) * 0.8), isClick: true });
  }
  throw new Fail('INVALID_ARGUMENT', 'page.observe needs phase start or end.');
}

// Chrome's own Back and Forward find nowhere to go when nobody ever clicked in the pages behind, as in most tabs of
// agents'. The page's own history takes the step anyway. Only where no script runs, such as on Chrome's error page, Chrome
// is asked, and at once. It is never asked after the page was, so no step is taken twice.
async function stepInHistory(tabId, way, stopAt) {
  let went = false;
  const seen = d => { if (d.tabId === tabId) went = true; }; // a frame can be what goes back
  const events = [chrome.webNavigation.onBeforeNavigate, chrome.webNavigation.onCommitted, chrome.webNavigation.onHistoryStateUpdated, chrome.webNavigation.onReferenceFragmentUpdated];
  for (const e of events) e.addListener(seen);
  try {
    let asked = null;
    // The page can be gone before it answers, so the answer is not waited for beyond the step itself
    chrome.scripting.executeScript({ target: { tabId }, func: (step, by) => { if (Date.now() < by) history[step](); }, args: [way, Math.min(Date.now() + 2500, stopAt)], injectImmediately: true }).then(() => { asked = true; }, () => { asked ??= false; });
    for (const end = Math.min(Date.now() + 2500, stopAt); !went && asked !== false && Date.now() < end;) await sleep(30);
    if (!went && asked === null) throw new Fail('TIMEOUT', `The page does not answer and can still go ${way}.`);
    if (!went && asked === false) {
      went = await chrome.tabs[way === 'back' ? 'goBack' : 'goForward'](tabId).then(() => true, () => false);
      if (!went) throw new Fail('NAVIGATION_FAILED', `Chrome does not go ${way} from this page. Give the address with url instead.`);
    }
  } finally { for (const e of events) e.removeListener(seen); }
  if (!went) throw new Fail('NAVIGATION_FAILED', `The page did not move within 2.5 s, so there is most likely no page to go ${way} to. If the page asks something before it is left, browser_prompts shows it.`);
}

async function frameError(tabId) {
  try {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    // Chrome also marks a video or sound file it shows as a page of its own. Only its error page keeps scripts out.
    if (frame && frame.errorOccurred && !(await chrome.scripting.executeScript({ target: { tabId }, func: () => true }).catch(() => null))) return `The page did not load (${frame.url}). Chrome showed its error page.`;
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

async function ensureInjected(tabId, frameIds = [0], stopAt = Infinity, now = false) {
  const tab = await getTab(tabId);
  if (tab.discarded) {
    beforeStop(stopAt);
    await chrome.tabs.reload(tabId);
    await waitForLoad(tabId, 20000);
  }
  try {
    await withTimeout(chrome.scripting.executeScript({ target: { tabId, frameIds }, files: [HERE + 'content.js'], injectImmediately: now }), PAGE_TIMEOUT_MS, 'Opening the page');
    if (frameIds[0] !== 0) {
      await chrome.scripting.executeScript({ target: { tabId, frameIds }, func: (p) => globalThis.__ebu.handle({ op: 'setFramePrefix', params: { prefix: p } }), args: [`f${frameIds[0]}`], injectImmediately: now });
    }
  } catch (e) {
    throw e instanceof Fail ? e : scriptingError(e, tab);
  }
  return tab;
}

// Chrome holds a script until it has read the page to its end, which some pages never reach. A page gets a moment for
// that, and is then used as far as it is there. True when the scripts are not to wait.
async function halfThere(tabId, frameId, stopAt) {
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (t?.status !== 'loading' || t.pendingUrl) return false;
  for (const giveUp = Math.min(stopAt, Date.now() + 3000); ; await sleep(100)) {
    const [r] = await withTimeout(chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func: () => [document.readyState, Boolean(document.body)], injectImmediately: true }), 3000, 'The page').catch(() => []);
    if (!r?.result) return false;
    const [state, body] = r.result;
    if (state !== 'loading') return true;
    if (Date.now() >= giveUp) return body;
  }
}

// A page that is leaving still answers until the next one arrives. A step meant for the next one is not made on it.
const leaving = new Map(); // tab id -> frame id -> the address that frame is on its way to
const wentTo = []; // { tabId, frameId, url, at }: each load that began lately, so a link that opened in a tab already there is known
chrome.webNavigation.onBeforeNavigate.addListener(d => {
  if (d.documentLifecycle === 'prerender') return;
  if (!leaving.has(d.tabId)) leaving.set(d.tabId, new Map());
  leaving.get(d.tabId).set(d.frameId, d.url);
  wentTo.push({ tabId: d.tabId, frameId: d.frameId, url: d.url, at: Date.now() });
  if (wentTo.length > 100) wentTo.shift();
});
for (const event of ['onCommitted', 'onErrorOccurred', 'onCompleted']) chrome.webNavigation[event].addListener(d => { leaving.get(d.tabId)?.delete(d.frameId); });
chrome.tabs.onRemoved.addListener(id => { leaving.delete(id); });
async function frameLeaves(tabId, frameId) {
  const frames = leaving.get(tabId);
  if (!frames?.size || !frameId) return null;
  const all = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null) ?? [];
  for (let at = frameId, i = 0; at > 0 && i < 20; i++) {
    if (frames.has(at)) return frames.get(at);
    at = all.find(f => f.frameId === at)?.parentFrameId ?? 0;
  }
  return null;
}
async function arrived(tabId, stopAt = Infinity, frameId = 0) {
  for (const end = Math.min(stopAt - 1000, Date.now() + 10000); ; await sleep(100)) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    const to = !t ? null : t.pendingUrl && t.status === 'loading' ? t.pendingUrl : await frameLeaves(tabId, frameId);
    if (!to) return;
    if (Date.now() >= end) throw new Fail('NAVIGATION_PENDING', `It is on its way to ${to}.`);
  }
}

async function injectHooks(tabId, frameId = 0) {
  try {
    await withTimeout(chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: [HERE + 'hooks.js'], world: 'MAIN', injectImmediately: true }), 5000, 'Preparing the page');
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
async function page(tabId, op, params = {}, frameId = 0, timeoutMs = PAGE_TIMEOUT_MS, stopAt = Infinity, sent = () => {}) {
  const deadline = Date.now() + timeoutMs;
  const now = await halfThere(tabId, frameId, Math.min(stopAt, deadline));
  const run = ms => {
    beforeStop(stopAt);
    const startBy = Math.min(stopAt, Date.now() + ms);
    const answer = chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: (m) => (!(Date.now() < m.startBy) ? { late: true } : !globalThis.__ebu ? { missing: true } : globalThis.__ebu.handle ? globalThis.__ebu.handle(m) : { broken: true }),
      args: [{ op, params, build: BUILD, startBy }], injectImmediately: now,
    });
    sent(answer.catch(() => {})); // it ends when the page answers or is gone, however late
    return withTimeout(answer, ms, `The page's answer to ${op}`);
  };
  let tab = null;
  let results;
  try {
    results = await run(Math.max(1000, deadline - Date.now()));
    const first = results && results[0] && results[0].result;
    if (first && (first.missing || first.stale)) {
      tab = await ensureInjected(tabId, [frameId], stopAt, now);
      results = await run(Math.max(1000, deadline - Date.now()));
    }
  } catch (e) {
    if (e instanceof Fail) throw e;
    tab = tab || await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Fail('TAB_NOT_FOUND', `No tab ${tabId}. It was probably closed. List the tabs again.`);
    if (tab && tab.discarded) {
      await ensureInjected(tabId, [frameId], stopAt, now);
      return page(tabId, op, params, frameId, Math.max(1000, deadline - Date.now()), stopAt);
    }
    throw scriptingError(e, tab);
  }
  const r = results && results[0] && results[0].result;
  if (r && r.late) throw new Fail('EXPIRED', 'Its next step in Chrome was not started.');
  if (r?.broken) throw new Fail('INTERNAL', 'The extension\'s script failed to start in this page, so nothing was done. Reload the page, then try again.');
  if (!r || r.missing) throw new Fail('ELEMENT_STALE', 'The page navigated while the extension worked on it. Read the page again.');
  if (r.stale) throw new Fail('INTERNAL', 'The page kept an older copy of the extension\'s script. Reload the page, then try again.');
  // The files on disk are newer than this worker: reload once to run them. The op itself
  // has run, so its result still goes back.
  if (r.build && buildRank(r.build) > buildRank(BUILD)) reloadForNewerFiles(r.build).catch(() => {});
  if (!r.ok) throw new Fail(r.error.code, r.error.message, r.error.data);
  return r.result;
}

// Builds are version-YYYY-MM-DD.N. Compared by date, then by N as a number.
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

const recentTabs = []; // { id, from, by, url, at }: from is the tab that opened it, and by the same when that was an agent's doing
const acting = new Map(); // tab id -> { until, frameId, documentId }: the document an agent's step works in, and until when what it opens is the step's
const touched = new Map(); // tab id -> when the user last pressed something in that page
const stepOn = run => async p => {
  const id = Number(p.id);
  clearTimeout(leavings.get(id));
  try { return await run(p); } finally {
    const a = acting.get(id);
    if (a) a.until = Date.now() + 3000;
    clearTimeout(leavings.get(id));
    leavings.set(id, setTimeout(() => {
      leavePage(id);
      leavings.set(id, setTimeout(() => { leavings.delete(id); leavePage(id, true); }, LIST_MS));
    }, LEAVE_MS));
  }
};
// A page in the background was told that its editor has the focus. It is told that this is over, unless the next step
// has come by then. The worker keeps the time, since Chrome holds back the timers of a page out of sight.
const LEAVE_MS = 2500;
const LIST_MS = 55000; // how much longer an open list of the editor's own can hold that back
const leavings = new Map(); // tab id -> timer
const leavePage = (tabId, atOnce = false) => chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, args: [BUILD, atOnce], func: (build, atOnce) => { globalThis.__ebu?.handle({ op: 'leave', params: { atOnce }, build }); } }).catch(() => {});
const documentOf = async (tabId, frameId) => (await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null))?.documentId;
async function startsActing(tabId, frameId, until) { acting.set(tabId, { until, frameId, documentId: await documentOf(tabId, frameId) }); }
// The page's script tells of each press Chrome marks as a person's. The helper's own press looks the same there.
chrome.runtime.onMessage.addListener((m, from) => {
  const o = from.tab && observations.get(from.tab.id);
  const ours = o && m.onTarget && (o.marksPress ? Date.now() < o.pressUntil : true);
  if (m?.ebuTouched && from.tab && !ours) touched.set(from.tab.id, Date.now());
});
// Whether what a page opens is an agent's. From an agent's page out of sight it always is, since the user cannot press
// anything there. From a page in the user's window it is only when the very document the step worked in opened it, while
// the step ran or shortly after it, and the user pressed nothing there meanwhile: that document tells of each press.
// The one place that decides it. In doubt a tab is the user's.
// The page's script is there from the page's beginning. Where nobody listens, nobody can say what the user pressed.
async function pressedLately(tabId, documentId) {
  if (Date.now() - (touched.get(tabId) || 0) <= 1500) return true;
  const [r] = await withTimeout(chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, func: () => { const ear = globalThis.__ebuEar; return ear?.listens?.() ? ear.at : null; }, injectImmediately: true }), 2000, 'The page').catch(() => []);
  return typeof r?.result !== 'number' || Date.now() - r.result <= 1500;
}
chrome.scripting.getRegisteredContentScripts({ ids: ['ear'] }).then(([had]) => {
  const ear = { id: 'ear', js: [`${HERE}ear.js`], matches: ['<all_urls>'], allFrames: true, matchOriginAsFallback: true, runAt: 'document_start', persistAcrossSessions: true };
  if (!had) return chrome.scripting.registerContentScripts([ear]);
  if (had.js?.[0] !== ear.js[0]) return chrome.scripting.updateContentScripts([ear]);
}).catch(e => console.warn('easy-browser-use: the page script was not registered:', e.message));
async function opensForAgent(tabId, frameId) {
  const a = acting.get(tabId), acts = Boolean(a && a.until > Date.now());
  const from = await chrome.tabs.get(tabId).catch(() => null);
  if (!from || await isOutOfSight(from)) return (from && acts) || working.has(tabId) || byAgents.has(tabId);
  return acts && frameId === a.frameId && a.documentId !== undefined && await documentOf(tabId, frameId) === a.documentId && !await pressedLately(tabId, a.documentId);
}
const selected = new Map(); // window id -> { now, before }: the tab selected there and the one before it
const newWindows = new Map(); // window id -> its type and place, from the moment Chrome has it
const recentDownloads = new Map(); // downloadId -> item

const tellCreated = (t, by) => {
  const w = newWindows.get(t.windowId);
  sendEvent('tab.created', { tab: t.id, windowId: t.windowId, index: t.index, agent: by != null, openerTabId: by ?? null, url: t.pendingUrl || t.url || '', ...(w ? { popup: w.type === 'popup', bounds: w.bounds } : {}) });
};
chrome.tabs.onCreated.addListener(async t => {
  if (isStagePage(t)) return;
  const known = { id: t.id, url: t.pendingUrl || t.url, at: Date.now() };
  recentTabs.push(known);
  if (recentTabs.length > 50) recentTabs.shift();
  const s = stages.get(t.windowId);
  const opening = s?.opening;
  if (opening && await opening.made === t.id) {
    byAgents.add(t.id);
    working.add(t.id);
    sendEvent('tab.opened', { open: opening.open, tab: t.id, windowId: t.windowId });
    saveStages();
  }
  // Chrome names the selected tab as the opener of a link another program hands it too. Only when a page really opened
  // the tab does it say so below, within a millisecond. A popup window is always a page's, and is told at once.
  const popup = newWindows.get(t.windowId)?.type === 'popup' && t.openerTabId != null;
  const from = popup && await chrome.tabs.get(t.openerTabId).catch(() => null);
  const atOnce = popup && (!from || await isOutOfSight(from));
  if (atOnce && await opensForAgent(t.openerTabId)) { known.by = t.openerTabId; byAgents.add(t.id); }
  if (!newWindows.has(t.windowId) || (popup && !atOnce)) for (let i = 0; i < (known.from != null ? 500 : 8) && !known.sure; i++) await sleep(10);
  tellCreated(t, known.by);
});
// In an agents' window, or in a popup window of an agent's page
const isOutOfSight = async t => stages.has(t.windowId) || ((working.has(t.id) || byAgents.has(t.id)) && (await chrome.windows.get(t.windowId).catch(() => null))?.type === 'popup');
// Chrome names here the page that really opened a tab, also when the page cut the tie to it
chrome.webNavigation.onCreatedNavigationTarget.addListener(async ({ sourceTabId, sourceFrameId, tabId, url }) => {
  let known = recentTabs.find(r => r.id === tabId);
  if (!known) recentTabs.push((known = { id: tabId, url, at: Date.now() }));
  Object.assign(known, { from: sourceTabId, url: url || known.url });
  await stagesLoaded;
  if (known.by == null && !await opensForAgent(sourceTabId, sourceFrameId)) { known.sure = true; return; }
  Object.assign(known, { by: sourceTabId, sure: true });
  byAgents.add(tabId);
  working.add(tabId);
  saveStages();
  const t = await chrome.tabs.get(tabId).catch(() => null);
  const w = t && newWindows.get(t.windowId);
  // Chrome selects the tab a link opened. In the agents' window the page being worked on stays drawn, and in the
  // user's window their own tab stays selected and the new one leaves for the agents' window.
  const s = t && stages.get(t.windowId);
  let outside = Boolean(t && !s && w?.type !== 'popup');
  if (t && t.active && w?.type !== 'popup') {
    const back = s ? (typeof s.held === 'number' && s.held !== tabId ? s.held : s.held ? null : s.page) : selected.get(t.windowId)?.before;
    if (back != null) await chrome.tabs.update(back, { active: true }).catch(() => {});
  }
  if (outside) {
    const [to] = [...stages].find(([, x]) => !x.noHelper) ?? [];
    if (to != null) outside = await chrome.tabs.move(tabId, { windowId: to, index: -1 }).then(() => false, () => true);
  }
  known.outside = outside;
  sendEvent('tab.source', { tab: tabId, agent: true, openerTabId: sourceTabId, ...(outside ? { outside } : {}), ...(w ? { windowId: t.windowId, popup: w.type === 'popup' } : {}) });
});
chrome.windows.onCreated.addListener(w => {
  ending = false;
  newWindows.set(w.id, { type: w.type, bounds: { left: w.left, top: w.top, width: w.width, height: w.height } });
  setTimeout(() => newWindows.delete(w.id), 10000);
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
const activations = new Map(); // window id -> how often its showing tab changed
chrome.tabs.onActivated.addListener(info => { selected.set(info.windowId, { now: info.tabId, before: selected.get(info.windowId)?.now ?? null }); activations.set(info.windowId, (activations.get(info.windowId) || 0) + 1); picked.set(info.tabId, { windowId: info.windowId, at: Date.now() }); sendEvent('tab.updated', { tab: info.tabId, active: true, windowId: info.windowId }); });
chrome.tabs.onRemoved.addListener(id => { picked.delete(id); });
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

// Only a click and a key look at the time again before they go out
const unanswered = (e, action) => (e.code !== 'TIMEOUT' ? e : new Fail('TIMEOUT', `The page did not answer in time${['click', 'press'].includes(action) ? '' : ', so it can still happen'}.`));
async function act({ typing, ...params }) {
  const tabId = Number(params.id);
  const frameId = refFrame(params.ref);
  const { stopAt } = params;
  // The result is gathered within four fifths of the time the server still waits, so it
  // arrives while the server listens
  const deadline = Date.now() + Math.min(params.budgetMs || ACT_BUDGET_MS, (stopAt - Date.now()) * 0.8);
  const left = () => Math.max(500, deadline - Date.now());
  const types = params.action === 'fill' || params.action === 'type';
  const isClick = ['click', 'press', 'drag', 'hover'].includes(params.action);
  const arm = { ms: isClick ? 8000 : types ? 15000 : 3000, dialogs: params.dialogs === 'accept' ? 'accept' : 'dismiss', until: deadline };
  await arrived(tabId, stopAt, frameId);
  const tabBefore = await getTab(tabId);
  const t0 = Date.now();
  // Typing with no ref goes to the field that has focus, which can lie in a frame
  const where = ['type', 'press'].includes(params.action) && !params.ref ? await focusedFrame(tabId) : frameId;
  if (where !== frameId) await arrived(tabId, stopAt, where);
  if (where && params.action !== 'scroll') await focusFrame(tabId, where).catch(() => {});
  await startsActing(tabId, where, stopAt + 3000);
  let acted;
  try {
    acted = await page(tabId, 'act', { ...params, arm }, where, Math.min(PAGE_TIMEOUT_MS, left()), stopAt);
  } catch (e) {
    if (e.code !== 'NEED_HOOKS') throw unanswered(e, params.action);
    // First action in this document: put the hooks in, then act.
    await injectHooks(tabId, where);
    acted = await page(tabId, 'act', { ...params, arm }, where, Math.min(PAGE_TIMEOUT_MS, left()), stopAt).catch(e => { throw unanswered(e, params.action); });
  }
  let { did } = acted;
  try {
    if (did && did.text) did = await typeText({ tabId, frameId: where, typing, ref: params.ref, text: String(params.action === 'type' ? params.text ?? '' : params.value ?? ''), replace: params.action === 'fill', stopAt, deadline });
    else if (did && 'want' in did) did = await settleCheck(tabId, where, params.ref, did, left);
  } catch (e) {
    page(tabId, 'disarm', {}, where, 3000).catch(() => {});
    throw e;
  }
  return collect({ tabId, frameId: where, tabBefore, t0, did, before: acted.before, params, deadline, isClick });
}

// The frame whose document has the focused element, following the focused iframe down from the page. No document
// says it has focus while its tab is in the background, so each one hands a mark to the frame it has focused.
async function focusedFrame(tabId) {
  let at = 0;
  for (let depth = 0; depth < 8; depth++) {
    const inside = (await subFrames(tabId)).filter(f => f.parentFrameId === at);
    if (!inside.length) return at;
    await Promise.all(inside.map(f => page(tabId, 'state', {}, f.frameId, 3000).catch(() => null))); // each listens before it is sent
    const number = `n${[...crypto.getRandomValues(new Uint32Array(2))].join('')}`;
    if (!(await page(tabId, 'focusMark', { number }, at, 3000).catch(() => ({}))).within) return at;
    const marks = await Promise.all(inside.map(f => page(tabId, 'hasMark', { number }, f.frameId, 3000).then(r => r.marked, () => false)));
    const next = inside[marks.indexOf(true)];
    if (!next) throw new Fail('NOT_INTERACTABLE', 'The focused field is in a frame that did not answer. Give its ref.');
    at = next.frameId;
  }
  return at;
}

// A page can take a moment to turn its own checkbox
async function settleCheck(tabId, frameId, ref, did, left) {
  let now = null;
  for (const end = Date.now() + Math.min(1500, left()); Date.now() < end; await sleep(80)) {
    try { ({ now } = await page(tabId, 'checkedNow', { ref }, frameId, 3000)); } catch { break; }
    if (now === did.want) return { checked: did.checked, now };
  }
  return { checked: did.checked, now, mismatch: true };
}

// ---------- typing ----------

const copyNote = text => `The page copied "${clip(String(text), 2000)}". It is here only, and the user's clipboard is as it was`;
const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}\u2026` : s).replace(/\n/g, '\\n');

// Types or pastes in the page, waits until the field settles, and says what it holds. Another way is tried only
// when the first one provably did nothing: the page claimed no event, the field reads as before, and nothing
// appeared beside it. Anything else is reported as it is, so no text ever goes in twice.
// The text that goes into a page now, by tab. It stays here until its call is over and the page itself has said that the
// text has ended, or the page is gone. The next step there ends it and waits for that. It never goes ahead beside it.
const typings = new Map(); // tab id -> { frameId, ended, done, inPage, finish, drop }
const ENDS_TYPING = new Set(['page.act', 'page.observe', 'page.rect', 'page.hit', 'page.script', 'upload.set', 'download.click', 'login.prepare']);
function beginTyping(tabId) {
  const mine = { ended: false, inPage: null };
  const called = new Promise(done => { mine.finish = done; }), gone = new Promise(done => { mine.drop = done; });
  mine.done = called.then(() => Promise.race([mine.inPage, gone])).then(() => { if (typings.get(tabId) === mine) typings.delete(tabId); });
  typings.set(tabId, mine);
  return mine;
}
function stopTyping(tabId) {
  const t = typings.get(tabId);
  if (!t) return;
  t.ended = true;
  if (t.frameId !== undefined) chrome.scripting.executeScript({ target: { tabId, frameIds: [t.frameId] }, injectImmediately: true, args: [BUILD], func: build => { globalThis.__ebu?.handle({ op: 'typeStop', build }); } }).catch(() => {});
}
const stopAllTyping = () => { for (const id of typings.keys()) stopTyping(id); };
// Before a step that presses, types or runs something in a page. Gives a text its place in the same moment, so that
// nothing gets in between.
async function afterTyping(op, { id, action, phase }, stopAt) {
  const tabId = Number(id);
  // A page that hangs can always be left or closed, and its text goes with it
  if (op === 'tabs.navigate' || op === 'tabs.close') { stopTyping(tabId); return; }
  // The rest of a real click that was let through already
  if (!ENDS_TYPING.has(op) || (op === 'page.observe' && phase !== 'start')) return;
  const end = Math.min(Date.now() + 5000, stopAt - 300);
  for (let t; (t = typings.get(tabId));) {
    stopTyping(tabId);
    if (Date.now() >= end || await Promise.race([t.done, sleep(end - Date.now()).then(() => true)])) throw new Fail('PAGE_HANGS', '');
  }
  beforeStop(stopAt);
  return op === 'page.act' && ['fill', 'type'].includes(action) ? beginTyping(tabId) : undefined;
}
chrome.webNavigation.onCommitted.addListener(d => { const t = typings.get(d.tabId); if (t && (d.frameId === 0 || d.frameId === t.frameId)) t.drop(); });
chrome.tabs.onRemoved.addListener(id => { typings.get(id)?.drop(); });
async function typeText(params) {
  const { tabId, frameId, typing: mine = beginTyping(tabId) } = params;
  mine.frameId = frameId;
  try { return await typeInto(params, mine); } finally { mine.finish(); }
}
async function typeInto({ tabId, frameId, ref, text, replace, stopAt, deadline }, mine) {
  const ask = (op, params = {}, ms = PAGE_TIMEOUT_MS, sent) => page(tabId, op, params, frameId, Math.max(1000, Math.min(ms, deadline - Date.now())), stopAt, sent);
  const long = text.length > 100 || /[\r\n]/.test(text);
  text = text.replace(/\r\n?/g, '\n');
  let field, check, how, run, sent = false;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      field = await ask('typeStart', { ref, replace });
      // Draft finishes each key on a page timer, which Chrome holds back in a background tab, so it gets a paste
      const ways = field.kind === 'picked' ? ['set'] : field.kind === 'field' ? [long ? 'lines' : 'keys', ...(replace ? ['set'] : [])] : long || field.pasteOnly ? (field.part && field.oneLine ? ['lines'] : field.part && !/\n/.test(text) ? ['lines', 'paste'] : ['paste', 'lines']) : ['keys', 'paste'];
      if (!ways[attempt]) break;
      how = ways[attempt];
      beforeStop(stopAt);
      ({ run } = field);
      // The page stops by itself early enough to be looked at and answered for
      const end = Math.min(deadline, Date.now() + PAGE_TIMEOUT_MS), until = mine.ended ? 0 : end - Math.min(2500, (end - Date.now()) * 0.4);
      const { part, begun, value } = await ask('typeInsert', { text, how, until, run }, PAGE_TIMEOUT_MS, answer => { mine.inPage = answer; }).catch(e => {
        if (e.code !== 'TIMEOUT') throw e;
        // What goes in by one event can still come whole, whatever the page was busy with
        const rest = how === 'keys' ? 'A part of it may be in. Only the character the page was busy with can still come, and nothing after it'
          : how === 'lines' && text.includes('\n') ? 'A part of it may be in. The line the page was busy with can still come, and nothing after it' : 'It goes in there in one piece, so the whole text can still appear';
        throw new Fail('TIMEOUT', `The page did not answer while the text went into ${field.name}. ${rest}. Read the field before typing anything.`);
      });
      if (part !== undefined) throw stoppedText({ field, part, begun, value, text, mine });
      sent = true;
      check = await settleText(ask, text, deadline, run, mine);
      if (mine.ended || check.exact || check.gone || check.claimed || check.lostFocus || check.edited || !check.same || check.outside || text === '' || !ways[attempt + 1]) break;
    }
  } catch (e) {
    if (field) ask('typeEnd', { run: field.run }, 3000).catch(() => {});
    // What the first way sent can still show, so this is no text that never began
    throw sent && e.code === 'EXPIRED' ? new Fail('TIMEOUT', `The text can still appear in ${field.name}. Read the field before typing anything.`) : e;
  }
  return typedResult({ field, check, how, text, replace });
}

// A text that was stopped on its way. The field is read once nothing goes in any more.
function stoppedText({ field, part, begun, value, text, mine }) {
  // Something of it was sent already, and the page can still make something of that
  if (!part && begun) return new Fail('TIMEOUT', `It was stopped at the very beginning, and the text can still appear in ${field.name}. Read the field before typing anything.`);
  if (!part) return new Fail('EXPIRED', mine.ended ? 'The next step in this page came first.' : 'Its next step in Chrome was not started.');
  const why = mine.ended ? 'the next step in this page came, or the connection was lost' : 'the page took too long over it';
  const more = field.secret || value === null ? '' : ` ${part} of the ${text.length} characters went in, up to "${clip(text.slice(Math.max(0, part - 40), part), 60)}". ${field.name} holds "${clip(value, 500)}".`;
  return new Fail('TYPED_IN_PART', `It was stopped, since ${why}.${more}`, { part: true });
}

// What a typed field holds, in words. collect asks for it once more at the very end, since a page can still
// change or clear a field after the text went in.
function typedResult({ field, check, how, text, replace }) {
  const did = { [replace ? 'filled' : 'typed']: field.name, how, ...(field.secret ? { secret: true } : {}) };
  did.again = { field, how, text, replace };
  const words = `${text.length} character${text.length === 1 ? '' : 's'}`;
  if (check.exact) {
    did.note = field.secret ? `${field.name} took the value` : replace ? (text ? `${field.name} now holds "${clip(text, 120)}"` : `${field.name} is now empty`) : `${field.name} took the ${words}`;
    return did;
  }
  if (check.gone) {
    did.unknown = true;
    did.note = `${field.name} was replaced by the page while the text went in. Read the page for what it shows now`;
    return did;
  }
  const now = check.value;
  if (check.made?.length) {
    if (!check.madeWhole) did.mismatch = true;
    const one = check.made.length === 1;
    const blocks = `${one ? 'a new block' : `${check.made.length} new blocks`} after it`, texts = check.made.slice(0, 10).map(v => `"${clip(v, 60)}"`).join(', ');
    if (replace && check.untouched && now && !check.madeWhole) did.note = `${field.name} still holds its old text "${clip(now, 200)}", and the page made ${blocks}: ${texts}. To replace the old text, use press_key Control+A with the ref, then Delete, and fill it again. The new ${one ? 'block stays until it is' : 'blocks stay until they are'} deleted, so delete ${one ? 'it' : 'them'} too, or the lines are there twice`;
    else {
      // Only when the first line is in the field are the blocks made of the others
      const others = !check.untouched || (replace && now) ? ' out of the other lines' : '';
      did.note = `${field.name} holds "${clip(now, 200)}", and the page made ${blocks}${others}: ${texts}${check.madeWhole ? '' : '. That is not exactly the text given'}`;
    }
    return did;
  }
  // Before anything that takes a text for the right one although it differs a little
  if (check.stopped) {
    did.mismatch = true;
    const holds = field.secret ? '' : ` ${field.name} holds "${clip(now, 200)}".`;
    did.note = check.stopped === 'title' ? `${field.name} takes one line, so only the text before the first line break went in${holds && `. It holds "${clip(now, 200)}"`}`
      : check.stopped === 'late' ? `A line break came late, so only the text up to it went in.${holds} Go on with the rest of the text`
        : `At the last look only the text before ${check.firstBreak ? 'the first' : 'a later'} line break was in.${holds} Read the page again before pressing Enter, since the break can still come. In a document, press_key with Enter starts the next line. In a message box Enter sends`;
    return did;
  }
  if (!field.secret && replace && /\n/.test(text) && now !== '' && now.replace(/\s+/g, '') === text.replace(/\s+/g, '')) {
    did.note = `${field.name} holds the whole text, with line breaks or spaces of its own: "${clip(now, 200)}"`;
    return did;
  }
  did.mismatch = true;
  if (check.lostFocus) {
    did.note = `The page moved focus away from ${field.name} while the text went in, so the rest was not typed.${field.secret ? '' : ` It holds "${clip(now, 120)}"`}`;
    return did;
  }
  if (check.same) {
    did.unchanged = true;
    did.note = check.outside ? `${field.name} is unchanged, and the page added something beside it, which may be the text as an attachment`
      : check.claimed && field.kind === 'field' ? `${field.name} is unchanged. The page refused those characters`
      : check.claimed ? `${field.name} is unchanged, though the page took the input. It may still be working on it, so read the page before typing again`
        : `${field.name} is unchanged. The page ignored typing and pasting`;
  } else if (field.secret) did.note = `${field.name} holds ${check.length} of the ${words}`;
  else if (field.limit && text.length > field.limit) did.note = `${field.name} takes at most ${field.limit} characters and holds "${clip(now, 120)}"`;
  else if (check.beside) did.note = `${field.name} took the text and kept its old text beside it. Empty it with press_key Control+A and then Delete, and fill it again`;
  else if (replace && now && text.startsWith(now)) did.note = `${field.name} holds only the first ${now.length} of the ${words}: "${clip(now, 120)}"`;
  else did.note = `${field.name} holds ${now.length} characters after ${words} were ${replace ? 'filled in' : 'typed'}, and they differ: "${clip(now, 200)}"`;
  return did;
}

async function settleText(ask, text, deadline, run, mine) {
  const start = Date.now();
  let last = null, since = start, exact = 0, check;
  for (;;) {
    check = await ask('typeCheck', { text, run }, 5000);
    const now = Date.now();
    if (check.gone || mine.ended) return check;
    exact = check.exact ? exact + 1 : 0;
    // Exact in two looks a moment apart, since an editor can still take back what it was given
    if (exact >= 2) return check;
    const key = JSON.stringify([check.length, check.same, check.value, check.made]);
    if (key !== last) { last = key; since = now; }
    const wait = check.pending || (check.same && check.claimed && !check.outside) ? 2500 : 700;
    if ((!check.exact && now - since > wait) || now > deadline - 1500) return check;
    await sleep(exact ? 120 : 70);
  }
}

// What followed an action: navigation, new tabs, downloads, dialogs, new text. Used after
// the extension's own action, and after a real click the desktop helper made.
async function collect({ tabId, frameId, tabBefore, t0, did, before, params, deadline, isClick }) {
  const left = () => Math.max(500, deadline - Date.now());

  // From here the action has run. Whatever goes wrong next, the caller gets what is
  // known, marked partial, so it never repeats an action that already happened.
  const effect = { pageUrl: tabBefore.url };
  let closed = false;
  try {
    await sleep(isClick ? 350 : params.action === 'scroll' ? 250 : 100);
    let tabAfter = await getTab(tabId);
    // Only for what began to load since the step. Something else on the page, such as an advertisement, can load forever.
    const moved = at => wentTo.some(r => r.tabId === tabId && r.frameId === at && r.at >= t0);
    // A frame the step moved for sure, its own or the one its link opens in, gets as long as a page. Any other gets a moment.
    const opens = did && (did.newTabLink || did.link);
    const framesOnTheirWay = () => wentTo.filter(r => r.tabId === tabId && r.frameId && r.at >= t0 && leaving.get(tabId)?.has(r.frameId));
    const forSure = r => r.frameId === frameId || sameAddress(r.url, opens);
    for (const began = Date.now(); framesOnTheirWay().some(r => Date.now() - began < (forSure(r) ? Math.min(8000, left() - 2000) : 2000));) await sleep(80);
    if (tabAfter.url !== tabBefore.url || (tabAfter.status === 'loading' && (tabAfter.pendingUrl || moved(0)))) {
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
    let lastWork = '', quietSince = Date.now();
    while (pageInfo && !settled() && !downloadsFor(t0, pageUrls, link).length && Date.now() < until) {
      await sleep(300);
      const more = await page(tabId, 'events', {}, frameId, 3000).catch(() => null);
      if (!more) break;
      pageInfo.events.push(...more.events);
      pageInfo.downloads = more.downloads;
      pageInfo.state = more.state;
      if (more.newText && more.newText.length) pageInfo.newText = more.newText;
      // Nothing under way in the page for a while means no file is coming
      const work = `${more.requests.open}|${more.requests.seen}|${more.state.mutations}|${pageInfo.events.length}`;
      if (work !== lastWork) { lastWork = work; quietSince = Date.now(); }
      if (!more.requests.open && Date.now() - quietSince > 3000) break;
      // A save the page has begun: wait for its bytes.
      if (pending()) until = Math.max(until, Math.min(Date.now() + 20000, deadline - 3000));
    }
    if (did && did.again) {
      const { again } = did;
      const last = await page(tabId, 'typeCheck', { text: again.text, run: again.field.run }, frameId, 4000).catch(() => null);
      if (last) did = typedResult({ ...again, check: last });
      delete did.again;
      page(tabId, 'typeEnd', { run: again.field.run }, frameId, 3000).catch(() => {});
    }
    // A page can answer a click late: look again for up to 2 s before saying nothing changed. The click itself
    // is never repeated.
    // A form that posts to its own address, or a reload, leaves another document at the same one
    const another = () => Boolean(pageInfo && before.doc && pageInfo.state.doc !== before.doc);
    const seen = () => another() || pageInfo.newText?.length || pageInfo.goneCount || pageInfo.changes?.length || pageInfo.events.length || pageInfo.downloads || pageInfo.state.url !== before.url
      || pageInfo.state.title !== before.title || pageInfo.scroll?.grew || downloadsFor(t0, pageUrls, link).length || recentTabs.some(r => r.at >= t0 && r.by === tabId);
    const patience = did && did.note ? 0 : params.action === 'scroll' ? (pageInfo?.scroll?.moved ? 1500 : 0) : isClick ? 2000 : 0;
    for (const end = Date.now() + Math.min(patience, left() - 3000); pageInfo && !effect.navigated && !(did && did.newTabLink) && !seen() && Date.now() < end;) {
      await sleep(200);
      const more = await page(tabId, 'events', {}, frameId, 3000).catch(() => null);
      if (!more) { tabAfter = await waitForLoad(tabId, Math.min(8000, left() - 2000)).catch(() => tabAfter); if (tabAfter.url !== tabBefore.url) effect.navigated = { url: tabAfter.url, title: tabAfter.title || '' }; break; }
      pageInfo = { ...more, events: [...pageInfo.events, ...more.events] };
    }
    if (pageInfo && !effect.navigated && pageInfo.state.url !== before.url) effect.navigated = { url: pageInfo.state.url, title: pageInfo.state.title, samePage: true };

    if (another() && !effect.navigated) {
      // Its own frame has been waited for above
      if (!frameId) tabAfter = await waitForLoad(tabId, Math.min(8000, left() - 2000)).catch(() => tabAfter);
      if (!frameId) effect.navigated = { url: tabAfter.url, title: tabAfter.title || '', again: true };
      const fresh = await page(tabId, 'linesSince', { lines: before.lines || [] }, frameId, 3000).catch(() => []);
      if (fresh.length) effect.newText = fresh;
    }

    // Links meant for a new tab, and popups Chrome blocked for lack of a user gesture,
    // open as background tabs next to this one.
    const extraTabs = [];
    let theirs = null, reused = null;
    const wanted = [];
    if (did && did.newTabLink) wanted.push({ url: did.newTabLink, why: 'link' });
    for (const e of (pageInfo ? pageInfo.events : [])) if (e.kind === 'popup-blocked' && e.url) wanted.push({ url: e.url, why: 'popup' });
    const native = w => recentTabs.find(r => r.at >= t0 && (r.by === tabId || (r.from === tabId && w && sameAddress(r.url, w.url))));
    // Or a load of it that began in a tab or frame that was there already, as sites do with one window for all reports
    const went = w => wentTo.find(r => r.at >= t0 && sameAddress(r.url, w.url) && !recentTabs.some(x => x.id === r.tabId && x.at >= t0));
    // Chrome opens most links itself and says so a moment later
    for (const end = Date.now() + 800; wanted.length && !native(wanted[0]) && !went(wanted[0]) && Date.now() < end;) await sleep(50);
    // Whose a new tab is takes a look at the page
    for (const end = Date.now() + 3000; recentTabs.some(r => r.at >= t0 && r.from === tabId && !r.sure) && Date.now() < end;) await sleep(30);
    for (const w of wanted) {
      const there = native(w);
      if (there) { if (there.by !== tabId) theirs = there.id; break; }
      const into = went(w);
      if (into) { reused = into; break; }
      if (!/^https?:/i.test(w.url)) continue;
      beforeStop(params.stopAt);
      openingForAgent++;
      let t;
      // What an agent opens from a page of the user's goes to the agents' window as well
      const beside = stages.has(tabAfter.windowId), to = beside ? null : [...stages].find(([, x]) => !x.noHelper)?.[0];
      try {
        t = await chrome.tabs.create({ url: w.url, active: false, ...(to != null ? { windowId: to } : { windowId: tabAfter.windowId, index: tabAfter.index + 1, openerTabId: tabId }) });
        byAgents.add(t.id);
        working.add(t.id);
      } finally { openingForAgent--; }
      saveStages();
      extraTabs.push({ id: t.id, url: w.url, ...(!beside && to == null ? { outside: true } : {}), ...(w.why === 'popup' ? { fromPopup: true, note: 'opened as a tab, so the page that asked for it cannot talk to it' } : {}) });
    }
    const opened = recentTabs.filter(r => r.at >= t0 && r.by === tabId && !extraTabs.some(x => x.id === r.id));
    // Chrome names the address of a tab it opened itself a moment later
    const addressOf = async r => {
      for (const end = Date.now() + Math.min(1000, left() - 2000); ; await sleep(50)) {
        const t = await chrome.tabs.get(r.id).catch(() => null);
        const url = t && (t.pendingUrl || t.url);
        if (!t || (url && url !== 'about:blank') || Date.now() > end) return url || r.url || 'about:blank';
      }
    };
    const allOpened = [...await Promise.all(opened.map(async r => ({ id: r.id, url: await addressOf(r), ...(r.outside ? { outside: true } : {}) }))), ...extraTabs];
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
      const samePage = !effect.navigated || effect.navigated.samePage;
      // Words the agent just typed are no news
      const typed = did && (did.filled || did.typed) ? String(params.text ?? params.value ?? '') : null;
      const flat = t => t.replace(/\s+/g, ' ');
      const news = (pageInfo.newText || []).filter(l => typed === null || !flat(typed).includes(flat(l.replace(/\u2026$/, '')).trim()));
      if (samePage && news.length) effect.newText = news;
      const changes = [...(did && did.note ? [did.note] : []), ...(samePage ? pageInfo.changes || [] : [])];
      if (samePage && isClick && !effect.newText && !changes.length && pageInfo.goneCount) changes.push(`The page no longer shows ${pageInfo.goneText.map(t => `"${t}"`).join(', ')}${pageInfo.goneCount > 3 ? ` and ${pageInfo.goneCount - 3} more lines` : ''}`);
      if (did && did.refused) changes.push('The place it was dropped did not accept it');
      for (const e of ev) if (e.kind === 'copied') changes.push(copyNote(e.text));
      const media = ev.find(e => e.kind === 'media');
      if (media) changes.push(media.muted ? 'It plays without sound, since Chrome lets a page start sound only after a person clicks' : 'Chrome did not let it play, since it has only sound and no person clicked');
      if (params.action === 'scroll') Object.assign(did, pageInfo.scroll);
      if (reused && reused.tabId === tabId) changes.push('Its link opened in a frame of this page');
      else if (samePage && !effect.newText && !changes.length && wentTo.some(r => r.tabId === tabId && r.frameId && r.frameId !== frameId && r.at >= t0)) changes.push('A frame of this page loaded again');
      if (reused && reused.tabId !== tabId) changes.push(`Its link opened in t${reused.tabId}, a tab that was there already`);
      if (theirs) changes.push(`Its link opened in t${theirs}, which counts as the user's`);
      if (changes.length) effect.changes = changes;
      const st = pageInfo.state;
      if (!effect.navigated) {
        if (st.title !== before.title) effect.title = st.title;
        if (st.active !== before.active && st.active && !pageInfo.changes?.some(c => c.startsWith('The caret is now in '))) effect.focus = st.active;
        effect.changed = Boolean(effect.newText || effect.title || pageInfo.changes?.length || pageInfo.goneCount || ev.length || (did && (did.note && !did.unchanged || did.moved)));
        // Work in the page that changed nothing a person would see
        if (!effect.changed && st.mutations !== before.mutations) effect.activity = true;
      }
    } else if (did && did.note) effect.changes = [did.note];
  } catch (e) {
    if (await chrome.tabs.get(tabId).catch(() => null)) {
      effect.partial = true;
      effect.note = `The action ran, but reading what followed failed: ${e.message}`;
    } else {
      // As a sign-in window does once it is done
      closed = true;
      const from = recentTabs.find(r => r.id === tabId)?.by;
      const there = from != null && await chrome.tabs.get(from).catch(() => null);
      effect.changed = true;
      effect.changes = [`The tab closed after that${there ? `. The page that opened it is t${from}` : ''}`];
    }
  } finally {
    page(tabId, 'events', { disarm: true }, frameId, 3000).catch(() => {});
  }
  if (Date.now() > deadline && !closed) effect.partial = true;
  if (did && did.again) delete did.again;
  effect.did = did;
  if (did && did.secret) {
    // Nothing the page says about it goes along, since that can hold it in part. The line about the field itself never does.
    const own = did.note && effect.changes?.includes(did.note) ? [did.note] : [];
    const said = Boolean(effect.newText?.length || (effect.changes?.length ?? 0) > own.length);
    for (const k of ['newText', 'title', 'focus', 'downloadError']) delete effect[k];
    effect.changes = [...own, ...(said ? ['The page answered with something new. Read it with read_page'] : [])];
    if (!effect.changes.length) delete effect.changes;
    for (const d of effect.dialogs || []) Object.assign(d, { message: '(hidden)', answer: d.type === 'prompt' ? null : d.answer });
    if (effect.navigated) effect.navigated.title = '';
  }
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

async function uploadSet({ id, ref, files, drop, click = true, stopAt }) {
  const tabId = Number(id);
  const frameId = refFrame(ref);
  if (!Array.isArray(files) || !files.length) throw new Fail('INVALID_ARGUMENT', 'upload.set needs files.');
  const list = [];
  for (const f of files) {
    const entry = incoming.get(f.transfer);
    const total = entry ? entry.parts.length : 0;
    let complete = !!entry && entry.done && total > 0;
    for (let i = 0; complete && i < total; i++) if (typeof entry.parts[i] !== 'string') complete = false;
    if (!complete) throw new Fail('UPLOAD_FAILED', `The bytes of ${f.name} did not all arrive.`, { untouched: true });
    const key = `${f.transfer}`;
    for (let i = 0; i < total; i++) {
      await page(tabId, 'uploadPart', { key, part: entry.parts[i], index: i, total, bytes: f.bytes }, frameId);
    }
    incoming.delete(f.transfer);
    list.push({ key, name: f.name, mime: f.mime });
  }
  // With click: false the control is only looked at for a file field of its own
  const armed = click && await injectHooks(tabId, frameId);
  // Armed in its own call, so the page has taken the message before setFiles clicks.
  if (armed) await page(tabId, 'prepare', { armMs: 3000 }, frameId);
  try {
    const set = await page(tabId, 'setFiles', { ref, files: list, drop: !!drop, armed }, frameId, PAGE_TIMEOUT_MS, stopAt).catch(e => {
      throw e.code !== 'TIMEOUT' ? e : new Fail('TIMEOUT', 'The page did not answer in time, so the files can still arrive. Look whether they are attached before uploading them again.');
    });
    // The page's own word that it took them: it shows their names, or something new
    for (const end = Math.min(Date.now() + 3000, stopAt - 1000); Date.now() < end; await sleep(200)) {
      const now = await page(tabId, 'filesShown', { names: list.map(f => f.name) }, frameId, 3000).catch(() => null);
      if (!now) break;
      Object.assign(set, now);
      if (now.shown.length === list.length) break;
    }
    return set;
  } finally {
    page(tabId, 'disarm', {}, frameId, 2000).catch(() => {});
  }
}

// ---------- screenshots ----------

// Chrome captures whichever tab shows in a window, so a picture only counts when this one showed all the while
async function captureTab(t) {
  const shows = async () => { const now = await getTab(t.id); return now.active && now.windowId === t.windowId; };
  for (let tries = 0; ; tries++) {
    const turn = activations.get(t.windowId) || 0;
    if (await shows()) {
      try {
        const url = await chrome.tabs.captureVisibleTab(t.windowId, { format: 'png' });
        if (await shows() && (activations.get(t.windowId) || 0) === turn) return url;
      } catch (e) {
        // Chrome takes two captures a second
        if (tries >= 3 || !/quota|per second/i.test(e.message)) throw new Fail('NOT_VISIBLE', `Chrome refused the capture: ${e.message}`);
        await sleep(300);
      }
    } else if (tries) throw new Fail('NOT_VISIBLE', `Another tab came in front of tab ${t.id}.`);
    if (tries >= 3) throw new Fail('NOT_VISIBLE', `Another tab came in front of tab ${t.id}.`);
    await sleep(300);
  }
}

async function screenshot({ id, transfer, ref, videoS }) {
  const t = await getTab(id);
  if (!t.active) throw new Fail('NOT_VISIBLE', `Tab ${t.id} is not showing in its window.`);
  const frameId = refFrame(ref);
  let video, url;
  try {
    if (videoS != null) video = await page(t.id, 'showVideo', { ref, seconds: Number(videoS) }, frameId, 15000);
    else {
      // A page Chrome keeps extensions out of can still be captured, only not brought to a place
      const ready = await page(t.id, 'drawn', { ref }, frameId, 5000).catch(e => { if (ref) throw e; return {}; });
      if (ready.visible === false) throw new Fail('NOT_VISIBLE', `Chrome is not drawing tab ${t.id} now.`);
    }
    url = await captureTab(t);
  } finally {
    // A video that was playing goes on, whatever became of the picture
    if (videoS != null) page(t.id, 'playOn', {}, frameId, 3000).catch(() => {});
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
  return { transfer: xfer, bytes: Math.floor(data.length * 3 / 4), mime: 'image/png', title: t.title, url: t.url, ...(video ? { note: `The video at ${video.at} s${video.of ? ` of ${video.of} s` : ''}.` } : {}) };
}

// ---------- scripts ----------

const SCRIPT_LIMIT = 100000; // characters of JSON a script's value may take
async function runScript({ id, frame, code, world = 'main', timeoutMs = 20000, stopAt }) {
  const tab = await getTab(id);
  const allowed = scriptsAllowed();
  if (allowed === null) throw new Fail('UNSUPPORTED', 'Scripts need Chrome 135 or later.');
  if (!allowed) throw new Fail('USER_SCRIPTS_OFF', '');
  await arrived(tab.id, stopAt, frame ? Number(/^f?(\d+)$/.exec(frame)?.[1] ?? 0) : 0);
  const frameId = frame ? Number(/^f?(\d+)$/.exec(frame)?.[1] ?? NaN) : 0;
  if (!Number.isFinite(frameId)) throw new Fail('INVALID_ARGUMENT', `frame looks like f3, not ${frame}.`);
  await ensureInjected(tab.id, [frameId], stopAt).catch(() => {});
  // The page hooks go in first, so what a script puts in place of one, such as window.prompt, is what counts
  await injectHooks(tab.id, frameId);
  await startsActing(tab.id, frameId, stopAt + 3000);
  const t0 = Date.now();
  const execute = async (source, where, own = false) => {
    beforeStop(stopAt);
    let out;
    try {
      out = await withTimeout(chrome.userScripts.execute({ target: { tabId: tab.id, frameIds: [frameId] }, js: [{ code: source }], injectImmediately: true, ...where }), Math.min(Number(timeoutMs), stopAt - Date.now()), 'The script');
    } catch (e) {
      if (own && e.code === 'TIMEOUT') throw new Fail('SCRIPT_RUNNING', `It took longer than ${Math.round(Number(timeoutMs) / 1000)} s.`);
      if (e instanceof Fail) throw e;
      throw scriptingError(e, tab);
    }
    if (!out || !out[0]) throw new Fail('SCRIPT_ERROR', 'The page navigated before the script answered.');
    return out[0].result;
  };
  const run = (source, own) => execute(source, { world: world === 'main' ? 'MAIN' : 'USER_SCRIPT' }, own);
  // What it copies goes to the agent, as in any other step. The other world has functions of its own for that, and only
  // agents' scripts run there, so they are replaced for good.
  const board = ms => chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, world: 'MAIN', injectImmediately: true, args: [ms], func: ms => { document.dispatchEvent(new CustomEvent('__ebu-arm', { detail: JSON.stringify({ board: ms }) })); return window.__ebuHooks?.kept?.splice(0) ?? []; } }).then(([r]) => r?.result ?? [], () => []);
  if (world === 'main') await board(Math.min(Number(timeoutMs), stopAt - Date.now()));
  else await run(`if (!globalThis.__ebuKept) { const kept = globalThis.__ebuKept = []; const board = globalThis.Clipboard?.prototype;
    if (board) { board.writeText = async t => { kept.push(String(t)); }; board.write = async items => { for (const i of items) { const t = ['text/plain', 'text/html'].find(x => i.types.includes(x)); kept.push(t ? await (await i.getType(t)).text() : '(' + i.types.join(', ') + ')'); } }; }
    const command = Document.prototype.execCommand; Document.prototype.execCommand = function (name) { const what = String(name).toLowerCase(); if (what !== 'copy' && what !== 'cut') return command.apply(this, arguments);
      const el = this.activeElement; if (el?.type === 'password') return false; let text = ''; try { text = el && el.selectionStart != null ? el.value.slice(el.selectionStart, el.selectionEnd) : ''; } catch {} kept.push(text || String(this.getSelection() || '')); if (what === 'cut') command.call(this, 'delete'); return true; }; }`);
  const taken = async () => (world === 'main' ? board(500) : run('globalThis.__ebuKept?.splice(0) ?? []').catch(() => []));
  // Chrome hands back an empty value for a script that does not parse, throws or rejects, and names no error. So a
  // step that never runs the code shows whether it parses, and the run itself catches what the code throws.
  const parses = async source => (await run(`if (false) {\n${source}\n}\n'parses'`)) === 'parses';
  const caught = "catch (e) { return { failed: String((e && e.name && `${e.name}: ${e.message}`) || e) }; }";
  // One expression, statements whose last value counts, as in a console, or a function body with return or await
  const expression = code.replace(/[;\s]+$/, '');
  let r;
  if (await parses(`(async () => { return (\n${expression}\n); });`)) r = await run(`(async () => { try { return { value: await (\n${expression}\n) }; } ${caught} })()`, true);
  else if (await parses(code)) {
    const mark = `failed${crypto.getRandomValues(new Uint32Array(3)).join('')}`;
    const value = await run(`try {\n${code}\n} catch (e) { ({ '${mark}': String((e && e.name && \`\${e.name}: \${e.message}\`) || e) }); }`, true);
    r = value && typeof value === 'object' && value[mark] ? { failed: value[mark] } : { value };
  } else if (await parses(`(async () => {\n${code}\n});`)) r = await run(`(async () => { try { return { value: await (async () => {\n${code}\n})() }; } ${caught} })()`, true);
  else {
    // Only a world that may evaluate strings can say what is wrong with it
    await chrome.userScripts.configureWorld({ worldId: 'ebu-parse', csp: "script-src 'unsafe-eval'" });
    r = { failed: await execute(`try { new (async () => {}).constructor(${JSON.stringify(code)}); '' } catch (e) { \`\${e.name}: \${e.message}\` }`, { world: 'USER_SCRIPT', worldId: 'ebu-parse' }) || 'SyntaxError' };
  }
  if (r?.failed) { await taken(); throw new Fail('SCRIPT_ERROR', r.failed); }
  const value = r?.value ?? null;
  const text = JSON.stringify(value) ?? 'null';
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  await sleep(100);
  const copies = (await taken() || []).filter(Boolean).map(copyNote);
  const after = await getTab(tab.id).catch(() => tab);
  const opened = recentTabs.filter(x => x.at >= t0 && x.by === tab.id).map(x => ({ id: x.id, url: x.url || '', ...(x.outside ? { outside: true } : {}) }));
  const effect = { ...(after.url !== tab.url ? { navigated: { url: after.url, title: after.title || '' } } : {}), ...(opened.length ? { openedTabs: opened } : {}), ...(copies.length ? { changes: copies } : {}) };
  return { ...(text.length > SCRIPT_LIMIT ? { value: text.slice(0, SCRIPT_LIMIT), truncated: true, length: text.length } : { value }), type, ...(Object.keys(effect).length ? { effect } : {}) };
}

// ---------- places on the page ----------

// Turns a place inside a frame into one of the page itself, step by step through the frames around it
async function throughFrames(tabId, frameId, show) {
  const chain = [];
  for (let f = frameId; f; ) {
    const info = await chrome.webNavigation.getFrame({ tabId, frameId: f }).catch(() => null);
    if (!info || info.parentFrameId < 0) throw new Fail('ELEMENT_STALE', 'The frame is no longer on the page. Read the page again.');
    const number = `n${[...crypto.getRandomValues(new Uint32Array(2))].join('')}`;
    await page(tabId, 'frameListen', { number }, info.parentFrameId, 5000);
    await page(tabId, 'frameHello', { number }, f, 5000);
    chain.push({ parent: info.parentFrameId, number });
    f = info.parentFrameId;
  }
  // Brought into view from the outside in, then measured from the inside out
  if (show) for (const c of [...chain].reverse()) await page(tabId, 'frameBox', { number: c.number, show: true }, c.parent, 5000);
  return chain;
}
async function focusFrame(tabId, frameId) {
  for (const c of (await throughFrames(tabId, frameId, false)).reverse()) await page(tabId, 'frameFocus', { number: c.number }, c.parent, 3000);
}
async function rectOnPage(tabId, op, params, frameId, stopAt) {
  const chain = frameId ? await throughFrames(tabId, frameId, true) : [];
  const r = await page(tabId, op, params, frameId, PAGE_TIMEOUT_MS, stopAt);
  if (!frameId) return r;
  let rect = r.rect;
  for (const c of chain) {
    const box = await page(tabId, 'frameBox', { number: c.number }, c.parent, 5000);
    rect = { x: box.x + rect.x * box.scale, y: box.y + rect.y * box.scale, width: rect.width * box.scale, height: rect.height * box.scale };
  }
  return { ...r, ...(await page(tabId, 'viewport', {}, 0, 5000)), rect };
}
async function hitOnPage(tabId, ref, x, y) {
  const frameId = refFrame(ref);
  const chain = frameId ? await throughFrames(tabId, frameId, false) : [];
  for (const c of chain.reverse()) {
    const hit = await page(tabId, 'frameHit', { number: c.number, x, y }, c.parent, 4000);
    if (!hit.hit) return hit;
    ({ x, y } = hit);
  }
  return page(tabId, 'hitTest', { ref, x, y }, frameId, 4000);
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
  if (msg && msg.ebuCss) {
    if (!/^https?:/.test(msg.ebuCss)) return false;
    fetch(msg.ebuCss, { signal: AbortSignal.timeout(3000) }).then(async r => sendResponse({ text: r.ok && /css/i.test(r.headers.get('content-type') || '') ? (await r.text()).slice(0, 4e6) : '' }), () => sendResponse({ text: '' }));
    return true;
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
  'page.act': stepOn(act),
  'page.observe': p => (p.phase === 'end' ? stepOn(observe)(p) : observe(p)),
  async 'page.rect'({ id, ref }) {
    const r = await rectOnPage(Number(id), 'rect', { ref }, refFrame(ref));
    const { tab, window } = await windowOf(id);
    return { ...r, window, title: tab.title, tabActive: tab.active };
  },
  // The check the desktop helper makes just before it presses the mouse at a point it already
  // moved the pointer to: the tab still shows in windowId, the Chrome window the helper presses
  // in, and the element is what the page has under that point. Nothing scrolls or moves. The page
  // answers in the tab whether it shows or not, so the tab is checked again once it has answered.
  async 'page.hit'({ id, ref, x, y, windowId }) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Fail('INVALID_ARGUMENT', 'page.hit needs x and y in CSS pixels of the viewport.');
    if (!Number.isFinite(windowId)) throw new Fail('INVALID_ARGUMENT', 'page.hit needs windowId, the Chrome window the helper presses in.');
    const shows = t => t.windowId !== windowId ? { tabActive: false, otherWindow: true } : t.active ? null : { tabActive: false };
    const before = shows(await getTab(Number(id)));
    if (before) return before;
    const hit = await hitOnPage(Number(id), ref, x, y);
    return shows(await getTab(Number(id))) || { tabActive: true, ...hit };
  },
  'page.screenshot': screenshot,
  'page.script': stepOn(runScript),
  'stage.take': stageTake,
  'stage.show': stageShow,
  'stage.release': stageRelease,
  'tabs.marks': setMarks,
  // A new window of the agents', which the desktop helper keeps out of sight from its creation on
  'stage.new': ({ bounds, state, stopAt }) => inStageQueue(async () => { await stagesLoaded; beforeStop(stopAt); const windowId = await newStage(false, bounds, state); if (Date.now() >= stopAt) { await closeEmptyStage(windowId); beforeStop(stopAt); } return { windowId, window: { title: stages.get(windowId).title } }; }),
  'tabs.zoom': setZoom,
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
  // Whether the page holds files Chrome's Open dialog gave it, in the field it opened, and which of them it names
  'upload.check': ({ id, ref, names }) => page(Number(id), 'filesShown', { names }, refFrame(ref), 3000),
  'file.chunk': async p => takeChunk(p),
  async 'login.prepare'({ id, ref, stopAt }) {
    const r = await rectOnPage(Number(id), 'focusField', { ref }, refFrame(ref), stopAt);
    if (!r.focused) throw new Fail('NOT_INTERACTABLE', `${r.field} did not take focus.`);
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
  async 'extension.info'() {
    return { version: VERSION, build: BUILD, id: chrome.runtime.id, browser: navigator.userAgent, userScripts: scriptsAllowed() };
  },
};

// ---------- start ----------

chrome.runtime.onStartup.addListener(() => { connect(); setTimeout(() => chrome.storage.local.remove('lastWindow').catch(() => {}), 20000); });
chrome.runtime.onInstalled.addListener(() => connect());
chrome.alarms.create('ebu-keep-connected', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(a => {
  if (a.name !== 'ebu-keep-connected') return;
  if (!port) connect();
  const on = scriptsAllowed();
  if (port && lastScripts !== undefined && on !== lastScripts) sendEvent('userscripts.changed', { on: (lastScripts = on) });
  if (homes.size || stages.size) tidyStages();
});
connect();
