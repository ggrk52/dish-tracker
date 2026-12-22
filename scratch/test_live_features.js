const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PASSWORDS = { serezha: '5252', mama: '1111', papa: '2222', vasya: '3333' };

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

async function testLiveFeatures() {
  console.log('[TEST] Verifying live wash timer and ping actions in Node.js server...');

  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'dish-live-'));
  fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(workdir, 'server.js'));
  fs.cpSync(path.join(ROOT, 'public'), path.join(workdir, 'public'), { recursive: true });

  const testPort = await getFreePort();
  const env = { ...process.env, PORT: String(testPort), REPO_DIR: workdir };
  const serverCmd = process.env.SERVER_CMD || ('node ' + path.join(workdir, 'server.js'));
  const [cmd, ...args] = serverCmd.split(' ');
  const srv = spawn(cmd, args, { cwd: workdir, env, stdio: 'ignore' });

  function request(method, urlPath, body, auth) {
    return new Promise((resolve, reject) => {
      const data = body !== undefined ? JSON.stringify(body) : '';
      const headers = {};
      if (data) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(data);
      }
      if (auth) {
        headers['x-auth-user'] = encodeURIComponent(auth.user);
        headers['x-auth-token'] = encodeURIComponent(auth.token);
      }
      const req = http.request({
        hostname: '127.0.0.1',
        port: testPort,
        path: urlPath,
        method,
        headers
      }, (res) => {
        let buf = '';
        res.on('data', d => buf += d);
        res.on('end', () => {
          let parsed = null;
          if (buf) {
            try { parsed = JSON.parse(buf); } catch { parsed = buf; }
          }
          resolve({ status: res.statusCode, data: parsed });
        });
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  async function waitReady() {
    for (let i = 0; i < 80; i++) {
      try {
        const res = await request('GET', '/api/version');
        if (res.status === 200) return;
      } catch {}
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('Server did not start in time');
  }

  async function login(username) {
    const res = await request('POST', '/api/login', { username, password: PASSWORDS[username] });
    if (res.status !== 200 || !res.data || !res.data.token) {
      throw new Error(`Login failed for ${username}: ` + JSON.stringify(res));
    }
    return { user: username, token: res.data.token };
  }

  try {
    await waitReady();

    // Unauthenticated state GET must be rejected.
    const unauthState = await request('GET', '/api/state');
    if (unauthState.status !== 401) {
      throw new Error('Expected 401 for unauthenticated GET /api/state, got ' + unauthState.status);
    }

    const tokens = {};
    for (const u of ['serezha', 'mama', 'papa', 'vasya']) {
      tokens[u] = await login(u);
    }
    const adminAuth = tokens.serezha;

    // Deterministically resolve the current duty from canonical server state.
    const initialRes = await request('GET', '/api/state', undefined, adminAuth);
    if (initialRes.status !== 200 || !initialRes.data || !Array.isArray(initialRes.data.queue)) {
      throw new Error('Failed to fetch authenticated state: ' + JSON.stringify(initialRes));
    }
    const initialState = initialRes.data;
    const dutyUser = initialState.queue[initialState.currentQueueIndex];
    if (!dutyUser || !tokens[dutyUser]) {
      throw new Error('Could not resolve duty user from state: ' + JSON.stringify(initialState.queue));
    }
    const otherUser = ['mama', 'papa', 'vasya'].find(u => u !== dutyUser);
    const dutyAuth = tokens[dutyUser];
    const otherAuth = tokens[otherUser];
    console.log(`  ✅ Logged in; duty=${dutyUser}, other=${otherUser}`);

    // 1. Start wash timer as the current duty user
    const startWashRes = await request('POST', '/api/state', {
      _action: 'start_wash'
    }, dutyAuth);
    if (startWashRes.status !== 200 || !startWashRes.data.success) {
      throw new Error('start_wash failed: ' + JSON.stringify(startWashRes));
    }
    const stateAfterStart = await request('GET', '/api/state', undefined, adminAuth);
    if (stateAfterStart.status !== 200) {
      throw new Error('GET state after start_wash failed: ' + stateAfterStart.status);
    }
    if (!stateAfterStart.data.activeWash || stateAfterStart.data.activeWash.memberId !== dutyUser) {
      throw new Error('activeWash state not reflected: ' + JSON.stringify(stateAfterStart.data.activeWash));
    }
    console.log(`  ✅ action start_wash successfully set activeWash for ${dutyUser}`);

    // 2. Ping duty as another authenticated member
    const pingRes = await request('POST', '/api/state', {
      _action: 'ping'
    }, otherAuth);
    if (pingRes.status !== 200 || !pingRes.data.success) {
      throw new Error('ping failed: ' + JSON.stringify(pingRes));
    }
    const stateAfterPing = await request('GET', '/api/state', undefined, adminAuth);
    if (stateAfterPing.status !== 200) {
      throw new Error('GET state after ping failed: ' + stateAfterPing.status);
    }
    const ping = stateAfterPing.data.activePing;
    if (!ping || ping.from !== otherUser || ping.to !== dutyUser) {
      throw new Error('activePing state not reflected: ' + JSON.stringify(ping));
    }
    console.log('  ✅ action ping successfully broadcasted activePing');

    // 3. Foreign member cannot cancel another user's active timer
    const foreignCancel = await request('POST', '/api/state', {
      _action: 'cancel_wash'
    }, otherAuth);
    if (foreignCancel.status !== 403) {
      throw new Error('Expected 403 for foreign cancel_wash, got ' + JSON.stringify(foreignCancel));
    }
    const stateAfterForeignCancel = await request('GET', '/api/state', undefined, adminAuth);
    if (!stateAfterForeignCancel.data.activeWash) {
      throw new Error('Foreign cancel_wash cleared activeWash!');
    }
    console.log('  ✅ foreign cancel_wash rejected with 403');

    // 4. Timer owner cancels wash
    const cancelRes = await request('POST', '/api/state', {
      _action: 'cancel_wash'
    }, dutyAuth);
    if (cancelRes.status !== 200 || !cancelRes.data.success) {
      throw new Error('cancel_wash failed: ' + JSON.stringify(cancelRes));
    }
    const stateAfterCancel = await request('GET', '/api/state', undefined, adminAuth);
    if (stateAfterCancel.status !== 200) {
      throw new Error('GET state after cancel_wash failed: ' + stateAfterCancel.status);
    }
    if (stateAfterCancel.data.activeWash !== null && stateAfterCancel.data.activeWash !== undefined) {
      throw new Error('activeWash not cleared: ' + JSON.stringify(stateAfterCancel.data.activeWash));
    }
    console.log('  ✅ action cancel_wash cleared activeWash');

    console.log('🎉 ALL LIVE FEATURE TESTS PASSED!');
  } finally {
    srv.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 100));
    fs.rmSync(workdir, { recursive: true, force: true });
  }
}

testLiveFeatures().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
