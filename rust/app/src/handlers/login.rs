use crate::auth::{generate_token, get_accounts};
use crate::state::AppStateContainer;
use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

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

pub async fn login_handler(
    State(app): State<AppStateContainer>,
    body: Result<Json<LoginPayload>, axum::extract::rejection::JsonRejection>,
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

    let payload = match body {
        Ok(Json(p)) => p,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": e.to_string() })),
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

    let accounts = get_accounts();
    if let Some(acc) = accounts.get(&username) {
        if acc.password == password {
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

    (
        StatusCode::UNAUTHORIZED,
        Json(json!({
            "error": "Неверный пароль. Попробуйте ещё раз"
        })),
    )
        .into_response()
}
