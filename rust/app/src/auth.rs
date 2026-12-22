use axum::http::HeaderMap;
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

pub const AUTH_SECRET: &str = "family_dish_secret_2026";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Account {
    pub username: String,
    pub password: String,
    pub name: String,
    pub role: String,
    pub avatar: String,
}

pub fn get_accounts() -> HashMap<String, Account> {
    let mut map = HashMap::new();
    map.insert(
        "serezha".to_string(),
        Account {
            username: "serezha".to_string(),
            password: "5252".to_string(),
            name: "Серёжа".to_string(),
            role: "admin".to_string(),
            avatar: "👦".to_string(),
        },
    );
    map.insert(
        "mama".to_string(),
        Account {
            username: "mama".to_string(),
            password: "1111".to_string(),
            name: "Мама".to_string(),
            role: "member".to_string(),
            avatar: "👩".to_string(),
        },
    );
    map.insert(
        "papa".to_string(),
        Account {
            username: "papa".to_string(),
            password: "2222".to_string(),
            name: "Папа".to_string(),
            role: "member".to_string(),
            avatar: "👨".to_string(),
        },
    );
    map.insert(
        "vasya".to_string(),
        Account {
            username: "vasya".to_string(),
            password: "3333".to_string(),
            name: "Вася".to_string(),
            role: "member".to_string(),
            avatar: "🧒".to_string(),
        },
    );
    map
}

pub fn generate_token(username: &str) -> String {
    let accounts = get_accounts();
    let acc = match accounts.get(username) {
        Some(a) => a,
        None => return String::new(),
    };
    let data = format!("{}:{}:{}", username, acc.password, AUTH_SECRET);
    let mut hasher = Sha256::new();
    hasher.update(data.as_bytes());
    hex::encode(hasher.finalize())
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
    let accounts = get_accounts();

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
    let acc = accounts.get(&user_norm)?;

    let expected_token = generate_token(&user_norm);
    if !token.is_empty() && token == expected_token {
        return Some(acc.clone());
    }

    // Direct password fallback
    let mut direct_pass = decode_header_val(headers, "x-auth-password");
    if direct_pass.is_empty() {
        if let Some(obj) = body_dict.and_then(|b| b.as_object()) {
            if let Some(p) = obj.get("_authPass") {
                if let Some(s) = p.as_str() {
                    direct_pass = s.to_string();
                } else if let Some(n) = p.as_i64() {
                    direct_pass = n.to_string();
                }
            }
        }
    }

    if !direct_pass.is_empty() && direct_pass.trim() == acc.password {
        return Some(acc.clone());
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn test_token_generation() {
        let token = generate_token("serezha");
        assert!(!token.is_empty());
        assert_eq!(token.len(), 64);

        // Verify known hash for serezha:5252:family_dish_secret_2026
        let mut hasher = Sha256::new();
        hasher.update(b"serezha:5252:family_dish_secret_2026");
        let expected = hex::encode(hasher.finalize());
        assert_eq!(token, expected);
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

        let acc = verify_request_auth(&headers, None);
        assert!(acc.is_none());
    }

    #[test]
    fn test_verify_auth_body_fallback() {
        let headers = HeaderMap::new();
        let body = serde_json::json!({
            "_authUser": "papa",
            "_authPass": "2222"
        });

        let acc = verify_request_auth(&headers, Some(&body));
        assert!(acc.is_some());
        assert_eq!(acc.unwrap().username, "papa");
    }
}
