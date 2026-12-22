use crate::auth::{generate_token, get_accounts};
use crate::state::{now_ms, AppStateContainer};
use axum::{
    body::Bytes,
    extract::State,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

const LOGIN_BODY_LIMIT: usize = 16384;
const MAX_FAILED_ATTEMPTS: usize = 5;
const ATTEMPT_WINDOW_MS: u64 = 60_000;

fn login_attempts() -> &'static Mutex<HashMap<String, Vec<u64>>> {
    static ATTEMPTS: OnceLock<Mutex<HashMap<String, Vec<u64>>>> = OnceLock::new();
    ATTEMPTS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Deserialize)]
pub struct LoginPayload {
    pub username: Option<String>,
    pub password: Option<serde_json::Value>,
}

#[derive(Debug, Serialize)]
pub struct UserInfo {
    pub username: String,
    pub name: String,
    pub role: String,
    pub avatar: String,
}

#[derive(Debug, Serialize)]
pub struct LoginSuccessResponse {
    pub success: bool,
    pub user: UserInfo,
    pub token: String,
}

fn too_large() -> Response {
    (
        StatusCode::PAYLOAD_TOO_LARGE,
        Json(json!({ "error": "Слишком большой запрос" })),
    )
        .into_response()
}

fn prune_attempts(list: &mut Vec<u64>, now: u64) {
    let cutoff = now.saturating_sub(ATTEMPT_WINDOW_MS);
    list.retain(|&ts| ts > cutoff);
}

fn is_rate_limited(key: &str) -> bool {
    let now = now_ms();
    let mut map = login_attempts().lock().unwrap_or_else(|e| e.into_inner());
    let list = map.entry(key.to_string()).or_default();
    prune_attempts(list, now);
    list.len() >= MAX_FAILED_ATTEMPTS
}

fn record_failure(key: &str) {
    let now = now_ms();
    let mut map = login_attempts().lock().unwrap_or_else(|e| e.into_inner());
    let list = map.entry(key.to_string()).or_default();
    prune_attempts(list, now);
    list.push(now);
}

fn clear_failures(key: &str) {
    let mut map = login_attempts().lock().unwrap_or_else(|e| e.into_inner());
    map.remove(key);
}

pub async fn login_handler(
    State(app): State<AppStateContainer>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if app.is_maintenance() {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "maintenance": true,
                "error": "Ведутся технические работы."
            })),
        )
            .into_response();
    }

    if let Some(cl) = headers.get(header::CONTENT_LENGTH) {
        if let Ok(s) = cl.to_str() {
            if let Ok(len) = s.trim().parse::<usize>() {
                if len > LOGIN_BODY_LIMIT {
                    return too_large();
                }
            }
        }
    }
    if body.len() > LOGIN_BODY_LIMIT {
        return too_large();
    }

    let payload: LoginPayload = match serde_json::from_slice(&body) {
        Ok(p) => p,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Некорректный JSON" })),
            )
                .into_response();
        }
    };

    let username = payload.username.unwrap_or_default().trim().to_lowercase();
    let password = match payload.password {
        Some(serde_json::Value::String(s)) => s.trim().to_string(),
        Some(serde_json::Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };

    let rate_key = username.clone();
    if is_rate_limited(&rate_key) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [
                (header::RETRY_AFTER, "60"),
                (
                    header::CONTENT_TYPE,
                    "application/json; charset=utf-8",
                ),
            ],
            Json(json!({
                "error": "Слишком много попыток входа. Попробуйте позже."
            })),
        )
            .into_response();
    }

    let accounts = get_accounts();
    if let Some(acc) = accounts.get(&username) {
        if acc.password == password {
            clear_failures(&rate_key);
            let token = generate_token(&username);
            let resp = LoginSuccessResponse {
                success: true,
                user: UserInfo {
                    username: acc.username.clone(),
                    name: acc.name.clone(),
                    role: acc.role.clone(),
                    avatar: acc.avatar.clone(),
                },
                token,
            };
            return (StatusCode::OK, Json(resp)).into_response();
        }
    }

    // Failed attempt (unknown username counts too)
    record_failure(&rate_key);
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({
            "error": "Неверный пароль. Попробуйте ещё раз"
        })),
    )
        .into_response()
}
