use crate::state::AppStateContainer;
use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, Method, StatusCode},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use std::fs;
use std::time::UNIX_EPOCH;

const ALLOWED_EXTENSIONS: &[&str] = &[
    "html",
    "css",
    "js",
    "json",
    "svg",
    "png",
    "jpg",
    "jpeg",
    "webp",
    "ico",
    "webmanifest",
];

const FORBIDDEN_NAMES: &[&str] = &[
    "server.py",
    "server.js",
    "data.json",
    "Dockerfile",
    "docker-compose.yml",
    "deploy-to-rpi.sh",
];

fn get_mime_type(ext: &str) -> &'static str {
    match ext {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "application/javascript; charset=utf-8",
        "json" | "webmanifest" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

pub async fn static_file_handler(State(app): State<AppStateContainer>, req: Request) -> Response {
    let method = req.method().clone();
    let raw_uri_path = req.uri().path();

    // Maintenance mode interceptor for root / maintenance page
    if app.is_maintenance()
        && (raw_uri_path == "/"
            || raw_uri_path == "/index.html"
            || raw_uri_path == "/maintenance.html")
    {
        let m_path = app.public_dir.join("maintenance.html");
        if m_path.exists() {
            if let Ok(content) = fs::read(&m_path) {
                let builder = Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
                    .header(header::CACHE_CONTROL, "no-store, no-cache, must-revalidate")
                    .header(header::CONTENT_LENGTH, content.len())
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");

                if method == Method::HEAD {
                    return builder.body(Body::empty()).unwrap();
                } else {
                    return builder.body(Body::from(content)).unwrap();
                }
            }
        }
    }

    // Decode URL
    let decoded_path = match percent_decode_str(raw_uri_path).decode_utf8() {
        Ok(s) => s.to_string(),
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };

    let mut clean_rel = decoded_path.trim_start_matches('/').to_string();
    if clean_rel.is_empty() {
        clean_rel = "index.html".to_string();
    }

    // Path Traversal Check 1: forbid any path component containing ".."
    for segment in clean_rel.split('/') {
        if segment == ".." || segment.starts_with('.') {
            return StatusCode::NOT_FOUND.into_response();
        }
    }

    let public_canonical = match app.public_dir.canonicalize() {
        Ok(p) => p,
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };

    let target_path = public_canonical.join(&clean_rel);

    // Canonicalize target
    let target_canonical = match target_path.canonicalize() {
        Ok(p) => p,
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };

    // Path Traversal Check 2: target must strictly be inside public_dir
    if !target_canonical.starts_with(&public_canonical) {
        return StatusCode::NOT_FOUND.into_response();
    }

    if !target_canonical.is_file() {
        return StatusCode::NOT_FOUND.into_response();
    }

    let file_name = match target_canonical.file_name().and_then(|n| n.to_str()) {
        Some(n) => n,
        None => return StatusCode::NOT_FOUND.into_response(),
    };

    // Blacklist checks
    if file_name.starts_with('.') {
        return StatusCode::NOT_FOUND.into_response();
    }
    for forbidden in FORBIDDEN_NAMES {
        if file_name.eq_ignore_ascii_case(forbidden) {
            return StatusCode::NOT_FOUND.into_response();
        }
    }

    let ext = target_canonical
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();

    // Check forbidden extensions
    if ext == "py"
        || ext == "sh"
        || ext == "env"
        || ext == "tmp"
        || ext == "bak"
        || ext == "command"
    {
        return StatusCode::NOT_FOUND.into_response();
    }

    // Check allowed extensions
    if !ALLOWED_EXTENSIONS.contains(&ext.as_str()) {
        return StatusCode::NOT_FOUND.into_response();
    }

    // .json files are forbidden UNLESS manifest.json
    if ext == "json" && file_name != "manifest.json" {
        return StatusCode::NOT_FOUND.into_response();
    }

    // Read metadata
    let metadata = match fs::metadata(&target_canonical) {
        Ok(m) => m,
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };

    let size = metadata.len();
    let mtime = metadata
        .modified()
        .unwrap_or(UNIX_EPOCH)
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();

    let etag = format!("\"{}-{}\"", mtime, size);
    let is_sw = file_name == "sw.js";
    let cache_control = if is_sw {
        "no-cache, must-revalidate"
    } else {
        "public, max-age=600, must-revalidate"
    };

    // Check ETag
    if let Some(req_etag) = req.headers().get(header::IF_NONE_MATCH) {
        if let Ok(req_etag_str) = req_etag.to_str() {
            if req_etag_str.trim() == etag {
                return Response::builder()
                    .status(StatusCode::NOT_MODIFIED)
                    .header(header::ETAG, etag)
                    .header(header::CACHE_CONTROL, cache_control)
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                    .body(Body::empty())
                    .unwrap();
            }
        }
    }

    let mime_type = get_mime_type(&ext);

    let content = match fs::read(&target_canonical) {
        Ok(c) => c,
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };

    let builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime_type)
        .header(header::ETAG, etag)
        .header(header::CACHE_CONTROL, cache_control)
        .header(header::CONTENT_LENGTH, content.len())
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");

    if method == Method::HEAD {
        builder.body(Body::empty()).unwrap()
    } else {
        builder.body(Body::from(content)).unwrap()
    }
}
