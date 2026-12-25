// Text in real editors, compared with what the editor's own model holds, in a visible tab and in one Chrome hides
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { here, openChrome, refOf, servePages, sleep } from './chrome.mjs';

const dir = join(here, 'editors');
const EDITORS = ['slate', 'slateRich', 'chat', 'lexical', 'lexicalPlain', 'prosemirror', 'draft', 'quill', 'plain'];
const TEXTS = {
  short: 'Hello  there, Zoë 👋🏽 שלום',
  lines: 'First line\n\n  indented  twice\nlast ünïcode 😀\n\n\nafter two blanks',
  long: Array.from({ length: 12 }, (_, i) => `Line ${i + 1}: the quick brown fox, "quoted" & <tagged>`).join('\n'),
};
let chrome, site;
before(async () => {
  assert.ok(existsSync(join(dir, 'editors.bundle.js')), 'run npm ci and npm run build in tests/extension/editors first');
  site = await servePages([dir]);
  chrome = await openChrome();
});
after(async () => { await chrome?.close(); site?.close(); });

const model = tab => chrome.main(tab, 'fixture.model()');
const norm = t => t.replace(/\u00a0/g, ' ');
async function editor(name, { visible = false, query = '' } = {}) {
  const tab = await chrome.open(`${site.url}/?editor=${name}${query}`, { active: visible });
  assert.equal(await chrome.main(tab, 'document.visibilityState'), visible ? 'visible' : 'hidden');
  return { tab, ref: await refOf(chrome, tab, 'Message') };
}
const fill = (tab, ref, value) => chrome.op('page.act', { id: tab, action: 'fill', ref, value });
const type = (tab, text, ref) => chrome.op('page.act', { id: tab, action: 'type', text, ...(ref ? { ref } : {}) });

for (const visible of [true, false]) for (const name of EDITORS) {
  test(`${name}, ${visible ? 'visible' : 'hidden'}: fill replaces the text exactly, and typing adds at the caret`, async () => {
    const { tab, ref } = await editor(name, { visible, query: '&start=old%20words' });
    for (const [kind, text] of Object.entries(TEXTS)) {
      const r = await fill(tab, ref, text);
      assert.ok(!r.error, JSON.stringify(r.error));
      await sleep(150);
      assert.equal(norm(await model(tab)), text, `${kind} by ${r.effect.did.how}: ${r.effect.did.note}`);
      assert.ok(!r.effect.did.mismatch, `${kind}: ${r.effect.did.note}`);
    }
    await fill(tab, ref, 'Start');
    const more = await type(tab, ' and more');
    assert.equal(norm(await model(tab)), 'Start and more', JSON.stringify(more));
    const cleared = await fill(tab, ref, '');
    assert.equal(await model(tab), '', JSON.stringify(cleared));
    assert.deepEqual(await chrome.main(tab, 'fixture.sent'), [], 'nothing was sent');
    // The ref still works after all these edits
    assert.ok(!(await fill(tab, ref, 'again')).error);
    await chrome.closeTab(tab);
  });
}

for (const visible of [true, false]) test(`a message box, ${visible ? 'visible' : 'hidden'}: typing sends nothing, and Enter sends once, also after a pause`, async () => {
  const { tab, ref } = await editor('chat', { visible });
  const sent = () => chrome.main(tab, 'fixture.sent');
  for (const [i, pause] of [0, 3000].entries()) {
    await fill(tab, ref, TEXTS.lines);
    for (const text of ['one\n\nthree', TEXTS.lines]) { await fill(tab, ref, 'x'); await type(tab, text); assert.equal(norm(await model(tab)), `x${text}`); }
    await fill(tab, ref, 'one\n\nthree');
    assert.equal(await model(tab), 'one\n\nthree');
    await fill(tab, ref, 'Hello');
    await sleep(pause);
    await type(tab, ' there');
    assert.deepEqual(await sent(), Array(i).fill('Hello there'), 'typing');
    await sleep(pause);
    await chrome.op('page.act', { id: tab, action: 'press', key: 'Enter' });
    await sleep(300);
    assert.deepEqual(await sent(), Array(i + 1).fill('Hello there'), 'Enter');
  }
  await chrome.closeTab(tab);
});

// What sites do with a paste. Text goes in once or not at all, and the result says which.
const TEXT = 'one line\nand another';
const LONG = 'Long enough for a paste. '.repeat(6).trim();
async function pasted(mode, text = TEXT, name = 'lexical') {
  const { tab, ref } = await editor(name, { query: `&start=old&paste=${mode}` });
  const { effect } = await fill(tab, ref, text);
  await sleep(1500);
  const out = { tab, did: effect.did, model: await model(tab), pastes: (await chrome.main(tab, 'fixture.events')).filter(e => e.startsWith('paste')).length, chips: await chrome.main(tab, "document.querySelectorAll('.chip').length") };
  await chrome.closeTab(tab);
  return out;
}

test('a paste the page leaves alone goes in as the browser would put it, unless the editor cancels that too', async () => {
  const r = await pasted('ignored', TEXT, 'quill');
  assert.deepEqual([r.model, r.pastes, r.did.mismatch], [TEXT, 1, undefined], r.did.note);
  // Typing the text after a step the editor cancelled could put it in twice
  const refused = await pasted('ignored');
  assert.deepEqual([refused.model, refused.pastes, refused.did.unchanged], ['old', 1, true]);
  assert.match(refused.did.note, /unchanged, though the page took the input.*read the page before typing again/);
});
test('a page that takes a paste and shows nothing is not typed into as well', async () => {
  const r = await pasted('cancelled');
  assert.equal(r.model, 'old');
  assert.equal(r.did.unchanged, true);
  assert.match(r.did.note, /unchanged, though the page took the input/);
});
test('a paste the page cut short or changed is reported as it reads', async () => {
  const cut = await pasted('partial', LONG);
  assert.equal(cut.model, LONG.slice(0, 10));
  assert.match(cut.did.note, /only the first 10 of the 149 characters/);
  const changed = await pasted('transformed', LONG);
  assert.equal(changed.model, LONG.toUpperCase());
  assert.match(changed.did.note, /and they differ: "LONG ENOUGH/);
  assert.equal(cut.pastes + changed.pastes, 2, 'each was pasted once');
});
test('a paste that became an attachment is said to be one, and is not repeated', async () => {
  const r = await pasted('attachment');
  assert.deepEqual([r.model, r.chips, r.pastes], ['old', 1, 1]);
  assert.match(r.did.note, /added something beside it/);
});
test('a paste the page shows a second later goes in once', async () => {
  const r = await pasted('delayed', LONG);
  assert.deepEqual([r.model, r.pastes, r.did.mismatch], [LONG, 1, undefined]);
});
