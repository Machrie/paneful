//! Screenshot of what one panel webview shows right now (its viewport), as
//! PNG bytes. Tauri has no API for this, so each OS gets its own:
//!
//! - Windows: DevTools protocol `Page.captureScreenshot` with
//!   `optimizeForSpeed` (PNG as base64 in JSON). `CapturePreview` (PNG into
//!   a memory stream) is the fallback when the protocol call fails, and
//!   `PANEFUL_SNAP=preview` in the environment forces it (to compare the
//!   two in the log). Either one waits for the page's next frame, so
//!   capture.js keeps the page drawing while a shot is taken.
//! - macOS: `WKWebView takeSnapshotWithConfiguration:` (NSImage -> PNG)
//!
//! Both run on the main thread through `with_webview` and report back over
//! a channel; the caller waits off the main thread.

use std::{
    sync::mpsc,
    time::{Duration, Instant},
};
use tauri::{Runtime, Webview};

const TIMEOUT: Duration = Duration::from_secs(10);

/// A screenshot and which way it was taken (for the timing log).
pub struct Shot {
    pub png: Vec<u8>,
    pub via: &'static str,
    /// From the request until it ran on the main thread, ms.
    pub wait_ms: f64,
    /// From the OS call until its completion callback, ms.
    pub take_ms: f64,
    /// Getting the PNG bytes out of the callback's result, ms.
    pub read_ms: f64,
}

#[cfg(any(windows, target_os = "macos"))]
fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

type Tx = mpsc::Sender<Result<Shot, String>>;

/// The PNG out of a `Page.captureScreenshot` result: `{"data":"<base64>"}`.
#[cfg(any(windows, test))]
fn cdp_png(json: &str) -> Result<Vec<u8>, String> {
    use base64::Engine;
    let v: serde_json::Value = serde_json::from_str(json).map_err(|e| e.to_string())?;
    let data = v.get("data").and_then(|d| d.as_str()).ok_or("no data in screenshot result")?;
    let png = base64::engine::general_purpose::STANDARD.decode(data).map_err(|e| e.to_string())?;
    if png.is_empty() {
        return Err("empty screenshot".into());
    }
    Ok(png)
}

pub async fn png<R: Runtime>(wv: &Webview<R>) -> Result<Shot, String> {
    let (tx, rx) = mpsc::channel::<Result<Shot, String>>();
    start(wv, tx, Instant::now())?;
    tauri::async_runtime::spawn_blocking(move || match rx.recv_timeout(TIMEOUT) {
        Ok(r) => r,
        Err(_) => Err("screenshot timed out".into()),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(windows)]
fn start<R: Runtime>(wv: &Webview<R>, tx: Tx, t0: Instant) -> Result<(), String> {
    use webview2_com::{
        CallDevToolsProtocolMethodCompletedHandler, CapturePreviewCompletedHandler,
        Microsoft::Web::WebView2::Win32::{ICoreWebView2, COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG},
    };
    use windows::{
        core::w,
        Win32::{
            System::Com::{IStream, STREAM_SEEK_SET},
            UI::Shell::SHCreateMemStream,
        },
    };

    fn read_all(stream: &IStream) -> Result<Vec<u8>, String> {
        unsafe {
            stream.Seek(0, STREAM_SEEK_SET, None).map_err(|e| e.to_string())?;
            let mut out = vec![];
            let mut buf = vec![0u8; 1 << 16];
            loop {
                let mut n = 0u32;
                stream
                    .Read(buf.as_mut_ptr().cast(), buf.len() as u32, Some(&mut n))
                    .ok()
                    .map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                out.extend_from_slice(&buf[..n as usize]);
            }
            Ok(out)
        }
    }

    /// The old way. Always answers on `tx`.
    fn preview(core: &ICoreWebView2, tx: Tx, wait_ms: f64) {
        let res = (|| -> Result<(), String> {
            unsafe {
                let stream = SHCreateMemStream(None).ok_or("no memory stream")?;
                let s2 = stream.clone();
                let tx2 = tx.clone();
                let called = Instant::now();
                let handler = CapturePreviewCompletedHandler::create(Box::new(move |r| {
                    let take_ms = ms(called);
                    let t = Instant::now();
                    let out = r.map_err(|e| e.to_string()).and_then(|_| read_all(&s2));
                    let read_ms = ms(t);
                    let _ = tx2.send(out.map(|png| Shot { png, via: "preview", wait_ms, take_ms, read_ms }));
                    Ok(())
                }));
                core.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &handler)
                    .map_err(|e| e.to_string())
            }
        })();
        if let Err(e) = res {
            let _ = tx.send(Err(e));
        }
    }

    /// The viewport through the DevTools protocol; `preview` if that fails.
    /// Always answers on `tx`.
    fn cdp(core: &ICoreWebView2, tx: Tx, wait_ms: f64) {
        let core2 = core.clone();
        let tx2 = tx.clone();
        let called = Instant::now();
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |r, json: String| {
            let take_ms = ms(called);
            let t = Instant::now();
            match r.map_err(|e| e.to_string()).and_then(|_| cdp_png(&json)) {
                Ok(png) => {
                    let _ = tx2.send(Ok(Shot { png, via: "cdp", wait_ms, take_ms, read_ms: ms(t) }));
                }
                Err(e) => {
                    log::warn!("capture: Page.captureScreenshot failed ({e}), using CapturePreview");
                    preview(&core2, tx2.clone(), wait_ms);
                }
            }
            Ok(())
        }));
        let called = unsafe {
            core.CallDevToolsProtocolMethod(
                w!("Page.captureScreenshot"),
                w!(r#"{"format":"png","optimizeForSpeed":true}"#),
                &handler,
            )
        };
        if let Err(e) = called {
            log::warn!("capture: Page.captureScreenshot not started ({e}), using CapturePreview");
            preview(core, tx, wait_ms);
        }
    }

    let old = std::env::var("PANEFUL_SNAP").is_ok_and(|v| v == "preview");
    wv.with_webview(move |pw| match unsafe { pw.controller().CoreWebView2() } {
        Ok(core) if old => preview(&core, tx, ms(t0)),
        Ok(core) => cdp(&core, tx, ms(t0)),
        Err(e) => {
            let _ = tx.send(Err(e.to_string()));
        }
    })
    .map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn start<R: Runtime>(wv: &Webview<R>, tx: Tx, t0: Instant) -> Result<(), String> {
    use block2::RcBlock;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError};
    use objc2_web_kit::WKWebView;

    fn to_png(img: &NSImage) -> Result<Vec<u8>, String> {
        let tiff = img.TIFFRepresentation().ok_or("no TIFF representation")?;
        let rep = NSBitmapImageRep::imageRepWithData(&tiff).ok_or("no bitmap")?;
        let png = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()) }
            .ok_or("PNG encoding failed")?;
        Ok(png.to_vec())
    }

    wv.with_webview(move |pw| unsafe {
        let view: &WKWebView = &*(pw.inner() as *const WKWebView);
        let wait_ms = ms(t0);
        let called = Instant::now();
        let block = RcBlock::new(move |img: *mut NSImage, err: *mut NSError| {
            let take_ms = ms(called);
            let t = Instant::now();
            let out = match img.as_ref() {
                Some(img) => to_png(img),
                None => Err(err
                    .as_ref()
                    .map(|e| e.localizedDescription().to_string())
                    .unwrap_or_else(|| "snapshot failed".into())),
            };
            let read_ms = ms(t);
            let _ = tx.send(out.map(|png| Shot { png, via: "snapshot", wait_ms, take_ms, read_ms }));
        });
        view.takeSnapshotWithConfiguration_completionHandler(None, &block);
    })
    .map_err(|e| e.to_string())
}

#[cfg(not(any(windows, target_os = "macos")))]
fn start<R: Runtime>(_wv: &Webview<R>, _tx: Tx, _t0: Instant) -> Result<(), String> {
    Err("screenshots are only supported on Windows and macOS".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cdp_result() {
        assert_eq!(cdp_png(r#"{"data":"iVBORw=="}"#).unwrap(), [0x89, b'P', b'N', b'G']);
        assert!(cdp_png(r#"{"data":""}"#).is_err());
        assert!(cdp_png(r#"{"data":"***"}"#).is_err());
        assert!(cdp_png(r#"{}"#).is_err());
        assert!(cdp_png("").is_err());
    }
}
