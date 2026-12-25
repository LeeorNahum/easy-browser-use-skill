// Runs in the extension's isolated world in one frame. The service worker injects it
// before each page op and calls globalThis.__ebu.handle(message). Injecting again is a
// no-op, so element refs live as long as the document does, across server and worker
// restarts. Nothing here uses page timers, since a background tab throttles them.
(() => {
  const BUILD = '4.0.0-2026-12-25.5';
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
  const pickedFiles = new Set(); // the first file of each choice made in Chrome's Open dialog
  let picks = 0;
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
      case 'VIDEO': return 'video';
      case 'AUDIO': return 'audio';
      case 'INPUT': {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'hidden') return null;
        return INPUT_ROLES[t] || 'textbox';
      }
    }
    if (el.isContentEditable && (el.parentElement == null || !el.parentElement.isContentEditable)) return 'textbox';
    return null;
  }

  // Shadow roots the page closed are read too
  const shadowOf = el => el.shadowRoot || (el.tagName.includes('-') && globalThis.chrome && chrome.dom ? chrome.dom.openOrClosedShadowRoot(el) : null);
  const parentOf = el => el.assignedSlot || el.parentElement || (el.getRootNode() instanceof ShadowRoot ? el.getRootNode().host : null);

  // A label whose own field is hidden (a styled checkbox, a file button) stands for that field
  function fieldOf(el) {
    if (el.tagName === 'LABEL' && el.control && !visible(el.control)) return el.control;
    return el;
  }

  function isInteractive(el, role) {
    return Boolean(role && (INTERACTIVE_ROLES.has(role) || role.endsWith('input')));
  }

  const CONTROLS = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[contenteditable=""],[contenteditable="true"],'
    + [...INTERACTIVE_ROLES].map(r => `[role=${r}]`).join(',');
  const focusable = el => el.hasAttribute('tabindex') && el.tabIndex >= 0 && el.tagName !== 'BODY' && el.tagName !== 'HTML';
  const insideControl = el => {
    for (let a = parentOf(el); a; a = parentOf(a)) if (a.matches(CONTROLS)) return true;
    return false;
  };
  // Where a pointer cursor starts: the element a page made clickable without giving it a role
  function startsPointer(el) {
    if (getComputedStyle(el).cursor !== 'pointer') return false;
    const parent = parentOf(el);
    return !parent || getComputedStyle(parent).cursor !== 'pointer';
  }

  // The one classification read_page and find share. What the element is as a control, or null for
  // anything else, a container that merely takes focus included: its contents are read instead.
  function controlRole(el) {
    if (el.tagName === 'LABEL') {
      const field = fieldOf(el);
      return field === el ? null : roleOf(field);
    }
    const role = roleOf(el);
    if (isInteractive(el, role)) return role;
    if (el.tagName === 'VIDEO' || el.tagName === 'AUDIO') return el.tagName.toLowerCase();
    if (role === 'heading' || role === 'img' || role === 'iframe') {
      if (role !== 'img' || !startsPointer(el) || insideControl(el)) return null;
    }
    const marked = el.hasAttribute('onclick') || focusable(el) || el.getAttribute('draggable') === 'true';
    if (!marked && !startsPointer(el)) return null;
    if (el.tagName !== 'svg' && el.closest('label')?.control) return null;
    if (insideControl(el)) return null;
    const words = (el.innerText || '').trim().length;
    // One thing to press has few words and no controls of its own
    if (el.querySelector(CONTROLS) || words > 200) return el.hasAttribute('onclick') && words <= 200 ? 'clickable' : null;
    if (!marked && !words && !el.querySelector('svg,img') && el.tagName !== 'svg' && el.tagName !== 'IMG') {
      const r = el.getBoundingClientRect();
      if (r.width > 200 || r.height > 200) return null; // an empty overlay, not a control
    }
    return 'clickable';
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
    // What someone typed into an editor is its value, never its name
    const isField = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.tagName === 'VIDEO' || el.tagName === 'AUDIO' || (el.isContentEditable && roleOf(el) === 'textbox');
    if (!isField) {
      const text = clean(el.innerText || el.textContent);
      if (text) return text;
      const img = el.querySelector('img[alt]');
      if (img && img.alt) return clean(img.alt);
      const svgTitle = el.querySelector('svg title');
      if (svgTitle) return clean(svgTitle.textContent);
      // A picture button often carries its words on the picture
      const inner = el.querySelector('[aria-label],[title]');
      if (inner && !el.title) return clean(inner.getAttribute('aria-label') || inner.title);
    }
    return clean(el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('aria-placeholder') || el.getAttribute('data-placeholder') || el.getAttribute('data-tooltip') || el.getAttribute('name') || '');
  }

  // The words beside a control that has no name of its own, such as the row a bare checkbox sits in
  function nearText(el) {
    for (let a = parentOf(el), i = 0; a && a !== document.body && i < 4; a = parentOf(a), i++) {
      if (a.querySelectorAll(CONTROLS).length > 3) return '';
      // Only words of its own surroundings: those of another control name that one
      let text = '';
      const walker = document.createTreeWalker(a, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n && text.length < 200; n = walker.nextNode()) {
        const host = n.parentElement;
        if (n.data.trim() && !SKIP_TAGS.has(host.tagName) && !el.contains(host) && !host.closest(CONTROLS) && visible(host)) text += ` ${n.data}`;
      }
      if (text.trim()) return clean(text, 80);
    }
    return '';
  }

  // A field that holds or once held a password. Its value never leaves the page, even
  // after a show-password toggle turns it into a text field.
  const PASSWORD_AUTOCOMPLETE = /(^|\s)(current-password|new-password)(\s|$)/i;
  const SECRET_AUTOCOMPLETE = /(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc)(\s|$)/i;
  const SECRET_NAME = /pass.?(word|wd|code|phrase)|\bpass\b|pwd|\bpin\b|pin.?code|otp|\b[mt]fa\b|cvc|csc|cvv|(security|verification|confirmation|authenticat(or|ion)|login|sign.?in|one.?time|access|recovery|backup|2fa|sms).?code|\bcode (we|you|from|sent)\b|\bone.?time\b|(\d|six|four|eight).?digit/i;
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
  // A code asked for in single boxes, four or more of them side by side
  const single = el => el.tagName === 'INPUT' && el.maxLength === 1 && !['checkbox', 'radio', 'hidden'].includes(el.type);
  function codeBoxes(el) {
    if (!single(el)) return null;
    for (let a = parentOf(el), i = 0; a && i < 4 && a !== document.body; a = parentOf(a), i++) {
      const fields = [...a.querySelectorAll('input:not([type=hidden]),textarea,select')];
      if (fields.length >= 4) return fields.every(single) ? fields : null;
    }
    return null;
  }
  // Any field whose value stays in the page: passwords, one-time codes, card numbers.
  function isSecret(el) {
    if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return false;
    if (secretFields.has(el) || isPassword(el) || codeBoxes(el)) return true;
    const called = [el.name, el.id, el.getAttribute('aria-label'), el.placeholder, ...[...(el.labels || [])].map(l => l.textContent)].filter(Boolean).join(' ');
    if (SECRET_AUTOCOMPLETE.test(el.getAttribute('autocomplete') || '') || SECRET_NAME.test(called)) {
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

  const clock = t => (Number.isFinite(t) ? `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}` : '?');

  function stateOf(el, role) {
    const parts = [];
    el = fieldOf(el);
    if (el.tagName === 'VIDEO' || el.tagName === 'AUDIO') {
      parts.push(el.ended ? 'ended' : el.paused ? 'paused' : 'playing', `at ${clock(el.currentTime)} of ${clock(el.duration)}`);
      if (el.muted) parts.push('muted');
      return parts;
    }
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
      const text = clean(editorText(el), 60);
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
    if (el.ownerDocument.activeElement === el || (role === 'textbox' && el.isContentEditable && holdsFocus(el))) parts.push('focused');
    if (el.tagName === 'A' && el.hasAttribute('download')) parts.push('download');
    if (role === 'link' && el.href && !el.href.startsWith('javascript:')) parts.push(`to ${clean(el.href, 80)}`);
    return parts;
  }

  // ---------- refs ----------

  // The words of the row, list item or card an element sits in. A list that recycles its rows
  // keeps the element and changes these, and then the element belongs to something else.
  function rowOf(el) {
    const box = el.closest('tr,li,article,[role=row],[role=listitem],[role=article],[role=option],[role=treeitem]');
    return box && box !== el ? clean(box.innerText, 200) : '';
  }
  // Whether two readings are of one row. Only a passing time may differ. Any other change may be another row in its
  // place, and then the answer names the new reference, so nothing is lost.
  const PASSING = /\b\d{1,2}:\d{2}(:\d{2})?( ?[ap]m)?\b|\b(\d+|an?) ?(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)( ago)?\b|\bjust now\b/gi;
  const rowWords = t => t.replace(PASSING, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  const sameRow = (a, b) => a === b || rowWords(a) === rowWords(b);

  function fingerprint(el, role, name) {
    return {
      tag: el.tagName, type: (el.type || '').toLowerCase(), secret: isSecret(fieldOf(el)), role, name, row: rowOf(el), id: el.id || null,
      testid: el.getAttribute('data-testid') || el.getAttribute('data-test-id') || null,
      nameAttr: el.getAttribute('name') || null,
    };
  }

  // The very same element stays itself when only its name changes, for a list or player whose name can hold what was
  // chosen in it, and for a field whose name was its placeholder. What it is for has to stay the same.
  const NAME_HOLDS_VALUE = new Set(['combobox', 'listbox', 'slider', 'spinbutton', 'video', 'audio', 'date input', 'time input', 'color input', 'file input']);
  const sameKind = (a, b) => a.tag === b.tag && a.role === b.role && a.secret === b.secret && (a.type === b.type || a.secret) && sameRow(a.row, b.row);
  const sameName = (a, b) => a.name === b.name || (a.id === b.id && a.nameAttr === b.nameAttr && (NAME_HOLDS_VALUE.has(a.role) || (a.role === 'textbox' && (!a.name || !b.name))));
  const sameThing = (a, b) => sameKind(a, b) && sameName(a, b);
  const nowIs = el => { const role = controlRole(el) || roleOf(el); return { role, name: nameOf(el) }; };

  function refFor(el, role, name) {
    const fp = fingerprint(el, role, name);
    let ref = refOf.get(el);
    if (ref && refs.has(ref)) {
      const entry = refs.get(ref);
      // A framework that reuses a node for a different control or row gets a new ref, and the
      // old one stops working rather than pointing at the new control.
      if (sameThing(entry.fp, fp)) {
        entry.fp = fp;
        return ref;
      }
      entry.retired = true;
    }
    ref = `${framePrefix}e${nextRef++}`;
    refOf.set(el, ref);
    refs.set(ref, { el: new WeakRef(el), fp });
    return ref;
  }

  function* allElements(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.currentNode;
    while (node) {
      if (node.nodeType === 1) {
        yield node;
        const shadow = shadowOf(node);
        if (shadow) yield* allElements(shadow);
      }
      node = walker.nextNode();
    }
  }

  // Finds the element again after the page re-rendered it. Another element is only taken for it when everything
  // about it is the same and no second one fits. One with no name, id or row to know it by is never replaced.
  function reresolve(fp) {
    if (!fp.name && !fp.id && !fp.testid && !fp.nameAttr) return null;
    const matches = [];
    for (const el of allElements(document.documentElement)) {
      if (el.tagName !== fp.tag) continue;
      const { role, name } = nowIs(el);
      const now = fingerprint(el, role, name);
      if (!sameKind(fp, now) || now.name !== fp.name || now.id !== fp.id || now.testid !== fp.testid || now.nameAttr !== fp.nameAttr || !visible(el)) continue;
      matches.push(el);
      if (matches.length > 1) break;
    }
    return matches.length === 1 ? matches[0] : null;
  }

  const label = (role, name) => `${role || 'element'}${name ? ` "${name}"` : ''}`;
  function resolve(ref) {
    const entry = refs.get(ref);
    if (!entry) throw new Fail('ELEMENT_NOT_FOUND', `${ref} is not on this page.`);
    const was = `${ref} was ${label(entry.fp.role, entry.fp.name)}${entry.fp.row ? ` in "${clean(entry.fp.row, 60)}"` : ''}`;
    let el = entry.el.deref();
    if (!entry.retired && el && el.isConnected) {
      const { role, name } = nowIs(el);
      const fp = fingerprint(el, role, name);
      if (sameThing(entry.fp, fp)) { entry.fp = fp; return el; }
      entry.retired = true;
      const fresh = refFor(el, role, name);
      throw new Fail('ELEMENT_STALE', `${was}. The page now uses that spot for [${fresh}] ${label(role, name)}${fp.row ? ` in "${clean(fp.row, 60)}"` : ''}. Use the new reference if that is what you want.`);
    }
    if (!entry.retired) {
      el = reresolve(entry.fp);
      if (el) {
        entry.el = new WeakRef(el);
        refOf.set(el, ref);
        return el;
      }
    }
    throw new Fail('ELEMENT_STALE', `${was} and is no longer on the page.`);
  }

  // ---------- visibility ----------

  // Fully transparent only because its fade has just begun, or stands still while the page is out of sight
  function fadingIn(el) {
    let fades = false;
    for (let a = el; a; a = parentOf(a)) {
      if (getComputedStyle(a).opacity !== '0') continue;
      if (!a.getAnimations().some(x => x.playState === 'running' && x.effect?.getKeyframes().some(k => Number(k.opacity) > 0))) return false;
      fades = true;
    }
    return fades;
  }

  function visible(el) {
    if (!el.isConnected) return false;
    // A styled checkbox, radio or file button often lies fully transparent over its picture
    const overlay = el.tagName === 'INPUT' && ['checkbox', 'radio', 'file', 'range'].includes(el.type);
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkOpacity: !overlay, checkVisibilityCSS: true })) {
      // An element with display: contents has no box and is seen through what it lies in
      const style = getComputedStyle(el);
      if (style.display === 'contents' && style.visibility === 'visible' && parentOf(el)) return visible(parentOf(el));
      if (!el.checkVisibility({ checkVisibilityCSS: true }) || !fadingIn(el)) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  }

  // ---------- reading ----------

  function snapshot({ mode = 'snapshot', scope, maxChars = 20000 } = {}) {
    if (document.contentType === 'application/pdf') throw new Fail('PAGE_NOT_SCRIPTABLE', 'This tab shows a PDF. Save it with download and this address, then read the file.');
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

    // words is false inside a control whose name already gave its text: only the controls in it follow
    const walk = (node, words = true) => {
      if (truncated) return;
      if (node.nodeType === 3) {
        // A closed menu or a panel that is still transparent keeps its words to itself, as find does
        if (words && node.data.trim() ? isVis(node.parentElement || node.getRootNode().host) : words) line += node.data;
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      const svg = el.tagName === 'svg';
      if (SKIP_TAGS.has(el.tagName.toUpperCase()) && !svg) return;
      const seen = isVis(el);
      // A hidden parent can still hold a visible descendant (visibility: visible).
      if (!seen && getComputedStyle(el).display === 'none') return;
      // The words in a drawing
      if (svg) { const said = [...el.querySelectorAll('text')].filter(isVis).map(t => t.textContent).join(' '); if (words && said.trim()) line += ` ${said} `; }
      if (mode === 'text') {
        if (svg) return;
      } else if (el.tagName === 'LABEL' && el.control && isVis(el.control)) {
        // A label's words already name its field in the field's own line, but a link in it is its own control
        for (const inner of el.querySelectorAll(CONTROLS)) if (!el.contains(el.control) || inner === el.control || !inner.contains(el.control)) walk(inner);
        return;
      }
      const block = BLOCK_TAGS.has(el.tagName);
      const display = getComputedStyle(el).display;
      // Whatever stands on a line or in a place of its own is apart from the words beside it
      const own = !block && /^(block|flex|grid|flow-root|list-item|table)/.test(display);
      if (block) flush(); else if (own) line += ' ';
      const role = mode === 'snapshot' && seen ? controlRole(el) || roleOf(el) : null;
      if (role === 'heading') {
        const level = Number(el.getAttribute('aria-level')) || Number(el.tagName.slice(1)) || 2;
        emit(`${'#'.repeat(Math.min(level, 6))} ${clean(el.innerText, 1000) || nameOf(el)}`);
        for (const inner of el.querySelectorAll(CONTROLS)) if (!inner.parentElement.closest(CONTROLS)) walk(inner);
        return;
      }
      if (role === 'iframe') {
        const name = nameOf(el);
        emit(`[frame${name ? ` "${name}"` : ''}] (its contents follow the page, under its own heading)`);
        return;
      }
      const control = role && controlRole(el);
      if (role === 'img' && !control) {
        const name = nameOf(el);
        if (name && words) line += ` [image "${name}"] `;
        return;
      }
      if (svg && !control) return;
      if (control) {
        const name = nameOf(el);
        const ref = refFor(el, control, name);
        refCount++;
        const state = stateOf(el, control);
        const near = name ? '' : nearText(el);
        emit(`[${ref}] ${control}${name ? ` "${name}"` : near ? ` with no name, by "${near}"` : ''}${state.length ? ` (${state.join(', ')})` : ''}`);
        if (el.tagName === 'SELECT') {
          const opts = [...el.options].slice(0, 30).map(o => clean(o.text, 40));
          if (opts.length) emit(`  options: ${opts.map(o => `"${o}"`).join(', ')}${el.options.length > 30 ? `, and ${el.options.length - 30} more` : ''}`);
        }
        if (svg || el.tagName === 'SELECT' || el.isContentEditable || el.tagName === 'VIDEO' || el.tagName === 'AUDIO') return;
        // The text of a small control is its name. A big one (a card, a row) is read on in full, and
        // controls inside any control get lines of their own.
        const whole = ['listbox', 'combobox', 'tablist', 'menu', 'tree', 'grid'].includes(control) || (el.innerText || '').trim().length > 100;
        if (!whole && !el.querySelector(CONTROLS) && !shadowOf(el)) return;
        words = whole;
      }
      const shadow = shadowOf(el);
      if (shadow) {
        watchFlips(shadow);
        for (const child of shadow.childNodes) walk(child, words);
      }
      if (el.tagName === 'SLOT' && el.assignedNodes().length) for (const child of el.assignedNodes()) walk(child, words);
      else if (!shadow || !shadow.querySelector('slot')) {
        // Side by side in a row or a grid, words stand apart without a space in the page
        const apart = el.children.length > 1 && /flex|grid/.test(display);
        for (const child of el.childNodes) { walk(child, words); if (apart) line += ' '; }
      }
      if (block) flush(); else if (own) line += ' ';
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

  // Everything a person could call the element by
  const ATTRS = ['aria-label', 'title', 'placeholder', 'aria-placeholder', 'data-placeholder', 'alt', 'name', 'data-tooltip', 'aria-description'];
  // Words that say what kind of thing is meant, so "Send button" finds a control named Send
  const FIELDS = ['textbox', 'searchbox', 'combobox', 'listbox', 'spinbutton', 'slider', 'date input', 'time input', 'color input', 'file input'];
  const KINDS_OF = { image: null, picture: ['image'], button: ['button', 'clickable', 'menuitem', 'tab', 'link'], btn: ['button', 'clickable'], icon: null, link: ['link'], field: FIELDS, input: FIELDS, box: [...FIELDS, 'checkbox', 'clickable'], searchbox: ['searchbox', 'combobox', 'textbox'], textbox: ['textbox', 'searchbox', 'combobox'], checkbox: ['checkbox', 'switch', 'menuitemcheckbox', 'clickable'], dropdown: ['combobox', 'listbox', 'button'], tab: ['tab', 'link', 'button'], menu: null, the: null, a: null };

  // A picture with a name that lies in no control, which a page can still have a menu open over
  function isLonePicture(el) {
    if ((el.tagName !== 'IMG' && el.getAttribute('role') !== 'img') || !nameOf(el)) return false;
    for (let a = parentOf(el); a && a !== document.body; a = parentOf(a)) if (controlRole(a)) return false;
    return true;
  }

  function find({ query, max = 20 }) {
    const q = clean(query, 300).toLowerCase();
    if (!q) throw new Fail('INVALID_ARGUMENT', 'find needs a query.');
    const quoted = q.match(/^(\w[\w ]*?)?\s*["\u201c](.*)["\u201d]$/);
    const wanted = quoted ? quoted[2] : q;
    const all = wanted.split(/\s+/);
    const isKind = w => Object.hasOwn(KINDS_OF, w) || INTERACTIVE_ROLES.has(w);
    const kinds = quoted ? (quoted[1] ? [quoted[1]] : []) : all.filter(isKind);
    const words = quoted ? all : all.filter(w => !isKind(w));
    const kindFits = role => kinds.every(k => k === role || (Object.hasOwn(KINDS_OF, k) && (!KINDS_OF[k] || KINDS_OF[k].includes(role))));
    const phrase = words.join(' ');
    const found = [];
    for (const el of allElements(document.documentElement)) {
      const role = controlRole(el) || (roleOf(el) === 'heading' ? 'heading' : isLonePicture(el) ? 'image' : null);
      if (!role || !visible(el)) continue;
      const name = nameOf(el);
      const low = name.toLowerCase();
      const field = fieldOf(el);
      const secret = isSecret(field);
      const extra = [...ATTRS.map(a => el.getAttribute(a)), ...(role === 'heading' ? [] : [field.value && !secret && typeof field.value === 'string' ? field.value.slice(0, 200) : '']), name ? '' : nearText(el)].filter(Boolean).join(' ').toLowerCase();
      const hay = `${low} ${extra} ${(el.innerText || '').slice(0, 400).toLowerCase()}`;
      // Best first: the exact name, a name that begins with the words, one that holds them, then the words anywhere
      let rank = 0;
      if (low === wanted) rank = 6;
      else if (phrase && low === phrase) rank = 5;
      else if (low.startsWith(wanted) || (phrase && low.startsWith(phrase))) rank = 4;
      else if (low.includes(wanted) || (phrase && low.includes(phrase))) rank = 3;
      else if (hay.includes(wanted)) rank = 2;
      else if (words.length && words.every(w => hay.includes(w))) rank = 1;
      else if (!words.length && kinds.length && kindFits(role)) rank = 1;
      if (!rank || (quoted && quoted[1] && !kindFits(role))) continue;
      if (kinds.length && !kindFits(role)) rank = Math.max(rank - 2, 0.5);
      found.push({ el, role, name, rank });
    }
    found.sort((a, b) => b.rank - a.rank);
    // Loose matches only when nothing holds the words together
    const close = found.filter(f => f.rank >= 2);
    const matches = (close.length ? close : found).slice(0, max).map(({ el, role, name }) => ({
      ref: refFor(el, role === 'image' ? roleOf(el) : role, name), role, name: name || (nearText(el) ? `with no name, by "${nearText(el)}"` : ''), state: stateOf(el, role),
    }));
    // Words on the page too, such as a message the page showed: each match names the
    // control it sits in, when there is one, and the line it reads.
    if (!(quoted && quoted[1]) && matches.length < max && document.body) {
      const seen = new Set(matches.map(m => m.ref));
      const texts = new Set();
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n && matches.length < max; n = walker.nextNode()) {
        const host = n.parentElement;
        if (!host || SKIP_TAGS.has(host.tagName)) continue;
        if (!n.data.toLowerCase().includes(wanted)) continue;
        if (!visible(host)) continue;
        let ctl = null;
        for (let a = host; a && a !== document.body; a = parentOf(a)) if (controlRole(a)) { ctl = a; break; }
        if (ctl) {
          const role = controlRole(ctl);
          const ref = refFor(ctl, role, nameOf(ctl));
          if (seen.has(ref)) continue;
          seen.add(ref);
          matches.push({ ref, role, name: nameOf(ctl), state: stateOf(ctl, role) });
        } else {
          const block = host.closest('p,li,td,th,h1,h2,h3,h4,h5,h6,pre,blockquote,dd,dt,figcaption,label,div') || host;
          const text = clean(block.innerText, 160);
          if (texts.has(text)) continue;
          texts.add(text);
          // Plain words can be what a page lets one press or drag, so they get a reference too
          matches.push({ ref: refFor(host, roleOf(host), nameOf(host)), role: 'text', name: text });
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
  const flushMutations = () => { mutations += observer.takeRecords().length; };
  observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });

  const openDialogs = () => {
    const out = [];
    for (const el of document.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]')) if (visible(el) && !el.parentElement?.closest('[role=dialog],[role=alertdialog],dialog')) out.push(clean(el.getAttribute('aria-label') || nameOf(el.querySelector('h1,h2,h3,[role=heading]') || el), 60));
    return out;
  };

  // Tells this document from the next one at the same address. crypto.randomUUID is missing on a plain http page
  const DOC = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(36)).join('-');
  function pageState() {
    return {
      doc: DOC,
      url: location.href,
      title: document.title,
      mutations,
      active: describe(caretPart() ?? deepActive()),
      textLength: (document.body && document.body.innerText.length) || 0,
    };
  }

  // The element the last action was on, and how it stood just before
  let subject = null;
  function noteSubject(el) {
    const role = el && (controlRole(el) || roleOf(el));
    subject = el ? { el, ref: refOf.get(el), what: label(role, nameOf(el)), role, state: stateOf(el, role).filter(p => p !== 'focused'), dialogs: openDialogs() } : { dialogs: openDialogs() };
  }

  // Plain lines about what is different now: the element itself, dialogs, words that went away
  function changesNow() {
    const out = [];
    if (!subject) return out;
    const { el, ref, what, role, state, dialogs, caret } = subject;
    if (el) {
      const tag = `${ref ? `[${ref}] ` : ''}${what}`;
      if (!el.isConnected || !visible(el)) out.push(`${tag} is gone from the page`);
      else {
        const now = stateOf(el, role).filter(p => p !== 'focused');
        const fresh = now.filter(p => !state.includes(p) && !p.startsWith('at '));
        const gone = state.filter(p => !now.includes(p) && ['disabled', 'selected', 'pressed'].includes(p));
        const name = nameOf(el);
        if (name && label(role, name) !== what && !NAME_HOLDS_VALUE.has(role)) out.push(`${tag} now reads "${name}"`);
        if (fresh.length) out.push(`${tag} is now ${fresh.join(', ')}`);
        else if (gone.length) out.push(`${tag} is no longer ${gone.join(', ')}`);
      }
    }
    // Enter in a page of blocks can make an empty one, which shows no new words
    const part = caret !== undefined && caretPart();
    if (part && part !== caret) out.push(`The caret is now in ${refOf.has(part) ? '' : 'another field, '}${describe(part)}`);
    const open = openDialogs();
    for (const d of open) if (!dialogs.includes(d)) out.push(`${d ? `Dialog "${d}"` : 'A dialog'} opened`);
    for (const d of dialogs) if (!open.includes(d)) out.push(`${d ? `Dialog "${d}"` : 'A dialog'} closed`);
    return out;
  }

  function describe(el) {
    if (!el || ((el === document.body || el === document.documentElement) && !el.isContentEditable)) return null;
    const role = controlRole(el) || roleOf(el) || el.tagName.toLowerCase();
    const ref = refOf.get(el);
    return `${ref ? `[${ref}] ` : ''}${label(role, nameOf(el))}`;
  }

  // A page that writes itself anew takes every listener off, so each step puts them back. Where they are, that changes nothing.
  const listeners = [];
  const on = (target, type, run, capture = false) => { listeners.push([target, type, run, capture]); target.addEventListener(type, run, capture); };
  const listen = () => { for (const [target, type, run, capture] of listeners) target.addEventListener(type, run, capture); globalThis.__ebuEar?.listen?.(); };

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
  const requests = { open: 0, seen: 0 }; // what the page asked of its site since the action began
  const MAX_CAPTURE_BYTES = 512 * 1024 * 1024;
  const KINDS = new Set(['download', 'download-pending', 'download-error', 'file-picker', 'popup-blocked', 'popup-opened', 'dialog', 'media', 'copied', 'request']);
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : null);

  on(window, 'message', ev => {
    if (ev.source !== window || !ev.data || ev.data.__ebuHook !== true) return;
    const d = ev.data;
    if (!armNonce || d.nonce !== armNonce || !KINDS.has(d.kind)) return;
    // A save the page began while armed may finish later, so its bytes are taken for
    // up to 45 s after arming. Everything else must arrive while armed.
    const late = d.kind === 'request' || (d.kind === 'download' || d.kind === 'download-error') && savesBegun > 0 && Date.now() - armedAt < 45000;
    if (Date.now() > armUntil && !late) return;
    if (d.kind === 'download-pending') savesBegun++;
    if (d.kind === 'download' || d.kind === 'download-error') savesBegun = Math.max(0, savesBegun - 1);
    if (d.kind === 'request') { if (d.done) requests.open = Math.max(0, requests.open - 1); else { requests.open++; requests.seen++; } return; }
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
    } else if (d.kind === 'copied') {
      pageEvents.push({ kind: 'copied', text: str(d.text, 20000) || '' });
    } else if (d.kind === 'media') {
      if (!pageEvents.some(e => e.kind === 'media')) pageEvents.push({ kind: 'media', muted: !!d.muted });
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
      if (!linesBefore.has(l) && !holdsTyped(l)) out.push(clean(l, 160));
      if (out.length >= 6) break;
    }
    return out;
  }
  function goneLines() {
    if (!linesBefore) return [];
    const now = pageLines();
    const out = [];
    for (const l of linesBefore) if (!now.has(l) && !holdsTyped(l)) out.push(clean(l, 80));
    return out;
  }
  // The lines go to the worker too, since a form that posts to its own address leaves a new document behind
  const keptLines = () => [...linesBefore].slice(0, 1000).map(l => l.slice(0, 200));
  // A password or code an agent typed stays out of every result, wherever the page shows it
  const typedSecrets = new Set();
  const holdsTyped = l => { for (const t of typedSecrets) if (t.length > 2 && l.includes(t)) return true; return false; };

  function arm(ms, dialogs, until) {
    linesBefore = pageLines();
    armNonce = Array.from(crypto.getRandomValues(new Uint32Array(2)), n => n.toString(36)).join('');
    armUntil = Date.now() + ms;
    armedAt = Date.now();
    savesBegun = 0;
    Object.assign(requests, { open: 0, seen: 0 });
    pageEvents.length = 0;
    pendingDownloads.length = 0;
    document.dispatchEvent(new CustomEvent('__ebu-arm', { detail: JSON.stringify({ arm: true, ms, nonce: armNonce, dialogs, until }) }));
  }

  // A press of the user's in this page, so what the page opens on it is theirs. A real press of the agent's looks the
  // same here, and the worker knows when one is under way.
  let told = 0, pressOn = null; // the element a real press of the agent's is meant for
  const hear = ev => {
    if (!ev.isTrusted) return;
    const at = ev.composedPath()[0];
    const onTarget = Boolean(pressOn && at instanceof Element && (holds(pressOn, at) || holds(at, pressOn) || at.closest('label')?.control === pressOn));
    if (!onTarget && globalThis.__ebuEar) globalThis.__ebuEar.at = Date.now();
    if (!pressOn && Date.now() - told < 200) return;
    told = Date.now();
    try { chrome.runtime.sendMessage({ ebuTouched: true, onTarget }).catch(() => {}); } catch {} // an older copy of the extension's
  };
  // ear.js hears it before the page can. In a page that was open before the extension came, this hears what the page lets through.
  if (globalThis.__ebuEar) globalThis.__ebuEar.hear = hear;
  else for (const type of ['pointerdown', 'mousedown', 'auxclick', 'keydown']) on(window, type, hear, true);

  let hooksHere = false;
  on(document, '__ebu-hooks-here', () => { hooksHere = true; });
  function hooksPresent() {
    hooksHere = false;
    document.dispatchEvent(new CustomEvent('__ebu-arm', { detail: JSON.stringify({ ping: true }) }));
    return hooksHere;
  }

  function disarm() {
    pressOn = null;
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

  const holds = (el, inner) => { for (let n = inner; n; n = n.parentNode || n.host) if (n === el) return true; return false; };

  function hitAt(el, x, y) {
    const hit = under(x, y);
    if (!hit || holds(el, hit)) return { target: hit || el, x, y };
    // A label for the control, or an element the control lies in, counts as the control.
    if ((hit.tagName === 'LABEL' && hit.control === el) || holds(hit, el)) return { target: holds(hit, el) ? el : hit, x, y };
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

  // Whether a control reads as one that saves a file, which is worth a longer look after its click
  function mayDownload(el, a) {
    const words = `${el.innerText || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${a ? a.getAttribute('href') || '' : ''}`;
    return Boolean((a && a.hasAttribute('download')) || /download|save as|export|generate|create file|print|pdf|csv|zip|backup|\.(?!html?\b|php\b|aspx?\b|jsp\b)[a-z0-9]{1,5}\b/i.test(words));
  }

  const isDisabled = el => { el = fieldOf(el); return Boolean(el.matches(':disabled') || el.closest('[aria-disabled="true"]') || el.closest('[inert]')); };

  const tooLate = () => new Fail('TIMEOUT', 'The page took too long over it.');
  function click(el, { force } = {}, late = () => false) {
    if (isDisabled(el)) throw new Fail('NOT_INTERACTABLE', `${describe(el)} is disabled.`);
    bringIntoView(el);
    // A synthetic click never reaches the buttons Chrome draws inside a player, so it plays or pauses it
    if ((el.tagName === 'VIDEO' || el.tagName === 'AUDIO') && el.controls) {
      if (el.paused) document.dispatchEvent(new CustomEvent('__ebu-play', { detail: markMedia(el) })); else el.pause();
      return { clicked: describe(el) };
    }
    clearHover(el); // the pointer leaves whatever does not hold this element
    const hit = hitTarget(el);
    if (hit.coveredBy && !force) {
      throw new Fail('NOT_INTERACTABLE', `${describe(el)} is covered by ${hit.coveredBy}. Close or scroll past what covers it, or click that instead.`);
    }
    const { target, x, y } = hit;
    for (const t of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) mouse(target, t, x, y);
    if (late()) throw tooLate();
    const down = mouse(target, 'pointerdown', x, y) & mouse(target, 'mousedown', x, y);
    if (down) {
      const focusable = target.closest('a[href],button,input,select,textarea,[tabindex],[contenteditable]') || el;
      focusOn(focusable);
    }
    if (late()) {
      // The press is over for the page, and nothing is clicked by it: the button comes up away from the element
      mouse(target, 'pointercancel', x, y);
      mouse(document.documentElement, 'mouseup', x, y);
      throw tooLate();
    }
    mouse(target, 'pointerup', x, y);
    mouse(target, 'mouseup', x, y);
    if (late()) throw tooLate();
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
    if (mayDownload(el, a)) out.mayDownload = true;
    return out;
  }

  const nativeSetter = (proto, prop) => Object.getOwnPropertyDescriptor(proto, prop).set;

  function setNativeValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    nativeSetter(proto, 'value').call(el, value);
  }

  let mediaMarks = 0;
  const markMedia = el => { const id = `m${++mediaMarks}`; el.setAttribute('data-ebu-media', id); return id; };

  // Lets the page's own work run between two steps. A message is not held back in a background tab, a timer is.
  const tick = () => new Promise(done => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); done(); };
    port2.postMessage(0);
  });

  // Focuses an element. Chrome sends a page no focus events while its tab is in the background, and an editor
  // that waits for them would never know it was entered, so they are sent here.
  function focusOn(el) {
    const part = !isField(el) && partOf(el);
    if (part) {
      if (holdsFocus(part)) return;
      focusOn(editorOf(part));
      tellFocus();
      const s = getSelection();
      s.selectAllChildren(part);
      s.collapseToEnd();
      return;
    }
    const old = deepActive();
    try { el.focus({ preventScroll: true }); } catch {}
    const now = deepActive();
    if (document.hasFocus() || now === old || !now) return;
    if (old && old !== document.body) { old.dispatchEvent(new FocusEvent('blur', { composed: true, relatedTarget: now })); old.dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true, relatedTarget: now })); }
    now.dispatchEvent(new FocusEvent('focus', { composed: true, relatedTarget: old }));
    now.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true, relatedTarget: old }));
  }

  // Chrome moves the focus along with a selection too, and a page in the background hears nothing of that. An editor that
  // never heard of its focus takes text and does nothing on Enter, so it is told before it gets any. True when it was.
  let toldFocus = null, windowLeft = false;
  listeners.push([window, 'focusin', ev => { toldFocus = ev.composedPath()[0]; windowLeft = false; }, true], [window, 'focusout', () => { toldFocus = null; }, true],
    [window, 'blur', ev => { if (ev.target === window) windowLeft = true; }, true], [window, 'focus', ev => { if (ev.target === window) windowLeft = false; }, true]);
  function tellFocus() {
    const now = deepActive();
    if (!now || (now === toldFocus && !windowLeft) || !now.isContentEditable || isField(now) || document.hasFocus()) return false;
    now.dispatchEvent(new FocusEvent('focus', { composed: true }));
    now.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true }));
    toldFocus = now;
    windowLeft = false;
    document.dispatchEvent(new Event('selectionchange'));
    return true;
  }

  // A page takes in where the caret is a moment after it moved
  const takenIn = async () => { for (const end = performance.now() + 60; performance.now() < end;) await tick(); };

  // And told again a moment after the step, or a chat would go on believing that somebody is there
  function leaveFocus(atOnce) {
    if (!toldFocus?.isContentEditable || document.hasFocus()) return;
    toldFocus.dispatchEvent(new CustomEvent('__ebu-arm', { bubbles: true, composed: true, detail: JSON.stringify({ leave: true, atOnce, window: !windowLeft }) }));
  }

  // After an edit an editor redraws in steps of its own. The next edit waits for that, or it would land in
  // nodes the editor is about to replace.
  async function redrawn() {
    let last = -1;
    for (let i = 0, quiet = 0; i < 40 && quiet < 3; i++) {
      await tick();
      flushMutations();
      quiet = mutations === last ? quiet + 1 : 0;
      last = mutations;
    }
  }

  // The focused element, through shadow roots
  function deepActive() {
    let a = document.activeElement;
    while (a) { const inner = shadowOf(a)?.activeElement; if (!inner) break; a = inner; }
    return a;
  }

  const NOT_TYPED = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image']);
  const PICKED = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'range', 'color']);
  const LOOKS_LIKE = { date: '2027-02-03', time: '14:30', 'datetime-local': '2027-02-03T14:30', month: '2027-02', week: '2027-W05', color: '#3366ff', range: '7' };
  const isField = el => el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !NOT_TYPED.has((el.type || '').toLowerCase()));
  // Some editors are one editable group with editable parts in it, such as a title and the lines below. Only the group can
  // have the focus, and the selection says which part is meant. What is typed, replaced and compared is the part alone.
  const partOf = el => {
    for (let a = el; a && a.isContentEditable; a = parentOf(a)) {
      if (['true', 'plaintext-only', ''].includes(a.getAttribute('contenteditable')) || ['textbox', 'searchbox', 'combobox'].includes(a.getAttribute('role'))) return parentOf(a)?.isContentEditable ? a : null;
    }
    return null;
  };
  const partsOf = group => [...allElements(group)].filter(n => n !== group && partOf(n) === n && editorOf(n) === group);
  const editorOf = el => { let top = null; for (let a = el; a && a.isContentEditable; a = parentOf(a)) top = a; return top; };

  function selectAllIn(el) {
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      try { el.select(); } catch {}
      return;
    }
    getSelection().selectAllChildren(el);
  }

  // An editor's text as one line per block or line break. innerText adds blank lines for margins and hides
  // the difference between an empty line and none, so it cannot say whether the text is exact. With points, it
  // also says where in that text each { node, offset } lies.
  const JUNK = /[\u200b\u2060\ufeff]/g;
  function editorText(root, points = []) {
    const out = [''];
    let open = false, need = false;
    const mark = (node, offset) => { for (const p of points) if (p.node === node && p.offset === offset) p.at = [need ? out.length : out.length - 1, need ? 0 : out[out.length - 1].length]; };
    const content = () => { if (need) { out.push(''); need = false; } open = true; };
    const block = el => { const d = getComputedStyle(el).display; return d !== 'contents' && !d.startsWith('inline') && d !== 'none'; };
    const walk = el => {
      let index = 0;
      for (const n of el.childNodes) {
        mark(el, index++);
        if (n.nodeType === 3) {
          const keeps = /pre|break-spaces/.test(getComputedStyle(el).whiteSpace);
          const read = (raw, first) => {
            let t = raw.replace(JUNK, '');
            if (!keeps) { t = t.replace(/[ \t\r\n]+/g, ' '); if (first) t = t.replace(/^ /, ''); }
            return t;
          };
          const first = !open || need;
          const t = read(n.data, first);
          const inside = points.filter(p => p.node === n);
          if (!t) { for (const p of inside) mark(n, p.offset); continue; }
          content();
          for (const p of inside) { const before = read(n.data.slice(0, p.offset), first).split('\n'); p.at = [out.length - 1 + before.length - 1, (before.length === 1 ? out[out.length - 1].length : 0) + before[before.length - 1].length]; }
          const parts = t.split('\n');
          out[out.length - 1] += parts[0];
          for (const p of parts.slice(1)) out.push(p);
        } else if (n.nodeType === 1) {
          if (n.matches('[data-slate-placeholder],[aria-hidden=true],style,script,.ql-ui') || getComputedStyle(n).display === 'none') continue;
          if (n.tagName === 'BR') {
            // The last break in a block only holds an empty line open
            let next = n.nextSibling, up = n;
            const empty = x => (x.nodeType === 3 ? !x.data.replace(JUNK, '') : x.nodeType !== 1 || (!x.textContent.replace(JUNK, '') && !x.querySelector('br,img') && x.tagName !== 'BR' && x.tagName !== 'IMG'));
            for (;;) { while (next && empty(next)) next = next.nextSibling; if (next || up.parentNode === root || block(up.parentNode)) break; up = up.parentNode; next = up.nextSibling; }
            content();
            mark(n, 0);
            if (next) out.push('');
          } else if (n.tagName === 'IMG') { content(); out[out.length - 1] += n.alt || ''; }
          else if (block(n)) {
            if (open) need = true;
            const before = out.length, wasOpen = open;
            open = false;
            walk(n);
            if (!open && !n.firstElementChild) { content(); mark(n, 0); }
            if (!open) open = wasOpen && out.length === before;
            if (open) need = true;
          } else walk(n);
        }
      }
      mark(el, index);
    };
    walk(root);
    for (const p of points) if (p.at) p.place = out.slice(0, p.at[0]).reduce((n, l) => n + l.length + 1, 0) + p.at[1];
    return out.join('\n');
  }

  const plain = t => String(t).replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(JUNK, '');
  // An editor may hold a last empty line open or drop it, so one break at the very end makes no difference
  const sameText = (a, b) => a === b || a.replace(/\n$/, '') === b.replace(/\n$/, '');
  const readValue = el => (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? el.value : editorText(el));

  // ---------- typing ----------
  // One at a time per document. The worker drives the steps and does the waiting between them, since a
  // background tab holds back a page's timers.
  let typing = null;
  // Whether a text has to stop where it is: its time is up, a later step came, or the extension this script belongs to is
  // gone. Looked at before every character, since nothing may go in once the agent has its answer.
  const over = t => t.stop || Date.now() >= t.until || !chrome.runtime?.id;
  let typeRuns = 0;
  const halted = () => Boolean(typing?.running && over(typing));

  // The text field or editor a ref means, checked before anything is changed
  function textTarget(el) {
    if (isDisabled(el)) throw new Fail('NOT_INTERACTABLE', `${describe(el)} is disabled.`);
    let target = el;
    if (el.tagName === 'INPUT' && NOT_TYPED.has(el.type)) return null;
    if (!isField(el) && !el.isContentEditable && el.tagName !== 'SELECT') {
      const inside = [];
      for (const n of allElements(el)) if (n !== el && (isField(n) || (n.isContentEditable && !parentOf(n)?.isContentEditable)) && visible(n) && !isDisabled(n)) inside.push(n);
      if (inside.length !== 1) return null;
      target = inside[0];
    }
    if (target.isContentEditable && !isField(target)) {
      target = partOf(target) ?? editorOf(target);
      // The group itself is no field
      const parts = partsOf(target);
      if (parts.length > 1) return null;
      if (parts.length && roleOf(target) !== 'textbox') target = parts[0];
    }
    if (target.readOnly) throw new Fail('NOT_INTERACTABLE', `${describe(target)} is read-only. If it belongs to a code editor, set the text with run_script through the page's own editor object.`);
    return target;
  }

  // The part of the focused group that the selection is in
  function caretPart() {
    const a = deepActive();
    if (!a?.isContentEditable || isField(a)) return null;
    const { anchorNode: from, focusNode: to } = getSelection(), part = from && partOf(from.nodeType === 1 ? from : from.parentElement);
    return part && a.contains(part) && part.contains(to) ? part : null;
  }

  // Which field has focus now: what typing with no ref goes to
  function focusedTarget() {
    const a = deepActive();
    if (!a || a === document.body || a.tagName === 'IFRAME') return null;
    return isField(a) || a.isContentEditable ? textTarget(caretPart() ?? a) : null;
  }

  const holdsFocus = el => {
    const a = deepActive();
    if (!a) return false;
    if (a === el || el.contains(a) || (el.isContentEditable && editorOf(a) === el)) return true;
    const s = getSelection();
    return a.isContentEditable && !isField(el) && partOf(el) === el && a.contains(el) && el.contains(s.anchorNode) && el.contains(s.focusNode);
  };

  // Where in the field's text the selection begins and ends, or null when it cannot be told
  function selectionIn(el) {
    if (isField(el)) { try { return el.selectionStart == null ? null : [el.selectionStart, el.selectionEnd]; } catch { return null; } }
    const s = getSelection();
    if (!s.rangeCount) return null;
    const r = s.getRangeAt(0);
    const from = { node: r.startContainer, offset: r.startOffset }, to = { node: r.endContainer, offset: r.endOffset };
    editorText(el, [from, to]);
    return Number.isFinite(from.place) && Number.isFinite(to.place) ? [Math.min(from.place, to.place), Math.max(from.place, to.place)] : null;
  }

  async function typeStart({ ref, replace }) {
    const given = ref ? resolve(ref) : null;
    const el = given ? textTarget(given) : focusedTarget();
    if (!el) {
      if (!ref) throw new Fail('NOT_INTERACTABLE', 'No text field or editor has focus. Give the ref of the one to type in.');
      // A code editor that draws its own text has a textbox by name only
      if (roleOf(given) === 'textbox') throw new Fail('NOT_INTERACTABLE', `${describe(given)} belongs to an editor that takes no text from outside. Set it with run_script through the page's own editor object, such as monaco.editor.getModels()[0].setValue(text).`);
      throw new Fail('NOT_INTERACTABLE', `${describe(given)} is not a text field, list or checkbox. Click it, or give the ref of the field inside it.`);
    }
    if (isField(el) && PICKED.has(el.type) && !replace) throw new Fail('INVALID_ARGUMENT', `${describe(el)} takes a whole value. Set it with fill.`);
    // Never more than was meant: a ref on something inside an editor is not the whole of it
    if (replace && given && el !== given && el.contains(given) && plain(editorText(el)).trim() !== plain(editorText(given)).trim()) throw new Fail('NOT_INTERACTABLE', `${describe(given)} is only a part of ${describe(el)}, and filling it would replace all of that. Give the ref of the editor itself if that is meant.`);
    bringIntoView(el);
    if (!holdsFocus(el)) {
      focusOn(el);
      if (!holdsFocus(el)) throw new Fail('NOT_INTERACTABLE', `${describe(el)} did not take focus, so nothing was typed.`);
      if (!isField(el) && !replace) { const s = getSelection(); s.selectAllChildren(el); s.collapseToEnd(); }
      if (isField(el) && !replace) { try { el.setSelectionRange(el.value.length, el.value.length); } catch {} }
    }
    tellFocus();
    if (replace) selectAllIn(el);
    // What is selected by its place in the text, since an editor may set the same again with other nodes
    const intended = partOf(el) === el ? { el, where: String(selectionIn(el)), before: readValue(el) } : null;
    // An editor copies the selection into its own model when it hears selectionchange, and can move it then
    await redrawn();
    if (intended && (!inPlace(intended) || readValue(el) !== intended.before)) throw movedAway(el);
    if (!holdsFocus(el)) throw new Fail('NOT_INTERACTABLE', `${describe(el)} lost focus, so nothing was typed.`);
    const secret = isSecret(el);
    if (typing) { typing.stop = true; typing.watch.disconnect(); }
    const t = typing = { run: ++typeRuns, el, replace, secret, before: readValue(el), at: replace ? null : selectionIn(el), claimed: false, outside: 0, boxes: [el] };
    if (intended) Object.assign(t, { group: editorOf(el), parts: partsOf(editorOf(el)).map(p => editorText(p)), index: partsOf(editorOf(el)).indexOf(el), where: intended.where });
    let around = el;
    for (let i = 0; i < 5 && parentOf(around) && parentOf(around) !== document.body; i++) around = parentOf(around);
    t.watch = new MutationObserver(list => { for (const m of list) if (!el.contains(m.target) && m.addedNodes.length) t.outside++; });
    t.watch.observe(around, { subtree: true, childList: true });
    return { run: t.run, kind: isField(el) ? (PICKED.has(el.type) ? 'picked' : 'field') : 'editor', secret, name: describe(el), part: Boolean(t.parts), oneLine: el.matches(ONE_LINE), pasteOnly: Boolean(el.closest('.public-DraftEditor-content')), limit: el.maxLength >= 0 ? el.maxLength : null };
  }

  // The keys of a US keyboard, the one table for typed text and for single keys: each key's code, its number, and what it
  // writes without and with Shift. An editor that goes by the number takes a wrong one for another key, such as 46 for Delete.
  const CHARACTER_KEYS = [
    ...Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', c => [`Key${c}`, c.charCodeAt(0), c.toLowerCase(), c]), ...Array.from(')!@#$%^&*(', (c, i) => [`Digit${i}`, 48 + i, String(i), c]),
    ['Space', 32, ' '], ['Semicolon', 186, ';', ':'], ['Equal', 187, '=', '+'], ['Comma', 188, ',', '<'], ['Minus', 189, '-', '_'], ['Period', 190, '.', '>'], ['Slash', 191, '/', '?'],
    ['Backquote', 192, '`', '~'], ['BracketLeft', 219, '[', '{'], ['Backslash', 220, '\\', '|'], ['BracketRight', 221, ']', '}'], ['Quote', 222, "'", '"'],
  ];
  const NAMED_KEYS = {
    Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Insert: 45, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34,
    Shift: 16, Control: 17, Alt: 18, Meta: 91, ContextMenu: 93, ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, 112 + i])),
  };
  const KEY_ALIASES = {
    esc: 'Escape', return: 'Enter', spacebar: ' ', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown',
    left: 'ArrowLeft', right: 'ArrowRight', pgup: 'PageUp', pgdn: 'PageDown',
  };
  const KEY_NAMES = new Map([...Object.keys(NAMED_KEYS).map(k => [k.toLowerCase(), k]), ...CHARACTER_KEYS.map(([code, , plain]) => [code.toLowerCase(), plain]), ...Object.entries(KEY_ALIASES)]);
  // A character no key writes has the number browsers give to input that is composed, which no editor takes for a key
  function keyOf(key) {
    if (NAMED_KEYS[key]) return { key, code: key, keyCode: NAMED_KEYS[key], shift: false };
    const [code, keyCode, , shifted] = CHARACTER_KEYS.find(k => k[2] === key || k[3] === key) ?? ['', 229];
    return { key, code, keyCode, shift: shifted === key };
  }
  // Sends the events of a key as the keyboard does, with Shift around a character that needs it. act is what the browser
  // does on the key, and runs only when the page lets it. Says whether the page did, and null when the text was stopped.
  function strike(to, { key, code, keyCode }, mods, act, late = halted) {
    const init = { key, code, keyCode, which: keyCode, ...mods }, focused = deepActive() === to;
    const shift = { ...mods, key: 'Shift', code: 'ShiftLeft', keyCode: 16, which: 16 }, held = [...key].length === 1 && mods.shiftKey;
    const own = key === 'Enter' ? 13 : key.length === 1 && !mods.ctrlKey && !mods.metaKey && !mods.altKey ? key.charCodeAt(0) : 0;
    if (typing?.running) typing.begun = true;
    if (held) send(to, KeyboardEvent, 'keydown', shift);
    let lets = send(to, KeyboardEvent, 'keydown', init);
    if (lets && late()) lets = null;
    lets &&= (!own || send(to, KeyboardEvent, 'keypress', { ...init, charCode: own, keyCode: own, which: own }));
    if (lets && late()) lets = null;
    if (lets) act();
    const now = (focused && deepActive()) || to; // the page can have moved on to the next field
    send(now, KeyboardEvent, 'keyup', init);
    if (held) send(now, KeyboardEvent, 'keyup', { ...shift, shiftKey: false });
    return lets;
  }

  const send = (target, Ctor, type, init) => target.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, composed: true, view: window, ...init }));

  // One edit the way the browser makes it: the page hears beforeinput and may do the edit itself. When it lets it
  // through, the browser's own editing makes it, which the page hears as a real input event. The browser edits
  // wherever focus is, so a page that moved focus meanwhile gets no edit at all.
  function edit(target, inputType, data, command) {
    // The last moment to stop. An editor that has heard of a character keeps it, and would add it to the next one
    if (halted()) return 'over';
    if (!holdsFocus(target)) return 'moved';
    if (typing?.running) typing.begun = true;
    const on = isField(target) ? target : deepActive() || target;
    if (!on.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, inputType, data: data ?? null }))) return 'page';
    if (inputType === 'insertText' && !isField(target)) {
      const t = document.createEvent('TextEvent');
      t.initTextEvent('textInput', true, true, window, data);
      if (!on.dispatchEvent(t)) return 'page';
    }
    if (!target.isConnected || !holdsFocus(target) || isDisabled(target) || target.readOnly) return 'moved';
    if (!document.execCommand(command, false, data)) return false;
    if (typing) typing.edited = true;
    return 'browser';
  }

  // A line break in a part of an editable group, made as the browser makes it. Never with the Enter key, which sends in a
  // message box. It is there when the text has one more, the rest of it is the same and the caret stands behind it.
  const lineState = el => { const text = readValue(el), [from, to] = selectionIn(el) ?? [-1, -1]; return { text: from < 0 ? text : text.slice(0, from) + text.slice(to), at: from }; };
  function brokeLine(el, was) {
    const now = lineState(el), breaks = v => v.split('\n').length;
    return breaks(now.text) > breaks(was.text) && now.at > was.at && now.text.replace(/\n/g, '') === was.text.replace(/\n/g, '');
  }
  async function breakLine(el, was) {
    if (['moved', 'over'].includes(edit(el, 'insertLineBreak', null, 'insertLineBreak'))) return false;
    await redrawn();
    for (const end = performance.now() + 400; !brokeLine(el, was) && performance.now() < end;) await tick();
    return brokeLine(el, was);
  }
  const ONE_LINE = 'h1,h2,h3,h4,h5,h6,[role=heading],[aria-multiline=false]';

  // Whether the selection in a part is still the one the text is meant for. The page's own code can have moved it.
  function inPlace(t) {
    const { anchorNode, focusNode } = getSelection();
    return t.el.isConnected && holdsFocus(t.el) && t.el.contains(anchorNode) && t.el.contains(focusNode) && String(selectionIn(t.el)) === t.where;
  }
  const movedAway = el => new Fail('NOT_INTERACTABLE', `The page moved the caret away from ${describe(el)}, so nothing was typed.`);

  // Says how much of the text went in when it was stopped, and what the field holds then
  async function typeInsert({ text, how, until, run }) {
    const t = typing;
    if (!t || t.run !== run) return { part: 0 };
    Object.assign(t, { until, running: true, part: null, begun: false });
    try {
      if (over(t)) return { part: 0 };
      await insert(t, { text, how });
      if (t.part === null) return {};
      await redrawn();
      return { part: t.part, begun: t.begun, value: t.secret || !t.el.isConnected ? null : plain(readValue(t.el)) };
    } finally { t.running = false; }
  }
  async function insert(t, { text, how }) {
    if (!t.el.isConnected || !holdsFocus(t.el)) throw new Fail('ELEMENT_STALE', 'The field was replaced or lost focus before the text went in, so nothing was typed.');
    const { el } = t;
    if (t.secret) typedSecrets.add(text);
    if (how === 'set') {
      if (el.maxLength >= 0 && text.length > el.maxLength) return {};
      if (PICKED.has(el.type) && text !== '') {
        const probe = Object.assign(document.createElement('input'), { type: el.type });
        const none = probe.value;
        probe.value = text;
        if (probe.value === none && text.toLowerCase() !== none) throw new Fail('INVALID_ARGUMENT', `${describe(el)} takes a value like ${LOOKS_LIKE[el.type]}, not "${clean(text, 40)}". It is unchanged.`);
      }
      setNativeValue(el, text);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText', data: text }));
      changed(el);
      return {};
    }
    if (text === '') {
      if (t.before) { const did = edit(el, 'deleteContentBackward', null, 'delete'); t.claimed = did === 'page'; t.lostFocus = did === 'moved'; }
      await redrawn();
      changed(el);
      return {};
    }
    if (how === 'paste') {
      if (t.parts) {
        await takenIn();
        if (!inPlace(t) || readValue(el) !== t.before) throw movedAway(el);
        t.pasted = true;
      }
      if (over(t)) { t.part = 0; return {}; }
      const data = new DataTransfer();
      data.setData('text/plain', text);
      // ProseMirror makes one break of several in plain text. It keeps them as paragraphs, and their spaces only
      // when they carry the mark of its own clipboard
      if (el.closest('.ProseMirror') && /\n\s*\n/.test(text)) {
        const safe = l => l.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        data.setData('text/html', text.split('\n').map((l, i) => `<p${i ? '' : ' data-pm-slice="1 1 []"'}>${safe(l)}</p>`).join(''));
      }
      const at = getSelection().anchorNode;
      const on = isField(el) ? el : (at && el.contains(at) ? (at.nodeType === 1 ? at : at.parentElement) : el);
      const made = new MutationObserver(() => {}); // what the page adds while it hears the paste
      made.observe(document, { subtree: true, childList: true });
      t.begun = true;
      t.claimed = !send(on, ClipboardEvent, 'paste', { clipboardData: data });
      // An editor can move the selection into a box it made for this paste and read it from there a moment later.
      // The text goes into that box in one step, as the browser would put it, and the editor does the rest.
      const place = getSelection().anchorNode;
      const box = !t.claimed && place && el.contains(place) && made.takeRecords().some(m => [...m.addedNodes].some(n => n !== el && n.nodeType === 1 && el.contains(n) && n.contains(place) && !n.textContent.replace(JUNK, '').trim()))
        && (!t.parts || readValue(el).replace(/\s+/g, '') === t.before.replace(/\s+/g, ''));
      made.disconnect();
      if (box) { t.claimed = true; document.execCommand('insertText', false, text); }
      // A page can put the text in itself and not say so. Then nothing more goes in.
      const held = t.parts && !t.claimed && inItsPlace(t);
      if (t.parts && !t.claimed && !(held?.length === 1 && held[0] === t.before)) t.claimed = true;
      if (t.claimed) { await tick(); return {}; }
      // A paste the page leaves alone is carried out by the browser: the page hears of it once more before the text
      // goes in, and may still refuse. This paste has no browser behind it, so that step is made here.
      if (over(t)) { t.part = 0; return {}; }
      if (!holdsFocus(el) || (t.parts && !inPlace(t))) { t.lostFocus = true; return {}; }
      const into = isField(el) ? el : deepActive() || el;
      t.claimed = !into.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, inputType: 'insertFromPaste', data: isField(el) ? text : null, dataTransfer: isField(el) ? null : data }));
      if (!t.claimed && !holdsFocus(el)) t.lostFocus = true;
      // Lines go into a part by the page's own hand or one after the other, which is the next way
      if (t.claimed || t.lostFocus || t.parts) { await tick(); return {}; }
      let done = 0;
      for (const piece of isField(el) ? [text] : text.split(/(\n)/).filter(Boolean)) {
        if (over(t)) { t.part = done; break; }
        done += piece.length;
        if (piece === '\n' ? document.execCommand('insertLineBreak') : document.execCommand('insertText', false, piece)) t.edited = true;
        if (!isField(el)) await redrawn();
        if (!holdsFocus(el)) { t.lostFocus = true; break; }
      }
      changed(el);
      return {};
    }
    // Each character on its own with its key events, or whole lines when there are many
    const pieces = how === 'keys' ? [...text] : text.split(/(\n)/).filter(Boolean);
    let now = el, done = 0;
    if (t.parts && !inPlace(t)) throw movedAway(el);
    for (const [i, piece] of pieces.entries()) {
      if (over(t)) { t.part = done; break; }
      if (i && t.parts && !inPlace(t)) { t.lostFocus = true; break; }
      if (!holdsFocus(now)) {
        const next = deepActive();
        // The page moves on to the next box of a code after each character, as it does for a person
        if (how !== 'keys' || !next || !codeBoxes(now)?.includes(next) || t.boxes.includes(next)) { t.lostFocus = true; break; }
        now = next;
        t.boxes.push(now);
      }
      const on = isField(now) ? now : deepActive();
      let did;
      if (piece === '\n') {
        // Never an Enter key: a chat box would send
        if (now.tagName === 'INPUT') continue;
        if (partOf(now) === now) {
          // Without the break, what comes next would run on in the line before
          const was = lineState(now);
          if (!await breakLine(now, was)) { if (over(t)) t.part = done; else if (holdsFocus(now)) t.stopped = { was, rest: i < pieces.length - 1, first: !pieces.slice(0, i).includes('\n') }; else t.lostFocus = true; break; }
        } else did = edit(now, 'insertLineBreak', null, 'insertLineBreak');
      } else {
        const one = how === 'keys' && piece.length <= 2;
        if (one) {
          const { shift, ...key } = keyOf(piece);
          did = 'page';
          const lets = strike(on, key, { shiftKey: shift }, () => { did = edit(now, 'insertText', piece, 'insertText'); });
          if (lets === null) did = 'over';
        } else did = edit(now, 'insertText', piece, 'insertText');
      }
      if (did === 'page') t.claimed = true;
      if (did === 'over') { t.part = done; break; }
      if (did === 'moved') { t.lostFocus = true; break; }
      done += piece.length;
      if (t.parts && did === 'browser') t.where = String(selectionIn(el));
      if (isField(now)) await tick(); else await redrawn();
      if (t.parts && did !== 'browser') t.where = String(selectionIn(el));
    }
    changed(now);
    return {};
  }

  // A field tells the page when its edit is finished. What the page does then counts too, so this comes before the check.
  const changed = el => { if (el.isConnected && isField(el)) el.dispatchEvent(new Event('change', { bubbles: true })); };

  // What stands now in the place of the part: its text, and that of the parts the page made after it. Null when the parts
  // around it are not as they were.
  function inItsPlace(t) {
    if (!t.parts || !t.group.isConnected) return null;
    const now = partsOf(t.group).map(p => editorText(p)), after = t.parts.slice(t.index + 1), end = now.length - after.length;
    return end > t.index && t.parts.slice(0, t.index).every((v, i) => v === now[i]) && after.every((v, i) => v === now[end + i]) ? now.slice(t.index, end) : null;
  }

  // Whether the field now holds what was typed, compared as the editor would give it back
  function typeCheck({ text, run }) {
    const t = typing;
    if (!t || t.run !== run) return { gone: true };
    let { el } = t;
    const held = inItsPlace(t);
    if (!el.isConnected && !held) return { gone: true, claimed: t.claimed, outside: t.outside };
    const spread = t.boxes.length > 1;
    const now = plain(spread ? t.boxes.map(readValue).join('') : held ? held[0] : readValue(el)), before = plain(t.before), want = plain(text);
    // What the whole field should read: only the text, or the old text with it in the place of the selection
    let expected = want;
    if (!t.replace && !spread) expected = t.at ? before.slice(0, t.at[0]) + want + before.slice(t.at[1]) : null;
    let exact = expected === null ? now.length === before.length + want.length && now !== before && now.includes(want) : isField(el) ? now === expected : sameText(now, expected);
    // A line break typed alone has to show
    if (!t.replace && !want.trim() && want && now === before) exact = false;
    if (isField(el) && PICKED.has(el.type)) exact = el.value === text || (el.type === 'color' && el.value === text.toLowerCase()) || (el.value !== '' && el.type === 'range' && Number(el.value) === Number(text));
    // The new text went in whole and all of the old one still stands around it, as in an editor that follows a selection late
    const bare = v => v.replace(/\s+/g, '');
    const whole = bare(now), added = bare(want), old = bare(before);
    let beside = false;
    if (t.replace && !isField(el) && added && old) for (let i = whole.indexOf(added); i >= 0 && !beside; i = whole.indexOf(added, i + 1)) beside = whole.slice(0, i) + whole.slice(i + added.length) === old;
    // The page made parts of its own out of the lines
    const made = (held ?? []).slice(1).map(plain), madeWhole = made.length > 0 && expected !== null && bare([now, ...made].join('')) === bare(expected);
    // A break can still have come after all
    const stopped = !t.stopped ? null : !brokeLine(el, t.stopped.was) ? (el.matches(ONE_LINE) ? 'title' : 'line') : t.stopped.rest ? 'late' : null;
    if (stopped || made.length) exact = false;
    const same = now === before && !spread && !made.length;
    // What a page may still be working on gets more time before anything else is tried or said
    return { exact, beside, pending: stopped === 'line' || Boolean(t.pasted && same), same, spread, made: t.secret ? [] : made, madeWhole, untouched: now === before, value: t.secret ? null : now, length: now.length, claimed: t.claimed, edited: Boolean(t.edited), outside: t.outside, lostFocus: Boolean(t.lostFocus), stopped, firstBreak: t.stopped?.first };
  }

  function typeEnd({ run }) {
    const t = typing;
    if (!t || t.run !== run) return {};
    typing = null;
    t.stop = true;
    t.watch.disconnect();
    return {};
  }

  // ---------- lists and checkboxes ----------

  function selectOption(el, value) {
    if (isDisabled(el)) throw new Fail('NOT_INTERACTABLE', `${describe(el)} is disabled.`);
    const wanted = (Array.isArray(value) ? value : [value]).map(String);
    const opts = [...el.options];
    const pick = w => opts.find(o => o.value === w) || opts.find(o => clean(o.text) === clean(w)) || opts.find(o => clean(o.text).toLowerCase() === clean(w).toLowerCase())
      || (n => (n.length === 1 ? n[0] : null))(opts.filter(o => clean(w) && clean(o.text).toLowerCase().includes(clean(w).toLowerCase())));
    const chosen = wanted.map(pick);
    if (chosen.some(o => !o)) {
      throw new Fail('INVALID_ARGUMENT', `${describe(el)} has no single option "${wanted[chosen.findIndex(o => !o)]}". Its options: ${opts.slice(0, 20).map(o => `"${clean(o.text, 30)}"`).join(', ')}.`);
    }
    focusOn(el);
    if (el.multiple) for (const o of opts) o.selected = chosen.includes(o);
    else el.selectedIndex = opts.indexOf(chosen[0]);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { selected: chosen.map(o => clean(o.text, 40)), in: describe(el) };
  }

  // On, off or mixed, or null when the element does not say
  function checkedState(el) {
    el = fieldOf(el);
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) return el.checked;
    for (const a of ['aria-checked', 'aria-pressed', 'aria-selected']) {
      if (a === 'aria-selected' && !['option', 'tab', 'gridcell', 'row', 'treeitem'].includes(roleOf(el))) continue;
      const v = el.getAttribute(a);
      if (v) return v === 'true' ? true : v === 'mixed' ? 'mixed' : false;
    }
    return null;
  }
  const checkable = el => { const f = fieldOf(el); return (f.tagName === 'INPUT' && (f.type === 'checkbox' || f.type === 'radio')) || ['checkbox', 'switch', 'radio', 'menuitemcheckbox', 'menuitemradio'].includes(roleOf(f)) || checkedState(f) !== null; };
  const wantsOn = value => !(value === false || ['false', 'off', 'unchecked', '0', 'no'].includes(String(value).toLowerCase()));

  function setChecked(el, value, late) {
    if (!checkable(el)) throw new Fail('NOT_INTERACTABLE', `${describe(el)} is not a checkbox or switch, or does not say whether it is on. Read what the page shows, then use click if it has to change.`);
    if (isDisabled(el)) throw new Fail('NOT_INTERACTABLE', `${describe(el)} is disabled.`);
    const want = wantsOn(value);
    const now = checkedState(el);
    if (now === want) return { checked: describe(el), now: want, already: true };
    if (fieldOf(el).type === 'radio' && !want) throw new Fail('INVALID_ARGUMENT', `${describe(el)} is a radio button. Choose another one in its group instead of turning it off.`);
    click(el, { force: true }, late);
    return { checked: describe(el), want };
  }

  function parseKey(spec) {
    spec = String(spec);
    // The plus key itself, alone or after modifiers
    const plus = spec.length > 1 && spec.endsWith('+');
    const parts = spec.length === 1 ? [spec] : spec.slice(0, plus ? -1 : undefined).split('+').map(p => p.trim()).filter(Boolean);
    const given = plus ? '+' : parts.pop() ?? '';
    const mods = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
    for (const m of parts.map(p => p.toLowerCase())) {
      if (m === 'control' || m === 'ctrl') mods.ctrlKey = true;
      else if (m === 'shift') mods.shiftKey = true;
      else if (m === 'alt' || m === 'option') mods.altKey = true;
      else if (m === 'meta' || m === 'cmd' || m === 'command' || m === 'win') mods.metaKey = true;
      else throw new Fail('INVALID_ARGUMENT', `Unknown modifier "${m}" in "${spec}".`);
    }
    let key = [...given].length === 1 ? given : KEY_NAMES.get(given.toLowerCase());
    if (mods.shiftKey) key = CHARACTER_KEYS.find(k => k[2] === key)?.[3] ?? key; // Shift and a is A, as on the keyboard
    if (!key) throw new Fail('INVALID_ARGUMENT', `There is no key of that name, so none was sent. Give the character itself, such as ".", or a name such as Enter, Tab, Escape, Backspace, Delete, ArrowDown, Home, End, PageDown or F5. Words go in with text.`);
    const { shift, ...known } = keyOf(key);
    // A character needs Shift by itself. In a shortcut it counts only when it was given
    const printable = [...key].length === 1 && !mods.ctrlKey && !mods.metaKey && !mods.altKey;
    if (printable && shift) mods.shiftKey = true;
    return { ...known, mods, printable };
  }

  function focusables() {
    return [...document.querySelectorAll('a[href],button,input,select,textarea,[tabindex],[contenteditable=""],[contenteditable="true"],summary')]
      .filter(el => !el.disabled && el.tabIndex >= 0 && visible(el));
  }

  async function press(spec, el, late = () => false) {
    const { mods, printable, ...given } = parseKey(spec), { key } = given;
    let entered = false;
    if (el) {
      el = (!isField(el) && partOf(el)) || el;
      if (isDisabled(el)) throw new Fail('NOT_INTERACTABLE', `${describe(el)} is disabled, so no key was sent.`);
      if (!holdsFocus(el)) { focusOn(el); entered = el.isContentEditable; }
      // A key meant for a field never goes to whichever field had focus before
      if (!holdsFocus(el) && (isField(el) || el.isContentEditable)) throw new Fail('NOT_INTERACTABLE', `${describe(el)} did not take focus, so no key was sent.`);
    }
    // The page needs a moment to take in where the caret is
    if (tellFocus() || entered) await takenIn();
    // And in that moment it can have moved the caret, or drawn the field anew
    if (el && (isField(el) || el.isContentEditable) && !(el.isConnected && holdsFocus(el))) throw new Fail('NOT_INTERACTABLE', `The page moved the caret away from ${describe(el)}, so no key was sent.`);
    const target = el && !holdsFocus(el) ? el : deepActive() || document.body;
    const guard = caretPart();
    const on = describe(caretPart() ?? target) || 'page';
    if (subject) subject.caret = caretPart();
    const text = CARET_KEYS[key] && editableTarget(guard ?? target), was = text && String(selectionIn(text));
    // A synthetic key event never runs the browser's default action, so the one a real key would have run is run here when
    // the page lets it.
    let emulated = null;
    if (late()) throw tooLate();
    const lets = strike(target, given, mods, () => { emulated = defaultAction(target, key, mods, printable, guard); }, late);
    let caret = {};
    if (text) {
      await redrawn();
      const now = String(selectionIn(text));
      if (was !== 'null' && now !== 'null') caret = now === was ? { note: 'The caret did not move', unchanged: true } : { note: 'The caret moved' };
    }
    return { ...(printable && isSecret(target) ? { secret: true, pressed: '(hidden)' } : { pressed: spec }), on, emulated, pageHandled: !lets, ...caret };
  }

  function editableTarget(t) {
    if (!t) return null;
    if (t.tagName === 'TEXTAREA') return t;
    if (t.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color'].includes((t.type || '').toLowerCase())) return t;
    if (t.isContentEditable) return t;
    return null;
  }

  const CARET_KEYS = { ArrowLeft: ['left', 'character', 'word'], ArrowRight: ['right', 'character', 'word'], ArrowUp: ['backward', 'line'], ArrowDown: ['forward', 'line'], Home: ['backward', 'lineboundary', 'documentboundary'], End: ['forward', 'lineboundary', 'documentboundary'] };
  // guard: the part of an editable group the key was meant for. What the page's own code moved the caret to is not edited
  function defaultAction(target, key, mods, printable, guard) {
    const editable = editableTarget(guard ?? target);
    if (guard && !holdsFocus(guard)) return printable || ['Enter', 'Backspace', 'Delete'].includes(key) ? 'nothing, the page moved focus first' : null;
    if (printable && editable) {
      return edit(editable, 'insertText', key, 'insertText') === 'moved' ? 'nothing, the page moved focus first' : 'typed';
    }
    // The caret keys of a field or editor, which a synthetic key never moves. With Control they go by words or to either end
    const caret = !mods.altKey && !mods.metaKey && editable && CARET_KEYS[key];
    if (caret && (!mods.ctrlKey || caret[2])) {
      getSelection().modify(mods.shiftKey ? 'extend' : 'move', caret[0], mods.ctrlKey ? caret[2] : caret[1]);
      return mods.shiftKey ? 'selection changed' : 'caret moved';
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
          const type = mods.shiftKey || editable.tagName === 'TEXTAREA' ? 'insertLineBreak' : 'insertParagraph';
          edit(editable, type, null, type);
          return 'new line';
        }
        if (editable && editable.form) {
          const form = editable.form;
          // As a browser does it: the form's first submit button is pressed, with the code of its own. Without one the form is sent
          const submitter = [...form.getRootNode().querySelectorAll('button,input')].find(b => b.form === form && (b.type === 'submit' || b.type === 'image'));
          if (submitter && submitter.disabled) return 'nothing, the submit button is disabled';
          if (submitter) { submitter.click(); return 'pressed the submit button'; }
          if (typeof form.requestSubmit === 'function') form.requestSubmit();
          else form.submit();
          return 'submitted form';
        }
        if (target.matches && target.matches('a[href],button,summary')) {
          target.click();
          return 'activated';
        }
        return null;
      }
      case ' ':
        if (target.matches && target.matches('button,summary,input[type=checkbox],input[type=radio]')) {
          target.click();
          return 'activated';
        }
        if (!editable) { window.scrollBy(0, innerHeight * 0.8); return 'scrolled'; }
        return null;
      case 'Tab': {
        const list = focusables();
        const i = list.indexOf(deepActive());
        const next = list[(i + (mods.shiftKey ? -1 : 1) + list.length) % list.length];
        if (next) { focusOn(next); return `focus moved to ${describe(next)}`; }
        return null;
      }
      case 'Backspace':
        if (editable) { edit(editable, 'deleteContentBackward', null, 'delete'); return 'deleted'; }
        return null;
      case 'Delete':
        if (editable) { edit(editable, 'deleteContentForward', null, 'forwardDelete'); return 'deleted'; }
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

  // ---------- hover ----------
  // Only the real pointer makes :hover true. So the page gets a copy of its own :hover rules that answer to a mark
  // instead, and the mark goes on the element and everything around it. It stays until something else is pointed at
  // or clicked, so what a hover opens can be read and clicked in later calls.
  const HOVER = 'data-ebu-hover';
  const hoverSheets = new Map(); // document or shadow root -> the sheet with its copied rules
  async function hoverRules(root) {
    if (hoverSheets.has(root)) return;
    const sheet = new CSSStyleSheet();
    hoverSheets.set(root, sheet);
    const texts = [];
    const copy = rule => {
      if (rule.selectorText !== undefined) return rule.cssText.includes(':hover') ? rule.cssText.replaceAll(':hover', `[${HOVER}]`) : '';
      if (!rule.cssRules) return '';
      const inner = [...rule.cssRules].map(copy).join('');
      const head = rule.cssText.slice(0, rule.cssText.indexOf('{'));
      return inner && !head.startsWith('@keyframes') ? `${head}{${inner}}` : '';
    };
    const from = [...root.styleSheets, ...(root.adoptedStyleSheets || [])].slice(0, 200);
    await Promise.all(from.map(async (css, i) => {
      let rules = null;
      // The rules of another site's sheet are closed to the page, so the worker reads the file
      try { rules = css.cssRules; } catch {
        const got = css.href ? await chrome.runtime.sendMessage({ ebuCss: css.href }).catch(() => null) : null;
        if (got && got.text) { const own = new CSSStyleSheet(); try { own.replaceSync(got.text); rules = own.cssRules; } catch {} }
      }
      if (rules && !css.disabled) { const text = [...rules].map(copy).join('\n'); texts[i] = text && css.media && css.media.mediaText ? `@media ${css.media.mediaText}{${text}}` : text; }
    }));
    sheet.replaceSync(texts.filter(Boolean).join('\n'));
    root.adoptedStyleSheets = [...(root.adoptedStyleSheets || []), sheet];
  }
  function clearHover(except) {
    for (const root of [document, ...hoverSheets.keys()]) for (const n of root.querySelectorAll(`[${HOVER}]`)) if (!except || !holds(n, except)) n.removeAttribute(HOVER);
  }

  async function hover(el) {
    bringIntoView(el);
    clearHover(el);
    const { target, x, y } = hitTarget(el);
    for (const root of new Set([document, target.getRootNode()])) await hoverRules(root);
    for (let n = target; n; n = parentOf(n)) n.setAttribute(HOVER, '');
    for (const t of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) mouse(target, t, x, y);
    // An element that listens for the pointer entering hears it on each level it enters
    for (let n = parentOf(target); n; n = parentOf(n)) for (const t of ['pointerenter', 'mouseenter']) mouse(n, t, x, y);
    return { hovered: describe(el) };
  }

  // The next drawn frame, or a moment's wait where the page draws none
  async function frame() {
    if (document.visibilityState !== 'visible') return tick();
    let drawn = false;
    requestAnimationFrame(() => { drawn = true; });
    for (const end = performance.now() + 100; !drawn && performance.now() < end;) await tick();
  }

  const under = (x, y) => {
    let hit = document.elementFromPoint(x, y);
    while (hit && shadowOf(hit)) { const inner = shadowOf(hit).elementFromPoint(x, y); if (!inner || inner === hit) break; hit = inner; }
    return hit;
  };

  // Presses on the element, moves in steps and lets go over the target, as a pointer drag or, for an element the
  // page marked draggable, as the browser's own drag and drop
  async function drag(el, { toRef, by }) {
    if (isDisabled(el)) throw new Fail('NOT_INTERACTABLE', `${describe(el)} is disabled.`);
    if (el.tagName === 'INPUT' && el.type === 'range') throw new Fail('INVALID_ARGUMENT', `${describe(el)} is a slider. Set its value with fill.`);
    const to = toRef ? resolve(toRef) : null;
    bringIntoView(el);
    const from = hitTarget(el);
    if (from.coveredBy) throw new Fail('NOT_INTERACTABLE', `${describe(el)} is covered by ${from.coveredBy}.`);
    const end = to ? center(to) : { x: from.x + Number(by[0]), y: from.y + Number(by[1]) };
    if (end.x < 0 || end.y < 0 || end.x > innerWidth || end.y > innerHeight) throw new Fail('NOT_INTERACTABLE', `The drag would end outside the visible page${to ? `, where ${describe(to)} is` : ''}. Scroll so both ends show, or drag in parts.`);
    const place = el.getBoundingClientRect(), home = el.parentElement;
    const start = from.target;
    const source = start.closest('[draggable=true]') || (start.closest('a[href],img:not([draggable=false])') && !start.closest('[draggable=false]') ? start.closest('a[href],img') : null);
    const held = { buttons: 1, button: 0 };
    for (const t of ['pointerover', 'mouseover', 'pointermove', 'mousemove']) mouse(start, t, from.x, from.y);
    let native = Boolean(mouse(start, 'pointerdown', from.x, from.y) & mouse(start, 'mousedown', from.x, from.y)) && source;
    await frame();
    const data = new DataTransfer();
    const dragEvent = (on, type, x, y) => on.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: type !== 'dragend' && type !== 'dragleave', composed: true, clientX: x, clientY: y, screenX: x + screenX, screenY: y + screenY, dataTransfer: data, view: window, ...(type === 'dragend' || type === 'drop' ? { buttons: 0 } : held) }));
    if (native && !dragEvent(source, 'dragstart', from.x, from.y)) native = false;
    if (native) mouse(start, 'pointercancel', from.x, from.y);
    let over = null, accepts = false;
    const steps = 12;
    for (let i = 1; i <= steps; i++) {
      const x = from.x + (end.x - from.x) * i / steps, y = from.y + (end.y - from.y) * i / steps;
      const captured = document.querySelector('[data-ebu-capture]');
      const on = under(x, y) || document.body;
      if (native) {
        dragEvent(source, 'drag', x, y);
        if (on !== over) { dragEvent(on, 'dragenter', x, y); if (over) dragEvent(over, 'dragleave', x, y); over = on; }
        accepts = !dragEvent(on, 'dragover', x, y);
      } else {
        mouse(captured || on, 'pointermove', x, y, held);
        mouse(on, 'mousemove', x, y, held);
      }
      await frame();
    }
    // A list that makes room moves its target, so the last point is held for two more frames
    for (let i = 0; i < 2; i++) {
      const on = under(end.x, end.y) || document.body;
      if (native) accepts = !dragEvent(on, 'dragover', end.x, end.y); else { mouse(document.querySelector('[data-ebu-capture]') || on, 'pointermove', end.x, end.y, held); mouse(on, 'mousemove', end.x, end.y, held); }
      over = on;
      await frame();
    }
    const last = under(end.x, end.y) || document.body;
    if (native) {
      if (accepts) dragEvent(last, 'drop', end.x, end.y);
      dragEvent(source, 'dragend', end.x, end.y);
    } else {
      const captured = document.querySelector('[data-ebu-capture]');
      mouse(captured || last, 'pointerup', end.x, end.y);
      mouse(last, 'mouseup', end.x, end.y);
    }
    for (const e of document.querySelectorAll('[data-ebu-capture]')) e.removeAttribute('data-ebu-capture');
    await frame();
    const now = el.isConnected ? el.getBoundingClientRect() : null;
    const moved = now && [Math.round(now.left - place.left), Math.round(now.top - place.top)];
    const note = moved && (moved[0] || moved[1]) ? `${describe(el)} moved ${moved[0]} px across and ${moved[1]} px down${el.parentElement !== home ? ', into another part of the page' : ''}` : undefined;
    return { ...(note ? { note } : {}), dragged: describe(el), to: to ? describe(to) : `${by[0]}, ${by[1]} px`, ...(native && !accepts ? { refused: true } : {}) };
  }

  const scrolls = (n, axis) => {
    const s = getComputedStyle(n);
    return axis === 'x' ? /(auto|scroll|overlay)/.test(s.overflowX) && n.scrollWidth > n.clientWidth + 2 : /(auto|scroll|overlay)/.test(s.overflowY) && n.scrollHeight > n.clientHeight + 2;
  };
  function scrollBox(el, axis) {
    const page = document.scrollingElement || document.documentElement;
    if (el) {
      for (let n = el; n && n !== document.body && n !== document.documentElement; n = parentOf(n)) if (scrolls(n, axis)) return n;
      return page;
    }
    const pageMoves = axis === 'x' ? page.scrollWidth > innerWidth + 2 : page.scrollHeight > innerHeight + 2;
    if (pageMoves && !/hidden|clip/.test(getComputedStyle(page)[axis === 'x' ? 'overflowX' : 'overflowY'])) return page;
    // An app that fills the window scrolls a part of itself: the biggest one
    let best = page, size = 0;
    for (const n of allElements(document.body || page)) {
      if (n.clientHeight < 80 || n.clientWidth < 80 || n.clientHeight * n.clientWidth <= size || !scrolls(n, axis) || !visible(n)) continue;
      best = n; size = n.clientHeight * n.clientWidth;
    }
    return best;
  }

  let lastScroll = null;
  function scroll(el, direction) {
    if (el && !direction) {
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      return { scrolled: `to ${describe(el)}` };
    }
    const d = String(direction || 'down').toLowerCase();
    const box = scrollBox(el, d === 'left' || d === 'right' ? 'x' : 'y');
    const isDoc = box === document.scrollingElement || box === document.documentElement;
    const h = isDoc ? innerHeight : box.clientHeight;
    const w = isDoc ? innerWidth : box.clientWidth;
    const dy = d === 'down' ? h * 0.8 : d === 'up' ? -h * 0.8 : d === 'bottom' ? 1e9 : d === 'top' ? -1e9 : 0;
    const dx = d === 'right' ? w * 0.8 : d === 'left' ? -w * 0.8 : 0;
    const before = [box.scrollLeft, box.scrollTop];
    lastScroll = { box, height: box.scrollHeight, before };
    box.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    // A page that is not drawn never fires scroll by itself, and its lists load on it
    if (document.visibilityState !== 'visible') (isDoc ? document : box).dispatchEvent(new Event('scroll', { bubbles: isDoc }));
    return { scrolled: d, ...(isDoc ? {} : { box: label(roleOf(box) || 'part of the page', clean(box.getAttribute('aria-label') || '', 60)) }), ...scrollNow() };
  }
  function scrollNow() {
    if (!lastScroll) return {};
    const { box, before, height } = lastScroll;
    const isDoc = box === document.scrollingElement || box === document.documentElement;
    const max = Math.max(0, Math.round(box.scrollHeight - (isDoc ? innerHeight : box.clientHeight)));
    return { moved: before[0] !== box.scrollLeft || before[1] !== box.scrollTop, position: `${Math.round(box.scrollTop)} of ${max} px`, atEnd: box.scrollTop >= max - 2, atStart: box.scrollTop <= 2, grew: box.scrollHeight > height + 2 };
  }

  // ---------- video ----------

  const onScreen = el => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth; };
  function videoFor(ref) {
    const el = ref ? resolve(ref) : null;
    if (el && el.tagName === 'VIDEO') return el;
    const all = [...allElements(el || document.documentElement)].filter(v => v.tagName === 'VIDEO' && visible(v));
    const area = v => v.clientWidth * v.clientHeight;
    return all.sort((a, b) => (onScreen(b) - onScreen(a)) || area(b) - area(a))[0] || null;
  }
  // Waits for a picture that belongs to the video's present time, up to ms
  async function videoFrame(v, ms = 1500) {
    if (v.readyState < 2) return false;
    let shown = false;
    v.requestVideoFrameCallback(() => { shown = true; });
    for (const end = performance.now() + ms; !shown && performance.now() < end;) await tick();
    return shown;
  }
  const heldVideos = new Set(); // paused for a picture, to play on after it
  async function showVideo({ ref, seconds }) {
    const v = videoFor(ref);
    if (!v) throw new Fail('ELEMENT_NOT_FOUND', ref ? `${ref} is not a video and holds none.` : 'This page shows no video.');
    if (Number.isFinite(v.duration) && seconds > v.duration) throw new Fail('INVALID_ARGUMENT', `The video is ${v.duration.toFixed(1)} s long.`);
    bringIntoView(v);
    const wasPlaying = !v.paused;
    if (wasPlaying) { v.pause(); heldVideos.add(v); }
    let done = false, shown = null;
    const look = (_, frame) => { shown = frame.mediaTime; if (Math.abs(shown - seconds) > 0.1) v.requestVideoFrameCallback(look); };
    v.requestVideoFrameCallback(look);
    v.addEventListener('seeked', () => { done = true; }, { once: true });
    v.currentTime = seconds;
    for (const end = performance.now() + 8000; !done && performance.now() < end;) await tick();
    if (!done) throw new Fail('TIMEOUT', `The video did not load second ${seconds} in time.`);
    // The picture on screen follows the seek a moment later. One frame can cover a longer stretch, so this wait ends too.
    for (const end = performance.now() + 1200; (shown === null || Math.abs(shown - seconds) > 0.1) && performance.now() < end;) await tick();
    await frame(); await frame();
    return { wasPlaying, video: describe(v), at: Number(v.currentTime.toFixed(2)), of: Number.isFinite(v.duration) ? Number(v.duration.toFixed(2)) : null };
  }
  // Once the page shows: two drawn frames, and a new picture from each video that plays
  async function drawn({ ref }) {
    if (ref) bringIntoView(resolve(ref));
    if (document.visibilityState !== 'visible') return { visible: false };
    await frame(); await frame();
    await Promise.all([...document.querySelectorAll('video')].filter(v => !v.paused && onScreen(v)).slice(0, 4).map(v => videoFrame(v)));
    return { visible: document.visibilityState === 'visible' };
  }

  // ---------- frames ----------
  // A frame tells its parent which one it is, so the parent can say where on the page it lies. The number means
  // nothing to the page.

  const frameOf = new Map(); // number -> the iframe that sent it
  const focusMarks = new Set(); // numbers the parent sent to the frame that has its focus
  on(window, 'message', ev => { const n = ev.data && ev.data.__ebuFocus; if (typeof n === 'string' && window !== window.top && ev.source === window.parent) focusMarks.add(n); });
  on(window, 'message', ev => {
    const n = ev.data && ev.data.__ebuFrame;
    if (typeof n !== 'string' || !frameOf.has(n) || !ev.source) return;
    for (const el of allElements(document.documentElement)) if ((el.tagName === 'IFRAME' || el.tagName === 'FRAME') && el.contentWindow === ev.source) { frameOf.set(n, el); return; }
  });
  async function frameElement(n) {
    for (const end = performance.now() + 1500; !frameOf.get(n) && performance.now() < end;) await tick();
    const el = frameOf.get(n);
    if (!el || !el.isConnected) throw new Fail('ELEMENT_STALE', 'The frame is no longer on the page.');
    return el;
  }
  // Where the frame's own content begins in this document, and how much the page scales it
  function frameBox(el) {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el), scale = el.offsetWidth ? r.width / el.offsetWidth : 1;
    return { x: r.left + (el.clientLeft + parseFloat(s.paddingLeft)) * scale, y: r.top + (el.clientTop + parseFloat(s.paddingTop)) * scale, scale };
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
    const hit = under(x, y);
    if (!hit) return { hit: false, outside: true };
    if (holds(el, hit) || holds(fieldOf(el), hit) || (hit.tagName === 'LABEL' && hit.control === el)) return { hit: true };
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

  async function setFiles(el, files, opts = {}) {
    noteSubject(el);
    linesBefore = pageLines();
    flushMutations();
    const mutationsBefore = mutations;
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
    // Nothing ties it to a field, so the control is clicked, and the field the page opens in reply is caught
    let clicked = false;
    if (!input && !opts.drop && opts.armed) {
      for (const n of allElements(document.documentElement)) n.removeAttribute('data-ebu-picked');
      click(el, { force: true });
      clicked = true;
      const picked = () => { const all = [...allElements(document.documentElement)].filter(n => n.getAttribute('data-ebu-picked') === armNonce); return all.length === 1 ? all[0] : null; };
      for (const end = performance.now() + 600; !(input = picked()) && performance.now() < end;) await tick();
      for (const n of allElements(document.documentElement)) n.removeAttribute('data-ebu-picked');
      if (input) how = 'field the control opened';
    }
    if (input) {
      if (!input.multiple && dt.files.length > 1) throw new Fail('INVALID_ARGUMENT', `${describe(input) || 'The file field'} takes one file, and ${dt.files.length} were given.`);
      input.files = dt.files;
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      const now = [...(input.files || [])].map(f => ({ name: f.name, size: f.size }));
      const confirmed = now.length === expected.length && expected.every((e, i) => now[i] && now[i].name === e.name && now[i].size === e.size);
      return { set: now.length, confirmed, how, clicked, field: describe(input) || 'file field' };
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
    throw new Fail('NOT_FILE_INPUT', `${describe(el)} ${clicked ? 'was clicked and opened no file field' : 'is not a file field'}.`, { clicked, asked: pageEvents.some(e => e.kind === 'file-picker'), changed: mutations !== mutationsBefore, changes: changesNow() });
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

  // Whether these words show on the page, as the reader finds them in its plain text. A look at the bare text first
  // spares a big page the full read while the words are nowhere on it.
  const flat = t => String(t ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  function shows(words) {
    const want = flat(words);
    let bare = document.documentElement.textContent;
    for (const el of allElements(document.documentElement)) { const shadow = shadowOf(el); if (shadow) bare += `\n${shadow.textContent}`; }
    bare = bare.toLowerCase();
    if (!want.split(' ').every(w => bare.includes(w))) return false;
    try { return flat(snapshot({ mode: 'text', maxChars: 1e8 }).text).includes(want); } catch { return false; }
  }

  function evalWatch(w) {
    const u = w.until;
    if (u.text != null && shows(u.text)) return w.armed ? `text "${clean(u.text, 60)}" appeared` : `text "${clean(u.text, 60)}" was already on the page`;
    if (u.textGone != null && !shows(u.textGone)) return `text "${clean(u.textGone, 60)}" is gone`;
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
        // Its words can have changed, as a button's do that counts an upload up
        const el = refs.get(u.refGone)?.el.deref();
        if (el && el.isConnected && visible(el)) { const { role, name } = nowIs(el); return `${u.refGone} is not gone: the page now shows ${label(role, name)} there, as [${refFor(el, role, name)}]`; }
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
      if (now - w.lastCheck < Math.max(150, (w.cost || 0) * 5)) { w.dirty = true; continue; }
      w.dirty = false;
      const what = evalWatch(w);
      w.lastCheck = Date.now();
      w.cost = w.lastCheck - now;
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
    async leave(p) { leaveFocus(Boolean(p.atOnce)); return {}; },
    async quiet(p) {
      document.dispatchEvent(new CustomEvent('__ebu-arm', { detail: JSON.stringify({ quiet: p.ms }) }));
      return {};
    },
    async disarm() {
      disarm();
      return {};
    },
    async act(p, late) {
      const el = p.ref ? resolve(p.ref) : null;
      noteSubject(el);
      if (p.action === 'fill' || p.action === 'type') {
        const text = p.action === 'type' || !(el && (el.tagName === 'SELECT' || (checkable(el) && !isField(fieldOf(el)) && !el.isContentEditable)));
        if (text) noteSubject(null); // the typing steps say what the field holds
      }
      // Arm in the same call that acts, so no delay between the two can let the
      // page's answer slip past the hooks.
      let before = null;
      if (p.arm) {
        if (!hooksPresent()) throw new Fail('NEED_HOOKS', 'The page hooks are not in this document yet.');
        arm(p.arm.ms, p.arm.dialogs, p.arm.until);
        before = { ...pageState(), lines: keptLines() };
      }
      // Nothing was done, so nothing follows, and the page is not to think it has focus any longer
      const did = await doAction(el, p, late).catch(e => { disarm(); throw e; });
      return p.arm ? { did, before } : did;
    },
    async observeStart(p) {
      if (!hooksPresent()) throw new Fail('NEED_HOOKS', 'The page hooks are not in this document yet.');
      const el = p.ref ? resolve(p.ref) : null;
      noteSubject(el);
      pressOn = el;
      arm(p.arm.ms, p.arm.dialogs);
      return { ...pageState(), lines: keptLines(), mayDownload: Boolean(el && mayDownload(el, el.closest('a[href]'))) };
    },
    async linesSince(p) {
      const old = new Set(p.lines);
      return [...pageLines()].filter(l => !old.has(l.slice(0, 200))).slice(0, 6).map(l => clean(l, 160));
    },
    async events(p) {
      const out = pageEvents.splice(0);
      const gone = goneLines();
      const result = { events: out, state: pageState(), downloads: pendingDownloads.length, newText: newLines(), changes: changesNow(), goneText: gone.slice(0, 3), goneCount: gone.length, scroll: scrollNow(), requests: { ...requests } };
      if (p && p.disarm) disarm();
      return result;
    },
  };
  async function doAction(el, p, late) {
    if (['click', 'check', 'select', 'hover', 'drag', 'fill'].includes(p.action) && !el) throw new Fail('INVALID_ARGUMENT', `${p.action} needs a ref.`);
    switch (p.action) {
      case 'click': return click(el, p, late);
      // Lists and checkboxes are set here. Text is typed by the worker in steps, and this only says so.
      case 'fill': {
        if (el.tagName === 'SELECT') return selectOption(el, p.value);
        if (checkable(el) && !isField(fieldOf(el)) && !el.isContentEditable) return setChecked(el, p.value, late);
        return { text: true };
      }
      case 'type': return { text: true };
      case 'select': return selectOption(el, p.value);
      case 'check': return setChecked(el, p.value === undefined ? true : p.value, late);
      case 'press': return press(p.key, el, late);
      case 'hover': return hover(el);
      case 'drag': return drag(el, p);
      case 'scroll': return scroll(el, p.direction || p.value);
      default: throw new Fail('INVALID_ARGUMENT', `Unknown action "${p.action}".`);
    }
  }
  Object.assign(ops, {
    async sendCaptured(p) { return sendCaptured(p && p.transfer); },
    async rect(p) { return rectOf(resolve(p.ref)); },
    async hitTest(p) { return hitTest(resolve(p.ref), p.x, p.y); },
    async viewport() { return { devicePixelRatio, viewport: { width: innerWidth, height: innerHeight }, screen: { x: screenX, y: screenY, outerWidth, outerHeight } }; },
    async focusMark(p) {
      const a = deepActive();
      if (a && a.tagName === 'IFRAME' && a.contentWindow) { a.contentWindow.postMessage({ __ebuFocus: p.number }, '*'); return { within: true }; }
      return { within: false };
    },
    async hasMark(p) { for (let i = 0; i < 3; i++) await tick(); return { marked: focusMarks.has(p.number) }; },
    async typeStart(p) { return typeStart(p); },
    async typeInsert(p) { return typeInsert(p); },
    async typeCheck(p) { return typeCheck(p); },
    async typeEnd(p) { return typeEnd(p); },
    async typeStop() { if (typing) typing.stop = true; return {}; },
    async checkedNow(p) { const el = resolve(p.ref); return { now: checkedState(el) }; },
    async filesShown(p) {
      // A plain file field shows the names itself
      const plain = [...document.querySelectorAll('input[type=file]')].filter(f => f.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && f.offsetWidth > 60 && f.offsetHeight > 10);
      const text = [textNow(), ...plain.flatMap(f => [...f.files].map(x => x.name))].join('\n'); const short = n => n.replace(/\.[^.]+$/, ''); const fields = [...document.querySelectorAll('input[data-ebu-picked]')].filter(f => p.names.length === f.files.length && p.names.every((n, i) => f.files[i].name === n));
      // Chrome makes new file objects with each choice, so the number tells the same file chosen again from one still there
      for (const f of fields) if (!pickedFiles.has(f.files[0])) { pickedFiles.add(f.files[0]); picks++; }
      const held = fields.length ? picks : false; return { held, shown: p.names.filter(n => text.includes(n) || (short(n).length > 3 && text.includes(short(n)))), changes: changesNow(), newText: newLines() };
    },
    async drawn(p) { return drawn(p); },
    async showVideo(p) { return showVideo(p); },
    async playOn() { for (const v of heldVideos) if (v.paused) v.play().catch(() => {}); heldVideos.clear(); return {}; },
    async frameListen(p) { frameOf.set(p.number, frameOf.get(p.number) || null); if (frameOf.size > 50) frameOf.delete(frameOf.keys().next().value); return {}; },
    async frameHello(p) { parent.postMessage({ __ebuFrame: p.number }, '*'); return {}; },
    async frameBox(p) { const el = await frameElement(p.number); if (p.show) bringIntoView(el); return frameBox(el); },
    // Chrome lets a field in another site's frame take focus only once the page around it gave the frame focus
    async frameFocus(p) { (await frameElement(p.number)).focus({ preventScroll: true }); return {}; },
    async frameHit(p) {
      const el = await frameElement(p.number);
      const hit = hitTest(el, p.x, p.y);
      if (!hit.hit) return hit;
      const box = frameBox(el);
      return { hit: true, x: (p.x - box.x) / box.scale, y: (p.y - box.y) / box.scale };
    },
    async focusField(p) {
      const el = textTarget(resolve(p.ref)) || resolve(p.ref);
      bringIntoView(el);
      focusOn(el);
      return { ...rectOf(el), focused: holdsFocus(el), field: describe(el), frameUrl: location.href };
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
      listen();
      const fn = ops[msg.op];
      if (!fn) throw new Fail('INVALID_ARGUMENT', `Unknown page op ${msg.op}.`);
      // late: whether the call no longer waits. A click or a key that has not gone out by then never does
      return { ok: true, build: BUILD, result: await fn(msg.params || {}, () => Date.now() >= (msg.startBy ?? Infinity)) };
    } catch (e) {
      return { ok: false, error: { code: e.code || 'INTERNAL', message: e.message || String(e), ...(e.extra ? { data: e.extra } : {}) } };
    }
  };
})();
