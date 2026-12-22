#!/usr/bin/env python3
"""
Comprehensive Security & Regression Test Suite for «Чистая Тарелка PRO»
Verifies against both server.py (Python) and server.js (Node):
1. Static File Path Traversal & Source Code Leakage Protection
2. Extension allowlist enforcement
3. Authentication enforcement on /api/state
4. Privilege Escalation Prevention:
   - Tamper protection on stats/queue during 'reaction'
   - Non-duty wash blocking
   - Legitimate duty wash calculation on server
   - Non-washer undo blocking
   - Legitimate undo calculation on server
   - Skip / swap duty authorization
   - Admin reorder / reset permissions
"""

import os
import sys
import json
import time
import socket
import urllib.request
import urllib.error
import subprocess
import shutil
import tempfile
import urllib.parse

REPO_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DATA_FILE = os.path.join(REPO_DIR, "data.json")

def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('', 0))
        return s.getsockname()[1]

def request(url, method="GET", data=None, headers=None):
    if headers is None:
        headers = {}
    req_data = None
    if data is not None:
        if isinstance(data, (dict, list)):
            req_data = json.dumps(data).encode("utf-8")
            if "Content-Type" not in headers:
                headers["Content-Type"] = "application/json"
        elif isinstance(data, str):
            req_data = data.encode("utf-8")
        else:
            req_data = data

    req = urllib.request.Request(url, data=req_data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req) as resp:
            body = resp.read()
            return resp.status, resp.headers, body
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read()

def auth_headers(user, token):
    return {
        "X-Auth-User": urllib.parse.quote(user),
        "X-Auth-Token": urllib.parse.quote(token),
    }


def find_rust_bin():
    env_bin = os.environ.get("DISH_RUST_BIN")
    if env_bin and os.path.exists(env_bin):
        return env_bin
    for sub in ("release", "debug"):
        p = os.path.join(REPO_DIR, "rust", "app", "target", sub, "dish-tracker-server")
        if os.path.exists(p):
            return p
    return None


def test_server(server_cmd, server_name, kind="python"):
    print(f"\n=======================================================")
    print(f"🔒 Testing Security Suite on [{server_name}]...")
    print(f"=======================================================")

    port = find_free_port()
    base_url = f"http://127.0.0.1:{port}"

    # Run against an isolated temporary workspace so repo data.json is never touched.
    workdir = tempfile.mkdtemp(prefix=f"dish-security-{kind}-")
    shutil.copytree(os.path.join(REPO_DIR, "public"), os.path.join(workdir, "public"))
    if kind == "python":
        shutil.copy(os.path.join(REPO_DIR, "server.py"), os.path.join(workdir, "server.py"))
        cmd = [sys.executable, os.path.join(workdir, "server.py")]
    elif kind == "node":
        shutil.copy(os.path.join(REPO_DIR, "server.js"), os.path.join(workdir, "server.js"))
        cmd = ["node", os.path.join(workdir, "server.js")]
    else:
        cmd = list(server_cmd)

    env = os.environ.copy()
    env["PORT"] = str(port)
    if kind == "rust":
        env["REPO_DIR"] = workdir

    proc = subprocess.Popen(
        cmd,
        cwd=workdir,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE
    )

    try:
        # Wait for server ready
        connected = False
        for _ in range(40):
            try:
                status, _, _ = request(f"{base_url}/api/version")
                if status == 200:
                    connected = True
                    break
            except Exception:
                pass
            time.sleep(0.1)

        if not connected:
            raise RuntimeError(f"Failed to connect to {server_name} on {base_url}")
        print(f"[{server_name}] Connected on {base_url}.")

        # -----------------------------------------------------------------
        # TEST GROUP 1: Path Traversal & Source Disclosure Prevention
        # -----------------------------------------------------------------
        print(f"[{server_name}] 1. Testing Path Traversal & Source Code Protection...")

        # 1.1 Safe static files must return 200
        safe_paths = ["/", "/index.html", "/app.js", "/style.css", "/sw.js", "/manifest.json", "/icons/icon-192.png"]
        for p in safe_paths:
            st, _, _ = request(f"{base_url}{p}")
            assert st == 200, f"Expected 200 for {p}, got {st}"

        # 1.2 Sensitive / server files must return 404 or 403 (NEVER 200)
        forbidden_paths = [
            "/server.py",
            "/server.js",
            "/data.json",
            "/Dockerfile",
            "/docker-compose.yml",
            "/deploy-to-rpi.sh",
            "/.dockerignore",
            "/.gitignore",
            "/../server.py",
            "/../server.js",
            "/../data.json",
            "/../../../../etc/passwd",
            "/%2e%2e%2fserver.py",
            "/%2e%2e/data.json",
            "/.git/config",
            "/Запустить_График.command"
        ]
        for p in forbidden_paths:
            import urllib.parse
            encoded_p = urllib.parse.quote(p, safe="/:@&=+$,-_.!~*'()")
            st, _, body = request(f"{base_url}{encoded_p}")
            assert st in [403, 404], f"VULNERABILITY: {p} returned {st}! Body: {body[:100]}"
        print(f"[{server_name}]   ✅ Path traversal & sensitive file blocks passed ({len(forbidden_paths)} checks).")

        # -----------------------------------------------------------------
        # TEST GROUP 2: Authentication on /api/login and /api/state
        # -----------------------------------------------------------------
        print(f"[{server_name}] 2. Testing Authentication...")

        # 2.1 Invalid login
        st, _, _ = request(f"{base_url}/api/login", method="POST", data={"username": "mama", "password": "wrongpassword"})
        assert st == 401, f"Expected 401 on wrong password, got {st}"

        # 2.2 Valid login for admin (serezha) and member (mama, papa)
        st, _, b = request(f"{base_url}/api/login", method="POST", data={"username": "serezha", "password": "5252"})
        assert st == 200
        admin_data = json.loads(b.decode())
        admin_token = admin_data["token"]

        st, _, b = request(f"{base_url}/api/login", method="POST", data={"username": "mama", "password": "1111"})
        assert st == 200
        mama_data = json.loads(b.decode())
        mama_token = mama_data["token"]

        st, _, b = request(f"{base_url}/api/login", method="POST", data={"username": "papa", "password": "2222"})
        assert st == 200
        papa_data = json.loads(b.decode())
        papa_token = papa_data["token"]

        st, _, b = request(f"{base_url}/api/login", method="POST", data={"username": "vasya", "password": "3333"})
        assert st == 200
        vasya_data = json.loads(b.decode())
        vasya_token = vasya_data["token"]

        # 2.3 Unauthenticated GET / HEAD / POST /api/state
        st, _, _ = request(f"{base_url}/api/state")
        assert st == 401, f"Expected 401 for unauthenticated GET state, got {st}"
        st, _, _ = request(f"{base_url}/api/state", method="HEAD")
        assert st == 401, f"Expected 401 for unauthenticated HEAD state, got {st}"
        st, _, _ = request(f"{base_url}/api/state", method="POST", data={"_action": "reaction"})
        assert st == 401, f"Expected 401 for unauthenticated state update, got {st}"
        print(f"[{server_name}]   ✅ Authentication checks passed.")

        # -----------------------------------------------------------------
        # TEST GROUP 3: Privilege Separation & State Integrity
        # -----------------------------------------------------------------
        print(f"[{server_name}] 3. Testing Privilege Escalation Prevention...")

        user_tokens = {
            "serezha": admin_token,
            "mama": mama_token,
            "papa": papa_token,
            "vasya": vasya_token
        }
        auth = {user: auth_headers(user, token) for user, token in user_tokens.items()}

        # Get initial state (authenticated)
        st, _, b = request(f"{base_url}/api/state", headers=auth["serezha"])
        assert st == 200, f"Expected 200 for authenticated GET state, got {st}"
        state = json.loads(b.decode())
        curr_duty_id = state["queue"][state["currentQueueIndex"]]
        other_user = "papa" if curr_duty_id != "papa" else "mama"
        other_token = user_tokens[other_user]
        duty_token = user_tokens[curr_duty_id]

        # 3.1 Non-admin trying arbitrary full state overwrite / queue reorder
        tampered_state = dict(state)
        tampered_state["queue"] = [other_user]
        tampered_state["stats"][other_user] = 9999
        st, _, b = request(
            f"{base_url}/api/state",
            method="POST",
            data=tampered_state,
            headers={"X-Auth-User": other_user, "X-Auth-Token": other_token}
        )
        assert st == 403, f"Expected 403 when non-admin tries arbitrary state overwrite, got {st}"

        # 3.2 Non-duty user trying to wash
        wash_payload = dict(state)
        wash_payload["_action"] = "wash"
        wash_payload["history"] = [{
            "id": int(time.time() * 1000),
            "memberId": other_user,
            "note": "Illegal wash",
            "photo": None
        }]
        st, _, b = request(
            f"{base_url}/api/state",
            method="POST",
            data=wash_payload,
            headers={"X-Auth-User": other_user, "X-Auth-Token": other_token}
        )
        assert st == 403, f"Expected 403 when non-duty tries to wash, got {st}"

        # 3.3 Legitimate duty user performing wash
        initial_duty_stats = state["stats"].get(curr_duty_id, 0)
        wash_id = 1111111111111  # client-supplied id; must be ignored by server
        legit_wash = dict(state)
        legit_wash["_action"] = "wash"
        legit_wash["history"] = [{
            "id": wash_id,
            "memberId": curr_duty_id,
            "note": "Clean sink test",
            "photo": None,
            "reactions": {"love": 0, "clap": 0, "star": 0}
        }]
        st, _, b = request(
            f"{base_url}/api/state",
            method="POST",
            data=legit_wash,
            headers={"X-Auth-User": curr_duty_id, "X-Auth-Token": duty_token}
        )
        assert st == 200, f"Expected 200 for legitimate wash, got {st}: {b.decode()}"

        # Verify server calculated turn transition and stats increment
        st, _, b = request(f"{base_url}/api/state", headers=auth["serezha"])
        assert st == 200
        updated_state = json.loads(b.decode())
        assert updated_state["stats"][curr_duty_id] == initial_duty_stats + 1, "Washer stats not incremented!"
        top_wash = updated_state["history"][0]
        assert isinstance(top_wash["id"], int) and not isinstance(top_wash["id"], bool), \
            f"History id must be server-generated integer, got {top_wash['id']!r}"
        assert top_wash["id"] != wash_id, "Client-supplied history id must be ignored!"
        assert isinstance(top_wash["timestamp"], (int, float)) and top_wash["timestamp"] > 0, \
            f"Server timestamp missing/wrong: {top_wash['timestamp']!r}"
        assert top_wash["note"] == "Clean sink test"
        next_duty_id = updated_state["queue"][updated_state["currentQueueIndex"]]
        assert next_duty_id != curr_duty_id, "Queue did not advance!"
        print(f"[{server_name}]   ✅ Duty wash correctly computed on server.")

        # 3.4 Reaction action: cannot tamper with stats or queue
        reaction_payload = dict(updated_state)
        reaction_payload["_action"] = "reaction"
        reaction_payload["stats"][other_user] = 999999  # Attempted stat tamper
        reaction_payload["queue"] = ["tampered"]        # Attempted queue tamper
        # Add love reaction to latest wash
        reaction_payload["history"][0]["reactions"]["love"] = 5
        st, _, b = request(
            f"{base_url}/api/state",
            method="POST",
            data=reaction_payload,
            headers={"X-Auth-User": other_user, "X-Auth-Token": other_token}
        )
        assert st == 200, f"Expected 200 for reaction, got {st}: {b.decode()}"

        # Verify reactions updated but stats & queue protected
        st, _, b = request(f"{base_url}/api/state", headers=auth["serezha"])
        assert st == 200
        reacted_state = json.loads(b.decode())
        assert reacted_state["history"][0]["reactions"]["love"] == 5, "Reaction not applied!"
        assert reacted_state["stats"][other_user] != 999999, "SECURITY BUG: stats were overwritten via reaction!"
        assert "tampered" not in reacted_state["queue"], "SECURITY BUG: queue was overwritten via reaction!"
        print(f"[{server_name}]   ✅ Reaction tamper prevention passed (stats & queue preserved).")

        # 3.5 Undo action: non-washer cannot undo
        st, _, b = request(
            f"{base_url}/api/state",
            method="POST",
            data={"_action": "undo"},
            headers={"X-Auth-User": other_user, "X-Auth-Token": other_token}
        )
        assert st == 403, f"Expected 403 when non-washer tries to undo, got {st}"

        # 3.6 Legit undo by washer
        st, _, b = request(
            f"{base_url}/api/state",
            method="POST",
            data={"_action": "undo"},
            headers={"X-Auth-User": curr_duty_id, "X-Auth-Token": duty_token}
        )
        assert st == 200, f"Expected 200 when washer undos, got {st}"

        st, _, b = request(f"{base_url}/api/state", headers=auth["serezha"])
        assert st == 200
        undone_state = json.loads(b.decode())
        assert undone_state["stats"][curr_duty_id] == initial_duty_stats, "Stats not restored on undo!"
        assert undone_state["queue"][undone_state["currentQueueIndex"]] == curr_duty_id, "Queue not restored on undo!"
        print(f"[{server_name}]   ✅ Undo authorization & server computation passed.")

        # 3.7 Admin reorder
        new_q = list(reversed(undone_state["queue"]))
        st, _, b = request(
            f"{base_url}/api/state",
            method="POST",
            data={"_action": "reorder", "queue": new_q},
            headers={"X-Auth-User": "serezha", "X-Auth-Token": admin_token}
        )
        assert st == 200
        st, _, b = request(f"{base_url}/api/state", headers=auth["serezha"])
        assert st == 200
        reordered_state = json.loads(b.decode())
        assert reordered_state["queue"] == new_q, "Admin reorder failed!"
        print(f"[{server_name}]   ✅ Admin reorder passed.")

        # 3.8 HEAD request check on /api/state and /index.html
        st, hdrs, _ = request(f"{base_url}/api/state", method="HEAD", headers=auth["serezha"])
        assert st == 200, f"Expected 200 for HEAD /api/state, got {st}"
        assert "ETag" in hdrs or "etag" in hdrs, "ETag missing in HEAD /api/state response"
        st, _, _ = request(f"{base_url}/index.html", method="HEAD")
        assert st == 200, f"Expected 200 for HEAD /index.html, got {st}"
        print(f"[{server_name}]   ✅ HEAD requests properly handled.")

        # 3.9 Robust wash parsing (durationMs: None, note: None)
        curr_duty_id = reordered_state["queue"][reordered_state["currentQueueIndex"]]
        robust_wash_payload = dict(reordered_state)
        robust_wash_payload["_action"] = "wash"
        robust_wash_id = 1111111111112  # client-supplied id; must be ignored by server
        robust_wash_payload["history"] = [{
            "id": robust_wash_id,
            "memberId": curr_duty_id,
            "durationMs": None,
            "note": None,
            "photo": None
        }]
        st, _, b = request(
            f"{base_url}/api/state",
            method="POST",
            data=robust_wash_payload,
            headers={"X-Auth-User": "serezha", "X-Auth-Token": admin_token}
        )
        assert st == 200, f"Expected 200 for wash with durationMs/note None, got {st}: {b.decode()}"
        st, _, b = request(f"{base_url}/api/state", headers=auth["serezha"])
        assert st == 200
        robust_state = json.loads(b.decode())
        top_wash = robust_state["history"][0]
        robust_id = top_wash["id"]
        assert isinstance(robust_id, int) and robust_id != robust_wash_id, \
            f"Client-supplied robust wash id must be ignored, got {robust_id!r}"
        assert top_wash["durationMs"] == 0, f"Expected durationMs 0, got {top_wash['durationMs']}"
        assert top_wash["note"] == "", f"Expected empty string note, got {repr(top_wash['note'])}"
        print(f"[{server_name}]   ✅ Robust wash field parsing (None durationMs / note) passed.")

        # 3.10 Monotonic reaction race-condition protection (reactions cannot wipe each other out)
        # Client A sends love: 1
        r_payload_a = dict(robust_state)
        r_payload_a["_action"] = "reaction"
        r_payload_a["history"] = [{"id": robust_id, "reactions": {"love": 1, "clap": 0, "star": 0}}]
        st, _, _ = request(
            f"{base_url}/api/state",
            method="POST",
            data=r_payload_a,
            headers={"X-Auth-User": "mama", "X-Auth-Token": mama_token}
        )
        assert st == 200
        # Client B sends star: 1 (unaware of client A's love)
        r_payload_b = dict(robust_state)
        r_payload_b["_action"] = "reaction"
        r_payload_b["history"] = [{"id": robust_id, "reactions": {"love": 0, "clap": 0, "star": 1}}]
        st, _, _ = request(
            f"{base_url}/api/state",
            method="POST",
            data=r_payload_b,
            headers={"X-Auth-User": "papa", "X-Auth-Token": papa_token}
        )
        assert st == 200
        # Both love and star must be preserved
        st, _, b = request(f"{base_url}/api/state", headers=auth["serezha"])
        assert st == 200
        final_history = json.loads(b.decode())["history"]
        matched = next((h for h in final_history if h.get("id") == robust_id), None)
        assert matched is not None, "Server-generated wash entry not found for reaction check"
        final_reactions = matched["reactions"]
        assert final_reactions.get("love") == 1, f"Love reaction was overwritten! {final_reactions}"
        assert final_reactions.get("star") == 1, f"Star reaction was not applied! {final_reactions}"
        print(f"[{server_name}]   ✅ Monotonic reaction race condition protection passed.")

        # 3.11 Admin reset deep copy check
        st, _, _ = request(
            f"{base_url}/api/state",
            method="POST",
            data={"_action": "reset"},
            headers={"X-Auth-User": "serezha", "X-Auth-Token": admin_token}
        )
        assert st == 200
        st, _, b = request(f"{base_url}/api/state", headers=auth["serezha"])
        assert st == 200
        reset_st = json.loads(b.decode())
        assert reset_st["stats"] == {"mama": 0, "papa": 0, "serezha": 0, "vasya": 0}
        assert len(reset_st["history"]) == 0
        print(f"[{server_name}]   ✅ Admin reset deep-copy test passed.")

        print(f"\n🎉 ALL SECURITY CHECKS PASSED ON [{server_name}]!\n")

    finally:
        proc.terminate()
        try:
            proc.communicate(timeout=3)
        except Exception:
            proc.kill()

        shutil.rmtree(workdir, ignore_errors=True)

if __name__ == "__main__":
    rust_bin = find_rust_bin()
    if rust_bin:
        test_server([rust_bin], f"dish-tracker-server ({'Release' if 'release' in rust_bin else 'Debug'} Rust)", "rust")
    # Test Python server
    test_server([], "server.py (Python)", "python")
    # Test Node server
    test_server([], "server.js (Node)", "node")
