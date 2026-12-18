// Whether a Chrome download came from one tab's own navigation to an address. Chrome's download items carry no tab
// or navigation id, so this goes by what Chrome does report: the main-frame navigations each tab started and how each
// ended (a navigation that turns into a download ends in onErrorOccurred, one that loads a page in onCommitted), and
// each download's address, referrer, starter and start time. It makes no Chrome calls, so the server tests can run it.

// Events are stamped with the worker's clock, a little after Chrome acted
const SLACK_MS = 50;
// A navigation that ended without a page has created its download item by now
const AFTER_END_MS = 1500;
// Chrome may report the download and the navigation's end in either order, so a second download of the same
// address is given this long to show before one is called this tab's
const SETTLE_MS = 300;

export function sameAddress(a, b) {
  if (!a || !b) return false;
  try {
    const x = new URL(a);
    const y = new URL(b);
    x.hash = '';
    y.hash = '';
    return x.href === y.href;
  } catch {
    return a === b;
  }
}

// navigations: { tabId, url, at, outcome: null | 'committed' | 'error', endedAt }, oldest first, every tab's.
// downloads: Chrome download items with createdAt, when the worker saw each begin.
// Answers { done: false } while it is too early to tell, else { done: true, downloads: [{ item, attributed }] }.
// A download is attributed only when it is the one download of this address since t0, nobody's page sent it (no
// referrer), no other tab navigated to the address meanwhile, and this tab's navigation to it ended without a page.
export function judgeAddressDownload({ tabId, url, t0, now, until, navigations, downloads }) {
  const wait = { done: false };
  const none = { done: true, downloads: [] };
  const since = t0 - SLACK_MS;
  const tabNavigations = navigations.filter(n => n.tabId === tabId && n.at >= since);
  const start = tabNavigations.findLastIndex(n => sameAddress(n.url, url));
  // This tab's navigation to the address, and any that followed it (a redirect to another site starts a new one)
  const ours = start < 0 ? [] : tabNavigations.slice(start);
  if (ours.some(n => n.outcome === 'committed')) return none; // the address loaded a page
  const found = downloads.filter(d => d.createdAt >= since && !d.byExtensionId && (sameAddress(d.url, url) || sameAddress(d.finalUrl, url)));
  const ended = ours.find(n => n.outcome === 'error');
  const timeUp = now >= until;
  if (!timeUp) {
    if (ended) {
      if (now - ended.endedAt < (found.length ? SETTLE_MS : AFTER_END_MS)) return wait;
    } else if (ours.length) {
      // Still on its way: a slow file answers late. A download already seen gets a moment for the navigation to end.
      const firstFound = found.length ? Math.min(...found.map(d => d.createdAt)) : Infinity;
      if (now - firstFound < AFTER_END_MS) return wait;
    } else if (now - t0 < AFTER_END_MS) {
      return wait; // the navigation has not been reported yet
    }
  }
  if (!found.length) return none;
  const elsewhere = navigations.some(n => n.tabId !== tabId && n.at >= since && sameAddress(n.url, url));
  const attributed = Boolean(ended) && found.length === 1 && !found[0].referrer && !elsewhere;
  return { done: true, downloads: found.map(item => ({ item, attributed })) };
}
