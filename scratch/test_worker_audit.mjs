// Audit-fix integration tests for worker.js + cloudflare-worker.js
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { writeFileSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const workerModule = await import(path.join(root, 'worker.js'));
const worker = workerModule.default;
const cfModule = await import(path.join(root, 'cloudflare-worker.js'));
assert.equal(cfModule.default, worker, 'cloudflare-worker.js must re-export worker.js default');

function makeKV() {
  return {
    data: {},
    failPut: false,
    async get(k) { return this.data[k] ?? null; },
    async put(k, v) {
      if (this.failPut) throw new Error('KV put failure');
      this.data[k] = v;
    }
  };
}

function makeEnv(kv, extra = {}) {
  return { DISH_KV: kv, ...extra };
}

function headersFor(user, token) {
  return {
    'Content-Type': 'application/json',
    'X-Auth-User': encodeURIComponent(user),
    'X-Auth-Token': encodeURIComponent(token)
  };
}

async function login(env, user, password, extraHeaders = {}) {
  const passwords = { serezha: '5252', mama: '1111', papa: '2222', vasya: '3333' };
  const res = await worker.fetch(new Request('https://test/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify({ username: user, password: password ?? passwords[user] })
  }), env);
  const body = await res.json();
  return { status: res.status, body, headers: res.headers };
}

async function api(env, method, urlPath, body, user, token, extraHeaders = {}) {
  const headers = {};
  if (user && token) Object.assign(headers, headersFor(user, token));
  else if (body !== undefined) headers['Content-Type'] = 'application/json';
  Object.assign(headers, extraHeaders);
  const res = await worker.fetch(new Request('https://test' + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
  }), env);
  let json = null;
  const txt = await res.text();
  try { json = JSON.parse(txt); } catch {}
  return { status: res.status, body: json, text: txt, headers: res.headers };
}

const kv = makeKV();
const env = makeEnv(kv);
const tokens = {};
for (const u of ['serezha', 'mama', 'papa', 'vasya']) {
  const r = await login(env, u);
  assert.equal(r.status, 200, `login ${u}`);
  assert.equal(r.body.success, true);
  tokens[u] = r.body.token;
}

async function getState(user = 'serezha') {
  const r = await api(env, 'GET', '/api/state', undefined, user, tokens[user]);
  assert.equal(r.status, 200, `GET state -> ${r.status} ${r.text}`);
  assert.equal(r.body._rollback, undefined, '_rollback leaked');
  assert.equal(r.body._version, undefined, '_version leaked');
  return r.body;
}

async function post(payload, user = 'serezha') {
  return api(env, 'POST', '/api/state', payload, user, tokens[user]);
}

// --- auth / defaults / limits ---
{
  const unauthGet = await api(env, 'GET', '/api/state');
  assert.equal(unauthGet.status, 401, 'unauth GET must be 401');
  const unauthHead = await api(env, 'HEAD', '/api/state');
  assert.equal(unauthHead.status, 401, 'unauth HEAD must be 401');
  const h = await api(env, 'GET', '/api/state', undefined, 'serezha', tokens.serezha);
  assert.equal(h.headers.get('Access-Control-Allow-Origin'), null, 'wildcard CORS must be gone');

  const def = await getState();
  for (const k of ['members', 'queue', 'baseQueue', 'stats', 'history', 'debts', 'pendingTakeover', 'activeWash', 'activePing']) {
    assert.ok(k in def, `default state missing ${k}`);
  }
  assert.equal(def.activeWash, null);
  assert.equal(def.activePing, null);

  // token format / old token
  assert.equal(tokens.mama.split(':').length, 3);
  const oldTok = crypto.createHash('sha256').update('mama:1111:family_dish_secret_2026').digest('hex');
  assert.notEqual(tokens.mama, oldTok);
  const oldRes = await api(env, 'GET', '/api/state', undefined, 'mama', oldTok);
  assert.equal(oldRes.status, 401, 'old deterministic token must be rejected');

  // password-only auth rejected
  const pwRes = await worker.fetch(new Request('https://test/api/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-User': 'mama', 'X-Auth-Password': '1111' },
    body: JSON.stringify({ _action: 'ping' })
  }), env);
  assert.equal(pwRes.status, 401, 'X-Auth-Password must not authenticate');
  const pwBodyRes = await api(env, 'POST', '/api/state', { _action: 'ping', _authUser: 'mama', _authPass: '1111' });
  assert.equal(pwBodyRes.status, 401, '_authPass must not authenticate');

  // login body limit
  const huge = await login(env, 'mama', '1111', {});
  assert.equal(huge.status, 200);
  const bigRes = await worker.fetch(new Request('https://test/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'mama', password: '1111', pad: 'x'.repeat(20000) })
  }), env);
  assert.equal(bigRes.status, 413, 'oversized login body must be 413');

  // malformed JSON generic
  const badLogin = await api(env, 'POST', '/api/login', '{broken');
  assert.equal(badLogin.status, 400);
  assert.match(badLogin.text, /Некорректный JSON/);
  assert.doesNotMatch(badLogin.text, /Unexpected|position|token|SyntaxError/i);
  const badState = await api(env, 'POST', '/api/state', '{broken', 'serezha', tokens.serezha);
  assert.equal(badState.status, 400);
  assert.match(badState.text, /Некорректный JSON/);

  // rate limit unknown username
  const statuses = [];
  for (let i = 0; i < 6; i++) {
    const r = await login(env, 'ratelimit_probe', 'x');
    statuses.push(r.status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429], `rate limit statuses ${statuses}`);
  const rl = await login(env, 'ratelimit_probe', 'x');
  assert.equal(rl.headers.get('Retry-After'), '60');
  assert.match(rl.body.error, /Слишком много попыток/);

  // preview empty journal
  const prevEmpty = await api(env, 'POST', '/api/admin/undo', { _action: 'admin_preview' }, 'serezha', tokens.serezha);
  assert.equal(prevEmpty.status, 409, 'fresh preview must be 409');
  const prevNonAdmin = await post({ _action: 'admin_preview' }, 'mama');
  assert.equal(prevNonAdmin.status, 403);
}

// --- wash / server ownership / XSS ---
{
  const before = await getState();
  const duty = before.queue[before.currentQueueIndex];
  const startMs = Date.now();
  const r = await post({
    _action: 'wash',
    queue: ['vasya'],
    stats: { mama: 9999 },
    debts: [{ id: 'evil', fromMemberId: 'papa', toMemberId: 'mama' }],
    pendingTakeover: { skippedBy: 'papa', coveredBy: 'vasya' },
    history: [{
      id: 'evil-id', memberId: 'papa', timestamp: 1, durationMs: 1234,
      note: '  Clean test  ',
      photo: 'data:image/png;base64,AAA" onerror="alert(1)',
      reactions: { love: 5, clap: 5, star: 5 }
    }]
  }, duty);
  assert.equal(r.status, 200, `wash -> ${r.status} ${r.text}`);
  const after = await getState();
  const top = after.history[0];
  assert.notEqual(top.id, 'evil-id');
  assert.equal(typeof top.id, 'number');
  assert.ok(top.timestamp >= startMs);
  assert.equal(top.memberId, duty);
  assert.equal(top.note, 'Clean test');
  assert.equal(top.durationMs, 1234);
  assert.equal(top.photo, null);
  assert.deepEqual(top.reactions, { love: 0, clap: 0, star: 0 });
  assert.equal(after.stats[duty], before.stats[duty] + 1);
  assert.equal(after.stats.mama, before.stats.mama + (duty === 'mama' ? 1 : 0));
  assert.equal(after.queue.length, 4);
  assert.deepEqual(after.debts, []);
  assert.equal(after.pendingTakeover, null);

  const validPhoto = 'data:image/png;base64,iVBORw0KGgo=';
  assert.equal((await post({ _action: 'wash', history: [{ note: 'photo ok', photo: validPhoto }] })).status, 200);
  assert.equal((await getState()).history[0].photo, validPhoto);
  assert.equal((await post({ _action: 'wash', history: [{ note: 'svg', photo: 'data:image/svg+xml;base64,PHN2Zz4=' }] })).status, 200);
  assert.equal((await getState()).history[0].photo, null);
}

// --- undo wash / permissions ---
{
  let base = await getState();
  assert.equal((await post({ _action: 'wash', history: [{ note: 'undo me' }] })).status, 200);
  assert.equal((await getState()).history[0].note, 'undo me');
  assert.equal((await post({ _action: 'undo' })).status, 200);
  assert.deepEqual(await getState(), base);

  assert.equal((await post({ _action: 'reset' })).status, 200);
  assert.equal((await post({ _action: 'reorder', queue: ['mama', 'papa', 'vasya', 'serezha'] })).status, 200);
  base = await getState();
  assert.equal((await post({ _action: 'wash', history: [{ note: 'mama wash' }] }, 'mama')).status, 200);
  assert.equal((await post({ _action: 'undo' }, 'papa')).status, 403);
  assert.equal((await post({ _action: 'undo' }, 'mama')).status, 200);
  assert.deepEqual(await getState(), base);
}

// --- skip history / pendingTakeover / last slot baseQueue reset / undo ---
{
  assert.equal((await post({ _action: 'reset' })).status, 200);
  assert.equal((await post({ _action: 'reorder', queue: ['serezha', 'mama', 'vasya', 'papa'] })).status, 200);
  assert.equal((await post({ _action: 'swap', queue: ['papa', 'mama', 'vasya', 'serezha'] })).status, 200);
  for (let i = 0; i < 3; i++) {
    assert.equal((await post({ _action: 'wash', history: [{ note: `prep ${i}` }] })).status, 200);
  }
  const preSkip = await getState();
  assert.deepEqual(preSkip.queue, ['papa', 'mama', 'vasya', 'serezha']);
  assert.equal(preSkip.currentQueueIndex, 3);
  const r = await post({
    _action: 'skip',
    queue: ['papa', 'mama', 'vasya', 'serezha'],
    debts: [{ id: 'evil', fromMemberId: 'mama', toMemberId: 'papa' }],
    pendingTakeover: { skippedBy: 'papa', coveredBy: 'vasya' }
  });
  assert.equal(r.status, 200, `skip -> ${r.status} ${r.text}`);
  const postSkip = await getState();
  assert.deepEqual(postSkip.queue, ['serezha', 'mama', 'vasya', 'papa']);
  assert.equal(postSkip.currentQueueIndex, 1);
  assert.equal(postSkip.pendingTakeover.skippedBy, 'serezha');
  assert.equal(postSkip.pendingTakeover.coveredBy, 'mama');
  const skipItem = postSkip.history[0];
  assert.equal(skipItem.isSkip, true);
  assert.equal(skipItem.memberId, 'serezha');
  assert.equal(skipItem.debtOwedTo, 'mama');
  assert.equal(typeof skipItem.id, 'number');
  assert.match(skipItem.note, /Пропуск смены/);
  assert.deepEqual(postSkip.debts, []);
  assert.equal((await post({ _action: 'undo' })).status, 200);
  assert.deepEqual(await getState(), preSkip);

  // non-duty skip
  assert.equal((await post({ _action: 'reset' })).status, 200);
  assert.equal((await post({ _action: 'reorder', queue: ['papa', 'mama', 'vasya', 'serezha'] })).status, 200);
  assert.equal((await post({ _action: 'skip' }, 'mama')).status, 403);
  assert.equal((await post({ _action: 'skip' }, 'papa')).status, 200);
}

// --- swap validation / cancel wash ---
{
  assert.equal((await post({ _action: 'reset' })).status, 200);
  assert.equal((await post({ _action: 'reorder', queue: ['serezha', 'mama', 'vasya', 'papa'] })).status, 200);
  for (const bad of [
    ['papa', 'vasya', 'mama', 'serezha'],
    ['serezha', 'vasya', 'mama', 'papa'],
    ['vasya', 'papa', 'mama', 'serezha'],
    ['serezha', 'mama', 'vasya', 'papa']
  ]) {
    assert.equal((await post({ _action: 'swap', queue: bad })).status, 400, `invalid swap ${bad}`);
  }
  assert.equal((await post({ _action: 'swap', queue: ['vasya', 'mama', 'serezha', 'papa'] })).status, 200);
  assert.deepEqual((await getState()).queue, ['vasya', 'mama', 'serezha', 'papa']);

  assert.equal((await post({ _action: 'reset' })).status, 200);
  assert.equal((await post({ _action: 'reorder', queue: ['mama', 'papa', 'vasya', 'serezha'] })).status, 200);
  assert.equal((await post({ _action: 'start_wash' }, 'mama')).status, 200);
  assert.equal((await post({ _action: 'cancel_wash' }, 'papa')).status, 403);
  assert.ok((await getState()).activeWash);
  assert.equal((await post({ _action: 'cancel_wash' }, 'mama')).status, 200);
  assert.equal((await getState()).activeWash, null);
  assert.equal((await post({ _action: 'start_wash', memberId: 'papa' })).status, 200);
  assert.equal((await post({ _action: 'cancel_wash' }, 'mama')).status, 403);
  assert.equal((await post({ _action: 'cancel_wash' }, 'papa')).status, 200);
}

// --- admin preview/restore + journal persists in KV, hidden from GET ---
{
  assert.equal((await post({ _action: 'reset' })).status, 200);
  const base = await getState();
  assert.equal((await post({ _action: 'reorder', queue: ['papa', 'mama', 'vasya', 'serezha'] })).status, 200);
  const p1 = (await api(env, 'POST', '/api/admin/undo', { _action: 'admin_preview' }, 'serezha', tokens.serezha));
  assert.equal(p1.status, 200);
  for (const k of ['version', 'at', 'action', 'count', 'from', 'to']) assert.ok(k in p1.body, `preview missing ${k}`);
  assert.equal(p1.body.action, 'reorder');
  assert.equal(p1.body.from, 'papa');
  assert.equal(p1.body.to, 'serezha');
  assert.equal((await post({ _action: 'ping' }, 'mama')).status, 200);
  const p2 = await api(env, 'POST', '/api/admin/undo', { _action: 'admin_preview' }, 'serezha', tokens.serezha);
  assert.equal(p2.body.action, 'reorder');
  assert.equal(p2.body.count, p1.body.count, 'ping must not add journal entry');
  const wrong = await api(env, 'POST', '/api/admin/undo', { _action: 'admin_restore', version: p2.body.version - 1 }, 'serezha', tokens.serezha);
  assert.equal(wrong.status, 409);
  const ok = await api(env, 'POST', '/api/admin/undo', { _action: 'admin_restore', version: p2.body.version }, 'serezha', tokens.serezha);
  assert.equal(ok.status, 200);
  const restored = await getState();
  for (const k of ['queue', 'baseQueue', 'currentQueueIndex', 'stats', 'history', 'debts', 'pendingTakeover']) {
    assert.deepEqual(restored[k], base[k], `restore mismatch ${k}`);
  }
  assert.equal(restored.activePing.from, 'mama');
  const raw = JSON.parse(kv.data.dish_state);
  assert.ok(Array.isArray(raw._rollback), '_rollback persisted in KV');
  assert.equal(typeof raw._version, 'number', '_version persisted in KV');
  assert.equal(restored._rollback, undefined);
}

// --- ETag/version monotonic + 304 ---
{
  const versions = [];
  for (let i = 0; i < 8; i++) {
    const r = await post({ _action: 'ping' }, 'mama');
    assert.equal(r.status, 200);
    versions.push(Number(r.body.etag.replaceAll('"', '')));
  }
  assert.equal(new Set(versions).size, versions.length, `versions not unique: ${versions}`);
  for (let i = 1; i < versions.length; i++) assert.ok(versions[i] > versions[i - 1], `versions not monotonic: ${versions}`);
  const g = await api(env, 'GET', '/api/state', undefined, 'serezha', tokens.serezha, { 'If-None-Match': `"${versions.at(-1)}"` });
  assert.equal(g.status, 304, 'GET state should honor If-None-Match 304');
}

// --- KV missing / put failure ---
{
  const noKv = {};
  const loginNoKv = await login(noKv, 'mama');
  assert.equal(loginNoKv.status, 200);
  const noKvTok = loginNoKv.body.token;
  const getNoKv = await api(noKv, 'GET', '/api/state', undefined, 'mama', noKvTok);
  assert.equal(getNoKv.status, 503);
  const postNoKv = await api(noKv, 'POST', '/api/state', { _action: 'ping' }, 'mama', noKvTok);
  assert.equal(postNoKv.status, 503);

  kv.failPut = true;
  const prev = await getState();
  const fail = await post({ _action: 'ping' }, 'mama');
  assert.equal(fail.status, 500, `KV put failure must be 500, got ${fail.status}`);
  assert.equal(fail.text.includes('KV put failure'), false, 'KV error leaked');
  kv.failPut = false;
  assert.deepEqual(await getState(), prev, 'state changed after failed KV put');
}

// --- token expiry ---
{
  const expEnv = makeEnv(makeKV(), { DISH_TOKEN_TTL_MS: '120' });
  const r = await login(expEnv, 'mama');
  assert.equal(r.status, 200);
  const etok = r.body.token;
  const fresh = await api(expEnv, 'GET', '/api/state', undefined, 'mama', etok);
  assert.equal(fresh.status, 200);
  await new Promise(res => setTimeout(res, 250));
  const expired = await api(expEnv, 'GET', '/api/state', undefined, 'mama', etok);
  assert.equal(expired.status, 401, 'expired token must be 401');
}

console.log('✅ WORKER AUDIT FIX TESTS PASSED');
