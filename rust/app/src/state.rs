use serde_json::json;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, RwLock};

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
    pub sse_tx: broadcast::Sender<String>,
    pub data_file: PathBuf,
    pub public_dir: PathBuf,
    pub maintenance_file: PathBuf,
}

impl AppStateContainer {
    pub fn new(repo_dir: &Path) -> Self {
        let data_file = repo_dir.join("data.json");
        let public_dir = repo_dir.join("public");
        let maintenance_file = repo_dir.join("maintenance.flag");

        let (sse_tx, _) = broadcast::channel(128);

        let mut initial_data = Self::load_initial_state(&data_file);
        let journal = initial_data.as_object_mut().unwrap().remove("_rollback")
            .and_then(|v| v.as_array().cloned()).unwrap_or_default();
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
            sse_tx,
            data_file,
            public_dir,
            maintenance_file,
        }
    }

    fn load_initial_state(path: &Path) -> serde_json::Value {
        if path.exists() {
            if let Ok(content) = fs::read_to_string(path) {
                if let Ok(mut val) = serde_json::from_str::<serde_json::Value>(&content) {
                    if val.get("queue").is_some() && val.get("members").is_some() {
                        if val.get("baseQueue").is_none() || !val["baseQueue"].is_array() {
                            val["baseQueue"] = val["queue"].clone();
                        }
                        if val.get("debts").is_none() || !val["debts"].is_array() {
                            val["debts"] = json!([]);
                        }
                        if val.get("pendingTakeover").is_none() {
                            val["pendingTakeover"] = serde_json::Value::Null;
                        }
                        return val;
                    }
                }
            }
        }

        let def = default_state();
        let _ = Self::write_to_disk(path, &def);
        def
    }

    fn write_to_disk(path: &Path, data: &serde_json::Value) -> Result<(), std::io::Error> {
        let tmp_path = path.with_extension("json.tmp");
        let content = serde_json::to_string_pretty(data)?;
        let mut file = File::create(&tmp_path)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        fs::rename(tmp_path, path)?;
        Ok(())
    }

    pub async fn save_state(&self, mut new_data: serde_json::Value, action: &str) -> std::io::Result<()> {
        let old = self.inner.read().await;
        let version = now_ms().max(old.version + 1);
        let mut journal = old.journal.clone();
        if action == "admin_restore" {
            journal.pop();
        } else if !matches!(action, "ping" | "reaction") && new_data != old.data {
            journal.push(json!({"at":version,"action":action,"before":old.data}));
            while journal.len() > 20 || (journal.len()>1 && serde_json::to_vec(&journal)?.len()>8_000_000) {
                journal.remove(0);
            }
        }
        drop(old);
        new_data.as_object_mut().unwrap().remove("_rollback");
        let etag = format!("\"{}\"", version);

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

        let json_str = serde_json::to_string(&new_data).unwrap_or_else(|_| "{}".to_string());
        let json_bytes = json_str.as_bytes().to_vec();

        // Persist both together. The journal never enters public JSON or SSE.
        new_data["_rollback"] = serde_json::Value::Array(journal);
        Self::write_to_disk(&self.data_file, &new_data)?;
        let saved = new_data.as_object_mut().unwrap().remove("_rollback").unwrap();
        {
            let mut state = self.inner.write().await;
            state.journal = saved.as_array().unwrap().clone();
            state.data = new_data.clone();
            state.version = version;
            state.etag = etag;
            state.json_str = json_str.clone();
            state.json_bytes = json_bytes;
        }

        // Broadcast to SSE clients
        let _ = self.sse_tx.send(json_str);
        Ok(())
    }

    pub fn is_maintenance(&self) -> bool {
        self.maintenance_file.exists()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
