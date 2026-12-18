// Runs in the extension's isolated world in one frame. The service worker injects it
// before each page op and calls globalThis.__ebu.handle(message). Injecting again is a
// no-op, so element refs live as long as the document does, across server and worker
// restarts. Nothing here uses page timers, since a background tab throttles them.
(() => {
  const BUILD = '3.0.0-2026-12-15.16';
  // A page keeps the content script it was first given. When the extension is newer,
  // this copy takes over and the old one's refs are dropped.
  if (globalThis.__ebu && globalThis.__ebu.build === BUILD) return;

  const E = (globalThis.__ebu = {});
  E.build = BUILD;
  const refs = new Map(); // ref -> { el: WeakRef, fp }
  const refOf = new WeakMap(); // element -> ref
  // Each document numbers its refs from its own random base, so a ref read on an earlier
  // page is unknown here instead of naming whatever element got the same number.
  let nextRef = (100 + Math.floor(Math.random() * 900)) * 1000 + 1;
  let framePrefix = '';
  const watchers = new Map();
  const pendingDownloads = [];
  const pageEvents = [];

  class Fail extends Error {
    constructor(code, message, extra) {
      super(message);
      this.code = code;
      this.extra = extra;
    }
  }

  // ---------- roles and names ----------

  const INPUT_ROLES = {
    button: 'button', submit: 'button', reset: 'button', image: 'button',
    checkbox: 'checkbox', radio: 'radio', range: 'slider', search: 'searchbox',
    file: 'file input', color: 'color input', date: 'date input', 'datetime-local': 'date input',
    month: 'date input', time: 'time input', week: 'date input', number: 'spinbutton',
  };
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'switch', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem',
    'gridcell', 'listbox',
  ]);
  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT',
    'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER',
    'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY', 'TD', 'TH',
    'THEAD', 'TR', 'UL', 'LEGEND', 'CAPTION',
  ]);
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD', 'META', 'LINK']);

  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.split(/\s+/)[0];
    const tag = el.tagName;
    switch (tag) {
      case 'A': return el.hasAttribute('href') ? 'link' : null;
      case 'BUTTON': return 'button';
      case 'SELECT': return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
      case 'TEXTAREA': return 'textbox';
      case 'SUMMARY': return 'button';
      case 'OPTION': return 'option';
      case 'IMG': return 'img';
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6': return 'heading';
      case 'IFRAME': return 'iframe';
      case 'INPUT': {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'hidden') return null;
        return INPUT_ROLES[t] || 'textbox';
      }
    }
    if (el.isContentEditable && (el.parentElement == null || !el.parentElement.isContentEditable)) return 'textbox';
    return null;
  }

  function isInteractive(el, role) {
    if (role && (INTERACTIVE_ROLES.has(role) || role.endsWith('input'))) return true;
    if (el.tagName === 'LABEL' && el.control) return false;
    const tabindex = el.getAttribute('tabindex');
    if (tabindex !== null && Number(tabindex) >= 0 && el.tagName !== 'BODY' && el.tagName !== 'HTML') return true;
    if (el.hasAttribute('onclick')) return true;
    return false;
  }

  const clean = (s, max = 100) => {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  };

  function nameOf(el) {
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const text = labelledby.split(/\s+/).map(id => el.ownerDocument.getElementById(id)?.innerText || '').join(' ');
      if (clean(text)) return clean(text);
    }
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return clean(aria);
    if (el.labels && el.labels.length) {
      const text = [...el.labels].map(l => l.innerText).join(' ');
      if (clean(text)) return clean(text);
    }
    if (el.tagName === 'IMG' || (el.tagName === 'INPUT' && el.type === 'image')) {
      if (el.alt) return clean(el.alt);
    }
    if (el.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes(el.type) && !isSecret(el)) return clean(el.value);
    if (el.tagName === 'IFRAME') return clean(el.title || el.name || el.src, 80);
    const isField = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
    if (!isField) {
      const text = clean(el.innerText || el.textContent);
      if (text) return text;
      const img = el.querySelector('img[alt]');
      if (img && img.alt) return clean(img.alt);
      const svgTitle = el.querySelector('svg title');
      if (svgTitle) return clean(svgTitle.textContent);
    }
    return clean(el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('name') || '');
  }

  // A field that holds or once held a password. Its value never leaves the page, even
  // after a show-password toggle turns it into a text field.
  const PASSWORD_AUTOCOMPLETE = /(^|\s)(current-password|new-password)(\s|$)/i;
  const SECRET_AUTOCOMPLETE = /(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc)(\s|$)/i;
  const SECRET_NAME = /pass(word|wd|code)?|pwd|\bpin\b|otp|cvc|csc|cvv|security.?code/i;
  const secretFields = new WeakSet();
  const passwordFields = new WeakSet();
  const textSecurity = el => {
    try { const v = getComputedStyle(el).webkitTextSecurity; return !!v && v !== 'none'; } catch { return false; }
  };
  // A field whose value is a password, or was one before a show-password toggle.
  function isPassword(el) {
    if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return false;
    if (passwordFields.has(el)) return true;
    const t = (el.getAttribute('type') || '').toLowerCase();
    if (t === 'password' || PASSWORD_AUTOCOMPLETE.test(el.getAttribute('autocomplete') || '') || textSecurity(el)
      || (t !== 'email' && t !== 'search' && /pass(word|wd)?\b|pwd/i.test(`${el.name || ''} ${el.id || ''}`))) {
      passwordFields.add(el);
      secretFields.add(el);
      return true;
    }
    return false;
  }
  // Any field whose value stays in the page: passwords, one-time codes, card numbers.
  function isSecret(el) {
    if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return false;
    if (secretFields.has(el) || isPassword(el)) return true;
    if (SECRET_AUTOCOMPLETE.test(el.getAttribute('autocomplete') || '') || SECRET_NAME.test(`${el.name || ''} ${el.id || ''}`)) {
      secretFields.add(el);
      return true;
    }
    return false;
  }
  // Watch for a password field whose type a page flips to text, in the document and in
  // every open shadow root the extension reads.
  const flipWatch = new MutationObserver(list => {
    for (const m of list) if (m.attributeName === 'type' && m.oldValue === 'password') { secretFields.add(m.target); passwordFields.add(m.target); }
  });
  const watchedRoots = new WeakSet();
  const watchFlips = root => {
    if (watchedRoots.has(root)) return;
    watchedRoots.add(root);
    flipWatch.observe(root, { subtree: true, attributes: true, attributeFilter: ['type'], attributeOldValue: true });
  };
  watchFlips(document);

  function stateOf(el, role) {
    const parts = [];
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const t = (el.type || '').toLowerCase();
      if (t === 'checkbox' || t === 'radio') parts.push(el.checked ? 'checked' : 'unchecked');
      else if (isSecret(el)) parts.push(el.value ? 'value hidden' : 'empty');
      else if (t === 'file') parts.push(el.files && el.files.length ? `${el.files.length} file(s)` : 'no file');
      else if (['submit', 'button', 'reset', 'image'].includes(t)) { /* the value is its name */ }
      else if (el.value) parts.push(`value "${clean(el.value, 60)}"`);
      else if (el.placeholder && !(nameOf(el) === clean(el.placeholder))) parts.push(`placeholder "${clean(el.placeholder, 40)}"`);
    } else if (el.tagName === 'SELECT') {
      const sel = [...el.selectedOptions].map(o => clean(o.text, 40));
      parts.push(sel.length ? `selected "${sel.join('", "')}"` : 'nothing selected');
    } else if (role === 'textbox' && el.isContentEditable) {
      const text = clean(el.innerText, 60);
      if (text) parts.push(`text "${text}"`);
    }
    const ac = el.getAttribute('aria-checked');
    if (ac && !['INPUT'].includes(el.tagName)) parts.push(ac === 'true' ? 'checked' : ac === 'mixed' ? 'mixed' : 'unchecked');
    const exp = el.getAttribute('aria-expanded');
    if (exp) parts.push(exp === 'true' ? 'expanded' : 'collapsed');
    const selected = el.getAttribute('aria-selected');
    if (selected === 'true') parts.push('selected');
    const pressed = el.getAttribute('aria-pressed');
    if (pressed === 'true') parts.push('pressed');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') parts.push('disabled');
    if (el.required) parts.push('required');
    if (el.ownerDocument.activeElement === el) parts.push('focused');
    if (el.tagName === 'A' && el.hasAttribute('download')) parts.push('download');
    if (role === 'link' && el.href && !el.href.startsWith('javascript:')) parts.push(`to ${clean(el.href, 80)}`);
    return parts;
  }

  // ---------- refs ----------

  // The words around an element (its row, list item, card or nearest heading), so a
  // re-rendered "Delete" is matched to the same row and not to another row's button.
  function contextOf(el) {
    const box = el.closest('tr,li,article,[role=row],[role=listitem],[role=article],section,form,fieldset,dialog,[role=dialog]');
    if (box && box !== el) return clean(box.innerText, 80);
    return '';
  }

  function fingerprint(el, role, name) {
    return {
      tag: el.tagName,
      role,
      name,
      ctx: contextOf(el),
      id: el.id || null,
      testid: el.getAttribute('data-testid') || el.getAttribute('data-test-id') || null,
      nameAttr: el.getAttribute('name') || null,
    };
  }

  const sameThing = (a, b) => a.tag === b.tag && a.role === b.role && a.name === b.name;

  function refFor(el, role, name) {
    let ref = refOf.get(el);
    if (ref && refs.has(ref)) {
      const entry = refs.get(ref);
      const fp = fingerprint(el, role, name);
      // A framework that reuses a node for a different control gets a new ref, and the
      // old one stops working rather than pointing at the new control.
      if (sameThing(entry.fp, fp)) {
        entry.fp = fp;
        return ref;
      }
      entry.retired = true;
    }
    ref = `${framePrefix}e${nextRef++}`;
    refOf.set(el, ref);
    refs.set(ref, { el: new WeakRef(el), fp: fingerprint(el, role, name) });
    return ref;
  }

  function* allElements(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.currentNode;
    while (node) {
      if (node.nodeType === 1) {
        yield node;
        if (node.shadowRoot) yield* allElements(node.shadowRoot);
      }
      node = walker.nextNode();
    }
  }

  // Finds the element again after the page re-rendered it: same tag, role and name,
  // and the same id, test id or name attribute when it had one.
  function reresolve(fp) {
    if (fp.id) {
      const byId = document.getElementById(fp.id);
      if (byId && byId.tagName === fp.tag && roleOf(byId) === fp.role && nameOf(byId) === fp.name) return byId;
    }
    const matches = [];
    for (const el of allElements(document.documentElement)) {
      if (el.tagName !== fp.tag) continue;
      if (fp.testid && (el.getAttribute('data-testid') || el.getAttribute('data-test-id')) !== fp.testid) continue;
      if (fp.nameAttr && el.getAttribute('name') !== fp.nameAttr) continue;
      const role = roleOf(el);
      if (role !== fp.role) continue;
      if (nameOf(el) !== fp.name) continue;
      if (fp.ctx && contextOf(el) !== fp.ctx) continue;
      if (!visible(el)) continue;
      matches.push(el);
      if (matches.length > 1) break;
    }
    return matches.length === 1 ? matches[0] : null;
  }

  function resolve(ref) {
    const entry = refs.get(ref);
    if (!entry) throw new Fail('ELEMENT_NOT_FOUND', `No element ${ref} on this page. Read the page again for current refs.`);
    const stale = () => new Fail('ELEMENT_STALE', `Element ${ref} (${entry.fp.role || entry.fp.tag.toLowerCase()} "${entry.fp.name}") is no longer on the page. Read the page again for current refs.`);
    if (entry.retired) throw stale();
    let el = entry.el.deref();
    if (el && el.isConnected) {
      if (sameThing(entry.fp, fingerprint(el, roleOf(el), nameOf(el)))) return el;
      entry.retired = true;
      throw stale();
    }
    el = reresolve(entry.fp);
    if (el) {
      entry.el = new WeakRef(el);
      refOf.set(el, ref);
      return el;
    }
    throw new Fail('ELEMENT_STALE', `Element ${ref} (${entry.fp.role || entry.fp.tag.toLowerCase()} "${entry.fp.name}") is no longer on the page. Read the page again for current refs.`);
  }

  // ---------- visibility ----------

  function visible(el) {
    if (!el.isConnected) return false;
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) {
      // Zero-size wrappers (display: contents) still hold visible children.
      return getComputedStyle(el).display === 'contents';
    }
    return true;
  }

  // ---------- reading ----------

  function snapshot({ mode = 'snapshot', scope, maxChars = 20000 } = {}) {
    // A frame too small to show anything (sign-in helpers, trackers, ads that never
    // rendered) adds only noise.
    if (window !== window.top && !scope && (innerWidth < 60 || innerHeight < 30)) {
      return { url: location.href, title: document.title, text: '', refs: 0, truncated: false, hidden: true };
    }
    const root = scope ? resolve(scope) : document.body || document.documentElement;
    const lines = [];
    let chars = 0;
    let truncated = false;
    let refCount = 0;
    let line = '';
    const visCache = new WeakMap();
    const isVis = el => {
      if (visCache.has(el)) return visCache.get(el);
      const v = visible(el);
      visCache.set(el, v);
      return v;
    };
    const flush = () => {
      const t = line.replace(/\s+/g, ' ').trim();
      line = '';
      if (!t) return;
      if (chars + t.length > maxChars) {
        truncated = true;
        return;
      }
      lines.push(t);
      chars += t.length + 1;
    };
    const emit = s => {
      flush();
      if (chars + s.length > maxChars) {
        truncated = true;
        return;
      }
      lines.push(s);
      chars += s.length + 1;
    };

    const walk = node => {
      if (truncated) return;
      if (node.nodeType === 3) {
        line += node.data;
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      if (SKIP_TAGS.has(el.tagName.toUpperCase())) return;
      if (!isVis(el)) {
        // A hidden parent can still hold a visible descendant (visibility: visible).
        if (getComputedStyle(el).display === 'none') return;
      }
      // A label's words already name its field in the field's own line.
      if (mode === 'snapshot' && el.tagName === 'LABEL' && el.control && isVis(el.control)) {
        if (el.contains(el.control)) walk(el.control);
        return;
      }
      const role = roleOf(el);
      const block = BLOCK_TAGS.has(el.tagName);
      if (block) flush();
      if (mode === 'snapshot' && role && isVis(el) && (isInteractive(el, role) || role === 'heading' || role === 'img' || role === 'iframe')) {
        const name = nameOf(el);
        if (role === 'heading') {
          const level = Number(el.getAttribute('aria-level')) || Number(el.tagName.slice(1)) || 2;
          emit(`${'#'.repeat(Math.min(level, 6))} ${name}`);
          return;
        }
        if (role === 'img') {
          if (name) line += ` [image "${name}"] `;
          return;
        }
        if (role === 'iframe') {
          emit(`[frame${name ? ` "${name}"` : ''}] (its contents follow the page, under its own heading)`);
          return;
        }
        const ref = refFor(el, role, name);
        refCount++;
        const state = stateOf(el, role);
        emit(`[${ref}] ${role}${name ? ` "${name}"` : ''}${state.length ? ` (${state.join(', ')})` : ''}`);
        if (el.tagName === 'SELECT') {
          const opts = [...el.options].slice(0, 30).map(o => clean(o.text, 40));
          if (opts.length) emit(`  options: ${opts.map(o => `"${o}"`).join(', ')}${el.options.length > 30 ? `, and ${el.options.length - 30} more` : ''}`);
        }
        // Text inside a control is its name. Read on only into composite widgets.
        if (el.tagName === 'SELECT' || el.isContentEditable) return;
        if (!['listbox', 'combobox', 'tablist', 'menu', 'tree', 'grid'].includes(role)) return;
      }
      if (el.shadowRoot) {
        watchFlips(el.shadowRoot);
        for (const child of el.shadowRoot.childNodes) walk(child);
      }
      for (const child of el.childNodes) walk(child);
      if (block) flush();
    };
    walk(root);
    flush();
    return {
      url: location.href,
      title: clean(document.title, 200),
      text: lines.join('\n'),
      refs: refCount,
      truncated,
    };
  }

  function find({ query, max = 20 }) {
    const q = String(query || '').toLowerCase().trim();
    if (!q) throw new Fail('INVALID_ARGUMENT', 'find needs a query.');
    const roleMatch = q.match(/^(\w[\w ]*?)\s*"(.*)"$/);
    const matches = [];
    for (const el of allElements(document.documentElement)) {
      const role = roleOf(el);
      if (!role || !(isInteractive(el, role) || role === 'heading')) continue;
      if (!visible(el)) continue;
      const name = nameOf(el);
      const hay = `${role} ${name}`.toLowerCase();
      let ok;
      if (roleMatch) ok = role === roleMatch[1] && name.toLowerCase().includes(roleMatch[2]);
      else ok = hay.includes(q) || (el.getAttribute('placeholder') || '').toLowerCase().includes(q);
      if (!ok) continue;
      matches.push({ ref: refFor(el, role, name), role, name, state: stateOf(el, role) });
      if (matches.length >= max) break;
    }
    // Words on the page too, such as a message the page showed: each match names the
    // control it sits in, when there is one, and the line it reads.
    if (!roleMatch && matches.length < max && document.body) {
      const seen = new Set(matches.map(m => m.ref));
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n && matches.length < max; n = walker.nextNode()) {
        if (!n.data.toLowerCase().includes(q)) continue;
        const host = n.parentElement;
        if (!host || SKIP_TAGS.has(host.tagName) || !visible(host)) continue;
        let ctl = null;
        for (let a = host; a && a !== document.body; a = a.parentElement) {
          const r = roleOf(a);
          if (r && isInteractive(a, r)) { ctl = a; break; }
        }
        if (ctl) {
          const r = roleOf(ctl);
          const ref = refFor(ctl, r, nameOf(ctl));
          if (seen.has(ref)) continue;
          seen.add(ref);
          matches.push({ ref, role: r, name: nameOf(ctl), state: stateOf(ctl, r) });
        } else {
          const block = host.closest('p,li,td,th,h1,h2,h3,h4,h5,h6,pre,blockquote,dd,dt,figcaption,label,div') || host;
          matches.push({ ref: null, role: 'text', name: clean(block.innerText, 160) });
        }
      }
    }
    return { matches };
  }

  // ---------- page state for effects ----------

  let mutations = 0;
  const observer = new MutationObserver(list => {
    mutations += list.length;
    checkWatchers();
  });
  observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });

  function pageState() {
    return {
      url: location.href,
      title: document.title,
      mutations,
      active: describe(document.activeElement),
      textLength: (document.body && document.body.innerText.length) || 0,
    };
  }

  function describe(el) {
    if (!el || el === document.body || el === document.documentElement) return null;
    const role = roleOf(el) || el.tagName.toLowerCase();
    const name = nameOf(el);
    const ref = refOf.get(el);
    return `${ref ? `[${ref}] ` : ''}${role}${name ? ` "${name}"` : ''}`;
  }

  // ---------- main-world hooks ----------
  // Before an action, the worker runs hooks.js in the page's own world. While armed, it
  // catches downloads the page makes itself (blob and data links, showSaveFilePicker),
  // file pickers, and alert, confirm and prompt, and posts them here.

  // The page can post these messages itself, so only well-formed ones that arrive while
  // this content script has an action armed count, and only a few of each.
  let armNonce = null;
  let armUntil = 0;
  let armedAt = 0;
  let savesBegun = 0;
  const MAX_CAPTURE_BYTES = 512 * 1024 * 1024;
  const KINDS = new Set(['download', 'download-pending', 'download-error', 'file-picker', 'popup-blocked', 'popup-opened', 'dialog']);
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : null);

  window.addEventListener('message', ev => {
    if (ev.source !== window || !ev.data || ev.data.__ebuHook !== true) return;
    const d = ev.data;
    if (!armNonce || d.nonce !== armNonce || !KINDS.has(d.kind)) return;
    // A save the page began while armed may finish later, so its bytes are taken for
    // up to 45 s after arming. Everything else must arrive while armed.
    const late = (d.kind === 'download' || d.kind === 'download-error') && savesBegun > 0 && Date.now() - armedAt < 45000;
    if (Date.now() > armUntil && !late) return;
    if (d.kind === 'download-pending') savesBegun++;
    if (d.kind === 'download' || d.kind === 'download-error') savesBegun = Math.max(0, savesBegun - 1);
    if (pageEvents.length >= 20) return;
    if (d.kind === 'download') {
      if (!(d.buffer instanceof ArrayBuffer) || d.buffer.byteLength > MAX_CAPTURE_BYTES || pendingDownloads.length >= 5) return;
      const name = (str(d.name, 200) || 'download').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
      const source = d.source === 'save picker' ? 'save picker' : 'link';
      pendingDownloads.push({ name, mime: str(d.mime, 100) || 'application/octet-stream', buffer: d.buffer, source });
      pageEvents.push({ kind: 'download', name, bytes: d.buffer.byteLength, source });
    } else if (d.kind === 'download-pending') {
      pageEvents.push({ kind: 'download-pending', source: d.source === 'save picker' ? 'save picker' : 'link' });
    } else if (d.kind === 'download-error') {
      pageEvents.push({ kind: 'download-error', message: str(d.message, 200) || 'failed' });
    } else if (d.kind === 'dialog') {
      pageEvents.push({ kind: 'dialog', type: str(d.type, 10), message: str(d.message, 500) || '', answer: str(d.answer, 200) });
    } else if (d.kind === 'file-picker') {
      pageEvents.push({ kind: 'file-picker', api: str(d.api, 30), multiple: !!d.multiple, accept: str(d.accept, 200) });
    } else {
      pageEvents.push({ kind: d.kind, url: str(d.url, 2000) });
    }
  });

  // The page's visible lines before an action, so the result can name the lines it added,
  // such as "Saved" or "Refused: please click it yourself".
  let linesBefore = null;
  const pageLines = () => new Set(((document.body && document.body.innerText) || '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 5000));
  function newLines() {
    if (!linesBefore) return [];
    const out = [];
    for (const l of pageLines()) {
      if (!linesBefore.has(l)) out.push(clean(l, 160));
      if (out.length >= 6) break;
    }
    return out;
  }

  function arm(ms, dialogs) {
    linesBefore = pageLines();
    armNonce = Array.from(crypto.getRandomValues(new Uint32Array(2)), n => n.toString(36)).join('');
    armUntil = Date.now() + ms;
    armedAt = Date.now();
    savesBegun = 0;
    pageEvents.length = 0;
    pendingDownloads.length = 0;
    document.dispatchEvent(new CustomEvent('__ebu-arm', { detail: JSON.stringify({ arm: true, ms, nonce: armNonce, dialogs }) }));
  }

  let hooksHere = false;
  document.addEventListener('__ebu-hooks-here', () => { hooksHere = true; });
  function hooksPresent() {
    hooksHere = false;
    document.dispatchEvent(new CustomEvent('__ebu-arm', { detail: JSON.stringify({ ping: true }) }));
    return hooksHere;
  }

  function disarm() {
    if (armNonce) document.dispatchEvent(new CustomEvent('__ebu-arm', { detail: JSON.stringify({ arm: false, nonce: armNonce }) }));
    armUntil = 0;
  }

  // ---------- actions ----------

  function center(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, r };
  }

  function bringIntoView(el) {
    const r = el.getBoundingClientRect();
    const inView = r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth;
    if (!inView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  }

  function hitAt(el, x, y) {
    let hit = document.elementFromPoint(x, y);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (!hit) return { target: el, x, y };
    if (hit === el || el.contains(hit) || (el.shadowRoot && el.shadowRoot.contains(hit))) return { target: hit, x, y };
    // A label for the control, or an element the control contains, counts as the control.
    if (hit.tagName === 'LABEL' && hit.control === el) return { target: hit, x, y };
    if (hit.contains(el)) return { target: el, x, y };
    return { target: el, x, y, coveredBy: hit };
  }

  function hitTarget(el) {
    const { x, y, r } = center(el);
    if (r.width === 0 || r.height === 0) throw new Fail('NOT_INTERACTABLE', `${describe(el)} has no size on the page, so it cannot be clicked. It may be hidden.`);
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return { target: el, x, y, offscreen: true };
    const first = hitAt(el, x, y);
    if (!first.coveredBy) return first;
    // A badge or icon laid over part of a link covers only that part: try other points
    // across each line of the element before calling it covered.
    for (const rect of el.getClientRects()) {
      for (const fx of [0.15, 0.35, 0.65, 0.85]) {
        const px = rect.left + rect.width * fx, py = rect.top + rect.height / 2;
        if (px < 0 || py < 0 || px > innerWidth || py > innerHeight) continue;
        const h = hitAt(el, px, py);
        if (!h.coveredBy) return h;
      }
    }
    return { target: el, x, y, coveredBy: describe(first.coveredBy) || first.coveredBy.tagName.toLowerCase() };
  }

  function mouse(target, type, x, y, extra = {}) {
    const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
    const init = {
      bubbles: !['mouseenter', 'mouseleave', 'pointerenter', 'pointerleave'].includes(type),
      cancelable: true, composed: true, view: window, clientX: x, clientY: y,
      screenX: x + screenX, screenY: y + screenY, button: 0,
      buttons: type === 'mousedown' || type === 'pointerdown' ? 1 : 0,
      detail: type === 'click' || type.endsWith('down') || type.endsWith('up') ? 1 : 0,
      ...extra,
    };
    if (Ctor === PointerEvent) Object.assign(init, { pointerId: 1, pointerType: 'mouse', isPrimary: true });
    return target.dispatchEvent(new Ctor(type, init));
  }

  function click(el, { force } = {}) {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') throw new Fail('NOT_INTERACTABLE', `${describe(el)} is disabled.`);
    bringIntoView(el);
    const hit = hitTarget(el);
    if (hit.coveredBy && !force) {
      throw new Fail('NOT_INTERACTABLE', `${describe(el)} is covered by ${hit.coveredBy}. Close or scroll past what covers it, or click that instead.`);
    }
    const { target, x, y } = hit;
    for (const t of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) mouse(target, t, x, y);
    const down = mouse(target, 'pointerdown', x, y) & mouse(target, 'mousedown', x, y);
    if (down) {
      const focusable = target.closest('a[href],button,input,select,textarea,[tabindex],[contenteditable]') || el;
      try { focusable.focus({ preventScroll: true }); } catch {}
    }
    mouse(target, 'pointerup', x, y);
    mouse(target, 'mouseup', x, y);
    // dispatchEvent of a synthetic click runs the element's activation behavior: links
    // navigate, checkboxes toggle, submit buttons submit.
    const notPrevented = mouse(target, 'click', x, y);
    const out = { clicked: describe(el) };
    // Chrome blocks a new-tab link without a user gesture, so the worker opens it.
    const a = target.closest && target.closest('a[href]');
    if (a && /^https?:/i.test(a.href)) out.link = a.href;
    if (notPrevented && a && (el === a || el.contains(a) || a.contains(el))) {
      const t = (a.getAttribute('target') || '').toLowerCase();
      if (t && !['_self', '_parent', '_top'].includes(t) && /^https?:/i.test(a.href)) out.newTabLink = a.href;
    }
    const label = `${el.innerText || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${a ? a.getAttribute('href') || '' : ''}`;
    if ((a && a.hasAttribute('download')) || /download|save|export|generate|create file|print|pdf|csv|zip|backup|\.(?!html?\b|php\b|aspx?\b|jsp\b)[a-z0-9]{1,5}\b/i.test(label)) out.mayDownload = true;
    return out;
  }

  const nativeSetter = (proto, prop) => Object.getOwnPropertyDescriptor(proto, prop).set;

  function setNativeValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    nativeSetter(proto, 'value').call(el, value);
  }

  function selectAllIn(el) {
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      try { el.select(); } catch {}
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function readValue(el) {
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return el.value;
    return el.innerText.replace(/\n$/, '');
  }

  function fill(el, value) {
    value = value == null ? '' : String(value);
    if (el.disabled || el.readOnly) throw new Fail('NOT_INTERACTABLE', `${describe(el)} is ${el.disabled ? 'disabled' : 'read-only'}.`);
    bringIntoView(el);
    const tag = el.tagName;
    const type = (el.type || '').toLowerCase();

    if (tag === 'SELECT') return selectOption(el, value);
    if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) return setChecked(el, value);
    const role = roleOf(el);
    if ((role === 'checkbox' || role === 'switch' || role === 'radio') && tag !== 'INPUT') return setChecked(el, value);
    if (tag === 'INPUT' && type === 'file') throw new Fail('INVALID_ARGUMENT', `${describe(el)} is a file field. Use upload for it.`);

    let editable = el;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && !el.isContentEditable) {
      const inner = el.querySelector('input:not([type=hidden]),textarea,[contenteditable=""],[contenteditable="true"]');
      if (!inner) throw new Fail('NOT_INTERACTABLE', `${describe(el)} is not a text field, list or checkbox, so it cannot be filled. Click it instead.`);
      editable = inner;
    }
    if (isPassword(editable)) {
      throw new Fail('PASSWORD_FIELD', `${describe(editable)} is a password field. Agents never type passwords: use sign_in_with_saved_login on it so Chrome fills the saved one.`);
    }
    try { editable.focus({ preventScroll: true }); } catch {}
    let how = 'typed';
    // insertText goes through the browser's own editing, so the page sees the same
    // beforeinput and input events a person typing makes, and its editor keeps up.
    selectAllIn(editable);
    let ok = false;
    try {
      ok = value === ''
        ? document.execCommand('delete', false)
        : document.execCommand('insertText', false, value);
    } catch {}
    if (!ok || readValue(editable) !== value) {
      if (editable.tagName === 'INPUT' || editable.tagName === 'TEXTAREA') {
        setNativeValue(editable, value);
        editable.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }));
        how = 'set';
      } else {
        editable.textContent = value;
        editable.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }));
        how = 'set';
      }
    }
    editable.dispatchEvent(new Event('change', { bubbles: true }));
    const now = readValue(editable);
    const shown = isSecret(editable) ? '(hidden)' : `"${clean(now, 80)}"`;
    if (now !== value) return { filled: describe(el), how, mismatch: true, value: shown };
    return { filled: describe(el), how, value: shown };
  }

  function selectOption(el, value) {
    const wanted = Array.isArray(value) ? value : [value];
    const opts = [...el.options];
    const pick = w => opts.find(o => o.value === w) || opts.find(o => clean(o.text) === clean(w)) || opts.find(o => clean(o.text).toLowerCase().includes(clean(w).toLowerCase()));
    const chosen = wanted.map(pick);
    if (chosen.some(o => !o)) {
      throw new Fail('INVALID_ARGUMENT', `No option "${wanted[chosen.findIndex(o => !o)]}" in ${describe(el)}. Its options: ${opts.slice(0, 20).map(o => `"${clean(o.text, 30)}"`).join(', ')}.`);
    }
    try { el.focus({ preventScroll: true }); } catch {}
    if (el.multiple) for (const o of opts) o.selected = chosen.includes(o);
    else setNativeValue(el, chosen[0].value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { selected: chosen.map(o => clean(o.text, 40)), in: describe(el) };
  }

  function isChecked(el) {
    if (el.tagName === 'INPUT') return el.checked;
    return el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true';
  }

  function setChecked(el, value) {
    const want = !(value === false || value === 'false' || value === 'off' || value === 'unchecked' || value === '0' || value === 'no');
    if (isChecked(el) !== want) click(el, { force: true });
    if (isChecked(el) !== want) return { checked: describe(el), mismatch: true, now: isChecked(el) };
    return { checked: describe(el), now: want };
  }

  const KEY_CODES = {
    Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ' ': 32, ArrowLeft: 37, ArrowUp: 38,
    ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34,
  };
  const KEY_ALIASES = {
    esc: 'Escape', return: 'Enter', space: ' ', spacebar: ' ', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown',
    left: 'ArrowLeft', right: 'ArrowRight', pgup: 'PageUp', pgdn: 'PageDown',
  };

  function parseKey(spec) {
    const parts = String(spec).split('+').map(p => p.trim()).filter(Boolean);
    let key = parts.pop() || '';
    if (spec.endsWith('++')) key = '+';
    const mods = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
    for (const m of parts.map(p => p.toLowerCase())) {
      if (m === 'control' || m === 'ctrl') mods.ctrlKey = true;
      else if (m === 'shift') mods.shiftKey = true;
      else if (m === 'alt' || m === 'option') mods.altKey = true;
      else if (m === 'meta' || m === 'cmd' || m === 'command' || m === 'win') mods.metaKey = true;
      else throw new Fail('INVALID_ARGUMENT', `Unknown modifier "${m}" in "${spec}".`);
    }
    key = KEY_ALIASES[key.toLowerCase()] || (key.length === 1 ? key : key[0].toUpperCase() + key.slice(1));
    let code;
    if (key.length === 1) {
      if (/[a-z]/i.test(key)) code = `Key${key.toUpperCase()}`;
      else if (/[0-9]/.test(key)) code = `Digit${key}`;
      else if (key === ' ') code = 'Space';
    } else code = key;
    const keyCode = KEY_CODES[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    return { key, code, keyCode, mods };
  }

  function focusables() {
    return [...document.querySelectorAll('a[href],button,input,select,textarea,[tabindex],[contenteditable=""],[contenteditable="true"],summary')]
      .filter(el => !el.disabled && el.tabIndex >= 0 && visible(el));
  }

  function press(spec, el) {
    const { key, code, keyCode, mods } = parseKey(spec);
    let target = el || document.activeElement || document.body;
    if (el) {
      try { el.focus({ preventScroll: true }); } catch {}
      target = document.activeElement && el.contains(document.activeElement) ? document.activeElement : el;
    }
    const printableKey = key.length === 1 && !mods.ctrlKey && !mods.metaKey && !mods.altKey;
    if ((printableKey || ((mods.ctrlKey || mods.metaKey) && key.toLowerCase() === 'v')) && isPassword(target)) {
      throw new Fail('PASSWORD_FIELD', `${describe(target)} is a password field. Agents never type passwords: use sign_in_with_saved_login on it so Chrome fills the saved one.`);
    }
    const init = { key, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true, view: window, ...mods };
    const notPrevented = target.dispatchEvent(new KeyboardEvent('keydown', init));
    const printable = key.length === 1 && !mods.ctrlKey && !mods.metaKey && !mods.altKey;
    let keypressOk = true;
    if (notPrevented && (printable || key === 'Enter')) {
      keypressOk = target.dispatchEvent(new KeyboardEvent('keypress', { ...init, charCode: key === 'Enter' ? 13 : key.charCodeAt(0) }));
    }
    let emulated = null;
    // A synthetic key event never runs the browser's default action, so run the one a
    // real key would have run when the page did not cancel it.
    if (notPrevented && keypressOk) emulated = defaultAction(target, key, mods, printable);
    target.dispatchEvent(new KeyboardEvent('keyup', init));
    return { pressed: spec, on: describe(target) || 'page', emulated, pageHandled: !notPrevented || !keypressOk };
  }

  function editableTarget(t) {
    if (!t) return null;
    if (t.tagName === 'TEXTAREA') return t;
    if (t.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color'].includes((t.type || '').toLowerCase())) return t;
    if (t.isContentEditable) return t;
    return null;
  }

  function defaultAction(target, key, mods, printable) {
    const editable = editableTarget(target);
    if (printable && editable) {
      document.execCommand('insertText', false, key);
      return 'typed';
    }
    if (mods.ctrlKey || mods.metaKey) {
      const k = key.toLowerCase();
      if (k === 'a') {
        if (editable) selectAllIn(editable);
        else document.execCommand('selectAll');
        return 'selected all';
      }
      if (k === 'z') { document.execCommand('undo'); return 'undo'; }
      if (k === 'y') { document.execCommand('redo'); return 'redo'; }
      return null;
    }
    switch (key) {
      case 'Enter': {
        if (editable && (editable.tagName === 'TEXTAREA' || editable.isContentEditable)) {
          document.execCommand(mods.shiftKey ? 'insertLineBreak' : 'insertParagraph');
          return 'new line';
        }
        if (editable && editable.form) {
          const form = editable.form;
          const submitter = form.querySelector('button:not([type]),button[type=submit],input[type=submit],input[type=image]');
          if (submitter && submitter.disabled) return 'submit button disabled';
          if (typeof form.requestSubmit === 'function') form.requestSubmit(submitter || undefined);
          else form.submit();
          return 'submitted form';
        }
        if (target.matches && target.matches('a[href],button,summary,[role=button],[role=link]')) {
          target.click();
          return 'activated';
        }
        return null;
      }
      case ' ':
        if (target.matches && target.matches('button,summary,input[type=checkbox],input[type=radio],[role=button],[role=checkbox],[role=switch]')) {
          target.click();
          return 'activated';
        }
        if (!editable) { window.scrollBy(0, innerHeight * 0.8); return 'scrolled'; }
        return null;
      case 'Tab': {
        const list = focusables();
        const i = list.indexOf(document.activeElement);
        const next = list[(i + (mods.shiftKey ? -1 : 1) + list.length) % list.length];
        if (next) { next.focus(); return `focus moved to ${describe(next)}`; }
        return null;
      }
      case 'Backspace':
        if (editable) { document.execCommand('delete'); return 'deleted'; }
        return null;
      case 'Delete':
        if (editable) { document.execCommand('forwardDelete'); return 'deleted'; }
        return null;
      case 'ArrowDown': case 'ArrowUp':
        if (target.tagName === 'SELECT') {
          const d = key === 'ArrowDown' ? 1 : -1;
          const i = Math.min(Math.max(target.selectedIndex + d, 0), target.options.length - 1);
          setNativeValue(target, target.options[i].value);
          target.dispatchEvent(new Event('input', { bubbles: true }));
          target.dispatchEvent(new Event('change', { bubbles: true }));
          return 'changed selection';
        }
        if (!editable) { window.scrollBy(0, key === 'ArrowDown' ? 40 : -40); return 'scrolled'; }
        return null;
      case 'PageDown': case 'PageUp':
        if (!editable) { window.scrollBy(0, (key === 'PageDown' ? 1 : -1) * innerHeight * 0.8); return 'scrolled'; }
        return null;
      case 'Home': case 'End':
        if (!editable) { window.scrollTo(0, key === 'Home' ? 0 : document.documentElement.scrollHeight); return 'scrolled'; }
        return null;
    }
    return null;
  }

  function hover(el) {
    bringIntoView(el);
    const { target, x, y } = hitTarget(el);
    for (const t of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) mouse(target, t, x, y);
    return { hovered: describe(el), note: 'Page scripts see the pointer. Styles that only use :hover do not change.' };
  }

  function scrollableAncestor(el) {
    for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (/(auto|scroll|overlay)/.test(s.overflowY + s.overflowX) && (n.scrollHeight > n.clientHeight + 2 || n.scrollWidth > n.clientWidth + 2)) return n;
    }
    return document.scrollingElement || document.documentElement;
  }

  function scroll(el, direction) {
    if (el && !direction) {
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      return { scrolled: `to ${describe(el)}` };
    }
    const box = el ? scrollableAncestor(el) : document.scrollingElement || document.documentElement;
    const isDoc = box === document.scrollingElement || box === document.documentElement;
    const h = isDoc ? innerHeight : box.clientHeight;
    const w = isDoc ? innerWidth : box.clientWidth;
    const d = String(direction || 'down').toLowerCase();
    const dy = d === 'down' ? h * 0.8 : d === 'up' ? -h * 0.8 : d === 'bottom' ? 1e9 : d === 'top' ? -1e9 : 0;
    const dx = d === 'right' ? w * 0.8 : d === 'left' ? -w * 0.8 : 0;
    const before = [box.scrollLeft, box.scrollTop];
    box.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    const after = [box.scrollLeft, box.scrollTop];
    const max = box.scrollHeight - (isDoc ? innerHeight : box.clientHeight);
    return {
      scrolled: d,
      moved: before[0] !== after[0] || before[1] !== after[1],
      position: `${Math.round(after[1])} of ${Math.max(0, Math.round(max))} px`,
      atEnd: after[1] >= max - 2,
    };
  }

  // ---------- rect for the desktop helper ----------

  function rectOf(el) {
    bringIntoView(el);
    const r = el.getBoundingClientRect();
    return {
      rect: { x: r.left, y: r.top, width: r.width, height: r.height },
      devicePixelRatio,
      viewport: { width: innerWidth, height: innerHeight },
      screen: { x: screenX, y: screenY, outerWidth, outerHeight },
    };
  }

  // What the page has at a point of the viewport, for a real mouse press there. Only the element
  // itself, something inside it (through shadow roots too), or its own label counts. Anything
  // else, such as a menu that opened over it or the element having moved away, is named. A point
  // outside the visible page says so.
  function hitTest(el, x, y) {
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return { hit: false, outside: true };
    let hit = document.elementFromPoint(x, y);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (!hit) return { hit: false, outside: true };
    for (let n = hit; n; n = n.parentNode || n.host) if (n === el) return { hit: true };
    if (hit.tagName === 'LABEL' && hit.control === el) return { hit: true };
    return { hit: false, coveredBy: describe(hit) || hit.tagName.toLowerCase() };
  }

  // ---------- uploads ----------

  const uploads = new Map();

  function uploadPart({ key, part, index, total, bytes }) {
    let entry = uploads.get(key);
    if (!entry) uploads.set(key, (entry = { parts: new Array(total), total, bytes }));
    entry.parts[index] = part;
    let have = 0;
    for (let i = 0; i < entry.total; i++) if (typeof entry.parts[i] === 'string') have++;
    return { have, total: entry.total };
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function fileFieldFor(el) {
    if (el.tagName === 'INPUT' && el.type === 'file') return el;
    const label = el.tagName === 'LABEL' ? el : el.closest('label');
    if (label && label.control && label.control.type === 'file') return label.control;
    const inside = el.querySelectorAll('input[type=file]');
    return inside.length === 1 ? inside[0] : null;
  }

  function setFiles(el, files, opts = {}) {
    const dt = new DataTransfer();
    const expected = [];
    for (const f of files) {
      const entry = uploads.get(f.key);
      if (!entry) throw new Fail('UPLOAD_FAILED', `The bytes of ${f.name} are not in this page any more. The page may have reloaded. Try again.`);
      const chunks = [];
      for (let i = 0; i < entry.total; i++) {
        if (typeof entry.parts[i] !== 'string') throw new Fail('UPLOAD_FAILED', `Part ${i + 1} of ${entry.total} of ${f.name} did not arrive.`);
        chunks.push(b64ToBytes(entry.parts[i]));
      }
      const file = new File(chunks, f.name, { type: f.mime || 'application/octet-stream', lastModified: Date.now() });
      if (entry.bytes != null && file.size !== entry.bytes) throw new Fail('UPLOAD_FAILED', `${f.name} arrived as ${file.size} bytes, not ${entry.bytes}.`);
      dt.items.add(file);
      expected.push({ name: file.name, size: file.size });
      uploads.delete(f.key);
    }
    let input = fileFieldFor(el);
    let how = 'file field';
    // A control tied to a file field by the page itself: aria-controls, or a label's for.
    if (!input) {
      for (const id of (el.getAttribute('aria-controls') || '').split(/\s+/).filter(Boolean)) {
        const t = document.getElementById(id);
        if (t && t.tagName === 'INPUT' && t.type === 'file') { input = t; how = 'field the control names'; break; }
      }
    }
    // Some pages make the field only when their button is clicked. Click only a control
    // whose own words say it picks files to send, never one that deletes, downloads or
    // opens something.
    const label = clean(`${el.innerText || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`, 200).toLowerCase();
    const looksLikeUpload = /\b(upload|attach|browse|import)\b|\b(choose|select|add|pick) (a |an |your )?(files?|photos?|images?|pictures?|videos?|documents?|attachments?)\b|\bdrop (your )?files\b/.test(label)
      && !/\b(delete|remove|download|clear|cancel|help|view|open|share|export)\b/.test(label);
    if (!input && opts.armed && looksLikeUpload) {
      try { click(el, { force: true }); } catch {}
      input = document.querySelector('input[type=file][data-ebu-picked]');
      for (const old of document.querySelectorAll('[data-ebu-picked]')) old.removeAttribute('data-ebu-picked');
      if (input) how = 'field the button opens';
    }
    if (input) {
      if (!input.multiple && dt.files.length > 1) throw new Fail('INVALID_ARGUMENT', `${describe(input) || 'The file field'} takes one file, and ${dt.files.length} were given.`);
      input.files = dt.files;
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      const now = [...(input.files || [])].map(f => ({ name: f.name, size: f.size }));
      const confirmed = now.length === expected.length && expected.every((e, i) => now[i] && now[i].name === e.name && now[i].size === e.size);
      return { set: now.length, confirmed, how, field: describe(input) || 'file field' };
    }
    if (opts.drop) {
      // Asked for: hand the files over the way a drop does. Whether the page took them
      // cannot be seen from here, so the result says so.
      bringIntoView(el);
      const { x, y } = center(el);
      let accepted = false;
      for (const type of ['dragenter', 'dragover', 'drop']) {
        const ok = el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, dataTransfer: dt }));
        if (type === 'drop' && !ok) accepted = true;
      }
      return { set: dt.files.length, confirmed: false, accepted, how: 'dropped', field: describe(el) };
    }
    throw new Fail('NOT_FILE_INPUT', `${describe(el)} is not a file field and does not open one, so nothing was clicked. Point upload at the page's own upload button or file field.`);
  }

  // ---------- downloads read in the page ----------

  async function fetchInPage(url) {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Fail('FETCH_FAILED', `The page's request for the file failed: HTTP ${res.status}.`);
    notAWebPage(url, res);
    const buffer = await res.arrayBuffer();
    const cd = res.headers.get('content-disposition') || '';
    let name = null;
    const star = cd.match(/filename\*\s*=\s*[^']*'[^']*'([^;]+)/i);
    const plain = cd.match(/filename\s*=\s*"?([^";]+)"?/i);
    if (star) name = decodeURIComponent(star[1].trim());
    else if (plain) name = plain[1].trim();
    if (!name) {
      try { name = decodeURIComponent(new URL(res.url || url).pathname.split('/').pop()) || null; } catch {}
    }
    return { buffer, name: name || 'download', url: res.url || url, mime: (res.headers.get('content-type') || '').split(';')[0] || 'application/octet-stream' };
  }

  // A site whose sign-in expired answers a file link with a web page. That page is not
  // the file, so say so rather than save it under the file's name.
  function notAWebPage(url, res) {
    const type = (res.headers.get('content-type') || '').toLowerCase();
    if (!type.startsWith('text/html')) return;
    if (/attachment/i.test(res.headers.get('content-disposition') || '')) return;
    let path = '';
    try { path = new URL(url).pathname.toLowerCase(); } catch {}
    if (/\.(html?|xhtml|php|aspx?|jsp)$/.test(path)) return;
    const where = res.redirected ? ` after a redirect to ${res.url}` : '';
    throw new Fail('DOWNLOAD_FAILED', `The site answered with a web page instead of the file${where}, which usually means its sign-in expired. Sign in again, then download.`);
  }

  function bytesToB64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  // Streams a buffer to the worker in 384 KB pieces (512 KB of base64), which forwards
  // each one to the server as a file.chunk request.
  async function streamOut(transfer, { buffer, name, mime, url }) {
    const bytes = new Uint8Array(buffer);
    const size = 384 * 1024;
    let seq = 0;
    for (let off = 0; off < bytes.length || seq === 0; off += size) {
      const last = off + size >= bytes.length;
      const r = await chrome.runtime.sendMessage({
        ebuChunk: true, transfer, seq, data: bytesToB64(bytes.subarray(off, off + size)), last, name, mime,
      });
      if (!r || !r.ok) throw new Fail(seq === 0 ? 'FETCH_FAILED' : 'TRANSFER_STARTED', `The server did not take part ${seq} of the file: ${(r && r.error) || 'no answer'}.`);
      seq++;
      if (last) break;
    }
    return { name, mime, bytes: bytes.length, ...(url ? { url } : {}) };
  }

  // Every file the page saved during the action, each in its own transfer named c...,
  // the prefix the server takes as a capture to save in Downloads.
  async function sendCaptured(first) {
    const out = [];
    while (pendingDownloads.length) {
      const d = pendingDownloads.shift();
      const transfer = first && !out.length ? first : `c${Array.from(crypto.getRandomValues(new Uint32Array(2)), n => n.toString(36)).join('')}`;
      try {
        out.push({ transfer, ...(await streamOut(transfer, d)), source: d.source });
      } catch (e) {
        out.push({ name: d.name, error: e.message });
      }
    }
    return out;
  }

  // ---------- watchers ----------

  function textNow() {
    return (document.body && document.body.innerText) || '';
  }

  function hash(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return h;
  }

  function evalWatch(w) {
    const u = w.until;
    if (u.text != null && textNow().toLowerCase().includes(String(u.text).toLowerCase())) return w.armed ? `text "${clean(u.text, 60)}" appeared` : `text "${clean(u.text, 60)}" was already on the page`;
    if (u.textGone != null && !textNow().toLowerCase().includes(String(u.textGone).toLowerCase())) return `text "${clean(u.textGone, 60)}" is gone`;
    if (u.ref) {
      try {
        const el = resolve(u.ref);
        if (visible(el)) return `${u.ref} is on the page`;
      } catch {}
    }
    if (u.refGone) {
      try {
        const el = resolve(u.refGone);
        if (!visible(el)) return `${u.refGone} is hidden`;
      } catch {
        return `${u.refGone} is gone`;
      }
    }
    if (u.anyChange) {
      const h = hash(textNow());
      if (w.baseline !== undefined && h !== w.baseline) return 'the page text changed';
    }
    return null;
  }

  function checkWatchers() {
    if (!watchers.size) return;
    const now = Date.now();
    for (const w of watchers.values()) {
      if (w.fired) continue;
      if (now - w.lastCheck < 150) { w.dirty = true; continue; }
      w.lastCheck = now;
      w.dirty = false;
      const what = evalWatch(w);
      if (what) {
        w.fired = what;
        chrome.runtime.sendMessage({ ebuWatchFired: true, watch: w.id, what, url: location.href, title: document.title }).catch(() => {});
      }
    }
  }

  function watchStart({ watch, until, baseline }) {
    const w = { id: watch, until, fired: null, lastCheck: 0, dirty: false };
    if (until.anyChange) w.baseline = baseline !== undefined ? baseline : hash(textNow());
    watchers.set(watch, w);
    const what = evalWatch(w);
    if (what) w.fired = what;
    w.armed = true;
    return { fired: w.fired, baseline: w.baseline };
  }

  function watchCheck({ watch }) {
    const w = watchers.get(watch);
    if (!w) return { known: false };
    if (!w.fired) {
      const what = evalWatch(w);
      if (what) w.fired = what;
    }
    return { known: true, fired: w.fired };
  }

  // ---------- dispatch ----------

  const ops = {
    async read(p) { return snapshot(p); },
    async find(p) { return find(p); },
    async state() { return pageState(); },
    async prepare(p) {
      arm(p.armMs || 4000, p.dialogs);
      return pageState();
    },
    async disarm() {
      disarm();
      return {};
    },
    async act(p) {
      const el = p.ref ? resolve(p.ref) : null;
      // Arm in the same call that acts, so no delay between the two can let the
      // page's answer slip past the hooks.
      let before = null;
      if (p.arm) {
        if (!hooksPresent()) throw new Fail('NEED_HOOKS', 'The page hooks are not in this document yet.');
        arm(p.arm.ms, p.arm.dialogs);
        before = pageState();
      }
      const did = await doAction(el, p);
      return p.arm ? { did, before } : did;
    },
    async observeStart(p) {
      if (!hooksPresent()) throw new Fail('NEED_HOOKS', 'The page hooks are not in this document yet.');
      arm(p.arm.ms, p.arm.dialogs);
      return pageState();
    },
    async events(p) {
      const out = pageEvents.splice(0);
      const result = { events: out, state: pageState(), downloads: pendingDownloads.length, newText: newLines() };
      if (p && p.disarm) disarm();
      return result;
    },
  };
  async function doAction(el, p) {
    {
      const needsEl = ['click', 'fill', 'select', 'check', 'hover'];
      if (needsEl.includes(p.action) && !el) throw new Fail('INVALID_ARGUMENT', `${p.action} needs a ref.`);
      switch (p.action) {
        case 'click': return click(el, p);
        case 'fill': return fill(el, p.value);
        case 'select': return el.tagName === 'SELECT' ? selectOption(el, p.value) : fill(el, p.value);
        case 'check': return setChecked(el, p.value === undefined ? true : p.value);
        case 'press': return press(p.key, el);
        case 'hover': return hover(el);
        case 'scroll': return scroll(el, p.direction || p.value);
        default: throw new Fail('INVALID_ARGUMENT', `Unknown action "${p.action}".`);
      }
    }
  }
  Object.assign(ops, {
    async sendCaptured(p) { return sendCaptured(p && p.transfer); },
    async rect(p) { return rectOf(resolve(p.ref)); },
    async hitTest(p) { return hitTest(resolve(p.ref), p.x, p.y); },
    async focusField(p) {
      const el = resolve(p.ref);
      bringIntoView(el);
      try { el.focus({ preventScroll: true }); } catch {}
      return { ...rectOf(el), focused: document.activeElement === el, field: describe(el) };
    },
    async linkOf(p) {
      const el = resolve(p.ref);
      const a = el.closest('a[href]') || el.querySelector('a[href]');
      return { url: a ? a.href : null, download: a ? a.getAttribute('download') : null };
    },
    async fetchUrl(p) {
      const got = await fetchInPage(p.url);
      if (p.filename) got.name = p.filename;
      return streamOut(p.transfer, got);
    },
    async uploadPart(p) { return uploadPart(p); },
    async setFiles(p) { return setFiles(resolve(p.ref), p.files, { drop: !!p.drop, armed: !!p.armed }); },
    async watchStart(p) { return watchStart(p); },
    async watchCheck(p) { return watchCheck(p); },
    async watchStop(p) { watchers.delete(p.watch); return {}; },
    async setFramePrefix(p) { framePrefix = p.prefix || ''; return {}; },
  });

  const buildRank = b => {
    const m = /(\d{4})-(\d{2})-(\d{2})\.(\d+)$/.exec(b || '');
    return m ? Number(`${m[1]}${m[2]}${m[3]}`) * 10000 + Number(m[4]) : 0;
  };
  E.handle = async msg => {
    // An older copy of this script answers before doing anything, so the worker can
    // replace it and run the op once, never twice.
    if (msg.build && buildRank(msg.build) > buildRank(BUILD)) return { ok: false, stale: true, build: BUILD };
    try {
      const fn = ops[msg.op];
      if (!fn) throw new Fail('INVALID_ARGUMENT', `Unknown page op ${msg.op}.`);
      return { ok: true, build: BUILD, result: await fn(msg.params || {}) };
    } catch (e) {
      return { ok: false, error: { code: e.code || 'INTERNAL', message: e.message || String(e), ...(e.extra || {}) } };
    }
  };
})();
