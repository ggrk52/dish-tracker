const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'dish-maintenance-'));
fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(workdir, 'server.js'));
fs.copyFileSync(path.join(ROOT, 'server.py'), path.join(workdir, 'server.py'));
fs.cpSync(path.join(ROOT, 'public'), path.join(workdir, 'public'), { recursive: true });
const flagFile = path.join(workdir, 'maintenance.flag');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

(async () => {
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const serverCmd = process.env.SERVER_CMD || ('node ' + path.join(workdir, 'server.js'));
  const [cmd, ...args] = serverCmd.split(' ');
  const serverProc = spawn(cmd, args, {
    cwd: workdir,
    env: { ...process.env, PORT: String(port), REPO_DIR: workdir },
    stdio: 'ignore'
  });

  const cleanup = () => {
    try { serverProc.kill('SIGTERM'); } catch {}
    try { fs.rmSync(workdir, { recursive: true, force: true }); } catch {}
  };

  try {
    // Wait for readiness (public endpoint)
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(base + '/api/version');
        if (r.status === 200) { ready = true; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 50));
    }
    if (!ready) throw new Error('Server did not start in time');

    // Login as admin for authenticated state checks
    const loginRes = await fetch(base + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'serezha', password: '5252' })
    });
    if (loginRes.status !== 200) throw new Error('Login failed: ' + loginRes.status);
    const loginData = await loginRes.json();
    if (!loginData.token) throw new Error('Login token missing');
    const authHeaders = {
      'X-Auth-User': encodeURIComponent('serezha'),
      'X-Auth-Token': encodeURIComponent(loginData.token)
    };

    console.log('[TEST] Checking normal mode...');
    let res = await fetch(base + '/api/state');
    if (res.status !== 401) throw new Error('Expected 401 for unauthenticated state in normal mode, got ' + res.status);
    console.log('  ✅ Unauthenticated /api/state rejected with 401');

    res = await fetch(base + '/api/state', { headers: authHeaders });
    if (res.status !== 200) throw new Error('Expected 200 in normal mode with auth, got ' + res.status);
    console.log('  ✅ Authenticated /api/state returned 200');

    // Turn ON maintenance mode
    console.log('[TEST] Enabling maintenance mode via flag...');
    fs.writeFileSync(flagFile, 'MAINTENANCE_ACTIVE');

    res = await fetch(base + '/api/state');
    if (res.status !== 503) throw new Error('Expected 503 in maintenance mode (no auth), got ' + res.status);
    let data = await res.json();
    if (!data.maintenance) throw new Error('Expected data.maintenance === true');
    console.log('  ✅ Maintenance mode /api/state returned 503 with maintenance: true');

    res = await fetch(base + '/api/state', { headers: authHeaders });
    if (res.status !== 503) throw new Error('Expected 503 in maintenance mode (with auth), got ' + res.status);
    data = await res.json();
    if (!data.maintenance) throw new Error('Expected data.maintenance === true (with auth)');
    console.log('  ✅ Authenticated maintenance /api/state also returned 503');

    const pageRes = await fetch(base + '/');
    const pageHtml = await pageRes.text();
    if (!pageHtml.includes('Ведутся техработы')) throw new Error('Expected maintenance.html content');
    console.log('  ✅ Root page / returned maintenance.html content');

    // Turn OFF maintenance mode
    console.log('[TEST] Disabling maintenance mode...');
    fs.unlinkSync(flagFile);

    res = await fetch(base + '/api/state');
    if (res.status !== 401) throw new Error('Expected 401 unauthenticated after maintenance disabled, got ' + res.status);
    res = await fetch(base + '/api/state', { headers: authHeaders });
    if (res.status !== 200) throw new Error('Expected 200 after maintenance disabled, got ' + res.status);
    console.log('  ✅ Returned to normal mode 200 OK (authenticated)');

    console.log('\n🎉 ALL MAINTENANCE MODE TESTS PASSED!');
    cleanup();
    process.exit(0);
  } catch (err) {
    console.error('❌ Test failed:', err);
    try { if (fs.existsSync(flagFile)) fs.unlinkSync(flagFile); } catch {}
    cleanup();
    process.exit(1);
  }
})();
