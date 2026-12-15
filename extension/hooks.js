// Runs in the page's own world, injected by the worker before an agent's action. It
// changes nothing while disarmed. For a few seconds after the extension arms it, it
// catches what the page does in reply to the action that would otherwise end in a
// native dialog or be lost: files the page saves itself, file pickers, and alert,
// confirm and prompt. It posts each to the extension's content script in this frame.
(() => {
  if (window.__ebuHooks) return;
  Object.defineProperty(window, '__ebuHooks', { value: true });

  let armedUntil = 0;
  const armed = () => Date.now() < armedUntil;
  const post = (data, transfer) => window.postMessage({ __ebuHook: true, ...data }, '*', transfer || []);

  window.addEventListener('message', ev => {
    if (ev.source === window && ev.data && ev.data.__ebuArm === true) armedUntil = Date.now() + Math.min(Number(ev.data.ms) || 4000, 30000);
  });

  const nameFromUrl = url => {
    try {
      const last = decodeURIComponent(new URL(url, location.href).pathname.split('/').pop() || '');
      return last && !last.includes(':') ? last : null;
    } catch {
      return null;
    }
  };

  async function capture(source, url, name) {
    try {
      const res = await fetch(url);
      const buffer = await res.arrayBuffer();
      const mime = (res.headers.get('content-type') || '').split(';')[0] || 'application/octet-stream';
      post({ kind: 'download', source, name: name || nameFromUrl(url) || 'download', mime, buffer }, [buffer]);
    } catch (e) {
      post({ kind: 'download-error', source, message: String(e && e.message || e) });
    }
  }

  // A link that saves a file the page made (blob: or data:), or any link marked download.
  function takeAnchor(a) {
    if (!armed() || !(a instanceof HTMLAnchorElement)) return false;
    const href = a.href || '';
    const isGenerated = href.startsWith('blob:') || href.startsWith('data:');
    if (!isGenerated && !a.hasAttribute('download')) return false;
    if (!isGenerated) {
      // A server file marked download: only same-origin links can be read here.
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

  // The File System Access save dialog: hand the page a file that collects its writes.
  if (typeof window.showSaveFilePicker === 'function') {
    const realSave = window.showSaveFilePicker;
    window.showSaveFilePicker = async function (options) {
      if (!armed()) return realSave.apply(this, arguments);
      const name = (options && options.suggestedName) || 'download';
      const parts = [];
      const writable = {
        async write(data) {
          if (data && typeof data === 'object' && 'type' in data && !(data instanceof Blob)) {
            if (data.type === 'write') parts.push(data.data);
            else if (data.type === 'truncate' && data.size === 0) parts.length = 0;
            return;
          }
          parts.push(data);
        },
        async seek() {},
        async truncate(size) { if (size === 0) parts.length = 0; },
        async close() {
          const blob = new Blob(parts);
          const buffer = await blob.arrayBuffer();
          post({ kind: 'download', source: 'save picker', name, mime: blob.type || 'application/octet-stream', buffer }, [buffer]);
        },
        async abort() {},
        getWriter() {
          return { write: d => writable.write(d), close: () => writable.close(), releaseLock() {}, ready: Promise.resolve() };
        },
      };
      return {
        kind: 'file',
        name,
        async createWritable() { return writable; },
        async getFile() { return new File(parts, name); },
        async queryPermission() { return 'granted'; },
        async requestPermission() { return 'granted'; },
        async isSameEntry() { return false; },
      };
    };
  }

  // File pickers: the agent uses the upload tool instead, so say one was asked for.
  const inputClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (armed() && this.type === 'file') {
      this.setAttribute('data-ebu-picked', '');
      post({ kind: 'file-picker', api: 'input', multiple: this.multiple, accept: this.accept || null });
    }
    return inputClick.apply(this, arguments);
  };
  if (HTMLInputElement.prototype.showPicker) {
    const showPicker = HTMLInputElement.prototype.showPicker;
    HTMLInputElement.prototype.showPicker = function () {
      if (armed() && this.type === 'file') {
        this.setAttribute('data-ebu-picked', '');
        post({ kind: 'file-picker', api: 'showPicker', multiple: this.multiple, accept: this.accept || null });
      }
      return showPicker.apply(this, arguments);
    };
  }
  if (typeof window.showOpenFilePicker === 'function') {
    const realOpen = window.showOpenFilePicker;
    window.showOpenFilePicker = function () {
      if (armed()) post({ kind: 'file-picker', api: 'showOpenFilePicker' });
      return realOpen.apply(this, arguments);
    };
  }

  // Popups the page opens in reply: report one Chrome blocked.
  const realOpen = window.open;
  window.open = function (url) {
    const w = realOpen.apply(this, arguments);
    if (armed()) post({ kind: w ? 'popup-opened' : 'popup-blocked', url: url ? String(new URL(url, location.href)) : null });
    return w;
  };

  // alert, confirm and prompt block the page until answered. During an agent's action
  // they are answered as the agent intended the action (OK), and reported.
  const realAlert = window.alert, realConfirm = window.confirm, realPrompt = window.prompt;
  window.alert = function (message) {
    if (!armed()) return realAlert.apply(this, arguments);
    post({ kind: 'dialog', type: 'alert', message: String(message ?? ''), answer: 'OK' });
  };
  window.confirm = function (message) {
    if (!armed()) return realConfirm.apply(this, arguments);
    post({ kind: 'dialog', type: 'confirm', message: String(message ?? ''), answer: 'OK' });
    return true;
  };
  window.prompt = function (message, def) {
    if (!armed()) return realPrompt.apply(this, arguments);
    post({ kind: 'dialog', type: 'prompt', message: String(message ?? ''), answer: def == null ? '' : String(def) });
    return def == null ? '' : String(def);
  };
})();
