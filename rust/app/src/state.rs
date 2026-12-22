use serde_json::json;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::RwLock;

pub fn default_state() -> serde_json::Value {
    json!({
        "members": {
            "mama": {"id": "mama", "name": "Мама", "role": "Мама", "avatar": "👩", "color": "#ec4899", "title": "Хранительница очага"},
            "papa": {"id": "papa", "name": "Папа", "role": "Папа", "avatar": "👨", "color": "#0284c7", "title": "Гроза сковородок"},
            "serezha": {"id": "serezha", "name": "Серёжа", "role": "Сын", "avatar": "👦", "color": "#10b981", "title": "Мастер мыльной пены"},
            "vasya": {"id": "vasya", "name": "Вася", "role": "Сын", "avatar": "🧒", "color": "#f59e0b", "title": "Повелитель тарелок"}
        },
        "baseQueue": ["serezha", "mama", "vasya", "papa"],
        "queue": ["serezha", "mama", "vasya", "papa"],
        "currentQueueIndex": 0,
        "dutyStartedAt": 0,
        "stats": {"mama": 0, "papa": 0, "serezha": 0, "vasya": 0},
        "history": [],
        "debts": [],
        "pendingTakeover": null,
        "activeWash": null,
        "activePing": null
    })
}

pub fn safe_int(val: Option<&serde_json::Value>, default: i64) -> i64 {
    match val {
        Some(serde_json::Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                i.max(0)
            } else if let Some(f) = n.as_f64() {
                (f as i64).max(0)
            } else {
                default
            }
        }
        Some(serde_json::Value::String(s)) => {
            if let Ok(f) = s.trim().parse::<f64>() {
                (f as i64).max(0)
            } else {
                default
            }
        }
        _ => default,
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Debug, Clone)]
pub struct CurrentState {
    pub journal: Vec<serde_json::Value>,
    pub data: serde_json::Value,
    pub version: u64,
    pub etag: String,
    pub json_str: String,
    pub json_bytes: Vec<u8>,
}

#[derive(Clone)]
pub struct AppStateContainer {
    pub writes: Arc<tokio::sync::Mutex<()>>,
    pub inner: Arc<RwLock<CurrentState>>,
    pub data_file: PathBuf,
    pub public_dir: PathBuf,
    pub maintenance_file: PathBuf,
}

/// Visible-state snapshot for the journal: strips base64 photos to keep it small.
fn snapshot_before(data: &serde_json::Value) -> serde_json::Value {
    let mut snap = data.clone();
    if let Some(hist) = snap.get_mut("history").and_then(|h| h.as_array_mut()) {
        for item in hist {
            if let Some(obj) = item.as_object_mut() {
                if obj.contains_key("photo") {
                    obj.insert("photo".to_string(), serde_json::Value::Null);
                }
            }
        }
    }
    snap
}

impl AppStateContainer {
    pub fn new(repo_dir: &Path) -> Self {
        let data_file = repo_dir.join("data.json");
        let public_dir = repo_dir.join("public");
        let maintenance_file = repo_dir.join("maintenance.flag");

        let mut initial_data = Self::load_initial_state(&data_file);
        let journal = initial_data
            .as_object_mut()
            .and_then(|o| o.remove("_rollback"))
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default();
        if let Some(obj) = initial_data.as_object_mut() {
            obj.remove("_version");
        }
        let version = now_ms();
        let etag = format!("\"{}\"", version);
        let json_str = serde_json::to_string(&initial_data).unwrap_or_else(|_| "{}".to_string());
        let json_bytes = json_str.as_bytes().to_vec();

        let current_state = CurrentState {
            journal,
            data: initial_data,
            version,
            etag,
            json_str,
            json_bytes,
        };

        Self {
            writes: Arc::new(tokio::sync::Mutex::new(())),
            inner: Arc::new(RwLock::new(current_state)),
            data_file,
            public_dir,
            maintenance_file,
        }
    }

    fn normalize_loaded(mut val: serde_json::Value) -> serde_json::Value {
        let def = default_state();
        if let Some(obj) = val.as_object_mut() {
            if let Some(def_obj) = def.as_object() {
                for (k, v) in def_obj {
                    if !obj.contains_key(k) {
                        obj.insert(k.clone(), v.clone());
                    }
                }
            }
            if !obj.get("baseQueue").map(|v| v.is_array()).unwrap_or(false) {
                let q = obj.get("queue").cloned().unwrap_or_else(|| json!([]));
                obj.insert("baseQueue".to_string(), q);
            }
            if !obj.get("debts").map(|v| v.is_array()).unwrap_or(false) {
                obj.insert("debts".to_string(), json!([]));
            }
            if !obj.get("history").map(|v| v.is_array()).unwrap_or(false) {
                obj.insert("history".to_string(), json!([]));
            }
            if !obj
                .get("pendingTakeover")
                .map(|v| v.is_null() || v.is_object())
                .unwrap_or(false)
            {
                obj.insert("pendingTakeover".to_string(), serde_json::Value::Null);
            }
        }
        val
    }

    fn load_initial_state(path: &Path) -> serde_json::Value {
        if path.exists() {
            let parsed = fs::read_to_string(path)
                .ok()
                .and_then(|content| serde_json::from_str::<serde_json::Value>(&content).ok())
                .filter(|val| {
                    val.is_object()
                        && val.get("queue").map(|v| v.is_array()).unwrap_or(false)
                        && val.get("members").map(|v| v.is_object()).unwrap_or(false)
                });

            if let Some(val) = parsed {
                return Self::normalize_loaded(val);
            }

            // Existing file is corrupt/unreadable: preserve original bytes by renaming.
            let ts = now_ms();
            let file_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("data.json");
            let backup = path.with_file_name(format!("{}.corrupt.{}", file_name, ts));
            match fs::rename(path, &backup) {
                Ok(()) => {
                    tracing::error!(
                        "Corrupt data file at {:?}; preserved as {:?}, writing defaults",
                        path,
                        backup
                    );
                    let def = default_state();
                    if let Err(e) = Self::write_to_disk(path, &def) {
                        tracing::error!("Failed to write default data file: {}", e);
                    }
                    return def;
                }
                Err(e) => {
                    tracing::error!(
                        "Corrupt data file at {:?}; failed to move aside ({}), leaving it untouched",
                        path,
                        e
                    );
                    return default_state();
                }
            }
        }

        let def = default_state();
        if let Err(e) = Self::write_to_disk(path, &def) {
            tracing::error!("Failed to write default data file: {}", e);
        }
        def
    }

    fn write_to_disk(path: &Path, data: &serde_json::Value) -> Result<(), std::io::Error> {
        let tmp_path = path.with_extension("json.tmp");
        let content = serde_json::to_string_pretty(data)?;
        let mut file = File::create(&tmp_path)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(tmp_path, path)?;
        Ok(())
    }

    pub async fn save_state(
        &self,
        mut new_data: serde_json::Value,
        action: &str,
        by: &str,
    ) -> std::io::Result<()> {
        if let Some(obj) = new_data.as_object_mut() {
            obj.remove("_rollback");
            obj.remove("_version");
        }

        // Normalize base fields
        if new_data.get("members").is_none() || !new_data["members"].is_object() {
            new_data["members"] = default_state()["members"].clone();
        }
        if new_data.get("baseQueue").is_none() || !new_data["baseQueue"].is_array() {
            if let Some(q) = new_data.get("queue") {
                new_data["baseQueue"] = q.clone();
            } else {
                new_data["baseQueue"] = default_state()["baseQueue"].clone();
            }
        }
        if new_data.get("debts").is_none() || !new_data["debts"].is_array() {
            new_data["debts"] = json!([]);
        }
        if new_data.get("pendingTakeover").is_none() {
            new_data["pendingTakeover"] = serde_json::Value::Null;
        }

        let old = self.inner.read().await;
        let version = now_ms().max(old.version + 1);
        let etag = format!("\"{}\"", version);

        let is_pop_action = matches!(action, "undo" | "admin_restore");
        let skip_journal = matches!(action, "ping" | "reaction" | "undo" | "admin_restore");
        let changed = new_data != old.data;

        // Only clone/build journal when this action actually needs it.
        let mut journal: Vec<serde_json::Value> = if is_pop_action {
            let mut j = old.journal.clone();
            j.pop();
            j
        } else if !skip_journal && changed {
            let mut j = old.journal.clone();
            j.push(json!({
                "at": version,
                "action": action,
                "before": snapshot_before(&old.data),
                "by": by
            }));
            while j.len() > 20 {
                j.remove(0);
            }
            if j.len() > 1 {
                let mut serialized_len = serde_json::to_vec(&j)?.len();
                while j.len() > 1 && serialized_len > 8_000_000 {
                    j.remove(0);
                    serialized_len = serde_json::to_vec(&j)?.len();
                }
            }
            j
        } else {
            old.journal.clone()
        };
        drop(old);

        let json_str = serde_json::to_string(&new_data).unwrap_or_else(|_| "{}".to_string());
        let json_bytes = json_str.as_bytes().to_vec();

        // Persist both together (including hidden _rollback). Failure leaves memory untouched.
        new_data["_rollback"] = serde_json::Value::Array(journal);
        Self::write_to_disk(&self.data_file, &new_data)?;
        let saved_journal = match new_data.as_object_mut().unwrap().remove("_rollback") {
            Some(serde_json::Value::Array(a)) => a,
            _ => Vec::new(),
        };
        if let Some(obj) = new_data.as_object_mut() {
            obj.remove("_version");
        }
        journal = saved_journal;

        {
            let mut state = self.inner.write().await;
            state.journal = journal;
            state.data = new_data;
            state.version = version;
            state.etag = etag;
            state.json_str = json_str;
            state.json_bytes = json_bytes;
        }
        Ok(())
    }

    pub fn is_maintenance(&self) -> bool {
        self.maintenance_file.exists()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "{}-{}-{}",
            prefix,
            std::process::id(),
            now_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_safe_int() {
        assert_eq!(safe_int(None, 0), 0);
        assert_eq!(safe_int(Some(&json!(null)), 5), 5);
        assert_eq!(safe_int(Some(&json!(true)), 0), 0);
        assert_eq!(safe_int(Some(&json!(42)), 0), 42);
        assert_eq!(safe_int(Some(&json!(-10)), 0), 0);
        assert_eq!(safe_int(Some(&json!(3.7)), 0), 3);
        assert_eq!(safe_int(Some(&json!("100")), 0), 100);
        assert_eq!(safe_int(Some(&json!("invalid")), 7), 7);
    }

    #[test]
    fn test_default_state_structure() {
        let def = default_state();
        assert!(def["members"].is_object());
        assert!(def["queue"].is_array());
        assert_eq!(def["queue"].as_array().unwrap().len(), 4);
        assert_eq!(def["currentQueueIndex"], 0);
    }

    #[test]
    fn test_corrupt_data_file_backed_up() {
        let dir = unique_temp_dir("dish-corrupt-test");
        let data_path = dir.join("data.json");
        fs::write(&data_path, "{broken json").unwrap();

        let app = AppStateContainer::new(&dir);
        let _ = app;

        let mut backups: Vec<PathBuf> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.starts_with("data.json.corrupt."))
                    .unwrap_or(false)
            })
            .collect();
        assert_eq!(backups.len(), 1);
        let backup = backups.pop().unwrap();
        assert_eq!(fs::read_to_string(&backup).unwrap(), "{broken json");

        // Fresh valid defaults written at original path
        let content = fs::read_to_string(&data_path).unwrap();
        let val: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert_eq!(val["queue"].as_array().unwrap().len(), 4);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_snapshot_strips_photos() {
        let data = json!({
            "history": [
                {"id": 1, "photo": "data:image/png;base64,AAAA", "note": "a"},
                {"id": 2, "note": "no photo field"}
            ],
            "queue": ["mama"]
        });
        let snap = snapshot_before(&data);
        assert_eq!(snap["history"][0]["photo"], serde_json::Value::Null);
        assert_eq!(snap["history"][0]["note"], "a");
        assert!(!snap["history"][1].as_object().unwrap().contains_key("photo"));
    }

    #[tokio::test]
    async fn test_journal_photos_stripped_and_ping_not_recorded() {
        let dir = unique_temp_dir("dish-journal-test");
        let app = AppStateContainer::new(&dir);

        let mut data = default_state();
        let photo = "data:image/png;base64,iVBORw0KGgo=";
        data["history"] = json!([{ "id": 1, "photo": photo }]);
        let first_ver = app.inner.read().await.version;
        let pre_save = now_ms();
        app.save_state(data.clone(), "wash", "mama").await.unwrap();
        {
            let st = app.inner.read().await;
            assert_eq!(st.journal.len(), 1);
            let entry = &st.journal[0];
            assert_eq!(entry["action"], "wash");
            assert_eq!(entry["by"], "mama");
            let at = entry["at"].as_u64().unwrap();
            assert!(at > first_ver && at >= pre_save);
            // before snapshot is pre-wash state (empty history)
            assert_eq!(entry["before"]["history"], json!([]));
        }

        // second wash: journal snapshot must strip the photo from existing history
        data["history"] = json!([
            { "id": 2, "photo": photo },
            { "id": 1, "photo": photo }
        ]);
        app.save_state(data.clone(), "wash", "mama").await.unwrap();
        {
            let st = app.inner.read().await;
            assert_eq!(st.journal.len(), 2);
            let entry = st.journal.last().unwrap();
            assert_eq!(entry["before"]["history"][0]["photo"], serde_json::Value::Null);
            assert_eq!(entry["before"]["history"][1]["photo"], serde_json::Value::Null);
        }

        // ping must not add a journal entry
        let mut pinged = data.clone();
        pinged["activePing"] = json!({"from": "mama", "to": "mama", "timestamp": 1});
        app.save_state(pinged, "ping", "mama").await.unwrap();
        {
            let st = app.inner.read().await;
            assert_eq!(st.journal.len(), 2);
        }

        // undo pops a journal entry
        app.save_state(data, "undo", "mama").await.unwrap();
        {
            let st = app.inner.read().await;
            assert_eq!(st.journal.len(), 1);
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
