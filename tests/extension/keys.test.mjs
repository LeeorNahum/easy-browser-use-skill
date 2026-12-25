// Every character of a US keyboard typed at every place in real editors. An editor that goes by a key's number takes a
// wrong one for another key: with 46 for "." it deletes, with 39 for "'" it moves the caret.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { here, openChrome, refOf, servePages, sleep } from './chrome.mjs';

const EDITORS = ['prosemirror', 'slate', 'lexical', 'draft', 'quill', 'plain', 'textarea', 'input'];
// What the keyboard sends: the key's code and number, what it writes, and what it writes with Shift
const KEYS = `Space 32|Backquote 192 \` ~|Digit1 49 1 !|Digit2 50 2 @|Digit3 51 3 #|Digit4 52 4 $|Digit5 53 5 %|Digit6 54 6 ^|Digit7 55 7 &|Digit8 56 8 *|Digit9 57 9 (|Digit0 48 0 )|Minus 189 - _|Equal 187 = +
KeyQ 81 q Q|KeyW 87 w W|KeyE 69 e E|KeyR 82 r R|KeyT 84 t T|KeyY 89 y Y|KeyU 85 u U|KeyI 73 i I|KeyO 79 o O|KeyP 80 p P|BracketLeft 219 [ {|BracketRight 221 ] }|Backslash 220 \\ PIPE
KeyA 65 a A|KeyS 83 s S|KeyD 68 d D|KeyF 70 f F|KeyG 71 g G|KeyH 72 h H|KeyJ 74 j J|KeyK 75 k K|KeyL 76 l L|Semicolon 186 ; :|Quote 222 ' "
KeyZ 90 z Z|KeyX 88 x X|KeyC 67 c C|KeyV 86 v V|KeyB 66 b B|KeyN 78 n N|KeyM 77 m M|Comma 188 , <|Period 190 . >|Slash 191 / ?`;
const SENT = {};
for (const line of KEYS.split(/[|\n]/)) {
  const [code, number, plain = ' ', shifted] = line.split(' ');
  SENT[plain] = { code, keyCode: Number(number), shift: false };
  if (shifted) SENT[shifted.replace('PIPE', '|')] = { code, keyCode: Number(number), shift: true };
}
const COMPOSED = ['é', 'ñ', '€', '’', '…', '😀'];
for (const ch of COMPOSED) SENT[ch] = { code: '', keyCode: 229, shift: false };
const norm = t => t.replace(/\u00a0/g, ' ');

let chrome, site;
before(async () => {
  assert.equal(Object.keys(SENT).length, 95 + COMPOSED.length);
  for (let c = 32; c < 127; c++) assert.ok(SENT[String.fromCharCode(c)], String.fromCharCode(c));
  site = await servePages([join(here, 'editors')]);
  chrome = await openChrome();
  // One character at one place, by one way, all of it in the page
  await chrome.js(`globalThis.__one = async (tab, way, ch, text, at, wait) => {
    const main = (func, args) => chrome.scripting.executeScript({ target: { tabId: tab }, world: 'MAIN', args, func }).then(([r]) => r.result);
    const place = async (text, at, wait) => {
      document.activeElement?.blur(); fixture.reset(text);
      for (let i = 0; i < 100 && fixture.model() !== text; i++) await new Promise(r => setTimeout(r, 5));
      await new Promise(r => setTimeout(r, 5)); fixture.place(at); await new Promise(r => setTimeout(r, wait)); fixture.keys.length = 0;
    };
    await main(place, [text, at, wait]);
    const [{ result: did }] = await chrome.scripting.executeScript({ target: { tabId: tab }, args: [way, ch], func: async (way, ch) => {
      const ask = async (op, params) => { const r = await globalThis.__ebu.handle({ op, params }); if (!r.ok) throw new Error(r.error.message); return r.result; };
      try {
        if (way === 'key') return await ask('act', { action: 'press', key: ch });
        const f = await ask('typeStart', { replace: way === 'fill' });
        await ask('typeInsert', { text: ch, how: f.pasteOnly ? 'paste' : 'keys', run: f.run, until: Date.now() + 10000 });
        return { ...await ask('typeCheck', { text: ch, run: f.run }), pasted: f.pasteOnly };
      } catch (e) { return { error: e.message }; }
    } });
    const want = way === 'fill' ? ch : text.slice(0, at) + ch + text.slice(at);
    return { ch, want, did, ...await main(async want => {
      const now = () => fixture.model().replace(/\\u00a0/g, ' ');
      for (let i = 0; i < 60 && now() !== want; i++) await new Promise(r => setTimeout(r, 5));
      return { model: now(), before: fixture.before(), keys: fixture.keys.splice(0) };
    }, [want]) };
  }; return 1`);
});
after(async () => { await chrome?.close(); site?.close(); });

const model = tab => chrome.main(tab, 'fixture.model()').then(norm);
async function inWindow(name, run, { start = '', visible = true } = {}) {
  const windowId = await chrome.js("return (await chrome.windows.create({ url: 'about:blank', focused: false, width: 900, height: 700 })).id");
  const tab = await chrome.open(`${site.url}/?editor=${name}&start=${encodeURIComponent(start)}`, { active: visible, windowId });
  try { await run(tab); } finally { await chrome.js(`await chrome.windows.remove(${windowId}); return 1`); }
}

async function everyKey(name) {
  await inWindow(name, async tab => {
    await chrome.op('page.read', { id: tab });
    const two = name === 'input' ? 'ab cd' : 'ab cd\nnext';
    for (const [way, text, at] of [...['text', 'key'].flatMap(way => [[way, two, 0], [way, two, 1], [way, two, 5], ...(name === 'input' ? [] : [[way, 'ab cd', 5]])]), ['fill', two, 1]]) {
      // Slate looks where the caret is ten times a second
      const all = await chrome.js(`const out = []; for (const ch of ${JSON.stringify(Object.keys(SENT))}) out.push(await __one(${tab}, '${way}', ch, ${JSON.stringify(text)}, ${at}, ${name === 'slate' ? 115 : 8})); return out`);
      const wrong = [], told = keys => keys.map(k => [k.type, k.key, k.code, k.keyCode, k.shift ? 'Shift' : ''].join(' ')).join(', ');
      for (const r of all) {
        const { code, keyCode, shift } = SENT[r.ch], one = { key: r.ch, code, keyCode, shift };
        const held = { key: 'Shift', code: 'ShiftLeft', keyCode: 16 }, own = r.ch.length === 1 ? [{ type: 'keypress', ...one, keyCode: r.ch.charCodeAt(0) }] : [];
        const events = [...(shift ? [{ type: 'keydown', ...held, shift: true }] : []), { type: 'keydown', ...one }, ...own, { type: 'keyup', ...one }, ...(shift ? [{ type: 'keyup', ...held, shift: false }] : [])];
        const caret = (way === 'fill' ? '' : text.slice(0, at)) + r.ch;
        if (r.did.error) wrong.push(`${r.ch} said ${r.did.error}`);
        else if (r.model !== r.want) wrong.push(`${r.ch} left ${JSON.stringify(r.model)}`);
        else if (r.before !== caret) wrong.push(`${r.ch} left the caret after ${JSON.stringify(r.before)}`);
        else if (!r.did.pasted && told(r.keys) !== told(events)) wrong.push(`${r.ch} sent ${told(r.keys)}`);
      }
      assert.equal(wrong.length, 0, `${name}, ${way} at ${at} of ${JSON.stringify(text)}: ${wrong.slice(0, 6).join(' | ')}`);
    }
  });
}
// Slate takes as long as all the others together
for (const names of [['slate'], ['prosemirror', 'lexical', 'draft'], ['quill', 'plain', 'textarea', 'input']]) {
  test(`each character goes in where the caret is, with the events of its key: ${names.join(', ')}`, async () => { for (const name of names) await everyKey(name); });
}

const SENTENCES = ["don't, 50% off", "Dr. O'Neil's plan (v2.0) - 100% & more!", 'https://example.com/a?b=1#c', 'Café “déjà vu” costs 3€ 😀.', 'Why? "Because."'];
const LONG = "It's 100% sure: this one is longer than a hundred characters, since then it goes in another way, isn't it? (Yes.)";
const act = (id, action, more) => chrome.op('page.act', { id, action, ...more });
for (const visible of [true, false]) test(`sentences are exact by fill and by typing, ${visible ? 'visible' : 'hidden'}`, async () => {
  assert.ok(LONG.length > 100);
  await Promise.all([['slate', 'chat', 'lexical'], ['prosemirror', 'draft', 'quill'], ['plain', 'textarea', 'input']].map(async names => {
    for (const name of names) await inWindow(name, async tab => {
      const ref = await refOf(chrome, tab, 'Message');
      const holds = async (r, want, what) => {
        assert.equal(r.error, undefined, JSON.stringify(r.error));
        for (let i = 0; i < 40 && await model(tab) !== want; i++) await sleep(50);
        assert.equal(await model(tab), want, `${name}, ${what}: ${r.effect.did.note}`);
        assert.ok(!r.effect.did.mismatch, `${name}, ${what}: ${r.effect.did.note}`);
      };
      for (const text of [...SENTENCES, LONG]) {
        await holds(await act(tab, 'fill', { ref, value: text }), text, 'fill');
        assert.equal(await chrome.main(tab, 'fixture.before()'), text, `${name}: the caret stands at the end`);
        await holds(await act(tab, 'type', { text: ` ${text}` }), `${text} ${text}`, 'typed at the end');
        await holds(await act(tab, 'fill', { ref, value: 'ab cd' }), 'ab cd', 'fill');
        await chrome.main(tab, 'fixture.place(3)');
        await sleep(150);
        await holds(await act(tab, 'type', { text }), `ab ${text}cd`, 'typed in the middle');
        assert.equal(await chrome.main(tab, 'fixture.before()'), `ab ${text}`, `${name}: the caret stands after it`);
      }
      // A key that needed Shift leaves nothing behind that changes what comes next
      if (name !== 'input') { await act(tab, 'fill', { ref, value: 'Why?' }); await holds(await act(tab, 'fill', { ref, value: 'one\n\n  two' }), 'one\n\n  two', 'lines after Shift'); }
      assert.deepEqual(await chrome.main(tab, 'fixture.sent'), []);
    }, { visible });
  }));
});

test('a key is the character it writes, a shortcut stays one, and a name nobody knows is refused', async () => {
  await inWindow('plain', async tab => {
    await chrome.op('page.read', { id: tab });
    const press = async key => {
      await chrome.main(tab, "(fixture.reset('ab cd'), fixture.place(1), fixture.keys.length = 0, 1)");
      const r = await act(tab, 'press', { key });
      return { r, text: await model(tab), down: (await chrome.main(tab, 'fixture.keys')).find(k => k.type === 'keydown' && k.key !== 'Shift') };
    };
    for (const [key, ch] of [[' ', ' '], ['Space', ' '], ['Shift+Space', ' '], ['+', '+'], ['Plus', null], ['Period', '.'], ['quote', "'"], ['Shift+?', '?'], ['Shift+a', 'A'], ['Shift+1', '!'], ['Shift+/', '?'], ['Shift+A', 'A'], ['é', 'é'], ['😀', '😀']]) {
      const { r, text } = await press(key);
      if (ch === null) { assert.match(r.error?.message, /There is no key of that name, so none was sent\. Give the character itself/); assert.equal(text, 'ab cd'); } else assert.equal(text, `a${ch}b cd`, `${key}: ${JSON.stringify(r)}`);
    }
    for (const key of ['Control++', 'Control+.', "Control+'", 'Alt+=']) {
      const { r, text, down } = await press(key);
      assert.equal(r.error, undefined, JSON.stringify(r));
      assert.equal(text, 'ab cd', `${key} writes nothing`);
      assert.equal(down.keyCode, SENT[key.slice(key.indexOf('+') + 1)].keyCode);
    }
    for (const [key, sent] of [['Control+Shift+a', { key: 'A', code: 'KeyA', keyCode: 65, shift: true }], ['Control+Shift+1', { key: '!', code: 'Digit1', keyCode: 49, shift: true }], ['Control+a', { key: 'a', code: 'KeyA', keyCode: 65, shift: false }]]) {
      const { type, ...down } = (await press(key)).down;
      assert.deepEqual(down, sent, key);
    }
    const f5 = (await press('F5')).down;
    assert.deepEqual([f5.key, f5.code, f5.keyCode], ['F5', 'F5', 116]);
    assert.equal((await press('pageup')).down.keyCode, 33);
    for (const key of ['Perod', 'Control+Nothing']) assert.equal((await press(key)).r.error?.code, 'INVALID_ARGUMENT');
  });
});

test('a caret key says whether the caret moved, also with Control', async () => {
  for (const name of EDITORS) await inWindow(name, async tab => {
    const end = name === 'input' ? 'ab cd' : 'ab cdnext', ref = await refOf(chrome, tab, 'Message');
    await act(tab, 'press', { key: 'Home', ref });
    for (const [key, at] of [['Control+Home', ''], ['Control+End', end], ['Control+Home', ''], ['End', 'ab cd'], ['ArrowLeft', 'ab c']]) {
      const was = await chrome.main(tab, 'fixture.before()'), r = await act(tab, 'press', { key });
      await sleep(150);
      const now = await chrome.main(tab, 'fixture.before()');
      assert.equal(now, at, `${name}, ${key}: ${JSON.stringify(r)}`);
      if (was !== now) assert.ok(r.effect.changes?.includes('The caret moved'), `${name}, ${key}: ${JSON.stringify(r)}`);
    }
    await act(tab, 'press', { key: 'Control+End' });
    const still = await act(tab, 'press', { key: 'Control+End' });
    assert.ok(still.effect.changes?.includes('The caret did not move'), `${name}: ${JSON.stringify(still)}`);
    assert.equal(still.effect.changed, false);
  }, { start: name === 'input' ? 'ab cd' : 'ab cd\nnext' });
});

test('a character the page keeps for itself is told, in a text of any length', async () => {
  await inWindow('plain', async tab => {
    const ref = await refOf(chrome, tab, 'Message');
    await chrome.main(tab, "(addEventListener('beforeinput', e => { if (e.data === '.' || (e.data ?? e.dataTransfer?.getData('text/plain') ?? '').length > 60) e.preventDefault(); }, true), 1)");
    for (const [action, text, note] of [['fill', 'All. Done.', /holds 8 characters after 10 characters were filled in, and they differ: "All Done"/], ['type', '. And.', /characters after 6 characters were typed, and they differ/], ['fill', LONG, /is unchanged/]]) {
      const { effect } = await act(tab, action, { ref, [action === 'fill' ? 'value' : 'text']: text });
      assert.ok(effect.did.mismatch, effect.did.note);
      assert.match(effect.did.note, note);
    }
  });
});
