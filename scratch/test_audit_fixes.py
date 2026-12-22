#!/usr/bin/env python3
"""Integration regression suite for the 20-finding audit fixes.

Runs against Node, Python and (when DISH_RUST_BIN / built binary is available)
Rust backends. Every server runs in its own temporary directory, so the repo
root never gets a data.json.

Usage:
    python3 scratch/test_audit_fixes.py node python
    DISH_RUST_BIN=/path/to/dish-tracker-server python3 scratch/test_audit_fixes.py rust

Set DISH_BACKENDS=node,python,rust or pass backend names as args.
"""
import email.message
import glob
import hashlib
import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[1]


def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def request(url, method="GET", data=None, headers=None, timeout=5):
    hdrs = dict(headers or {})
    body = None
    if data is not None:
        if isinstance(data, (dict, list)):
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        elif isinstance(data, str):
            body = data.encode("utf-8")
        else:
            body = data
    req = urllib.request.Request(url, data=body, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.headers, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read()


def jbody(raw):
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception:
        return None


def hget(headers, name):
    if isinstance(headers, email.message.Message):
        return headers.get(name)
    for k, v in (headers or {}).items():
        if k.lower() == name.lower():
            return v
    return None


def rust_bin():
    env_bin = os.environ.get("DISH_RUST_BIN")
    if env_bin and pathlib.Path(env_bin).exists():
        return pathlib.Path(env_bin)
    for rel in ("rust/app/target/release/dish-tracker-server",
                "rust/app/target/debug/dish-tracker-server"):
        p = ROOT / rel
        if p.exists():
            return p
    return None


class Backend:
    name = "base"

    def __init__(self, workspace=None, env_extra=None):
        self.owns_workspace = workspace is None
        self.tmp = pathlib.Path(workspace) if workspace else self.make_workspace()
        self.port = find_free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.env_extra = dict(env_extra or {})
        self.proc = None

    def make_workspace(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix=f"dish-audit-{self.name}-"))
        shutil.copytree(ROOT / "public", tmp / "public")
        return tmp

    def command(self):
        raise NotImplementedError

    def start(self):
        env = os.environ.copy()
        env.update(self.env_extra)
        env["PORT"] = str(self.port)
        if self.name == "rust":
            env["REPO_DIR"] = str(self.tmp)
        self.proc = subprocess.Popen(
            self.command(), cwd=str(self.tmp), env=env,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        for _ in range(120):
            if self.proc.poll() is not None:
                raise RuntimeError(f"{self.name}: server exited early ({self.proc.returncode})")
            try:
                st, _, _ = request(self.base + "/api/version", timeout=0.5)
                if st == 200:
                    return self
            except Exception:
                pass
            time.sleep(0.05)
        raise RuntimeError(f"{self.name}: server did not start on {self.base}")

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=3)
        self.proc = None

    def cleanup(self):
        self.stop()
        if self.owns_workspace:
            shutil.rmtree(self.tmp, ignore_errors=True)

    def login(self, user, password=None):
        passwords = {"serezha": "5252", "mama": "1111", "papa": "2222", "vasya": "3333"}
        pw = password or self.env_extra.get(f"DISH_{user.upper()}_PASSWORD") or passwords[user]
        st, _, body = request(self.base + "/api/login", "POST",
                              {"username": user, "password": pw})
        if st != 200:
            raise AssertionError(f"{self.name}: login {user} failed {st}: {body[:200]!r}")
        return jbody(body)["token"]

    def auth_headers(self, user, token):
        return {"X-Auth-User": urllib.parse.quote(user),
                "X-Auth-Token": urllib.parse.quote(token)}


class NodeBackend(Backend):
    name = "node"

    def make_workspace(self):
        tmp = super().make_workspace()
        shutil.copy(ROOT / "server.js", tmp / "server.js")
        return tmp

    def command(self):
        return ["node", "server.js"]


class PythonBackend(Backend):
    name = "python"

    def make_workspace(self):
        tmp = super().make_workspace()
        shutil.copy(ROOT / "server.py", tmp / "server.py")
        return tmp

    def command(self):
        return [sys.executable, "server.py"]


class RustBackend(Backend):
    name = "rust"

    def make_workspace(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="dish-audit-rust-"))
        (tmp / "public").mkdir()
        (tmp / "public" / "index.html").write_text("ok", encoding="utf-8")
        return tmp

    def command(self):
        b = rust_bin()
        if not b:
            raise RuntimeError("Rust binary not built; set DISH_RUST_BIN")
        return [str(b)]


BACKENDS = {"node": NodeBackend, "python": PythonBackend, "rust": RustBackend}


def run_suite(backend_cls):
    name = backend_cls.name
    print(f"\n=== [{name}] audit fixes integration suite ===")
    b = backend_cls().start()
    try:
        tokens = {u: b.login(u) for u in ("serezha", "mama", "papa", "vasya")}
        tok = tokens

        def get_state(user="serezha"):
            st, _, body = request(b.base + "/api/state", headers=b.auth_headers(user, tok[user]))
            assert st == 200, f"{name}: GET state -> {st}"
            data = jbody(body)
            assert "_rollback" not in data, f"{name}: _rollback leaked"
            return data

        def post(payload, user="serezha"):
            st, hdrs, body = request(b.base + "/api/state", "POST", payload,
                                     headers=b.auth_headers(user, tok[user]))
            return st, hdrs, body

        def admin(path, payload, user="serezha"):
            return request(b.base + path, "POST", payload,
                           headers=b.auth_headers(user, tok[user]))

        def assert_state_ok(resp, expected=200, msg=""):
            st, _, body = resp
            assert st == expected, f"{name}: {msg} expected {expected}, got {st}: {body[:300]!r}"
            return jbody(body)

        # --- auth / endpoints / limits ---
        st, _, _ = request(b.base + "/api/state")
        assert st == 401, f"{name}: GET state without auth must be 401, got {st}"
        st, _, _ = request(b.base + "/api/state", "HEAD")
        assert st == 401, f"{name}: HEAD state without auth must be 401, got {st}"
        st, hdrs, _ = request(b.base + "/api/state", "HEAD", headers=b.auth_headers("serezha", tok["serezha"]))
        assert st == 200 and hget(hdrs, "ETag"), f"{name}: HEAD auth state -> {st}"
        st, hdrs, _ = request(b.base + "/api/state", headers=b.auth_headers("serezha", tok["serezha"]))
        assert hget(hdrs, "Access-Control-Allow-Origin") != "*", f"{name}: wildcard CORS still present"

        st, _, _ = request(b.base + "/api/events", headers=b.auth_headers("serezha", tok["serezha"]))
        assert st == 404, f"{name}: /api/events should be removed (404), got {st}"

        # login body limit
        huge = json.dumps({"username": "mama", "password": "1111", "pad": "x" * 20000}).encode()
        st, _, _ = request(b.base + "/api/login", "POST", huge,
                           headers={"Content-Type": "application/json"})
        assert st == 413, f"{name}: oversized login body must be 413, got {st}"
        # still alive
        assert b.login("mama")

        # malformed JSON is generic
        for path, hdrs in (("/api/login", {"Content-Type": "application/json"}),
                           ("/api/state", dict(b.auth_headers("serezha", tok["serezha"]), **{"Content-Type": "application/json"}))):
            st, _, body = request(b.base + path, "POST", "{broken", headers=hdrs)
            assert st == 400, f"{name}: malformed JSON {path} -> {st}"
            txt = body.decode("utf-8", "replace")
            assert "Некорректный JSON" in txt, f"{name}: malformed JSON error not generic: {txt!r}"
            for leak in ("Expecting", "JSONDecodeError", "line ", "column", "EOF"):
                assert leak not in txt, f"{name}: leaked parse details in {txt!r}"

        # password-only auth rejected
        st, _, _ = request(b.base + "/api/state", "POST", {"_action": "ping"},
                           headers={"X-Auth-User": "mama", "X-Auth-Password": "1111"})
        assert st == 401, f"{name}: X-Auth-Password must not authenticate, got {st}"
        st, _, _ = request(b.base + "/api/state", "POST",
                           {"_action": "ping", "_authUser": "mama", "_authPass": "1111"})
        assert st == 401, f"{name}: _authPass must not authenticate, got {st}"

        # old deterministic token rejected, new token format differs
        old_tok = hashlib.sha256(b"mama:1111:family_dish_secret_2026").hexdigest()
        assert tok["mama"] != old_tok, f"{name}: token still old deterministic hash"
        st, _, _ = request(b.base + "/api/state",
                           headers={"X-Auth-User": "mama", "X-Auth-Token": old_tok})
        assert st == 401, f"{name}: old token must be rejected, got {st}"
        parts = tok["mama"].split(":")
        assert len(parts) == 3 and parts[0] == "mama" and int(parts[1]) > int(time.time() * 1000), \
            f"{name}: new token format unexpected: {tok['mama']!r}"

        # login rate limit (unknown user, separate key from real users)
        statuses = []
        for _ in range(6):
            st, hdrs, body = request(b.base + "/api/login", "POST",
                                     {"username": "ratelimit_probe", "password": "x"})
            statuses.append(st)
            if st == 429:
                assert hget(hdrs, "Retry-After") == "60", f"{name}: Retry-After missing"
                assert "Слишком много попыток" in body.decode("utf-8")
                break
        assert statuses == [401, 401, 401, 401, 401, 429], f"{name}: login rate limit statuses {statuses}"
        assert b.login("mama"), f"{name}: valid login broken after rate limit"

        # empty journal -> admin_preview 409 at fresh start
        st, _, _ = admin("/api/admin/undo", {"_action": "admin_preview"})
        assert st == 409, f"{name}: fresh admin_preview must be 409, got {st}"
        st, _, _ = admin("/api/state", {"_action": "admin_preview"}, user="mama")
        assert st == 403, f"{name}: non-admin preview must be 403, got {st}"

        # --- wash: server-owned fields, XSS photo, stats tamper ---
        before_wash = get_state()
        duty = before_wash["queue"][before_wash["currentQueueIndex"]]
        start_ms = int(time.time() * 1000)
        evil_payload = {
            "_action": "wash",
            "queue": ["vasya"],
            "baseQueue": ["vasya"],
            "stats": {"mama": 9999},
            "debts": [{"id": "evil", "fromMemberId": "papa", "toMemberId": "mama"}],
            "pendingTakeover": {"skippedBy": "papa", "coveredBy": "vasya"},
            "history": [{
                "id": "evil-id",
                "memberId": "papa",
                "timestamp": 1,
                "durationMs": 1234,
                "note": "  Clean test  ",
                "photo": 'data:image/png;base64,AAA" onerror="alert(1)',
                "reactions": {"love": 5, "clap": 5, "star": 5},
            }],
        }
        assert_state_ok(post(evil_payload, duty), 200, "wash malicious payload")
        after_wash = get_state()
        top = after_wash["history"][0]
        assert top["id"] != "evil-id" and isinstance(top["id"], int), f"{name}: client history id accepted: {top['id']!r}"
        assert top["timestamp"] >= start_ms, f"{name}: client timestamp accepted: {top['timestamp']}"
        assert top["memberId"] == duty, f"{name}: client memberId accepted: {top['memberId']}"
        assert top["note"] == "Clean test" and top["durationMs"] == 1234, f"{name}: wash fields wrong {top}"
        assert top["photo"] is None, f"{name}: malicious photo accepted: {top['photo']!r}"
        assert top["reactions"] == {"love": 0, "clap": 0, "star": 0}, f"{name}: client reactions accepted {top['reactions']}"
        assert not top.get("isDebtWorkoff") and not top.get("isCovering"), f"{name}: client flags accepted"
        assert after_wash["stats"][duty] == before_wash["stats"][duty] + 1, f"{name}: stats not incremented"
        for u in ("mama", "papa", "serezha", "vasya"):
            if u != duty:
                assert after_wash["stats"][u] == before_wash["stats"][u], f"{name}: stats tampered for {u}"
        assert len(after_wash["queue"]) == 4 and after_wash["queue"] != ["vasya"], f"{name}: queue tampered"
        assert after_wash["debts"] == [], f"{name}: debts tampered {after_wash['debts']}"
        assert after_wash["pendingTakeover"] is None, f"{name}: pendingTakeover tampered"

        # valid photo kept; svg rejected
        valid_photo = "data:image/png;base64,iVBORw0KGgo="
        assert_state_ok(post({"_action": "wash", "history": [{"note": "photo ok", "photo": valid_photo}]}), 200, "valid photo wash")
        assert get_state()["history"][0]["photo"] == valid_photo, f"{name}: valid photo not preserved"
        assert_state_ok(post({"_action": "wash", "history": [{"note": "svg", "photo": "data:image/svg+xml;base64,PHN2Zz4="}]}), 200, "svg photo wash")
        assert get_state()["history"][0]["photo"] is None, f"{name}: svg photo accepted"

        # --- undo wash via journal ---
        baseline = get_state()
        assert_state_ok(post({"_action": "wash", "history": [{"note": "undo me"}]}), 200, "wash for undo")
        assert get_state()["history"][0]["note"] == "undo me"
        assert_state_ok(post({"_action": "undo"}), 200, "undo wash")
        assert get_state() == baseline, f"{name}: undo wash did not restore prior state"

        # non-admin wash / undo permissions
        assert_state_ok(post({"_action": "reset"}), 200, "reset")
        assert_state_ok(post({"_action": "reorder", "queue": ["mama", "papa", "vasya", "serezha"]}), 200, "reorder mama first")
        pre_wash = get_state()
        assert_state_ok(post({"_action": "wash", "history": [{"note": "mama wash"}]}, "mama"), 200, "mama wash")
        st, _, _ = post({"_action": "undo"}, "papa")
        assert st == 403, f"{name}: non-washer undo must be 403, got {st}"
        assert_state_ok(post({"_action": "undo"}, "mama"), 200, "mama undo")
        assert get_state() == pre_wash, f"{name}: non-admin undo did not restore state"

        # --- skip: history + server takeover + last-slot baseQueue reset + undo ---
        assert_state_ok(post({"_action": "reset"}), 200, "reset skip setup")
        assert_state_ok(post({"_action": "reorder", "queue": ["serezha", "mama", "vasya", "papa"]}), 200, "reorder")
        assert_state_ok(post({"_action": "swap", "queue": ["papa", "mama", "vasya", "serezha"]}), 200, "swap current with last")
        for i in range(3):
            assert_state_ok(post({"_action": "wash", "history": [{"note": f"prep {i}"}]}), 200, f"prep wash {i}")
        pre_skip = get_state()
        assert pre_skip["queue"] == ["papa", "mama", "vasya", "serezha"], f"{name}: prep queue wrong {pre_skip['queue']}"
        assert pre_skip["currentQueueIndex"] == 3, f"{name}: prep idx wrong {pre_skip['currentQueueIndex']}"
        skip_payload = {
            "_action": "skip",
            "queue": ["papa", "mama", "vasya", "serezha"],
            "debts": [{"id": "evil", "fromMemberId": "mama", "toMemberId": "papa"}],
            "pendingTakeover": {"skippedBy": "papa", "coveredBy": "vasya"},
        }
        assert_state_ok(post(skip_payload), 200, "skip last slot")
        post_skip = get_state()
        assert post_skip["queue"] == ["serezha", "mama", "vasya", "papa"], f"{name}: skip did not reset queue from base: {post_skip['queue']}"
        assert post_skip["currentQueueIndex"] == 1, f"{name}: skip next index wrong {post_skip['currentQueueIndex']}"
        pt = post_skip["pendingTakeover"]
        assert pt and pt["skippedBy"] == "serezha" and pt["coveredBy"] == "mama", f"{name}: pendingTakeover wrong {pt}"
        skip_item = post_skip["history"][0]
        assert skip_item.get("isSkip") is True and skip_item["memberId"] == "serezha" and skip_item["debtOwedTo"] == "mama", \
            f"{name}: skip history missing/wrong {skip_item}"
        assert isinstance(skip_item["id"], int) and skip_item["id"] != pre_skip["history"][0]["id"], f"{name}: skip id not server generated"
        assert "Пропуск смены" in skip_item.get("note", ""), f"{name}: skip note missing"
        assert post_skip["debts"] == [], f"{name}: skip trusted client debts {post_skip['debts']}"
        # undo skip must restore exact pre-skip state (finding 7)
        assert_state_ok(post({"_action": "undo"}), 200, "undo skip")
        assert get_state() == pre_skip, f"{name}: undo skip did not restore pre-skip state"

        # non-duty skip forbidden
        assert_state_ok(post({"_action": "reset"}), 200, "reset skip perm")
        assert_state_ok(post({"_action": "reorder", "queue": ["papa", "mama", "vasya", "serezha"]}), 200, "reorder skip perm")
        st, _, _ = post({"_action": "skip"}, "mama")
        assert st == 403, f"{name}: non-duty skip must be 403, got {st}"
        assert_state_ok(post({"_action": "skip"}, "papa"), 200, "duty skip")

        # --- swap validation ---
        assert_state_ok(post({"_action": "reset"}), 200, "reset swap")
        assert_state_ok(post({"_action": "reorder", "queue": ["serezha", "mama", "vasya", "papa"]}), 200, "reorder swap")
        for bad, desc in (
            (["papa", "vasya", "mama", "serezha"], "full reverse"),
            (["serezha", "vasya", "mama", "papa"], "swap not involving current duty"),
            (["vasya", "papa", "mama", "serezha"], "three-way permutation"),
        ):
            st, _, _ = post({"_action": "swap", "queue": bad})
            assert st == 400, f"{name}: invalid swap ({desc}) must be 400, got {st}"
        st, _, _ = post({"_action": "swap", "queue": ["serezha", "mama", "vasya", "papa"], "baseQueue": ["x"]})
        # no-op diff (0 indices) is invalid (must be a real swap)
        assert st == 400, f"{name}: no-op swap must be 400, got {st}"
        assert_state_ok(post({"_action": "swap", "queue": ["vasya", "mama", "serezha", "papa"]}), 200, "valid swap")
        assert get_state()["queue"] == ["vasya", "mama", "serezha", "papa"], f"{name}: valid swap not applied"

        # --- cancel_wash ownership ---
        assert_state_ok(post({"_action": "reset"}), 200, "reset cancel")
        assert_state_ok(post({"_action": "reorder", "queue": ["mama", "papa", "vasya", "serezha"]}), 200, "reorder cancel")
        assert_state_ok(post({"_action": "start_wash"}, "mama"), 200, "mama start wash")
        assert get_state()["activeWash"]["memberId"] == "mama"
        st, _, _ = post({"_action": "cancel_wash"}, "papa")
        assert st == 403, f"{name}: foreign cancel_wash must be 403, got {st}"
        assert get_state()["activeWash"] is not None, f"{name}: foreign cancel cleared timer"
        assert_state_ok(post({"_action": "cancel_wash"}, "mama"), 200, "owner cancel wash")
        assert get_state()["activeWash"] is None
        # admin starts timer for papa; duty mama cannot cancel it
        assert_state_ok(post({"_action": "start_wash", "memberId": "papa"}), 200, "admin start wash for papa")
        assert get_state()["activeWash"]["memberId"] == "papa"
        st, _, _ = post({"_action": "cancel_wash"}, "mama")
        assert st == 403, f"{name}: duty cannot cancel another member's timer, got {st}"
        assert_state_ok(post({"_action": "cancel_wash"}, "papa"), 200, "papa cancel own timer")
        assert get_state()["activeWash"] is None

        # --- admin preview/restore, journal, ping no new journal entry ---
        assert_state_ok(post({"_action": "reset"}), 200, "reset restore")
        base_restore = get_state()
        assert_state_ok(post({"_action": "reorder", "queue": ["papa", "mama", "vasya", "serezha"]}), 200, "reorder restore")
        p1 = assert_state_ok(admin("/api/admin/undo", {"_action": "admin_preview"}), 200, "preview")
        for key in ("version", "at", "action", "count", "from", "to"):
            assert key in p1, f"{name}: preview missing {key}: {p1}"
        assert p1["action"] == "reorder" and p1["from"] == "papa" and p1["to"] == "serezha", f"{name}: preview wrong {p1}"
        assert_state_ok(post({"_action": "ping"}, "mama"), 200, "ping")
        p2 = assert_state_ok(admin("/api/admin/undo", {"_action": "admin_preview"}), 200, "preview after ping")
        assert p2["action"] == "reorder" and p2["count"] == p1["count"], f"{name}: ping created journal entry {p2} vs {p1}"
        st, _, _ = admin("/api/admin/undo", {"_action": "admin_restore", "version": p2["version"] - 1})
        assert st == 409, f"{name}: stale restore version must be 409, got {st}"
        assert_state_ok(admin("/api/admin/undo", {"_action": "admin_restore", "version": p2["version"]}), 200, "restore")
        restored = get_state()
        for k in ("queue", "baseQueue", "currentQueueIndex", "stats", "history", "debts", "pendingTakeover"):
            assert restored[k] == base_restore[k], f"{name}: restore mismatch on {k}: {restored[k]} != {base_restore[k]}"
        assert restored["activePing"] and restored["activePing"]["from"] == "mama", f"{name}: restore did not preserve activePing"

        # concurrent restore -> [200, 409]
        assert_state_ok(post({"_action": "reorder", "queue": ["vasya", "papa", "mama", "serezha"]}), 200, "reorder concurrent")
        prev = assert_state_ok(admin("/api/admin/undo", {"_action": "admin_preview"}), 200, "preview concurrent")
        results = []

        def do_restore():
            st_, _, _ = admin("/api/admin/undo", {"_action": "admin_restore", "version": prev["version"]})
            results.append(st_)

        threads = [threading.Thread(target=do_restore) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        assert sorted(results) == [200, 409], f"{name}: concurrent restore statuses {results}"

        # --- monotonic etag/version ---
        etags = []
        for _ in range(10):
            st, _, body = post({"_action": "ping"}, "mama")
            assert st == 200, f"{name}: ping -> {st}"
            et = jbody(body)["etag"]
            etags.append(int(et.strip('"')))
        assert etags == sorted(set(etags)) and len(etags) == 10, f"{name}: non-monotonic versions {etags}"

        # --- corrupt data.json preserved ---
        corrupt_ws = b.make_workspace()
        (corrupt_ws / "data.json").write_text("{broken json", encoding="utf-8")
        cb = backend_cls(workspace=corrupt_ws)
        cb.start()
        try:
            backups = glob.glob(str(corrupt_ws / "data.json.corrupt.*"))
            assert backups, f"{name}: corrupt data.json was not backed up"
            assert pathlib.Path(backups[0]).read_text(encoding="utf-8") == "{broken json", f"{name}: backup content differs"
            ctok = cb.login("serezha")
            st, _, body = request(cb.base + "/api/state", headers=cb.auth_headers("serezha", ctok))
            assert st == 200, f"{name}: server after corrupt file -> {st}"
            assert len(jbody(body)["queue"]) == 4
        finally:
            cb.cleanup()

        # --- disk write failure -> 500, memory unchanged ---
        fail_ws = b.make_workspace()
        fb = backend_cls(workspace=fail_ws)
        fb.start()
        try:
            ftok = fb.login("serezha")
            fhdrs = fb.auth_headers("serezha", ftok)
            st, _, body = request(fb.base + "/api/state", headers=fhdrs)
            fbase = jbody(body)
            # block data.json.tmp with a directory
            blocker = fail_ws / "data.json.tmp"
            blocker.mkdir()
            st, _, body = request(fb.base + "/api/state", "POST", {"_action": "ping"}, headers=fhdrs)
            assert st >= 500, f"{name}: disk failure must return 5xx, got {st}: {body[:200]!r}"
            st, _, body = request(fb.base + "/api/state", headers=fhdrs)
            assert jbody(body)["activePing"] == fbase.get("activePing"), f"{name}: memory mutated on failed save"
            st, _, body = request(fb.base + "/api/state", "POST", {"_action": "wash", "history": [{"note": "fail"}]}, headers=fhdrs)
            assert st >= 500, f"{name}: disk failure wash must be 5xx, got {st}"
            st, _, body = request(fb.base + "/api/state", headers=fhdrs)
            assert jbody(body) == fbase, f"{name}: state changed after failed wash save"
            blocker.rmdir()
            st, _, body = request(fb.base + "/api/state", "POST", {"_action": "ping"}, headers=fhdrs)
            assert st == 200, f"{name}: save after unblocking failed {st}"
        finally:
            fb.cleanup()

        # --- journal persists across restart and admin restore works after it ---
        restart_ws = b.make_workspace()
        rb = backend_cls(workspace=restart_ws)
        rb.start()
        try:
            rtok = rb.login("serezha")
            rh = rb.auth_headers("serezha", rtok)
            assert request(rb.base + "/api/state", "POST", {"_action": "reset"}, headers=rh)[0] == 200
            rh_base = jbody(request(rb.base + "/api/state", headers=rh)[2])
            assert request(rb.base + "/api/state", "POST",
                           {"_action": "reorder", "queue": ["vasya", "papa", "mama", "serezha"]}, headers=rh)[0] == 200
            rb.stop()
            rb = backend_cls(workspace=restart_ws)
            rb.start()
            rtok = rb.login("serezha")
            rh = rb.auth_headers("serezha", rtok)
            st, _, body = request(rb.base + "/api/admin/undo", "POST", {"_action": "admin_preview"}, headers=rh)
            assert st == 200 and jbody(body)["action"] == "reorder", f"{name}: journal not persisted across restart ({st})"
            ver = jbody(body)["version"]
            st, _, body = request(rb.base + "/api/admin/undo", "POST",
                                  {"_action": "admin_restore", "version": ver}, headers=rh)
            assert st == 200, f"{name}: restore after restart failed {st}: {body[:200]!r}"
            st, _, body = request(rb.base + "/api/state", headers=rh)
            assert jbody(body) == rh_base, f"{name}: restore after restart state mismatch"
        finally:
            rb.cleanup()

        # --- token expiry (short TTL server) ---
        exp_b = backend_cls(env_extra={"DISH_TOKEN_TTL_MS": "150"})
        exp_b.start()
        try:
            etok = exp_b.login("mama")
            st, _, _ = request(exp_b.base + "/api/state", headers=exp_b.auth_headers("mama", etok))
            assert st == 200, f"{name}: fresh short-TTL token rejected ({st})"
            time.sleep(0.35)
            st, _, _ = request(exp_b.base + "/api/state", headers=exp_b.auth_headers("mama", etok))
            assert st == 401, f"{name}: expired token accepted ({st})"
        finally:
            exp_b.cleanup()

        print(f"[{name}] PASS: all audit fix integration checks passed")
    finally:
        b.cleanup()


def main():
    names = sys.argv[1:]
    if not names:
        env_names = os.environ.get("DISH_BACKENDS")
        names = env_names.split(",") if env_names else ["node", "python", "rust"]
    failed = []
    for n in names:
        n = n.strip()
        if not n:
            continue
        cls = BACKENDS.get(n)
        if not cls:
            print(f"Unknown backend: {n}")
            failed.append(n)
            continue
        if n == "rust" and not rust_bin():
            print("[rust] SKIP: no binary (set DISH_RUST_BIN)")
            continue
        try:
            run_suite(cls)
        except Exception as e:
            print(f"[{n}] FAIL: {e}")
            import traceback
            traceback.print_exc()
            failed.append(n)
    if failed:
        print(f"\nFAILED backends: {', '.join(failed)}")
        sys.exit(1)
    print("\nALL BACKEND AUDIT FIX SUITES PASSED")


if __name__ == "__main__":
    main()
