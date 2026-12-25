// What a page copies in an agent's step reaches the agent and never the clipboard, which is the user's
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openChrome, refOf, servePages } from './chrome.mjs';

// The page's own clipboard calls are watched below the hooks: real counts every one that would have reached Chrome
const PAGE = `<!doctype html><title>Copy</title><script>window.real = 0; Clipboard.prototype.writeText = async () => { real++; }; Clipboard.prototype.write = async () => { real++; };
  const run = Document.prototype.execCommand; Document.prototype.execCommand = function (c) { if (/copy|cut/i.test(c)) { real++; return true; } return run.apply(this, arguments); };</script>
<button id=a>Copy link</button><button id=b>Copy rich</button><button id=c>Copy old way</button><button id=d>Copy own words</button><input id=f value="https://x.test/old"><input id=p type=password aria-label="Secret" value="hush99"><button id=e onclick="p.select(); out.textContent = document.execCommand('copy')">Copy secret</button><p id=out></p><script>
  a.onclick = () => navigator.clipboard.writeText('https://x.test/new').then(() => { out.textContent = 'Link copied'; }, e => { out.textContent = e.name; });
  b.onclick = () => navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob(['rich words'], { type: 'text/plain' }), 'text/html': new Blob(['<b>rich words</b>'], { type: 'text/html' }) })]).then(() => { out.textContent = 'Rich copied'; });
  c.onclick = () => { f.select(); out.textContent = document.execCommand('copy') ? 'Old copied' : 'failed'; };
  let own = false; document.addEventListener('copy', e => { if (own) { e.clipboardData.setData('text/plain', 'own words'); e.preventDefault(); } });
  d.onclick = () => { own = true; out.textContent = document.execCommand('copy') ? 'Own copied' : 'failed'; own = false; };
</script>`;
let chrome, site;
before(async () => { site = await servePages([], { '/copy': PAGE }); chrome = await openChrome(); });
after(async () => { await chrome?.close(); site?.close(); });

test('each way a page copies gives the agent the words and leaves the clipboard alone', async () => {
  const tab = await chrome.open(`${site.url}/copy`);
  for (const [name, words, said] of [['Copy link', 'https://x.test/new', 'Link copied'], ['Copy rich', 'rich words', 'Rich copied'], ['Copy old way', 'https://x.test/old', 'Old copied'], ['Copy own words', 'own words', 'Own copied']]) {
    const { effect } = await chrome.op('page.act', { id: tab, action: 'click', ref: await refOf(chrome, tab, name) });
    assert.ok(effect.changes?.some(c => c.includes(`The page copied "${words}"`)), `${name}: ${JSON.stringify(effect)}`);
    assert.equal(await chrome.main(tab, 'out.textContent'), said);
  }
  assert.ok(!JSON.stringify(await chrome.op('page.act', { id: tab, action: 'click', ref: await refOf(chrome, tab, 'Copy secret') })).includes('hush99'), 'a password field gives nothing, as in Chrome');
  assert.equal(await chrome.main(tab, 'real'), 0, 'nothing reached the clipboard');
  await new Promise(done => setTimeout(done, 1500));
  await chrome.main(tab, "navigator.clipboard.writeText('later')");
  assert.equal(await chrome.main(tab, 'real'), 1, 'outside a step the page copies as ever');
  await chrome.closeTab(tab);
});

test('so does what a script copies, in either world, and Control+C or X in a field reaches it neither', async () => {
  const page = await chrome.link.send('Target.createTarget', { url: 'chrome://extensions/', background: true });
  const at = await chrome.link.attach(page.targetId);
  await new Promise(done => setTimeout(done, 1000));
  await chrome.link.eval(at, `new Promise(done => chrome.developerPrivate.updateExtensionConfiguration({ extensionId: ${JSON.stringify(chrome.id)}, userScriptsAccess: true }, done))`);
  await chrome.link.send('Target.closeTarget', { targetId: page.targetId });
  await chrome.reattach();
  const tab = await chrome.open(`${site.url}/copy`, { active: true });
  for (const world of ['main', 'user']) for (const [code, words] of [["await navigator.clipboard.writeText('by script'); return 'done'", 'by script'], ["f.select(); document.execCommand('copy')", 'https://x.test/old']]) {
    const r = await chrome.op('page.script', { id: tab, code: world === 'user' ? code.replace('f.select()', "document.getElementById('f').select()") : code, world });
    assert.ok(r.effect?.changes?.some(c => c.includes(`The page copied "${words}"`)), `${world}: ${JSON.stringify(r)}`);
  }
  for (const key of ['Control+C', 'Control+X']) await chrome.op('page.act', { id: tab, action: 'press', ref: await refOf(chrome, tab, 'textbox'), key });
  assert.equal(await chrome.main(tab, 'real'), 0, 'nothing reached the clipboard');
  await new Promise(done => setTimeout(done, 700));
  await chrome.main(tab, "navigator.clipboard.writeText('later')");
  assert.equal(await chrome.main(tab, 'real'), 1);
  await chrome.closeTab(tab);
});
