// In every page from its very beginning, before anything of the page's own runs: when a person last pressed a mouse
// button or a key there. It keeps that moment to itself, in the extension's own world, and does nothing else. It is
// how a tab the user's click opens on a page an agent works in stays theirs.
(() => {
  if (globalThis.__ebuEar) return;
  const ear = globalThis.__ebuEar = { at: 0, hear: null };
  const press = ev => { if (!ev.isTrusted) return; if (ear.hear) ear.hear(ev); else ear.at = Date.now(); };
  // A page that writes itself anew takes every listener off. This puts them back, and changes nothing where they are.
  const own = `ebu${crypto.getRandomValues(new Uint32Array(3)).join('')}`;
  let heard = false;
  const here = () => { heard = true; };
  ear.listen = () => { for (const type of ['pointerdown', 'mousedown', 'auxclick', 'keydown']) addEventListener(type, press, true); addEventListener(own, here, true); };
  // Whether it hears anything now, by an event only it knows the name of
  ear.listens = () => { heard = false; dispatchEvent(new Event(own)); return heard; };
  ear.listen();
})();
