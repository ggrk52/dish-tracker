use crate::auth::verify_request_auth;
use crate::state::{default_state, now_ms, safe_int, AppStateContainer};
use axum::{
    body::Body,
    extract::{rejection::JsonRejection, State},
    http::{header, HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};
use std::collections::HashMap;

fn json_error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

fn unauthorized() -> Response {
    json_error(
        StatusCode::UNAUTHORIZED,
        "Требуется авторизация. Пожалуйста, войдите в аккаунт",
    )
}

fn internal_error() -> Response {
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Внутренняя ошибка сервера",
    )
}

fn forbidden_admin() -> Response {
    json_error(
        StatusCode::FORBIDDEN,
        "Управлять очередью и настройками может только Серёжа (Администратор)",
    )
}

fn maintenance_response() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        [
            (header::CONTENT_TYPE, "application/json; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store, no-cache, must-revalidate"),
            (header::RETRY_AFTER, "5"),
        ],
        Json(json!({
            "maintenance": true,
            "error": "Ведутся технические работы. Сервер временно недоступен."
        })),
    )
        .into_response()
}

fn str_array(val: Option<&Value>) -> Option<Vec<String>> {
    let arr = val?.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        out.push(item.as_str()?.to_string());
    }
    Some(out)
}

fn valid_member(state: &Value, id: &str) -> bool {
    state
        .get("members")
        .and_then(|m| m.as_object())
        .map(|m| m.contains_key(id))
        .unwrap_or(false)
}

fn member_name(state: &Value, id: &str) -> String {
    state
        .get("members")
        .and_then(|m| m.get(id))
        .and_then(|m| m.get("name"))
        .and_then(|n| n.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| id.to_string())
}

fn clamped_idx(state: &Value, len: usize) -> usize {
    if len == 0 {
        return 0;
    }
    let raw = state
        .get("currentQueueIndex")
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as usize;
    raw.min(len - 1)
}

fn next_history_id(history: &[Value], now: u64) -> u64 {
    let mut id = now;
    while history
        .iter()
        .any(|h| h.get("id").and_then(|v| v.as_u64()) == Some(id))
    {
        id += 1;
    }
    id
}

fn is_safe_photo(s: &str) -> bool {
    if s.len() > 4 * 1024 * 1024 {
        return false;
    }
    let rest = match s.strip_prefix("data:image/") {
        Some(r) => r,
        None => return false,
    };
    let (mime, b64) = match rest.split_once(";base64,") {
        Some(x) => x,
        None => return false,
    };
    if !matches!(mime, "png" | "jpeg" | "jpg" | "webp" | "gif") {
        return false;
    }
    if b64.is_empty() {
        return false;
    }
    let bytes = b64.as_bytes();
    if bytes[0] == b'=' {
        return false;
    }
    let mut pad = 0usize;
    let mut seen_pad = false;
    for &c in bytes {
        if c == b'=' {
            pad += 1;
            seen_pad = true;
            if pad > 2 {
                return false;
            }
        } else {
            if seen_pad {
                return false;
            }
            if !(c.is_ascii_alphanumeric() || c == b'+' || c == b'/') {
                return false;
            }
        }
    }
    true
}

fn sanitize_photo(val: Option<&Value>) -> Value {
    match val.and_then(|v| v.as_str()) {
        Some(s) if is_safe_photo(s) => Value::String(s.to_string()),
        _ => Value::Null,
    }
}

fn sanitize_note(val: Option<&Value>) -> String {
    let s = val.and_then(|v| v.as_str()).map(|s| s.trim()).unwrap_or("");
    s.chars().take(500).collect()
}

struct DutyInfo {
    scheduled_id: Option<String>,
    duty_member_id: Option<String>,
    is_covering: bool,
    is_debt_workoff: bool,
    covering_for: Option<String>,
    debt_id: Option<Value>,
}

fn compute_duty(
    state: &Value,
    curr_q: &[String],
    idx: usize,
) -> DutyInfo {
    let scheduled = curr_q.get(idx).cloned();
    let mut info = DutyInfo {
        scheduled_id: scheduled.clone(),
        duty_member_id: scheduled.clone(),
        is_covering: false,
        is_debt_workoff: false,
        covering_for: None,
        debt_id: None,
    };
    let Some(sched) = scheduled else {
        return info;
    };

    if let Some(pt) = state.get("pendingTakeover").and_then(|v| v.as_object()) {
        if pt.get("coveredBy").and_then(|v| v.as_str()) == Some(sched.as_str()) {
            info.is_covering = true;
            info.duty_member_id = Some(sched.clone());
            info.covering_for = pt
                .get("skippedBy")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            return info;
        }
    }

    if let Some(debts) = state.get("debts").and_then(|d| d.as_array()) {
        if let Some(debt) = debts.iter().find(|d| {
            d.get("toMemberId").and_then(|v| v.as_str()) == Some(sched.as_str())
        }) {
            if let Some(from) = debt.get("fromMemberId").and_then(|v| v.as_str()) {
                info.is_debt_workoff = true;
                info.duty_member_id = Some(from.to_string());
                info.debt_id = debt.get("id").cloned();
            }
        }
    }
    info
}

fn effective_duty(value: &Value) -> Value {
    let queue = str_array(value.get("queue")).unwrap_or_default();
    let idx = clamped_idx(value, queue.len());
    let member = queue
        .get(idx)
        .cloned()
        .map(Value::String)
        .unwrap_or(Value::Null);
    let covered_by = value
        .get("pendingTakeover")
        .and_then(|p| p.get("coveredBy"))
        .cloned()
        .unwrap_or(Value::Null);
    if covered_by != member {
        if let Some(sched) = member.as_str() {
            if let Some(debts) = value.get("debts").and_then(|d| d.as_array()) {
                if let Some(debt) = debts.iter().find(|d| {
                    d.get("toMemberId").and_then(|v| v.as_str()) == Some(sched)
                }) {
                    if let Some(from) = debt.get("fromMemberId") {
                        return from.clone();
                    }
                }
            }
        }
    }
    member
}

/// Restore a journal snapshot while keeping activePing and live reactions/photos
/// for history entries that still exist.
fn restore_snapshot(mut before: Value, current: &Value) -> Value {
    let active_ping = current
        .get("activePing")
        .cloned()
        .unwrap_or(Value::Null);
    if let Some(obj) = before.as_object_mut() {
        obj.insert("activePing".to_string(), active_ping);
    }
    let live_history = current.get("history").and_then(|h| h.as_array());
    if let (Some(items), Some(live)) = (
        before.get_mut("history").and_then(|h| h.as_array_mut()),
        live_history,
    ) {
        for item in items {
            let id = match item.get("id") {
                Some(id) => id.clone(),
                None => continue,
            };
            if let Some(found) = live.iter().find(|h| h.get("id") == Some(&id)) {
                if let Some(obj) = item.as_object_mut() {
                    if let Some(r) = found.get("reactions") {
                        obj.insert("reactions".to_string(), r.clone());
                    }
                    if let Some(p) = found.get("photo") {
                        obj.insert("photo".to_string(), p.clone());
                    }
                }
            }
        }
    }
    before
}

fn sanitize_history_item(item: &serde_json::Map<String, Value>) -> Value {
    let mut obj = item.clone();
    obj.insert(
        "photo".to_string(),
        sanitize_photo(obj.get("photo")),
    );
    obj.insert(
        "note".to_string(),
        Value::String(sanitize_note(obj.get("note"))),
    );
    if let Some(Value::Object(reactions)) = obj.get("reactions").cloned() {
        let mut norm = serde_json::Map::new();
        for (k, v) in reactions {
            norm.insert(k, json!(safe_int(Some(&v), 0)));
        }
        obj.insert("reactions".to_string(), Value::Object(norm));
    }
    if obj.contains_key("durationMs") {
        let d = safe_int(obj.get("durationMs"), 0);
        obj.insert("durationMs".to_string(), json!(d));
    }
    Value::Object(obj)
}

fn normalize_full_state(body: &Value) -> Value {
    let def = default_state();
    let mut merged = def.clone();
    if let (Some(obj), Some(def_obj)) = (body.as_object(), merged.as_object_mut()) {
        for (k, v) in obj {
            if k.starts_with('_') {
                continue;
            }
            def_obj.insert(k.clone(), v.clone());
        }
    }

    let members = match merged.get("members") {
        Some(Value::Object(m)) if !m.is_empty() => merged["members"].clone(),
        _ => def["members"].clone(),
    };
    let member_ids: Vec<String> = members
        .as_object()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();

    let queue = str_array(merged.get("queue"))
        .or_else(|| str_array(def.get("queue")))
        .unwrap_or_default();
    let base_queue = match str_array(merged.get("baseQueue")) {
        Some(b) if b.len() == queue.len() => b,
        _ => queue.clone(),
    };
    let idx = if queue.is_empty() {
        0
    } else {
        (safe_int(merged.get("currentQueueIndex"), 0) as usize).min(queue.len() - 1)
    };

    let existing_stats = merged.get("stats");
    let mut stats = serde_json::Map::new();
    for id in &member_ids {
        let val = safe_int(existing_stats.and_then(|s| s.get(id)), 0);
        stats.insert(id.clone(), json!(val));
    }

    let history: Vec<Value> = merged
        .get("history")
        .and_then(|h| h.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_object().map(sanitize_history_item))
                .take(200)
                .collect()
        })
        .unwrap_or_default();
    let debts: Vec<Value> = merged
        .get("debts")
        .and_then(|d| d.as_array())
        .map(|arr| arr.iter().filter(|v| v.is_object()).cloned().collect())
        .unwrap_or_default();
    let pending = match merged.get("pendingTakeover") {
        Some(v) if v.is_object() => v.clone(),
        _ => Value::Null,
    };
    let active_wash = match merged.get("activeWash") {
        Some(v) if v.is_object() => v.clone(),
        _ => Value::Null,
    };
    let active_ping = match merged.get("activePing") {
        Some(v) if v.is_object() => v.clone(),
        _ => Value::Null,
    };
    let duty_started_at = safe_int(merged.get("dutyStartedAt"), 0);

    json!({
        "members": members,
        "baseQueue": base_queue,
        "queue": queue,
        "currentQueueIndex": idx,
        "dutyStartedAt": duty_started_at,
        "stats": Value::Object(stats),
        "history": history,
        "debts": debts,
        "pendingTakeover": pending,
        "activeWash": active_wash,
        "activePing": active_ping
    })
}

pub async fn get_state_handler(
    State(app): State<AppStateContainer>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    if app.is_maintenance() {
        return maintenance_response();
    }

    if verify_request_auth(&headers, None).is_none() {
        return unauthorized();
    }

    let (etag, json_bytes) = {
        let state = app.inner.read().await;
        (state.etag.clone(), state.json_bytes.clone())
    };

    if let Some(req_etag) = headers.get(header::IF_NONE_MATCH) {
        if let Ok(req_etag_str) = req_etag.to_str() {
            if req_etag_str.trim() == etag {
                return Response::builder()
                    .status(StatusCode::NOT_MODIFIED)
                    .header(header::ETAG, etag)
                    .header(header::CACHE_CONTROL, "no-cache, must-revalidate")
                    .body(Body::empty())
                    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
            }
        }
    }

    let builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::ETAG, etag)
        .header(header::CACHE_CONTROL, "no-cache, must-revalidate")
        .header(header::CONTENT_LENGTH, json_bytes.len());

    if method == Method::HEAD {
        builder
            .body(Body::empty())
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
    } else {
        builder
            .body(Body::from(json_bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
    }
}

pub async fn get_version_handler(
    State(app): State<AppStateContainer>,
    method: Method,
) -> Response {
    if app.is_maintenance() {
        return maintenance_response();
    }

    let (version, etag) = {
        let state = app.inner.read().await;
        (state.version, state.etag.clone())
    };

    let payload = json!({
        "version": version,
        "etag": etag
    });
    let payload_bytes = serde_json::to_vec(&payload).unwrap_or_default();

    let builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache, must-revalidate")
        .header(header::CONTENT_LENGTH, payload_bytes.len());

    if method == Method::HEAD {
        builder
            .body(Body::empty())
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
    } else {
        builder
            .body(Body::from(payload_bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
    }
}

pub async fn undo_handler(
    app: State<AppStateContainer>,
    headers: HeaderMap,
    body_res: Result<Json<Value>, JsonRejection>,
) -> Response {
    if app.is_maintenance() {
        return maintenance_response();
    }
    let body = match body_res {
        Ok(Json(v)) => v,
        Err(_) => {
            return json_error(StatusCode::BAD_REQUEST, "Некорректный JSON");
        }
    };
    if !matches!(
        body.get("_action").and_then(|v| v.as_str()),
        Some("admin_preview" | "admin_restore")
    ) {
        return json_error(StatusCode::BAD_REQUEST, "Некорректное действие");
    }
    post_state_handler(app, headers, Ok(Json(body))).await
}

pub async fn post_state_handler(
    State(app): State<AppStateContainer>,
    headers: HeaderMap,
    body_res: Result<Json<Value>, JsonRejection>,
) -> Response {
    if app.is_maintenance() {
        return maintenance_response();
    }

    if let Some(cl_header) = headers.get(header::CONTENT_LENGTH) {
        if let Ok(cl_str) = cl_header.to_str() {
            if let Ok(len) = cl_str.trim().parse::<usize>() {
                if len > 10 * 1024 * 1024 {
                    let msg = format!(
                        "Payload too large ({} bytes > 10485760 bytes)",
                        len
                    );
                    return json_error(StatusCode::BAD_REQUEST, &msg);
                }
            }
        }
    }

    let body = match body_res {
        Ok(Json(v)) => v,
        Err(_) => {
            return json_error(StatusCode::BAD_REQUEST, "Некорректный JSON");
        }
    };

    let acc = match verify_request_auth(&headers, Some(&body)) {
        Some(a) => a,
        None => return unauthorized(),
    };

    let is_admin = acc.role == "admin";
    let auth_user = acc.username;
    let action = body
        .get("_action")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let _guard = app.writes.lock().await;

    if action == "admin_preview" {
        if !is_admin {
            return forbidden_admin();
        }
        let state = app.inner.read().await;
        let Some(entry) = state.journal.last() else {
            return json_error(StatusCode::CONFLICT, "Нет записей для отмены");
        };
        let from = effective_duty(&state.data);
        let to = entry
            .get("before")
            .map(effective_duty)
            .unwrap_or(Value::Null);
        return Json(json!({
            "version": state.version,
            "at": entry.get("at").cloned().unwrap_or(Value::Null),
            "action": entry.get("action").cloned().unwrap_or(Value::Null),
            "count": state.journal.len(),
            "from": from,
            "to": to
        }))
        .into_response();
    }

    if action == "admin_restore" {
        if !is_admin {
            return forbidden_admin();
        }
        let restored = {
            let state = app.inner.read().await;
            let Some(entry) = state.journal.last() else {
                return json_error(StatusCode::CONFLICT, "Нет записей для отмены");
            };
            if body.get("version").and_then(|v| v.as_u64()) != Some(state.version) {
                return json_error(StatusCode::CONFLICT, "Версия устарела");
            }
            let before = entry.get("before").cloned().unwrap_or(Value::Null);
            restore_snapshot(before, &state.data)
        };
        if app
            .save_state(restored, "admin_restore", &auth_user)
            .await
            .is_err()
        {
            return internal_error();
        }
        let etag = app.inner.read().await.etag.clone();
        return Json(json!({"success": true, "etag": etag})).into_response();
    }

    let current_data = {
        let state = app.inner.read().await;
        state.data.clone()
    };
    let curr_q = str_array(current_data.get("queue")).unwrap_or_default();
    let curr_idx = clamped_idx(&current_data, curr_q.len());
    let duty = compute_duty(&current_data, &curr_q, curr_idx);
    let now = now_ms();

    let mut current_state = current_data;
    let save_action: String;

    if action == "reaction" {
        if let Some(client_hist) = body.get("history").and_then(|h| h.as_array()) {
            let mut client_map = HashMap::new();
            for item in client_hist {
                if let Some(id) = item.get("id") {
                    client_map.insert(id.clone(), item);
                }
            }
            if let Some(hist) = current_state
                .get_mut("history")
                .and_then(|h| h.as_array_mut())
            {
                for item in hist {
                    if let Some(id) = item.get("id") {
                        if let Some(c_item) = client_map.get(id) {
                            if let Some(c_reactions) =
                                c_item.get("reactions").and_then(|r| r.as_object())
                            {
                                let existing_r =
                                    item.get("reactions").and_then(|r| r.as_object());
                                let mut new_r = serde_json::Map::new();
                                for key in &["love", "clap", "star"] {
                                    let ex_val = existing_r
                                        .and_then(|r| r.get(*key))
                                        .map(|v| safe_int(Some(v), 0))
                                        .unwrap_or(0);
                                    let cl_val = c_reactions
                                        .get(*key)
                                        .map(|v| safe_int(Some(v), 0))
                                        .unwrap_or(0);
                                    new_r.insert(key.to_string(), json!(ex_val.max(cl_val)));
                                }
                                if let Some(obj) = item.as_object_mut() {
                                    obj.insert(
                                        "reactions".to_string(),
                                        Value::Object(new_r),
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
        save_action = "reaction".to_string();
    } else if action == "ping" {
        current_state["activePing"] = json!({
            "from": auth_user,
            "to": duty.duty_member_id,
            "timestamp": now
        });
        save_action = "ping".to_string();
    } else if action == "start_wash" {
        if !is_admin && duty.duty_member_id.as_deref() != Some(auth_user.as_str()) {
            return json_error(
                StatusCode::FORBIDDEN,
                "Включить таймер помывки может только дежурный",
            );
        }
        let member_id = if is_admin {
            match body.get("memberId").and_then(|v| v.as_str()) {
                Some(id) if valid_member(&current_state, id) => id.to_string(),
                _ => duty
                    .duty_member_id
                    .clone()
                    .unwrap_or_else(|| auth_user.clone()),
            }
        } else {
            duty.duty_member_id
                .clone()
                .unwrap_or_else(|| auth_user.clone())
        };
        current_state["activeWash"] = json!({
            "memberId": member_id,
            "startedAt": now
        });
        save_action = "start_wash".to_string();
    } else if action == "cancel_wash" {
        let allowed = match current_state.get("activeWash").and_then(|v| v.as_object()) {
            Some(aw) => {
                is_admin
                    || aw.get("memberId").and_then(|v| v.as_str())
                        == Some(auth_user.as_str())
            }
            None => {
                is_admin || duty.duty_member_id.as_deref() == Some(auth_user.as_str())
            }
        };
        if !allowed {
            return json_error(
                StatusCode::FORBIDDEN,
                "Остановить таймер помывки может только дежурный",
            );
        }
        current_state["activeWash"] = Value::Null;
        save_action = "cancel_wash".to_string();
    } else if action == "wash" || action == "wash_done" {
        if !is_admin && duty.duty_member_id.as_deref() != Some(auth_user.as_str()) {
            let duty_name = duty
                .scheduled_id
                .as_deref()
                .map(|id| member_name(&current_state, id))
                .unwrap_or_else(|| "дежурного".to_string());
            return json_error(
                StatusCode::FORBIDDEN,
                &format!(
                    "Сейчас очередь дежурить: {}. Отметить помывку может только он(а)",
                    duty_name
                ),
            );
        }

        let washer = if is_admin {
            match body.get("memberId").and_then(|v| v.as_str()) {
                Some(id) if valid_member(&current_state, id) => id.to_string(),
                _ => duty
                    .duty_member_id
                    .clone()
                    .unwrap_or_else(|| auth_user.clone()),
            }
        } else {
            duty.duty_member_id
                .clone()
                .unwrap_or_else(|| auth_user.clone())
        };

        let client_item = body
            .get("history")
            .and_then(|h| h.as_array())
            .and_then(|a| a.first());
        let duration_ms = safe_int(client_item.and_then(|i| i.get("durationMs")), 0);
        let mut note = sanitize_note(client_item.and_then(|i| i.get("note")));
        if note.is_empty() {
            if duty.is_debt_workoff {
                let sched_name = duty
                    .scheduled_id
                    .as_deref()
                    .map(|id| member_name(&current_state, id))
                    .unwrap_or_default();
                note = format!(
                    "Отработка долга: возврат смены за {} 🤝✨",
                    sched_name
                );
            } else if duty.is_covering {
                let covering_for = duty
                    .covering_for
                    .as_deref()
                    .map(|id| member_name(&current_state, id))
                    .unwrap_or_default();
                note = format!(
                    "Выручка смены: помыто за {} (долг начислен) 🛡️🧼",
                    covering_for
                );
            }
        }
        let photo = sanitize_photo(client_item.and_then(|i| i.get("photo")));

        if !current_state
            .get("history")
            .map(|h| h.is_array())
            .unwrap_or(false)
        {
            current_state["history"] = json!([]);
        }
        let history_id = next_history_id(
            current_state["history"].as_array().unwrap(),
            now,
        );
        let mut entry = json!({
            "id": history_id,
            "memberId": washer,
            "timestamp": now,
            "durationMs": duration_ms,
            "note": note,
            "isDebtWorkoff": duty.is_debt_workoff,
            "isCovering": duty.is_covering,
            "photo": photo,
            "reactions": {"love": 0, "clap": 0, "star": 0}
        });
        if duty.is_debt_workoff {
            entry["paidDebtTo"] = duty
                .scheduled_id
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null);
        }
        if let Some(hist) = current_state["history"].as_array_mut() {
            hist.insert(0, entry);
            if hist.len() > 200 {
                hist.truncate(200);
            }
        }

        if !current_state
            .get("stats")
            .map(|s| s.is_object())
            .unwrap_or(false)
        {
            current_state["stats"] = json!({});
        }
        let old_stat = safe_int(current_state["stats"].get(&washer), 0);
        current_state["stats"][&washer] = json!(old_stat + 1);

        if duty.is_debt_workoff {
            if !current_state
                .get("debts")
                .map(|d| d.is_array())
                .unwrap_or(false)
            {
                current_state["debts"] = json!([]);
            }
            if let Some(debts) = current_state["debts"].as_array_mut() {
                let pos = debts.iter().position(|d| {
                    if let Some(ref did) = duty.debt_id {
                        if !did.is_null() && d.get("id") == Some(did) {
                            return true;
                        }
                    }
                    d.get("toMemberId").and_then(|v| v.as_str())
                        == duty.scheduled_id.as_deref()
                });
                if let Some(pos) = pos {
                    debts.remove(pos);
                }
            }
        } else if duty.is_covering {
            if !current_state
                .get("debts")
                .map(|d| d.is_array())
                .unwrap_or(false)
            {
                current_state["debts"] = json!([]);
            }
            if let Some(debts) = current_state["debts"].as_array_mut() {
                let from = duty.covering_for.clone().unwrap_or_default();
                debts.push(json!({
                    "id": now,
                    "fromMemberId": from,
                    "toMemberId": washer,
                    "createdAt": now
                }));
            }
            current_state["pendingTakeover"] = Value::Null;
        }

        if !curr_q.is_empty() {
            let is_end_of_cycle = curr_idx >= curr_q.len() - 1;
            if is_end_of_cycle {
                let completed_member =
                    curr_q.get(curr_idx).cloned().unwrap_or_default();
                let base_q = current_state
                    .get("baseQueue")
                    .and_then(|b| b.as_array())
                    .filter(|b| b.len() == curr_q.len())
                    .and_then(|b| {
                        b.iter()
                            .map(|v| v.as_str().map(|s| s.to_string()))
                            .collect::<Option<Vec<String>>>()
                    });
                if let Some(base_q) = base_q {
                    let next_idx = base_q
                        .iter()
                        .position(|v| v == &completed_member)
                        .map(|pos| (pos + 1) % curr_q.len())
                        .unwrap_or(0);
                    current_state["queue"] = json!(base_q);
                    current_state["currentQueueIndex"] = json!(next_idx);
                } else {
                    current_state["currentQueueIndex"] = json!(0);
                }
            } else {
                current_state["currentQueueIndex"] = json!(curr_idx + 1);
            }
        }
        current_state["activeWash"] = Value::Null;
        current_state["activePing"] = Value::Null;
        current_state["dutyStartedAt"] = json!(now);
        save_action = action.clone();
    } else if action == "undo" {
        let entry = {
            let state = app.inner.read().await;
            let Some(entry) = state.journal.last() else {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "Нет записей о помывке для отмены",
                );
            };
            let allowed = is_admin
                || entry.get("by").and_then(|v| v.as_str())
                    == Some(auth_user.as_str());
            if !allowed {
                return json_error(
                    StatusCode::FORBIDDEN,
                    "Отменить помывку может только тот, кто помыл, или Серёжа (Администратор)",
                );
            }
            entry.clone()
        };
        let before = entry.get("before").cloned().unwrap_or(Value::Null);
        current_state = restore_snapshot(before, &current_state);
        save_action = "undo".to_string();
    } else if action == "skip" {
        if !is_admin && duty.duty_member_id.as_deref() != Some(auth_user.as_str()) {
            return json_error(
                StatusCode::FORBIDDEN,
                "Пропустить или передать очередь может только текущий дежурный или Серёжа (Администратор)",
            );
        }
        if duty.is_debt_workoff {
            return json_error(
                StatusCode::BAD_REQUEST,
                "Нельзя пропустить отработку долга",
            );
        }
        let Some(skipped) = duty.scheduled_id.clone() else {
            return json_error(StatusCode::BAD_REQUEST, "Некорректная очередь");
        };
        if curr_q.is_empty() {
            return json_error(StatusCode::BAD_REQUEST, "Некорректная очередь");
        }
        let len = curr_q.len();
        let mut new_queue: Option<Vec<String>> = None;
        let (next_idx, next_member) = if curr_idx >= len - 1 {
            let base_q = current_state
                .get("baseQueue")
                .and_then(|b| b.as_array())
                .filter(|b| b.len() == len)
                .and_then(|b| {
                    b.iter()
                        .map(|v| v.as_str().map(|s| s.to_string()))
                        .collect::<Option<Vec<String>>>()
                });
            if let Some(base_q) = base_q {
                let next_idx = base_q
                    .iter()
                    .position(|v| v == &skipped)
                    .map(|pos| (pos + 1) % len)
                    .unwrap_or(0);
                let next_member = base_q[next_idx].clone();
                new_queue = Some(base_q);
                (next_idx, next_member)
            } else {
                let ni = (curr_idx + 1) % len;
                (ni, curr_q[ni].clone())
            }
        } else {
            let ni = (curr_idx + 1) % len;
            (ni, curr_q[ni].clone())
        };
        if let Some(bq) = new_queue {
            current_state["queue"] = json!(bq);
        }
        current_state["pendingTakeover"] = json!({
            "skippedBy": skipped,
            "coveredBy": next_member,
            "timestamp": now
        });

        if !current_state
            .get("history")
            .map(|h| h.is_array())
            .unwrap_or(false)
        {
            current_state["history"] = json!([]);
        }
        let history_id = next_history_id(
            current_state["history"].as_array().unwrap(),
            now,
        );
        let skipped_name = member_name(&current_state, &skipped);
        let next_name = member_name(&current_state, &next_member);
        let entry = json!({
            "id": history_id,
            "memberId": skipped,
            "timestamp": now,
            "isSkip": true,
            "debtOwedTo": next_member,
            "note": format!(
                "⏩ Пропуск смены: {} выручает {} (будет записан долг) ⚠️",
                next_name, skipped_name
            )
        });
        if let Some(hist) = current_state["history"].as_array_mut() {
            hist.insert(0, entry);
            if hist.len() > 200 {
                hist.truncate(200);
            }
        }
        current_state["currentQueueIndex"] = json!(next_idx);
        current_state["dutyStartedAt"] = json!(now);
        save_action = "skip".to_string();
    } else if action == "swap" {
        if !is_admin && duty.duty_member_id.as_deref() != Some(auth_user.as_str()) {
            return json_error(
                StatusCode::FORBIDDEN,
                "Пропустить или передать очередь может только текущий дежурный или Серёжа (Администратор)",
            );
        }
        let client_q = match str_array(body.get("queue")) {
            Some(q) => q,
            None => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "Некорректный обмен: можно поменять только текущего дежурного",
                );
            }
        };
        let len = curr_q.len();
        let mut valid = client_q.len() == len;
        if valid {
            for id in &client_q {
                if !valid_member(&current_state, id) {
                    valid = false;
                    break;
                }
            }
        }
        if valid {
            let mut sorted_client = client_q.clone();
            let mut sorted_curr = curr_q.clone();
            sorted_client.sort();
            sorted_curr.sort();
            if sorted_client != sorted_curr {
                valid = false;
            }
        }
        if valid {
            let diff: Vec<usize> = (0..len)
                .filter(|&i| client_q[i] != curr_q[i])
                .collect();
            if diff.len() != 2 {
                valid = false;
            } else {
                let (i, j) = (diff[0], diff[1]);
                if i != curr_idx && j != curr_idx {
                    valid = false;
                } else if !(client_q[i] == curr_q[j] && client_q[j] == curr_q[i]) {
                    valid = false;
                }
            }
        }
        if !valid {
            return json_error(
                StatusCode::BAD_REQUEST,
                "Некорректный обмен: можно поменять только текущего дежурного",
            );
        }
        let base_valid = current_state
            .get("baseQueue")
            .and_then(|b| b.as_array())
            .map(|b| b.len() == len)
            .unwrap_or(false);
        if !base_valid {
            current_state["baseQueue"] = json!(curr_q);
        }
        current_state["queue"] = json!(client_q);
        current_state["dutyStartedAt"] = json!(now);
        save_action = "swap".to_string();
    } else if action == "reorder" {
        if !is_admin {
            return forbidden_admin();
        }
        let client_q = match str_array(body.get("queue")) {
            Some(q) => q,
            None => {
                return json_error(StatusCode::BAD_REQUEST, "Некорректная очередь");
            }
        };
        let mut sorted_client = client_q.clone();
        let mut sorted_curr = curr_q.clone();
        sorted_client.sort();
        sorted_curr.sort();
        if sorted_client != sorted_curr || client_q.len() != curr_q.len() {
            return json_error(StatusCode::BAD_REQUEST, "Некорректная очередь");
        }
        current_state["baseQueue"] = json!(client_q);
        current_state["queue"] = json!(client_q);
        current_state["currentQueueIndex"] = json!(0);
        current_state["dutyStartedAt"] = json!(now);
        save_action = "reorder".to_string();
    } else if action == "reset" {
        if !is_admin {
            return forbidden_admin();
        }
        current_state = default_state();
        save_action = "reset".to_string();
    } else if !is_admin {
        return forbidden_admin();
    } else {
        // Admin full state update
        save_action = if action.is_empty() {
            "update".to_string()
        } else {
            action.clone()
        };
        current_state = normalize_full_state(&body);
    }

    if app
        .save_state(current_state, &save_action, &auth_user)
        .await
        .is_err()
    {
        return internal_error();
    }

    let etag = app.inner.read().await.etag.clone();
    Json(json!({
        "success": true,
        "etag": etag
    }))
    .into_response()
}
