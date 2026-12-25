// The page that opened a sign-in popup stays drawn until the sign-in is through, for sites whose storage closes when
// their page is hidden. Three sign-ins at once, each by an agent of its own.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { servePages, sleep } from '../extension/chrome.mjs';
import { repo } from '../program/fakes.mjs';
import { Agent } from './agent.mjs';
import { startLab } from './lab.mjs';

let lab, site, chrome;
before(async () => {
  site = await servePages([join(repo, 'tests', 'extension', 'pages')]);
  lab = await startLab();
  chrome = lab.browser;
  await lab.desktop.shown();
});
after(async () => { await lab?.stop(); site?.close(); });

// pause: seconds between the first step in the popup and the last. after: seconds from that to the result
async function signIn({ pause = 0, after = 0 }) {
  const agent = await new Agent(lab.exe, lab.env).start();
  try {
    const tab = await agent.open(`${site.url}/firebase-like.html${after ? `?after=${after}` : ''}`);
    const page = code => chrome.main(Number(tab.slice(1)), code);
    const clicked = await agent.call('click', { tab, ref: await agent.ref(tab, 'Sign in with Example'), real: true });
    const opened = Date.now();
    const popup = /Opened (t\d+)/.exec(clicked.text)?.[1];
    assert.ok(popup, clicked.text);
    assert.ok((await agent.call('fill', { tab: popup, fields: [{ ref: await agent.ref(popup, 'Email'), value: 'dana@example.com' }] })).ok);
    if (pause) {
      await sleep(pause * 1000);
      assert.equal(await page('document.visibilityState'), 'hidden', 'nobody did anything for a minute, so it was let go');
    }
    const next = await agent.call('click', { tab: popup, ref: await agent.ref(popup, 'Continue') });
    assert.ok(next.ok, next.text);
    await sleep(after * 1000 + 1200);
    assert.equal(await page('who.textContent'), 'Signed in as dana@example.com');
    const arrived = await page('arrived');
    await sleep(Math.max(0, arrived + 4000 - Date.now()));
    const early = await page('seen');
    if (!pause) assert.deepEqual(early.filter(([at, state]) => at > opened && state === 'hidden'), [], 'drawn without a break');
    assert.equal(early.at(-1)[1], 'visible', 'and still 4 s after the popup closed');
    await sleep(Math.max(0, arrived + 9500 - Date.now()));
    assert.deepEqual(await page('[document.visibilityState, document.hasFocus()]'), ['hidden', false], 'then it is let go');
    await agent.call('close_tab', { tab });
  } finally { agent.close(); }
}

test('the page that opened a sign-in popup is drawn while the sign-in finishes', { concurrency: true }, async t => {
  await sleep(1000);
  await lab.desktop.shown(); await lab.desktop.front();
  await Promise.all([
    t.test('the popup closes itself in the last click', () => signIn({})),
    t.test('the result comes 10 s after the last step', () => signIn({ after: 10 })),
    t.test('there is another step after more than a minute', () => signIn({ pause: 66 })),
  ]);
  // A popup can show for a moment as Chrome makes it. None may stand there, however busy the computer is.
  const all = await lab.desktop.shown(), seen = all.filter(w => w.part > 0.02);
  t.diagnostic(`on the screen: ${seen.map(w => `${w.title} ${w.ms} ms`).join(', ') || 'nothing'}`);
  assert.deepEqual(seen.filter(w => w.ms >= 300), []);
  assert.deepEqual(all.filter(w => w.ms >= 1000), [], 'nor behind another window');
  assert.deepEqual(await lab.desktop.front(), [], 'nothing came to the front');
});
