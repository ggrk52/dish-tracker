#!/usr/bin/env python3
"""Regression: after a swap closes the last slot, continue in baseQueue order.

Scenario: baseQueue=[serezha,mama,vasya,papa], currentQueueIndex=3 (papa).
Admin swaps papa<->mama -> queue=[serezha,papa,vasya,mama], index stays 3 (mama).
Mama washes -> next duty must be Vasya (index 2), then Papa (index 3), then Serezha (index 0).
"""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scratch"))
from test_server_security import find_free_port, request, auth_headers  # noqa: E402

MEMBERS = {
    "mama": {"id": "mama", "name": "Мама", "role": "Мама", "avatar": "👩", "color": "#ec4899", "title": "Хранительница очага"},
    "papa": {"id": "papa", "name": "Папа", "role": "Папа", "avatar": "👨", "color": "#0284c7", "title": "Гроза сковородок"},
    "serezha": {"id": "serezha", "name": "Серёжа", "role": "Сын", "avatar": "👦", "color": "#10b981", "title": "Мастер мыльной пены"},
    "vasya": {"id": "vasya", "name": "Вася", "role": "Сын", "avatar": "🧒", "color": "#f59e0b", "title": "Повелитель тарелок"},
}


def initial_state():
    now = int(time.time() * 1000)
    return {
        "members": MEMBERS,
        "baseQueue": ["serezha", "mama", "vasya", "papa"],
        "queue": ["serezha", "mama", "vasya", "papa"],
        "currentQueueIndex": 3,
        "dutyStartedAt": now - 25000,
        "stats": {"mama": 5, "papa": 5, "serezha": 5, "vasya": 5},
        "history": [{
            "id": now - 3600000,
            "memberId": "vasya",
            "timestamp": now - 3600000,
            "durationMs": 1000,
            "note": "",
            "photo": None,
            "reactions": {"love": 0, "clap": 0, "star": 0},
        }],
        "debts": [],
        "pendingTakeover": None,
        "activeWash": None,
        "activePing": None,
    }


def make_workspace(kind):
    tmp = pathlib.Path(tempfile.mkdtemp(prefix=f"dish-swap-{kind}-"))
    (tmp / "public").mkdir()
    if kind == "node":
        shutil.copy(ROOT / "server.js", tmp / "server.js")
    else:
        shutil.copy(ROOT / "server.py", tmp / "server.py")
    (tmp / "data.json").write_text(json.dumps(initial_state(), ensure_ascii=False), encoding="utf-8")
    return tmp


def run_suite(name, cmd, kind):
    tmp = make_workspace(kind)
    port = find_free_port()
    base_url = f"http://127.0.0.1:{port}"
    env = os.environ.copy()
    env["PORT"] = str(port)
    if kind == "rust":
        env["REPO_DIR"] = str(tmp)
    proc = subprocess.Popen(cmd, env=env, cwd=str(tmp), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(80):
            try:
                status, _, _ = request(f"{base_url}/api/version")
                if status == 200:
                    break
            except Exception:
                pass
            time.sleep(0.05)
        else:
            raise RuntimeError(f"{name}: server did not start")

        def post(payload):
            req = dict(payload, _authUser="serezha", _authToken=token)
            status, _, body = request(f"{base_url}/api/state", method="POST", data=req)
            assert status == 200, f"{name}: POST {payload.get('_action')} -> {status}: {body.decode()}"
            return json.loads(body.decode())

        status, _, body = request(f"{base_url}/api/login", method="POST", data={"username": "serezha", "password": "5252"})
        assert status == 200
        token = json.loads(body.decode())["token"]
        auth = auth_headers("serezha", token)

        def get_state():
            status, _, body = request(f"{base_url}/api/state", headers=auth)
            assert status == 200, f"{name}: GET state -> {status}"
            return json.loads(body.decode())

        state = get_state()
        assert state["queue"] == ["serezha", "mama", "vasya", "papa"]
        assert state["currentQueueIndex"] == 3 and state["queue"][3] == "papa"

        post({"_action": "swap", "queue": ["serezha", "papa", "vasya", "mama"]})
        state = get_state()
        assert state["queue"] == ["serezha", "papa", "vasya", "mama"], f"{name}: swap queue mismatch"
        assert state["currentQueueIndex"] == 3 and state["queue"][3] == "mama", f"{name}: swap changed index"

        def wash(member_id, entry_id):
            post({"_action": "wash", "history": [{
                "id": entry_id,
                "memberId": member_id,
                "timestamp": int(time.time() * 1000),
                "durationMs": 25000,
                "note": "",
                "photo": None,
                "reactions": {"love": 0, "clap": 0, "star": 0},
            }]})
            return get_state()

        # Mama closes the last slot: next is Vasya, not Serezha.
        state = wash("mama", 1001)
        assert state["history"][0]["memberId"] == "mama"
        assert state["stats"]["mama"] == 6 and len(state["history"]) == 2, f"{name}: history/stats were reset"
        assert state["queue"] == ["serezha", "mama", "vasya", "papa"], f"{name}: queue not restored from baseQueue"
        assert state["currentQueueIndex"] == 2 and state["queue"][2] == "vasya", f"{name}: expected Vasya next"

        state = wash("vasya", 1002)
        assert state["currentQueueIndex"] == 3 and state["queue"][3] == "papa", f"{name}: expected Papa next"

        state = wash("papa", 1003)
        assert state["currentQueueIndex"] == 0 and state["queue"][0] == "serezha", f"{name}: expected Serezha next cycle"
        print(f"[{name}] PASS: mama -> vasya -> papa -> serezha; history/stats preserved")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(tmp, ignore_errors=True)


def resolve_rust_bin():
    env_bin = os.environ.get("DISH_RUST_BIN")
    if env_bin and pathlib.Path(env_bin).exists():
        return pathlib.Path(env_bin)
    for rel in ("rust/app/target/release/dish-tracker-server", "rust/app/target/debug/dish-tracker-server"):
        candidate = ROOT / rel
        if candidate.exists():
            return candidate
    return None


def main():
    run_suite("server.js (Node)", ["node", "server.js"], "node")
    run_suite("server.py (Python)", [sys.executable, "server.py"], "python")
    rust_bin = resolve_rust_bin()
    if rust_bin is not None:
        run_suite("dish-tracker-server (Rust)", [str(rust_bin)], "rust")
    else:
        print("[Rust] SKIP: binary not built (cargo unavailable)")
    print("ALL BACKEND SWAP-CYCLE REGRESSION TESTS PASSED")


if __name__ == "__main__":
    main()
