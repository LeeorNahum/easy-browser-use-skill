// The same exact check on the editors' own public demos, visible and hidden. It needs the network, so it is run by
// hand: node tests/extension/demos.mjs
import { openChrome, read, sleep } from './chrome.mjs';

// How each demo's own model reads, found from inside the page
const fiber = (el, test) => `(() => { const el = ${el}; for (let f = el[Object.keys(el).find(k => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'))]; f; f = f.return) { const p = f.memoizedProps; if (p && (${test})) return p; } })()`;
const slate = `(() => { const text = n => n.text ?? n.children.map(text).join(''); return ${fiber("document.querySelector('[data-slate-editor]')", 'p.editor && p.editor.children')}.editor.children.map(text).join('\\n'); })()`;
const DEMOS = {
  'Slate, plain text': { url: 'https://www.slatejs.org/examples/plaintext', at: '[data-slate-editor]', model: slate },
  'Slate, rich text': { url: 'https://www.slatejs.org/examples/richtext', at: '[data-slate-editor]', model: slate },
  Lexical: { url: 'https://playground.lexical.dev/?isCollab=false&emptyEditor=true', at: '[data-lexical-editor]', model: "(() => { const text = n => n.type === 'linebreak' ? '\\n' : n.text ?? (n.children || []).map(text).join(''); return document.querySelector('[data-lexical-editor]').__lexicalEditor.getEditorState().toJSON().root.children.map(text).join('\\n'); })()" },
  ProseMirror: { url: 'https://prosemirror.net/examples/basic/', at: '.ProseMirror', model: "(() => { const out = []; document.querySelector('.ProseMirror').pmViewDesc.node.forEach(n => out.push(n.textBetween(0, n.content.size, '\\n', '\\n'))); return out.join('\\n'); })()" },
  Draft: { url: 'https://draftjs.org/', at: '.public-DraftEditor-content', model: "(() => { const el = document.querySelector('.public-DraftEditor-content'); for (let f = el[Object.keys(el).find(k => /^__react(Fiber|InternalInstance)/.test(k))]; f; f = f.return) if (f.stateNode?._latestEditorState) return f.stateNode._latestEditorState.getCurrentContent().getPlainText('\\n'); })()" },
  Quill: { url: 'https://quilljs.com/', at: '.ql-editor', model: "window.Quill.find(document.querySelector('.ql-editor').parentElement).getText()" },
};
const TEXTS = { short: 'Hello  there, Zoë 👋🏽 שלום', lines: 'First line\n\n  indented  twice\nlast ünïcode 😀\n\n\nafter two blanks' };
const only = process.argv.slice(2);
const chrome = await openChrome({ args: ['--screen-info={1920x1200}', '--window-size=1600,1000'] });
await chrome.js(`await chrome.windows.update(${chrome.window}, { left: 0, top: 0, width: 1600, height: 1000 })`); // Draft shows its editor only on a wide page
let failed = 0;
for (const [name, demo] of Object.entries(DEMOS)) for (const visible of [true, false]) {
  if (only.length && !only.some(o => name.toLowerCase().includes(o.toLowerCase()))) continue;
  const tab = await chrome.open(demo.url, { active: visible });
  let line = `${name}, ${visible ? 'visible' : 'hidden'}:`;
  try {
    for (let i = 0; i < 60 && !(await chrome.main(tab, `Boolean(document.querySelector('${demo.at}'))`)); i++) await sleep(250);
    await sleep(1500);
    line += ` (${await chrome.main(tab, 'document.visibilityState')})`;
    await chrome.main(tab, `document.querySelector('${demo.at}').scrollIntoView({ block: 'center' })`);
    // The ref on the editor itself
    await read(chrome, tab);
    const ref = await chrome.js(`const [r] = await chrome.scripting.executeScript({ target: { tabId: ${tab} }, args: ['${demo.at}'], func: async at => { const mark = document.querySelector(at); const { result } = await globalThis.__ebu.handle({ op: 'read', params: { mode: 'snapshot', maxChars: 60000 } }); for (const [, ref] of result.text.matchAll(/\\[(\\w+)\\] textbox/g)) { const { result: box } = await globalThis.__ebu.handle({ op: 'rect', params: { ref } }); const m = mark.getBoundingClientRect(); if (Math.abs(box.rect.x - m.x) < 2 && Math.abs(box.rect.width - m.width) < 2 && Math.abs(box.rect.y - m.y) < 2) return ref; } return null; } }); return r.result;`);
    if (!ref) throw new Error('the editor has no reference');
    // The last goes on at the caret after the page has heard that nobody is there any more
    for (const [kind, text] of [...Object.entries(TEXTS), ['later', `${TEXTS.short} and more`]]) {
      if (kind === 'later') { await chrome.op('page.act', { id: tab, action: 'fill', ref, value: TEXTS.short }); await sleep(3000); }
      const r = await chrome.op('page.act', { id: tab, ...(kind === 'later' ? { action: 'type', text: ' and more' } : { action: 'fill', ref, value: text }) });
      if (r.error) throw new Error(`${kind}: ${r.error.message}`);
      await sleep(400);
      const now = String(await chrome.main(tab, demo.model)).replace(/\u00a0/g, ' ').replace(/\n$/, '');
      const exact = now === text;
      if (!exact || r.effect.did.mismatch) failed++;
      line += ` ${kind} ${exact ? 'exact' : `NOT EXACT ${JSON.stringify(now.slice(0, 120))}`} by ${r.effect.did.how}${r.effect.did.mismatch === exact ? ' BUT REPORTED OTHERWISE' : ''}.`;
    }
  } catch (e) { failed++; line += ` FAILED ${e.message.slice(0, 200)}`; }
  console.log(line);
  await chrome.closeTab(tab);
}
await chrome.close();
process.exit(failed ? 1 : 0);
