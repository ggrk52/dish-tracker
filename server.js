// ==========================================
// ЧИСТАЯ ТАРЕЛКА — Сервер для Raspberry Pi (Node.js)
// Система семейных аккаунтов (Админ: Серёжа)
// In-Memory + ETag 304 + Fast Cache + Journal
// ==========================================

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const DATA_FILE = path.join(__dirname, 'data.json');
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const AUTH_SECRET = process.env.DISH_AUTH_SECRET || 'family_dish_secret_2026';
const TOKEN_TTL_MS = (() => {
  const n = parseInt(process.env.DISH_TOKEN_TTL_MS, 10);
  return Number.isFinite(n) && n >= 0 ? n : 2592000000;
})();
const MAINTENANCE_FILE = path.join(__dirname, 'maintenance.flag');

function isMaintenanceMode() {
  return fs.existsSync(MAINTENANCE_FILE);
}

// Семейные аккаунты
const ACCOUNTS = {
  serezha: {
    username: 'serezha',
    password: process.env.DISH_SEREZHA_PASSWORD || '5252',
    name: 'Серёжа',
    role: 'admin',
    avatar: '👦'
  },
  mama: {
    username: 'mama',
    password: process.env.DISH_MAMA_PASSWORD || '1111',
    name: 'Мама',
    role: 'member',
    avatar: '👩'
  },
  papa: {
    username: 'papa',
    password: process.env.DISH_PAPA_PASSWORD || '2222',
    name: 'Папа',
    role: 'member',
    avatar: '👨'
  },
  vasya: {
    username: 'vasya',
    password: process.env.DISH_VASYA_PASSWORD || '3333',
    name: 'Вася',
    role: 'member',
    avatar: '🧒'
  }
};

function generateToken(username) {
  const acc = ACCOUNTS[username];
  if (!acc) return '';
  const expiresAt = Date.now() + TOKEN_TTL_MS;
  const digest = crypto
    .createHash('sha256')
    .update(`${username}:${expiresAt}:${acc.password}:${AUTH_SECRET}`)
    .digest('hex');
  return `${username}:${expiresAt}:${digest}`;
}

function verifyToken(username, token) {
  const acc = ACCOUNTS[username];
  if (!acc || typeof token !== 'string' || !token) return null;
  const parts = token.split(':');
  if (parts.length !== 3) return null;
  const [tokenUser, expStr, digest] = parts;
  if (tokenUser !== username) return null;
  if (!/^\d+$/.test(expStr)) return null;
  const expiresAt = Number(expStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
  const expected = crypto
    .createHash('sha256')
    .update(`${username}:${expiresAt}:${acc.password}:${AUTH_SECRET}`)
    .digest('hex');
  if (digest.length !== expected.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(expected))) return null;
  } catch (e) {
    return null;
  }
  return acc;
}

function verifyRequestAuth(headers, bodyObj) {
  let user = (headers && headers['x-auth-user']) || '';
  let token = (headers && headers['x-auth-token']) || '';
  if (user) {
    try { user = decodeURIComponent(user); } catch (e) {}
  }
  if (token) {
    try { token = decodeURIComponent(token); } catch (e) {}
  }

  if ((!user || !token) && bodyObj && typeof bodyObj === 'object') {
    if (!user) user = bodyObj._authUser || '';
    if (!token) token = bodyObj._authToken || '';
  }

  user = String(user || '').trim().toLowerCase();
  token = String(token || '');
  if (!user || !token) return null;
  return verifyToken(user, token);
}

// ---------- Defaults & normalization ----------

const DEFAULT_MEMBERS = {
  mama: { id: 'mama', name: 'Мама', role: 'Мама', avatar: '👩', color: '#ec4899', title: 'Хранительница очага' },
  papa: { id: 'papa', name: 'Папа', role: 'Папа', avatar: '👨', color: '#0284c7', title: 'Гроза сковородок' },
  serezha: { id: 'serezha', name: 'Серёжа', role: 'Сын', avatar: '👦', color: '#10b981', title: 'Мастер мыльной пены' },
  vasya: { id: 'vasya', name: 'Вася', role: 'Сын', avatar: '🧒', color: '#f59e0b', title: 'Повелитель тарелок' }
};
const DEFAULT_QUEUE = ['serezha', 'mama', 'vasya', 'papa'];

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function makeDefaultState() {
  return {
    members: deepClone(DEFAULT_MEMBERS),
    baseQueue: [...DEFAULT_QUEUE],
    queue: [...DEFAULT_QUEUE],
    currentQueueIndex: 0,
    dutyStartedAt: 0,
    stats: { mama: 0, papa: 0, serezha: 0, vasya: 0 },
    history: [],
    debts: [],
    pendingTakeover: null,
    activeWash: null,
    activePing: null
  };
}

const PHOTO_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_PHOTO_LENGTH = 4 * 1024 * 1024;

function validatePhoto(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length > MAX_PHOTO_LENGTH) return null;
  if (!PHOTO_RE.test(raw)) return null;
  return raw;
}

function sanitizeNote(raw) {
  if (raw == null) return '';
  return String(raw).trim().slice(0, 500);
}

function sanitizeDuration(raw) {
  const n = typeof raw === 'number' ? raw : parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER);
}

function sanitizeReactions(raw) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const toInt = (v) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? Math.min(n, Number.MAX_SAFE_INTEGER) : 0;
  };
  return { love: toInt(src.love), clap: toInt(src.clap), star: toInt(src.star) };
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function sanitizeHistoryItem(item) {
  const out = deepClone(item);
  out.photo = validatePhoto(out.photo);
  if (out.note != null) out.note = String(out.note).trim().slice(0, 500);
  if (out.durationMs !== undefined) out.durationMs = sanitizeDuration(out.durationMs);
  if (out.reactions !== undefined) out.reactions = sanitizeReactions(out.reactions);
  return out;
}

function sanitizeHistory(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((h) => isPlainObject(h))
    .slice(0, 200)
    .map(sanitizeHistoryItem);
}

function normalizeState(data) {
  const base = makeDefaultState();
  if (!isPlainObject(data)) return base;

  const out = {};
  out.members = (isPlainObject(data.members) && Object.keys(data.members).length > 0)
    ? deepClone(data.members)
    : base.members;

  const validStringArray = (arr) => Array.isArray(arr) && arr.every((x) => typeof x === 'string');
  out.queue = validStringArray(data.queue) ? data.queue.slice() : base.queue;
  out.baseQueue = (validStringArray(data.baseQueue) && data.baseQueue.length === out.queue.length)
    ? data.baseQueue.slice()
    : out.queue.slice();

  let idx = Number(data.currentQueueIndex);
  idx = Number.isFinite(idx) ? Math.floor(idx) : 0;
  if (out.queue.length === 0) idx = 0;
  else idx = Math.max(0, Math.min(out.queue.length - 1, idx));
  out.currentQueueIndex = idx;

  const ds = Number(data.dutyStartedAt);
  out.dutyStartedAt = Number.isFinite(ds) && ds >= 0 ? ds : 0;

  const stats = {};
  const srcStats = isPlainObject(data.stats) ? data.stats : {};
  for (const mid of Object.keys(out.members)) {
    const v = Number(srcStats[mid]);
    stats[mid] = Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  }
  out.stats = stats;

  out.history = data.history !== undefined ? sanitizeHistory(data.history) : [];
  out.debts = Array.isArray(data.debts) ? data.debts.filter((d) => isPlainObject(d)).map(deepClone) : [];
  out.pendingTakeover = isPlainObject(data.pendingTakeover) ? deepClone(data.pendingTakeover) : null;
  out.activeWash = isPlainObject(data.activeWash) ? deepClone(data.activeWash) : null;
  out.activePing = isPlainObject(data.activePing) ? deepClone(data.activePing) : null;
  return out;
}

// ---------- Effective duty ----------

function getDutyInfo(state) {
  const q = Array.isArray(state.queue) ? state.queue : [];
  if (q.length === 0) {
    return {
      idx: 0, scheduledId: null, dutyMemberId: null,
      isCovering: false, coveringFor: null,
      isDebtWorkoff: false, debtId: null, debtItem: null
    };
  }
  let idx = Number(state.currentQueueIndex);
  idx = Number.isFinite(idx) ? Math.floor(idx) : 0;
  idx = Math.max(0, Math.min(q.length - 1, idx));
  const scheduledId = q[idx] != null ? q[idx] : null;

  const pt = state.pendingTakeover;
  if (isPlainObject(pt) && scheduledId !== null && pt.coveredBy === scheduledId) {
    return {
      idx, scheduledId, dutyMemberId: scheduledId,
      isCovering: true, coveringFor: pt.skippedBy != null ? pt.skippedBy : null,
      isDebtWorkoff: false, debtId: null, debtItem: null
    };
  }

  const debts = Array.isArray(state.debts) ? state.debts : [];
  if (scheduledId !== null) {
    const debt = debts.find((d) => isPlainObject(d) && d.toMemberId === scheduledId);
    if (debt) {
      return {
        idx, scheduledId,
        dutyMemberId: debt.fromMemberId != null ? debt.fromMemberId : scheduledId,
        isCovering: false, coveringFor: null,
        isDebtWorkoff: true, debtId: debt.id, debtItem: debt
      };
    }
  }

  return {
    idx, scheduledId, dutyMemberId: scheduledId,
    isCovering: false, coveringFor: null,
    isDebtWorkoff: false, debtId: null, debtItem: null
  };
}

function effectiveDutyId(state) {
  return getDutyInfo(state).dutyMemberId;
}

function nextHistoryId(now, history) {
  const ids = new Set((history || []).map((h) => h && h.id));
  let id = now;
  while (ids.has(id)) id += 1;
  return id;
}

// ---------- State cache / persistence / journal ----------

let memoryState = null;
let journal = [];
let stateVersion = Date.now();
let stateEtag = `"${stateVersion}"`;
let stateJsonStr = '';
let stateJsonBuffer = Buffer.from('{}');

function writeStateAtomic(diskObj) {
  const tmp = DATA_FILE + '.tmp';
  const json = JSON.stringify(diskObj, null, 2);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, json, 'utf8');
    try { fs.fsyncSync(fd); } catch (e) {}
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    throw e;
  }
}

function rebuildCache(state) {
  stateJsonStr = JSON.stringify(state);
  stateJsonBuffer = Buffer.from(stateJsonStr);
}

function loadStateFromDisk() {
  if (fs.existsSync(DATA_FILE)) {
    let corrupt = false;
    let parsed = null;
    try {
      const raw = fs.readFileSync(DATA_FILE, 'utf-8');
      parsed = JSON.parse(raw);
      if (!isPlainObject(parsed) || !parsed.queue || !parsed.members) {
        corrupt = true;
      }
    } catch (e) {
      console.error('Ошибка загрузки data.json:', e.message);
      corrupt = true;
    }

    if (corrupt) {
      const backupPath = `${DATA_FILE}.corrupt.${Date.now()}`;
      try {
        fs.renameSync(DATA_FILE, backupPath);
        console.error(`Повреждённый data.json сохранён как ${backupPath}`);
      } catch (e) {
        console.error('Не удалось переименовать повреждённый data.json, файл оставлен без изменений:', e.message);
        const defaults = makeDefaultState();
        journal = [];
        rebuildCache(defaults);
        return defaults;
      }
      // File moved aside -> write defaults below
      const defaults = makeDefaultState();
      journal = [];
      try {
        writeStateAtomic({ ...deepClone(defaults), _rollback: [] });
      } catch (e) {
        console.error('Ошибка записи data.json:', e.message);
      }
      rebuildCache(defaults);
      return defaults;
    }

    // Valid data loaded
    let loadedJournal = [];
    if (Array.isArray(parsed._rollback)) {
      loadedJournal = parsed._rollback.filter((e) => isPlainObject(e)).slice(-20);
    }
    const visible = { ...parsed };
    delete visible._rollback;
    delete visible._version;
    const normalized = normalizeState(visible);
    journal = loadedJournal;
    rebuildCache(normalized);
    return normalized;
  }

  // File missing -> defaults and persist
  const defaults = makeDefaultState();
  journal = [];
  try {
    writeStateAtomic({ ...deepClone(defaults), _rollback: [] });
  } catch (e) {
    console.error('Ошибка записи data.json:', e.message);
  }
  rebuildCache(defaults);
  return defaults;
}

function getOrCreateState() {
  if (memoryState) return memoryState;
  memoryState = loadStateFromDisk();
  return memoryState;
}

function snapshotVisible(state) {
  const snap = deepClone(state);
  delete snap._rollback;
  delete snap._version;
  if (Array.isArray(snap.history)) {
    for (const h of snap.history) {
      if (h && typeof h === 'object') h.photo = null;
    }
  }
  return snap;
}

function enforceJournalCaps(j) {
  while (j.length > 20) j.shift();
  while (j.length > 0 && Buffer.byteLength(JSON.stringify(j), 'utf8') > 8000000) {
    j.shift();
  }
}

function persistAndCommit(draft, nextJournal, newVersion) {
  const diskObj = { ...draft, _rollback: nextJournal };
  writeStateAtomic(diskObj);
  memoryState = draft;
  journal = nextJournal;
  stateVersion = newVersion;
  stateEtag = `"${newVersion}"`;
  rebuildCache(draft);
}

// opts: { record: bool, action: string, prevState: object, by: string }
function finalizeChange(draft, nextJournal, opts) {
  const newVersion = Math.max(Date.now(), stateVersion + 1);
  let j = Array.isArray(nextJournal) ? nextJournal : journal.slice();
  if (opts && opts.record) {
    const changed = JSON.stringify(opts.prevState) !== JSON.stringify(draft);
    if (changed) {
      const before = snapshotVisible(opts.prevState);
      j = j.concat([{
        at: newVersion,
        action: opts.action,
        before,
        by: opts.by
      }]);
      enforceJournalCaps(j);
    }
  }
  persistAndCommit(draft, j, newVersion);
  return { success: true, etag: stateEtag };
}

function restoreFromBefore(before, current) {
  const restored = normalizeState(deepClone(before));
  restored.activePing = isPlainObject(current.activePing) ? deepClone(current.activePing) : null;

  const liveById = new Map();
  for (const h of (Array.isArray(current.history) ? current.history : [])) {
    if (h && h.id != null) liveById.set(h.id, h);
  }
  if (Array.isArray(restored.history)) {
    for (const h of restored.history) {
      if (h && liveById.has(h.id)) {
        const live = liveById.get(h.id);
        h.photo = live.photo != null ? live.photo : null;
        if (isPlainObject(live.reactions)) h.reactions = sanitizeReactions(live.reactions);
      }
    }
  }
  return restored;
}

// ---------- Login rate limiting ----------

const LOGIN_WINDOW_MS = 60000;
const LOGIN_MAX_FAILURES = 5;
const loginFailures = new Map();

function pruneLoginFailures(key, now) {
  const arr = loginFailures.get(key);
  if (!arr) return [];
  const fresh = arr.filter((t) => now - t < LOGIN_WINDOW_MS);
  if (fresh.length > 0) loginFailures.set(key, fresh);
  else loginFailures.delete(key);
  return fresh;
}

function isLoginRateLimited(key, now) {
  return pruneLoginFailures(key, now).length >= LOGIN_MAX_FAILURES;
}

function recordLoginFailure(key, now) {
  const fresh = pruneLoginFailures(key, now);
  fresh.push(now);
  loginFailures.set(key, fresh);
  if (loginFailures.size > 2000) {
    for (const k of loginFailures.keys()) {
      if (!pruneLoginFailures(k, now).length) loginFailures.delete(k);
      if (loginFailures.size <= 1000) break;
    }
  }
}

// ---------- HTTP helpers ----------

function sendJson(res, status, obj, extraHeaders) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    ...(extraHeaders || {})
  });
  res.end(buf);
}

function readLimitedBody(req, res, limit, limitStatus, limitError) {
  return new Promise((resolve) => {
    let finished = false;
    const fail = () => {
      if (finished) return;
      finished = true;
      sendJson(res, limitStatus, { error: limitError });
      try { req.resume(); } catch (e) {}
      resolve(null);
    };

    const contentLength = parseInt(req.headers['content-length'], 10);
    if (Number.isFinite(contentLength) && contentLength > limit) {
      fail();
      return;
    }

    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      if (finished) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > limit) {
        fail();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (finished) return;
      finished = true;
      if (total > limit) {
        sendJson(res, limitStatus, { error: limitError });
        resolve(null);
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });

    req.on('error', () => {
      if (finished) return;
      finished = true;
      resolve(null);
    });
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json'
};

function getLocalIp() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return '127.0.0.1';
}

const ADMIN_FORBIDDEN_MSG = 'Управлять очередью и настройками может только Серёжа (Администратор)';
const KNOWN_ACTIONS = new Set([
  'reaction', 'ping', 'start_wash', 'cancel_wash', 'wash', 'wash_done',
  'undo', 'skip', 'swap', 'reorder', 'reset', 'admin_preview', 'admin_restore'
]);

// ---------- POST /api/state handler core ----------

function handleStateAction(res, parsedState, acc, pathname) {
  const isAdmin = acc.role === 'admin';
  const authUser = acc.username;
  const action = typeof parsedState._action === 'string' ? parsedState._action : '';

  if (pathname === '/api/admin/undo' && action !== 'admin_preview' && action !== 'admin_restore') {
    sendJson(res, 400, { error: 'Некорректное действие' });
    return;
  }

  let currState;
  try {
    currState = getOrCreateState();
  } catch (e) {
    console.error('Ошибка загрузки состояния:', e && e.message);
    sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
    return;
  }

  const draft = deepClone(currState);
  const now = Date.now();
  const dutyInfo = getDutyInfo(draft);

  // reaction
  if (action === 'reaction') {
    const clientHist = Array.isArray(parsedState.history) ? parsedState.history : [];
    const clientMap = new Map();
    for (const item of clientHist) {
      if (item && item.id != null) clientMap.set(item.id, item);
    }
    if (Array.isArray(draft.history)) {
      for (const hItem of draft.history) {
        if (!clientMap.has(hItem.id)) continue;
        const cItem = clientMap.get(hItem.id);
        const cReactions = cItem && cItem.reactions;
        if (isPlainObject(cReactions)) {
          const current = isPlainObject(hItem.reactions) ? hItem.reactions : { love: 0, clap: 0, star: 0 };
          hItem.reactions = {
            love: Math.max(current.love || 0, sanitizeReactions(cReactions).love),
            clap: Math.max(current.clap || 0, sanitizeReactions(cReactions).clap),
            star: Math.max(current.star || 0, sanitizeReactions(cReactions).star)
          };
        }
      }
    }
    try {
      finalizeChange(draft, null, { record: false, action: 'reaction', prevState: currState, by: authUser });
    } catch (e) {
      console.error('Ошибка сохранения data.json:', e && e.message);
      sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      return;
    }
    sendJson(res, 200, { success: true, etag: stateEtag });
    return;
  }

  // ping
  if (action === 'ping') {
    draft.activePing = {
      from: authUser,
      to: dutyInfo.dutyMemberId,
      timestamp: now
    };
    try {
      finalizeChange(draft, null, { record: false, action: 'ping', prevState: currState, by: authUser });
    } catch (e) {
      console.error('Ошибка сохранения data.json:', e && e.message);
      sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      return;
    }
    sendJson(res, 200, { success: true, etag: stateEtag });
    return;
  }

  // start_wash
  if (action === 'start_wash') {
    if (!isAdmin && authUser !== dutyInfo.dutyMemberId) {
      sendJson(res, 403, { error: 'Включить таймер помывки может только дежурный' });
      return;
    }
    const requested = parsedState.memberId;
    const memberId = (isAdmin && typeof requested === 'string' && draft.members && draft.members[requested])
      ? requested
      : (dutyInfo.dutyMemberId || authUser);
    draft.activeWash = { memberId, startedAt: now };
    try {
      finalizeChange(draft, null, { record: true, action: 'start_wash', prevState: currState, by: authUser });
    } catch (e) {
      console.error('Ошибка сохранения data.json:', e && e.message);
      sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      return;
    }
    sendJson(res, 200, { success: true, etag: stateEtag });
    return;
  }

  // cancel_wash
  if (action === 'cancel_wash') {
    const cancelMsg = 'Остановить таймер помывки может только дежурный';
    if (isPlainObject(draft.activeWash)) {
      if (!isAdmin && authUser !== draft.activeWash.memberId) {
        sendJson(res, 403, { error: cancelMsg });
        return;
      }
    } else {
      if (!isAdmin && authUser !== dutyInfo.dutyMemberId) {
        sendJson(res, 403, { error: cancelMsg });
        return;
      }
    }
    draft.activeWash = null;
    try {
      finalizeChange(draft, null, { record: true, action: 'cancel_wash', prevState: currState, by: authUser });
    } catch (e) {
      console.error('Ошибка сохранения data.json:', e && e.message);
      sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      return;
    }
    sendJson(res, 200, { success: true, etag: stateEtag });
    return;
  }

  // wash / wash_done
  if (action === 'wash' || action === 'wash_done') {
    if (!isAdmin && authUser !== dutyInfo.dutyMemberId) {
      const dutyId = dutyInfo.dutyMemberId || dutyInfo.scheduledId;
      const currDutyName = (dutyId && draft.members && draft.members[dutyId]) ? draft.members[dutyId].name : 'дежурного';
      sendJson(res, 403, { error: `Сейчас очередь дежурить: ${currDutyName}. Отметить помывку может только он(а)` });
      return;
    }

    const clientHist = Array.isArray(parsedState.history) ? parsedState.history : [];
    const newItem = isPlainObject(clientHist[0]) ? clientHist[0] : {};

    let washer = dutyInfo.dutyMemberId || authUser;
    if (isAdmin && typeof parsedState.memberId === 'string' && draft.members && draft.members[parsedState.memberId]) {
      washer = parsedState.memberId;
    }

    const photoVal = validatePhoto(newItem.photo);
    const durationMs = sanitizeDuration(newItem.durationMs);
    let noteVal = sanitizeNote(newItem.note);

    if (!noteVal) {
      if (dutyInfo.isDebtWorkoff) {
        const schedName = (dutyInfo.scheduledId && draft.members && draft.members[dutyInfo.scheduledId])
          ? draft.members[dutyInfo.scheduledId].name
          : (dutyInfo.scheduledId || '');
        noteVal = `Отработка долга: возврат смены за ${schedName} 🤝✨`;
      } else if (dutyInfo.isCovering) {
        const coverName = (dutyInfo.coveringFor && draft.members && draft.members[dutyInfo.coveringFor])
          ? draft.members[dutyInfo.coveringFor].name
          : (dutyInfo.coveringFor || '');
        noteVal = `Выручка смены: помыто за ${coverName} (долг начислен) 🛡️🧼`;
      }
    }

    if (!Array.isArray(draft.history)) draft.history = [];
    const entry = {
      id: nextHistoryId(now, draft.history),
      memberId: washer,
      timestamp: now,
      durationMs,
      note: noteVal,
      isDebtWorkoff: !!dutyInfo.isDebtWorkoff,
      isCovering: !!dutyInfo.isCovering,
      photo: photoVal,
      reactions: { love: 0, clap: 0, star: 0 }
    };
    if (dutyInfo.isDebtWorkoff) {
      entry.paidDebtTo = dutyInfo.scheduledId || null;
    }
    draft.history.unshift(entry);
    if (draft.history.length > 200) draft.history.length = 200;

    if (!isPlainObject(draft.stats)) draft.stats = {};
    const prevStat = Number(draft.stats[washer]);
    draft.stats[washer] = (Number.isFinite(prevStat) && prevStat > 0 ? Math.floor(prevStat) : 0) + 1;

    // Debt / cover settlement server-side
    if (dutyInfo.isDebtWorkoff) {
      if (!Array.isArray(draft.debts)) draft.debts = [];
      let removed = false;
      if (dutyInfo.debtItem && dutyInfo.debtItem.id !== undefined) {
        const byId = draft.debts.findIndex((d) => isPlainObject(d) && d.id === dutyInfo.debtItem.id);
        if (byId !== -1) {
          draft.debts.splice(byId, 1);
          removed = true;
        }
      }
      if (!removed) {
        const byTo = draft.debts.findIndex((d) => isPlainObject(d) && d.toMemberId === dutyInfo.scheduledId);
        if (byTo !== -1) draft.debts.splice(byTo, 1);
      }
    } else if (dutyInfo.isCovering) {
      if (!Array.isArray(draft.debts)) draft.debts = [];
      const pt = draft.pendingTakeover;
      draft.debts.push({
        id: now,
        fromMemberId: isPlainObject(pt) ? pt.skippedBy : null,
        toMemberId: washer,
        createdAt: now
      });
      draft.pendingTakeover = null;
    }

    // Queue rotation
    const currQ = Array.isArray(draft.queue) ? draft.queue : [];
    const idx = dutyInfo.idx;
    if (currQ.length > 0) {
      if (idx >= currQ.length - 1) {
        const completedMember = currQ[idx];
        const baseQ = draft.baseQueue;
        if (Array.isArray(baseQ) && baseQ.length === currQ.length) {
          draft.queue = [...baseQ];
          const basePos = baseQ.indexOf(completedMember);
          draft.currentQueueIndex = basePos >= 0 ? (basePos + 1) % baseQ.length : 0;
        } else {
          draft.currentQueueIndex = 0;
        }
      } else {
        draft.currentQueueIndex = idx + 1;
      }
    }

    draft.activeWash = null;
    draft.activePing = null;
    draft.dutyStartedAt = now;

    try {
      finalizeChange(draft, null, { record: true, action, prevState: currState, by: authUser });
    } catch (e) {
      console.error('Ошибка сохранения data.json:', e && e.message);
      sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      return;
    }
    sendJson(res, 200, { success: true, etag: stateEtag });
    return;
  }

  // undo
  if (action === 'undo') {
    if (journal.length === 0) {
      sendJson(res, 400, { error: 'Нет записей о помывке для отмены' });
      return;
    }
    const entry = journal[journal.length - 1];
    const allowed = isAdmin || (entry.by && entry.by === authUser);
    if (!allowed) {
      sendJson(res, 403, { error: 'Отменить помывку может только тот, кто помыл, или Серёжа (Администратор)' });
      return;
    }
    const restored = restoreFromBefore(entry.before, currState);
    const nextJournal = journal.slice(0, -1);
    try {
      finalizeChange(restored, nextJournal, { record: false, action: 'undo', prevState: currState, by: authUser });
    } catch (e) {
      console.error('Ошибка сохранения data.json:', e && e.message);
      sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      return;
    }
    sendJson(res, 200, { success: true, etag: stateEtag });
    return;
  }

  // skip
  if (action === 'skip') {
    if (!isAdmin && authUser !== dutyInfo.dutyMemberId) {
      sendJson(res, 403, { error: 'Пропустить или передать очередь может только текущий дежурный или Серёжа (Администратор)' });
      return;
    }
    if (dutyInfo.isDebtWorkoff) {
      sendJson(res, 400, { error: 'Нельзя пропустить отработку долга' });
      return;
    }

    const currQ = Array.isArray(draft.queue) ? draft.queue : [];
    const idx = dutyInfo.idx;
    const skipped = dutyInfo.scheduledId;

    if (currQ.length > 0 && skipped !== null) {
      let nextIdx;
      let nextMember;
      const baseQ = draft.baseQueue;
      if (idx >= currQ.length - 1 && Array.isArray(baseQ) && baseQ.length === currQ.length) {
        draft.queue = [...baseQ];
        nextIdx = (baseQ.indexOf(skipped) + 1) % baseQ.length;
        nextMember = baseQ[nextIdx];
      } else {
        nextIdx = (idx + 1) % currQ.length;
        nextMember = currQ[nextIdx];
      }

      draft.pendingTakeover = {
        skippedBy: skipped,
        coveredBy: nextMember,
        timestamp: now
      };

      const nextName = (nextMember && draft.members && draft.members[nextMember])
        ? draft.members[nextMember].name : (nextMember || '');
      const skippedName = (skipped && draft.members && draft.members[skipped])
        ? draft.members[skipped].name : (skipped || '');

      if (!Array.isArray(draft.history)) draft.history = [];
      const historyEntry = {
        id: nextHistoryId(now, draft.history),
        memberId: skipped,
        timestamp: now,
        isSkip: true,
        debtOwedTo: nextMember,
        note: `⏩ Пропуск смены: ${nextName} выручает ${skippedName} (будет записан долг) ⚠️`
      };
      draft.history.unshift(historyEntry);
      if (draft.history.length > 200) draft.history.length = 200;

      draft.currentQueueIndex = nextIdx;
    }
    draft.dutyStartedAt = now;

    try {
      finalizeChange(draft, null, { record: true, action: 'skip', prevState: currState, by: authUser });
    } catch (e) {
      console.error('Ошибка сохранения data.json:', e && e.message);
      sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      return;
    }
    sendJson(res, 200, { success: true, etag: stateEtag });
    return;
  }

  // swap
  if (action === 'swap') {
    if (!isAdmin && authUser !== dutyInfo.dutyMemberId) {
      sendJson(res, 403, { error: 'Пропустить или передать очередь может только текущий дежурный или Серёжа (Администратор)' });
      return;
    }
    const currQ = Array.isArray(draft.queue) ? draft.queue : [];
    const clientQ = parsedState.queue;
    const swapErr = { error: 'Некорректный обмен: можно поменять только текущего дежурного' };

    if (!Array.isArray(clientQ) || clientQ.length !== currQ.length) {
      sendJson(res, 400, swapErr);
      return;
    }
    for (const m of clientQ) {
      if (typeof m !== 'string' || !draft.members || !draft.members[m]) {
        sendJson(res, 400, swapErr);
        return;
      }
    }
    const sortedCurr = [...currQ].sort().join(',');
    const sortedClient = [...clientQ].sort().join(',');
    if (sortedCurr !== sortedClient) {
      sendJson(res, 400, swapErr);
      return;
    }
    const diffIdx = [];
    for (let i = 0; i < currQ.length; i++) {
      if (clientQ[i] !== currQ[i]) diffIdx.push(i);
    }
    const idx = dutyInfo.idx;
    if (diffIdx.length !== 2 || !diffIdx.includes(idx)) {
      sendJson(res, 400, swapErr);
      return;
    }
    const [i, j] = diffIdx;
    if (!(clientQ[i] === currQ[j] && clientQ[j] === currQ[i])) {
      sendJson(res, 400, swapErr);
      return;
    }

    if (!Array.isArray(draft.baseQueue) || draft.baseQueue.length !== currQ.length) {
      draft.baseQueue = [...currQ];
    }
    draft.queue = [...clientQ];
    draft.dutyStartedAt = now;

    try {
      finalizeChange(draft, null, { record: true, action: 'swap', prevState: currState, by: authUser });
    } catch (e) {
      console.error('Ошибка сохранения data.json:', e && e.message);
      sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      return;
    }
    sendJson(res, 200, { success: true, etag: stateEtag });
    return;
  }

  // reorder
  if (action === 'reorder') {
    if (!isAdmin) {
      sendJson(res, 403, { error: ADMIN_FORBIDDEN_MSG });
      return;
    }
    const currQ = Array.isArray(draft.queue) ? draft.queue : [];
    const clientQ = parsedState.queue;
    if (!Array.isArray(clientQ) ||
        !clientQ.every((m) => typeof m === 'string') ||
        [...clientQ].sort().join(',') !== [...currQ].sort().join(',')) {
      sendJson(res, 400, { error: 'Некорректная очередь' });
      return;
    }
    draft.baseQueue = [...clientQ];
    draft.queue = [...clientQ];
    draft.currentQueueIndex = 0;
    draft.dutyStartedAt = now;

    try {
      finalizeChange(draft, null, { record: true, action: 'reorder', prevState: currState, by: authUser });
    } catch (e) {
      console.error('Ошибка сохранения data.json:', e && e.message);
      sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      return;
    }
    sendJson(res, 200, { success: true, etag: stateEtag });
    return;
  }

  // reset
  if (action === 'reset') {
    if (!isAdmin) {
      sendJson(res, 403, { error: ADMIN_FORBIDDEN_MSG });
      return;
    }
    const fresh = makeDefaultState();
    try {
      finalizeChange(fresh, null, { record: true, action: 'reset', prevState: currState, by: authUser });
    } catch (e) {
      console.error('Ошибка сохранения data.json:', e && e.message);
      sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      return;
    }
    sendJson(res, 200, { success: true, etag: stateEtag });
    return;
  }

  // admin_preview
  if (action === 'admin_preview') {
    if (!isAdmin) {
      sendJson(res, 403, { error: ADMIN_FORBIDDEN_MSG });
      return;
    }
    if (journal.length === 0) {
      sendJson(res, 409, { error: 'Нет записей для отмены' });
      return;
    }
    const entry = journal[journal.length - 1];
    sendJson(res, 200, {
      version: stateVersion,
      at: entry.at,
      action: entry.action,
      count: journal.length,
      from: effectiveDutyId(currState),
      to: effectiveDutyId(entry.before)
    });
    return;
  }

  // admin_restore
  if (action === 'admin_restore') {
    if (!isAdmin) {
      sendJson(res, 403, { error: ADMIN_FORBIDDEN_MSG });
      return;
    }
    if (journal.length === 0 || parsedState.version !== stateVersion) {
      sendJson(res, 409, { error: 'Состояние уже изменилось, обновите страницу' });
      return;
    }
    const entry = journal[journal.length - 1];
    const restored = restoreFromBefore(entry.before, currState);
    const nextJournal = journal.slice(0, -1);
    try {
      finalizeChange(restored, nextJournal, { record: false, action: 'admin_restore', prevState: currState, by: authUser });
    } catch (e) {
      console.error('Ошибка сохранения data.json:', e && e.message);
      sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      return;
    }
    sendJson(res, 200, { success: true, etag: stateEtag });
    return;
  }

  // Unknown / admin full update
  if (!isAdmin) {
    sendJson(res, 403, { error: ADMIN_FORBIDDEN_MSG });
    return;
  }

  // Admin full state update: strip all "_" prefixed keys, merge over defaults, normalize
  const clean = {};
  for (const key of Object.keys(parsedState)) {
    if (key.startsWith('_')) continue;
    clean[key] = parsedState[key];
  }
  const merged = normalizeState(clean);
  const updateAction = action || 'update';

  try {
    finalizeChange(merged, null, { record: true, action: updateAction, prevState: currState, by: authUser });
  } catch (e) {
    console.error('Ошибка сохранения data.json:', e && e.message);
    sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
    return;
  }
  sendJson(res, 200, { success: true, etag: stateEtag });
}

// ---------- HTTP server ----------

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('400 Bad Request');
    return;
  }

  // 0. Maintenance Mode Interceptor
  if (isMaintenanceMode()) {
    if (url.pathname.startsWith('/api/')) {
      const payload = Buffer.from(JSON.stringify({
        maintenance: true,
        error: 'Ведутся технические работы. Сервер временно недоступен.'
      }));
      res.writeHead(503, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Retry-After': '5',
        'Content-Length': payload.length
      });
      res.end(payload);
      return;
    }

    const maintenancePath = path.join(PUBLIC_DIR, 'maintenance.html');
    if ((url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/maintenance.html') && fs.existsSync(maintenancePath)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate'
      });
      fs.createReadStream(maintenancePath).pipe(res);
      return;
    }
  }

  // 1. API: Get Current Master State (ETag 304 + In-Memory)
  if (url.pathname === '/api/state' && (req.method === 'GET' || req.method === 'HEAD')) {
    const acc = verifyRequestAuth(req.headers, null);
    if (!acc) {
      sendJson(res, 401, { error: 'Требуется авторизация. Пожалуйста, войдите в аккаунт' });
      return;
    }

    try {
      getOrCreateState();
    } catch (e) {
      console.error('Ошибка загрузки состояния:', e && e.message);
      sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      return;
    }

    const reqEtag = req.headers['if-none-match'];
    if (reqEtag && reqEtag.trim() === stateEtag) {
      res.writeHead(304, {
        'ETag': stateEtag,
        'Cache-Control': 'no-cache, must-revalidate'
      });
      res.end();
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'ETag': stateEtag,
      'Cache-Control': 'no-cache, must-revalidate',
      'Content-Length': stateJsonBuffer.length
    });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(stateJsonBuffer);
    }
    return;
  }

  // 2. API: Version
  if (url.pathname === '/api/version' && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      getOrCreateState();
    } catch (e) {
      console.error('Ошибка загрузки состояния:', e && e.message);
      sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      return;
    }
    const vBuf = Buffer.from(JSON.stringify({ version: stateVersion, etag: stateEtag }));
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache, must-revalidate',
      'Content-Length': vBuf.length
    });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(vBuf);
    }
    return;
  }

  // 3. API: Login
  if (url.pathname === '/api/login' && req.method === 'POST') {
    const body = await readLimitedBody(req, res, 16384, 413, 'Слишком большой запрос');
    if (body === null) return;

    let creds;
    try {
      creds = JSON.parse(body);
    } catch (e) {
      sendJson(res, 400, { error: 'Некорректный JSON' });
      return;
    }
    if (!isPlainObject(creds)) creds = {};

    const user = String(creds.username || '').trim().toLowerCase();
    const pass = String(creds.password || '').trim();
    const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
    const rateKey = `${ip}:${user}`;
    const now = Date.now();

    if (isLoginRateLimited(rateKey, now)) {
      sendJson(res, 429,
        { error: 'Слишком много попыток входа. Попробуйте позже.' },
        { 'Retry-After': '60' });
      return;
    }

    const acc = ACCOUNTS[user];
    if (acc && acc.password === pass) {
      loginFailures.delete(rateKey);
      const token = generateToken(user);
      sendJson(res, 200, {
        success: true,
        user: {
          username: acc.username,
          name: acc.name,
          role: acc.role,
          avatar: acc.avatar
        },
        token
      });
    } else {
      recordLoginFailure(rateKey, now);
      sendJson(res, 401, { error: 'Неверный пароль. Попробуйте ещё раз' });
    }
    return;
  }

  // 4. API: Update State / Admin Undo
  if ((url.pathname === '/api/state' || url.pathname === '/api/admin/undo') && req.method === 'POST') {
    const body = await readLimitedBody(req, res, 10 * 1024 * 1024, 400, 'Payload too large');
    if (body === null) return;

    let parsedState;
    try {
      parsedState = JSON.parse(body);
    } catch (e) {
      sendJson(res, 400, { error: 'Некорректный JSON' });
      return;
    }
    if (!isPlainObject(parsedState)) parsedState = {};

    const acc = verifyRequestAuth(req.headers, parsedState);
    if (!acc) {
      sendJson(res, 401, { error: 'Требуется авторизация. Пожалуйста, войдите в аккаунт' });
      return;
    }

    try {
      handleStateAction(res, parsedState, acc, url.pathname);
    } catch (e) {
      console.error('Внутренняя ошибка обработки запроса:', e && e.message);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      } else {
        try { res.end(); } catch (_) {}
      }
    }
    return;
  }

  // 5. Unknown API routes (including removed /api/events SSE)
  if (url.pathname.startsWith('/api/')) {
    sendJson(res, 404, { error: 'Не найдено' });
    return;
  }

  // 6. Static Files Serving (Strictly from public/ with Path Traversal Protection)
  const ALLOWED_EXTS = new Set(['.html', '.css', '.js', '.json', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.ico']);
  const FORBIDDEN_NAMES = new Set(['server.js', 'server.py', 'data.json', 'Dockerfile', 'docker-compose.yml']);

  let reqPath = '/index.html';
  try {
    reqPath = decodeURIComponent(url.pathname);
  } catch (e) {}
  if (!reqPath || reqPath === '/') {
    reqPath = '/index.html';
  }

  const safeRelPath = reqPath.replace(/^\/+/, '');
  const resolvedPath = path.resolve(PUBLIC_DIR, safeRelPath);

  // Path Traversal Check: must reside within PUBLIC_DIR
  if (!resolvedPath.startsWith(PUBLIC_DIR + path.sep) && resolvedPath !== PUBLIC_DIR) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden');
    return;
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const baseName = path.basename(resolvedPath);

  if (!ALLOWED_EXTS.has(ext) || baseName.startsWith('.') || (ext === '.json' && baseName !== 'manifest.json') || FORBIDDEN_NAMES.has(baseName)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }

  if (!fs.existsSync(resolvedPath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }

  try {
    const stat = fs.statSync(resolvedPath);
    if (!stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    const fileEtag = `"${Math.floor(stat.mtimeMs)}-${stat.size}"`;
    const reqEtag = req.headers['if-none-match'];

    if (reqEtag && reqEtag.trim() === fileEtag) {
      res.writeHead(304, { 'ETag': fileEtag, 'Cache-Control': 'public, max-age=600, must-revalidate' });
      res.end();
      return;
    }

    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const content = fs.readFileSync(resolvedPath);

    res.writeHead(200, {
      'Content-Type': contentType,
      'ETag': fileEtag,
      'Cache-Control': safeRelPath === 'sw.js' ? 'no-cache, must-revalidate' : 'public, max-age=600, must-revalidate',
      'Content-Length': content.length
    });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(content);
    }
  } catch (err) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  }
});

// Start Server
server.listen(PORT, '0.0.0.0', () => {
  const localIp = getLocalIp();
  getOrCreateState();

  console.log('\n======================================================');
  console.log('🍽️   ЧИСТАЯ ТАРЕЛКА — Сервер для всей семьи (Raspberry Pi)');
  console.log('🚀  Node.js: In-Memory + ETag + 304 + Journal');
  console.log('======================================================');
  console.log(`📱  Домашний Wi-Fi адрес:  http://${localIp}:${PORT}`);
  console.log(`💻  Локальный адрес:       http://localhost:${PORT}`);
  console.log(`💾  Файл базы данных:      ${DATA_FILE}`);
  console.log('======================================================\n');
});
