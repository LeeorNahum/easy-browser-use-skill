#!/usr/bin/env node
// The one easy-browser-use server per Windows user. Adapters (one per agent session) and the native host (one per
// Chrome profile connection) reach it over a named pipe. It owns sessions and which agent opened which tab, talks to
// the extension and to the desktop helper, launches Chrome when it is closed, and saves and confirms files.
// Listening on the pipe is the singleton lock: a second server that cannot listen exits at once.
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { VERSION, extensionBuild, installed, repoDir, ensureStateDir, logTo, newToken, onJsonLines, pipePath, readJson, sendLine, serverJson, sleep, stateDir, writeJsonAtomic } from './common.mjs';
import { launchChrome, profileInUse } from './chrome.mjs';
import { FileError, confirmFile, downloadsDir, moveFile, resolveFolder, safeName, uniquePath } from './files.mjs';
import { RESERVE_MS, deadlineAt, msLeft, outsideCall, withDeadline } from './deadline.mjs';
import { HelperClient } from './helper-client.mjs';
import * as messages from './messages.mjs';
import { schemaOf, toolNames } from './tools.mjs';
import { scheduleUpdates, updateStatus } from './update.mjs';

const log = logTo('server.log');
// Which code this server runs: the commit of the checkout it runs from when there is one, else the version
const serverBuild = (() => {
  try {
    const head = readFileSync(join(repoDir, '.git'), 'utf8').trim();
    const gitDir = head.startsWith('gitdir:') ? head.slice(7).trim() : join(repoDir, '.git');
    const ref = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    if (!ref.startsWith('ref:')) return ref.slice(0, 7);
    const name = ref.slice(4).trim();
    try { return readFileSync(join(gitDir, name), 'utf8').trim().slice(0, 7); } catch {}
    const common = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
    const root = isAbsolute(common) ? common : join(gitDir, common);
    try { return readFileSync(join(root, name), 'utf8').trim().slice(0, 7); } catch {}
    const packed = readFileSync(join(root, 'packed-refs'), 'utf8');
    return packed.split('\n').find(l => l.endsWith(` ${name}`))?.slice(0, 7) ?? VERSION;
  } catch { return VERSION; }
})();
const logHelper = logTo('helper.log');
// What an agent with only the tool text runs to set the computer up
const INSTALL_COMMAND = 'npx --yes github:LeeorNahum/easy-browser-use-skill install';
const token = newToken();
const startedAt = new Date().toISOString();

// Timings, in milliseconds. EBU_FAST shortens the waits for tests.
const fast = Boolean(process.env.EBU_FAST);
const GRACE_MS = Number(process.env.EBU_GRACE_MS ?? 5 * 60000);
// An agent's tab that no call has used for this long closes by itself. Agents are never told this limit.
const TAB_IDLE_MS = Number(process.env.EBU_TAB_IDLE_MS ?? 60 * 60000);
const IDLE_EXIT_MS = Number(process.env.EBU_IDLE_EXIT_MS ?? 10 * 60000);
const EXT_WAIT_RUNNING_MS = fast ? 1500 : 10000;
const EXT_WAIT_LAUNCHED_MS = fast ? 3000 : 20000;
const OP_MS = 30000;
// A request tells the extension to start nothing after a moment this long before the server stops waiting for it,
// so a step it starts in time is answered while the caller still listens
const EXT_ANSWER_MS = 2000;
// How long Chrome may still take to carry out a step the extension started just before a request's deadline, once
// the connection that carried the request has closed and no answer can come
const EXT_SETTLE_MS = 2000;
const CHUNK_BYTES = 384 * 1024; // 512 KB once base64, under Chrome's 1 MB limit for host to extension messages

class ToolError extends Error {
  constructor(code, detail, data) { super(detail ?? code); this.code = code; this.detail = detail; this.data = data; }
}

// ---------- state that survives a restart ----------

const stateFile = join(stateDir, 'state.json');
const saved = readJson(stateFile) ?? {};
let browserSession = saved.browserSession;
// tab id -> { session, opened, used, kept, byAction }, where used is when a call last named the tab
const owners = new Map(Object.entries(saved.owners ?? {}).map(([tab, o]) => [Number(tab), o]));
// watch id -> { session, tab, fired }: the wait_for watches agents started, until they end or are stopped
const watches = new Map(Object.entries(saved.watches ?? {}));
// session id -> { connected, lastSeen, harness }
// Sessions read back after a restart are marked restored: their adapters are reconnecting, so their tabs are held
const sessions = new Map(Object.entries(saved.sessions ?? {}).map(([id, s]) => [id, { ...s, connected: false, restored: true, lastSeen: Date.now() }]));
// Written at once, not batched, so a server killed right after a call keeps what that call changed
function saveState() {
  try {
    writeJsonAtomic(stateFile, {
      browserSession,
      owners: Object.fromEntries(owners),
      watches: Object.fromEntries(watches),
      sessions: Object.fromEntries([...sessions].map(([id, s]) => [id, { harness: s.harness, lastSeen: s.lastSeen }])),
    });
  } catch (error) { log('could not save state', error.message); }
}

// ---------- the extension, through the native host ----------

let ext; // { socket, hello, since }
const extPending = new Map(); // id -> the waiting caller's answer
// Requests the extension may still act on, whether or not their caller still waits: id -> { socket, deadline }. One
// leaves when the extension answers it, or, once the connection that carried it has closed, when its deadline and
// EXT_SETTLE_MS have passed, since the extension starts nothing for a request after its deadline.
const extOutstanding = new Map();
let extWaiters = [];
let nextExtId = 1;
const generation = randomBytes(3).toString('hex'); // request ids never repeat across server restarts
const incoming = new Map(); // transfer id -> { file, fd, seq, bytes }

function extConnected(socket, hello) {
  if (ext && ext.socket !== socket) ext.socket.destroy();
  ext = { socket, hello, since: Date.now(), watchesCompared: false };
  log('extension connected', hello);
  if (hello.browserSession && hello.browserSession !== browserSession) {
    // Chrome restarted, so every tab id it hands out is new and the old ownership means nothing
    if (browserSession) log('Chrome restarted, so tab ownership was reset');
    owners.clear();
    watches.clear();
    browserSession = hello.browserSession;
    saveState();
  }
  chore('comparing watches with the extension', reconcileWatches);
  for (const resolve of extWaiters) resolve(true);
  extWaiters = [];
}

function extDisconnected(socket) {
  if (!ext || ext.socket !== socket) return;
  ext = undefined;
  log('extension disconnected');
  for (const [id, call] of extPending) {
    extPending.delete(id);
    call({ ok: false, error: { code: 'EXTENSION_NOT_CONNECTED', message: 'The extension disconnected during the call.' } });
  }
  for (const transfer of incoming.values()) try { closeSync(transfer.fd); } catch {}
  incoming.clear();
}

function waitForExtension(ms) {
  if (ext) return Promise.resolve(true);
  return new Promise(resolve => {
    const done = value => { clearTimeout(timer); extWaiters = extWaiters.filter(w => w !== done); resolve(value); };
    const timer = setTimeout(() => done(false), ms);
    extWaiters.push(done);
  });
}

let ensuring;
async function ensureExtension() {
  if (ext) return;
  ensuring ??= (async () => {
    if (profileInUse()) {
      if (await waitForExtension(EXT_WAIT_RUNNING_MS)) return;
      throw new ToolError('EXTENSION_NOT_CONNECTED', await extensionDiagnosis());
    }
    const launched = await launchChrome(log);
    if (!launched.ok) throw new ToolError('CHROME_NOT_RUNNING', launched.reason);
    if (await waitForExtension(EXT_WAIT_LAUNCHED_MS)) return;
    if (!profileInUse()) throw new ToolError('CHROME_NOT_RUNNING', `Chrome was launched from ${launched.exe} but is not running.`);
    throw new ToolError('EXTENSION_NOT_CONNECTED', await extensionDiagnosis());
  })().finally(() => { ensuring = undefined; });
  return ensuring;
}

async function extensionDiagnosis() {
  const manifest = join(stateDir, 'native-host.json');
  if (!existsSync(manifest)) return `Chrome is running but the native host is not set up on this computer. Run ${INSTALL_COMMAND} to set it up.`;
  return 'Chrome is running but the Easy Browser Use extension has not connected. It may be missing, turned off, or blocked in this Chrome profile.';
}

// Nothing goes to Chrome once the call's time is up, and no answer is waited for past it
async function extRequest(op, params = {}, limitMs = OP_MS) {
  await ensureExtension();
  const timeoutMs = Math.min(limitMs, msLeft());
  if (timeoutMs <= 0) throw new ToolError('EXPIRED', 'Its next step in Chrome was not started.');
  return extSend(op, params, timeoutMs);
}

// A request to the extension as it is connected now, never launching Chrome or waiting for it. Its deadline comes
// EXT_ANSWER_MS (at most a quarter of the wait) before this server stops waiting, and the extension starts nothing in
// Chrome or a page from then on. The request counts as under way until extOutstanding lets it go, even when its
// caller stopped waiting.
async function extSend(op, params = {}, timeoutMs = OP_MS) {
  const id = `r${generation}-${nextExtId++}`;
  const deadline = Date.now() + timeoutMs - Math.min(EXT_ANSWER_MS, timeoutMs / 4);
  const answer = await new Promise(resolve => {
    const timer = setTimeout(() => {
      extPending.delete(id);
      resolve({ ok: false, error: { code: 'TIMEOUT', message: `Chrome did not finish ${op} within ${Math.round(timeoutMs / 1000)} s.` } });
    }, timeoutMs);
    extPending.set(id, answer => { clearTimeout(timer); resolve(answer); });
    const socket = ext?.socket;
    if (socket && sendLine(socket, { type: 'request', id, op, params, deadline })) extOutstanding.set(id, { socket, deadline });
    else {
      clearTimeout(timer);
      extPending.delete(id);
      resolve({ ok: false, error: { code: 'EXTENSION_NOT_CONNECTED', message: 'The extension is not connected.' } });
    }
  });
  if (!answer.ok) throw new ToolError(answer.error?.code ?? 'INTERNAL', answer.error?.message, answer.error?.data);
  return answer.result ?? {};
}

function handleExtensionMessage(socket, message) {
  if (message.type === 'hello') { extConnected(socket, message); return; }
  if (message.type === 'response') {
    extOutstanding.delete(message.id);
    const call = extPending.get(message.id);
    if (call) { extPending.delete(message.id); call(message); }
    return;
  }
  if (message.type === 'event') { onExtensionEvent(message); return; }
  if (message.type === 'request') {
    let answer;
    try { answer = { ok: true, result: onExtensionRequest(message.op, message.params ?? {}) }; } catch (error) {
      answer = { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } };
    }
    sendLine(socket, { type: 'response', id: message.id, ...answer });
  }
}

function onExtensionRequest(op, params) {
  if (op !== 'file.chunk') throw Object.assign(new Error(`unknown op ${op}`), { code: 'UNSUPPORTED' });
  let transfer = incoming.get(params.transfer);
  // A file the page built during an ordinary click, which the extension caught: it goes to Downloads, the way
  // Chrome would have saved it, and the click result says where
  if (!transfer && params.seq === 0 && downloadsFolder && actionsInFlight > 0 && /^c[0-9a-z]+$/.test(String(params.transfer))) {
    transfer = openIncoming(join(downloadsFolder, `.ebu-${randomBytes(4).toString('hex')}.part`), params.transfer);
    transfer.auto = true;
  }
  if (!transfer) throw Object.assign(new Error(`unknown transfer ${params.transfer}`), { code: 'INVALID_ARGUMENT' });
  if (params.seq !== transfer.seq) throw Object.assign(new Error(`chunk ${params.seq} came where ${transfer.seq} was expected`), { code: 'INVALID_ARGUMENT' });
  const bytes = Buffer.from(params.data ?? '', 'base64');
  writeSync(transfer.fd, bytes);
  transfer.seq++;
  transfer.bytes += bytes.length;
  if (params.name) transfer.name = params.name;
  if (params.mime) transfer.mime = params.mime;
  if (params.last) {
    closeSync(transfer.fd);
    transfer.closed = true;
    if (transfer.auto) {
      incoming.delete(transfer.id);
      if (transfer.bytes === 0) {
        try { unlinkSync(transfer.file); } catch {}
        autoSaved.set(transfer.id, { error: 'The download capture received no bytes. Nothing was saved.', at: Date.now() });
        return {};
      }
      try {
        const saved = moveFile(transfer.file, uniquePath(downloadsFolder, safeName(transfer.name, 'download')));
        markOfTheWeb(saved, {});
        autoSaved.set(transfer.id, { saved, bytes: transfer.bytes, at: Date.now() });
        log('saved a file the page built during a click', saved);
      } catch (error) { log('could not save a captured download', error.message); }
    }
  }
  return {};
}

let downloadsFolder;
let actionsInFlight = 0; // a page-built download is only taken while an agent's action is running
downloadsDir().then(folder => { downloadsFolder = folder; });
const autoSaved = new Map(); // transfer -> { saved, bytes, at }
const claimedDownloads = new Set(); // Chrome download ids already given to a call
setInterval(() => { for (const [k, v] of autoSaved) if (Date.now() - v.at > 600000) autoSaved.delete(k); }, 60000).unref();

// Files saved from the web carry the Mark of the Web, as Chrome's own downloads do, so Windows and other programs
// treat them with the same care
function markOfTheWeb(path, { url, pageUrl } = {}) {
  if (process.platform !== 'win32') return;
  const lines = ['[ZoneTransfer]', 'ZoneId=3'];
  if (pageUrl) lines.push(`ReferrerUrl=${pageUrl}`);
  if (url) lines.push(`HostUrl=${url}`);
  try { writeFileSync(`${path}:Zone.Identifier`, `${lines.join('\r\n')}\r\n`); } catch (error) { log('could not mark a saved file as from the web', path, error.message); }
}

function openIncoming(file, id = `x${randomBytes(4).toString('hex')}`) {
  const fd = openSync(file, 'wx'); // a new file, never one that exists
  const transfer = { id, file, fd, seq: 0, bytes: 0, closed: false };
  incoming.set(id, transfer);
  return transfer;
}

function closeIncoming(transfer, keep) {
  incoming.delete(transfer.id);
  if (!transfer.closed) { try { closeSync(transfer.fd); } catch {} transfer.closed = true; }
  if (!keep) { try { unlinkSync(transfer.file); } catch {} }
}

async function sendFileToExtension(path) {
  const data = readFileSync(path);
  const transfer = `u${randomBytes(4).toString('hex')}`;
  for (let seq = 0, offset = 0; offset < data.length || seq === 0; seq++, offset += CHUNK_BYTES) {
    const slice = data.subarray(offset, offset + CHUNK_BYTES);
    await extRequest('file.chunk', { transfer, seq, data: slice.toString('base64'), last: offset + CHUNK_BYTES >= data.length });
  }
  return { transfer, bytes: data.length };
}

function onExtensionEvent({ event, data }) {
  if (event === 'tab.removed' && owners.delete(Number(data?.tab ?? data?.id))) saveState();
  // A watch that fired stops keeping its tab in use, and its tab counts as used when it fired
  if (event === 'watch.fired') {
    const watch = watches.get(String(data?.watch));
    if (watch && !watch.fired) { watch.fired = true; markUsed(watch.tab); }
  }
}

// Tab housekeeping (comparing watches with the extension, closing the tabs an ended session left or nobody used) works
// in Chrome as a call does: it does not start while setup holds the server, and setup waits for one already running as
// for a running call.
let chores = 0;
async function chore(what, run) {
  if (maintenance) return;
  chores++;
  try { await run(); } catch (error) { log(`${what} failed`, error.message); } finally { chores--; }
}

// Once per connection the server compares its watch records with the watches the extension still runs, and tries
// again with each sweep until that succeeds. Chrome empties them when the extension reloads or updates, and a watch
// that fired while the connection was down told nobody. A lost watch stops keeping its tab, and the agent that
// continues it hears it is gone. Records made after the question was asked are left alone, since the answer cannot
// know them.
async function reconcileWatches() {
  const link = ext;
  if (!link || link.watchesCompared || link.comparing) return;
  const asked = [...watches.keys()];
  if (!asked.length) { link.watchesCompared = true; return; }
  link.comparing = true;
  let live;
  try { ({ watches: live = [] } = await extSend('watch.list', {}, 10000)); } finally { link.comparing = false; }
  if (ext !== link) return; // another connection took over and asks again
  link.watchesCompared = true;
  const running = new Map(live.map(w => [String(w.watch), w]));
  let changed = false;
  for (const id of asked) {
    const record = watches.get(id);
    if (!record) continue;
    const there = running.get(id);
    if (there && (record.fired || !there.fired)) continue;
    // Gone, or fired with nobody told: either way the watch no longer runs, and the hour counts from now
    if (there) record.fired = true; else watches.delete(id);
    markUsed(record.tab);
    changed = true;
  }
  if (changed) { saveState(); log('watch records brought in line with the extension'); }
}

// ---------- the desktop helper ----------

const dialogs = []; // dialogs the helper saw and that are still open: { id, kind, title, window, at, handled, action }
const dialogWaiters = new Set();
// Agent actions in flight that may raise a dialog: { session, tabId, win, started, until, dialogs, settled }
const expecting = new Set();
const helper = new HelperClient({ log, logHelper, onEvent: onHelperEvent });

// Whether a Chrome window the helper describes ({ id, title, rect: [left, top, width, height] in pixels, minimized })
// is the window the extension describes ({ left, top, width, height } in DIPs, its state, and its active tab's
// title). A Save As belongs to the browser window, whichever tab raised it, so the window's active tab is what its
// title shows. Bounds are compared at the display scales Windows offers, as the helper does. A minimized window has
// no bounds worth comparing, so both sides must say minimized instead.
const SCALES = [1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 3];
function sameWindow(helperWindow, win) {
  if (!helperWindow || !win) return false;
  const titled = typeof win.activeTabTitle === 'string' && typeof helperWindow.title === 'string'
    && helperWindow.title.startsWith(`${win.activeTabTitle} - `);
  if (!titled) return false;
  if (helperWindow.minimized || win.state === 'minimized') return Boolean(helperWindow.minimized && win.state === 'minimized');
  const [l, t, w, h] = helperWindow.rect ?? [];
  return [l, t, w, h].every(Number.isFinite) && [win.left, win.top, win.width, win.height].every(Number.isFinite)
    && SCALES.some(sc => Math.abs(l - win.left * sc) <= 12 && Math.abs(t - win.top * sc) <= 12
      && Math.abs(w - win.width * sc) <= 12 && Math.abs(h - win.height * sc) <= 12);
}

const describeWindow = w => {
  const active = (w.tabs ?? []).find(t => t.active);
  return { windowId: w.id, left: w.left, top: w.top, width: w.width, height: w.height, state: w.state, activeTabTitle: active?.title, tabs: (w.tabs ?? []).map(t => t.title ?? '') };
};

// Which Chrome window (the extension's id) owns a dialog, read fresh at the moment it appears, since other agents'
// tabs change a window's title. Undefined unless exactly one window matches.
async function chromeWindowOf(dialog) {
  if (!dialog.window) return undefined;
  try {
    // The user's Chrome can take several seconds to answer when it is busy, and a timeout here would leave a Save As unseen
    const { windows = [] } = await extRequest('tabs.list', {}, 15000);
    const hits = windows.filter(w => sameWindow(dialog.window, describeWindow(w)));
    if (hits.length !== 1) log('dialog window not tied', hits.length, dialog.window, windows.map(describeWindow));
    return hits.length === 1 ? hits[0].id : undefined;
  } catch (error) { log('dialog window lookup failed', error.message); return undefined; }
}

// Actions that can raise a dialog run one at a time per Chrome window, so a dialog in a window has at most one
// action it can belong to, even with five agents sharing the agents' window. An action still waiting its turn when
// its call's time is up gives up its place and never runs.
const windowLocks = new Map();
const unclaimedPrompts = new Map(); // Chrome window id -> prompts no single action could claim
async function withWindowLock(windowId, run) {
  const before = windowLocks.get(windowId) ?? Promise.resolve();
  let release;
  const mine = new Promise(done => { release = done; });
  const chain = before.then(() => mine);
  windowLocks.set(windowId, chain);
  const done = () => {
    release();
    if (windowLocks.get(windowId) === chain) windowLocks.delete(windowId);
  };
  let timer;
  const left = msLeft();
  const turn = await Promise.race([
    before.then(() => true),
    ...(Number.isFinite(left) ? [new Promise(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, left)); })] : []),
  ]);
  clearTimeout(timer);
  if (!turn) {
    before.then(done);
    throw new ToolError('EXPIRED', 'Another action in the same Chrome window ran the whole time, so this one was not started.');
  }
  try { return await run(); } finally { done(); }
}

async function onHelperEvent({ event: kind, data }) {
  let event = kind;
  if (event === 'dialog.gone') {
    const i = dialogs.findIndex(d => d.id === data?.id);
    if (i >= 0) dialogs.splice(i, 1);
    for (const [w, list] of unclaimedPrompts) {
      const kept = list.filter(d => d.id !== data?.id);
      if (kept.length) unclaimedPrompts.set(w, kept); else unclaimedPrompts.delete(w);
    }
    return;
  }
  // A dialog the helper first saw as one kind and now sees as another (a box that became a Save As) is handled as
  // new, unless it was already answered or claimed
  if (event === 'dialog.changed') {
    const old = dialogs.find(d => d.id === data?.id);
    if (old?.handled || old?.action) return;
    if (old) dialogs.splice(dialogs.indexOf(old), 1);
    event = 'dialog.appeared';
  }
  if (event !== 'dialog.appeared') return;
  // firstSeen 0 means the helper found it already open when it started, so it is older than any action
  const seenAt = Number(data?.firstSeen);
  const dialog = { ...data, at: data?.firstSeen === 0 ? 0 : (seenAt || Date.now()) };
  log('dialog appeared', dialog);
  if (dialog.answering) return; // a request of ours is already answering it
  dialogs.push(dialog);
  if (dialogs.length > 20) dialogs.shift();
  if (dialog.kind === 'credential') return; // Windows Security and the like: only the user answers
  const windowId = await chromeWindowOf(dialog);
  if (windowId === undefined) return; // no window to tie it to: left for the user, and listed by status
  dialog.windowId = windowId;
  const waiters = [...dialogWaiters].filter(w => w.kind === dialog.kind && w.windowId === windowId && dialog.at >= w.started);
  const live = [...expecting].filter(e => e.windowId === windowId && e.until > Date.now() && e.started <= dialog.at);
  // Actions in one window run one at a time, so the one still running is the likeliest owner. One that finished a
  // moment ago only owns the dialog when nothing else could.
  // That preference is for prompts only: a Save As still needs exactly one action that could have raised it.
  const running = live.filter(e => !e.settled);
  const owners = dialog.kind === 'prompt' && running.length ? running : live;
  // An action that has gathered its result can no longer take a dialog, since its call is answering. It still counts
  // above, so a later action cannot take what may be its dialog either.
  if (waiters.length + owners.length !== 1 || (!waiters.length && owners[0].closed)) {
    // A prompt or a late Save As or Open nobody can be sure of is named in the next result from this window, so the
    // agent hears about it there, marked as possibly another agent's. A file dialog is never answered on a guess.
    if (['prompt', 'save', 'open'].includes(dialog.kind) && !waiters.length) {
      if (!unclaimedPrompts.has(windowId)) unclaimedPrompts.set(windowId, []);
      const list = unclaimedPrompts.get(windowId);
      dialog.unclaimed = true; // named later in this window, possibly raised by another agent sharing it
      list.push(dialog);
      if (list.length > 10) list.shift();
    }
    return;
  }
  if (waiters.length) { dialog.handled = { claimed: true }; waiters[0].resolve(dialog); return; }
  const action = owners[0];
  dialog.action = action;
  action.dialogs.push(dialog);
  // A Save As is answered only once the action itself shows it started a download. Until then it waits.
  if (dialog.kind === 'save' && action.settled) maybeAutoSave(dialog);
}

// The action said a download started (Chrome created a download item while it ran), so a Save As in its window is
// its own, and it is answered into Downloads at once rather than left sitting unseen. An action takes a dialog only
// while its call runs (onHelperEvent).
function maybeAutoSave(dialog) {
  const started = Boolean(dialog.action?.effect?.chromeDownloads?.length);
  if (!started || dialog.handled || !dialogs.includes(dialog)) return;
  autoSave(dialog);
}

// How long a call waits for its automatic Save As answer
const AUTO_SAVE_MS = 12000;

// The server answers it for the action that raised it, within the time of that action's call, whichever call is
// running now. The call waits for the helper's answer (dialogNews), so the dialog is never answered after it.
function autoSave(dialog) {
  return withDeadline(Math.min(dialog.action.at ?? Infinity, Date.now() + AUTO_SAVE_MS), () => autoSaveNow(dialog));
}

async function autoSaveNow(dialog) {
  dialog.handled = { pending: true };
  const answering = downloadsDir()
    .then(folder => helper.request('file_dialog.save', { folder, existing: true, window: dialog.window.id, dialog: dialog.id }, { limitMs: 10000 }))
    .catch(error => ({ ok: false, error: { message: error.message } }));
  dialog.answering = answering;
  const answer = await answering;
  if (answer.ok) {
    try { const file = await confirmSaved(answer.result); dialog.handled = { saved: file.path, bytes: file.bytes }; } catch (error) { dialog.handled = { error: { message: error.message } }; }
  } else if (answer.error?.code === 'EXPIRED') dialog.handled = { error: { message: 'The call\'s time ran out before it was answered.' } };
  else dialog.handled = { error: answer.error };
  log('answered a Save As an agent action raised', dialog.handled);
}

// Waits for a dialog of this kind in this Chrome window that appears from now on. Returns { promise, cancel }, and
// the caller cancels when another route wins, so a stale waiter never takes the next dialog.
function waitForDialog(kind, ms, win) {
  let waiter;
  const promise = new Promise(resolve => {
    waiter = { kind, windowId: win.windowId, started: Date.now() - 250, resolve: value => { clearTimeout(timer); dialogWaiters.delete(waiter); resolve(value); } };
    const timer = setTimeout(() => waiter.resolve(undefined), ms);
    dialogWaiters.add(waiter);
  });
  return { promise, cancel: () => waiter.resolve(undefined) };
}

// The Chrome window a tab is in: its id, and its bounds, state and active tab's title, as the helper can find it
async function windowOf(id) {
  const { windows = [] } = await extRequest('tabs.list', {}, 15000);
  const w = windows.find(x => (x.tabs ?? []).some(t => t.id === id));
  const win = w && describeWindow(w);
  if (win && typeof win.activeTabTitle === 'string' && (win.state === 'minimized' || [win.left, win.top, win.width, win.height].every(Number.isFinite))) return win;
  throw new ToolError('DIALOG_UNANSWERED', `The Chrome window of ${tabRef(id)} could not be identified, so no dialog was answered for it.`);
}

// The helper takes a window as its own id, or as bounds and a title. Its own id is better when a dialog gave one.
// The tab titles in tab-bar order let the helper tell apart windows with the same title and bounds
const helperWindow = win => ({ left: win.left, top: win.top, width: win.width, height: win.height, activeTabTitle: win.activeTabTitle, ...(win.tabs ? { tabs: win.tabs } : {}) });

// A Save As answer is confirmed on disk. When Chrome is still writing the file (the helper says downloading), the
// file appears once Chrome renames its .crdownload, so it is waited for, up to 90 s (inside the adapter's 150 s limit for a download), before giving up.
async function confirmSaved(result) {
  const deadline = Date.now() + (result?.downloading ? 90000 : 0);
  for (;;) {
    try { return confirmFile(result?.saved); } catch (error) {
      if (Date.now() >= deadline) throw new ToolError('DOWNLOAD_FAILED', result?.downloading ? `Chrome was still writing ${result?.saved} after 90 s.` : error.message, { reason: 'not_on_disk' });
    }
    await sleep(500);
  }
}

async function helperCall(op, params, options) {
  const answer = await helper.request(op, params, options);
  if (!answer.ok) {
    const { code = 'HELPER_UNAVAILABLE', message, data, shown } = answer.error ?? {};
    throw new ToolError(code, message, data ?? (shown ? { shown } : undefined));
  }
  return answer.result ?? {};
}

// What an extension step may take of a call's time, leaving the server room to finish the call after it
const stepBudget = (limitMs, afterMs) => Math.max(1000, Math.min(limitMs, msLeft()) - afterMs);

// ---------- sessions and tabs ----------

function parseTab(tab) {
  const match = /^t?(\d+)$/.exec(String(tab ?? '').trim());
  if (!match) throw new ToolError('INVALID_ARGUMENT', `tab must look like t812, not ${tab}.`);
  return Number(match[1]);
}
const tabRef = id => `t${id}`;

// An address as the address bar takes it: one without a scheme is an https address (http for this computer itself),
// never a path inside the extension, which is what Chrome makes of it otherwise.
function fullAddress(url) {
  const text = String(url ?? '').trim();
  // A scheme is a word and a colon, except where what follows the colon is a port: localhost:3000 is a host
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^:/\\?#]+:\d+([/\\?#]|$)/.test(text)) return text;
  return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])([:/\\?#]|$)/i.test(text) ? `http://${text}` : `https://${text}`;
}

// Acting on a tab (not just reading it) that another agent opened and then left takes it over, so an agent whose
// harness restarted keeps its tabs. Its adapter is gone, so the tab is otherwise closed when the grace period ends.
// A session restored after a server restart counts as present for 30 s, while its adapter reconnects. One whose
// adapter closed while this server ran is gone at once: that adapter died, and its agent comes back as a new session.
const RECONNECT_MS = fast ? 1000 : 30000;
const present = id => { const s = sessions.get(id); return Boolean(s && (s.connected || (s.restored && Date.now() - s.lastSeen < RECONNECT_MS))); };

function touch(session, tabId) {
  const owner = owners.get(tabId);
  if (owner && owner.session !== session && !present(owner.session)) {
    owner.session = session;
    saveState();
  }
}

function ownership(session, tabId) {
  const owner = owners.get(tabId);
  if (!owner) return 'user';
  if (owner.kept) return 'user';
  if (owner.session === session) return 'yours';
  return present(owner.session) ? 'agent' : 'left';
}

// Closes what an ended session still owns. Ownership and Chrome's run are checked again right before each close,
// since an agent may take a tab over, or Chrome may restart and reuse the id, while earlier closes run.
async function closeTabsOf(session) {
  const run = browserSession;
  const tabs = [...owners].filter(([, o]) => o.session === session && !o.kept).map(([id]) => id);
  const closed = [];
  for (const id of tabs) {
    if (!ext || browserSession !== run) break;
    const owner = owners.get(id);
    if (!owner || owner.session !== session || owner.kept || sessions.get(session)?.connected) continue;
    try { await extRequest('tabs.close', { id }, 10000); closed.push(id); } catch (error) { if (error.code !== 'TAB_NOT_FOUND') { log('could not close a left tab', id, error.message); continue; } }
    if (owners.get(id)?.session === session) owners.delete(id);
  }
  if (sessions.get(session)?.connected || [...owners.values()].some(o => o.session === session && !o.kept)) { saveState(); return; }
  for (const [watch, w] of watches) {
    if (w.session !== session) continue;
    extRequest('watch.stop', { watch }, 5000).catch(() => {});
    watches.delete(watch);
  }
  sessions.delete(session);
  saveState();
  if (closed.length) log('closed the tabs of an ended session', session, closed);
}

setInterval(() => {
  for (const [id, s] of sessions) {
    if (!s.connected && Date.now() - s.lastSeen > GRACE_MS) {
      if (!ext && [...owners.values()].some(o => o.session === id)) continue; // wait until the tabs can be closed
      chore('closing the tabs of an ended session', () => closeTabsOf(id));
    }
  }
}, fast ? 200 : 30000).unref();

// Every call that names a tab, reads included, marks it used when it starts and when it ends, and a tab stays in use
// while a call runs on it or a watch on it runs. The time is saved, so a server restart keeps it.
const callsOn = new Map(); // tab id -> calls running on it
function markUsed(tabId) {
  const owner = owners.get(tabId);
  if (!owner) return;
  owner.used = Date.now();
  saveState();
}
const watched = tabId => [...watches.values()].some(w => w.tab === tabId && !w.fired);

// A tab an agent opened, or a page its action opened, that nothing has used for TAB_IDLE_MS closes by itself, so an
// agent that forgets its tabs in a session that lasts for days does not leave them open. A kept tab and the tab in
// front of its window (the user may be looking at it) stay. The extension checks that as it closes the tab, since the
// user can select it at any moment. An agent that names the tab later gets TAB_NOT_FOUND.
const tabIdle = tabId => {
  const owner = owners.get(tabId);
  return Boolean(owner && !owner.kept && !callsOn.get(tabId) && !watched(tabId)
    && Date.now() - (owner.used ?? owner.opened ?? 0) >= TAB_IDLE_MS);
};
let sweeping = false;
async function closeIdleTabs() {
  if (sweeping || !ext || ![...owners.keys()].some(tabIdle)) return;
  sweeping = true;
  try {
    const run = browserSession;
    const closed = [];
    for (const id of [...owners.keys()]) {
      if (!ext || browserSession !== run) break;
      if (!tabIdle(id)) continue; // checked again right before each close, since calls go on meanwhile
      try {
        if ((await extRequest('tabs.close', { id, unlessActive: true }, 10000)).active) continue;
      } catch (error) {
        if (error.code !== 'TAB_NOT_FOUND') { log('could not close an unused tab', id, error.message); continue; }
      }
      owners.delete(id);
      saveState();
      closed.push(id);
    }
    if (closed.length) log('closed agent tabs no call used for a while', closed);
  } catch (error) { log('closing unused tabs failed', error.message); } finally { sweeping = false; }
}
setInterval(async () => {
  await chore('comparing watches with the extension', reconcileWatches);
  await chore('closing unused tabs', closeIdleTabs);
}, fast ? 200 : 60000).unref();

// Whether Chrome still has this tab, for calls that otherwise decide from ownership alone
async function tabExists(id) {
  const { windows = [] } = await extRequest('tabs.list');
  return windows.some(w => (w.tabs ?? []).some(t => t.id === id));
}

// ---------- tools ----------

const hostOf = url => { try { return new URL(url).hostname; } catch { return ''; } };

const handlers1 = {
  async list_tabs(session) {
    const { windows = [] } = await extRequest('tabs.list');
    const data = {
      windows: windows.map(w => ({
        window: `w${w.id}`, focused: Boolean(w.focused), state: w.state, ...(w.agentWindow ? { agentWindow: true } : {}),
        tabs: (w.tabs ?? []).map(t => ({
          tab: tabRef(t.id), position: t.index + 1, active: Boolean(t.active), title: t.title ?? '', url: t.url ?? '',
          owner: ownership(session, t.id), ...(t.pinned ? { pinned: true } : {}),
        })),
      })),
    };
    return data;
  },

  async open_tab(session, a) {
    a = { ...a, url: fullAddress(a.url) };
    // By default a background tab in the window the user used last. where: "agents" asks for the shared agents' window,
    // and new_window wins over both.
    await ensureExtension(); // the time Chrome takes to start does not count against the extension's step
    const r = await extRequest('tabs.open', { url: a.url, newWindow: Boolean(a.new_window), active: Boolean(a.focus), ...(a.where === 'agents' && !a.new_window ? { where: 'agents' } : {}), budgetMs: stepBudget(OP_MS, 2000) });
    // keep hands the tab to the user at once, as keep_tab does
    const kept = a.keep === true;
    owners.set(r.id, { session, opened: Date.now(), ...(kept ? { kept: true } : {}) });
    saveState();
    if (a.focus) await extRequest('tabs.activate', { id: r.id, focusWindow: true }).catch(() => {});
    return { tab: tabRef(r.id), window: `w${r.windowId}`, position: (r.index ?? 0) + 1, url: r.url ?? a.url, title: r.title ?? '', ...(kept ? { kept: true } : {}), ...(r.chromeDownloads?.length ? { chromeDownloads: r.chromeDownloads } : {}) };
  },

  async close_tab(session, a) {
    const id = parseTab(a.tab);
    await ensureExtension(); // ownership is decided against the Chrome run the close goes to
    const who = ownership(session, id);
    if (who === 'agent') throw new ToolError('TAB_NOT_OWNED', `${a.tab} belongs to another agent that is still running.`);
    if (who === 'user' && a.user_tab !== true) {
      if (!(await tabExists(id))) throw new ToolError('TAB_NOT_FOUND', `${a.tab} is closed.`);
      throw new ToolError('TAB_NOT_OWNED', `${a.tab} is the user's tab.`);
    }
    await extRequest('tabs.close', { id });
    owners.delete(id);
    saveState();
    return { closed: tabRef(id) };
  },

  async keep_tab(session, a) {
    const id = parseTab(a.tab);
    touch(session, id);
    const owner = owners.get(id);
    if (!owner) {
      if (!(await tabExists(id))) throw new ToolError('TAB_NOT_FOUND', `${a.tab} is closed.`);
      return { tab: tabRef(id), kept: true, already: 'user' };
    }
    if (owner.session !== session) throw new ToolError('TAB_NOT_OWNED', `${a.tab} belongs to another agent that is still running.`);
    owner.kept = true;
    saveState();
    return { tab: tabRef(id), kept: true };
  },

  async focus_tab(session, a) {
    const id = parseTab(a.tab);
    touch(session, id);
    await extRequest('tabs.activate', { id, focusWindow: true });
    return { tab: tabRef(id), focused: true };
  },

  async navigate(session, a) {
    const id = parseTab(a.tab);
    touch(session, id);
    if (!a.url && !a.action) throw new ToolError('INVALID_ARGUMENT', 'Give a url, or an action of back, forward or reload.');
    if (a.url) a = { ...a, url: fullAddress(a.url) };
    await ensureExtension();
    const r = await extRequest('tabs.navigate', { id, url: a.url, action: a.action, wait: 'load', budgetMs: stepBudget(45000, 2000) }, 45000);
    return { tab: tabRef(id), url: r.url, title: r.title, status: r.status, ...(r.chromeDownloads?.length ? { chromeDownloads: r.chromeDownloads } : {}) };
  },

  async read_page(session, a) {
    const id = parseTab(a.tab);
    // reading never takes a tab over
    const r = await extRequest('page.read', { id, mode: a.mode ?? 'snapshot', scope: a.scope, maxChars: a.max_chars });
    return { tab: tabRef(id), ...r };
  },

  async find(session, a) {
    const id = parseTab(a.tab);
    // reading never takes a tab over
    return { tab: tabRef(id), ...(await extRequest('page.find', { id, query: a.query })) };
  },

  async click(session, a) {
    if (a.real === true) return realClick(session, a);
    return act(session, a, { action: 'click', ref: a.ref, ...(a.confirm_dialogs === true ? { dialogs: 'accept' } : {}) });
  },
  async press_key(session, a) { return act(session, a, { action: 'press', ref: a.ref, key: a.key, ...(a.confirm_dialogs === true ? { dialogs: 'accept' } : {}) }); },
  async scroll(session, a) { return act(session, a, { action: 'scroll', ref: a.ref, direction: a.direction ?? 'down' }, { takeOver: false }); },

  async fill(session, a) {
    const id = parseTab(a.tab);
    touch(session, id);
    const results = [];
    const { news } = await expectDialogs(session, id, async () => {
      const chromeDownloads = [];
      for (const field of a.fields ?? []) {
        const action = typeof field.value === 'boolean' ? 'check' : 'fill';
        const r = await actOnce(id, { action, ref: field.ref, value: field.value });
        chromeDownloads.push(...(r.effect?.chromeDownloads ?? []));
        results.push({ ref: field.ref, ...r });
      }
      return { effect: { chromeDownloads } };
    });
    return { tab: tabRef(id), fields: results, ...news };
  },

  async screenshot(session, a) {
    const id = parseTab(a.tab);
    // reading never takes a tab over
    const wanted = a.path ? a.path : join(stateDir, 'screenshots', `${tabRef(id)}-${Date.now()}.png`);
    if (!isAbsolute(wanted)) throw new ToolError('INVALID_ARGUMENT', `path must be a full path, not ${a.path}.`);
    const folder = dirname(wanted);
    mkdirSync(folder, { recursive: true });
    // The image goes to a new file of its own first, and only a whole PNG takes the name, never over an existing file
    const transfer = openIncoming(join(folder, `.ebu-${randomBytes(4).toString('hex')}.part`));
    let r;
    try {
      r = await extRequest('page.screenshot', { id, transfer: transfer.id });
      closeIncoming(transfer, true);
    } catch (error) { closeIncoming(transfer, false); throw error; }
    const head = Buffer.alloc(8);
    const fd = openSync(transfer.file, 'r');
    readSync(fd, head, 0, 8, 0);
    closeSync(fd);
    if (!head.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
      unlinkSync(transfer.file);
      throw new ToolError('INTERNAL', 'Chrome sent something that is not a PNG image.');
    }
    const path = moveFile(transfer.file, uniquePath(folder, basename(wanted)));
    const file = confirmFile(path);
    return { tab: tabRef(id), path, bytes: file.bytes, ...(r.width ? { width: r.width, height: r.height } : {}), image: file.bytes < 1500000 };
  },

  async wait_for(session, a) {
    const timeoutMs = Math.min(Math.max(Number(a.timeout_s ?? 40), 1), 50) * 1000;
    let watch = a.watch;
    let id;
    if (!watch) {
      id = parseTab(a.tab);
      // watching never takes a tab over
      const until = {
        text: a.text, textGone: a.text_gone, urlMatches: a.url, titleChanges: a.title_changes,
        anyChange: a.any_change, ref: a.ref, refGone: a.ref_gone,
      };
      if (!Object.values(until).some(v => v !== undefined && v !== false)) throw new ToolError('INVALID_ARGUMENT', 'Say what to wait for: text, text_gone, url, title_changes, any_change, ref or ref_gone.');
      ({ watch } = await extRequest('watch.start', { id, until }));
      // A running watch keeps its tab in use between calls, until it fires or its session's tabs are closed
      watches.set(watch, { session, tab: id });
      saveState();
    }
    let r;
    const began = Date.now();
    try {
      r = await extRequest('watch.wait', { watch, timeoutMs }, timeoutMs + 5000);
    } catch (error) {
      // A watch the extension no longer runs (it reloaded, or Chrome restarted) keeps nothing in use
      if (error.code === 'WATCH_NOT_FOUND' && watches.delete(watch)) saveState();
      throw error;
    }
    if (r.fired) {
      if (watches.delete(watch)) saveState();
      extRequest('watch.stop', { watch }, 5000).catch(() => {});
      return { fired: true, what: r.what, url: r.url, title: r.title, ...(r.tab ? { tab: tabRef(r.tab) } : id ? { tab: tabRef(id) } : {}) };
    }
    return { fired: false, watch, waited_s: Math.round((Date.now() - began) / 1000) };
  },

  async download(session, a) {
    const id = parseTab(a.tab);
    touch(session, id);
    const folder = await resolveFolder(a.folder);
    const filename = a.filename ? safeName(a.filename) : undefined;
    if (!a.ref && !a.url) {
      // Answer a Save As that is already open, or one that appears shortly
      const win = await windowOf(id);
      const r = await helperCall('file_dialog.save', { folder, ...(filename ? { path: join(folder, filename) } : {}), existing: true, window: helperWindow(win) }, { limitMs: 15000 });
      return { ...(await confirmSaved(r)), how: 'save_as' };
    }
    // First route: fetch inside the signed-in page, so cookies and sign-in come along
    const part = join(folder, `.ebu-${randomBytes(4).toString('hex')}.part`);
    const transfer = openIncoming(part);
    let fetchError;
    try {
      const r = await extRequest('download.fetch', { id, ref: a.ref, url: a.url, transfer: transfer.id }, 60000);
      closeIncoming(transfer, true);
      const name = filename ?? safeName(r.name ?? transfer.name, 'download');
      if (unwantedPage(part, r.mime ?? transfer.mime, name)) refusePage(part, name, r.url);
      const target = uniquePath(folder, name);
      moveFile(part, target);
      markOfTheWeb(target, { url: r.url ?? a.url, pageUrl: r.pageUrl });
      return { ...confirmFile(target, r.bytes ?? transfer.bytes), how: 'page_fetch' };
    } catch (error) {
      closeIncoming(transfer, false);
      // A web page where the file should be (an expired sign-in) ends here: clicking the link would only open it
      if (error.code === 'NOT_A_FILE' || error.data?.reason === 'html_instead_of_file' || /web page instead of the file/i.test(error.message ?? '')) {
        throw new ToolError('DOWNLOAD_FAILED', error.detail ?? error.message, { reason: 'html_instead_of_file' });
      }
      if (!a.ref || !['FETCH_FAILED', 'UNSUPPORTED', 'NOT_A_LINK'].includes(error.code)) throw error;
      fetchError = error;
    }
    // Second route, for files a page makes in script: click and catch the page's bytes or Chrome's own download.
    // A Save As in this tab's window is answered only when the click itself reports Chrome asking where to save.
    const win = await windowOf(id);
    return withWindowLock(win.windowId, () => clickDownload(id, a, folder, filename, fetchError, win));
  },
};

// The click route of download, run while no other action can raise a dialog in the same window
async function clickDownload(id, a, folder, filename, fetchError, win) {
    const dialog = waitForDialog('save', 45000, win);
    const clickPart = join(folder, `.ebu-${randomBytes(4).toString('hex')}.part`);
    const clickTransfer = openIncoming(clickPart);
    let r;
    const clickStarted = Date.now();
    actionsInFlight++; // bytes the page builds may arrive under a transfer id of the extension's own
    try {
      r = await extRequest('download.click', { id, ref: a.ref, transfer: clickTransfer.id }, 45000);
    } catch (error) {
      dialog.cancel();
      closeIncoming(clickTransfer, false);
      // A refused download often comes with a Chrome prompt (several downloads, a blocked file): name it
      const raised = await promptsRaised({ started: clickStarted }, win).catch(() => []);
      if (raised.length) error.data = { ...(error.data ?? {}), prompts: raised };
      // Codes that say something specific (a timeout, a download that could be someone else's) keep their own name
      const keep = ['TIMEOUT', 'DOWNLOAD_AMBIGUOUS', 'TAB_NOT_FOUND', 'ELEMENT_NOT_FOUND', 'ELEMENT_STALE', 'NOT_INTERACTABLE', 'EXTENSION_NOT_CONNECTED'];
      throw new ToolError(keep.includes(error.code) ? error.code : 'DOWNLOAD_FAILED', `Fetching in the page failed (${fetchError.message}) and so did the click: ${error.detail ?? error.message}`, error.data);
    } finally { actionsInFlight--; }
    // The capture came under another transfer id, so its file went to Downloads first: move it where it was asked
    if (r.transfer && r.how === 'page' && r.transfer !== clickTransfer.id) {
      closeIncoming(clickTransfer, false);
      dialog.cancel();
      const caught = autoSaved.get(r.transfer);
      if (!caught) throw new ToolError('DOWNLOAD_FAILED', 'The page built a file, but its bytes did not arrive, so nothing was saved.', { reason: 'capture_lost' });
      if (caught.error) throw new ToolError('DOWNLOAD_FAILED', caught.error, { reason: 'empty_capture' });
      autoSaved.delete(r.transfer);
      const name = filename ?? basename(caught.saved);
      if (unwantedPage(caught.saved, r.mime, name)) refusePage(caught.saved, name);
      const target = dirname(caught.saved).toLowerCase() === folder.toLowerCase() && !filename ? caught.saved : moveFile(caught.saved, uniquePath(folder, name));
      return { ...confirmFile(target, caught.bytes), how: 'click_capture' };
    }
    const keepPart = Boolean(r.transfer && r.how === 'page');
    closeIncoming(clickTransfer, keepPart);
    if (keepPart) {
      dialog.cancel();
      // The page built the file and the extension caught its bytes
      const name = filename ?? safeName(r.name ?? r.suggestedName ?? clickTransfer.name, 'download');
      if (unwantedPage(clickPart, r.mime ?? clickTransfer.mime, name)) refusePage(clickPart, name);
      if ((r.bytes ?? clickTransfer.bytes) === 0 || clickTransfer.bytes === 0) {
        try { unlinkSync(clickPart); } catch {}
        throw new ToolError('DOWNLOAD_FAILED', `The page's file (${name}) arrived empty, so nothing was saved.`, { reason: 'empty_capture', filename: name });
      }
      const target = uniquePath(folder, name);
      moveFile(clickPart, target);
      markOfTheWeb(target, { pageUrl: r.pageUrl });
      return { ...confirmFile(target, r.bytes ?? clickTransfer.bytes), how: 'click_capture' };
    }
    if (r.saveAsShown) {
      const d = await dialog.promise;
      if (!d) throw new ToolError('DIALOG_UNANSWERED', 'Chrome asked where to save, but no Save As window could be tied to this tab\'s window, so none was answered.');
      const target = filename ? join(folder, filename) : undefined;
      const answer = await helperCall('file_dialog.save', { folder, ...(target ? { path: target } : {}), existing: true, window: d.window.id, dialog: d.id }, { limitMs: 10000 });
      return { ...(await confirmSaved(answer)), how: 'click_save_as' };
    }
    dialog.cancel();
    // Chrome's own download: only one the extension tied to this click, finished, and in the Downloads folder is moved
    if (r.how !== 'chrome' || r.state !== 'complete' || !r.downloadId || !r.filename) {
      const raised = await promptsRaised({ started: clickStarted }, win).catch(() => []);
      throw new ToolError('DOWNLOAD_FAILED', `Chrome reported no finished download for this click${r.state ? ` (state ${r.state})` : ''}.`, raised.length ? { prompts: raised } : undefined);
    }
    const downloadsRoot = await downloadsDir();
    if (!r.filename.toLowerCase().startsWith(`${downloadsRoot.toLowerCase()}\\`) && !r.filename.toLowerCase().startsWith(`${downloadsRoot.toLowerCase()}/`)) {
      throw new ToolError('DOWNLOAD_FAILED', `Chrome saved the file at ${r.filename}, outside Downloads, so it was left where it is.`, { saved: r.filename });
    }
    // One download, one owner: an id already given to a call is never moved again
    if (claimedDownloads.has(r.downloadId)) throw new ToolError('DOWNLOAD_FAILED', 'That download already went to another call, so it was left alone.');
    claimedDownloads.add(r.downloadId);
    // Already where it was asked to go, under its own name: it stays as it is
    if (!filename && dirname(r.filename).toLowerCase() === folder.toLowerCase()) return { ...confirmFile(r.filename, r.bytes), how: 'click_download' };
    const target = uniquePath(folder, filename ?? safeName(r.filename));
    moveFile(r.filename, target);
    return { ...confirmFile(target, r.bytes), how: 'click_download' };
}

const handlers2 = {

  async upload(session, a) {
    const id = parseTab(a.tab);
    touch(session, id);
    for (const path of a.paths) {
      if (!isAbsolute(path) || !existsSync(path) || !statSync(path).isFile()) throw new ToolError('UPLOAD_FAILED', `${path} is not a file on this computer.`);
    }
    if (!a.ref) {
      const win = await windowOf(id);
      const r = await helperCall('file_dialog.open', { paths: a.paths, existing: true, window: helperWindow(win) }, { limitMs: 15000 });
      return { tab: tabRef(id), attached: r.opened ?? a.paths.length, how: 'open_dialog' };
    }
    const files = [];
    for (const path of a.paths) {
      const { transfer, bytes } = await sendFileToExtension(path);
      files.push({ transfer, name: path.split(/[\\/]/).pop(), bytes });
    }
    try {
      const r = await extRequest('upload.set', { id, ref: a.ref, files, ...(a.drop === true ? { drop: true } : {}) });
      if (r.how === 'dropped') {
        // Files handed over by a drop are only as good as the page's acceptance of them
        if (r.accepted !== true) throw new ToolError('UPLOAD_FAILED', `${r.field ?? 'That control'} is not a file field and did not take the files when they were dropped on it.`, { how: 'dropped', field: r.field });
        return { tab: tabRef(id), attached: r.set ?? files.length, how: 'dropped', confirmed: false, ...(r.field ? { field: r.field } : {}) };
      }
      // A file field that cleared itself, or holds other files than were sent, is reported as not confirmed
      return { tab: tabRef(id), attached: r.set ?? files.length, how: 'file_input', confirmed: r.confirmed !== false, ...(r.field ? { field: r.field } : {}) };
    } catch (error) {
      // Not a file field or an upload control: nothing is clicked, since an untrusted click opens no picker and the
      // control may do something else entirely
      if (error.code === 'NOT_FILE_INPUT') throw new ToolError('UPLOAD_FAILED', error.detail ?? error.message, { reason: 'not_file_input' });
      throw error;
    }
  },

  async sign_in_with_saved_login(session, a) {
    const id = parseTab(a.tab);
    touch(session, id);
    const { windows = [] } = await extRequest('tabs.list', {}, 15000);
    const w = windows.find(x => (x.tabs ?? []).some(t => t.id === id));
    if (!w) throw new ToolError('TAB_NOT_FOUND', `${a.tab} is closed.`);
    // The window's actions run one at a time, from bringing the tab to the front until the login is chosen
    return withWindowLock(w.id, async () => {
      // The tab in front of its window. The helper brings the window forward itself and puts it back afterwards
      await extRequest('tabs.activate', { id, focusWindow: false });
      const place = await extRequest('login.prepare', { id, ref: a.ref });
      const r = await helperCall('saved_login.pick', {
        window: helperWindow({ ...place.window, activeTabTitle: place.title, tabs: (await windowOf(id).catch(() => undefined))?.tabs }),
        field: { ...place.rect, devicePixelRatio: place.devicePixelRatio, viewport: place.viewport },
        account: a.account,
        // Chrome names a saved login's site after its username only for another host of the same site, so the helper
        // reads a site there only when it is a parent domain of this page's host
        host: hostOf(place.url),
      }, { limitMs: 30000, onConfirm: pageAgrees(id, a.ref, place.window.id) });
      return { tab: tabRef(id), picked: r.picked, ...focusOutcome(r) };
    });
  },

  async browser_prompts(session, a) {
    if (a.action === 'press') {
      if (!a.button) throw new ToolError('INVALID_ARGUMENT', 'Give the button to press.');
      await helperCall('prompts.press', { ...(a.id !== undefined ? { id: a.id } : {}), ...(a.title ? { title: a.title } : {}), button: a.button });
      return { pressed: a.button, ...(a.title ? { title: a.title } : {}) };
    }
    const r = await helperCall('prompts.list', {});
    // Only what asks something: a prompt with buttons, or a file dialog, never Chrome's download list
    return {
      prompts: (r.prompts ?? []).filter(p => ['save', 'open', 'folder', 'credential', 'box'].includes(p.kind) || isPrompt(p)).map(promptShape),
    };
  },

  async status() {
    const chromeRunning = profileInUse();
    const hostManifest = join(stateDir, 'native-host.json');
    const missing = [];
    if (!ext && !existsSync(hostManifest)) missing.push(`The native host is not set up. Run ${INSTALL_COMMAND} to set it up.`);
    if (!chromeRunning) missing.push('Chrome is closed. The next browser call opens it.');
    else if (!ext) missing.push('The Easy Browser Use extension is not connected in Chrome.');
    for (const d of dialogs.filter(d => d.kind === 'credential')) {
      missing.push(`A Windows sign-in prompt is open${d.title ? ` ("${d.title}")` : ''}, and only the user can answer it.`);
    }
    // Chrome must run the extension files beside this server. Its page scripts come from the same folder and replace
    // older copies in pages by themselves.
    const extBuild = ext?.hello?.build;
    const filesBuild = extensionBuild(repoDir);
    if (ext && filesBuild && extBuild !== filesBuild) {
      missing.push(messages.extensionElsewhere({ running: extBuild, installed: filesBuild, folder: join(repoDir, 'extension') }));
    }
    const helperState = helper.state();
    if (ext && !helperState.running && helperState.lastError) missing.push(`The desktop helper is not running: ${helperState.lastError}.`);
    return {
      server: { version: VERSION, build: serverBuild, pid: process.pid, startedAt, installed },
      update: updateStatus(),
      chrome: { running: chromeRunning },
      extension: ext ? { connected: true, version: ext.hello.extension, ...(extBuild ? { build: extBuild } : {}), browser: ext.hello.browser, since: new Date(ext.since).toISOString() } : { connected: false },
      helper: helperState,
      agents: [...sessions.values()].filter(s => s.connected).length,
      dialogs: dialogs.filter(d => !d.handled && (d.kind !== 'prompt' || isPrompt(d))).map(promptShape),
      ok: missing.length === 0,
      missing,
    };
  },
};

const handlers = { ...handlers1, ...handlers2 };

// A web page where a file was asked for: a sign-in or "session expired" page that a link redirected to. Saving it
// under the file's name would report a download that never happened. A file meant to be a page (its own name ends
// in .html and the like) is kept.
function unwantedPage(file, mime, name) {
  if (/\.(x?html?|mht(ml)?)$/i.test(name ?? '')) return false;
  if (/^(text\/html|application\/xhtml)/i.test(mime ?? '')) return true;
  try {
    const head = Buffer.alloc(512);
    const fd = openSync(file, 'r');
    const n = readSync(fd, head, 0, 512, 0);
    closeSync(fd);
    return /^\s*(<!doctype html|<html[\s>])/i.test(head.subarray(0, n).toString('utf8').replace(/^\uFEFF/, ''));
  } catch { return false; }
}

function refusePage(file, name, url) {
  try { unlinkSync(file); } catch {}
  throw new ToolError('DOWNLOAD_FAILED', `The site sent a web page instead of ${name}${url ? ` (${url})` : ''}, often a sign-in or expired-session page, so nothing was saved. Check the tab is signed in before trying again.`, { reason: 'html_instead_of_file' });
}

async function actOnce(id, params) {
  return extRequest('page.act', { id, ...params });
}

// The whole text a Chrome prompt shows, since its title alone can stop mid-sentence ("... wants to")
// Each line once, and none that only repeats the title, so the agent reads the question a single time
const promptText = d => {
  const lines = (Array.isArray(d.text) ? d.text : typeof d.text === 'string' ? [d.text] : []).map(l => String(l).trim()).filter(Boolean);
  const title = String(d.title ?? '').trim();
  return [...new Set(lines)].filter(l => l !== title).join(' ').trim();
};

// One shape for a prompt wherever an agent sees it (click results, status, browser_prompts): its kind, title, the
// rest of its text once, its buttons, its window, and the id prompts.press takes
const promptShape = p => ({
  kind: p.kind, title: p.title, ...(promptText(p) ? { text: promptText(p) } : {}),
  ...(p.buttons?.length ? { buttons: p.buttons } : {}), ...(p.window?.title ? { window: p.window.title } : {}),
  ...(p.id !== undefined ? { id: p.id } : {}),
});

// A prompt is something that asks: it has buttons to answer with. Chrome's download list and its items are not
const isPrompt = p => Array.isArray(p.buttons) && p.buttons.length > 0
  && !/download history|recent downloads|^downloads$/i.test(`${p.title ?? ''} ${promptText(p)}`);

// Chrome's bubbles (such as "wants to download multiple files") send no event, so after an action that started a
// download or showed nothing, the helper lists prompts once, and those that appeared in this window since the action
// started are reported with their whole text and buttons
async function promptsRaised(action, win) {
  if (!helper.state().running) return [];
  const answer = await helper.request('prompts.list', {}, { limitMs: 3000 });
  if (!answer.ok) return [];
  let windows;
  try { ({ windows = [] } = await extRequest('tabs.list', {}, 5000)); } catch { return []; }
  const mine = windows.find(w => w.id === win.windowId);
  if (!mine) return [];
  return (answer.result?.prompts ?? [])
    .filter(p => !['save', 'open', 'folder', 'credential'].includes(p.kind) && isPrompt(p))
    .filter(p => p.window && sameWindow(p.window, describeWindow(mine)) && (!p.firstSeen || p.firstSeen >= action.started - 250))
    .map(promptShape);
}

// What happened to dialogs this action raised, so the agent hears about a Save As or an Open dialog it caused
async function dialogNews(action) {
  // A prompt Chrome raised counts only when it asks something (it has buttons); its download list does not
  const shown = action.dialogs.filter(d => d.kind !== 'prompt' || isPrompt(d));
  if (!shown.length) return {};
  // An automatic Save As answer ends within this call's time, so the call waits for it, then a moment more for the
  // file on disk
  await Promise.all(action.dialogs.map(d => d.answering).filter(Boolean));
  for (let i = 0; i < 48 && msLeft() > 250 && action.dialogs.some(d => d.handled?.pending); i++) await sleep(250);
  return {
    dialogs: shown.map(d => ({
      ...promptShape(d),
      ...(d.handled?.saved ? { saved: d.handled.saved, bytes: d.handled.bytes } : {}),
      ...(d.handled?.error ? { error: d.handled.error.message } : {}),
      ...(!d.handled ? { waiting: true } : {}),
      ...(d.unclaimed ? { possiblyAnotherAgents: true } : {}),
    })),
  };
}

// Runs an action that may raise a Save As or an Open dialog, with its window and start time on record. A Save As in
// that window is answered only when the action's own effect shows Chrome started a download. A failed action is
// dropped at once, so it can never claim a dialog.
async function expectDialogs(session, id, run) {
  const win = await windowOf(id).catch(() => undefined);
  const go = async () => {
    const action = { session, tabId: id, windowId: win?.windowId, at: deadlineAt(), started: Date.now(), until: Date.now() + 60000, dialogs: [], settled: false, closed: false };
    if (win) expecting.add(action);
    let r;
    actionsInFlight++;
    try {
      r = await run();
    } catch (error) {
      expecting.delete(action);
      throw error;
    } finally { actionsInFlight--; }
    action.effect = r?.effect;
    action.settled = true;
    // A Save As or a picker shows up a moment after the action that starts it returns
    action.until = Date.now() + 3000;
    if (action.effect?.chromeDownloads?.length || action.effect?.filePicker) await sleep(1500);
    for (const dialog of action.dialogs) if (dialog.kind === 'save') maybeAutoSave(dialog);
    // From here the call gathers its result, so a dialog that appears now is named in the next result from this window
    action.closed = true;
    // Prompts in this window that no single earlier action could claim, and still open, are named here
    const left = (unclaimedPrompts.get(action.windowId) ?? []).filter(d => dialogs.includes(d) && !action.dialogs.includes(d));
    unclaimedPrompts.delete(action.windowId);
    action.dialogs.push(...left);
    const news = await dialogNews(action);
    // Prompts the helper already reported as events for this action are not listed twice
    const known = new Set(action.dialogs.map(d => `${d.title}|${promptText(d)}`));
    const raised = (win ? await promptsRaised(action, win) : []).filter(p => !known.has(`${p.title}|${p.text ?? ''}`));
    if (raised.length) news.prompts = raised;
    setTimeout(() => expecting.delete(action), Math.max(0, action.until - Date.now())).unref();
    // Without the window, nothing could tie a dialog to this action, and the agent hears that
    return { r, news: win ? news : { ...news, dialogsWatched: false } };
  };
  return win ? withWindowLock(win.windowId, go) : go();
}

// A click with the real mouse, for controls that refuse a scripted click. Its window has to come forward and the
// mouse is used for a moment, so the result says so. What the page then shows is reported as observed, never as a
// verdict on whether the click worked.
async function realClick(session, a) {
  const id = parseTab(a.tab);
  touch(session, id);
  const before = await tabInfo(id);
  const control = await controlName(id, a.ref);
  const { r, news } = await expectDialogs(session, id, async () => {
    await extRequest('tabs.activate', { id, focusWindow: false }); // the tab in front of its window; the helper brings the window
    const place = await extRequest('page.rect', { id, ref: a.ref });
    // The mouse lands wherever the tab's place is on screen, so it must be the tab showing in its window
    if (place.tabActive === false) throw new ToolError('NOT_VISIBLE', `${tabRef(id)} could not be brought to the front of its window, so the mouse was not used.`);
    let done;
    const request = {
      // Only bounds and title: the helper reads an `id` as its own window handle, and Chrome's ids are not those
      window: helperWindow({ ...place.window, activeTabTitle: place.title, tabs: (await windowOf(id).catch(() => undefined))?.tabs }),
      target: { ...place.rect, devicePixelRatio: place.devicePixelRatio, viewport: place.viewport },
    };
    log('real click asks the helper', request);
    // The extension watches the page around a click it does not make itself, as it does around its own
    const observing = await extRequest('page.observe', { id, phase: 'start', ...(a.confirm_dialogs === true ? { dialogs: 'accept' } : {}) }, 10000).then(() => true, () => false);
    try {
      done = await helperCall('input.click', request, { limitMs: 20000, onConfirm: pageAgrees(id, a.ref, place.window.id) });
      log('real click done', done);
    } catch (error) {
      log('real click failed', error.code, error.message, error.data ?? '');
      if (observing) outsideCall(() => extRequest('page.observe', { id, phase: 'end' }, 25000).catch(() => {}));
      error.detail = `${error.detail ?? error.message} Chrome was asked to bring the tab's window forward before this.`;
      throw error;
    }
    const extra = { ...focusOutcome(done), ...(done.restored ? { windowRestored: true } : {}) };
    const windowBroughtForward = done.broughtForward === true;
    if (observing) {
      try {
        const seen = await extRequest('page.observe', { id, phase: 'end' }, 25000);
        const effect = { ...(seen.effect ?? {}), did: 'real click', windowBroughtForward };
        return { effect: { ...effect, ...observed(effect) }, ...extra };
      } catch (error) { log('page.observe end failed', error.message); }
    }
    // Without the extension's watch only the tab's address and title can be compared
    await sleep(800);
    const after = await tabInfo(id);
    const effect = { did: 'real click', windowBroughtForward, confirmed: false };
    if (after && before && (after.url !== before.url)) effect.navigated = { url: after.url, title: after.title };
    else if (after && before && after.title !== before.title) effect.title = after.title;
    return { effect: { ...effect, ...observed(effect) }, ...extra };
  });
  const caught = r.effect?.download?.transfer && autoSaved.get(r.effect.download.transfer);
  if (caught) r.effect.download = caught.error ? { ...r.effect.download, error: caught.error } : { ...r.effect.download, saved: caught.saved, bytes: caught.bytes };
  return { tab: tabRef(id), ref: a.ref, ...(control ? { control } : {}), real: true, ...r, ...news };
}

// Whether anything was seen to happen after a real click. The helper's "clicked" only means the mouse went down and
// up over the page, so a click that changed nothing is reported as observed: "none" and never as confirmed.
function observed(effect) {
  const seen = effect.navigated || effect.changed || effect.newText?.length || effect.download || effect.downloads?.length
    || effect.chromeDownloads?.length || effect.dialogs?.length || effect.openedTabs?.length || effect.title || effect.filePicker;
  return seen ? { observed: 'change' } : { observed: 'none', confirmed: false };
}

// The page's own check, made by the helper just before the mouse goes down at a point (CSS pixels of the viewport):
// the tab still shows in windowId, the Chrome window the helper was sent to press in, and the element is what is
// under the point, after any hover change
function pageAgrees(id, ref, windowId) {
  return async point => {
    const r = await extRequest('page.hit', { id, ref, x: point?.x, y: point?.y, windowId }, 5000);
    if (r.otherWindow) return { go: false, code: 'NOT_VISIBLE', message: `${tabRef(id)} moved to another Chrome window.` };
    if (r.tabActive === false) return { go: false, code: 'NOT_VISIBLE', message: `${tabRef(id)} was no longer the tab showing in its window.` };
    if (!r.hit) return { go: false, code: 'COVERED', message: r.outside ? `[${ref}] is outside the visible page.` : r.coveredBy ? `The page has ${r.coveredBy} over it.` : '' };
    return { go: true };
  };
}

// What the helper confirmed about focus after a step that brought Chrome forward: present only when focus moved
function focusOutcome(r) {
  return {
    ...(typeof r.restoredFocus === 'boolean' ? { focusRestored: r.restoredFocus } : {}),
    ...(r.restoredFocus === false && r.restoreProblem ? { focusNote: r.restoreProblem } : {}),
    ...(r.broughtForward === true ? { broughtForward: true } : {}),
  };
}

// The control a ref names, as the page shows it (role and name), so a real click's result names it like a click does
async function controlName(id, ref) {
  try {
    const r = await extRequest('page.read', { id, mode: 'snapshot', scope: ref, maxChars: 400 }, 8000);
    const line = String(r.text ?? '').split('\n').map(l => l.trim()).find(l => l.startsWith(`[${ref}]`));
    return line || undefined;
  } catch { return undefined; }
}

async function tabInfo(id) {
  try {
    const { windows = [] } = await extRequest('tabs.list', {}, 5000);
    for (const w of windows) for (const t of w.tabs ?? []) if (t.id === id) return { url: t.url, title: t.title };
  } catch {}
  return undefined;
}

async function act(session, a, params, { takeOver = true } = {}) {
  const id = parseTab(a.tab);
  if (takeOver) touch(session, id);
  const { r, news } = await expectDialogs(session, id, () => actOnce(id, params));
  // Tabs the page opened because of this action (a link opening a new tab, a popup) are the acting agent's
  for (const t of r.effect?.openedTabs ?? []) {
    if (Number.isFinite(Number(t.id)) && !owners.has(Number(t.id))) owners.set(Number(t.id), { session, opened: Date.now(), byAction: true });
  }
  if (r.effect?.openedTabs?.length) saveState();
  const caught = r.effect?.download?.transfer && autoSaved.get(r.effect.download.transfer);
  if (caught) r.effect.download = caught.error ? { ...r.effect.download, error: caught.error } : { ...r.effect.download, saved: caught.saved, bytes: caught.bytes };
  return { tab: tabRef(id), ...r, ...news };
}

function resultText(tool, data) {
  const template = messages.results?.[tool];
  if (typeof template === 'function') {
    try { return template(data); } catch (error) { log('result text failed', tool, error.message); }
  }
  if (tool === 'read_page' && typeof data.text === 'string') return data.text;
  return JSON.stringify(data, null, 1);
}

async function runTool(session, tool, args) {
  if (!toolNames.includes(tool)) throw new ToolError('INVALID_ARGUMENT', `There is no tool named ${tool}.`);
  const spec = schemaOf(tool);
  for (const key of spec.required ?? []) {
    if (args[key] === undefined || args[key] === null || args[key] === '') throw new ToolError('INVALID_ARGUMENT', `${tool} needs ${key}.`);
  }
  // The tab this call names, directly or through the watch it continues, counts as used while the call runs
  const named = args.tab !== undefined ? Number(/^t?(\d+)$/.exec(String(args.tab).trim())?.[1] ?? NaN)
    : tool === 'wait_for' && args.watch !== undefined ? watches.get(String(args.watch))?.tab : undefined;
  const tabId = Number.isFinite(named) ? named : undefined;
  let data;
  if (tabId !== undefined) { callsOn.set(tabId, (callsOn.get(tabId) ?? 0) + 1); markUsed(tabId); }
  try { data = await handlers[tool](session, args ?? {}); } finally {
    if (tabId !== undefined) {
      const left = callsOn.get(tabId) - 1;
      if (left > 0) callsOn.set(tabId, left); else callsOn.delete(tabId);
      markUsed(tabId);
    }
  }
  const content = [{ type: 'text', text: resultText(tool, data) }];
  if (tool === 'screenshot' && data.image) {
    content.push({ type: 'image', data: readFileSync(data.path).toString('base64'), mimeType: 'image/png' });
    delete data.image;
  }
  return { content, data };
}

// ---------- the pipe ----------

let adapters = 0;
let lastActivity = Date.now();
let callsInFlight = 0;

// Whether the extension may still change something for a request this server sent, answered or not by its caller
function extensionBusy() {
  for (const [id, request] of extOutstanding) {
    if (request.socket === ext?.socket || Date.now() < request.deadline + EXT_SETTLE_MS) return true;
    extOutstanding.delete(id);
  }
  return false;
}

// Nothing is under way: no tool call, no tab housekeeping, no extension request that may still act, no file arriving
// from the extension, no Save As being answered
const idle = () => callsInFlight === 0 && actionsInFlight === 0 && chores === 0 && !extensionBusy() && incoming.size === 0 && !dialogs.some(d => d.handled?.pending);
const until = async (check, ms) => { for (const end = Date.now() + ms; !check() && Date.now() < end;) await sleep(100); return check(); };

// Setup holds the server in maintenance while it swaps the installed files or removes them: new tool calls are
// refused at once with SERVER_PAUSED, and what already runs finishes. Only one setup holds it at a time. When the
// running work does not finish within the time setup gives, the server serves again and setup changes nothing.
// A setup whose link closes lets go too, so one that dies never leaves the server refusing calls.
let maintenance; // { socket, ready, finishing }

// Setup's requests: the extension's state, maintenance, letting go of it, and then a restart or an uninstall. Both of
// those ask the extension to reload or remove itself, stop listening, answer, and exit.
async function onControl(socket, { id, op, waitMs }) {
  const answer = fields => sendLine(socket, { type: 'control-result', id, ok: true, ...fields });
  const refuse = (error, fields) => sendLine(socket, { type: 'control-result', id, ok: false, error, ...fields });
  if (op === 'status') { answer({ extension: { connected: Boolean(ext), ...(ext?.hello?.build ? { build: ext.hello.build } : {}) } }); return; }
  if (op === 'maintenance') {
    if (maintenance) { refuse('Another install or uninstall is under way.', { busy: true, waitFor: 'setup' }); return; }
    const mine = { socket };
    maintenance = mine;
    log('pausing new calls for setup');
    await until(() => idle() || maintenance !== mine, Math.min(Math.max(Number(waitMs) || 0, 0), 10 * 60000));
    if (maintenance !== mine) return; // setup let go while the work ran
    if (!idle()) {
      maintenance = undefined;
      log('browser work did not finish in time, so the server serves again');
      refuse('Browser calls were still running.', { busy: true, waitFor: 'calls' });
      return;
    }
    mine.ready = true;
    answer({});
    return;
  }
  if (op === 'resume') {
    if (maintenance?.socket === socket && !maintenance.finishing) { maintenance = undefined; log('setup let go, serving again'); }
    answer({});
    return;
  }
  if (op !== 'restart' && op !== 'uninstall') { refuse(`unknown op ${op}`); return; }
  if (maintenance?.socket !== socket || !maintenance.ready) { refuse(`${op} needs maintenance first`); return; }
  maintenance.finishing = true;
  log(op === 'restart' ? 'restarting for setup' : 'stopping for an uninstall');
  let extension = 'not_connected';
  if (op === 'restart') {
    // The server the reloaded extension starts takes the pipe once this one stops listening
    server.close();
    if (ext) {
      try { await extSend('extension.reload', {}, 5000); extension = 'reloaded'; } catch (error) { extension = 'failed'; log('the extension did not reload', error.message); }
    }
  } else {
    if (ext) {
      // The extension answers before it removes itself, so removal shows only as its connection closing and not
      // coming back. The server keeps listening meanwhile, so an extension that is still there reconnects here.
      try {
        await extSend('extension.uninstall', {}, 5000);
        if (!(await until(() => !ext, 5000))) extension = 'stayed';
        else extension = (await until(() => Boolean(ext), 3000)) ? 'reconnected' : 'gone';
      } catch (error) { extension = 'failed'; log('the extension did not remove itself', error.message); }
    }
    server.close();
  }
  answer({ extension });
  await sleep(200);
  shutdown();
}

function onClient(socket) {
  let role;
  let session;
  socket.on('error', () => {});
  const timer = setTimeout(() => { if (!role) socket.destroy(); }, 5000);
  onJsonLines(socket, async message => {
    lastActivity = Date.now();
    if (!role) {
      if (message.type !== 'hello' || message.token !== token) { socket.destroy(); return; }
      clearTimeout(timer);
      role = message.role;
      if (role === 'adapter') {
        session = message.session;
        const known = sessions.get(session);
        sessions.set(session, { harness: message.client?.harness ?? known?.harness, connected: true, lastSeen: Date.now() });
        adapters++;
        saveState();
        sendLine(socket, { type: 'welcome', server: VERSION, session });
        log('adapter connected', session, message.client);
      } else if (role === 'host') {
        sendLine(socket, { type: 'welcome', server: VERSION });
        log('native host connected');
      } else if (role === 'control') {
        sendLine(socket, { type: 'welcome', server: VERSION, app: repoDir, pid: process.pid });
      } else socket.destroy();
      return;
    }
    if (role === 'host') { handleExtensionMessage(socket, message); return; }
    if (role === 'control' && message.type === 'control') { onControl(socket, message).catch(error => log('control failed', error.stack)); return; }
    if (role === 'adapter' && message.type === 'call') {
      if (maintenance) {
        sendLine(socket, { type: 'result', id: message.id, ok: false, error: { code: 'SERVER_PAUSED' } });
        log('call', session, message.tool, 'refused during maintenance');
        return;
      }
      const started = Date.now();
      let reply;
      callsInFlight++;
      try {
        if (!Number.isFinite(message.deadline)) throw new ToolError('INVALID_ARGUMENT', 'The call came without a deadline.');
        const { content, data } = await withDeadline(message.deadline - RESERVE_MS, () => runTool(session, message.tool, message.args ?? {}));
        reply = { type: 'result', id: message.id, ok: true, content, data };
      } catch (error) {
        const code = error.code ?? 'INTERNAL';
        if (code === 'INTERNAL' || !error.code) log('tool failed', message.tool, error.stack);
        reply = { type: 'result', id: message.id, ok: false, error: { code, detail: error.detail ?? error.message }, ...(error.data ? { data: error.data } : {}) };
      } finally { callsInFlight--; }
      log('call', session, message.tool, reply.ok ? 'ok' : reply.error.code, `${Date.now() - started} ms`,
        ...(reply.ok && reply.data?.how ? [`how ${reply.data.how}`] : []),
        ...(!reply.ok && reply.error.detail ? [String(reply.error.detail).slice(0, 600)] : []));
      sendLine(socket, reply);
    }
  }, line => log('pipe line was not JSON', line.slice(0, 200)));
  socket.on('close', () => {
    clearTimeout(timer);
    lastActivity = Date.now();
    if (role === 'adapter') {
      adapters--;
      const s = sessions.get(session);
      if (s) { s.connected = false; s.restored = false; s.lastSeen = Date.now(); saveState(); }
      log('adapter disconnected', session);
    }
    if (role === 'host') extDisconnected(socket);
    if (role === 'control' && maintenance?.socket === socket && !maintenance.finishing) {
      maintenance = undefined;
      log('setup closed its link, serving again');
    }
  });
}

ensureStateDir();
const server = createServer(onClient);
server.on('error', error => {
  if (error.code === 'EADDRINUSE') { log('another server is already listening, so this one exits'); process.exit(0); }
  log('server error', error.stack);
  process.exit(1);
});
server.listen(pipePath, () => {
  writeJsonAtomic(serverJson, { pid: process.pid, pipe: pipePath, token, version: VERSION, startedAt });
  log('listening', pipePath, `pid ${process.pid}`, `version ${VERSION}`);
  helper.start().catch(error => log('helper did not start', error.message));
  scheduleUpdates({ log, idle });
});

// With no agent and no Chrome connected for a while, nothing needs the server, so it leaves
setInterval(() => {
  if (adapters === 0 && !ext && !maintenance && Date.now() - lastActivity > IDLE_EXIT_MS) {
    log('idle, exiting');
    shutdown();
  }
}, fast ? 200 : 60000).unref();

async function shutdown() {
  if (server.listening) server.close();
  await helper.stop();
  const current = readJson(serverJson);
  if (current?.pid === process.pid) { try { unlinkSync(serverJson); } catch {} }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', error => log('uncaught', error.stack));
process.on('unhandledRejection', error => log('unhandled', error?.stack ?? String(error)));
