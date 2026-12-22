use crate::state::now_ms;
use axum::http::HeaderMap;
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

const DEFAULT_AUTH_SECRET: &str = "family_dish_secret_2026";
const DEFAULT_TOKEN_TTL_MS: u64 = 2_592_000_000; // 30 days

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Account {
    pub username: String,
    pub password: String,
    pub name: String,
    pub role: String,
    pub avatar: String,
}

fn env_or(key: &str, fallback: &str) -> String {
    std::env::var(key)
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

pub fn auth_secret() -> String {
    env_or("DISH_AUTH_SECRET", DEFAULT_AUTH_SECRET)
}

pub fn token_ttl_ms() -> u64 {
    std::env::var("DISH_TOKEN_TTL_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(DEFAULT_TOKEN_TTL_MS)
}

pub fn get_accounts() -> HashMap<String, Account> {
    let mut map = HashMap::new();
    map.insert(
        "serezha".to_string(),
        Account {
            username: "serezha".to_string(),
            password: env_or("DISH_SEREZHA_PASSWORD", "5252"),
            name: "Серёжа".to_string(),
            role: "admin".to_string(),
            avatar: "👦".to_string(),
        },
    );
    map.insert(
        "mama".to_string(),
        Account {
            username: "mama".to_string(),
            password: env_or("DISH_MAMA_PASSWORD", "1111"),
            name: "Мама".to_string(),
            role: "member".to_string(),
            avatar: "👩".to_string(),
        },
    );
    map.insert(
        "papa".to_string(),
        Account {
            username: "papa".to_string(),
            password: env_or("DISH_PAPA_PASSWORD", "2222"),
            name: "Папа".to_string(),
            role: "member".to_string(),
            avatar: "👨".to_string(),
        },
    );
    map.insert(
        "vasya".to_string(),
        Account {
            username: "vasya".to_string(),
            password: env_or("DISH_VASYA_PASSWORD", "3333"),
            name: "Вася".to_string(),
            role: "member".to_string(),
            avatar: "🧒".to_string(),
        },
    );
    map
}

fn sha256_hex(data: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data.as_bytes());
    hex::encode(hasher.finalize())
}

fn token_digest(username: &str, expires_at: u64, password: &str, secret: &str) -> String {
    sha256_hex(&format!(
        "{}:{}:{}:{}",
        username, expires_at, password, secret
    ))
}

/// Generates a v2 token: `<username>:<expiresAtMs>:<sha256hex>`
/// where hex = sha256(`${username}:${expiresAtMs}:${password}:${secret}`).
pub fn generate_token(username: &str) -> String {
    let username = username.trim().to_lowercase();
    let accounts = get_accounts();
    let acc = match accounts.get(&username) {
        Some(a) => a,
        None => return String::new(),
    };
    let expires_at = now_ms().saturating_add(token_ttl_ms());
    let digest = token_digest(&username, expires_at, &acc.password, &auth_secret());
    format!("{}:{}:{}", username, expires_at, digest)
}

fn verify_token(username: &str, token: &str) -> Option<Account> {
    let accounts = get_accounts();
    let acc = accounts.get(username)?;

    let parts: Vec<&str> = token.split(':').collect();
    if parts.len() != 3 {
        return None;
    }
    if parts[0] != username {
        return None;
    }
    let expires_at: u64 = parts[1].parse().ok()?;
    if expires_at <= now_ms() {
        return None;
    }
    let expected = token_digest(username, expires_at, &acc.password, &auth_secret());
    if parts[2] == expected {
        Some(acc.clone())
    } else {
        None
    }
}

fn decode_header_val(headers: &HeaderMap, key: &str) -> String {
    if let Some(val) = headers.get(key) {
        if let Ok(s) = val.to_str() {
            if let Ok(decoded) = percent_decode_str(s).decode_utf8() {
                return decoded.to_string();
            }
            return s.to_string();
        }
    }
    String::new()
}

pub fn verify_request_auth(
    headers: &HeaderMap,
    body_dict: Option<&serde_json::Value>,
) -> Option<Account> {
    let mut user = decode_header_val(headers, "x-auth-user");
    let mut token = decode_header_val(headers, "x-auth-token");

    if user.is_empty() || token.is_empty() {
        if let Some(obj) = body_dict.and_then(|b| b.as_object()) {
            if user.is_empty() {
                if let Some(u) = obj.get("_authUser").and_then(|v| v.as_str()) {
                    user = u.to_string();
                }
            }
            if token.is_empty() {
                if let Some(t) = obj.get("_authToken").and_then(|v| v.as_str()) {
                    token = t.to_string();
                }
            }
        }
    }

    let user_norm = user.trim().to_lowercase();
    if user_norm.is_empty() || token.is_empty() {
        return None;
    }

    // Password auth (X-Auth-Password / _authPass) is intentionally unsupported.
    verify_token(&user_norm, token.trim())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn test_token_generation_v2_format() {
        let token = generate_token("serezha");
        let parts: Vec<&str> = token.split(':').collect();
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0], "serezha");
        let expires: u64 = parts[1].parse().expect("expires numeric");
        assert!(expires > now_ms());
        assert_eq!(parts[2].len(), 64);

        let accounts = get_accounts();
        let password = &accounts.get("serezha").unwrap().password;
        let expected = sha256_hex(&format!(
            "serezha:{}:{}:{}",
            expires,
            password,
            auth_secret()
        ));
        assert_eq!(parts[2], expected);
    }

    #[test]
    fn test_old_deterministic_token_rejected() {
        let accounts = get_accounts();
        let password = &accounts.get("mama").unwrap().password;
        let old_token = sha256_hex(&format!(
            "mama:{}:{}",
            password,
            auth_secret()
        ));
        let mut headers = HeaderMap::new();
        headers.insert("x-auth-user", HeaderValue::from_static("mama"));
        headers.insert("x-auth-token", HeaderValue::from_str(&old_token).unwrap());
        assert!(verify_request_auth(&headers, None).is_none());
    }

    #[test]
    fn test_verify_auth_headers() {
        let mut headers = HeaderMap::new();
        headers.insert("x-auth-user", HeaderValue::from_static("mama"));
        let token = generate_token("mama");
        headers.insert("x-auth-token", HeaderValue::from_str(&token).unwrap());

        let acc = verify_request_auth(&headers, None);
        assert!(acc.is_some());
        let acc = acc.unwrap();
        assert_eq!(acc.username, "mama");
        assert_eq!(acc.role, "member");
    }

    #[test]
    fn test_verify_auth_invalid() {
        let mut headers = HeaderMap::new();
        headers.insert("x-auth-user", HeaderValue::from_static("mama"));
        headers.insert("x-auth-token", HeaderValue::from_static("invalidtoken"));

        assert!(verify_request_auth(&headers, None).is_none());
    }

    #[test]
    fn test_expired_token_rejected() {
        let accounts = get_accounts();
        let password = &accounts.get("mama").unwrap().password;
        let expires = now_ms().saturating_sub(1000);
        let digest = token_digest("mama", expires, password, &auth_secret());
        let token = format!("mama:{}:{}", expires, digest);

        let mut headers = HeaderMap::new();
        headers.insert("x-auth-user", HeaderValue::from_static("mama"));
        headers.insert("x-auth-token", HeaderValue::from_str(&token).unwrap());
        assert!(verify_request_auth(&headers, None).is_none());
    }

    #[test]
    fn test_verify_auth_body_token_fallback() {
        let headers = HeaderMap::new();
        let body = serde_json::json!({
            "_authUser": "papa",
            "_authToken": generate_token("papa")
        });

        let acc = verify_request_auth(&headers, Some(&body));
        assert!(acc.is_some());
        assert_eq!(acc.unwrap().username, "papa");
    }

    #[test]
    fn test_password_fallback_rejected() {
        let mut headers = HeaderMap::new();
        headers.insert("x-auth-user", HeaderValue::from_static("mama"));
        headers.insert("x-auth-password", HeaderValue::from_static("1111"));
        assert!(verify_request_auth(&headers, None).is_none());

        let body = serde_json::json!({
            "_authUser": "papa",
            "_authPass": "2222"
        });
        assert!(verify_request_auth(&HeaderMap::new(), Some(&body)).is_none());

        let body_num = serde_json::json!({
            "_authUser": "papa",
            "_authPass": 2222
        });
        assert!(verify_request_auth(&HeaderMap::new(), Some(&body_num)).is_none());
    }
}
