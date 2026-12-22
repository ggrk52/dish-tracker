// Frontend unit tests for Photo Proof of Cleanliness
const fs = require('fs');
const path = require('path');
const assert = require('assert');

console.log('[TEST] Checking app.js photo functions and edge cases...');

// Read app.js (prioritizing public/app.js)
const appJsPath = fs.existsSync(path.join(__dirname, '..', 'public', 'app.js'))
  ? path.join(__dirname, '..', 'public', 'app.js')
  : path.join(__dirname, '..', 'app.js');
const appJs = fs.readFileSync(appJsPath, 'utf8');

// 1. Verify photoCompressionCounter exists and resetNotePhoto increments it
assert(appJs.includes('let photoCompressionCounter = 0;'), 'photoCompressionCounter missing');
assert(appJs.includes('photoCompressionCounter++;'), 'resetNotePhoto does not increment counter');

// 2. Verify createImageBitmap with EXIF orientation
assert(appJs.includes("createImageBitmap(file, { imageOrientation: 'from-image' })"), 'EXIF orientation not handled');

// 3. Verify white background fill for transparency
assert(appJs.includes("ctx.fillStyle = '#ffffff';"), 'White fill background missing in canvas');
assert(appJs.includes('ctx.fillRect(0, 0, canvas.width, canvas.height);'), 'fillRect missing');

// 4. Verify memory cleanup (revokeObjectURL and bitmap.close)
assert(appJs.includes('URL.revokeObjectURL(objectUrl);'), 'revokeObjectURL missing');
assert(appJs.includes('bitmap.close();'), 'bitmap.close missing');

// 5. Verify QuotaExceededError lean fallback in saveState
assert(appJs.includes('leanState'), 'Lean fallback missing in saveState');
assert(appJs.includes('(idx < 15 ? h : { ...h, photo: null })'), 'Photo pruning missing in saveState');

// 6. Verify keyboard accessibility on timeline
assert(appJs.includes("timeline.addEventListener('keydown', (e) => {"), 'Timeline keydown listener missing');
assert(appJs.includes("e.key === 'Enter' || e.key === ' '"), 'Enter/Space keydown check missing');

// 7. Verify glance photo badge
assert(appJs.includes('glance-photo-badge'), 'glance-photo-badge missing in app.js');

// 8. Verify photo viewer clears src on close
assert(appJs.includes("photoViewerImg.src = '';"), 'photo-viewer-img.src cleanup on close missing');

// 9. Verify dynamic reaction awards in renderStats
assert(appJs.includes('Object.keys(state.members'), 'Dynamic reactionCounts missing');

// 10. Verify window.location.origin in shareFamilyReport and UI
assert(appJs.includes('window.location.origin'), 'window.location.origin missing in app.js');
assert(!appJs.includes('http://192.168.1.75:8080'), 'Hardcoded IP still present in app.js');

// 11. Verify Firebase & Cloud dual sync
assert(appJs.includes("isFirebase = apiUrl.includes('firebaseio.com')"), 'Firebase check missing');
assert(appJs.includes("method: 'PUT'"), 'Firebase PUT method missing');

// 12. Test Cloudflare Worker module directly
(async () => {
  const workerModule = await import('../worker.js');
  const worker = workerModule.default;
  const mockKV = {
    data: {},
    async get(k) { return this.data[k] || null; },
    async put(k, v) { this.data[k] = v; }
  };
  const env = { DISH_KV: mockKV };
  const passwords = { serezha: '5252', mama: '1111', papa: '2222', vasya: '3333' };

  async function login(username) {
    const res = await worker.fetch(new Request('http://localhost/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: passwords[username] })
    }), env);
    assert.strictEqual(res.status, 200, `Worker login failed for ${username}`);
    const body = await res.json();
    assert.ok(body.token, `Worker token missing for ${username}`);
    return body.token;
  }

  function authHeaders(user, token) {
    return {
      'Content-Type': 'application/json',
      'X-Auth-User': encodeURIComponent(user),
      'X-Auth-Token': encodeURIComponent(token)
    };
  }

  const tokens = {
    serezha: await login('serezha'),
    mama: await login('mama'),
    papa: await login('papa')
  };

  // Legacy password-only auth header must not authenticate.
  const legacyPasswordReq = new Request('http://localhost/api/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-User': 'mama', 'X-Auth-Password': '1111' },
    body: JSON.stringify({ _action: 'ping' })
  });
  const resLegacy = await worker.fetch(legacyPasswordReq, env);
  assert.strictEqual(resLegacy.status, 401, 'Worker X-Auth-Password must return 401');

  // Unauthenticated
  const unauthReq = new Request('http://localhost/api/state', { method: 'POST', body: '{}' });
  const res1 = await worker.fetch(unauthReq, env);
  assert.strictEqual(res1.status, 401, 'Worker unauth POST must return 401');

  // Duty wash (default queue: serezha is current duty)
  const dutyWash = new Request('http://localhost/api/state', {
    method: 'POST',
    headers: authHeaders('serezha', tokens.serezha),
    body: JSON.stringify({ _action: 'wash', history: [{ id: 100, note: 'Clean!' }] })
  });
  const res2 = await worker.fetch(dutyWash, env);
  assert.strictEqual(res2.status, 200, 'Worker duty wash must return 200');

  // Non-duty wash (papa is a member but not on duty)
  const nonDutyWash = new Request('http://localhost/api/state', {
    method: 'POST',
    headers: authHeaders('papa', tokens.papa),
    body: JSON.stringify({ _action: 'wash', history: [{ id: 101, note: 'Again!' }] })
  });
  const res3 = await worker.fetch(nonDutyWash, env);
  assert.strictEqual(res3.status, 403, 'Worker non-duty wash must return 403');

  // Non-washer undo (mama did not perform the wash and is not admin)
  const nonWasherUndo = new Request('http://localhost/api/state', {
    method: 'POST',
    headers: authHeaders('mama', tokens.mama),
    body: JSON.stringify({ _action: 'undo' })
  });
  const res4 = await worker.fetch(nonWasherUndo, env);
  assert.strictEqual(res4.status, 403, 'Worker non-washer undo must return 403');

  // Verify KV sanitization and server-generated history id
  const saved = JSON.parse(mockKV.data['dish_state']);
  assert.strictEqual(saved._authUser, undefined, 'Auth field leaked to KV');
  assert.strictEqual(saved._authToken, undefined, 'Auth token leaked to KV');
  assert.ok(Array.isArray(saved.history) && saved.history.length === 1, 'Worker wash history missing');
  assert.strictEqual(typeof saved.history[0].id, 'number', 'Worker history id must be server-generated');
  assert.notStrictEqual(saved.history[0].id, 100, 'Worker trusted client history id');
  assert.strictEqual(saved.history[0].memberId, 'serezha', 'Worker wash member mismatch');
  assert.strictEqual(saved.history[0].note, 'Clean!', 'Worker wash note mismatch');

  console.log('✅ ALL FRONTEND AND WORKER LOGIC ASSERTIONS PASSED!');
})().catch(err => {
  console.error('❌ Frontend/Worker test failed:', err);
  process.exit(1);
});
