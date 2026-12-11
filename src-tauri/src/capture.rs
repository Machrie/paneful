//! Post capture: pick the first and last post in a panel and get one PNG of
//! that range as X shows it, with profile pictures, names and @handles
//! swapped for 익명N.
//!
//! 1. capture.js (panel) scrolls through the range. Before each step it
//!    hides X's sticky/fixed bars and lays masks (익명N) over avatars,
//!    names and handles in its own overlay, then calls `capture_shot`
//!    twice: once plain, once masked, each with the rectangles of the
//!    posts (or parts of a tall post) visible in that frame.
//! 2. `capture_shot` takes a screenshot of the panel (snap.rs), crops the
//!    rectangles out right away and keeps only those. If the page moved
//!    while the shot was taken, capture.js calls `capture_drop` and retries,
//!    so a frame where the masks might not line up is never used.
//! 3. `capture_order` decides the order the posts are stacked in: oldest
//!    first, since a timeline shows the newest on top but is read top to
//!    bottom. Reposts and pinned posts stay where they were (`arrange`).
//!    capture.js skips it on a post's own page (a conversation, not a
//!    timeline). Only the stacking order changes, never what is shot.
//! 4. `capture_finish` stacks the crops top to bottom (one image with masks,
//!    one without), trims both to their content with an even margin, adds
//!    the top post's link line under the one without masks, hides the
//!    panels and opens the preview in the host UI.
//! 5. The preview (ui/capture.js) shows `capture_slice`s of either image;
//!    `capture_export` saves it to the save folder (media::save_dir) and/or
//!    copies it to the clipboard.

use serde::{Deserialize, Serialize};
use std::{
    io::Write,
    path::PathBuf,
    sync::{Mutex, OnceLock},
    time::Instant,
};
use tauri::{AppHandle, Emitter, Manager, Runtime, State, Webview};
use tauri_plugin_clipboard_manager::ClipboardExt;

use crate::{media, snap, AppState, HOST};

pub const SCRIPT: &str = include_str!("capture.js");

/// Per version (masked / plain). 40M px is e.g. 1200 x 33000.
const MAX_PIXELS: u64 = 40_000_000;
const MAX_CROPS_PER_SHOT: usize = 64;
/// capture.js stops at 150 posts.
const MAX_POSTS: usize = 1000;

/// One rectangle of a screenshot, in CSS px of the panel's viewport.
#[derive(Deserialize, Debug, Clone, Copy)]
pub struct Crop {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Img {
    pub w: u32,
    pub h: u32,
    pub rgba: Vec<u8>,
}

struct Part {
    shot: u32,
    anon: bool,
    /// The top post's link line, for under the plain version only.
    link: bool,
    /// Which post of the range this is (part of), counted from the top of
    /// the screen: what `Session::order` refers to.
    post: Option<u32>,
    img: Img,
}

struct Session {
    label: String,
    next: u32,
    parts: Vec<Part>,
    /// Posts in the order to stack them (`capture_order`). None: as shot.
    order: Option<Vec<u32>>,
    t: Timing,
}

/// Where the time of one capture goes, for the log (ms).
#[derive(Default)]
struct Timing {
    begun: Option<Instant>,
    shots: u32,
    dropped: u32,
    /// The OS screenshot (snap.rs), PNG encode inside it included.
    snap_ms: f64,
    /// Decoding that PNG and cutting the crops out.
    decode_ms: f64,
    snap_max_ms: f64,
    /// Parts of `snap_ms` (snap.rs): reaching the main thread, the OS
    /// taking the picture, reading its bytes. The rest is the way back.
    wait_ms: f64,
    take_ms: f64,
    read_ms: f64,
    png_bytes: u64,
    /// Size of the last screenshot, px.
    shot_px: (u32, u32),
    /// How the last screenshot was taken (snap.rs).
    via: &'static str,
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

struct Done {
    anon: Img,
    plain: Img,
}

fn session() -> &'static Mutex<Option<Session>> {
    static S: OnceLock<Mutex<Option<Session>>> = OnceLock::new();
    S.get_or_init(Default::default)
}

fn done() -> &'static Mutex<Option<Done>> {
    static D: OnceLock<Mutex<Option<Done>>> = OnceLock::new();
    D.get_or_init(Default::default)
}

// ---------------------------------------------------------------- pixels

fn decode_rgba(png_bytes: &[u8]) -> Result<Img, String> {
    let mut dec = png::Decoder::new(std::io::Cursor::new(png_bytes));
    dec.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = dec.read_info().map_err(|e| e.to_string())?;
    let (w, h) = {
        let i = reader.info();
        (i.width, i.height)
    };
    if w as u64 * h as u64 > 100_000_000 {
        return Err("screenshot too large".into());
    }
    let mut buf = vec![0; reader.output_buffer_size().ok_or("screenshot too large")?];
    let info = reader.next_frame(&mut buf).map_err(|e| e.to_string())?;
    buf.truncate(info.buffer_size());
    let rgba = match info.color_type {
        png::ColorType::Rgba => buf,
        png::ColorType::Rgb => buf.chunks_exact(3).flat_map(|p| [p[0], p[1], p[2], 255]).collect(),
        png::ColorType::GrayscaleAlpha => buf.chunks_exact(2).flat_map(|p| [p[0], p[0], p[0], p[1]]).collect(),
        png::ColorType::Grayscale => buf.iter().flat_map(|&g| [g, g, g, 255]).collect(),
        png::ColorType::Indexed => return Err("unexpected indexed png".into()),
    };
    Ok(Img { w, h, rgba })
}

pub fn encode_png(img: &Img) -> Result<Vec<u8>, String> {
    let mut out = vec![];
    {
        let mut enc = png::Encoder::new(&mut out, img.w, img.h);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        let mut wr = enc.write_header().map_err(|e| e.to_string())?;
        wr.write_image_data(&img.rgba).map_err(|e| e.to_string())?;
    }
    Ok(out)
}

/// Cut a CSS-px rectangle out of a screenshot taken of a `view_w` CSS px
/// wide viewport. None when the rectangle is empty after clamping.
pub fn crop(shot: &Img, view_w: f64, c: Crop) -> Option<Img> {
    if !view_w.is_finite() || view_w <= 0.0 || ![c.x, c.y, c.w, c.h].iter().all(|v| v.is_finite()) {
        return None;
    }
    let scale = shot.w as f64 / view_w;
    let px = |v: f64, max: u32| (v * scale).round().clamp(0.0, max as f64) as u32;
    let (x0, x1) = (px(c.x, shot.w), px(c.x + c.w, shot.w));
    let (y0, y1) = (px(c.y, shot.h), px(c.y + c.h, shot.h));
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    let (w, h) = (x1 - x0, y1 - y0);
    let mut rgba = Vec::with_capacity((w * h * 4) as usize);
    for y in y0..y1 {
        let row = ((y * shot.w + x0) * 4) as usize;
        rgba.extend_from_slice(&shot.rgba[row..row + (w * 4) as usize]);
    }
    Some(Img { w, h, rgba })
}

/// Stack top to bottom. Width = the first part's; a part of another width
/// (display scale changed mid-capture) is cut or padded with black.
pub fn stack<'a>(parts: impl Iterator<Item = &'a Img>) -> Option<Img> {
    let mut out: Option<Img> = None;
    for p in parts {
        let o = out.get_or_insert_with(|| Img { w: p.w, h: 0, rgba: vec![] });
        let w = o.w as usize;
        for y in 0..p.h as usize {
            let row = &p.rgba[y * p.w as usize * 4..(y + 1) * p.w as usize * 4];
            let n = row.len().min(w * 4);
            o.rgba.extend_from_slice(&row[..n]);
            for _ in 0..(w * 4 - n) / 4 {
                o.rgba.extend_from_slice(&[0, 0, 0, 255]);
            }
        }
        o.h += p.h;
    }
    out
}

/// One post of the range, as capture.js read it off the page.
#[derive(Deserialize, Debug, Clone)]
pub struct PostMeta {
    /// The number in the post's address. They are handed out in order of
    /// time, so the bigger one is the newer post. None: no address (an ad).
    pub id: Option<String>,
    /// A repost or a pinned post: its number says nothing about when it
    /// got to this place in the timeline, so it stays where it is.
    pub fixed: bool,
}

fn post_number(id: Option<&str>) -> Option<u64> {
    let id = id?;
    (!id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())).then(|| id.parse().ok()).flatten()
}

/// The order to stack the posts in, given in screen order: indices into
/// `posts`, oldest first.
///
/// - Posts that follow each other on screen with rising numbers are one
///   group and stay together in that order: a timeline is newest first, so
///   two posts in a row the other way round are a thread or a post with its
///   reply, drawn joined by a line.
/// - A fixed post (repost, pinned, no number) keeps its place among the
///   groups; the groups take the remaining places, by the number of their
///   last post, the one that put the group where it is in the timeline.
pub fn arrange(posts: &[PostMeta]) -> Vec<u32> {
    // (posts, number of the last one; None = fixed)
    let mut units: Vec<(Vec<u32>, Option<u64>)> = vec![];
    for (i, p) in posts.iter().enumerate() {
        let n = if p.fixed { None } else { post_number(p.id.as_deref()) };
        match (units.last_mut(), n) {
            (Some((group, Some(last))), Some(n)) if n > *last => {
                group.push(i as u32);
                *last = n;
            }
            _ => units.push((vec![i as u32], n)),
        }
    }
    let mut free: Vec<(Vec<u32>, u64)> = units.iter().filter_map(|(g, n)| n.map(|n| (g.clone(), n))).collect();
    free.sort_by_key(|&(_, n)| n);
    let mut free = free.into_iter();
    units
        .into_iter()
        .flat_map(|(g, n)| match n {
            Some(_) => free.next().map(|(g, _)| g).unwrap_or_default(),
            None => g,
        })
        .collect()
}

/// `parts` in the order of `order` (posts by index); the parts of one post
/// stay as shot. A part of a post not in `order` goes last.
fn in_order<'a>(parts: impl Iterator<Item = &'a Part>, order: Option<&[u32]>) -> Vec<&'a Img> {
    let mut parts: Vec<&Part> = parts.collect();
    if let Some(order) = order {
        let rank = |p: &Part| p.post.and_then(|i| order.iter().position(|&o| o == i)).unwrap_or(usize::MAX);
        parts.sort_by_key(|p| rank(p));
    }
    parts.into_iter().map(|p| &p.img).collect()
}

/// Even margin around the finished picture, in the panel's CSS px.
const MARGIN_CSS: f64 = 24.0;

fn px_at(img: &Img, x: u32, y: u32) -> [u8; 4] {
    let i = ((y * img.w + x) * 4) as usize;
    [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2], img.rgba[i + 3]]
}

fn near(a: [u8; 4], b: [u8; 4]) -> bool {
    a.iter().zip(b).all(|(&x, y)| x.abs_diff(y) <= 8)
}

/// The page background: the most common color down the left edge (X's
/// padding left of the avatars).
fn background(img: &Img) -> [u8; 4] {
    let mut counts: std::collections::HashMap<[u8; 4], u32> = Default::default();
    for y in 0..img.h {
        *counts.entry(px_at(img, 0, y)).or_default() += 1;
    }
    counts.into_iter().max_by_key(|&(c, n)| (n, c)).map(|(c, _)| c).unwrap_or([0, 0, 0, 255])
}

/// A row that is only background, or background and a divider line (one
/// color, one run at least half as wide as the row; X insets some of its
/// lines). Returns the line's color, or `bg`.
fn row_color(img: &Img, y: u32, bg: [u8; 4]) -> Option<[u8; 4]> {
    let Some(x0) = (0..img.w).find(|&x| !near(px_at(img, x, y), bg)) else {
        return Some(bg);
    };
    let c = px_at(img, x0, y);
    let x1 = (x0..img.w).find(|&x| !near(px_at(img, x, y), c)).unwrap_or(img.w);
    let rest_bg = (x1..img.w).all(|x| near(px_at(img, x, y), bg));
    (rest_bg && (x1 - x0) * 2 >= img.w).then_some(c)
}

/// The box to keep: rows and columns with content in them, without the
/// background and divider lines X leaves at the edges (how much of those
/// a crop gets depends on where the post was cut). Divider lines inside
/// stay. `line_max`: at most this many non-background rows are dropped at
/// each end, so a post that really ends in a flat band keeps it.
/// None when there is no content at all.
pub fn content_box(img: &Img, bg: [u8; 4], line_max: u32) -> Option<(u32, u32, u32, u32)> {
    if img.w == 0 || img.h == 0 {
        return None;
    }
    let flat: Vec<Option<[u8; 4]>> = (0..img.h).map(|y| row_color(img, y, bg)).collect();
    let edge = |ys: &mut dyn Iterator<Item = u32>| -> Option<u32> {
        // first row of the current run of non-background flat rows
        let mut run: Option<u32> = None;
        let mut lines = 0;
        for y in ys {
            match flat[y as usize] {
                Some(c) if near(c, bg) => run = None,
                Some(_) => {
                    let start = *run.get_or_insert(y);
                    lines += 1;
                    if lines > line_max {
                        return Some(start);
                    }
                }
                None => return Some(y),
            }
        }
        None
    };
    let top = edge(&mut (0..img.h))?;
    let bottom = edge(&mut (0..img.h).rev())? + 1;
    let (mut left, mut right) = (img.w, 0);
    for y in top..bottom {
        if flat[y as usize].is_some() {
            continue;
        }
        if let Some(x) = (0..left).find(|&x| !near(px_at(img, x, y), bg)) {
            left = x;
        }
        if let Some(x) = (right..img.w).rev().find(|&x| !near(px_at(img, x, y), bg)) {
            right = x + 1;
        }
    }
    if right <= left {
        // only flat rows (lines) inside: keep the full width
        (left, right) = (0, img.w);
    }
    Some((left, top, right, bottom))
}

/// `img` cut to `bx` with `m` px of `bg` on every side.
pub fn framed(img: &Img, bx: (u32, u32, u32, u32), m: u32, bg: [u8; 4]) -> Img {
    let (l, t, r, b) = bx;
    let (w, h) = (r - l + 2 * m, b - t + 2 * m);
    let mut rgba = Vec::with_capacity((w * h * 4) as usize);
    let fill = |out: &mut Vec<u8>, n: u32| (0..n).for_each(|_| out.extend_from_slice(&bg));
    fill(&mut rgba, w * m);
    for y in t..b {
        fill(&mut rgba, m);
        let i = ((y * img.w + l) * 4) as usize;
        rgba.extend_from_slice(&img.rgba[i..i + ((r - l) * 4) as usize]);
        fill(&mut rgba, m);
    }
    fill(&mut rgba, w * m);
    Img { w, h, rgba }
}

/// Space between the last post and the link line, in the panel's CSS px.
const LINK_GAP_CSS: f64 = 16.0;

/// `framed` (content with `m` px of `bg` around it) with the text of `link`
/// (a shot of the link line on the same background) added under the
/// content: `gap` px below it, lined up with its left edge, `m` px under it,
/// cut at the right margin if too long.
pub fn with_link(framed: &Img, link: &Img, m: u32, gap: u32, bg: [u8; 4]) -> Img {
    let Some((l, t, r, b)) = content_box(link, bg, 0) else {
        return framed.clone();
    };
    if framed.h < m || framed.w <= 2 * m {
        return framed.clone();
    }
    let w = framed.w;
    let tw = (r - l).min(w - 2 * m);
    let keep = framed.h - m;
    let mut rgba = framed.rgba[..(keep * w * 4) as usize].to_vec();
    let fill = |out: &mut Vec<u8>, n: u32| (0..n).for_each(|_| out.extend_from_slice(&bg));
    fill(&mut rgba, w * gap);
    for y in t..b {
        fill(&mut rgba, m);
        let i = ((y * link.w + l) * 4) as usize;
        rgba.extend_from_slice(&link.rgba[i..i + (tw * 4) as usize]);
        fill(&mut rgba, w - m - tw);
    }
    fill(&mut rgba, w * m);
    Img { w, h: keep + gap + (b - t) + m, rgba }
}

/// Rows [y, y+h) of an image.
fn rows(img: &Img, y: u32, h: u32) -> Img {
    let y = y.min(img.h);
    let h = h.min(img.h - y);
    let a = (y * img.w * 4) as usize;
    let b = ((y + h) * img.w * 4) as usize;
    Img { w: img.w, h, rgba: img.rgba[a..b].to_vec() }
}

fn file_stem(s: Option<&str>) -> String {
    match s {
        Some(s) if !s.is_empty() && s.len() <= 60 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') => {
            s.to_string()
        }
        _ => "paneful_capture".into(),
    }
}

// ---------------------------------------------------------------- panel commands

fn panel_only(wv: &Webview) -> Result<(), String> {
    if wv.label().starts_with("panel-") {
        Ok(())
    } else {
        Err("not a panel".into())
    }
}

/// A new capture in this panel (drops any unfinished one).
#[tauri::command]
pub async fn capture_begin(webview: Webview) -> Result<(), String> {
    panel_only(&webview)?;
    *session().lock().unwrap() = Some(Session {
        label: webview.label().to_string(),
        next: 1,
        parts: vec![],
        order: None,
        t: Timing { begun: Some(Instant::now()), ..Default::default() },
    });
    Ok(())
}

#[derive(Serialize)]
pub struct ShotResult {
    id: u32,
    /// Size limit reached: this shot was kept, stop after it.
    full: bool,
}

/// Screenshot the calling panel and keep `crops` of it (in order).
/// `posts`: for each crop, which post of the range it shows.
#[tauri::command]
pub async fn capture_shot(
    webview: Webview,
    view_w: f64,
    anon: bool,
    crops: Vec<Crop>,
    posts: Option<Vec<u32>>,
    link: Option<bool>,
) -> Result<ShotResult, String> {
    let link = link.unwrap_or(false);
    if link && (anon || crops.len() != 1) {
        return Err("bad link shot".into());
    }
    if posts.as_ref().is_some_and(|p| p.len() != crops.len()) {
        return Err("bad posts".into());
    }
    panel_only(&webview)?;
    if crops.is_empty() || crops.len() > MAX_CROPS_PER_SHOT {
        return Err("bad crops".into());
    }
    {
        let s = session().lock().unwrap();
        if s.as_ref().is_none_or(|s| s.label != webview.label()) {
            return Err("no capture in progress".into());
        }
    }
    let t0 = Instant::now();
    let snap::Shot { png, via, wait_ms, take_ms, read_ms } = snap::png(&webview).await?;
    let snap_ms = ms(t0);
    let png_bytes = png.len() as u64;
    let t1 = Instant::now();
    type Cut = (Vec<(Option<u32>, Img)>, (u32, u32));
    let (imgs, shot_px) = tauri::async_runtime::spawn_blocking(move || -> Result<Cut, String> {
        let shot = decode_rgba(&png)?;
        let px = (shot.w, shot.h);
        let post = |i: usize| posts.as_ref().map(|p| p[i]);
        Ok((crops.into_iter().enumerate().filter_map(|(i, c)| Some((post(i), crop(&shot, view_w, c)?))).collect(), px))
    })
    .await
    .map_err(|e| e.to_string())??;
    let decode_ms = ms(t1);
    if imgs.is_empty() {
        return Err("nothing to crop".into());
    }
    let mut guard = session().lock().unwrap();
    let s = guard.as_mut().filter(|s| s.label == webview.label()).ok_or("no capture in progress")?;
    let id = s.next;
    s.next += 1;
    s.t.shots += 1;
    s.t.snap_ms += snap_ms;
    s.t.snap_max_ms = s.t.snap_max_ms.max(snap_ms);
    s.t.decode_ms += decode_ms;
    s.t.png_bytes += png_bytes;
    s.t.shot_px = shot_px;
    s.t.via = via;
    s.t.wait_ms += wait_ms;
    s.t.take_ms += take_ms;
    s.t.read_ms += read_ms;
    for (post, img) in imgs {
        s.parts.push(Part { shot: id, anon, link, post, img });
    }
    let px: u64 = s.parts.iter().filter(|p| p.anon == anon && !p.link).map(|p| p.img.w as u64 * p.img.h as u64).sum();
    Ok(ShotResult { id, full: px >= MAX_PIXELS })
}

/// The page moved while shot `id` was taken: forget its crops.
#[tauri::command]
pub async fn capture_drop(webview: Webview, id: u32) -> Result<(), String> {
    panel_only(&webview)?;
    if let Some(s) = session().lock().unwrap().as_mut().filter(|s| s.label == webview.label()) {
        s.parts.retain(|p| p.shot != id);
        s.t.dropped += 1;
    }
    Ok(())
}

/// Decide the order the posts shot so far are stacked in (`arrange`) and
/// return it, so capture.js knows which post ends up on top (the link line
/// is that post's). `posts`: in screen order, as numbered in `capture_shot`.
#[tauri::command]
pub async fn capture_order(webview: Webview, posts: Vec<PostMeta>) -> Result<Vec<u32>, String> {
    panel_only(&webview)?;
    if posts.len() > MAX_POSTS {
        return Err("bad posts".into());
    }
    let mut guard = session().lock().unwrap();
    let s = guard.as_mut().filter(|s| s.label == webview.label()).ok_or("no capture in progress")?;
    let order = arrange(&posts);
    s.order = Some(order.clone());
    Ok(order)
}

#[derive(Serialize, Clone)]
struct Preview {
    w: u32,
    h: u32,
    /// The plain version can be taller: it has the link line.
    plain_h: u32,
    /// Width in CSS px (for the preview's display size).
    css_w: f64,
    /// People numbered 익명1..N.
    people: u32,
    /// Stopped early (size limit or end of page).
    cut: bool,
    /// Stacked oldest first, not as on screen.
    sorted: bool,
}

/// Stack the crops and open the preview. Called with `cancel` to just end.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn capture_finish(
    app: AppHandle,
    state: State<'_, AppState>,
    webview: Webview,
    css_w: f64,
    people: u32,
    cut: bool,
    cancel: bool,
    // Panel side (capture.js), ms: the range scan and the shooting loop.
    scan_ms: Option<f64>,
    shoot_ms: Option<f64>,
    // Frames the panel drew while screenshots were being taken.
    pulse_frames: Option<u32>,
) -> Result<(), String> {
    panel_only(&webview)?;
    let mut s = {
        let mut g = session().lock().unwrap();
        match g.take() {
            Some(s) if s.label == webview.label() => s,
            other => {
                *g = other;
                return Err("no capture in progress".into());
            }
        }
    };
    if cancel {
        return Ok(());
    }
    let t = std::mem::take(&mut s.t);
    let t_finish = Instant::now();
    let sorted = s.order.as_ref().is_some_and(|o| o.iter().enumerate().any(|(i, &p)| i as u32 != p));
    let (anon, plain, scale) = tauri::async_runtime::spawn_blocking(move || {
        let order = s.order.as_deref();
        let anon = stack(in_order(s.parts.iter().filter(|p| p.anon), order).into_iter());
        let plain = stack(in_order(s.parts.iter().filter(|p| !p.anon && !p.link), order).into_iter());
        let link = s.parts.iter().rev().find(|p| p.link).map(|p| p.img.clone());
        // Trim both to what has content in the plain one (the masks only
        // cover things inside it) and give them the same even margin.
        match (anon, plain) {
            (Some(anon), Some(plain)) if anon.w == plain.w && anon.h == plain.h && css_w > 0.0 => {
                let scale = plain.w as f64 / css_w;
                let bg = background(&plain);
                match content_box(&plain, bg, (3.0 * scale).ceil() as u32) {
                    Some(bx) => {
                        let m = (MARGIN_CSS * scale).round() as u32;
                        let mut plain = framed(&plain, bx, m, bg);
                        if let Some(link) = &link {
                            plain = with_link(&plain, link, m, (LINK_GAP_CSS * scale).round() as u32, bg);
                        }
                        (Some(framed(&anon, bx, m, bg)), Some(plain), scale)
                    }
                    None => (Some(anon), Some(plain), scale),
                }
            }
            (anon, plain) => {
                let scale = plain.as_ref().map(|p| p.w as f64 / css_w).unwrap_or(1.0);
                (anon, plain, scale)
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?;
    let finish_ms = ms(t_finish);
    let (Some(anon), Some(plain), scale) = (anon, plain, scale) else {
        return Err("nothing captured".into());
    };
    // css_w is in the panel's CSS px; a zoomed panel's are bigger or
    // smaller than the preview's (100%) ones. The crops themselves don't
    // care: they are cut at screenshot px / innerWidth, both zoomed alike.
    let zoom = crate::panel_zoom(&state, webview.label()).unwrap_or(1.0);
    let css_w = if scale.is_finite() && scale > 0.0 { anon.w as f64 / scale } else { css_w };
    let preview = Preview { w: anon.w, h: anon.h, plain_h: plain.h, css_w: css_w * zoom, people, cut, sorted };
    log::info!("capture: {}x{} from {}{}", anon.w, anon.h, webview.label(), if sorted { ", oldest first" } else { "" });
    log::info!(
        "capture timing: scan {:.0} ms, shoot {:.0} ms (since begin {:.0} ms); {} shots ({} dropped) of {}x{} px via {}, \
         snap {:.0} ms (avg {:.0}, max {:.0}, {} KB png; main thread wait {:.0}, take {:.0}, read {:.0}, back {:.0}; {} page frames meanwhile), decode+crop {:.0} ms; finish (stack+trim) {:.0} ms",
        scan_ms.unwrap_or(-1.0),
        shoot_ms.unwrap_or(-1.0),
        t.begun.map(ms).unwrap_or(-1.0),
        t.shots,
        t.dropped,
        t.shot_px.0,
        t.shot_px.1,
        t.via,
        t.snap_ms,
        t.snap_ms / t.shots.max(1) as f64,
        t.snap_max_ms,
        t.png_bytes / 1024,
        t.wait_ms,
        t.take_ms,
        t.read_ms,
        (t.snap_ms - t.wait_ms - t.take_ms - t.read_ms).max(0.0),
        pulse_frames.unwrap_or(0),
        t.decode_ms,
        finish_ms,
    );
    *done().lock().unwrap() = Some(Done { anon, plain });

    *state.help.lock().unwrap() = false;
    *state.settings_open.lock().unwrap() = false;
    crate::tray::RECORDING.store(false, std::sync::atomic::Ordering::Relaxed);
    *state.capture.lock().unwrap() = true;
    crate::relayout(&app);
    let _ = app.emit_to(HOST, "capture", preview);
    if let Some(host) = app.get_webview(HOST) {
        let _ = host.set_focus();
    }
    Ok(())
}

// ---------------------------------------------------------------- host commands

/// Host UI closed the preview.
#[tauri::command]
pub async fn capture_close(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    close(&app, &state);
    Ok(())
}

pub fn close<R: Runtime>(app: &AppHandle<R>, state: &AppState) {
    let was = std::mem::replace(&mut *state.capture.lock().unwrap(), false);
    *done().lock().unwrap() = None;
    if was {
        crate::relayout(app);
        let active = *state.active.lock().unwrap();
        if let Some(id) = active {
            crate::focus_account(app, id);
        }
    }
}

/// Rows of the finished image as PNG, for the preview.
#[tauri::command]
pub async fn capture_slice(anon: bool, y: u32, h: u32) -> Result<tauri::ipc::Response, String> {
    let part = {
        let d = done().lock().unwrap();
        let d = d.as_ref().ok_or("no capture")?;
        rows(if anon { &d.anon } else { &d.plain }, y, h.min(8000))
    };
    let png = tauri::async_runtime::spawn_blocking(move || encode_png(&part))
        .await
        .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(png))
}

/// `action`: save, copy or both. `name`: file name stem. Returns the saved
/// file name (empty when only copied).
#[tauri::command]
pub async fn capture_export<R: Runtime>(app: AppHandle<R>, action: String, anon: bool, name: String) -> Result<String, String> {
    let (save, copy) = match action.as_str() {
        "save" => (true, false),
        "copy" => (false, true),
        "both" => (true, true),
        _ => return Err("bad action".into()),
    };
    let stem = file_stem(Some(&name));
    let img = {
        let d = done().lock().unwrap();
        let d = d.as_ref().ok_or("no capture")?;
        if anon { d.anon.clone() } else { d.plain.clone() }
    };

    if copy {
        let ti = tauri::image::Image::new(&img.rgba, img.w, img.h);
        app.clipboard().write_image(&ti).map_err(|e| format!("clipboard: {e}"))?;
    }
    let mut saved = String::new();
    if save {
        let dir: PathBuf = media::save_dir(&app)?;
        let path = tauri::async_runtime::spawn_blocking(move || -> Result<PathBuf, String> {
            let png = encode_png(&img)?;
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let (path, mut f) = media::create_unique(&dir, &format!("{stem}.png")).map_err(|e| e.to_string())?;
            if let Err(e) = f.write_all(&png).and_then(|_| f.flush()) {
                drop(f);
                let _ = std::fs::remove_file(&path);
                return Err(e.to_string());
            }
            Ok(path)
        })
        .await
        .map_err(|e| e.to_string())??;
        log::info!("capture saved -> {}", path.display());
        saved = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    }
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// w x h image whose pixel (x, y) is [x, y, 0, 255].
    fn grid(w: u32, h: u32) -> Img {
        let mut rgba = vec![];
        for y in 0..h {
            for x in 0..w {
                rgba.extend_from_slice(&[x as u8, y as u8, 0, 255]);
            }
        }
        Img { w, h, rgba }
    }

    #[test]
    fn cropping() {
        // 20x10 px screenshot of a 10 CSS px wide viewport: scale 2.
        let shot = grid(20, 10);
        let c = crop(&shot, 10.0, Crop { x: 1.0, y: 2.0, w: 3.0, h: 1.5 }).unwrap();
        assert_eq!((c.w, c.h), (6, 3));
        assert_eq!(&c.rgba[..4], &[2, 4, 0, 255]);
        assert_eq!(&c.rgba[c.rgba.len() - 4..], &[7, 6, 0, 255]);
        // clamped to the screenshot
        let c = crop(&shot, 10.0, Crop { x: -5.0, y: 4.0, w: 100.0, h: 100.0 }).unwrap();
        assert_eq!((c.w, c.h), (20, 2));
        assert!(crop(&shot, 10.0, Crop { x: 0.0, y: 20.0, w: 5.0, h: 5.0 }).is_none());
        assert!(crop(&shot, 0.0, Crop { x: 0.0, y: 0.0, w: 5.0, h: 5.0 }).is_none());
        assert!(crop(&shot, 10.0, Crop { x: f64::NAN, y: 0.0, w: 5.0, h: 5.0 }).is_none());
    }

    #[test]
    fn stacking() {
        let a = grid(3, 2);
        let b = grid(3, 1);
        let s = stack([&a, &b].into_iter()).unwrap();
        assert_eq!((s.w, s.h), (3, 3));
        assert_eq!(&s.rgba[2 * 12..2 * 12 + 4], &[0, 0, 0, 255]);
        // other widths: cut / padded
        let s = stack([&a, &grid(5, 1), &grid(1, 1)].into_iter()).unwrap();
        assert_eq!((s.w, s.h), (3, 4));
        assert_eq!(s.rgba.len(), 3 * 4 * 4);
        assert_eq!(&s.rgba[3 * 12 + 4..3 * 12 + 8], &[0, 0, 0, 255]);
        assert!(stack(std::iter::empty()).is_none());
        let r = rows(&grid(3, 4), 1, 10);
        assert_eq!((r.w, r.h), (3, 3));
        assert_eq!(r.rgba[1], 1);
    }

    /// w x h of `bg` with `paint` applied: (x0, y0, x1, y1, color).
    fn canvas(w: u32, h: u32, bg: [u8; 4], paint: &[(u32, u32, u32, u32, [u8; 4])]) -> Img {
        let mut img = Img { w, h, rgba: bg.repeat((w * h) as usize) };
        for &(x0, y0, x1, y1, c) in paint {
            for y in y0..y1 {
                for x in x0..x1 {
                    let i = ((y * w + x) * 4) as usize;
                    img.rgba[i..i + 4].copy_from_slice(&c);
                }
            }
        }
        img
    }

    #[test]
    fn content_box_drops_edge_lines() {
        const BG: [u8; 4] = [0, 0, 0, 255];
        const LINE: [u8; 4] = [47, 51, 54, 255];
        const INK: [u8; 4] = [231, 233, 234, 255];
        // text at x 4..12, y 3..6; a divider in the middle (y 8), more text
        // at y 10..11, an inset divider at the bottom (y 13)
        let img = canvas(20, 14, BG, &[(4, 3, 12, 6, INK), (0, 8, 20, 9, LINE), (6, 10, 15, 11, INK), (2, 13, 18, 14, LINE)]);
        assert_eq!(background(&img), BG);
        assert_eq!(content_box(&img, BG, 2), Some((4, 3, 15, 11)));
        // a short line is content (an underline, a rule in a post)
        let img = canvas(20, 8, BG, &[(4, 2, 12, 4, INK), (4, 6, 8, 7, LINE)]);
        assert_eq!(content_box(&img, BG, 2), Some((4, 2, 12, 7)));
        // a flat band thicker than line_max at the end is content
        let img = canvas(10, 10, BG, &[(2, 2, 5, 3, INK), (0, 6, 10, 10, LINE)]);
        assert_eq!(content_box(&img, BG, 2), Some((2, 2, 5, 10)));
        // nothing but background
        assert_eq!(content_box(&canvas(5, 5, BG, &[]), BG, 2), None);
        // light mode, slightly off background still counts as background
        let w = [255, 255, 255, 255];
        let img = canvas(10, 6, w, &[(0, 0, 10, 1, [250, 250, 252, 255]), (3, 2, 6, 4, BG)]);
        assert_eq!(content_box(&img, w, 2), Some((3, 2, 6, 4)));
    }

    #[test]
    fn framing() {
        const BG: [u8; 4] = [1, 2, 3, 255];
        let img = canvas(8, 6, BG, &[(2, 1, 5, 3, [9, 9, 9, 255])]);
        let f = framed(&img, (2, 1, 5, 3), 2, BG);
        assert_eq!((f.w, f.h), (7, 6));
        assert_eq!(f.rgba.len(), 7 * 6 * 4);
        assert_eq!(px_at(&f, 0, 0), BG);
        assert_eq!(px_at(&f, 2, 2), [9, 9, 9, 255]);
        assert_eq!(px_at(&f, 4, 3), [9, 9, 9, 255]);
        assert_eq!(px_at(&f, 5, 3), BG);
        assert_eq!(px_at(&f, 2, 4), BG);
    }

    #[test]
    fn link_line() {
        const BG: [u8; 4] = [0, 0, 0, 255];
        const INK: [u8; 4] = [113, 118, 123, 255];
        let post = canvas(10, 8, BG, &[(2, 2, 8, 6, [9, 9, 9, 255])]);
        // link text at x 3..7, y 1..3 of its own shot
        let link = canvas(12, 4, BG, &[(3, 1, 7, 3, INK)]);
        let out = with_link(&post, &link, 2, 1, BG);
        assert_eq!((out.w, out.h), (10, 6 + 1 + 2 + 2));
        assert_eq!(out.rgba.len(), 10 * 11 * 4);
        assert_eq!(px_at(&out, 2, 5), [9, 9, 9, 255]); // post kept
        assert_eq!(px_at(&out, 2, 6), BG); // gap
        assert_eq!(px_at(&out, 2, 7), INK); // text starts at the margin
        assert_eq!(px_at(&out, 5, 8), INK);
        assert_eq!(px_at(&out, 6, 7), BG);
        assert_eq!(px_at(&out, 2, 9), BG);
        // too long: cut at the right margin
        let long = canvas(30, 3, BG, &[(0, 0, 30, 2, INK)]);
        let out = with_link(&post, &long, 2, 1, BG);
        assert_eq!(out.w, 10);
        assert_eq!(px_at(&out, 7, 7), INK);
        assert_eq!(px_at(&out, 8, 7), BG);
        // empty link shot: unchanged
        assert_eq!(with_link(&post, &canvas(5, 5, BG, &[]), 2, 1, BG), post);
    }

    fn metas(posts: &[(u64, bool)]) -> Vec<PostMeta> {
        posts.iter().map(|&(id, fixed)| PostMeta { id: (id > 0).then(|| id.to_string()), fixed }).collect()
    }

    #[test]
    fn arranging() {
        let order = |posts: &[(u64, bool)]| arrange(&metas(posts));
        // a profile: newest first -> oldest first
        assert_eq!(order(&[(9, false), (8, false), (7, false)]), [2, 1, 0]);
        // pinned on top and a repost of an old post in the middle stay put
        assert_eq!(order(&[(2, true), (9, false), (8, false), (1, true), (7, false)]), [0, 4, 2, 3, 1]);
        // a thread (5 then its reply 9) is drawn older first: kept together,
        // placed by its last post, also when 7 was posted in between
        assert_eq!(order(&[(5, false), (9, false), (7, false), (3, false)]), [3, 2, 0, 1]);
        // a fixed post between groups does not split a group
        assert_eq!(order(&[(9, false), (1, true), (3, false), (4, false)]), [2, 3, 1, 0]);
        // no number (an ad): stays put
        assert_eq!(order(&[(9, false), (0, false), (8, false)]), [2, 1, 0]);
        // already oldest first, one post, nothing
        assert_eq!(order(&[(1, false), (2, false), (3, false)]), [0, 1, 2]);
        assert_eq!(order(&[(4, false)]), [0]);
        assert!(order(&[]).is_empty());
        // not a number: treated as fixed, nothing lost
        let odd: Vec<PostMeta> = ["9", "1e3", "99999999999999999999999", "8"]
            .iter()
            .map(|id| PostMeta { id: Some(id.to_string()), fixed: false })
            .collect();
        assert_eq!(arrange(&odd), [3, 1, 2, 0]);
    }

    #[test]
    fn stacking_in_order() {
        let part = |post: Option<u32>, tag: u8| Part { shot: 1, anon: false, link: false, post, img: Img { w: 1, h: 1, rgba: vec![tag, 0, 0, 255] } };
        // post 0 was taller than the screen: two parts
        let parts = [part(Some(0), 10), part(Some(0), 11), part(Some(1), 20), part(Some(2), 30), part(None, 40)];
        let tags = |order: Option<&[u32]>| in_order(parts.iter(), order).iter().map(|i| i.rgba[0]).collect::<Vec<_>>();
        assert_eq!(tags(None), [10, 11, 20, 30, 40]);
        assert_eq!(tags(Some(&[2, 1, 0])), [30, 20, 10, 11, 40]);
        // a post the order doesn't name is not dropped
        assert_eq!(tags(Some(&[1, 0])), [20, 10, 11, 30, 40]);
    }

    #[test]
    fn png_roundtrip() {
        let g = grid(4, 3);
        assert_eq!(decode_rgba(&encode_png(&g).unwrap()).unwrap(), g);
    }

    #[test]
    fn stems() {
        assert_eq!(file_stem(Some("paneful_20261118-0942")), "paneful_20261118-0942");
        assert_eq!(file_stem(Some("../x")), "paneful_capture");
        assert_eq!(file_stem(None), "paneful_capture");
    }
}
