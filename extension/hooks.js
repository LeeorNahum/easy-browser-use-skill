// Runs in the page's own world, injected by the worker before an agent's action. It
// changes nothing while disarmed. While one action has it armed, it catches what the
// page does in reply that would otherwise end in a native dialog or be lost: files the
// page saves itself, file pickers, popups Chrome blocked, and alert, confirm and prompt.
// It posts each to the extension's content script in this frame, which accepts them only
// for the action it armed. The page can see and forge these messages, so they carry
// nothing the page could not already do on its own while the action runs.
(() => {
  // A page that writes itself anew takes every listener off, so they are put back. Where they are, that changes nothing.
  if (window.__ebuHooks) { window.__ebuHooks.again?.(); return; }
  const heard = [];
  const on = (target, type, run, capture = false) => { heard.push([target, type, run, capture]); target.addEventListener(type, run, capture); };
  const again = () => { for (const [target, type, run, capture] of heard) target.addEventListener(type, run, capture); };
  const copies = []; // what a script of an agent's copied, until the worker takes it
  Object.defineProperty(window, '__ebuHooks', { value: { kept: copies, again } });

  let armedUntil = 0;
  let nonce = null;
  let boardUntil = 0; // while a script of an agent's runs, only copying is caught
  let dialogs = 'dismiss', acceptUntil = 0;
  const armed = () => Date.now() < armedUntil;
  const post = (data, transfer) => window.postMessage({ __ebuHook: true, nonce, ...data }, '*', transfer || []);

  // The content script arms and disarms through a DOM event, which runs this listener
  // before its own call returns, so the page cannot answer the action before it is armed.
  on(document, '__ebu-arm', ev => {
    let d;
    try { d = JSON.parse(String(ev.detail)); } catch { return; }
    if (d.board !== undefined) {
      boardUntil = Date.now() + Math.min(Number(d.board) || 0, 60000);
    } else if (d.quiet) {
      quietUntil = Date.now() + Math.min(Number(d.quiet) || 0, 3000);
    } else if (d.ping) {
      // Tell the content script the hooks are in this document.
      document.dispatchEvent(new CustomEvent('__ebu-hooks-here'));
    } else if (d.leave) {
      kept = ev.composedPath()[0];
      if (!d.atOnce && listOpen()) waitForList(); else tell();
      if (d.window) window.dispatchEvent(new FocusEvent('blur'));
    } else if (d.arm) {
      // The next step goes on in the editor, which still believes that it has the focus
      if (kept?.isContentEditable) { kept = null; tell(); }
      armedUntil = Date.now() + Math.min(Number(d.ms) || 4000, 30000);
      nonce = String(d.nonce || '');
      dialogs = d.dialogs === 'accept' ? 'accept' : 'dismiss';
      acceptUntil = d.until ?? armedUntil; // no yes once the call has its answer
    } else if (d.nonce === nonce) {
      armedUntil = 0;
      blobs.clear();
    }
  });

  // When a page goes out of sight again after a real click, Chrome takes its focus away, and a menu that click opened
  // would close on that before anything can be chosen from it. While one is open, its field does not hear of that loss
  // until the menu closes, or until a minute or two went by without another step, as Chrome runs the timers of a page
  // out of sight only once a minute. The window hears it at once, since a page that thinks somebody is still there
  // marks messages as read. An editor hears it at once too, whatever is open on the page, unless a list of its own is,
  // such as one of names to mention. That holds it back for a minute at most, which the worker sees to.
  let quietUntil = 0, kept = null, tellTimer = null;
  const tell = () => {
    clearTimeout(tellTimer);
    menus.disconnect();
    const el = kept;
    kept = null;
    if (el && el.isConnected) for (const name of ['blur', 'focusout']) el.dispatchEvent(new FocusEvent(name, { bubbles: name === 'focusout', composed: true }));
  };
  const menus = new MutationObserver(() => { if (!listOpen()) tell(); });
  const menuOpen = () => [...document.querySelectorAll('[aria-expanded="true"], [role="menu"], [role="listbox"]')].some(el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  const named = (el, attribute) => (el.getAttribute(attribute) || '').split(/\s+/).filter(Boolean).map(id => el.getRootNode().getElementById?.(id)).filter(e => e?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  const ownList = editor => {
    const at = getSelection().anchorNode, chain = [editor];
    for (let e = at?.nodeType === 1 ? at : at?.parentElement; e && e !== editor && editor.contains(e); e = e.parentElement) chain.push(e);
    return chain.some(e => {
      const expanded = e.getAttribute('aria-expanded');
      return expanded === 'true' || (expanded !== 'false' && (named(e, 'aria-activedescendant').length > 0 || named(e, 'aria-controls').some(l => l.matches('[role=listbox],[role=menu],[role=grid],[role=tree]'))));
    });
  };
  const listOpen = (el = kept) => (el?.isContentEditable ? ownList(el) : menuOpen());
  const waitForList = () => {
    clearTimeout(tellTimer);
    tellTimer = setTimeout(tell, 60000);
    menus.observe(document, { subtree: true, childList: true, attributes: true });
  };
  for (const type of ['blur', 'focusout']) on(window, type, ev => {
    if (!ev.isTrusted || ev.target === window || Date.now() >= quietUntil || !listOpen(ev.target)) return;
    ev.stopImmediatePropagation();
    kept = ev.target;
    waitForList();
  }, true);
  on(window, 'focus', ev => { if (ev.isTrusted && kept) { kept = null; clearTimeout(tellTimer); menus.disconnect(); } }, true);

  // Some editors take a selection only while the page says it has focus, which no page in the background does
  const hasFocus = Document.prototype.hasFocus;
  Document.prototype.hasFocus = function () { return (this === document && armed()) || hasFocus.call(this); };
  // Nor does Chrome send focus events there, so a list that opens when the page itself focuses its field stays shut.
  // While armed, moving focus is told as it is in a page that has it.
  for (const name of ['focus', 'blur']) {
    const real = HTMLElement.prototype[name];
    HTMLElement.prototype[name] = function () {
      if (!armed() || hasFocus.call(document)) return real.apply(this, arguments);
      const root = this.getRootNode(), old = root.activeElement;
      let heard = false;
      const hear = () => { heard = true; };
      for (const type of ['focus', 'blur']) window.addEventListener(type, hear, true);
      const out = real.apply(this, arguments);
      for (const type of ['focus', 'blur']) window.removeEventListener(type, hear, true);
      const now = root.activeElement;
      if (heard || now === old) return out;
      const tell = (el, type, other) => { if (el && el !== document.body) el.dispatchEvent(new FocusEvent(type, { bubbles: type.length > 5, composed: true, relatedTarget: other === document.body ? null : other })); };
      tell(old, 'blur', now); tell(old, 'focusout', now);
      tell(now, 'focus', old); tell(now, 'focusin', old);
      return out;
    };
  }

  // The clipboard is the user's. What a page copies during an agent's step goes to the agent instead, and the page hears
  // that it worked.
  const catches = () => armed() || Date.now() < boardUntil;
  const copied = text => { if (!text) return; if (armed()) post({ kind: 'copied', text: String(text).slice(0, 20000) }); else copies.push(String(text).slice(0, 20000)); };
  const board = window.Clipboard && Clipboard.prototype;
  if (board) {
    const { writeText, write } = board;
    board.writeText = function (text) {
      if (!catches()) return writeText.apply(this, arguments);
      copied(text);
      return Promise.resolve();
    };
    board.write = async function (items) {
      if (!catches()) return write.apply(this, arguments);
      const began = nonce;
      for (const item of items || []) {
        const type = ['text/plain', 'text/html'].find(t => item.types.includes(t));
        const text = type ? await (await item.getType(type)).text() : null;
        // A picture or another kind is only named
        if (nonce === began) copied(text ?? `(${item.types.join(', ')})`);
      }
    };
  }
  const command = Document.prototype.execCommand;
  Document.prototype.execCommand = function (name) {
    const what = String(name).toLowerCase();
    if (!catches() || (what !== 'copy' && what !== 'cut')) return command.apply(this, arguments);
    const el = this.activeElement, data = new DataTransfer();
    // Chrome copies nothing out of a password field
    if (el && el.type === 'password') return false;
    let text = '';
    try { text = el && el.selectionStart != null ? el.value.slice(el.selectionStart, el.selectionEnd) : ''; } catch {}
    text ||= String(this.getSelection() || '');
    // The page may put its own words in, as for a copy of a person's
    const own = !(el || this).dispatchEvent(new ClipboardEvent(what, { bubbles: true, cancelable: true, composed: true, clipboardData: data }));
    copied(own ? data.getData('text/plain') || data.getData('text/html') : text);
    if (!own && what === 'cut') command.call(this, 'delete');
    return true;
  };

  const nameFromUrl = url => {
    try {
      const last = decodeURIComponent(new URL(url, location.href).pathname.split('/').pop() || '');
      return last && !last.includes(':') ? last : null;
    } catch {
      return null;
    }
  };

  // The Blob behind each blob: URL the page makes during an agent's action, so a page
  // that revokes its URL right after clicking still hands over the file. Kept only while
  // the action is armed, and let go when it ends.
  const blobs = new Map();
  const realCreate = URL.createObjectURL;
  URL.createObjectURL = function (obj) {
    const url = realCreate.apply(this, arguments);
    if (armed() && obj instanceof Blob) {
      blobs.set(url, obj);
      setTimeout(() => blobs.delete(url), 30000);
    }
    return url;
  };

  function capture(source, url, name) {
    post({ kind: 'download-pending', source });
    const blob = blobs.get(url);
    const read = blob
      ? blob.arrayBuffer().then(buffer => ({ buffer, mime: blob.type || 'application/octet-stream' }))
      : fetch(url).then(async res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return { buffer: await res.arrayBuffer(), mime: (res.headers.get('content-type') || '').split(';')[0] || 'application/octet-stream' };
      });
    read.then(({ buffer, mime }) => {
      post({ kind: 'download', source, name: name || nameFromUrl(url) || 'download', mime, buffer }, [buffer]);
    }).catch(e => post({ kind: 'download-error', source, message: String(e && e.message || e) }));
  }

  // Requests the page makes during an action, only as begun and done, so a wait for a file knows whether one can come
  const track = work => {
    const mine = nonce;
    const say = done => window.postMessage({ __ebuHook: true, nonce: mine, kind: 'request', done }, '*');
    say(false);
    work(() => say(true));
  };
  const realFetch = window.fetch;
  window.fetch = function () {
    const answer = realFetch.apply(this, arguments);
    if (armed()) track(end => answer.then(end, end));
    return answer;
  };
  const realSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    if (armed()) track(end => this.addEventListener('loadend', end, { once: true }));
    return realSend.apply(this, arguments);
  };

  // A link that saves a file the page made (blob: or data:), or a same-site link marked download.
  function takeAnchor(a) {
    if (!armed() || !(a instanceof HTMLAnchorElement)) return false;
    const href = a.href || '';
    const isGenerated = href.startsWith('blob:') || href.startsWith('data:');
    if (!isGenerated && !a.hasAttribute('download')) return false;
    if (!isGenerated) {
      try {
        if (new URL(href).origin !== location.origin) return false;
      } catch {
        return false;
      }
    }
    capture('link', href, a.getAttribute('download') || null);
    return true;
  }

  const anchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (takeAnchor(this)) return;
    return anchorClick.apply(this, arguments);
  };
  const dispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function (ev) {
    if (ev && ev.type === 'click' && this instanceof HTMLAnchorElement && !this.isConnected && takeAnchor(this)) return false;
    return dispatch.apply(this, arguments);
  };
  on(document, 'click', ev => {
    const a = ev.target && ev.target.closest ? ev.target.closest('a') : null;
    if (a && !ev.defaultPrevented && takeAnchor(a)) ev.preventDefault();
  }, true);

  // The File System Access save dialog: hand the page a file that keeps its writes, with
  // positions and truncation as a real file has them, and post it when the page closes it.
  function makeFile(name) {
    let bytes = new Uint8Array(0);
    let size = 0;
    let pos = 0;
    const grow = need => {
      if (need <= bytes.length) return;
      const next = new Uint8Array(Math.max(need, bytes.length * 2, 1024));
      next.set(bytes.subarray(0, size));
      bytes = next;
    };
    const toBytes = async data => {
      if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
      if (data instanceof ArrayBuffer) return new Uint8Array(data);
      if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      return new TextEncoder().encode(String(data));
    };
    const writeAt = async (data, at) => {
      const b = await toBytes(data);
      const start = at == null ? pos : Number(at);
      grow(start + b.length);
      bytes.set(b, start);
      pos = start + b.length;
      size = Math.max(size, pos);
    };
    const command = async chunk => {
      if (chunk && typeof chunk === 'object' && typeof chunk.type === 'string' && !(chunk instanceof Blob) && !ArrayBuffer.isView(chunk) && !(chunk instanceof ArrayBuffer)) {
        if (chunk.type === 'write') return writeAt(chunk.data, chunk.position);
        if (chunk.type === 'seek') { pos = Number(chunk.position) || 0; return; }
        if (chunk.type === 'truncate') { size = Math.min(size, Number(chunk.size) || 0); grow(Number(chunk.size) || 0); size = Number(chunk.size) || 0; pos = Math.min(pos, size); return; }
      }
      return writeAt(chunk);
    };
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      const buffer = bytes.slice(0, size).buffer;
      post({ kind: 'download', source: 'save picker', name, mime: 'application/octet-stream', buffer }, [buffer]);
    };
    const stream = new WritableStream({ write: command, close: finish });
    stream.write = async data => { await command(data); };
    stream.seek = async p => { pos = Number(p) || 0; };
    stream.truncate = async s => { await command({ type: 'truncate', size: s }); };
    const realClose = WritableStream.prototype.close;
    stream.close = async function () {
      if (this.locked) { finish(); return; }
      return realClose.call(this);
    };
    return {
      kind: 'file',
      name,
      async createWritable() { return stream; },
      async getFile() { return new File([bytes.slice(0, size)], name); },
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async isSameEntry(other) { return other && other.name === name; },
    };
  }
  if (typeof window.showSaveFilePicker === 'function') {
    const realSave = window.showSaveFilePicker;
    window.showSaveFilePicker = async function (options) {
      if (!armed()) return realSave.apply(this, arguments);
      post({ kind: 'download-pending', source: 'save picker' });
      return makeFile(String((options && options.suggestedName) || 'download').slice(0, 200));
    };
  }

  // File pickers: the agent uses the upload tool instead, so mark the field the page
  // tried to open and say one was asked for.
  const inputClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (armed() && this.type === 'file') {
      this.setAttribute('data-ebu-picked', nonce || '');
      // One that is not on the page is put there out of sight, so the files can reach it
      if (!this.isConnected) { this.style.display = 'none'; (document.body || document.documentElement).append(this); }
      post({ kind: 'file-picker', api: 'input', multiple: this.multiple, accept: this.accept || null });
    }
    return inputClick.apply(this, arguments);
  };
  if (HTMLInputElement.prototype.showPicker) {
    const showPicker = HTMLInputElement.prototype.showPicker;
    HTMLInputElement.prototype.showPicker = function () {
      if (armed() && this.type === 'file') {
        this.setAttribute('data-ebu-picked', nonce || '');
        post({ kind: 'file-picker', api: 'showPicker', multiple: this.multiple, accept: this.accept || null });
      }
      return showPicker.apply(this, arguments);
    };
  }
  if (typeof window.showOpenFilePicker === 'function') {
    const realOpenPicker = window.showOpenFilePicker;
    window.showOpenFilePicker = function () {
      if (armed()) post({ kind: 'file-picker', api: 'showOpenFilePicker' });
      return realOpenPicker.apply(this, arguments);
    };
  }

  // Chrome lets a page start sound only after a person's click. A player the agent started plays without sound instead.
  const realPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const playing = realPlay.apply(this, arguments);
    if (!armed() || !playing || this.muted) return playing;
    return playing.catch(e => {
      if (!e || e.name !== 'NotAllowedError') throw e;
      this.muted = true;
      return realPlay.call(this).then(v => { post({ kind: 'media', muted: true }); return v; }, again => {
        this.muted = false;
        post({ kind: 'media', muted: false });
        throw again;
      });
    });
  };
  on(document, '__ebu-play', ev => {
    const el = document.querySelector(`[data-ebu-media="${String(ev.detail).replace(/\W/g, '')}"]`);
    if (!el || !armed()) return;
    el.removeAttribute('data-ebu-media');
    el.play().catch(() => {});
  });

  // A drag the agent makes has no real pointer to capture, which would end the page's own drag code with an error
  const realCapture = Element.prototype.setPointerCapture;
  Element.prototype.setPointerCapture = function (id) {
    try { return realCapture.apply(this, arguments); } catch (e) {
      if (!armed() || id !== 1) throw e;
      for (const el of document.querySelectorAll('[data-ebu-capture]')) el.removeAttribute('data-ebu-capture');
      this.setAttribute('data-ebu-capture', '');
    }
  };
  const realRelease = Element.prototype.releasePointerCapture;
  Element.prototype.releasePointerCapture = function (id) {
    if (this.hasAttribute('data-ebu-capture')) { this.removeAttribute('data-ebu-capture'); return; }
    return realRelease.apply(this, arguments);
  };
  const realHas = Element.prototype.hasPointerCapture;
  Element.prototype.hasPointerCapture = function (id) {
    return (id === 1 && this.hasAttribute('data-ebu-capture')) || realHas.apply(this, arguments);
  };

  // Popups the page opens in reply: report one Chrome blocked.
  const realOpen = window.open;
  window.open = function (url) {
    const w = realOpen.apply(this, arguments);
    if (armed()) {
      let target = null;
      try { target = url ? String(new URL(url, location.href)) : null; } catch {}
      post({ kind: w ? 'popup-opened' : 'popup-blocked', url: target });
    }
    return w;
  };

  // alert, confirm and prompt block the page until answered. During an agent's action
  // they are answered the way the action asked (dismissed unless it said accept) and
  // reported, so the agent decides with the page's question in hand.
  const realAlert = window.alert, realConfirm = window.confirm, realPrompt = window.prompt;
  window.alert = function (message) {
    if (!armed()) return realAlert.apply(this, arguments);
    post({ kind: 'dialog', type: 'alert', message: String(message ?? '').slice(0, 500), answer: 'OK' });
  };
  window.confirm = function (message) {
    if (!armed()) return realConfirm.apply(this, arguments);
    const ok = dialogs === 'accept' && Date.now() < acceptUntil;
    post({ kind: 'dialog', type: 'confirm', message: String(message ?? '').slice(0, 500), answer: ok ? 'OK' : 'Cancel' });
    return ok;
  };
  window.prompt = function (message, def) {
    if (!armed()) return realPrompt.apply(this, arguments);
    const ok = dialogs === 'accept' && Date.now() < acceptUntil;
    const answer = ok ? (def == null ? '' : String(def)) : null;
    post({ kind: 'dialog', type: 'prompt', message: String(message ?? '').slice(0, 500), answer: ok ? answer : 'Cancel' });
    return answer;
  };
})();
