// A page of blocks in one editable group, where the title and each line are parts that never take the focus themselves
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { here, openChrome, read, refOf, servePages, sleep } from './chrome.mjs';

let chrome, site;
before(async () => { site = await servePages([join(here, 'pages')]); // A list of the editor's own holds its blur back for a few seconds here in place of a minute
  chrome = await openChrome({ patch: s => s.replace('LIST_MS = 55000', 'LIST_MS = 4000') }); });
after(async () => { await chrome?.close(); site?.close(); });

const REST = ['First block', 'Second block'];
const act = (id, action, more) => chrome.op('page.act', { id, action, ...more });
const texts = async tab => { await sleep(150); return chrome.main(tab, 'texts()'); };
async function blocks(run, { title = '', visible = false, more = '' } = {}) {
  const tab = await chrome.open(`${site.url}/blocks.html?title=${encodeURIComponent(title)}${more}`, { active: visible });
  try { await run(tab, words => refOf(chrome, tab, words)); } finally { await chrome.closeTab(tab); }
}
const well = r => { assert.equal(r.error, undefined, JSON.stringify(r)); assert.ok(!r.effect.did.mismatch, r.effect.did.note); return r.effect.did; };

for (const visible of [true, false]) test(`fill and typing go into the title or the block meant and leave the rest alone, ${visible ? 'visible' : 'hidden'}`, async () => {
  await blocks(async (tab, ref) => {
    well(await act(tab, 'fill', { ref: await ref('Title'), value: 'My page' }));
    assert.deepEqual(await texts(tab), ['My page', ...REST]);
    well(await act(tab, 'type', { ref: await ref('Title'), text: ' two' }));
    well(await act(tab, 'fill', { ref: await ref('Block 1'), value: 'One line' }));
    well(await act(tab, 'type', { ref: await ref('Block 2'), text: ' and more' }));
    assert.deepEqual(await texts(tab), ['My page two', 'One line', 'Second block and more']);
    well(await act(tab, 'fill', { ref: await ref('Block 1'), value: 'one\ntwo' }));
    assert.deepEqual(await texts(tab), ['My page two', 'one\ntwo', 'Second block and more']);
    well(await act(tab, 'fill', { ref: await ref('Block 1'), value: 'one\n\nthree' }));
    well(await act(tab, 'type', { ref: await ref('Block 2'), text: '\nlast' }));
    assert.deepEqual(await texts(tab), ['My page two', 'one\n\nthree', 'Second block and more\nlast']);
    well(await act(tab, 'type', { ref: await ref('Block 1'), text: ' x\n\ny' }));
    assert.deepEqual(await texts(tab), ['My page two', 'one\n\nthree x\n\ny', 'Second block and more\nlast']);
    well(await act(tab, 'fill', { ref: await ref('Block 1'), value: '' }));
    assert.deepEqual(await texts(tab), ['My page two', '', 'Second block and more\nlast']);
    assert.ok(!(await chrome.main(tab, 'heard')).includes('put back'), 'the page undid nothing');
  }, { title: 'Old', visible });
});

test('a title that takes no second line gets the first, and the result says so', async () => {
  for (const [action, more] of [['fill', { value: 'Top\nBody' }], ['type', { text: 'Top\nBody' }]]) await blocks(async (tab, ref) => {
    const { effect } = await act(tab, action, { ref: await ref('Title'), ...more });
    assert.deepEqual(await texts(tab), ['Top', ...REST]);
    assert.match(effect.did.note, /takes one line, so only the text before the first line break went in. It holds "Top"/);
  });
});

test('Enter makes a new block, with a ref, after a click and after typing, and the next text goes there', async () => {
  for (const [how, line] of [['ref', 'First block'], ['click', 'First block'], ['typing', 'First block!']]) await blocks(async (tab, ref) => {
    const first = await ref('Block 1');
    if (how === 'click') await act(tab, 'click', { ref: first });
    if (how === 'typing') well(await act(tab, 'type', { ref: first, text: '!' }));
    const enter = await act(tab, 'press', { key: 'Enter', ...(how === 'ref' ? { ref: first } : {}) });
    assert.deepEqual(await texts(tab), ['', line, '', 'Second block'], `${how}: ${JSON.stringify(enter)}`);
    assert.equal(enter.effect.changed, true, JSON.stringify(enter.effect));
    assert.match(enter.effect.changes.join(), /The caret is now in another field, textbox "Block 2"/);
    assert.match(await read(chrome, tab), /textbox "Block 2" \(focused\)/);
    well(await act(tab, 'type', { text: 'Next' }));
    assert.deepEqual(await texts(tab), ['', line, 'Next', 'Second block'], how);
  });
});

test('select all stays in the block, and the group itself is no field', async () => {
  await blocks(async (tab, ref) => {
    await act(tab, 'press', { key: 'Control+A', ref: await ref('Block 1') });
    await act(tab, 'press', { key: 'Delete' });
    assert.deepEqual(await texts(tab), ['Title', '', 'Second block']);
    await chrome.main(tab, "(getSelection().removeAllRanges(), root.focus())");
    const none = await act(tab, 'type', { text: 'lost' });
    assert.match(none.error?.message ?? JSON.stringify(none), /Give the ref of the one to type in/);
    assert.deepEqual(await texts(tab), ['Title', '', 'Second block']);
  }, { title: 'Title' });
});

for (const box of ['group', 'editor']) test(`a chat whose message box is an ${box === 'group' ? 'editable group' : 'editor'} hears within 4 s of a step that nobody is there, and goes on at the next`, async () => {
  const tab = await chrome.open(`${site.url}/chat.html?box=${box}`);
  const now = () => chrome.main(tab, '({ box: chat.box.splice(0).map(e => e[1]), there: chat.there, sent: chat.sent, text: document.querySelector("#box").innerText.trim(), hidden: document.hidden })');
  const left = async (step, heard) => {
    const during = await now();
    if (heard) during.box.push('focus', 'focusin'); // it heard them at the step before
    assert.ok(during.box.includes('focus') && during.box.includes('focusin'), `${step}: ${during.box}`);
    await sleep(4000);
    const after = await now();
    const all = [...during.box, ...after.box];
    for (const [came, went] of [['focus', 'blur'], ['focusin', 'focusout'], ['focus', 'window blur']]) assert.ok(all.lastIndexOf(went) > all.lastIndexOf(came), `${step}: ${all}`);
    assert.equal(after.there, false, step);
    assert.ok(after.hidden);
  };
  const ref = await refOf(chrome, tab, 'Message Sam');
  well(await act(tab, 'fill', { ref, value: 'Hello' }));
  await left('a fill');
  well(await act(tab, 'type', { text: ' there' }));
  await left('typing with no ref');
  assert.deepEqual([(await now()).text, (await now()).sent], ['Hello there', []], 'typing sends nothing');
  await act(tab, 'press', { key: 'Enter' });
  assert.deepEqual((await now()).sent, ['Hello there'], 'Enter sends once');
  // Steps that follow at once do not make the page think somebody left and came back
  await act(tab, 'fill', { ref, value: 'one' });
  await now();
  await act(tab, 'type', { text: ' two' });
  assert.deepEqual((await now()).box, []);
  // A menu the text opened stays until it closes by itself, and then the box hears it
  await chrome.main(tab, 'show(true)');
  await left('a step with something unrelated expanded', ['focus']);
  const own = on => chrome.main(tab, `document.querySelector("#box").setAttribute("aria-expanded", ${on})`);
  // A list of the box's own holds it back until it closes, or until the time is up
  for (const closes of [true, false]) {
    await own(true);
    await act(tab, 'type', { text: '!' });
    await sleep(4000);
    assert.equal((await now()).box.at(-1), 'window blur');
    if (closes) await own(false); else await sleep(3200);
    await sleep(300);
    assert.deepEqual((await now()).box, ['blur', 'focusout'], closes ? 'closed' : 'time is up');
  }
  // Enter in the middle of the wait, and after it
  await act(tab, 'type', { text: '?' });
  await sleep(3000);
  await act(tab, 'press', { key: 'Enter' });
  assert.deepEqual((await now()).sent, ['Hello there', 'one two!!?']);
  await act(tab, 'type', { ref, text: 'Bye' });
  await sleep(7500);
  await act(tab, 'press', { key: 'Enter' });
  assert.deepEqual((await now()).sent, ['Hello there', 'one two!!?', 'Bye']);
  await chrome.closeTab(tab);
});

const LINE = /^At the last look only the text before the first line break was in\. .* holds "one"\. Read the page again before pressing Enter, since the break can still come\. In a document, press_key with Enter starts the next line\. In a message box Enter sends$/;
const entersOn = tab => chrome.main(tab, "(window.enters = 0, addEventListener('keydown', e => { if (e.key === 'Enter') enters++; }, true))");

test('lines are pasted in one go, and the answer tells of the blocks the page made of them', async () => {
  for (const [action, key, was] of [['fill', 'value', ''], ['type', 'text', 'First block']]) {
    await blocks(async (tab, ref) => {
      await entersOn(tab);
      const { effect } = await act(tab, action, { ref: await ref('Block 1'), [key]: 'one\n\nthree' });
      assert.deepEqual(await texts(tab), ['', `${was}one`, '', 'three', 'Second block']);
      assert.match(effect.did.note, new RegExp(`Block 1" holds "${was}one", and the page made 2 new blocks after it out of the other lines: "", "three"$`));
      assert.ok(!effect.did.mismatch);
      assert.deepEqual(await chrome.main(tab, '[enters, heard.filter(h => h === "paste").length]'), [0, 1]);
    }, { more: '&paste=blocks' });
    await blocks(async (tab, ref) => {
      const { effect } = await act(tab, action, { ref: await ref('Block 1'), [key]: 'p1\np2\n- [ ] p3' });
      assert.deepEqual(await texts(tab), ['', `${was}p1\np2`, 'p3', 'Second block']);
      assert.match(effect.did.note, /holds ".*p1\\np2", and the page made a new block after it out of the other lines: "p3"\. That is not exactly the text given$/);
    });
  }
});

test('a paste goes nowhere when the page has moved the selection, not even inside the block', async () => {
  for (const visible of [true, false]) for (const away of ['selectAllChildren(leaves()[2])', 'collapse(leaves()[1].firstChild, 3)']) for (const paste of ['', '&paste=ignored']) await blocks(async (tab, ref) => {
    // With a paste that is ignored, the page moves it at the second way. A page out of sight has no timers that short
    await chrome.main(tab, `(window.later = () => { const end = performance.now() + 20, wait = new MessageChannel(); wait.port1.onmessage = () => { if (performance.now() < end) wait.port2.postMessage(0); else getSelection().${away}; }; wait.port2.postMessage(0); },
      document.addEventListener('selectionchange', function moved() {
        if (leafOf(range()?.startContainer) !== leaves()[1] || (${Boolean(paste)} && !heard.includes('paste'))) return;
        document.removeEventListener('selectionchange', moved);
        later();
      }), 1)`);
    const r = await act(tab, 'fill', { ref: await ref('Block 1'), value: 'one\ntwo' });
    const now = await texts(tab);
    assert.equal(now[2], 'Second block', JSON.stringify([paste, away, now, r]));
    if (paste) return; // here only the other block matters: the page may move it a moment before or after the first line
    // On a busy computer the move can come before the paste is even begun, which is refused in other words
    assert.match(r.error?.message ?? JSON.stringify(r), /(The page moved the caret away from|lost focus).*so nothing was typed/);
    assert.deepEqual(now, ['', ...REST]);
    assert.ok(!(await chrome.main(tab, 'heard')).includes('paste'));
  }, { visible, more: paste });
});

test('a selection the page puts elsewhere at once is noticed, and one it sets again with other nodes is the same', async () => {
  const onSelection = (tab, code) => chrome.main(tab, `(document.addEventListener('selectionchange', () => { const leaf = leafOf(range()?.startContainer); if (leaf === leaves()[1]) { ${code} } }), 1)`);
  for (const visible of [true, false]) {
    for (const away of ['collapse(leaf.firstChild, 3)', 'selectAllChildren(leaves()[2])']) for (const value of ['one\ntwo', 'one']) await blocks(async (tab, ref) => {
      await onSelection(tab, `if (!window.once) { once = true; getSelection().${away}; }`);
      const r = await act(tab, 'fill', { ref: await ref('Block 1'), value });
      assert.match(r.error?.message ?? JSON.stringify(r), /(The page moved the caret away from|Block 1" lost focus).*so nothing was typed/);
      assert.deepEqual(await texts(tab), ['', ...REST], away);
      assert.ok(!(await chrome.main(tab, 'heard')).includes('paste'));
    }, { visible });
    // From the element to its text, as an editor does that keeps the selection by the place in its text
    await blocks(async (tab, ref) => {
      await onSelection(tab, `const r = range(), text = leaf.firstChild; if (r.startContainer === leaf && text?.nodeType === 3 && leaf.childNodes.length === 1) {
        window.again = (window.again ?? 0) + 1;
        getSelection().setBaseAndExtent(text, r.startOffset ? text.length : 0, text, r.endOffset ? text.length : 0); }`);
      well(await act(tab, 'fill', { ref: await ref('Block 1'), value: 'one\n\nthree' }));
      well(await act(tab, 'type', { ref: await ref('Block 1'), text: '\nfour' }));
      assert.deepEqual(await texts(tab), ['', 'one\n\nthree\nfour', 'Second block']);
      assert.ok(await chrome.main(tab, 'again') > 0, 'the page did set it again');
    }, { visible });
  }
});

test('a paste the page puts in without saying so goes in once, at once or a second later', async () => {
  for (const late of [0, 1000]) for (const [action, key] of [['fill', 'value'], ['type', 'text']]) {
    const tab = await chrome.open(`${site.url}/chat.html?box=group`);
    await chrome.main(tab, `(window.pastes = 0, box.firstElementChild.style.whiteSpace = 'pre-wrap', box.addEventListener('paste', ev => {
      pastes++;
      const text = ev.clipboardData.getData('text/plain'), el = box.firstElementChild;
      const put = () => { el.textContent = text; getSelection().collapse(el.firstChild, text.length); };
      if (${late}) setTimeout(put, ${late}); else put();
    }), 1)`);
    const { effect } = await act(tab, action, { ref: await refOf(chrome, tab, 'Message Sam'), [key]: 'one\ntwo' });
    assert.deepEqual(await chrome.main(tab, '[pastes, ...[...box.children].map(e => e.innerText.trim())]'), [1, 'one\ntwo', ''], `${late}, ${action}: ${effect.did.note}`);
    assert.ok(!effect.did.mismatch, effect.did.note);
    await chrome.closeTab(tab);
  }
});

test('when the old text stays and the lines stand after it, the answer says so and names the way that works', async () => {
  await blocks(async (tab, ref) => {
    const { effect } = await act(tab, 'fill', { ref: await ref('Block 1'), value: 'one\ntwo' });
    assert.deepEqual(await texts(tab), ['', 'First block', 'one\ntwo', 'Second block']);
    assert.ok(effect.did.mismatch);
    assert.match(effect.did.note, /Block 1" still holds its old text "First block", and the page made a new block after it: "one\\ntwo"\. To replace the old text, use press_key Control\+A with the ref, then Delete, and fill it again\. The new block stays until it is deleted, so delete it too, or the lines are there twice$/);
    await act(tab, 'press', { key: 'Control+A', ref: await ref('Block 1') });
    await act(tab, 'press', { key: 'Delete' });
    well(await act(tab, 'fill', { ref: await ref('Block 1'), value: 'one\ntwo' }));
    assert.deepEqual(await texts(tab), ['', 'one\ntwo', 'one\ntwo', 'Second block'], 'the new block is still there');
    // Typed text leaves the old one where it is, as it should
    const typed = well(await act(tab, 'type', { ref: await ref('Block 2'), text: '\nmore' }));
    assert.match(typed.note, /holds "Second block", and the page made a new block after it: "\\nmore"$/);
  }, { more: '&paste=beside' });
});

test('when nothing takes several lines, the answer says what went in and what Enter does', async () => {
  for (const [action, more] of [['fill', { value: 'one\ntwo' }], ['fill', { value: 'one\n' }]]) await blocks(async (tab, ref) => {
    await entersOn(tab);
    const { effect } = await act(tab, action, { ref: await ref('Block 1'), ...more });
    assert.deepEqual(await texts(tab), ['', 'one', 'Second block']);
    assert.match(effect.did.note, LINE);
    assert.ok(effect.did.mismatch);
    assert.equal(await chrome.main(tab, 'enters'), 0);
    // And in a document that way works
    await act(tab, 'press', { key: 'Enter' });
    well(await act(tab, 'type', { text: 'two' }));
    assert.deepEqual(await texts(tab), ['', 'one', 'two', 'Second block']);
  }, { more: '&paste=ignored' });
  await blocks(async (tab, ref) => {
    const { effect } = await act(tab, 'fill', { ref: await ref('Title'), value: 'one\n' });
    assert.match(effect.did.note, /takes one line, so only the text before the first line break went in\. It holds "one"$/);
  });
});

test('text of several lines never sends a comment, wherever its box stands and whatever it is called', async () => {
  for (const where of ['first', 'last']) await Promise.all([['Escribe algo', ''], ['Escribe algo', '&takes'], ['Write something', ''], ['Write something', '&takes']].map(([label, takes]) => blocks(async (tab, ref) => {
    await entersOn(tab);
    const note = () => chrome.main(tab, 'root.querySelector(".note").innerText.trim()');
    for (const [action, more] of [['fill', { value: 'one\n\ntwo' }], ['type', { text: '\nmore' }]]) {
      const { effect } = await act(tab, action, { ref: await ref(label), ...more });
      if (action === 'fill') assert.equal(await note(), takes ? 'one\n\ntwo' : 'one');
      if (!takes) assert.match(effect.did.note, LINE);
    }
    well(await act(tab, 'fill', { ref: await ref('Block 1'), value: 'a\n\nb' }));
    assert.deepEqual(await texts(tab), ['', 'a\n\nb', 'Second block']);
    assert.deepEqual(await chrome.main(tab, '[sent, enters]'), [[], 0], `${where}, ${label}`);
  }, { more: `&comment=${where}&label=${encodeURIComponent(label)}${takes}` })));
});

test('nor a message, in any language, and a refused line break is never told as one that went in', async () => {
  for (const box of ['sends', 'refuses', 'rewrites']) for (const label of ['Mensaje', 'Write something']) await Promise.all([['fill', { value: 'one\n\nthree' }], ['type', { text: 'one\nthree' }], ['fill', { value: 'one\n' }]].map(async ([action, more]) => {
    const tab = await chrome.open(`${site.url}/chat.html?box=${box}&label=${encodeURIComponent(label)}`);
    await entersOn(tab);
    const { effect } = await act(tab, action, { ref: await refOf(chrome, tab, label), ...more });
    assert.deepEqual(await chrome.main(tab, '[chat.sent, enters, document.querySelector("#box").firstElementChild.innerText.trim()]'), [[], 0, 'one'], `${box}, ${label}, ${action}`);
    assert.match(effect.did.note, LINE);
    assert.ok(effect.did.mismatch);
    await chrome.closeTab(tab);
  }));
});

test('a line break that comes late counts as what is there in the end', async () => {
  for (const [value, note, holds] of [['one\ntwo', /^A line break came late, so only the text up to it went in\. .* holds "one\\n"\. Go on with the rest of the text$/, 'one'], ['one\n', /now holds "one\\n"$/, 'one']]) {
    const tab = await chrome.open(`${site.url}/chat.html?box=late`);
    const { effect } = await act(tab, 'fill', { ref: await refOf(chrome, tab, 'Message Sam'), value });
    assert.match(effect.did.note, note);
    assert.deepEqual(await chrome.main(tab, '[chat.sent, document.querySelector("#box").firstElementChild.innerText.trim()]'), [[], holds]);
    await chrome.closeTab(tab);
  }
});

test('a part that is editable only because its group is, is a part all the same', async () => {
  const tab = await chrome.open(`${site.url}/chat.html?box=inherit`);
  await chrome.main(tab, '([...document.querySelector("#box").children].forEach((e, i) => { e.textContent = ["Body", "Keep subject"][i]; }), 1)');
  const both = () => chrome.main(tab, '[...document.querySelector("#box").children].map(e => e.innerText.trim())');
  well(await act(tab, 'fill', { ref: await refOf(chrome, tab, 'Message Sam'), value: 'New body' }));
  assert.deepEqual(await both(), ['New body', 'Keep subject']);
  // Something inside an editor is not the whole of it
  await chrome.main(tab, '([...document.querySelector("#box").children].forEach(e => e.setAttribute("role", "button")), 1)');
  const refused = await act(tab, 'fill', { ref: await refOf(chrome, tab, 'Subject'), value: 'gone' });
  assert.equal(refused.error?.code, 'NOT_INTERACTABLE', JSON.stringify(refused));
  assert.deepEqual(await both(), ['New body', 'Keep subject']);
  await chrome.closeTab(tab);
});

test('a key with a ref never acts on another block the page moved the caret to', async () => {
  for (const keys of [['Enter'], ['Control+A', 'Delete']]) await blocks(async (tab, ref) => {
    const block = await ref('Block 1');
    await chrome.main(tab, `document.addEventListener('selectionchange', function away() {
      if (leafOf(range()?.startContainer) !== leaves()[1]) return;
      document.removeEventListener('selectionchange', away);
      getSelection().collapse(leaves()[2].firstChild, 3);
    })`);
    const r = await act(tab, 'press', { key: keys[0], ref: block });
    assert.match(r.error?.message ?? JSON.stringify(r), /The page moved the caret away from .*Block 1.*, so no key was sent/);
    assert.deepEqual(await texts(tab), ['', ...REST]);
  });
  // The page moves it on the key itself: what the browser would do then is not done to the other block
  await blocks(async (tab, ref) => {
    await chrome.main(tab, "document.addEventListener('keydown', () => getSelection().selectAllChildren(leaves()[2]))");
    const r = await act(tab, 'press', { key: 'Delete', ref: await ref('Block 1') });
    assert.equal(r.effect.did.emulated, 'nothing, the page moved focus first', JSON.stringify(r));
    assert.deepEqual(await texts(tab), ['', ...REST]);
  });
});
