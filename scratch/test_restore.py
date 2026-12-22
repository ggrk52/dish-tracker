from test_server_security import request, find_free_port, auth_headers
import os, json, subprocess, tempfile, time, re, pathlib, concurrent.futures, urllib.parse

root = pathlib.Path(__file__).resolve().parents[1]
env_bin = os.environ.get("DISH_RUST_BIN")
if env_bin and pathlib.Path(env_bin).exists():
    bin = pathlib.Path(env_bin)
else:
    bin = None
    for rel in ("rust/app/target/release/dish-tracker-server", "rust/app/target/debug/dish-tracker-server"):
        candidate = root / rel
        if candidate.exists():
            bin = candidate
            break
fixtures = (root / 'scratch/test_server_security.py').read_text().split('# 2.2 Valid login')[-1]
port = find_free_port()
url = f'http://127.0.0.1:{port}/api/'


def launch():
    p = subprocess.Popen(
        [str(bin)],
        env=dict(os.environ, PORT=str(port), REPO_DIR=tmp),
        cwd=tmp,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    for i in range(60):
        try:
            if request(url + 'version')[0] == 200:
                return p
        except OSError:
            time.sleep(.05)
    raise RuntimeError('startup')


def login(user):
    pw = re.search(r'"username":\s*"' + user + r'",\s*"password":\s*"([^"]+)"', fixtures)[1]
    return json.loads(request(url + 'login', 'POST', dict(username=user, password=pw))[2])['token']


def headers(user):
    return auth_headers(user, tokens[user])


def action(name, expected=200, user='serezha', **kw):
    status, _, body = request(
        url + ('admin/undo' if name.startswith('admin_') else 'state'),
        'POST',
        dict(_action=name, _authUser=user, _authToken=tokens[user], **kw),
    )
    if expected is None:
        return status
    assert status == expected, (name, status, body[:200])
    if status == 200:
        return json.loads(body)


def state():
    status, _, body = request(url + 'state', headers=headers('serezha'))
    assert status == 200, ('state', status, body[:200])
    data = json.loads(body)
    assert '_rollback' not in data
    return data


def main():
    if bin is None:
        print('Restore SKIP: Rust binary not built (set DISH_RUST_BIN)')
        return
    global tmp
    with tempfile.TemporaryDirectory() as tmp:
        os.mkdir(tmp + '/public')
        p = launch()
        try:
            global tokens
            tokens = {u: login(u) for u in ['serezha', 'mama']}
            baseline = state()
            action('admin_preview', 409)
            action('skip')
            skipped = state()
            action('admin_preview', 403, 'mama')
            action('admin_restore', 403, 'mama')
            first = action('admin_preview')
            assert first['to'] == 'serezha' and first['from'] == 'mama'
            action('reset')
            action('admin_restore', 409, version=first['version'])
            p.terminate(); p.wait(); p = launch()
            version = action('admin_preview')['version']
            with concurrent.futures.ThreadPoolExecutor(2) as pool:
                assert sorted(pool.map(lambda _: action('admin_restore', None, version=version), range(2))) == [200, 409]
            assert state() == skipped
            action('admin_restore', version=action('admin_preview')['version'])
            assert state() == baseline
            action('admin_preview', 409)
            print('Restore OK')
        finally:
            p.terminate(); p.wait()


if __name__ == '__main__':
    main()
