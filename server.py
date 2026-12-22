#!/usr/bin/env python3
# ========================================================
# ЧИСТАЯ ТАРЕЛКА — Сервер на Python 3 для Raspberry Pi
# Высокопроизводительный сервер с In-Memory кэшированием,
# ETag 304 Not Modified и Gzip сжатием на лету.
# ========================================================

import os
import sys
import re
import json
import socket
import hashlib
import hmac
import copy
import gzip
import time
import threading
import traceback
import mimetypes
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, unquote

PORT = int(os.environ.get("PORT", 8080))
BASE_DIR = os.path.abspath(os.path.dirname(__file__))
PUBLIC_DIR = os.path.abspath(os.path.join(BASE_DIR, "public"))
DATA_FILE = os.path.join(BASE_DIR, "data.json")
MAINTENANCE_FILE = os.path.join(BASE_DIR, "maintenance.flag")

AUTH_SECRET = os.environ.get("DISH_AUTH_SECRET", "family_dish_secret_2026")
try:
    TOKEN_TTL_MS = int(os.environ.get("DISH_TOKEN_TTL_MS", "2592000000"))
except (ValueError, TypeError):
    TOKEN_TTL_MS = 2592000000

MAX_LOGIN_BODY = 16384
MAX_BODY_SIZE = 10 * 1024 * 1024  # 10 MB maximum payload
MAX_PHOTO_BYTES = 4 * 1024 * 1024
PHOTO_RE = re.compile(r"data:image/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}")

ADMIN_ERROR = "Управлять очередью и настройками может только Серёжа (Администратор)"
NON_JOURNAL_ACTIONS = {"ping", "reaction", "undo", "admin_restore"}

def get_local_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"

# Семейные учетные записи (пароли из env с legacy fallback)
ACCOUNTS = {
    "serezha": {
        "username": "serezha",
        "password": os.environ.get("DISH_SEREZHA_PASSWORD", "5252"),
        "name": "Серёжа",
        "role": "admin",
        "avatar": "👦"
    },
    "mama": {
        "username": "mama",
        "password": os.environ.get("DISH_MAMA_PASSWORD", "1111"),
        "name": "Мама",
        "role": "member",
        "avatar": "👩"
    },
    "papa": {
        "username": "papa",
        "password": os.environ.get("DISH_PAPA_PASSWORD", "2222"),
        "name": "Папа",
        "role": "member",
        "avatar": "👨"
    },
    "vasya": {
        "username": "vasya",
        "password": os.environ.get("DISH_VASYA_PASSWORD", "3333"),
        "name": "Вася",
        "role": "member",
        "avatar": "🧒"
    }
}

DEFAULT_STATE = {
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
    "pendingTakeover": None,
    "activeWash": None,
    "activePing": None
}

# --------------------------------------------------------
# In-Memory State & Caching Engine
# --------------------------------------------------------
STATE_LOCK = threading.RLock()
CURRENT_STATE = copy.deepcopy(DEFAULT_STATE)
JOURNAL = []
STATE_VERSION = 1
STATE_ETAG = '"v1"'
STATE_JSON_STR = "{}"
STATE_JSON_BYTES = b"{}"
STATE_GZIP_BYTES = b""

RATE_LOCK = threading.Lock()
LOGIN_ATTEMPTS = {}

STATIC_CACHE = {}
STATIC_CACHE_LOCK = threading.Lock()

class BodyTooLarge(Exception):
    def __init__(self, status=400, message="Слишком большой запрос"):
        super().__init__(message)
        self.status = status
        self.message = message

class ApiError(Exception):
    def __init__(self, status, message, headers=None, payload=None):
        super().__init__(message)
        self.status = status
        self.payload = payload if payload is not None else {"error": message}
        self.headers = headers or {}

def now_ms():
    return int(time.time() * 1000)

def safe_int(val, default=0):
    try:
        if val is None or isinstance(val, bool):
            return default
        return max(0, int(float(val)))
    except (ValueError, TypeError, OverflowError):
        return default

def validate_photo(value):
    if not isinstance(value, str):
        return None
    if len(value) > MAX_PHOTO_BYTES:
        return None
    if PHOTO_RE.fullmatch(value) is None:
        return None
    return value

def generate_token(username):
    acc = ACCOUNTS.get(username)
    if not acc:
        return ""
    expires_at = now_ms() + TOKEN_TTL_MS
    digest_src = f"{username}:{expires_at}:{acc['password']}:{AUTH_SECRET}".encode("utf-8")
    digest = hashlib.sha256(digest_src).hexdigest()
    return f"{username}:{expires_at}:{digest}"

def verify_request_auth(headers, body_dict=None):
    user = headers.get("X-Auth-User", "") or ""
    token = headers.get("X-Auth-Token", "") or ""
    if user:
        user = unquote(user)
    if token:
        token = unquote(token)

    if (not user or not token) and isinstance(body_dict, dict):
        if not user:
            user = body_dict.get("_authUser", "") or ""
        if not token:
            token = body_dict.get("_authToken", "") or ""

    user = str(user or "").strip().lower()
    token = str(token or "").strip()
    if not user or not token:
        return None

    acc = ACCOUNTS.get(user)
    if not acc:
        return None

    parts = token.split(":")
    if len(parts) != 3:
        return None
    t_user, t_exp, t_digest = parts
    if t_user != user:
        return None
    try:
        exp_ms = int(t_exp)
    except (ValueError, TypeError):
        return None
    if exp_ms <= now_ms():
        return None

    digest_src = f"{user}:{t_exp}:{acc['password']}:{AUTH_SECRET}".encode("utf-8")
    expected = hashlib.sha256(digest_src).hexdigest()
    if not hmac.compare_digest(expected, t_digest):
        return None
    return acc

# --------------------------------------------------------
# State Normalization / Journal / Persistence
# --------------------------------------------------------
def normalize_state_dict(raw):
    base = copy.deepcopy(DEFAULT_STATE)
    if not isinstance(raw, dict):
        return base

    members = raw.get("members")
    if isinstance(members, dict) and members:
        base["members"] = copy.deepcopy(members)

    q = raw.get("queue")
    if isinstance(q, list) and all(isinstance(x, str) for x in q):
        base["queue"] = list(q)

    bq = raw.get("baseQueue")
    if isinstance(bq, list) and all(isinstance(x, str) for x in bq) and len(bq) == len(base["queue"]):
        base["baseQueue"] = list(bq)
    else:
        base["baseQueue"] = list(base["queue"])

    idx = safe_int(raw.get("currentQueueIndex"), 0)
    if base["queue"]:
        idx = min(idx, len(base["queue"]) - 1)
    else:
        idx = 0
    base["currentQueueIndex"] = idx

    base["dutyStartedAt"] = safe_int(raw.get("dutyStartedAt"), 0)

    stats_raw = raw.get("stats") if isinstance(raw.get("stats"), dict) else {}
    base["stats"] = {mid: safe_int(stats_raw.get(mid, 0), 0) for mid in base["members"]}

    hist = raw.get("history")
    if isinstance(hist, list):
        base["history"] = [copy.deepcopy(item) for item in hist[:200] if isinstance(item, dict)]
    else:
        base["history"] = []

    debts = raw.get("debts")
    if isinstance(debts, list):
        base["debts"] = [copy.deepcopy(d) for d in debts if isinstance(d, dict)]
    else:
        base["debts"] = []

    pt = raw.get("pendingTakeover")
    base["pendingTakeover"] = copy.deepcopy(pt) if isinstance(pt, dict) else None

    aw = raw.get("activeWash")
    base["activeWash"] = copy.deepcopy(aw) if isinstance(aw, dict) else None

    ap = raw.get("activePing")
    base["activePing"] = copy.deepcopy(ap) if isinstance(ap, dict) else None

    for k, v in raw.items():
        if not isinstance(k, str) or k.startswith("_"):
            continue
        if k not in base:
            base[k] = copy.deepcopy(v)

    return base

def normalize_admin_state(raw):
    base = normalize_state_dict(raw)
    clean_hist = []
    for item in base.get("history", []):
        if not isinstance(item, dict):
            continue
        item = copy.deepcopy(item)
        item["photo"] = validate_photo(item.get("photo"))
        note = item.get("note")
        item["note"] = note.strip()[:500] if isinstance(note, str) else ""
        raw_r = item.get("reactions")
        if isinstance(raw_r, dict):
            item["reactions"] = {k: safe_int(raw_r.get(k, 0), 0) for k in ("love", "clap", "star")}
        else:
            item["reactions"] = {"love": 0, "clap": 0, "star": 0}
        clean_hist.append(item)
    base["history"] = clean_hist[:200]
    return base

def normalize_journal(raw):
    out = []
    if isinstance(raw, list):
        for e in raw:
            if isinstance(e, dict) and isinstance(e.get("before"), dict):
                out.append(copy.deepcopy(e))
    while len(out) > 20:
        out.pop(0)
    while out and len(json.dumps(out, ensure_ascii=False).encode("utf-8")) > 8000000:
        out.pop(0)
    return out

def snapshot_before(state):
    snap = copy.deepcopy(state)
    hist = snap.get("history")
    if isinstance(hist, list):
        for item in hist:
            if isinstance(item, dict) and "photo" in item:
                item["photo"] = None
    return snap

def restore_before(current, before):
    if isinstance(before, dict):
        draft = copy.deepcopy(before)
    else:
        draft = copy.deepcopy(DEFAULT_STATE)
    for k in list(draft.keys()):
        if isinstance(k, str) and k.startswith("_"):
            draft.pop(k, None)
    for k, v in DEFAULT_STATE.items():
        if k not in draft:
            draft[k] = copy.deepcopy(v)

    current_hist = current.get("history") if isinstance(current.get("history"), list) else []
    live_by_id = {}
    for it in current_hist:
        if isinstance(it, dict) and "id" in it:
            try:
                live_by_id[it.get("id")] = it
            except TypeError:
                pass
    draft_hist = draft.get("history")
    if isinstance(draft_hist, list):
        for item in draft_hist:
            if not isinstance(item, dict):
                continue
            try:
                live = live_by_id.get(item.get("id"))
            except TypeError:
                live = None
            if live is not None:
                if "photo" in live:
                    item["photo"] = live.get("photo")
                elif "photo" in item:
                    item["photo"] = None
                if "reactions" in live:
                    item["reactions"] = copy.deepcopy(live.get("reactions"))

    draft["activePing"] = copy.deepcopy(current.get("activePing"))
    return draft

def write_state_atomic(payload_dict):
    s = json.dumps(payload_dict, ensure_ascii=False, indent=2)
    temp_file = DATA_FILE + ".tmp"
    with open(temp_file, "w", encoding="utf-8") as f:
        f.write(s)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp_file, DATA_FILE)

def init_in_memory_state():
    global CURRENT_STATE, JOURNAL, STATE_VERSION, STATE_ETAG, STATE_JSON_STR, STATE_JSON_BYTES, STATE_GZIP_BYTES
    with STATE_LOCK:
        loaded = None
        stored_version = 0
        journal = []
        exists = os.path.exists(DATA_FILE)
        corrupt = False

        if exists:
            try:
                with open(DATA_FILE, "r", encoding="utf-8") as f:
                    raw = json.load(f)
                if isinstance(raw, dict) and "queue" in raw and "members" in raw:
                    loaded = raw
                else:
                    corrupt = True
                    print("[State] Некорректная структура data.json")
            except Exception as e:
                corrupt = True
                print(f"[State] Ошибка чтения {DATA_FILE}: {e}")

        if corrupt:
            backup_path = f"{DATA_FILE}.corrupt.{now_ms()}"
            moved = False
            try:
                os.rename(DATA_FILE, backup_path)
                moved = True
                print(f"[State] Повреждённый data.json сохранён как {backup_path}")
            except Exception as e:
                print(f"[State] Не удалось переименовать повреждённый data.json: {e}")
                moved = False

            loaded = copy.deepcopy(DEFAULT_STATE)
            journal = []
            if moved:
                try:
                    write_state_atomic({**loaded, "_rollback": [], "_version": now_ms()})
                except Exception as e:
                    print(f"[State] Ошибка записи data.json: {e}")
        elif not exists:
            loaded = copy.deepcopy(DEFAULT_STATE)
            journal = []
            try:
                write_state_atomic({**loaded, "_rollback": [], "_version": now_ms()})
            except Exception as e:
                print(f"[State] Ошибка записи data.json: {e}")
        else:
            raw_version = loaded.get("_version")
            if isinstance(raw_version, (int, float)) and not isinstance(raw_version, bool):
                stored_version = max(0, int(raw_version))
            journal_raw = loaded.pop("_rollback", [])
            journal = normalize_journal(journal_raw)
            clean = {k: v for k, v in loaded.items() if not (isinstance(k, str) and k.startswith("_"))}
            loaded = normalize_state_dict(clean)

        CURRENT_STATE = loaded
        JOURNAL = journal
        STATE_VERSION = max(now_ms(), stored_version)
        STATE_ETAG = f'"{STATE_VERSION}"'
        STATE_JSON_STR = json.dumps(CURRENT_STATE, ensure_ascii=False)
        STATE_JSON_BYTES = STATE_JSON_STR.encode("utf-8")
        STATE_GZIP_BYTES = gzip.compress(STATE_JSON_BYTES, compresslevel=6)
        print(f"[State] Состояние в памяти готово (версия {STATE_VERSION}, {len(STATE_JSON_BYTES)} байт)")

def get_or_create_state():
    with STATE_LOCK:
        return copy.deepcopy(CURRENT_STATE)

# --------------------------------------------------------
# Domain helpers
# --------------------------------------------------------
def clamp_index(state):
    q = state.get("queue") if isinstance(state.get("queue"), list) else []
    idx = safe_int(state.get("currentQueueIndex"), 0)
    if q:
        idx = min(idx, len(q) - 1)
    else:
        idx = 0
    return q, idx

def compute_duty(state):
    q, idx = clamp_index(state)
    scheduled = q[idx] if (q and 0 <= idx < len(q)) else None
    pt = state.get("pendingTakeover")
    if isinstance(pt, dict) and pt.get("coveredBy") == scheduled:
        return {
            "scheduledId": scheduled,
            "dutyMemberId": scheduled,
            "isCovering": True,
            "coveringFor": pt.get("skippedBy"),
            "isDebtWorkoff": False,
            "debtId": None,
            "debtIndex": None,
        }
    debts = state.get("debts") if isinstance(state.get("debts"), list) else []
    for i, d in enumerate(debts):
        if isinstance(d, dict) and d.get("toMemberId") == scheduled:
            return {
                "scheduledId": scheduled,
                "dutyMemberId": d.get("fromMemberId"),
                "isCovering": False,
                "coveringFor": None,
                "isDebtWorkoff": True,
                "debtId": d.get("id"),
                "debtIndex": i,
            }
    return {
        "scheduledId": scheduled,
        "dutyMemberId": scheduled,
        "isCovering": False,
        "coveringFor": None,
        "isDebtWorkoff": False,
        "debtId": None,
        "debtIndex": None,
    }

def effective_duty_preview(state):
    if not isinstance(state, dict):
        return None
    q, idx = clamp_index(state)
    scheduled = q[idx] if (q and 0 <= idx < len(q)) else None
    pt = state.get("pendingTakeover")
    covered_by = pt.get("coveredBy") if isinstance(pt, dict) else None
    if covered_by != scheduled:
        debts = state.get("debts") if isinstance(state.get("debts"), list) else []
        for d in debts:
            if isinstance(d, dict) and d.get("toMemberId") == scheduled:
                return d.get("fromMemberId")
    return scheduled

def member_name(state, member_id):
    members = state.get("members") if isinstance(state.get("members"), dict) else {}
    m = members.get(member_id)
    if isinstance(m, dict):
        n = m.get("name")
        if isinstance(n, str) and n:
            return n
    return str(member_id) if member_id is not None else "дежурного"

def generate_history_id(state, now):
    hist = state.get("history") if isinstance(state.get("history"), list) else []
    existing = {item.get("id") for item in hist if isinstance(item, dict)}
    new_id = now
    while new_id in existing:
        new_id += 1
    return new_id

def commit_action(draft, action, journal_mode, by):
    global CURRENT_STATE, JOURNAL, STATE_VERSION, STATE_ETAG, STATE_JSON_STR, STATE_JSON_BYTES, STATE_GZIP_BYTES
    prev = CURRENT_STATE
    new_version = max(now_ms(), STATE_VERSION + 1)
    journal_next = list(JOURNAL)

    if journal_mode == "pop":
        if journal_next:
            journal_next.pop()
    elif journal_mode == "push":
        if draft != prev and action not in NON_JOURNAL_ACTIONS:
            journal_next.append({
                "at": new_version,
                "action": action,
                "before": snapshot_before(prev),
                "by": by,
            })

    while len(journal_next) > 20:
        journal_next.pop(0)
    while journal_next:
        size = len(json.dumps(journal_next, ensure_ascii=False).encode("utf-8"))
        if size <= 8000000:
            break
        journal_next.pop(0)

    disk_payload = dict(draft)
    disk_payload["_rollback"] = journal_next
    disk_payload["_version"] = new_version
    try:
        write_state_atomic(disk_payload)
    except Exception:
        traceback.print_exc()
        raise ApiError(500, "Внутренняя ошибка сервера")

    CURRENT_STATE = draft
    JOURNAL = journal_next
    STATE_VERSION = new_version
    STATE_ETAG = f'"{new_version}"'
    STATE_JSON_STR = json.dumps(draft, ensure_ascii=False)
    STATE_JSON_BYTES = STATE_JSON_STR.encode("utf-8")
    STATE_GZIP_BYTES = gzip.compress(STATE_JSON_BYTES, compresslevel=6)
    return (200, {"success": True, "etag": STATE_ETAG}, None)

def process_state_post(state_data, action, acc):
    auth_user = acc["username"]
    is_admin = (acc["role"] == "admin")

    with STATE_LOCK:
        current = CURRENT_STATE
        now = now_ms()

        if action in ("admin_preview", "admin_restore"):
            if not is_admin:
                raise ApiError(403, ADMIN_ERROR)
            if not JOURNAL:
                raise ApiError(409, "Нет записей для отмены")
            if action == "admin_preview":
                entry = JOURNAL[-1]
                return (200, {
                    "version": STATE_VERSION,
                    "at": entry.get("at"),
                    "action": entry.get("action"),
                    "count": len(JOURNAL),
                    "from": effective_duty_preview(current),
                    "to": effective_duty_preview(entry.get("before", {})),
                }, None)
            v = state_data.get("version")
            if isinstance(v, bool) or not isinstance(v, (int, float)) or int(v) != v or int(v) != STATE_VERSION:
                raise ApiError(409, "Версия устарела")
            entry = JOURNAL[-1]
            draft = restore_before(current, entry.get("before", {}))
            return commit_action(draft, "admin_restore", "pop", auth_user)

        duty = compute_duty(current)
        draft = copy.deepcopy(current)

        if action == "reaction":
            client_hist = state_data.get("history")
            if isinstance(client_hist, list):
                by_id = {}
                for it in client_hist:
                    if isinstance(it, dict) and "id" in it:
                        try:
                            by_id[it.get("id")] = it
                        except TypeError:
                            pass
                hist = draft.get("history")
                if isinstance(hist, list):
                    for item in hist:
                        if isinstance(item, dict) and item.get("id") in by_id:
                            cr = by_id[item.get("id")].get("reactions")
                            if isinstance(cr, dict):
                                er = item.get("reactions") if isinstance(item.get("reactions"), dict) else {}
                                item["reactions"] = {
                                    k: max(safe_int(er.get(k, 0)), safe_int(cr.get(k, 0)))
                                    for k in ("love", "clap", "star")
                                }
            return commit_action(draft, "reaction", "none", auth_user)

        if action == "ping":
            draft["activePing"] = {
                "from": auth_user,
                "to": duty["dutyMemberId"],
                "timestamp": now,
            }
            return commit_action(draft, "ping", "none", auth_user)

        if action == "start_wash":
            if not (is_admin or auth_user == duty["dutyMemberId"]):
                raise ApiError(403, "Включить таймер помывки может только дежурный")
            members = current.get("members") if isinstance(current.get("members"), dict) else {}
            raw_mid = state_data.get("memberId")
            if is_admin and isinstance(raw_mid, str) and raw_mid in members:
                member_id = raw_mid
            else:
                member_id = duty["dutyMemberId"] or auth_user
            draft["activeWash"] = {"memberId": member_id, "startedAt": now}
            return commit_action(draft, "start_wash", "push", auth_user)

        if action == "cancel_wash":
            aw = current.get("activeWash")
            if isinstance(aw, dict):
                if not (is_admin or auth_user == aw.get("memberId")):
                    raise ApiError(403, "Остановить таймер помывки может только дежурный")
            else:
                if not (is_admin or auth_user == duty["dutyMemberId"]):
                    raise ApiError(403, "Остановить таймер помывки может только дежурный")
            draft["activeWash"] = None
            return commit_action(draft, "cancel_wash", "push", auth_user)

        if action in ("wash", "wash_done"):
            if not (is_admin or auth_user == duty["dutyMemberId"]):
                curr_duty_name = member_name(current, duty["scheduledId"])
                raise ApiError(403, f"Сейчас очередь дежурить: {curr_duty_name}. Отметить помывку может только он(а)")

            members = current.get("members") if isinstance(current.get("members"), dict) else {}
            washer = duty["dutyMemberId"] or auth_user
            raw_mid = state_data.get("memberId")
            if is_admin and isinstance(raw_mid, str) and raw_mid in members:
                washer = raw_mid

            client_hist = state_data.get("history")
            first = {}
            if isinstance(client_hist, list) and client_hist and isinstance(client_hist[0], dict):
                first = client_hist[0]

            raw_note = first.get("note")
            note_val = raw_note.strip()[:500] if isinstance(raw_note, str) else ""
            duration_ms = safe_int(first.get("durationMs"), 0)
            photo_val = validate_photo(first.get("photo"))

            is_debt = bool(duty.get("isDebtWorkoff"))
            is_covering = bool(duty.get("isCovering"))

            if not note_val:
                if is_debt:
                    scheduled_name = member_name(current, duty["scheduledId"])
                    note_val = f"Отработка долга: возврат смены за {scheduled_name} 🤝✨"
                elif is_covering:
                    covering_name = member_name(current, duty.get("coveringFor"))
                    note_val = f"Выручка смены: помыто за {covering_name} (долг начислен) 🛡️🧼"

            new_id = generate_history_id(draft, now)
            entry = {
                "id": new_id,
                "memberId": washer,
                "timestamp": now,
                "durationMs": duration_ms,
                "note": note_val,
                "isDebtWorkoff": is_debt,
                "isCovering": is_covering,
                "photo": photo_val,
                "reactions": {"love": 0, "clap": 0, "star": 0},
            }
            if is_debt:
                entry["paidDebtTo"] = duty["scheduledId"] or None

            hist = draft.get("history") if isinstance(draft.get("history"), list) else []
            hist.insert(0, entry)
            if len(hist) > 200:
                del hist[200:]
            draft["history"] = hist

            stats = draft.get("stats") if isinstance(draft.get("stats"), dict) else {}
            stats[washer] = safe_int(stats.get(washer, 0), 0) + 1
            draft["stats"] = stats

            if is_debt:
                debts = draft.get("debts") if isinstance(draft.get("debts"), list) else []
                debt_index = duty.get("debtIndex")
                removed = False
                if isinstance(debt_index, int) and 0 <= debt_index < len(debts):
                    d = debts[debt_index]
                    if isinstance(d, dict) and d.get("toMemberId") == duty["scheduledId"]:
                        debts.pop(debt_index)
                        removed = True
                if not removed:
                    for i, d in enumerate(debts):
                        if isinstance(d, dict) and (d.get("id") == duty.get("debtId") or d.get("toMemberId") == duty["scheduledId"]):
                            debts.pop(i)
                            break
                draft["debts"] = debts
            elif is_covering:
                pt = draft.get("pendingTakeover") if isinstance(draft.get("pendingTakeover"), dict) else {}
                skipped_by = pt.get("skippedBy") or duty.get("coveringFor")
                debts = draft.get("debts") if isinstance(draft.get("debts"), list) else []
                debts.append({
                    "id": now,
                    "fromMemberId": skipped_by,
                    "toMemberId": washer,
                    "createdAt": now,
                })
                draft["debts"] = debts
                draft["pendingTakeover"] = None

            curr_q, curr_idx = clamp_index(current)
            if curr_q:
                if curr_idx >= len(curr_q) - 1:
                    completed_member = curr_q[curr_idx]
                    base_q = draft.get("baseQueue")
                    if isinstance(base_q, list) and len(base_q) == len(curr_q) and base_q:
                        draft["queue"] = list(base_q)
                        base_pos = base_q.index(completed_member) if completed_member in base_q else -1
                        draft["currentQueueIndex"] = (base_pos + 1) % len(base_q) if base_pos >= 0 else 0
                    else:
                        draft["currentQueueIndex"] = 0
                else:
                    draft["currentQueueIndex"] = curr_idx + 1

            draft["activeWash"] = None
            draft["activePing"] = None
            draft["dutyStartedAt"] = now
            return commit_action(draft, action, "push", auth_user)

        if action == "undo":
            if not JOURNAL:
                raise ApiError(400, "Нет записей о помывке для отмены")
            last_entry = JOURNAL[-1]
            entry_by = last_entry.get("by") if isinstance(last_entry, dict) else None
            if not (is_admin or (entry_by is not None and entry_by == auth_user)):
                raise ApiError(403, "Отменить помывку может только тот, кто помыл, или Серёжа (Администратор)")
            draft = restore_before(current, last_entry.get("before", {}))
            return commit_action(draft, "undo", "pop", auth_user)

        if action == "skip":
            if not (is_admin or auth_user == duty["dutyMemberId"]):
                raise ApiError(403, "Пропустить или передать очередь может только текущий дежурный или Серёжа (Администратор)")
            if duty.get("isDebtWorkoff"):
                raise ApiError(400, "Нельзя пропустить отработку долга")

            curr_q, curr_idx = clamp_index(current)
            scheduled = duty["scheduledId"]
            if curr_q:
                base_q = current.get("baseQueue")
                if (curr_idx >= len(curr_q) - 1 and isinstance(base_q, list)
                        and len(base_q) == len(curr_q) and len(base_q) > 0):
                    draft["queue"] = list(base_q)
                    base_pos = base_q.index(scheduled) if scheduled in base_q else -1
                    next_idx = (base_pos + 1) % len(base_q) if base_pos >= 0 else 0
                    next_member = base_q[next_idx]
                else:
                    next_idx = (curr_idx + 1) % len(curr_q)
                    next_member = curr_q[next_idx]
            else:
                next_idx = 0
                next_member = None

            draft["pendingTakeover"] = {
                "skippedBy": scheduled,
                "coveredBy": next_member,
                "timestamp": now,
            }
            next_name = member_name(current, next_member)
            skipped_name = member_name(current, scheduled)
            hist = draft.get("history") if isinstance(draft.get("history"), list) else []
            new_id = generate_history_id(draft, now)
            hist.insert(0, {
                "id": new_id,
                "memberId": scheduled,
                "timestamp": now,
                "isSkip": True,
                "debtOwedTo": next_member,
                "note": f"⏩ Пропуск смены: {next_name} выручает {skipped_name} (будет записан долг) ⚠️",
            })
            if len(hist) > 200:
                del hist[200:]
            draft["history"] = hist
            draft["currentQueueIndex"] = next_idx
            draft["dutyStartedAt"] = now
            return commit_action(draft, "skip", "push", auth_user)

        if action == "swap":
            if not (is_admin or auth_user == duty["dutyMemberId"]):
                raise ApiError(403, "Пропустить или передать очередь может только текущий дежурный или Серёжа (Администратор)")
            curr_q, curr_idx = clamp_index(current)
            members = current.get("members") if isinstance(current.get("members"), dict) else {}
            client_q = state_data.get("queue")
            valid = (isinstance(client_q, list) and len(client_q) == len(curr_q)
                     and all(isinstance(x, str) and x in members for x in client_q)
                     and sorted(client_q) == sorted(curr_q))
            if valid:
                diffs = [i for i in range(len(curr_q)) if client_q[i] != curr_q[i]]
                if len(diffs) != 2 or curr_idx not in diffs:
                    valid = False
                else:
                    i, j = diffs
                    if not (client_q[i] == curr_q[j] and client_q[j] == curr_q[i]):
                        valid = False
            if not valid:
                raise ApiError(400, "Некорректный обмен: можно поменять только текущего дежурного")
            base_q = draft.get("baseQueue")
            if not (isinstance(base_q, list) and len(base_q) == len(curr_q)):
                draft["baseQueue"] = list(curr_q)
            draft["queue"] = list(client_q)
            draft["dutyStartedAt"] = now
            return commit_action(draft, "swap", "push", auth_user)

        if action == "reorder":
            if not is_admin:
                raise ApiError(403, ADMIN_ERROR)
            curr_q, _ = clamp_index(current)
            client_q = state_data.get("queue")
            if not (isinstance(client_q, list) and len(client_q) == len(curr_q)
                    and all(isinstance(x, str) for x in client_q)
                    and sorted(client_q) == sorted(curr_q)):
                raise ApiError(400, "Некорректная очередь")
            draft["baseQueue"] = list(client_q)
            draft["queue"] = list(client_q)
            draft["currentQueueIndex"] = 0
            draft["dutyStartedAt"] = now
            return commit_action(draft, "reorder", "push", auth_user)

        if action == "reset":
            if not is_admin:
                raise ApiError(403, ADMIN_ERROR)
            draft = copy.deepcopy(DEFAULT_STATE)
            return commit_action(draft, "reset", "push", auth_user)

        # Unknown action -> admin full state update, others forbidden
        if not is_admin:
            raise ApiError(403, ADMIN_ERROR)

        clean = {k: v for k, v in state_data.items() if not (isinstance(k, str) and k.startswith("_"))}
        draft = normalize_admin_state(clean)
        action_name = action if action else "update"
        return commit_action(draft, action_name, "push", auth_user)

# --------------------------------------------------------
# Высокоскоростной кэш статических файлов (RAM)
# Раздача строго из public/ с защитой от Path Traversal
# --------------------------------------------------------
ALLOWED_EXTENSIONS = {
    ".html", ".css", ".js", ".json", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".ico"
}
FORBIDDEN_FILES = {
    "server.py", "server.js", "data.json", "Dockerfile", "docker-compose.yml"
}

def get_static_file_response(rel_path, accept_gzip=False):
    clean_path = unquote(rel_path.split("?")[0].split("#")[0]).lstrip("/")
    if not clean_path or clean_path == "/":
        clean_path = "index.html"

    # Строгая защита от Path Traversal через os.path.commonpath
    abs_path = os.path.abspath(os.path.join(PUBLIC_DIR, clean_path))
    try:
        if os.path.commonpath([PUBLIC_DIR, abs_path]) != PUBLIC_DIR:
            return None
    except ValueError:
        return None

    if not os.path.isfile(abs_path):
        return None

    ext = os.path.splitext(abs_path)[1].lower()
    filename = os.path.basename(abs_path)

    # Белый список расширений и защита исходников
    if ext not in ALLOWED_EXTENSIONS or filename.startswith("."):
        return None
    if ext == ".json" and filename != "manifest.json":
        return None
    if filename in FORBIDDEN_FILES or ext in {".py", ".sh", ".env", ".tmp", ".bak"}:
        return None

    try:
        stat = os.stat(abs_path)
    except OSError:
        return None

    mtime = stat.st_mtime
    size = stat.st_size
    etag = f'"{int(mtime)}-{size}"'

    with STATIC_CACHE_LOCK:
        cached = STATIC_CACHE.get(abs_path)
        if not cached or cached["mtime"] != mtime:
            mime_type, _ = mimetypes.guess_type(abs_path)
            if not mime_type:
                mime_type = "application/octet-stream"
            if clean_path.endswith(".js"):
                mime_type = "application/javascript; charset=utf-8"
            elif clean_path.endswith(".css"):
                mime_type = "text/css; charset=utf-8"
            elif clean_path.endswith(".html"):
                mime_type = "text/html; charset=utf-8"
            elif clean_path.endswith(".json") or clean_path.endswith(".webmanifest"):
                mime_type = "application/json; charset=utf-8"
            elif clean_path.endswith(".svg"):
                mime_type = "image/svg+xml"

            try:
                with open(abs_path, "rb") as f:
                    raw_bytes = f.read()
            except OSError:
                return None

            gzip_bytes = None
            if len(raw_bytes) > 180 and any(clean_path.endswith(e) for e in [".html", ".js", ".css", ".svg", ".json"]):
                gzip_bytes = gzip.compress(raw_bytes, compresslevel=6)

            cached = {
                "mtime": mtime,
                "etag": etag,
                "mime": mime_type,
                "raw": raw_bytes,
                "gzip": gzip_bytes
            }
            STATIC_CACHE[abs_path] = cached

    is_sw = (clean_path == "sw.js")
    cache_control = "no-cache, must-revalidate" if is_sw else "public, max-age=600, must-revalidate"
    use_gzip = accept_gzip and (cached["gzip"] is not None) and (len(cached["gzip"]) < len(cached["raw"]))
    payload = cached["gzip"] if use_gzip else cached["raw"]

    return {
        "status": 200,
        "etag": cached["etag"],
        "mime": cached["mime"],
        "payload": payload,
        "is_gzip": use_gzip,
        "cache_control": cache_control
    }

# --------------------------------------------------------
# HTTP Обработчик запросов
# --------------------------------------------------------
class DishDutyHandler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=PUBLIC_DIR, **kwargs)

    def log_message(self, format, *args):
        # Отключаем спам в консоль
        pass

    def _send_json(self, status, obj, extra_headers=None, head_only=False):
        payload = obj if isinstance(obj, bytes) else json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        if not head_only:
            self.wfile.write(payload)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Allow", "GET, HEAD, POST, OPTIONS")
        self.end_headers()

    def do_HEAD(self):
        self.handle_get(head_only=True)

    def do_GET(self):
        self.handle_get(head_only=False)

    def handle_get(self, head_only=False):
        parsed = urlparse(self.path)

        # 0. Maintenance Mode
        if os.path.exists(MAINTENANCE_FILE):
            if parsed.path.startswith("/api/"):
                payload = json.dumps({"maintenance": True, "error": "Ведутся технические работы. Сервер временно недоступен."}).encode("utf-8")
                self.send_response(503)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                if not head_only:
                    self.wfile.write(payload)
                return
            if parsed.path in ["/", "/index.html", "/maintenance.html"]:
                m_path = os.path.join(PUBLIC_DIR, "maintenance.html")
                if os.path.exists(m_path):
                    with open(m_path, "rb") as mf:
                        content = mf.read()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Content-Length", str(len(content)))
                    self.end_headers()
                    if not head_only:
                        self.wfile.write(content)
                    return

        # 1. API: Состояние (требует авторизацию; In-Memory + ETag 304 + Gzip)
        if parsed.path == "/api/state":
            acc = verify_request_auth(self.headers, None)
            if not acc:
                self._send_json(401, {"error": "Требуется авторизация. Пожалуйста, войдите в аккаунт"}, head_only=head_only)
                return

            with STATE_LOCK:
                current_etag = STATE_ETAG
                raw_payload = STATE_JSON_BYTES
                gzip_payload = STATE_GZIP_BYTES

            req_etag = self.headers.get("If-None-Match", "").strip()
            if req_etag and req_etag == current_etag:
                self.send_response(304)
                self.send_header("ETag", current_etag)
                self.send_header("Cache-Control", "no-cache, must-revalidate")
                self.end_headers()
                return

            accept_gzip = "gzip" in self.headers.get("Accept-Encoding", "")
            use_gzip = accept_gzip and bool(gzip_payload) and (len(gzip_payload) < len(raw_payload))
            payload = gzip_payload if use_gzip else raw_payload

            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("ETag", current_etag)
            self.send_header("Cache-Control", "no-cache, must-revalidate")
            if use_gzip:
                self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            if not head_only:
                self.wfile.write(payload)
            return

        # 2. API: Легковесный опрос версии (30 байт)
        if parsed.path == "/api/version":
            with STATE_LOCK:
                ver_bytes = json.dumps({"version": STATE_VERSION, "etag": STATE_ETAG}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-cache, must-revalidate")
            self.send_header("Content-Length", str(len(ver_bytes)))
            self.end_headers()
            if not head_only:
                self.wfile.write(ver_bytes)
            return

        # 3. Статические файлы (Gzip + ETag 304 + In-Memory RAM Cache)
        accept_gzip = "gzip" in self.headers.get("Accept-Encoding", "")
        file_resp = get_static_file_response(parsed.path, accept_gzip)
        if file_resp:
            req_etag = self.headers.get("If-None-Match", "").strip()
            if req_etag and req_etag == file_resp["etag"]:
                self.send_response(304)
                self.send_header("ETag", file_resp["etag"])
                self.send_header("Cache-Control", file_resp["cache_control"])
                self.end_headers()
                return

            self.send_response(200)
            self.send_header("Content-Type", file_resp["mime"])
            self.send_header("ETag", file_resp["etag"])
            self.send_header("Cache-Control", file_resp["cache_control"])
            if file_resp["is_gzip"]:
                self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(file_resp["payload"])))
            self.end_headers()
            if not head_only:
                self.wfile.write(file_resp["payload"])
            return

        # 404
        self.send_response(404)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.end_headers()
        if not head_only:
            self.wfile.write(b"404 Not Found")

    MAX_BODY_SIZE = MAX_BODY_SIZE

    def read_body(self, max_size=None, too_large_status=400, too_large_error="Слишком большой запрос"):
        if max_size is None:
            max_size = self.MAX_BODY_SIZE
        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
        except (ValueError, TypeError):
            length = 0
        if length <= 0:
            return ""
        if length > max_size:
            raise BodyTooLarge(too_large_status, too_large_error)
        body_bytes = bytearray()
        remaining = length
        while remaining > 0:
            chunk = self.rfile.read(min(remaining, 65536))
            if not chunk:
                break
            body_bytes.extend(chunk)
            remaining -= len(chunk)
            if len(body_bytes) > max_size:
                raise BodyTooLarge(too_large_status, too_large_error)
        return body_bytes.decode("utf-8", errors="replace")

    def do_POST(self):
        parsed = urlparse(self.path)

        if os.path.exists(MAINTENANCE_FILE):
            payload = json.dumps({"maintenance": True, "error": "Ведутся технические работы."}).encode("utf-8")
            self.send_response(503)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        if parsed.path == "/api/login":
            self.handle_login_post()
            return

        if parsed.path == "/api/state":
            self.handle_state_post(False)
            return

        if parsed.path == "/api/admin/undo":
            self.handle_state_post(True)
            return

        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def handle_login_post(self):
        try:
            try:
                raw_body = self.read_body(MAX_LOGIN_BODY, 413, "Слишком большой запрос")
            except BodyTooLarge as e:
                self.close_connection = True
                self._send_json(e.status, {"error": e.message}, {"Connection": "close"})
                return

            try:
                creds = json.loads(raw_body)
            except Exception as e:
                print(f"[Login] Некорректный JSON: {e}")
                self._send_json(400, {"error": "Некорректный JSON"})
                return
            if not isinstance(creds, dict):
                self._send_json(400, {"error": "Некорректный JSON"})
                return

            user = str(creds.get("username") or "").strip().lower()
            password = str(creds.get("password") or "").strip()
            client_ip = self.client_address[0] if self.client_address else ""
            key = (client_ip, user)
            now_s = time.time()

            rate_limited = False
            with RATE_LOCK:
                attempts = [t for t in LOGIN_ATTEMPTS.get(key, []) if t > now_s - 60]
                LOGIN_ATTEMPTS[key] = attempts
                if len(attempts) >= 5:
                    rate_limited = True
            if rate_limited:
                self._send_json(429, {"error": "Слишком много попыток входа. Попробуйте позже."}, {"Retry-After": "60"})
                return

            acc = ACCOUNTS.get(user)
            if acc and acc["password"] == password:
                with RATE_LOCK:
                    LOGIN_ATTEMPTS.pop(key, None)
                token = generate_token(user)
                self._send_json(200, {
                    "success": True,
                    "user": {
                        "username": acc["username"],
                        "name": acc["name"],
                        "role": acc["role"],
                        "avatar": acc["avatar"],
                    },
                    "token": token,
                })
                return

            with RATE_LOCK:
                attempts = [t for t in LOGIN_ATTEMPTS.get(key, []) if t > time.time() - 60]
                attempts.append(time.time())
                LOGIN_ATTEMPTS[key] = attempts
            self._send_json(401, {"error": "Неверный пароль. Попробуйте ещё раз"})
        except Exception:
            traceback.print_exc()
            try:
                self._send_json(500, {"error": "Внутренняя ошибка сервера"})
            except Exception:
                pass

    def handle_state_post(self, is_admin_undo=False):
        try:
            try:
                raw_body = self.read_body(MAX_BODY_SIZE, 400, "Слишком большой запрос")
            except BodyTooLarge as e:
                self.close_connection = True
                self._send_json(e.status, {"error": e.message}, {"Connection": "close"})
                return

            try:
                state_data = json.loads(raw_body)
            except Exception as e:
                print(f"[State] Некорректный JSON: {e}")
                self._send_json(400, {"error": "Некорректный JSON"})
                return
            if not isinstance(state_data, dict):
                self._send_json(400, {"error": "Некорректный JSON"})
                return

            acc = verify_request_auth(self.headers, state_data)
            if not acc:
                self._send_json(401, {"error": "Требуется авторизация. Пожалуйста, войдите в аккаунт"})
                return

            raw_action = state_data.get("_action")
            action = raw_action if isinstance(raw_action, str) else ""

            if is_admin_undo and action not in ("admin_preview", "admin_restore"):
                self._send_json(400, {"error": "Неизвестное действие"})
                return

            try:
                status, payload, extra_headers = process_state_post(state_data, action, acc)
            except ApiError as e:
                self._send_json(e.status, e.payload, e.headers)
                return

            self._send_json(status, payload, extra_headers)
        except Exception:
            traceback.print_exc()
            try:
                self._send_json(500, {"error": "Внутренняя ошибка сервера"})
            except Exception:
                pass

def run():
    init_in_memory_state()
    server_address = ("0.0.0.0", PORT)
    httpd = ThreadingHTTPServer(server_address, DishDutyHandler)
    httpd.daemon_threads = True

    local_ip = get_local_ip()
    print("\n======================================================")
    print("🍽️   ЧИСТАЯ ТАРЕЛКА — Сервер на Python 3 для Raspberry Pi")
    print("⚡  Ultra-Fast: In-Memory + ETag 304 + HTTP/1.1 + Gzip")
    print("======================================================")
    print(f"📱  Доступно по адресу: http://{local_ip}:{PORT}")
    print(f"💻  Локальный адрес:   http://localhost:{PORT}")
    print(f"💾  База данных: {DATA_FILE}")
    print("======================================================\n")

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nОстановка сервера...")
        httpd.server_close()

if __name__ == "__main__":
    run()
