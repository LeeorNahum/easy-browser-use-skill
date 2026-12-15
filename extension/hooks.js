// Runs in the page's own world, injected by the worker before an agent's action. It
// changes nothing while disarmed. While one action has it armed, it catches what the
// page does in reply that would otherwise end in a native dialog or be lost: files the
// page saves itself, file pickers, popups Chrome blocked, and alert, confirm and prompt.
// It posts each to the extension's content script in this frame, which accepts them only
// for the action it armed. The page can see and forge these messages, so they carry
// nothing the page could not already do on its own while the action runs.
(() => {
  if (window.__ebuHooks) return;
  Object.defineProperty(window, '__ebuHooks', { value: true });

  let armedUntil = 0;
  let nonce = null;
  let dialogs = 'dismiss';
  const armed = () => Date.now() < armedUntil;
  const post = (data, transfer) => window.postMessage({ __ebuHook: true, nonce, ...data }, '*', transfer || []);

  // The content script arms and disarms through a DOM event, which runs this listener
  // before its own call returns, so the page cannot answer the action before it is armed.
  document.addEventListener('__ebu-arm', ev => {
    let d;
    try { d = JSON.parse(String(ev.detail)); } catch { return; }
    if (d.ping) {
      // Tell the content script the hooks are in this document.
      document.dispatchEvent(new CustomEvent('__ebu-hooks-here'));
    } else if (d.arm) {
      armedUntil = Date.now() + Math.min(Number(d.ms) || 4000, 30000);
      nonce = String(d.nonce || '');
      dialogs = d.dialogs === 'accept' ? 'accept' : 'dismiss';
    } else if (d.nonce === nonce) {
      armedUntil = 0;
      blobs.clear();
    }
  });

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
  document.addEventListener('click', ev => {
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
    const ok = dialogs === 'accept';
    post({ kind: 'dialog', type: 'confirm', message: String(message ?? '').slice(0, 500), answer: ok ? 'OK' : 'Cancel' });
    return ok;
  };
  window.prompt = function (message, def) {
    if (!armed()) return realPrompt.apply(this, arguments);
    const ok = dialogs === 'accept';
    const answer = ok ? (def == null ? '' : String(def)) : null;
    post({ kind: 'dialog', type: 'prompt', message: String(message ?? '').slice(0, 500), answer: ok ? answer : 'Cancel' });
    return answer;
  };
})();
