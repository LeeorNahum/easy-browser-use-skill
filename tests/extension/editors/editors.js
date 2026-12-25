// Real editors on one page, chosen by ?editor=. Each gives window.fixture:
//   model()   the text the editor itself holds, one line per block or line break
//   sent      what a chat box sent, one entry per message
//   events    keys and pastes the page saw
//   keys      each key event with its codes
//   reset(t)  puts the editor back to this text, and place(n) the caret behind its first n characters
//   before()  the text before the caret, without line breaks
// ?paste= makes the page treat a paste the way some sites do. ?start= is the text it opens with.
import React, { useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { Editor as SlateEditor, Node, Transforms, createEditor } from 'slate';
import { withHistory } from 'slate-history';
import { Editable, Slate, withReact } from 'slate-react';
import { $createLineBreakNode, $createParagraphNode, $createTextNode, $getRoot, createEditor as createLexical } from 'lexical';
import { registerRichText } from '@lexical/rich-text';
import { registerPlainText } from '@lexical/plain-text';
import { createEmptyHistoryState, registerHistory } from '@lexical/history';
import { EditorState as PMState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { schema } from 'prosemirror-schema-basic';
import { keymap } from 'prosemirror-keymap';
import { baseKeymap } from 'prosemirror-commands';
import Draft from 'draft-js';
import Quill from 'quill';

const params = new URLSearchParams(location.search);
const which = params.get('editor');
const start = params.get('start') || '';
const host = document.getElementById('host');
const fixture = (window.fixture = { events: [], keys: [], sent: [], model: () => null });
const h = React.createElement;
const lines = text => text.split('\n');

function slate({ rich = false, chat = false }) {
  const editor = withHistory(withReact(createEditor()));
  const initial = lines(start).map((text, i) => ({ type: 'paragraph', children: rich && !i ? [{ text: 'This is ' }, { text: 'rich', bold: true }, { text: ' text' }] : [{ text }] }));
  fixture.model = () => editor.children.map(n => Node.string(n)).join('\n');
  const reset = () => { Transforms.delete(editor, { at: SlateEditor.range(editor, []) }); };
  function App() {
    const value = useMemo(() => initial, []);
    return h(Slate, { editor, initialValue: value },
      h(Editable, {
        role: 'textbox', 'aria-label': 'Message', placeholder: 'Write something',
        renderLeaf: p => h('span', { ...p.attributes, style: p.leaf.bold ? { fontWeight: 'bold' } : {} }, p.children),
        onKeyDown: chat ? e => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          if (e.shiftKey) editor.insertText('\n'); else { fixture.sent.push(fixture.model()); reset(); }
        } : undefined,
      }));
  }
  createRoot(host).render(h(App));
  fixture.reset = text => { SlateEditor.withoutNormalizing(editor, () => { Transforms.deselect(editor); while (editor.children.length) Transforms.removeNodes(editor, { at: [0] }); Transforms.insertNodes(editor, lines(text).map(t => ({ type: 'paragraph', children: [{ text: t }] })), { at: [0] }); }); };
}

function lexical(register) {
  const el = Object.assign(document.createElement('div'), { contentEditable: 'true' });
  el.setAttribute('role', 'textbox'); el.setAttribute('aria-label', 'Message'); host.append(el);
  const editor = createLexical({ namespace: 'fixture', onError: e => { fixture.events.push(`error ${e.message}`); } });
  editor.setRootElement(el); register(editor); registerHistory(editor, createEmptyHistoryState(), 300);
  const put = text => editor.update(() => {
    const root = $getRoot(); root.clear();
    for (const line of lines(text)) { const p = $createParagraphNode(); if (line) p.append($createTextNode(line)); root.append(p); }
  }, { discrete: true });
  put(start); fixture.reset = put;
  fixture.model = () => editor.getEditorState().read(() => $getRoot().getChildren().map(n => n.getTextContent()).join('\n'));
  void $createLineBreakNode;
}

function prosemirror() {
  const state = text => PMState.create({ doc: schema.node('doc', null, lines(text).map(t => schema.node('paragraph', null, t ? [schema.text(t)] : []))), plugins: [keymap(baseKeymap)] });
  const view = new EditorView(host, { state: state(start), attributes: { role: 'textbox', 'aria-label': 'Message' } });
  fixture.reset = text => view.updateState(state(text));
  fixture.model = () => { const out = []; view.state.doc.forEach(n => out.push(n.textBetween(0, n.content.size, '\n', '\n'))); return out.join('\n'); };
}

function draft() {
  let state = Draft.EditorState.createWithContent(Draft.ContentState.createFromText(start));
  function App() {
    const [value, set] = React.useState(state); state = value;
    fixture.reset = text => { state = Draft.EditorState.createWithContent(Draft.ContentState.createFromText(text)); set(state); };
    return h(Draft.Editor, { editorState: value, onChange: s => { state = s; set(s); }, ariaLabel: 'Message', role: 'textbox' });
  }
  fixture.model = () => state.getCurrentContent().getPlainText('\n');
  createRoot(host).render(h(App));
}

function quill() {
  const el = document.createElement('div'); host.append(el);
  const q = new Quill(el, { theme: undefined }); if (start) q.setText(start);
  q.root.setAttribute('role', 'textbox'); q.root.setAttribute('aria-label', 'Message');
  fixture.reset = text => q.setText(text);
  fixture.model = () => q.getText().replace(/\n$/, '');
}

// No framework: the browser edits the DOM, so what it shows is its model
function plain() {
  const el = Object.assign(document.createElement('div'), { contentEditable: 'true', id: 'plain' });
  el.setAttribute('role', 'textbox'); el.setAttribute('aria-label', 'Message');
  el.style.whiteSpace = 'pre-wrap'; el.textContent = start; host.append(el);
  fixture.reset = text => { el.textContent = text; };
  fixture.model = () => el.innerText.replace(/\n$/, '');
}

function field(tag) {
  const el = Object.assign(document.createElement(tag), { id: 'field' });
  el.setAttribute('aria-label', 'Message'); host.append(el);
  fixture.reset = text => { el.value = text; }; fixture.reset(start);
  fixture.model = () => el.value;
}

({
  slate: () => slate({}), slateRich: () => slate({ rich: true }), chat: () => slate({ chat: true }),
  lexical: () => lexical(registerRichText), lexicalPlain: () => lexical(registerPlainText), prosemirror, draft, quill, plain, textarea: () => field('textarea'), input: () => field('input'),
})[which]();

const JUNK = /[\u200b\ufeff]/g;
const box = () => document.querySelector('#field, [contenteditable=true]');
fixture.place = n => {
  const el = box(); el.focus();
  if (el.id === 'field') { el.setSelectionRange(n, n); return; }
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let left = n, t; (t = walk.nextNode());) {
    if (!t.data.replace(JUNK, '').trim() && !t.data.includes(' ')) continue;
    if (left <= t.length) { getSelection().collapse(t, left); return; }
    left -= t.length;
  }
};
fixture.before = () => {
  const el = box();
  if (el.id === 'field') return el.value.slice(0, el.selectionStart).replace(/\n/g, '');
  const s = getSelection(); if (!s.rangeCount || !el.contains(s.anchorNode)) return null;
  const r = document.createRange(); r.selectNodeContents(el); r.setEnd(s.anchorNode, s.anchorOffset);
  return r.toString().replace(JUNK, '').replace(/\u00a0/g, ' ').replace(/\n/g, '') + (s.isCollapsed ? '' : ' (and a selection)');
};
for (const type of ['keydown', 'keypress', 'keyup']) addEventListener(type, e => { fixture.keys.push({ type, key: e.key, code: e.code, keyCode: e.keyCode, shift: e.shiftKey }); }, true);
for (const type of ['keydown', 'paste', 'beforeinput']) {
  addEventListener(type, e => { fixture.events.push(type === 'paste' ? `paste ${e.clipboardData?.getData('text/plain').length}` : `${type} ${e.key || e.inputType}`); }, true);
}

// Sites that do something else with a paste, before the editor sees it
const mode = params.get('paste');
if (mode) {
  addEventListener('paste', e => {
    const text = e.clipboardData.getData('text/plain');
    e.stopImmediatePropagation();
    if (mode === 'ignored') return;
    e.preventDefault();
    if (mode === 'cancelled') return;
    if (mode === 'attachment') {
      const chip = Object.assign(document.createElement('div'), { className: 'chip', textContent: `message.txt ${text.length} bytes` });
      document.getElementById('attachments').append(chip); return;
    }
    const put = t => document.execCommand('insertText', false, t);
    if (mode === 'partial') put(text.slice(0, 10));
    if (mode === 'transformed') put(text.toUpperCase());
    if (mode === 'delayed') setTimeout(() => put(text), 1200);
  }, true);
}
document.title = `${which} ready`;
