// The extension's rule for tying a download to the tab whose navigation to an address became it
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeAddressDownload, sameAddress } from '../../extension/address-download.js';

const url = 'https://files.example/report.pdf';
const t0 = 10000;
const until = t0 + 30000;
const nav = (extra = {}) => ({ tabId: 7, url, at: t0 + 20, outcome: 'error', endedAt: t0 + 400, ...extra });
const dl = (extra = {}) => ({ id: 1, url, finalUrl: url, referrer: '', createdAt: t0 + 390, ...extra });
const judge = ({ now = t0 + 2000, navigations = [nav()], downloads = [dl()] } = {}) => judgeAddressDownload({ tabId: 7, url, t0, now, until, navigations, downloads });
const attributed = verdict => verdict.downloads.map(d => d.attributed);

test('the one download of the address, after this tab\'s navigation to it ended without a page, is this tab\'s', () => {
  const verdict = judge();
  assert.equal(verdict.done, true);
  assert.deepEqual(attributed(verdict), [true]);
  assert.equal(verdict.downloads[0].item.id, 1);
});

test('a download of the same address is only seen, never claimed, when anything else could have started it', () => {
  // Another tab navigated to the same address meanwhile
  assert.deepEqual(attributed(judge({ navigations: [nav(), nav({ tabId: 8, outcome: null })] })), [false]);
  // A page sent it (a link someone clicked)
  assert.deepEqual(attributed(judge({ downloads: [dl({ referrer: 'https://mail.example/' })] })), [false]);
  // Two downloads of the address began
  assert.deepEqual(attributed(judge({ downloads: [dl(), dl({ id: 2, createdAt: t0 + 420 })] })), [false, false]);
  // No navigation of this tab to the address was seen
  assert.deepEqual(attributed(judge({ navigations: [] })), [false]);
  // The tab's navigation never ended, and the time ran out
  assert.deepEqual(attributed(judge({ now: until, navigations: [nav({ outcome: null, endedAt: undefined })] })), [false]);
});

test('downloads from before the navigation, or that an extension started, do not count', () => {
  assert.deepEqual(judge({ downloads: [dl({ createdAt: t0 - 5000 })] }).downloads, []);
  assert.deepEqual(judge({ downloads: [dl({ byExtensionId: 'abc' })] }).downloads, []);
});

test('an address that loaded a page has no download, even when one of the same address began elsewhere', () => {
  assert.deepEqual(judge({ navigations: [nav({ outcome: 'committed' })] }), { done: true, downloads: [] });
  // A redirect to another site ends the first navigation and starts one that loads the page
  const redirected = [nav(), { tabId: 7, url: 'https://other.example/landing', at: t0 + 500, outcome: 'committed', endedAt: t0 + 900 }];
  assert.deepEqual(judge({ navigations: redirected, downloads: [] }), { done: true, downloads: [] });
});

test('a file that answers slowly is waited for while the navigation is still on its way', () => {
  const pending = [nav({ outcome: null, endedAt: undefined })];
  assert.equal(judge({ now: t0 + 8000, navigations: pending, downloads: [] }).done, false);
  // It answers after 9 s: the download and the navigation's end arrive
  const late = [nav({ endedAt: t0 + 9000 })];
  assert.equal(judge({ now: t0 + 9100, navigations: late, downloads: [dl({ createdAt: t0 + 9000 })] }).done, false, 'a second download gets a moment to show');
  assert.deepEqual(attributed(judge({ now: t0 + 9400, navigations: late, downloads: [dl({ createdAt: t0 + 9000 })] })), [true]);
  // Chrome reported the download first: the navigation's end is waited for, briefly
  assert.equal(judge({ now: t0 + 9200, navigations: pending, downloads: [dl({ createdAt: t0 + 9000 })] }).done, false);
  // A navigation that ended with no download at all is given a moment, then nothing is reported
  assert.equal(judge({ now: t0 + 1000, downloads: [] }).done, false);
  assert.deepEqual(judge({ now: t0 + 2000, downloads: [] }), { done: true, downloads: [] });
  // No navigation reported yet: wait a moment for it
  assert.equal(judge({ now: t0 + 500, navigations: [], downloads: [] }).done, false);
});

test('addresses compare without their fragment', () => {
  assert.ok(sameAddress('https://a.example/f.zip#x', 'https://a.example/f.zip'));
  assert.ok(!sameAddress('https://a.example/f.zip', 'https://a.example/g.zip'));
  assert.ok(!sameAddress(undefined, 'https://a.example/f.zip'));
});
