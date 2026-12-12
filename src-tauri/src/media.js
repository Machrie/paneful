// Paneful: "다운" button (saves the original file) on post images and videos (x.com panels only).
//
// - Images: the <img> src on pbs.twimg.com/media, rewritten to name=orig in Rust.
// - Videos: the page plays them through blob: streams, so the mp4 URL is read
//   from API responses the page has already received (no extra requests).
//   The highest-bitrate video/mp4 variant per media id is kept.
//   The <video> poster names the media: ext_tw_video_thumb/<id>, or for a
//   video with its own uploaded thumbnail, media/<key> (the same key as the
//   media entity's media_url_https). Last resort: the post's only video.
// Saving happens only on a trusted click; Rust fetches the file without
// cookies. The click opens a trigger URL that the panel's new-window
// handler intercepts. The only IPC call here is `panel_tap` (a log line).
(() => {
  if (window.top !== window || window.__panefulMedia) return;
  Object.defineProperty(window, "__panefulMedia", { value: true });

  const TRIGGER = "https://paneful.invalid/save-media";
  // Selectors come from the X screen rules (rules.js, rules/x.v1.json).
  const R = window[Symbol.for("paneful.rules")];
  const S = (k) => R.sel(k);
  const IMG_RE = /^https:\/\/pbs\.twimg\.com\/media\//;
  const POSTER_RE = /\/(?:ext_tw_video_thumb|amplify_video_thumb)\/(\d+)\//;
  const GIF_POSTER_RE = /\/tweet_video_thumb\/([A-Za-z0-9_-]+)\./;
  // Custom thumbnail: pbs.twimg.com/media/<key>?format=… or …/<key>.jpg
  const THUMB_RE = /^https:\/\/pbs\.twimg\.com\/media\/([A-Za-z0-9_-]+)/;
  const STATUS_RE = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)(?:\/(?:photo|video)\/(\d))?/;

  // ------------------------------------------------ video variants
  const videos = new Map(); // media id, gif key or thumbnail key -> best mp4 url
  const byPost = new Map(); // post id -> [mp4 url] (each video of the post)
  const MAX_VIDEOS = 2000;

  function cap(m) {
    if (m.size > MAX_VIDEOS) m.delete(m.keys().next().value);
  }

  function remember(media, post) {
    const vi = media && media.video_info;
    if (!vi || !Array.isArray(vi.variants)) return;
    let best = null;
    for (const v of vi.variants) {
      if (!v || v.content_type !== "video/mp4" || typeof v.url !== "string") continue;
      if (!best || (v.bitrate || 0) > (best.bitrate || 0)) best = v;
    }
    if (!best) return;
    const id = typeof media.id_str === "string" ? media.id_str : null;
    if (id) videos.set(id, best.url);
    // The same id is in the mp4 address (rebuilt X's media_entities2 entry
    // may come without id_str).
    const own = /\/(?:amplify_video|ext_tw_video)\/(\d+)\//.exec(best.url);
    if (own) videos.set(own[1], best.url);
    const gif = /\/tweet_video\/([A-Za-z0-9_-]+)\.mp4/.exec(best.url);
    if (gif) videos.set(gif[1], best.url);
    const thumb = typeof media.media_url_https === "string" && THUMB_RE.exec(media.media_url_https);
    if (thumb) videos.set(thumb[1], best.url);
    cap(videos);
    if (post) {
      const list = byPost.get(post) || [];
      if (!list.includes(best.url)) list.push(best.url);
      byPost.set(post, list);
      cap(byPost);
    }
  }

  // The post an object belongs to: a GraphQL tweet result ({rest_id, legacy},
  // or on the rebuilt X {rest_id, media_entities2})
  // or a legacy tweet ({id_str, extended_entities}). Media entities carry
  // their own id_str but no extended_entities, so they keep the outer id.
  function postIdOf(o, outer) {
    if (typeof o.rest_id === "string" && (o.legacy || o.media_entities2)) return o.rest_id;
    if (typeof o.id_str === "string" && o.extended_entities) return o.id_str;
    return outer;
  }

  function walk(o, depth, post) {
    if (!o || typeof o !== "object" || depth > 60) return;
    if (Array.isArray(o)) {
      for (const x of o) walk(x, depth + 1, post);
      return;
    }
    post = postIdOf(o, post);
    if (o.video_info) remember(o, post);
    for (const k in o) {
      const v = o[k];
      if (v && typeof v === "object") walk(v, depth + 1, post);
    }
  }

  // X's API: x.com/i/api/…, and on the rebuilt X (2026) api.x.com/….
  function isApi(url) {
    return typeof url === "string" && /^https:\/\/(?:(?:x|twitter)\.com\/i\/api\/|api\.(?:x|twitter)\.com\/)/.test(url);
  }

  function absorb(text) {
    if (typeof text !== "string" || text.indexOf("video_info") < 0) return;
    try {
      walk(JSON.parse(text), 0);
    } catch (_) {}
  }

  // Read-only taps: responses are passed through untouched.
  // `tapOn` (settings: 영상 주소 읽기) turns them off; the value is from when
  // the panel was created, then kept current by the `paneful-tap` event.
  let tapOn = /*TAP*/true;
  window.addEventListener("paneful-tap", (e) => (tapOn = e.detail === true));
  // Counters for the log (tapReport below): responses read, their size, and
  // the reads that haven't ended (a response that never ends keeps its copy).
  const tap = { n: 0, chars: 0 };
  const open = new Set(); // { t: performance.now() at the response, path }
  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open;
  XHR.open = function (method, url) {
    try {
      const u = new URL(url, location.href).href;
      if (tapOn && isApi(u)) {
        this.addEventListener("load", function () {
          try {
            if (!tapOn) return;
            tap.n++;
            if (this.responseType === "" || this.responseType === "text") {
              tap.chars += this.responseText.length;
              absorb(this.responseText);
            } else if (this.responseType === "json") walk(this.response, 0);
          } catch (_) {}
        });
      }
    } catch (_) {}
    return origOpen.apply(this, arguments);
  };
  const origFetch = window.fetch;
  window.fetch = function (input) {
    const p = origFetch.apply(this, arguments);
    try {
      const u = typeof input === "string" ? input : input && input.url;
      const url = new URL(u, location.href);
      if (tapOn && isApi(url.href)) {
        p.then((r) => {
          const k = { t: performance.now(), path: url.pathname };
          open.add(k);
          return r
            .clone()
            .text()
            .then((s) => {
              tap.n++;
              tap.chars += s.length;
              absorb(s);
            })
            .finally(() => open.delete(k));
        }).catch(() => {});
      }
    } catch (_) {}
    return p;
  };

  // Once a minute, one log line (Rust: panel_tap, numbers and a path only):
  // is the tap on, how much it has read on this page, and how many reads
  // are still open with the oldest one's age and API path.
  const tapReport = () => {
    const t = window.__TAURI_INTERNALS__;
    if (!t || location.hostname !== "x.com") return;
    const now = performance.now();
    let oldest = null;
    for (const k of open) if (!oldest || k.t < oldest.t) oldest = k;
    t.invoke("panel_tap", {
      on: tapOn,
      read: tap.n,
      chars: tap.chars,
      open: open.size,
      oldestSecs: oldest ? Math.round((now - oldest.t) / 1000) : 0,
      oldestPath: oldest ? oldest.path : "",
      pageSecs: Math.round(now / 1000),
    }).catch(() => {});
  };
  setInterval(tapReport, 60000);

  // ------------------------------------------------ media under the pointer
  // Only media uploaded to a post: the tweetPhoto box in timelines/threads,
  // or the photo under the pointer in the photo viewer. Avatars, emoji, link
  // cards and the rest of the post never match.
  function imageOf(el, x, y) {
    const box = el.closest(S("photo"));
    if (box) {
      const img = box.querySelector("img");
      return img && IMG_RE.test(img.src) ? { box, src: img.src } : null;
    }
    const modal = el.closest(S("modal"));
    if (!modal || x == null) return null;
    for (const img of modal.querySelectorAll("img")) {
      if (!IMG_RE.test(img.src)) continue;
      const r = img.getBoundingClientRect();
      if (r.width >= 48 && r.height >= 48 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        return { box: img, src: img.src };
      }
    }
    return null;
  }

  function videoOf(el) {
    const box = el.closest(S("video"));
    if (!box) return null;
    const v = box.querySelector("video");
    if (!v) return null;
    if (/^https:\/\/video\.twimg\.com\/.+\.mp4/.test(v.src)) return { box, src: v.src };
    const poster = v.poster || "";
    const m = POSTER_RE.exec(poster) || GIF_POSTER_RE.exec(poster) || THUMB_RE.exec(poster);
    let src = (m && videos.get(m[1])) || null;
    if (!src) {
      // Last resort: the post has exactly one video (several: can't tell which).
      const s = statusOf(box);
      const list = s && byPost.get(s[2]);
      if (list && list.length === 1) src = list[0];
    }
    return { box, src };
  }

  function statusOf(box) {
    const own = box.closest(S("statusLink"));
    let m = own && STATUS_RE.exec(new URL(own.href).pathname);
    if (m) return m;
    if (box.closest(S("modal"))) {
      m = STATUS_RE.exec(location.pathname);
      if (m) return m;
    }
    const art = box.closest(S("post"));
    const href = art && R.permalink(art);
    return STATUS_RE.exec(href ? new URL(href).pathname : location.pathname);
  }

  // ------------------------------------------------ button (own shadow root,
  // outside x.com's React tree; styles via CSSOM so the page CSP can't block)
  let host = null;
  let btn = null;
  let cur = null; // { box, kind }
  let hideTimer = 0;
  let resetTimer = 0;
  const pending = new Set();

  const LABEL = "⤓ 다운";
  const css = (el, s) => (el.style.cssText = s);

  function ensure() {
    if (host && host.isConnected) return;
    host = document.createElement("div");
    css(host, "position:fixed;top:0;left:0;z-index:2147483647;display:none;");
    const root = host.attachShadow({ mode: "closed" });
    btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = LABEL;
    css(
      btn,
      "all:initial;cursor:pointer;font:600 12px/1 system-ui,sans-serif;color:#fff;" +
        "background:rgba(15,20,25,.78);border:1px solid rgba(255,255,255,.35);" +
        "border-radius:999px;padding:6px 10px;white-space:nowrap;"
    );
    for (const t of ["pointerdown", "mousedown", "mouseup", "pointerup"]) {
      btn.addEventListener(t, (e) => e.stopPropagation(), true);
    }
    btn.addEventListener("click", onClick, true);
    host.addEventListener("mouseenter", () => clearTimeout(hideTimer));
    host.addEventListener("mouseleave", scheduleHide);
    root.appendChild(btn);
    document.documentElement.appendChild(host);
  }

  function place() {
    if (!cur || shooting) return;
    const r = cur.box.getBoundingClientRect();
    if (r.width < 48 || r.height < 32) return hide();
    host.style.display = "block";
    const w = btn.offsetWidth || 70;
    host.style.left = Math.max(0, r.right - w - 8) + "px";
    host.style.top = Math.max(0, r.top + 8) + "px";
  }

  function hide() {
    clearTimeout(hideTimer);
    if (host) host.style.display = "none";
    cur = null;
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, 250);
  }

  function setText(t, ms) {
    clearTimeout(resetTimer);
    btn.textContent = t;
    if (ms) resetTimer = setTimeout(() => (btn.textContent = LABEL), ms);
  }

  function onClick(e) {
    e.preventDefault();
    e.stopPropagation();
    if (!e.isTrusted || !cur) return;
    const found = cur.kind === "image" ? { src: cur.src } : videoOf(cur.box);
    if (!found || !found.src) {
      // variants not seen yet (e.g. post loaded before this script)
      setText("영상 주소 없음, 새로고침 후 다시", 2500);
      return;
    }
    const u = new URL(TRIGGER);
    u.searchParams.set("src", found.src);
    const m = statusOf(cur.box);
    if (m) {
      u.searchParams.set("user", m[1]);
      u.searchParams.set("status", m[2]);
      if (m[3] && cur.kind === "image") u.searchParams.set("n", m[3]);
    }
    pending.add(found.src);
    setText("저장 중…");
    window.open(u.href, "_blank");
  }

  window.addEventListener("paneful-media-saved", (e) => {
    const d = e.detail || {};
    if (!pending.delete(d.src) || !btn) return;
    if (d.ok) {
      setText("저장됨", 1500);
      btn.title = String(d.message || "");
    } else {
      setText("실패", 2500);
      btn.title = String(d.message || "");
    }
  });

  // Post capture (capture.js) takes screenshots: no button then.
  let shooting = false;
  window.addEventListener("paneful-shooting", (e) => {
    shooting = !!e.detail;
    if (shooting) hide();
  });

  function onPointer(e) {
    if (shooting) return;
    const t = e.target;
    if (!(t instanceof Element) || t === host) return;
    const v = videoOf(t);
    const i = v ? null : imageOf(t, e.clientX, e.clientY);
    const hit = v ? { box: v.box, kind: "video" } : i ? { box: i.box, src: i.src, kind: "image" } : null;
    if (!hit) return scheduleHide();
    clearTimeout(hideTimer);
    ensure();
    if (!cur || cur.box !== hit.box) {
      cur = hit;
      if (!pending.size) setText(LABEL);
    }
    place();
  }
  document.addEventListener("mouseover", onPointer, true);
  // Photo viewer: one overlay covers the whole image area, so moving onto
  // the photo fires no mouseover. Re-check on mousemove, once per frame.
  let moveQueued = null;
  document.addEventListener(
    "mousemove",
    (e) => {
      if (!e.target.closest || !e.target.closest(S("modal"))) return;
      if (moveQueued) return void (moveQueued = e);
      moveQueued = e;
      requestAnimationFrame(() => {
        const ev = moveQueued;
        moveQueued = null;
        onPointer(ev);
      });
    },
    true
  );
  window.addEventListener("scroll", () => cur && place(), true);
  window.addEventListener("resize", () => cur && place());
})();
