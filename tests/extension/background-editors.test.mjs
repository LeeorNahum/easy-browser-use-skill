// Editors that need more than a selection and a paste: one in another site's frame, one that listens only while the
// page has focus, and one that takes a paste through a box of its own
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openChrome, refOf, servePages } from './chrome.mjs';

const TEXT = 'Hi Dana,\n\nThe invoice is 1,240.50.\n- one\n- two\n\nLeo';
const PAGES = {
  '/framed': (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><title>Framed</title><input aria-label="Outside"><iframe sandbox="allow-scripts" width=400 height=200 src="http://localhost:${new URL(`http://${req.headers.host}`).port}/inside"></iframe>`); },
  '/inside': '<!doctype html><title>Inside</title><div contenteditable role=textbox aria-label="Note" style="height:80px;white-space:pre-wrap">old</div><input aria-label="Subject">',
  // Its list opens when the page moves focus to its own field, as many custom lists do
  '/list': `<!doctype html><title>List</title><div id=box style="padding:9px;border:1px solid"><input id=f role=combobox aria-label="Colour"></div><div id=menu></div><a href="/x"><i title="upvote" style="display:inline-block;width:9px;height:9px"></i></a><button>Other</button><p id=n>0</p><script>
    box.onmousedown = e => { if (document.activeElement !== f) { e.preventDefault(); f.focus(); } };
    f.onfocus = () => { n.textContent = +n.textContent + 1; menu.innerHTML = '<div role=option>Purple</div>'; };
    f.onblur = () => { menu.innerHTML = ''; };
  </script>`,
  // It copies the selection into its own model only while the page has focus, and edits by that model
  '/focused': `<!doctype html><title>Focused</title><div id=e contenteditable role=textbox aria-label="Code" style="white-space:pre-wrap">old text</div><script>
    let from = 0, to = 0;
    document.addEventListener('selectionchange', () => { if (!document.hasFocus()) return; const s = getSelection(), r = s.rangeCount && s.getRangeAt(0); if (!r) return; const n = e.textContent.length; from = r.startContainer === e ? (r.startOffset ? n : 0) : r.startOffset; to = r.endContainer === e ? (r.endOffset ? n : 0) : r.endOffset; });
    e.addEventListener('paste', ev => { ev.preventDefault(); const t = e.textContent, p = ev.clipboardData.getData('text/plain'); e.textContent = t.slice(0, from) + p + t.slice(to); });
  </script>`,
  // It lets the paste run into a box it adds, and takes the text from there afterwards
  '/box': `<!doctype html><title>Box</title><body id=b contenteditable aria-label="Letter"><p>old text</p></body><script>
    b.addEventListener('paste', ev => { const keep = getSelection().getRangeAt(0).cloneRange(); const bin = document.createElement('div'); bin.textContent = 'x'; b.append(bin); getSelection().selectAllChildren(bin);
      setTimeout(() => { const text = bin.innerText; bin.remove(); keep.deleteContents(); b.innerHTML = text.split(/\\n\\n+/).map(p => '<p>' + p.split('\\n').join('<br>') + '</p>').join(''); }, 0); });
  </script>`,
};
let chrome, site;
before(async () => { site = await servePages([], PAGES); chrome = await openChrome(); });
after(async () => { await chrome?.close(); site?.close(); });
const act = (id, action, more) => chrome.op('page.act', { id, action, ...more });

test('an editor in another site\'s frame takes focus, a fill and typing', async () => {
  const tab = await chrome.open(`${site.url}/framed`);
  const note = await refOf(chrome, tab, 'Note'), subject = await refOf(chrome, tab, 'Subject');
  const did = await act(tab, 'fill', { ref: note, value: TEXT });
  assert.equal(did.error, undefined, JSON.stringify(did));
  assert.ok(!did.effect.did.mismatch, JSON.stringify(did));
  const frame = await chrome.js(`return (await chrome.webNavigation.getAllFrames({ tabId: ${tab} })).find(f => f.url.endsWith('/inside')).frameId`);
  assert.equal(await chrome.main(tab, "document.querySelector('[aria-label=Note]').innerText", frame), TEXT);
  assert.equal((await act(tab, 'type', { ref: subject, text: 'Hello' })).error, undefined);
  assert.match((await chrome.op('page.read', { id: tab })).text, /Subject" \(value "Hello"/);
  await chrome.closeTab(tab);
});

test('an editor that listens only while the page has focus gets its text replaced', async () => {
  const tab = await chrome.open(`${site.url}/focused`);
  await act(tab, 'fill', { ref: await refOf(chrome, tab, 'Code'), value: TEXT });
  assert.equal(await chrome.main(tab, 'e.textContent'), TEXT);
  assert.equal(await chrome.main(tab, 'document.hasFocus()'), false, 'the page is itself again afterwards');
  await chrome.closeTab(tab);
});

test('a list that opens when the page focuses its own field opens in the background', async () => {
  const tab = await chrome.open(`${site.url}/list`);
  const { matches } = await chrome.op('page.find', { id: tab, query: 'combobox' });
  assert.deepEqual(matches.map(m => m.role), ['combobox'], 'found by the word for its kind, and nothing else');
  await refOf(chrome, tab, 'link "upvote"');
  await act(tab, 'click', { ref: matches[0].ref });
  await refOf(chrome, tab, 'Purple');
  assert.equal(await chrome.main(tab, 'n.textContent'), '1', 'the page heard of it once');
  await chrome.closeTab(tab);
});

test('an editor that takes a paste through its own box gets the text once', async () => {
  const tab = await chrome.open(`${site.url}/box`);
  const did = await act(tab, 'fill', { ref: await refOf(chrome, tab, 'textbox'), value: TEXT });
  const html = await chrome.main(tab, 'b.innerHTML');
  assert.equal(html.split('Hi Dana').length, 2, html);
  assert.ok(!html.includes('old text'), html);
  assert.ok(!JSON.stringify(did).includes('null'), JSON.stringify(did));
  await chrome.closeTab(tab);
});
