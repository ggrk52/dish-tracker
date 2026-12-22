use crate::auth::verify_request_auth;
use crate::state::{default_state, now_ms, safe_int, AppStateContainer};
use axum::{
    body::Body,
    extract::State,
    http::{header, HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;
use std::collections::HashMap;

pub async fn get_state_handler(
    State(app): State<AppStateContainer>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    if app.is_maintenance() {
        return (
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
            .into_response();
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
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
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
        .header(header::CONTENT_LENGTH, json_bytes.len())
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");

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

pub async fn get_version_handler(State(app): State<AppStateContainer>, method: Method) -> Response {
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
        .header(header::CONTENT_LENGTH, payload_bytes.len())
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");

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
    body: Json<serde_json::Value>,
) -> Response {
    if !matches!(body["_action"].as_str(), Some("admin_preview" | "admin_restore")) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    post_state_handler(app, headers, Ok(body)).await
}

pub async fn post_state_handler(
    State(app): State<AppStateContainer>,
    headers: HeaderMap,
    body_res: Result<Json<serde_json::Value>, axum::extract::rejection::JsonRejection>,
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

    if let Some(cl_header) = headers.get(header::CONTENT_LENGTH) {
        if let Ok(cl_str) = cl_header.to_str() {
            if let Ok(len) = cl_str.trim().parse::<usize>() {
                if len > 10 * 1024 * 1024 {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({
                            "error": format!("Payload too large ({} bytes > 10485760 bytes)", len)
                        })),
                    )
                        .into_response();
                }
            }
        }
    }

    let body = match body_res {
        Ok(Json(v)) => v,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": e.to_string() })),
            )
                .into_response();
        }
    };

    let acc = match verify_request_auth(&headers, Some(&body)) {
        Some(a) => a,
        None => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({
                    "error": "Требуется авторизация. Пожалуйста, войдите в аккаунт"
                })),
            )
                .into_response();
        }
    };

    let is_admin = acc.role == "admin";
    let auth_user = acc.username;
    let action = body
        .get("_action")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let _guard = app.writes.lock().await;
    if action == "admin_restore" || action == "admin_preview" {
        if !is_admin { return StatusCode::FORBIDDEN.into_response(); }
        let current = app.inner.read().await;
        let Some(entry) = current.journal.last() else {
            return StatusCode::CONFLICT.into_response();
        };
        let mut before = entry["before"].clone();
        if action == "admin_preview" {
            let duty = |v: &serde_json::Value| {
                let idx = v["currentQueueIndex"].as_u64().unwrap_or_default() as usize;
                let member = &v["queue"][idx];
                if v["pendingTakeover"]["coveredBy"] != *member {
                    if let Some(debt) = v["debts"].as_array().and_then(|a| a.iter().find(|d| d["toMemberId"] == *member)) {
                        return debt["fromMemberId"].clone();
                    }
                }
                member.clone()
            };
            return Json(json!({"version":current.version,"at":entry["at"],"action":entry["action"],
                "count":current.journal.len(),"from":duty(&current.data),"to":duty(&before)})).into_response();
        }
        if body["version"].as_u64()!=Some(current.version) {
            return StatusCode::CONFLICT.into_response();
        }
        before["activePing"] = current.data["activePing"].clone();
        if let (Some(items),Some(live)) = (before["history"].as_array_mut(),current.data["history"].as_array()) {
            for item in items {
                if let Some(found) = live.iter().find(|h| h["id"]==item["id"]) {
                    item["reactions"] = found["reactions"].clone();
                }
            }
        }
        drop(current);
        if app.save_state(before, &action).await.is_err() {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        return Json(json!({"success":true})).into_response();
    }
    let mut current_state = app.inner.read().await.data.clone();
    let curr_q: Vec<String> = current_state
        .get("queue")
        .and_then(|q| q.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let curr_idx = current_state
        .get("currentQueueIndex")
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as usize;

    let curr_duty_id = if curr_idx < curr_q.len() {
        Some(curr_q[curr_idx].clone())
    } else {
        None
    };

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
                                let existing_r = item.get("reactions").and_then(|r| r.as_object());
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
                                        serde_json::Value::Object(new_r),
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
        if app.save_state(current_state, &action).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
    } else if action == "ping" {
        current_state["activePing"] = json!({
            "from": auth_user,
            "to": curr_duty_id,
            "timestamp": now_ms()
        });
        if app.save_state(current_state, &action).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
    } else if action == "start_wash" {
        let is_duty = curr_duty_id.as_deref() == Some(&auth_user);
        if !is_admin && !is_duty {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({
                    "error": "Включить таймер помывки может только дежурный"
                })),
            )
                .into_response();
        }

        let member_id = if is_admin && body.get("memberId").is_some() {
            body["memberId"].as_str().unwrap_or(&auth_user).to_string()
        } else {
            curr_duty_id.unwrap_or_else(|| auth_user.clone())
        };

        current_state["activeWash"] = json!({
            "memberId": member_id,
            "startedAt": now_ms()
        });
        if app.save_state(current_state, &action).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
    } else if action == "cancel_wash" {
        current_state["activeWash"] = serde_json::Value::Null;
        if app.save_state(current_state, &action).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
    } else if action == "wash" || action == "wash_done" {
        current_state["activeWash"] = serde_json::Value::Null;
        current_state["activePing"] = serde_json::Value::Null;

        let is_duty = curr_duty_id.as_deref() == Some(&auth_user);
        if !is_admin && !is_duty {
            let duty_name = current_state
                .get("members")
                .and_then(|m| curr_duty_id.as_ref().and_then(|id| m.get(id)))
                .and_then(|u| u.get("name"))
                .and_then(|n| n.as_str())
                .unwrap_or("дежурного");
            return (
                StatusCode::FORBIDDEN,
                Json(json!({
                    "error": format!("Сейчас очередь дежурить: {duty_name}. Отметить помывку может только он(а)")
                })),
            )
                .into_response();
        }

        let client_hist = body.get("history").and_then(|h| h.as_array());
        let new_item = client_hist
            .and_then(|h| h.first())
            .cloned()
            .unwrap_or(json!({}));

        let washer = if is_admin
            && new_item.get("memberId").is_some()
            && current_state
                .get("members")
                .and_then(|m| m.get(new_item["memberId"].as_str().unwrap_or("")))
                .is_some()
        {
            new_item["memberId"].as_str().unwrap().to_string()
        } else {
            curr_duty_id.clone().unwrap_or_else(|| auth_user.clone())
        };

        let now_ts = now_ms();
        let raw_photo = new_item.get("photo").and_then(|p| p.as_str());
        let photo_val = if let Some(p) = raw_photo {
            if p.starts_with("data:image/") {
                json!(p)
            } else {
                serde_json::Value::Null
            }
        } else {
            serde_json::Value::Null
        };

        let duration_ms = safe_int(new_item.get("durationMs"), 0);
        let note_val = match new_item.get("note") {
            Some(serde_json::Value::String(s)) => s.trim().to_string(),
            _ => String::new(),
        };

        let mut history_reactions = serde_json::Map::new();
        let raw_reactions = new_item.get("reactions").and_then(|r| r.as_object());
        for key in &["love", "clap", "star"] {
            let val = raw_reactions
                .and_then(|r| r.get(*key))
                .map(|v| safe_int(Some(v), 0))
                .unwrap_or(0);
            history_reactions.insert(key.to_string(), json!(val));
        }

        let history_entry = json!({
            "id": new_item.get("id").unwrap_or(&json!(now_ts)),
            "memberId": washer,
            "timestamp": new_item.get("timestamp").unwrap_or(&json!(now_ts)),
            "durationMs": duration_ms,
            "note": note_val,
            "photo": photo_val,
            "reactions": serde_json::Value::Object(history_reactions)
        });

        // Update stats
        if current_state.get("stats").is_none() || !current_state["stats"].is_object() {
            current_state["stats"] = json!({});
        }
        let old_stat = current_state["stats"]
            .get(&washer)
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        current_state["stats"][&washer] = json!(old_stat + 1);

        // Prepend history
        if current_state.get("history").is_none() || !current_state["history"].is_array() {
            current_state["history"] = json!([]);
        }
        if let Some(hist) = current_state["history"].as_array_mut() {
            hist.insert(0, history_entry);
            if hist.len() > 200 {
                hist.pop();
            }
        }

        // Debts handling
        if let Some(client_debts) = body.get("debts").and_then(|d| d.as_array()) {
            current_state["debts"] = json!(client_debts);
        } else {
            let scheduled_member = curr_q.get(curr_idx).cloned().unwrap_or_default();
            if let Some(debts) = current_state
                .get_mut("debts")
                .and_then(|d| d.as_array_mut())
            {
                if let Some(pos) = debts.iter().position(|d| {
                    d.get("toMemberId").and_then(|v| v.as_str()) == Some(&scheduled_member)
                }) {
                    debts.remove(pos);
                }
            }
        }

        // Pending takeover
        if let Some(takeover) = body.get("pendingTakeover") {
            current_state["pendingTakeover"] = takeover.clone();
        } else if let Some(pt) = current_state
            .get("pendingTakeover")
            .and_then(|p| p.as_object())
        {
            if pt.get("coveredBy").and_then(|v| v.as_str()) == Some(&washer) {
                let skipped_by = pt.get("skippedBy").cloned().unwrap_or(json!(""));
                if current_state.get("debts").is_none() || !current_state["debts"].is_array() {
                    current_state["debts"] = json!([]);
                }
                if let Some(debts) = current_state["debts"].as_array_mut() {
                    debts.push(json!({
                        "id": now_ts,
                        "fromMemberId": skipped_by,
                        "toMemberId": washer,
                        "createdAt": now_ts
                    }));
                }
                current_state["pendingTakeover"] = serde_json::Value::Null;
            }
        }

        // Queue rotation
        if !curr_q.is_empty() {
            let is_end_of_cycle = curr_idx >= curr_q.len() - 1;
            if is_end_of_cycle {
                let completed_member = curr_q.get(curr_idx).cloned().unwrap_or_default();
                let base_q = current_state
                    .get("baseQueue")
                    .and_then(|b| b.as_array())
                    .filter(|b| b.len() == curr_q.len())
                    .cloned();
                if let Some(base_q) = base_q {
                    let base_pos = base_q
                        .iter()
                        .position(|v| v.as_str() == Some(completed_member.as_str()));
                    let next_idx = match base_pos {
                        Some(pos) => (pos + 1) % curr_q.len(),
                        None => 0,
                    };
                    current_state["queue"] = json!(base_q);
                    current_state["currentQueueIndex"] = json!(next_idx);
                } else {
                    current_state["currentQueueIndex"] = json!(0);
                }
            } else {
                current_state["currentQueueIndex"] = json!((curr_idx + 1) % curr_q.len());
            }
        }
        current_state["dutyStartedAt"] = json!(now_ts);
        if app.save_state(current_state, &action).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
    } else if action == "undo" {
        let hist = current_state.get("history").and_then(|h| h.as_array());
        if hist.is_none() || hist.unwrap().is_empty() {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error": "Нет записей о помывке для отмены"
                })),
            )
                .into_response();
        }

        let last_wash = &hist.unwrap()[0];
        let last_washer = last_wash
            .get("memberId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        if !is_admin && auth_user != last_washer {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({
                    "error": "Отменить помывку может только тот, кто помыл, или Серёжа (Администратор)"
                })),
            )
                .into_response();
        }

        current_state["history"].as_array_mut().unwrap().remove(0);
        if let Some(stats) = current_state
            .get_mut("stats")
            .and_then(|s| s.as_object_mut())
        {
            if let Some(val) = stats.get(&last_washer).and_then(|v| v.as_i64()) {
                stats.insert(last_washer, json!(0.max(val - 1)));
            }
        }

        if !curr_q.is_empty() {
            let restored_idx = (curr_idx + curr_q.len() - 1) % curr_q.len();
            current_state["currentQueueIndex"] = json!(restored_idx);
        }

        let hist_len = current_state["history"]
            .as_array()
            .map(|h| h.len())
            .unwrap_or(0);
        if hist_len > 0 {
            let prev_ts = current_state["history"][0]
                .get("timestamp")
                .cloned()
                .unwrap_or(json!(now_ms()));
            current_state["dutyStartedAt"] = prev_ts;
        } else {
            current_state["dutyStartedAt"] = json!(now_ms());
        }

        if let Some(q) = body.get("queue").and_then(|v| v.as_array()) {
            current_state["queue"] = json!(q);
        }
        if let Some(bq) = body.get("baseQueue").and_then(|v| v.as_array()) {
            current_state["baseQueue"] = json!(bq);
        }
        if let Some(debts) = body.get("debts").and_then(|v| v.as_array()) {
            current_state["debts"] = json!(debts);
        }
        if let Some(pt) = body.get("pendingTakeover") {
            current_state["pendingTakeover"] = pt.clone();
        }

        if app.save_state(current_state, &action).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
    } else if action == "skip" || action == "swap" {
        let is_duty = curr_duty_id.as_deref() == Some(&auth_user);
        if !is_admin && !is_duty {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({
                    "error": "Пропустить или передать очередь может только текущий дежурный или Серёжа (Администратор)"
                })),
            )
                .into_response();
        }

        if action == "skip" {
            if !curr_q.is_empty() {
                let skipped_member = curr_duty_id.clone().unwrap_or_default();
                let next_idx = (curr_idx + 1) % curr_q.len();
                let next_member = curr_q[next_idx].clone();

                if let Some(pt) = body.get("pendingTakeover") {
                    current_state["pendingTakeover"] = pt.clone();
                } else {
                    current_state["pendingTakeover"] = json!({
                        "skippedBy": skipped_member,
                        "coveredBy": next_member,
                        "timestamp": now_ms()
                    });
                }
                current_state["currentQueueIndex"] = json!(next_idx);
            }
            if let Some(debts) = body.get("debts").and_then(|v| v.as_array()) {
                current_state["debts"] = json!(debts);
            }
            current_state["dutyStartedAt"] = json!(now_ms());
            if app.save_state(current_state, &action).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        } else {
            // swap
            let client_q = match body.get("queue").and_then(|q| q.as_array()) {
                Some(q) => q,
                None => {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "error": "Некорректный состав очереди" })),
                    )
                        .into_response();
                }
            };
            let mut sorted_client: Vec<String> = client_q
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect();
            let mut sorted_curr: Vec<String> = curr_q.clone();
            sorted_client.sort();
            sorted_curr.sort();

            if sorted_client != sorted_curr || client_q.len() != curr_q.len() {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "Некорректный состав очереди" })),
                )
                    .into_response();
            }

            if current_state
                .get("baseQueue")
                .and_then(|b| b.as_array())
                .map(|b| b.len())
                .unwrap_or(0)
                != client_q.len()
            {
                current_state["baseQueue"] = json!(curr_q);
            }
            current_state["queue"] = json!(client_q);
            current_state["dutyStartedAt"] = json!(now_ms());
            if app.save_state(current_state, &action).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    } else if is_admin {
        if action == "reset" {
            current_state = default_state();
            if app.save_state(current_state, &action).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        } else if action == "reorder" {
            let client_q = match body.get("queue").and_then(|q| q.as_array()) {
                Some(q) => q,
                None => {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "error": "Некорректная очередь" })),
                    )
                        .into_response();
                }
            };
            let mut sorted_client: Vec<String> = client_q
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect();
            let mut sorted_curr: Vec<String> = curr_q.clone();
            sorted_client.sort();
            sorted_curr.sort();

            if sorted_client != sorted_curr || client_q.len() != curr_q.len() {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "Некорректная очередь" })),
                )
                    .into_response();
            }

            current_state["baseQueue"] = json!(client_q);
            current_state["queue"] = json!(client_q);
            current_state["currentQueueIndex"] = json!(0);
            current_state["dutyStartedAt"] = json!(now_ms());
            if app.save_state(current_state, &action).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        } else {
            // Full state update
            let mut merged = default_state();
            if let Some(obj) = body.as_object() {
                let mut clean_obj = obj.clone();
                for k in &[
                    "_authUser",
                    "_authToken",
                    "_authPass",
                    "_adminPassword",
                    "_memberId",
                    "_action",
                ] {
                    clean_obj.remove(*k);
                }
                if let Some(m_obj) = merged.as_object_mut() {
                    for (k, v) in clean_obj {
                        m_obj.insert(k, v);
                    }
                    if m_obj.get("members").is_none()
                        || !m_obj["members"].is_object()
                        || m_obj["members"].as_object().unwrap().is_empty()
                    {
                        m_obj.insert("members".to_string(), default_state()["members"].clone());
                    }
                }
            }
            current_state = merged;
            if app.save_state(current_state, &action).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    } else {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "Управлять очередью и настройками может только Серёжа (Администратор)"
            })),
        )
            .into_response();
    }

    let etag = app.inner.read().await.etag.clone();
    (
        StatusCode::OK,
        [(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")],
        Json(json!({
            "success": true,
            "etag": etag
        })),
    )
        .into_response()
}
