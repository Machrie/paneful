// Injected into every x.com panel (main frame only) before x.com's own
// scripts. These jobs, nothing else:
// 1. tell the app when this panel gets keyboard focus (active-panel marker)
// 2. catch the app's own shortcuts before x.com sees them (and Ctrl/Cmd +
//    wheel for zoom)
// 3. "복사한 X 링크 열기" (configurable, Ctrl/Cmd+O by default): ask Rust
//    for the X link on the clipboard (Rust reads the clipboard, not the
//    page), ask the user, then open it in this panel (`paneful-go`: inside
//    the page, like X's own links; a panel stuck on X's loading logo goes
//    back to x.com/home)
// 4. "다른 패널에서 열기": the shortcut, then a click on a post (or Enter
//    for this page) sends it to another panel; with several others the
//    panel layout is drawn to pick one
// 5. window hidden to the tray: pause every video/audio, and keep new ones
//    from starting until it is back (sound must not leak while hidden)
// 6. read the unread counts X already shows (badges on the 알림 / 쪽지
//    links, or "(3)" in the title) and tell the app when they change.
//    Nothing is requested from X for this.
// 7. X's own shortcuts moved in settings: outside text fields, the user's
//    key is swallowed and X gets its own key instead; X's old key is
//    swallowed once moved or turned off.
// 8. a thin loading bar along the top while the panel loads or refreshes
// 9. after a refresh, click X's "게시물 N개 표시" button so the new posts
//    show at once
// The panel capability only allows `panel_focused`, `panel_unread`, `panel_view` and `panel_stuck` (log only), `shortcut`,
// `panel_keys` / `panel_xkeys` (read the configured bindings), `paste_link`, `open_link`,
// `send_link` and, for capture.js,
// `capture_begin` / `capture_shot` / `capture_drop` / `capture_order` / `capture_finish`.
// Keep the key mapping in sync with ui/app.js.
(() => {
  if (window.top !== window) return;
  const mac = /Mac/.test(navigator.platform || navigator.userAgent);
  // X screen selectors (rules.js, rules/x.v1.json).
  const R = window[Symbol.for("paneful.rules")];
  const S = (k) => R.sel(k);
  const call = (cmd, args) => {
    const t = window.__TAURI_INTERNALS__;
    return t ? t.invoke(cmd, args || {}) : Promise.reject();
  };

  // Configurable shortcuts: { action: {code, ctrl, alt, shift, meta} }.
  // Filled in by Rust when the panel is created; refreshed on every page
  // load (the panel may be older than the last change) and on change.
  let keys = /*KEYS*/null || {};
  call("panel_keys").then((k) => (keys = k || keys), () => {});
  window.addEventListener("paneful-keys", (e) => {
    if (e.detail && typeof e.detail === "object") keys = e.detail;
  });
  const hit = (b, e) =>
    b && e.code === b.code && e.ctrlKey === b.ctrl && e.altKey === b.alt &&
    e.shiftKey === b.shift && e.metaKey === b.meta;

  // The platform's own paste key, Ctrl+V (Windows) / Cmd+V (macOS).
  const pasteKey = (b) =>
    !!b && b.code === "KeyV" && !b.shift && !b.alt && (mac ? b.meta && !b.ctrl : b.ctrl && !b.meta);

  // e.code, not e.key: stays the same under the Korean IME.
  const shortcutOf = (e) => {
    for (const action in keys) {
      if (hit(keys[action], e)) return { action };
    }
    // Panel focus is fixed: Ctrl+1..9 (Windows) / Cmd+1..9 (macOS).
    const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (mod && !e.shiftKey && !e.altKey && /^Digit[1-9]$/.test(e.code)) {
      return { action: "focus", index: Number(e.code.slice(5)) - 1 };
    }
    return null;
  };

  const capturing = () => !!window[Symbol.for("paneful.capturing")];
  // Ctrl + wheel (Windows) / Cmd + wheel (macOS): the same zoom steps as the
  // keys. One step per notch, at most one per 80 ms, so a fast wheel doesn't
  // run through every level at once.
  // macOS: a trackpad pinch reaches the page as Ctrl + wheel with no key
  // held, so a light brush of two fingers zoomed the panel (and the level is
  // saved). Ctrl + wheel there is swallowed and does nothing; only Cmd zooms.
  // Settings can turn the wheel zoom off (default off on macOS). Off, the
  // wheel is left alone and just scrolls.
  let wheelZoom = /*WHEEL*/true;
  window.addEventListener("paneful-wheel", (e) => (wheelZoom = e.detail === true));
  let wheelSum = 0;
  let wheelAt = 0;
  window.addEventListener(
    "wheel",
    (e) => {
      if (!(e.ctrlKey || (mac && e.metaKey))) return;
      if (mac && !e.metaKey) {
        e.preventDefault(); // pinch: swallowed, see above
        return;
      }
      if (!wheelZoom) return;
      e.preventDefault();
      if (capturing()) return;
      wheelSum += e.deltaMode === 0 ? e.deltaY : e.deltaY * 40;
      const now = Date.now();
      if (Math.abs(wheelSum) < 40 || now - wheelAt < 80) return;
      const via = `wheel dy ${Math.round(wheelSum)} mode ${e.deltaMode} ctrl ${+e.ctrlKey} meta ${+e.metaKey}`;
      call("shortcut", { action: wheelSum < 0 ? "zoom_in" : "zoom_out", via }).catch(() => {});
      wheelSum = 0;
      wheelAt = now;
    },
    { capture: true, passive: false },
  );

  // Page scale, for paneful.log: when devicePixelRatio, the pinch scale or
  // the CSS width moves, tell Rust (log only, see panel_view). Next to the
  // app's own zoom lines this tells an app zoom from one WebKit / WebView2
  // did on its own.
  let viewSent = "";
  const reportView = () => {
    const dpr = window.devicePixelRatio || 1;
    const scale = (window.visualViewport && window.visualViewport.scale) || 1;
    const w = window.innerWidth;
    const k = `${dpr.toFixed(3)} ${scale.toFixed(3)} ${w}`;
    if (k === viewSent) return;
    viewSent = k;
    call("panel_view", { dpr, scale, w }).catch(() => (viewSent = ""));
  };
  let viewTimer = 0;
  const viewSoon = () => {
    clearTimeout(viewTimer);
    viewTimer = setTimeout(reportView, 300);
  };
  window.addEventListener("resize", viewSoon);
  if (window.visualViewport) window.visualViewport.addEventListener("resize", viewSoon);
  window.addEventListener("load", viewSoon);

  window.addEventListener(
    "keydown",
    (e) => {
      const a = shortcutOf(e);
      if (!a) return;
      // Set to the platform's paste key (Ctrl/Cmd+V): in a text field it
      // stays a paste, and it is never swallowed, so X's own paste handling
      // is unchanged.
      if (a.action === "paste" && pasteKey(keys.paste)) {
        if (!e.repeat && !editable(e.target) && !editable(document.activeElement)) pasteLink();
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      // Zoom while picking posts for a capture would change the crop sizes.
      if (a.action.startsWith("zoom_") && capturing()) return;
      // Holding a toggle key would flip it on and off; only the first press counts.
      if (e.repeat && ["bar", "help", "settings", "capture", "zoom", "send", "reload", "hard_reload"].includes(a.action)) return;
      // Reloading a panel stuck on X's loading logo loads the same stuck
      // address again: go home instead (see goHome).
      if ((a.action === "reload" || a.action === "hard_reload") && stuck() && goHome("reload", true)) return;
      // This page knows which post is meant; Rust only opens it.
      if (a.action === "send") startPick();
      else if (a.action === "paste") {
        if (!e.repeat) pasteLink();
      } else call("shortcut", { ...a, via: `key ${e.code}` }).catch(() => {});
    },
    true,
  );
  // ---- paste a link to open it
  // Any key but Ctrl/Cmd+V works in text fields too, like the other
  // shortcuts. Ctrl/Cmd+V (pasteKey) only outside them: pasting into a
  // post, the search box or a DM stays X's.
  const NOT_TEXT = /^(checkbox|radio|button|submit|reset|range|color|file|image)$/i;
  const editable = (el) => {
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    if (!(el instanceof Element)) return false;
    if (el.isContentEditable) return true;
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
    if (el instanceof HTMLInputElement) return !NOT_TEXT.test(el.type || "");
    return false;
  };
  // One small box in the panel, in a closed shadow root so
  // X's styles and scripts don't reach it. Either a short message or the
  // question "open this address?" (Enter / Esc, or the buttons). No
  // confirm(): wry's macOS UI delegate always answers false.
  let ui = null;
  let pending = null; // address waiting for a yes
  let msgTimer = 0;
  const FONT = "font:600 13px/1.4 system-ui,-apple-system,'Segoe UI','Malgun Gothic',sans-serif;";
  const ensureUi = () => {
    if (ui) return ui;
    const host = document.createElement("div");
    host.style.cssText =
      "all:initial;position:fixed;z-index:2147483647;pointer-events:none;display:flex;justify-content:center;";
    const box = document.createElement("div");
    box.style.cssText =
      FONT + "max-width:min(560px,92vw);box-sizing:border-box;color:#fff;background:rgba(32,35,39,.97);" +
      "border:1px solid rgba(255,255,255,.12);border-radius:14px;padding:10px 14px;box-shadow:0 4px 16px rgba(0,0,0,.45);" +
      "pointer-events:auto;display:flex;flex-direction:column;gap:8px;";
    const text = document.createElement("div");
    const addr = document.createElement("div");
    addr.style.cssText =
      "font-weight:400;color:#8b98a5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;direction:ltr;";
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:8px;justify-content:flex-end;";
    const btn = (label, primary) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.style.cssText =
        FONT + "cursor:pointer;border-radius:999px;padding:5px 14px;" +
        (primary ? "background:#1d9bf0;color:#fff;border:1px solid #1d9bf0;" : "background:transparent;color:#eff3f4;border:1px solid #536471;");
      return b;
    };
    const go = btn("이동 (Enter)", true);
    const no = btn("취소 (Esc)", false);
    go.onclick = () => answer(true);
    no.onclick = () => answer(false);
    row.append(no, go);
    // "다른 패널에서 열기" with several panels: one button per panel.
    const pick = document.createElement("div");
    pick.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;";
    box.append(text, addr, row, pick);
    host.attachShadow({ mode: "closed" }).append(box);
    ui = { host, text, addr, row, pick, btn };
    return ui;
  };
  // Messages sit at the bottom; the question sits in the middle of the
  // panel, where the eye already is.
  const place = (center) => {
    Object.assign(ui.host.style, center
      ? { inset: "0", alignItems: "center", padding: "0" }
      : { inset: "auto 0 24px 0", alignItems: "flex-end", padding: "0" });
  };
  const show = () => {
    if (!ui.host.isConnected) document.documentElement.appendChild(ui.host);
  };
  const hide = () => {
    pending = null;
    choosing = null;
    clearTimeout(msgTimer);
    if (ui) ui.host.remove();
  };
  const say = (msg, ms) => {
    ensureUi();
    pending = null;
    ui.text.textContent = msg;
    ui.addr.style.display = "none";
    ui.row.style.display = "none";
    ui.pick.style.display = "none";
    choosing = null;
    place(false);
    show();
    clearTimeout(msgTimer);
    msgTimer = setTimeout(hide, ms || 3000);
  };
  // The app changed this panel's zoom: show the new value for a moment
  // (not over an open "go there?" question).
  window.addEventListener("paneful-zoom", (e) => {
    const p = Number(e.detail);
    if (!pending && !picking && p > 0) say(`배율 ${p}%`, 1200);
  });
  const ask = (url) => {
    ensureUi();
    pending = url;
    clearTimeout(msgTimer);
    ui.text.textContent = "복사한 링크로 이동할까?";
    ui.addr.textContent = url.replace(/^https:\/\//, "");
    ui.addr.title = url;
    ui.addr.style.display = "block";
    ui.row.style.display = "flex";
    ui.pick.style.display = "none";
    choosing = null;
    place(true);
    show();
  };
  // ---- open in another panel
  // The shortcut starts a pick: the posts get a frame under the pointer and
  // a click on one (anywhere on it: X doesn't see that click) sends its
  // address, the link around its time stamp (same rule as media.js). Enter
  // sends this page instead, Esc or the shortcut again cancels. With one
  // other panel the post opens there at once; with more, the panel layout
  // is drawn and the panel is picked on it (click or 1-9).
  let picking = false;
  let hovered = null;
  let frameUi = null; // { host, box }
  const ensureFrame = () => {
    if (frameUi) return frameUi;
    const host = document.createElement("div");
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483646;pointer-events:none;";
    const box = document.createElement("div");
    box.style.cssText =
      "position:fixed;box-sizing:border-box;border:2px solid #1d9bf0;border-radius:6px;" +
      "background:rgba(29,155,240,.08);display:none;pointer-events:none;";
    host.attachShadow({ mode: "closed" }).append(box);
    frameUi = { host, box };
    return frameUi;
  };
  const drawFrame = () => {
    if (!frameUi) return;
    const r = picking && hovered && hovered.isConnected ? hovered.getBoundingClientRect() : null;
    if (!r || r.width <= 0) return void (frameUi.box.style.display = "none");
    Object.assign(frameUi.box.style, {
      display: "block",
      left: `${r.left}px`,
      top: `${r.top}px`,
      width: `${r.width}px`,
      height: `${r.height}px`,
    });
  };
  const postAt = (t) => (t instanceof Element && !(ui && t === ui.host) ? t.closest(S("post")) : null);
  const postUrl = (art) => {
    if (!art || !art.isConnected) return null;
    return R.permalink(art);
  };
  // The hint stays up (no timer) until the pick ends.
  const hint = () => {
    say("다른 패널에서 열기: 열 게시물을 클릭 · 지금 페이지는 Enter · 취소 Esc", 1e9);
  };
  const startPick = () => {
    if (capturing()) return;
    if (picking) return stopPick("취소");
    hide();
    picking = true;
    const f = ensureFrame();
    if (!f.host.isConnected) document.documentElement.appendChild(f.host);
    drawFrame();
    hint();
  };
  const stopPick = (msg) => {
    if (!picking) return;
    picking = false;
    if (frameUi) frameUi.host.remove();
    if (msg) say(msg, 1500);
    else hide();
  };
  window.addEventListener("paneful-send", startPick);
  // The capture pick takes over the same clicks: never both at once.
  window.addEventListener("paneful-capture", () => stopPick());
  // Tracked all the time, so the post already under the pointer when the
  // shortcut is pressed gets its frame at once.
  document.addEventListener(
    "mouseover",
    (e) => {
      hovered = postAt(e.target);
      if (picking) drawFrame();
    },
    true,
  );
  // Pointer left the panel (no element it went to).
  document.addEventListener("mouseout", (e) => {
    if (e.relatedTarget) return;
    hovered = null;
    if (picking) drawFrame();
  });
  window.addEventListener("scroll", () => picking && drawFrame(), true);
  window.addEventListener("resize", () => picking && drawFrame());
  // Clicks on a post while picking are ours (X would open it); clicks
  // elsewhere (scrolling, the sidebar) stay X's.
  for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "auxclick"]) {
    window.addEventListener(
      t,
      (e) => {
        if (!picking) return;
        if (ui && e.composedPath().includes(ui.host)) return;
        const art = postAt(e.target);
        if (!art) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (t !== "click" || !e.isTrusted || e.button !== 0) return;
        const url = postUrl(art);
        if (!url) return void say("이 게시물은 주소를 못 찾음 · 다른 게시물을 클릭 · 취소 Esc", 1e9);
        stopPick();
        sendTo(url);
      },
      true,
    );
  }
  window.addEventListener(
    "keydown",
    (e) => {
      if (!picking) return;
      const enter = e.code === "Enter" || e.code === "NumpadEnter";
      if (!enter && e.code !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      stopPick(enter ? null : "취소");
      if (enter) sendTo(location.href);
    },
    true,
  );
  let choosing = null; // { url, targets } while asking which panel
  const sendTo = (url, to) =>
    call("send_link", { url, to: to || null }).then((r) => {
      if (r && r.to) say(`${r.to}에서 엶`);
      else if (r && r.targets && r.targets.length) choose(url, r.targets, r.me);
      else if (r && r.msg) say(r.msg);
    }, (e) => say(String(e || "열지 못함")));
  // The panel layout as it is on screen (same order and widths), this
  // panel greyed out, the others clickable.
  const choose = (url, targets, me) => {
    ensureUi();
    pending = null;
    clearTimeout(msgTimer);
    ui.text.textContent = "어느 패널에서 열까? (클릭 또는 숫자 키 · 취소 Esc)";
    ui.addr.textContent = url.replace(/^https:\/\//, "");
    ui.addr.title = url;
    ui.addr.style.display = "block";
    ui.row.style.display = "none";
    ui.pick.replaceChildren();
    const all = [...targets, ...(me ? [me] : [])].sort((a, b) => a.index - b.index);
    const map = document.createElement("div");
    map.style.cssText = "display:flex;gap:6px;width:min(520px,84vw);height:110px;";
    for (const t of all) {
      const self = me && t.id === me.id;
      const cell = document.createElement(self ? "div" : "button");
      if (!self) cell.type = "button";
      const share = Number(t.share) > 0 ? Number(t.share) : 1;
      cell.style.cssText =
        FONT + `flex:${share} 1 0;min-width:44px;box-sizing:border-box;border-radius:10px;padding:6px;` +
        "display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;overflow:hidden;" +
        `border:2px solid ${self ? "#38444d" : t.color};` +
        (self ? "background:rgba(255,255,255,.04);color:#6e767d;cursor:default;" : "background:#15202b;color:#eff3f4;cursor:pointer;");
      const num = document.createElement("div");
      num.textContent = String(t.index + 1);
      num.style.cssText = "font-size:22px;line-height:1;";
      const name = document.createElement("div");
      name.textContent = self ? `${t.label} (여기)` : t.label;
      name.style.cssText = "font-weight:400;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
      cell.append(num, name);
      if (!self) {
        cell.onmouseenter = () => (cell.style.background = "#1e2d3b");
        cell.onmouseleave = () => (cell.style.background = "#15202b");
        cell.onclick = () => {
          hide();
          sendTo(url, t.id);
        };
      }
      map.append(cell);
    }
    const no = ui.btn("취소 (Esc)", false);
    no.onclick = hide;
    const foot = document.createElement("div");
    foot.style.cssText = "display:flex;justify-content:flex-end;width:100%;";
    foot.append(no);
    ui.pick.append(map, foot);
    ui.pick.style.display = "flex";
    choosing = { url, targets };
    place(true);
    show();
  };
  // While choosing: 1-9 (the panel's place, like Ctrl+1..9) or Esc.
  window.addEventListener(
    "keydown",
    (e) => {
      if (!choosing || e.ctrlKey || e.metaKey || e.altKey) return;
      const m = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
      if (!m && e.code !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      const c = choosing;
      if (!m) return hide();
      const t = c.targets.find((x) => x.index === Number(m[1]) - 1);
      if (!t) return;
      hide();
      sendTo(c.url, t.id);
    },
    true,
  );
  function answer(yes) {
    const url = pending;
    hide();
    if (yes && url) call("open_link", { url }).catch(() => {});
  }
  // While asking: Enter = go, Esc = cancel, and X doesn't see either key.
  // Other keys pass through and leave the question up.
  window.addEventListener(
    "keydown",
    (e) => {
      if (!pending) return;
      const yes = e.code === "Enter" || e.code === "NumpadEnter";
      if (!yes && e.code !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) answer(yes);
    },
    true,
  );
  // A click anywhere else in the page cancels.
  window.addEventListener(
    "pointerdown",
    (e) => {
      if ((pending || choosing) && ui && !e.composedPath().includes(ui.host)) hide();
    },
    true,
  );
  // The "paste" shortcut (handled with the others above), or from the host
  // UI when it had focus (Rust sends paneful-paste).
  const pasteLink = () => {
    // Picking posts for a capture: a page change would drop the picks.
    if (capturing() || picking) return;
    call("paste_link").then((r) => {
      if (r && r.url) ask(r.url);
      else if (r && r.msg) say(r.msg);
    }, () => {});
  };
  window.addEventListener("paneful-paste", pasteLink);

  // ---- go to an X address inside the page (open_link, send_link)
  // Rust sends `paneful-go` (cancelable, the address in detail). Taken here,
  // the address changes the way X moves between its own pages: pushState,
  // then popstate, which X's router follows, so no new document. Not taken
  // (another site, X not up yet), Rust's snippet loads the address. A full
  // load of a post address used to leave macOS panels on X's loading logo.
  const onX = () => location.hostname === "x.com";
  const bornAt = Date.now(); // this document began
  const started = () => !!document.querySelector(S("booted"));
  window.addEventListener("paneful-go", (e) => {
    let u;
    try {
      u = new URL(String(e.detail));
    } catch (_) {
      return;
    }
    if (!onX() || u.origin !== location.origin || !started()) return;
    e.preventDefault();
    const to = u.pathname + u.search + u.hash;
    if (location.pathname + location.search + location.hash !== to) history.pushState(null, "", to);
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
  });

  // ---- loading bar
  // A thin moving line along the top of the panel while it is loading: X
  // before the 2026 rebuild shows nothing of its own, so a refresh looked
  // the same as a panel that hung. Only on that X (S("legacy")): the rebuilt
  // one flashes its logo. A new document can't tell which X it will be, so
  // what the last page of this panel was is kept in localStorage; a panel
  // not seen yet gets no bar. Shown
  // - from the start of every x.com document until X has drawn a post (or
  //   a few seconds after a page without posts is up),
  // - when Rust is about to load the page again (`paneful-loading`, sent to
  //   the old page, which stays on screen until the new one arrives),
  // - during Ctrl/Cmd+R inside the page, until X's request for the new posts
  //   has come back (below).
  // Closed shadow root and inline styles only, like the message box. Never
  // during a capture: it would be in the screenshots.
  let bar = null; // { host, anim }
  let barOn = false;
  let barAt = 0;
  let barTimer = 0;
  let barEnd = 0;
  const ensureBar = () => {
    if (bar) return bar;
    const host = document.createElement("div");
    host.style.cssText =
      "all:initial;position:fixed;left:0;right:0;top:0;height:3px;z-index:2147483647;pointer-events:none;overflow:hidden;";
    const line = document.createElement("div");
    line.style.cssText = "position:absolute;top:0;bottom:0;left:0;width:40%;background:#1d9bf0;border-radius:2px;";
    host.attachShadow({ mode: "closed" }).append(line);
    let anim = null;
    try {
      anim = line.animate([{ transform: "translateX(-100%)" }, { transform: "translateX(250%)" }], {
        duration: 1100,
        iterations: Infinity,
        easing: "ease-in-out",
      });
    } catch (_) {
      line.style.width = "100%"; // no Web Animations: a still line
    }
    bar = { host, anim };
    return bar;
  };
  // Also puts the bar back if the page threw it out (X building its page).
  const mountBar = () => {
    if (barOn && document.documentElement && !bar.host.isConnected) document.documentElement.appendChild(bar.host);
  };
  const hideBar = () => {
    clearTimeout(barTimer);
    clearTimeout(barEnd);
    barOn = false;
    if (bar) bar.host.remove();
  };
  // Up for at most `ms`; whoever started it ends it sooner (endBar).
  const showBar = (ms) => {
    if (capturing()) return;
    ensureBar();
    if (!barOn) barAt = Date.now();
    barOn = true;
    mountBar();
    clearTimeout(barTimer);
    clearTimeout(barEnd);
    barTimer = setTimeout(hideBar, ms);
  };
  // Not gone in a blink: a refresh that came back at once still shows.
  const endBar = () => {
    if (!barOn) return;
    clearTimeout(barEnd);
    barEnd = setTimeout(hideBar, Math.max(0, 500 - (Date.now() - barAt)));
  };
  window.addEventListener("paneful-capture", hideBar);
  const LEGACY_KEY = "paneful.legacyUi";
  const legacyNow = () => {
    try {
      return !!document.querySelector(S("legacy"));
    } catch (_) {
      return false;
    }
  };
  const legacyLast = () => {
    try {
      return localStorage.getItem(LEGACY_KEY) === "1";
    } catch (_) {
      return false;
    }
  };
  window.addEventListener("paneful-loading", () => {
    if (onX() && started() ? legacyNow() : legacyLast()) showBar(20000);
  });

  // ---- "게시물 N개 표시" after a refresh
  // X draws the timeline it already had and puts posts that came in since
  // behind a "Show N posts" button at the top, so a refresh after a while
  // showed only that button and it took a second refresh to see the posts.
  // For a few seconds after a refresh (a page load, or Ctrl/Cmd+R below)
  // that button is clicked for the user. Never at other times: new posts
  // that arrive while reading stay behind the button, as X means them to.
  // The button has no name of its own in the page and its words depend on
  // the language, so besides the rule (S("newPosts")) it must: sit above
  // the first post, on screen, across most of the column, with a short text
  // that has a number in it and nothing else inside (no link, no picture).
  const newPostsButton = () => {
    const col = document.querySelector(S("column"));
    const first = col && col.querySelector(S("post"));
    if (!first) return null;
    const cw = col.getBoundingClientRect().width;
    const top = first.getBoundingClientRect().top;
    for (const b of col.querySelectorAll(S("newPosts"))) {
      if (!(first.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_PRECEDING)) break;
      if (b.closest(S("post")) || b.closest(S("modal")) || b.disabled) continue;
      if (b.querySelector("a[href], img, video, input, textarea, button, [role='button']")) continue;
      const t = (b.textContent || "").trim();
      if (!t || t.length > 60 || !/\p{Nd}/u.test(t)) continue;
      const r = b.getBoundingClientRect();
      if (r.height <= 0 || r.height > 120 || r.width < cw * 0.6) continue;
      if (r.top < 0 || r.bottom > window.innerHeight || r.bottom > top + 1) continue;
      return b;
    }
    return null;
  };
  let freshUntil = 0;
  let freshTimer = 0;
  const freshTick = () => {
    if (Date.now() > freshUntil) {
      clearInterval(freshTimer);
      freshTimer = 0;
      return;
    }
    if (capturing() || picking || !onX()) return;
    let b = null;
    try {
      b = newPostsButton();
    } catch (_) {}
    if (!b) return;
    freshUntil = 0; // once per refresh
    b.click();
  };
  const watchNewPosts = (ms) => {
    freshUntil = Date.now() + ms;
    if (!freshTimer) freshTimer = setInterval(freshTick, 250);
  };

  // A new document (app start, real reload, coming back from another site):
  // bar until X has drawn a post, and the button watched for a while after.
  if (onX()) {
    const LOAD_MS = 20000;
    if (legacyLast()) showBar(LOAD_MS);
    watchNewPosts(30000);
    let upAt = 0;
    const loadTick = setInterval(() => {
      mountBar();
      let post = null;
      try {
        post = document.querySelector(S("post"));
      } catch (_) {}
      if (!upAt && started()) {
        upAt = Date.now();
        // Which X this is, for the next load; the rebuilt one gets no bar.
        const legacy = legacyNow();
        try {
          localStorage.setItem(LEGACY_KEY, legacy ? "1" : "0");
        } catch (_) {}
        if (!legacy) hideBar();
      }
      // A page without posts (messages, settings): a few seconds after X is up.
      if (post || (upAt && Date.now() - upAt > 4000) || Date.now() - bornAt > LOAD_MS) {
        clearInterval(loadTick);
        endBar();
      }
    }, 250);
  }

  // ---- new posts without loading the page again (Ctrl/Cmd+R)
  // Rust sends `paneful-refresh` (cancelable). Taken here when this page is
  // one of X's own menu pages (home, notifications, messages, ...): the menu
  // link of the page we are on is clicked, which is how X itself refreshes
  // a page it is already showing (from the top: X only scrolls up when the
  // page is scrolled down). No new document, so nothing of the old page is
  // left behind in memory. Not taken (a post, someone's profile, a search,
  // X not up, another site): Rust's snippet reloads the page.
  // The loading bar runs until a request to X's API (R.text("apiPath"))
  // that began after the click has come back, at most SOFT_MS.
  const SOFT_MS = 3000;
  let softAt = 0; // performance.now() of the click while waiting, else 0
  try {
    new PerformanceObserver((list) => {
      if (!softAt) return;
      const api = R.text("apiPath");
      for (const en of list.getEntries()) {
        if (en.startTime < softAt || !String(en.name).includes(api)) continue;
        softAt = 0;
        endBar();
        return;
      }
    }).observe({ type: "resource" });
  } catch (_) {}
  const menuLinkHere = () => {
    const here = location.pathname.replace(/\/+$/, "") || "/";
    for (const a of document.querySelectorAll("a[href]")) {
      const href = (a.getAttribute("href") || "").replace(/\/+$/, "") || "/";
      if (href !== here) continue;
      // Not a link inside the page's own content (a post, a profile header).
      if (a.closest(S("column")) || a.closest(S("post")) || a.closest(S("modal"))) continue;
      return a;
    }
    return null;
  };
  window.addEventListener("paneful-refresh", (e) => {
    if (!onX() || !started()) return;
    let a = null;
    try {
      a = menuLinkHere();
    } catch (_) {}
    if (!a) return;
    e.preventDefault();
    window.scrollTo(0, 0);
    if (legacyNow()) {
      softAt = performance.now();
      showBar(SOFT_MS);
    }
    watchNewPosts(10000);
    a.click();
  });

  // ---- stuck on X's loading logo
  // X didn't draw a page (S("booted")) STUCK_MS after this document began:
  // go to x.com/home, where the app starts and which has loaded every time.
  // At most once a minute on its own (sessionStorage outlives the load), so
  // a home page that doesn't start either doesn't loop; Cmd/Ctrl+R on a
  // stuck panel always goes (keydown above).
  const STUCK_MS = 15000;
  const STUCK_KEY = "paneful.stuckHome";
  const stuck = () => onX() && document.readyState !== "loading" && !started() && Date.now() - bornAt > 5000;
  const goHome = (why, force) => {
    if (location.pathname === "/home" && !force) return false;
    let last = 0;
    try {
      last = Number(sessionStorage.getItem(STUCK_KEY)) || 0;
    } catch (_) {}
    if (!force && Date.now() - last < 60000) return false;
    try {
      sessionStorage.setItem(STUCK_KEY, String(Date.now()));
    } catch (_) {}
    call("panel_stuck", { path: location.pathname, why }).catch(() => {});
    location.replace("https://x.com/home");
    return true;
  };
  if (onX()) setTimeout(() => stuck() && goHome("timer", false), STUCK_MS);

  // ---- unread counts
  // Badge = a leaf element on the nav link whose text is just a number
  // ("3", "20+"). The nav link is the left sidebar on wide panels and the
  // bottom bar on narrow ones. No link (e.g. a page without the nav): the
  // "(3)" X puts in front of the title, for 알림 only.
  const BADGE = /^\d{1,4}\+?$/;
  const badgeIn = (a) => {
    if (!a) return "";
    for (const el of a.querySelectorAll(S("badge"))) {
      if (el.childElementCount) continue;
      const t = (el.textContent || "").trim();
      if (BADGE.test(t)) return t;
    }
    return "";
  };
  const readUnread = () => {
    const nl = document.querySelector(S("notifLink"));
    const ml = document.querySelector(S("dmLink"));
    let n = badgeIn(nl);
    if (!nl) {
      const m = /^\((\d{1,4}\+?)\)\s/.exec(document.title || "");
      n = m ? m[1] : "";
    }
    return { n, dm: badgeIn(ml) };
  };
  let sent = "";
  const FRESH_MS = 20000;
  const checkUnread = () => {
    const u = readUnread();
    const key = u.n + "|" + u.dm;
    if (key === sent) return;
    sent = key;
    // Counts in the first seconds after a load were there before (Rust
    // sends no system notification for them).
    const fresh = performance.now() < FRESH_MS;
    call("panel_unread", { ...u, fresh }).catch(() => (sent = "")); // retried on the next tick
  };
  // Cheap (two selectors) and only sends on change.
  // Driven by DOM changes, not only a timer: in a hidden page (window in
  // the tray, panels hidden) Chromium slows repeating timers down to once a
  // minute after a few minutes, while X still gets its updates over the
  // network and still renders the badge, and MutationObserver callbacks
  // still run. One check per burst of changes; a one-shot timeout started
  // from the observer isn't a chained timer, so it isn't held back that far.
  let queued = false;
  const soon = () => {
    if (queued) return;
    queued = true;
    setTimeout(() => {
      queued = false;
      checkUnread();
    }, 500);
  };
  const watch = () => {
    new MutationObserver(soon).observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  };
  if (document.documentElement) watch();
  else document.addEventListener("DOMContentLoaded", watch);
  setInterval(checkUnread, 5000); // fallback, e.g. a badge the observer missed
  document.addEventListener("DOMContentLoaded", checkUnread);
  // ---- window hidden to the tray: no sound
  // Rust sends this before the window hides and after it is back. Paused
  // media stay paused when it is back (X's play button resumes them).
  let quiet = false;
  const hush = () => {
    for (const m of document.querySelectorAll("video, audio")) if (!m.paused) m.pause();
  };
  window.addEventListener("paneful-hidden", (e) => {
    quiet = e.detail === true;
    if (quiet) hush();
  });
  // X starts videos on its own (autoplay on scroll, next video): stop
  // them while hidden. "play" doesn't bubble, so listen while capturing.
  document.addEventListener(
    "play",
    (e) => {
      if (quiet && e.target instanceof HTMLMediaElement) e.target.pause();
    },
    true,
  );

  // ---- X's own shortcuts, moved
  // { remap: [{binding, send: [{key, code, keyCode, shift}]}], block: [binding] }
  // Registered last: the pick / question / panel choice handlers above
  // take their keys first. Never in a text field or while the IME is
  // composing: typing a post stays exactly as it was.
  let xkeys = /*XKEYS*/null || { remap: [], block: [] };
  call("panel_xkeys").then((k) => (xkeys = k || xkeys), () => {});
  window.addEventListener("paneful-xkeys", (e) => {
    if (e.detail && typeof e.detail === "object") xkeys = e.detail;
  });
  const swallowed = new Set(); // codes whose keyup X shouldn't see either
  const fire = (type, s, repeat) => {
    const ev = new KeyboardEvent(type, {
      key: s.key,
      code: s.code,
      shiftKey: !!s.shift,
      repeat: !!repeat,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    // Chromium and WebKit leave these 0 on a constructed event.
    for (const p of ["keyCode", "which"]) {
      try {
        Object.defineProperty(ev, p, { get: () => s.keyCode });
      } catch (_) {}
    }
    (document.activeElement || document.body || document.documentElement).dispatchEvent(ev);
  };
  window.addEventListener(
    "keydown",
    (e) => {
      if (!e.isTrusted) return; // ours (fire) or the page's own
      if (!xkeys.remap.length && !xkeys.block.length) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (editable(e.target) || editable(document.activeElement)) return;
      if (capturing() || picking || pending || choosing) return;
      const r = xkeys.remap.find((x) => hit(x.binding, e));
      if (!r && !xkeys.block.some((b) => hit(b, e))) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      swallowed.add(e.code);
      if (!r) return;
      for (const s of r.send) {
        fire("keydown", s, e.repeat);
        fire("keyup", s, false);
      }
    },
    true,
  );
  window.addEventListener(
    "keyup",
    (e) => {
      if (!e.isTrusted || !swallowed.delete(e.code)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true,
  );

  const focused = () => call("panel_focused").catch(() => {});
  window.addEventListener("focus", focused);
  // WKWebView (macOS) doesn't reliably fire window "focus" when the click
  // moves between webviews of the same window (WebKit bug 226025 and
  // friends), so the active-panel marker stayed on the old panel. A click
  // or focus inside the page is proof enough. panel_focused only relayouts
  // when the active panel actually changes.
  document.addEventListener("pointerdown", focused, true);
  document.addEventListener("focusin", focused, true);
  const ready = () => {
    if (document.hasFocus()) focused();
  };
  document.addEventListener("DOMContentLoaded", ready);
})();
