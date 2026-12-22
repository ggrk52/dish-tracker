mod auth;
mod handlers;
mod state;

use axum::{
    extract::{DefaultBodyLimit, Request},
    http::StatusCode,
    middleware::{self, Next},
    response::Response,
    routing::{get, post},
    Router,
};
use state::AppStateContainer;
use std::net::SocketAddr;
use std::path::PathBuf;
use tower_http::compression::CompressionLayer;
use tower_http::trace::TraceLayer;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

const LOGIN_BODY_LIMIT: usize = 16384;

fn json_error_response(status: StatusCode, message: &str, close: bool) -> Response {
    let err = serde_json::json!({ "error": message });
    let mut builder = Response::builder()
        .status(status)
        .header(
            axum::http::header::CONTENT_TYPE,
            "application/json; charset=utf-8",
        );
    if close {
        builder = builder.header(axum::http::header::CONNECTION, "close");
    }
    builder
        .body(axum::body::Body::from(
            serde_json::to_vec(&err).unwrap_or_default(),
        ))
        .unwrap()
}

async fn content_length_limit_middleware(req: Request, next: Next) -> Response {
    let is_login = req.uri().path() == "/api/login";
    if let Some(cl) = req.headers().get(axum::http::header::CONTENT_LENGTH) {
        if let Ok(cl_str) = cl.to_str() {
            if let Ok(len) = cl_str.trim().parse::<usize>() {
                if is_login && len > LOGIN_BODY_LIMIT {
                    return json_error_response(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "Слишком большой запрос",
                        true,
                    );
                }
                if len > 10 * 1024 * 1024 {
                    let msg = format!(
                        "Payload too large ({} bytes > 10485760 bytes)",
                        len
                    );
                    return json_error_response(StatusCode::BAD_REQUEST, &msg, true);
                }
            }
        }
    }
    next.run(req).await
}

fn resolve_repo_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("REPO_DIR") {
        let p = PathBuf::from(dir);
        if p.join("public").exists() {
            return p;
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        if cwd.join("public").exists() {
            return cwd;
        }
        if cwd.join("dish-tracker/public").exists() {
            return cwd.join("dish-tracker");
        }
        if let Some(parent) = cwd.parent() {
            if parent.join("public").exists() {
                return parent.to_path_buf();
            }
            if let Some(gp) = parent.parent() {
                if gp.join("public").exists() {
                    return gp.to_path_buf();
                }
            }
        }
    }

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(parent) = exe_path.parent() {
            // e.g. target/debug/dish-tracker-server -> target -> app -> rust -> dish-tracker
            let mut curr = parent;
            while let Some(p) = curr.parent() {
                if p.join("public").exists() {
                    return p.to_path_buf();
                }
                curr = p;
            }
        }
    }

    // Default hardcoded fallback
    PathBuf::from("/Users/sergejzatovka/Documents/dish-tracker")
}

#[tokio::main]
async fn main() {
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .init();

    let repo_dir = resolve_repo_dir();
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8080);

    let app_state = AppStateContainer::new(&repo_dir);

    let app = Router::new()
        .route("/api/login", post(handlers::login::login_handler))
        .route("/api/admin/undo", post(handlers::state::undo_handler))
        .route(
            "/api/state",
            get(handlers::state::get_state_handler)
                .head(handlers::state::get_state_handler)
                .post(handlers::state::post_state_handler),
        )
        .route(
            "/api/version",
            get(handlers::state::get_version_handler).head(handlers::state::get_version_handler),
        )
        .fallback(handlers::static_files::static_file_handler)
        .layer(middleware::from_fn(content_length_limit_middleware))
        .layer(DefaultBodyLimit::max(10 * 1024 * 1024))
        .layer(CompressionLayer::new())
        .layer(TraceLayer::new_for_http())
        .with_state(app_state);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    println!("\n======================================================");
    println!("🍽️   ЧИСТАЯ ТАРЕЛКА — Сервер на Rust (Axum + Tokio)");
    println!("⚡  Ultra-Fast: In-Memory + ETag 304 + HTTP/1.1 + Gzip");
    println!("======================================================");
    println!("📱  Порт: {}", port);
    println!("💾  Директория: {:?}", repo_dir);
    println!("======================================================\n");

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .unwrap_or_else(|e| panic!("Failed to bind to {}: {}", addr, e));

    axum::serve(listener, app).await.unwrap();
}
