// Injected into every x.com panel (main frame only), first: before
// panel.js, media.js and capture.js. Holds the X screen rules (rules.rs, rules/x.v1.json): the
// CSS selectors and URL fragments those scripts use to find posts, names,
// avatars, photos and videos. The rules are data only: they are passed to
// querySelector / closest / matches, String.includes and getAttribute,
// nothing else. The icons (X's own button icons at rest, for capture.js)
// are SVG path data, checked to be nothing but path commands and numbers,
// and only ever set as the `d` attribute of a <path>.
//
// window[Symbol.for("paneful.rules")] = { sel(name), text(name), icon(name),
//   revision, permalink(post) }
// - /*BUILTIN*/ is the copy built into the app, /*RULES*/ the rules in
//   effect when the panel was created (maybe a newer download).
// - On every page load and on the `paneful-rules` event, the current
//   rules are asked from Rust (the event carries nothing).
// - A selector the browser can't parse falls back to the built-in one.
(() => {
  if (window.top !== window) return;
  const KEY = Symbol.for("paneful.rules");
  if (Object.prototype.hasOwnProperty.call(window, KEY)) return;
  const BUILTIN = /*BUILTIN*/null;
  const frag = document.createDocumentFragment();
  const valid = (s) => {
    if (typeof s !== "string" || !s) return false;
    try {
      frag.querySelector(s);
      return true;
    } catch (_) {
      return false;
    }
  };
  const PATH_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9 .,-]{1,2000}$/;
  let cur = { revision: 0, selectors: {}, text: {}, icons: {} };
  const take = (r) => {
    if (!r || typeof r !== "object") return;
    const sel = {};
    const text = {};
    for (const k in BUILTIN.selectors) {
      const v = r.selectors && r.selectors[k];
      sel[k] = valid(v) ? v : BUILTIN.selectors[k];
    }
    for (const k in BUILTIN.text) {
      const v = r.text && r.text[k];
      text[k] = typeof v === "string" && v ? v : BUILTIN.text[k];
    }
    const icons = {};
    for (const k in BUILTIN.icons) {
      const v = r.icons && r.icons[k];
      icons[k] = typeof v === "string" && PATH_RE.test(v) ? v : BUILTIN.icons[k];
    }
    cur = { revision: Number(r.revision) || 0, selectors: sel, text, icons };
  };
  take(BUILTIN);
  take(/*RULES*/null);

  // Address of a post element ("https://x.com/handle/status/id"), or null.
  // - X before the 2026 rebuild: the link around the post's <time>.
  // - Rebuilt X has no <time>: the first link that is a post address and
  //   nothing more (photo and analytics links go on after the id). That is
  //   the link on the post's age ("16분"); a quoted post's own comes later.
  //   Ads have none: the address is on the element around the post.
  const PERMA = /^\/[A-Za-z0-9_]{1,15}\/status\/\d+\/?$/;
  const permalink = (post) => {
    if (!(post instanceof Element)) return null;
    let links;
    try {
      links = [...post.querySelectorAll(cur.selectors.statusLink)];
    } catch (_) {
      return null;
    }
    const timed = links.find((a) => a.querySelector("time"));
    if (timed && timed.href) return timed.href;
    const own = (href) => {
      try {
        const u = new URL(href || "", location.href);
        return u.origin === location.origin && PERMA.test(u.pathname) ? u.href : null;
      } catch (_) {
        return null;
      }
    };
    for (const a of links) {
      const u = own(a.getAttribute("href"));
      if (u) return u;
    }
    // No such link (an ad): the address on the element around the post.
    let wrap = null;
    try {
      wrap = post.closest(cur.selectors.postWrap);
    } catch (_) {}
    return wrap ? own(wrap.getAttribute(cur.text.hrefAttr)) : null;
  };

  const api = Object.freeze({
    sel: (k) => cur.selectors[k],
    text: (k) => cur.text[k],
    icon: (k) => cur.icons[k],
    permalink,
    get revision() {
      return cur.revision;
    },
  });
  Object.defineProperty(window, KEY, { value: api });

  const refresh = () => {
    const t = window.__TAURI_INTERNALS__;
    if (t) t.invoke("panel_rules", {}).then(take, () => {});
  };
  refresh();
  window.addEventListener("paneful-rules", refresh);
})();
