#!/usr/bin/env python3
"""
Test suite for Photo Proof of Cleanliness (📸 Фото-подтверждение чистоты)
Verifies:
1. Server authentication & token generation
2. Robust reading of large Content-Length bodies (compressed photo payload ~40-60 KB)
3. Preserving photo data URL in state.history
4. ETag caching and 304 handling with photo payloads
5. Safe teardown and state restoration

Each backend runs in an isolated temporary workspace, so repo data.json is never touched.
"""

import os
import sys
import json
import time
import base64
import shutil
import socket
import tempfile
import urllib.parse
import urllib.request
import urllib.error
import subprocess

REPO_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))

def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('', 0))
        return s.getsockname()[1]

def find_rust_bin():
    env_bin = os.environ.get("DISH_RUST_BIN")
    if env_bin and os.path.exists(env_bin):
        return env_bin
    for sub in ("release", "debug"):
        p = os.path.join(REPO_DIR, "rust", "app", "target", sub, "dish-tracker-server")
        if os.path.exists(p):
            return p
    return None

def make_test_photo(size_kb=45):
    # Create a realistic base64 data URL payload of roughly size_kb kilobytes
    # 1 KB = 1024 bytes -> ~1365 base64 characters
    raw_data = b"CleanSinkPhotoProof2026!*" * (size_kb * 40)
    b64_str = base64.b64encode(raw_data).decode('ascii')
    return f"data:image/webp;base64,{b64_str}"

def run_tests(kind="python", server_name="server.py (Python)"):
    port = find_free_port()
    base_url = f"http://127.0.0.1:{port}"
    print(f"\n[TEST] Starting {server_name} on {base_url}...")

    safe_kind = kind if kind in ("python", "node") else "rust"
    workdir = tempfile.mkdtemp(prefix=f"dish-photo-{safe_kind}-")
    shutil.copytree(os.path.join(REPO_DIR, "public"), os.path.join(workdir, "public"))
    if kind == "python":
        shutil.copy(os.path.join(REPO_DIR, "server.py"), os.path.join(workdir, "server.py"))
        server_cmd = [sys.executable, os.path.join(workdir, "server.py")]
    elif kind == "node":
        shutil.copy(os.path.join(REPO_DIR, "server.js"), os.path.join(workdir, "server.js"))
        server_cmd = ["node", os.path.join(workdir, "server.js")]
    else:
        server_cmd = [kind]

    env = os.environ.copy()
    env["PORT"] = str(port)
    if kind not in ("python", "node"):
        # Rust backend reads REPO_DIR (data.json / public live there).
        env["REPO_DIR"] = workdir

    server_proc = subprocess.Popen(
        server_cmd,
        cwd=workdir,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE
    )

    auth_headers = lambda user, token: {
        "X-Auth-User": urllib.parse.quote(user),
        "X-Auth-Token": urllib.parse.quote(token),
    }

    try:
        # Wait for server to start
        connected = False
        for _ in range(40):
            try:
                urllib.request.urlopen(f"{base_url}/api/version", timeout=1)
                connected = True
                break
            except Exception:
                time.sleep(0.1)

        if not connected:
            raise RuntimeError("Failed to connect to test server!")
        print("[TEST] Server connected successfully.")

        # 1. Login as admin (serezha)
        login_payload = json.dumps({"username": "serezha", "password": "5252"}).encode("utf-8")
        req = urllib.request.Request(
            f"{base_url}/api/login",
            data=login_payload,
            headers={"Content-Type": "application/json"}
        )
        with urllib.request.urlopen(req) as resp:
            assert resp.status == 200, f"Login failed: status {resp.status}"
            login_data = json.loads(resp.read().decode("utf-8"))
            token = login_data.get("token")
            assert token, "Token missing in login response!"
            print(f"[TEST] Admin login passed. Token: {token[:12]}...")

        auth = auth_headers("serezha", token)

        # 1b. Unauthenticated state GET must be rejected
        try:
            urllib.request.urlopen(urllib.request.Request(f"{base_url}/api/state"))
            raise AssertionError("Unauthenticated GET /api/state must be rejected!")
        except urllib.error.HTTPError as e:
            assert e.code == 401, f"Expected 401 for unauthenticated GET state, got {e.code}"
            print("[TEST] Unauthenticated GET /api/state rejected with 401.")

        # 2. Get current state (authenticated)
        req = urllib.request.Request(f"{base_url}/api/state", headers=auth)
        with urllib.request.urlopen(req) as resp:
            assert resp.status == 200
            initial_state = json.loads(resp.read().decode("utf-8"))
            etag = resp.headers.get("ETag")
            print(f"[TEST] Initial state fetched. ETag: {etag}")

        # 3. Create simulated photo payload (~45 KB)
        photo_data_url = make_test_photo(size_kb=45)
        photo_bytes_len = len(photo_data_url.encode("utf-8"))
        print(f"[TEST] Generated sample photo payload: {photo_bytes_len} bytes (~{photo_bytes_len // 1024} KB)")

        # 4. Perform a wash with photo attachment
        test_history_item = {
            "id": int(time.time() * 1000),
            "memberId": "serezha",
            "timestamp": int(time.time() * 1000),
            "durationMs": 180000,
            "note": "Блестит до скрипа ✨ Тестовая раковина",
            "photo": photo_data_url,
            "reactions": {"love": 1, "clap": 2, "star": 3}
        }

        updated_state = dict(initial_state)
        updated_history = [test_history_item] + list(initial_state.get("history", []))
        updated_state["history"] = updated_history
        updated_state["_authUser"] = "serezha"
        updated_state["_authToken"] = token
        updated_state["_action"] = "wash"

        state_bytes = json.dumps(updated_state, ensure_ascii=False).encode("utf-8")
        print(f"[TEST] Sending POST /api/state with Content-Length: {len(state_bytes)} bytes...")

        req = urllib.request.Request(
            f"{base_url}/api/state",
            data=state_bytes,
            headers={
                "Content-Type": "application/json",
                **auth
            }
        )
        with urllib.request.urlopen(req) as resp:
            assert resp.status == 200, f"State update failed: {resp.status}"
            res_json = json.loads(resp.read().decode("utf-8"))
            assert res_json.get("success") is True, "Response does not indicate success"
            new_etag = res_json.get("etag")
            assert new_etag, "ETag missing in state update response"
            print(f"[TEST] State update succeeded! New ETag: {new_etag}")

        # 5. Fetch updated state and assert photo integrity
        req = urllib.request.Request(f"{base_url}/api/state", headers=auth)
        with urllib.request.urlopen(req) as resp:
            assert resp.status == 200
            fetched_state = json.loads(resp.read().decode("utf-8"))
            fetched_history = fetched_state.get("history", [])
            assert len(fetched_history) > 0, "History is empty!"
            latest_wash = fetched_history[0]
            assert latest_wash.get("photo") == photo_data_url, "Photo data URL corrupted or truncated!"
            assert latest_wash.get("note") == "Блестит до скрипа ✨ Тестовая раковина"
            print(f"[TEST] Photo verification PASSED! Exact match of {len(photo_data_url)} chars.")

        # 6. Test ETag 304 Not Modified (authenticated)
        req = urllib.request.Request(
            f"{base_url}/api/state",
            headers={**auth, "If-None-Match": new_etag}
        )
        try:
            with urllib.request.urlopen(req) as resp:
                assert resp.status == 304, f"Expected 304, got {resp.status}"
        except urllib.error.HTTPError as e:
            assert e.code == 304, f"Expected 304 Not Modified, got {e.code}"
        print("[TEST] 304 Not Modified cache check PASSED.")

        # 7. Test Payload Over Limit Guard
        overlimit_req = urllib.request.Request(
            f"{base_url}/api/state",
            data=b"{}",
            headers={
                "Content-Type": "application/json",
                "Content-Length": str(15 * 1024 * 1024),
                **auth
            }
        )
        try:
            with urllib.request.urlopen(overlimit_req) as resp:
                assert False, "Expected 400 for payload exceeding 10 MB!"
        except urllib.error.HTTPError as e:
            assert e.code == 400, f"Expected 400 Bad Request, got {e.code}"
            print("[TEST] Payload size guard PASSED (exceeding 10 MB returned 400).")

        print("\n🎉 ALL TESTS PASSED SUCCESSFULLY! Photo wash payload operates smoothly.")

    finally:
        # Terminate test server
        server_proc.terminate()
        try:
            out, err = server_proc.communicate(timeout=3)
            if err:
                print("[SERVER STDERR]:\n", err.decode("utf-8", errors="replace"))
        except Exception:
            server_proc.kill()
        shutil.rmtree(workdir, ignore_errors=True)

if __name__ == "__main__":
    rust_bin = find_rust_bin()
    if rust_bin:
        run_tests(rust_bin, f"dish-tracker-server ({'Release' if 'release' in rust_bin else 'Debug'} Rust)")
    run_tests("python", "server.py (Python)")
