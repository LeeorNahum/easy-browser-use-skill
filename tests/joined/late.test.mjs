// A page that hangs before a real click or a saved login, and one that hangs in it. The agent does what the answer says, and the page
// counts what really reached it: once, whatever the answers were.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { servePages, sleep } from '../extension/chrome.mjs';
import { Client, text } from '../program/fakes.mjs';
import { startLab } from './lab.mjs';

const HANG = 14000, SAFE = /^(EXPIRED|CHROME_SLOW|PAGE_NOT_DRAWN|PAGE_HANGS): /; // the answers after which trying again is safe
const hang = 'const hang = () => { for (const end = Date.now() + 14000; Date.now() < end;); };';
const PAGE = `<!doctype html><title>orders</title><button id=order>Order</button><p id=count>0 orders</p><script>${hang} let n = 0;
order.onpointerdown = () => { if (location.hash === '#in') { location.hash = ''; hang(); } }; order.onclick = () => { count.textContent = ++n + ' orders'; };</script>`;
const LOGIN = `<!doctype html><title>Sign in</title><form><label>Email <input id=u type=email autocomplete=username></label><label>Password <input id=p type=password autocomplete=current-password></label></form><p id=count></p><script>${hang}
const got = []; addEventListener('input', e => { got.push(e.target === u ? u.value : p.value.length); count.textContent = 'filled ' + got.join(', '); });
addEventListener('mousedown', () => { if (location.hash === '#in') { location.hash = ''; hang(); } });</script>`;

let lab, pages, client;
before(async () => {
  pages = await servePages([], { '/order': PAGE, '/login': LOGIN });
  lab = await startLab({ env: { EBU_FAST: '1' } });
  client = new Client({ ...lab.env, EBU_CALL_LIMIT_MS: '12000' }, lab.exe);
  await client.init();
  for (let i = 0; i < 100; i++, await sleep(200)) { const s = (await client.call('status')).structuredContent; if (s.extension.connected && s.helper.running) break; }
  const { link } = lab.browser, { targetId } = await link.send('Target.createTarget', { url: 'chrome://password-manager/passwords', background: true });
  const session = await link.attach(targetId);
  await sleep(1500);
  // Chrome fills the first one by itself as the page loads, so the other is asked for
  for (const user of ['ada@example.com', 'grace@example.com']) await link.eval(session, `chrome.passwordsPrivate.addPassword({ url: '${pages.url}/login', username: '${user}', password: 'pw-${user}', note: '', useAccountStore: false }).then(() => 1)`);
  await link.send('Target.closeTarget', { targetId });
});
after(async () => { client?.kill(); pages?.close(); await lab?.stop(); });

const count = async tab => lab.browser.main(Number(tab.slice(1)), "document.getElementById('count').textContent");
const ref = async (tab, query) => (await client.call('find', { tab, query })).structuredContent.matches.find(m => m.ref).ref;

for (const when of ['before', 'in']) {
  test(`a real click on a page that hangs ${when} the press reaches it once, with an agent that does what the answer says`, async t => {
    const { tab } = (await client.call('open_tab', { url: `${pages.url}/order${when === 'in' ? '#in' : ''}` })).structuredContent;
    const order = await ref(tab, 'Order'), press = () => client.call('click', { tab, ref: order, real: true });
    if (when === 'before') { await lab.browser.main(Number(tab.slice(1)), 'void setTimeout(hang, 300)'); await sleep(500); }
    const began = Date.now(), said = await press();
    t.diagnostic(`after ${Date.now() - began} ms: ${text(said).slice(0, 260)}`);
    const safe = SAFE.test(text(said));
    assert.equal(safe, when === 'before', text(said));
    await sleep(Math.max(0, HANG + 3000 - (Date.now() - began)));
    // What was pressed arrives as the page wakes, and what was not never does
    assert.equal(await count(tab), safe ? '0 orders' : '1 orders');
    if (safe) { const again = await press(); assert.ok(!again.isError, text(again)); }
    await sleep(1000);
    assert.equal(await count(tab), '1 orders');
    await client.call('close_tab', { tab });
  });

  test(`a saved login on a page that hangs ${when} the press is chosen once, with an agent that does what the answer says`, async t => {
    const { tab } = (await client.call('open_tab', { url: `${pages.url}/login${when === 'in' ? '#in' : ''}` })).structuredContent;
    const email = await ref(tab, 'Email'), pick = () => client.call('sign_in_with_saved_login', { tab, ref: email, account: 'grace@example.com' });
    const chosen = async () => ((await count(tab)).match(/grace@example\.com, 20/g) ?? []).length;
    if (when === 'before') { await lab.browser.main(Number(tab.slice(1)), 'void setTimeout(hang, 300)'); await sleep(500); }
    const began = Date.now(), said = await pick();
    t.diagnostic(`after ${Date.now() - began} ms: ${text(said).slice(0, 260)}`);
    const safe = SAFE.test(text(said));
    await sleep(Math.max(0, HANG + 3000 - (Date.now() - began)));
    assert.equal(await chosen(), safe ? 0 : 1, `${text(said).slice(0, 120)} and the page: ${await count(tab)}`);
    if (safe) { const again = await pick(); assert.ok(!again.isError, text(again)); }
    await sleep(1000);
    assert.equal(await chosen(), 1, await count(tab));
    await client.call('close_tab', { tab });
  });
}
