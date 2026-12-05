//! Hardened static web file server matching `relay/server.mjs` (#4, #99, #101).
//!
//! Serves the Vite web bundle (plus `/texlive/` and `/source/`) with strict
//! CSP, security headers, weak ETag/304 validation, dotfile and path-traversal
//! protection, single-page app fallback, and on-the-fly gzip for compressible
//! assets > 1 KiB.

use bytes::Bytes;
use flate2::{write::GzEncoder, Compression};
use http::{header, HeaderMap, HeaderValue, Method, Response, StatusCode};
use http_body_util::Full;
use percent_encoding::percent_decode_str;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;
use tokio::fs;

pub const CSP: &str = concat!(
    "default-src 'self'; ",
    "script-src 'self' 'wasm-unsafe-eval'; ",
    "style-src 'self' 'unsafe-inline'; ",
    "img-src 'self' data: blob:; ",
    "font-src 'self' data:; ",
    "connect-src 'self' blob: data: ws: wss: http: https:; ",
    "worker-src 'self' blob:; ",
    "object-src 'none'; ",
    "base-uri 'self'; ",
    "form-action 'self'; ",
    "frame-ancestors 'none'"
);

pub fn apply_security_headers(headers: &mut HeaderMap) {
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(CSP),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        "cross-origin-opener-policy",
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        "permissions-policy",
        HeaderValue::from_static("camera=(), microphone=(), geolocation=(), payment=(), usb=()"),
    );
}

fn content_type_for_ext(ext: &str) -> &'static str {
    match ext {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn is_gzip_compressible(ext: &str) -> bool {
    matches!(
        ext,
        "html"
            | "js"
            | "mjs"
            | "css"
            | "json"
            | "svg"
            | "txt"
            | "map"
            | "wasm"
            | "fmt"
            | "pfb"
            | "tfm"
            | "sty"
            | "cls"
            | "clo"
            | "def"
            | "fd"
            | "cfg"
            | "tex"
            | "bst"
            | "bib"
            | "enc"
            | "ldf"
    )
}

fn empty_response(status: StatusCode) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .body(Full::new(Bytes::new()))
        .unwrap()
}

pub async fn serve_static(
    static_dir: &Path,
    method: &Method,
    raw_path: &str,
    req_headers: &HeaderMap,
) -> Response<Full<Bytes>> {
    let Ok(decoded) = percent_decode_str(raw_path).decode_utf8() else {
        return empty_response(StatusCode::BAD_REQUEST);
    };
    let rel = decoded.as_ref();

    // Reject dotfiles and dot directories (e.g., /.env, /.git/config, /assets/.secret).
    if rel
        .split(['/', '\\'])
        .any(|seg| seg.starts_with('.'))
    {
        return empty_response(StatusCode::NOT_FOUND);
    }

    let Ok(root) = fs::canonicalize(static_dir).await else {
        return empty_response(StatusCode::NOT_FOUND);
    };

    // Build clean relative path without allowing traversal components.
    let mut candidate = root.clone();
    let trimmed = rel.trim_start_matches('/');
    for seg in trimmed.split('/') {
        if seg.is_empty() {
            continue;
        }
        if seg.contains('\\') || seg == ".." || seg == "." || seg.contains('\0') {
            return empty_response(StatusCode::NOT_FOUND);
        }
        candidate.push(seg);
    }
    // Verify none of the components escaped root
    if candidate.components().any(|c| matches!(c, Component::ParentDir)) {
        return empty_response(StatusCode::NOT_FOUND);
    }

    let has_ext = Path::new(rel).extension().is_some();
    let mut target: PathBuf = candidate;
    let mut meta = fs::metadata(&target).await.ok();

    if meta.as_ref().is_none_or(|m| m.is_dir()) {
        // SPA fallback: unknown paths without an extension get index.html.
        if has_ext && meta.is_none() {
            return empty_response(StatusCode::NOT_FOUND);
        }
        target = root.join("index.html");
        meta = fs::metadata(&target).await.ok();
    }

    let Some(meta) = meta else {
        return empty_response(StatusCode::NOT_FOUND);
    };
    if !meta.is_file() {
        return empty_response(StatusCode::NOT_FOUND);
    }

    // Final canonical boundary check against symlink escape.
    let Ok(canonical_target) = fs::canonicalize(&target).await else {
        return empty_response(StatusCode::NOT_FOUND);
    };
    if !canonical_target.starts_with(&root) {
        return empty_response(StatusCode::NOT_FOUND);
    }

    let ext = canonical_target
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let size = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let etag = format!(r#"W/"{:x}-{:x}""#, size, mtime_ms);

    let cache_control = if rel.starts_with("/assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };

    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(content_type_for_ext(&ext)),
    );
    apply_security_headers(&mut headers);
    if let Ok(v) = HeaderValue::from_str(&etag) {
        headers.insert(header::ETAG, v);
    }
    headers.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control));

    if req_headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        == Some(etag.as_str())
    {
        let mut res = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .body(Full::new(Bytes::new()))
            .unwrap();
        *res.headers_mut() = headers;
        return res;
    }

    let accept_gzip = req_headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("gzip"));
    let should_gzip = accept_gzip && size > 1024 && is_gzip_compressible(&ext);

    if *method == Method::HEAD {
        if should_gzip {
            headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        } else {
            headers.insert(
                header::CONTENT_LENGTH,
                HeaderValue::from_str(&size.to_string()).unwrap(),
            );
        }
        let mut res = Response::builder()
            .status(StatusCode::OK)
            .body(Full::new(Bytes::new()))
            .unwrap();
        *res.headers_mut() = headers;
        return res;
    }

    let Ok(raw_bytes) = fs::read(&canonical_target).await else {
        return empty_response(StatusCode::NOT_FOUND);
    };

    let body_bytes = if should_gzip {
        let compressed = tokio::task::spawn_blocking(move || {
            let mut enc = GzEncoder::new(Vec::new(), Compression::new(6));
            enc.write_all(&raw_bytes)?;
            enc.finish()
        })
        .await;
        match compressed {
            Ok(Ok(gz)) => {
                headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
                headers.insert(
                    header::CONTENT_LENGTH,
                    HeaderValue::from_str(&gz.len().to_string()).unwrap(),
                );
                Bytes::from(gz)
            }
            _ => return empty_response(StatusCode::INTERNAL_SERVER_ERROR),
        }
    } else {
        headers.insert(
            header::CONTENT_LENGTH,
            HeaderValue::from_str(&raw_bytes.len().to_string()).unwrap(),
        );
        Bytes::from(raw_bytes)
    };

    let mut res = Response::builder()
        .status(StatusCode::OK)
        .body(Full::new(body_bytes))
        .unwrap();
    *res.headers_mut() = headers;
    res
}
