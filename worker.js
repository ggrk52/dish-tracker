// ========================================================
// Cloudflare Worker — единая каноническая реализация API
// «Чистая Тарелка PRO» (Assets + KV)
// ========================================================

const DEFAULT_SECRET = 'family_dish_secret_2026';
const DEFAULT_TOKEN_TTL_MS = 2592000000; // 30 дней
const MAX_LOGIN_BODY = 16384;
const MAX_STATE_BODY = 10 * 1024 * 1024;
const MAX_PHOTO_BYTES = 4 * 1024 * 1024;
const PHOTO_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_NOTE_LENGTH = 500;
const MAX_HISTORY = 200;
const MAX_JOURNAL_ENTRIES = 20;
const MAX_JOURNAL_BYTES = 8000000;
const LOGIN_WINDOW_MS = 60000;
const LOGIN_MAX_FAILURES = 5;

const ADMIN_ONLY_ERROR = 'Управлять очередью и настройками может только Серёжа (Администратор)';

const ACCOUNT_DEFS = {
  serezha: {
    username: 'serezha',
    passwordEnv: 'DISH_SEREZHA_PASSWORD',
    defaultPassword: '5252',
    name: 'Серёжа',
    role: 'admin',
    avatar: '👦'
  },
  mama: {
    username: 'mama',
    passwordEnv: 'DISH_MAMA_PASSWORD',
    defaultPassword: '1111',
    name: 'Мама',
    role: 'member',
    avatar: '👩'
  },
  papa: {
    username: 'papa',
    passwordEnv: 'DISH_PAPA_PASSWORD',
    defaultPassword: '2222',
    name: 'Папа',
    role: 'member',
    avatar: '👨'
  },
  vasya: {
    username: 'vasya',
    passwordEnv: 'DISH_VASYA_PASSWORD',
    defaultPassword: '3333',
    name: 'Вася',
    role: 'member',
    avatar: '🧒'
  }
};

const DEFAULT_STATE = {
  members: {
    mama: { id: 'mama', name: 'Мама', role: 'Мама', avatar: '👩', color: '#ec4899', title: 'Хранительница очага' },
    papa: { id: 'papa', name: 'Папа', role: 'Папа', avatar: '👨', color: '#0284c7', title: 'Гроза сковородок' },
    serezha: { id: 'serezha', name: 'Серёжа', role: 'Сын', avatar: '👦', color: '#10b981', title: 'Мастер мыльной пены' },
    vasya: { id: 'vasya', name: 'Вася', role: 'Сын', avatar: '🧒', color: '#f59e0b', title: 'Повелитель тарелок' }
  },
  baseQueue: ['serezha', 'mama', 'vasya', 'papa'],
  queue: ['serezha', 'mama', 'vasya', 'papa'],
  currentQueueIndex: 0,
  dutyStartedAt: 0,
  stats: { mama: 0, papa: 0, serezha: 0, vasya: 0 },
  history: [],
  debts: [],
  pendingTakeover: null,
  activeWash: null,
  activePing: null
};

// Same-origin only: no wildcard CORS headers.
const corsHeaders = {
  'Content-Type': 'application/json; charset=utf-8'
};

// ------------------------------------------------------------------
// Basic helpers
// ------------------------------------------------------------------

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clone(v) {
  if (v === undefined) return undefined;
  return JSON.parse(JSON.stringify(v));
}

function makeDefaultState() {
  return clone(DEFAULT_STATE);
}

function jsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, ...extraHeaders }
  });
}

function decodeURIComponentSafe(value) {
  if (typeof value !== 'string') return '';
  try {
    return decodeURIComponent(value);
  } catch (e) {
    return value;
  }
}

function toSafeNonNegInt(value) {
  let n;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string' && value.trim() !== '') {
    n = Number(value);
  } else {
    return 0;
  }
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER);
}

function normalizeReactions(raw) {
  const obj = isPlainObject(raw) ? raw : {};
  return {
    love: toSafeNonNegInt(obj.love),
    clap: toSafeNonNegInt(obj.clap),
    star: toSafeNonNegInt(obj.star)
  };
}

function validatePhoto(value) {
  if (typeof value !== 'string') return null;
  if (value.length > MAX_PHOTO_BYTES) return null;
  return PHOTO_RE.test(value) ? value : null;
}

function stripHidden(value) {
  if (!isPlainObject(value)) return {};
  const out = {};
  for (const key of Object.keys(value)) {
    if (key.startsWith('_')) continue;
    out[key] = value[key];
  }
  return clone(out);
}

function isValidMemberId(state, id) {
  return typeof id === 'string' && isPlainObject(state.members) &&
    Object.prototype.hasOwnProperty.call(state.members, id);
}

function getMemberName(state, id) {
  if (isPlainObject(state.members) && id != null && isPlainObject(state.members[id]) && state.members[id].name) {
    return String(state.members[id].name);
  }
  return id != null ? String(id) : 'дежурного';
}

function clampIndex(idx, len) {
  if (!(len > 0)) return 0;
  let n = Number(idx);
  if (!Number.isFinite(n)) n = 0;
  n = Math.trunc(n);
  return Math.max(0, Math.min(len - 1, n));
}

function nextHistoryId(history, now) {
  const ids = new Set();
  if (Array.isArray(history)) {
    for (const item of history) {
      if (isPlainObject(item) && item.id != null) ids.add(item.id);
    }
  }
  let id = now;
  while (ids.has(id)) id += 1;
  return id;
}

// ------------------------------------------------------------------
// Auth / config
// ------------------------------------------------------------------

function getSecret(env) {
  if (env && typeof env.DISH_AUTH_SECRET === 'string' && env.DISH_AUTH_SECRET.length > 0) {
    return env.DISH_AUTH_SECRET;
  }
  return DEFAULT_SECRET;
}

function getTokenTtl(env) {
  const raw = env ? Number(env.DISH_TOKEN_TTL_MS) : NaN;
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  return DEFAULT_TOKEN_TTL_MS;
}

function getAccounts(env) {
  const accounts = {};
  for (const id of Object.keys(ACCOUNT_DEFS)) {
    const def = ACCOUNT_DEFS[id];
    const envVal = env ? env[def.passwordEnv] : undefined;
    const password = (typeof envVal === 'string' && envVal.length > 0) ? envVal : def.defaultPassword;
    accounts[id] = {
      username: def.username,
      password,
      name: def.name,
      role: def.role,
      avatar: def.avatar
    };
  }
  return accounts;
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(digest);
  let out = '';
  for (let i = 0; i < arr.length; i++) {
    out += arr[i].toString(16).padStart(2, '0');
  }
  return out;
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function generateToken(username, password, env, now = Date.now()) {
  const expiresAt = now + getTokenTtl(env);
  const hash = await sha256Hex(`${username}:${expiresAt}:${password}:${getSecret(env)}`);
  return `${username}:${expiresAt}:${hash}`;
}

async function verifyAuth(request, bodyObj, env) {
  let user = request.headers.get('x-auth-user') || '';
  let token = request.headers.get('x-auth-token') || '';
  user = decodeURIComponentSafe(user);
  token = decodeURIComponentSafe(token);

  if ((!user || !token) && isPlainObject(bodyObj)) {
    if (!user && typeof bodyObj._authUser === 'string') user = bodyObj._authUser;
    if (!token && typeof bodyObj._authToken === 'string') token = bodyObj._authToken;
  }

  user = String(user || '').trim().toLowerCase();
  if (!user || !token) return null;

  const accounts = getAccounts(env);
  const acc = accounts[user];
  if (!acc) return null;

  const parts = String(token).split(':');
  if (parts.length !== 3) return null;
  const tokenUser = parts[0];
  const expiresStr = parts[1];
  const providedHash = parts[2];

  if (tokenUser !== user) return null;
  if (!/^\d+$/.test(expiresStr)) return null;
  const expiresAt = Number(expiresStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
  if (!/^[a-f0-9]{64}$/.test(providedHash)) return null;

  const expected = await sha256Hex(`${user}:${expiresStr}:${acc.password}:${getSecret(env)}`);
  if (!timingSafeEqual(expected, providedHash)) return null;

  return acc;
}

// ------------------------------------------------------------------
// Login rate limiting (in-memory per isolate)
// ------------------------------------------------------------------

const loginAttempts = new Map();

function isRateLimited(key, now) {
  const rec = loginAttempts.get(key);
  if (!rec) return false;
  if (now - rec.windowStart >= LOGIN_WINDOW_MS) {
    loginAttempts.delete(key);
    return false;
  }
  return rec.failures >= LOGIN_MAX_FAILURES;
}

function recordLoginFailure(key, now) {
  let rec = loginAttempts.get(key);
  if (!rec || now - rec.windowStart >= LOGIN_WINDOW_MS) {
    rec = { windowStart: now, failures: 0 };
  }
  rec.failures += 1;
  loginAttempts.set(key, rec);

  if (loginAttempts.size > 5000) {
    for (const [k, r] of loginAttempts.entries()) {
      if (now - r.windowStart >= LOGIN_WINDOW_MS) loginAttempts.delete(k);
    }
  }
}

function clearLoginFailures(key) {
  loginAttempts.delete(key);
}

// ------------------------------------------------------------------
// State normalization / journal / restore
// ------------------------------------------------------------------

function normalizeStateFields(state) {
  if (!isPlainObject(state.members)) state.members = clone(DEFAULT_STATE.members);

  if (!Array.isArray(state.queue) || !state.queue.every(x => typeof x === 'string')) {
    state.queue = [...DEFAULT_STATE.queue];
  } else {
    state.queue = state.queue.slice();
  }

  if (!Array.isArray(state.baseQueue) || !state.baseQueue.every(x => typeof x === 'string')) {
    state.baseQueue = [...state.queue];
  } else {
    state.baseQueue = state.baseQueue.slice();
  }

  const len = state.queue.length;
  state.currentQueueIndex = len > 0 ? clampIndex(state.currentQueueIndex, len) : 0;
  state.dutyStartedAt = toSafeNonNegInt(state.dutyStartedAt);

  const incomingStats = isPlainObject(state.stats) ? state.stats : {};
  const stats = {};
  for (const memberId of Object.keys(state.members)) {
    stats[memberId] = toSafeNonNegInt(incomingStats[memberId]);
  }
  state.stats = stats;

  if (!Array.isArray(state.history)) state.history = [];
  if (state.history.length > MAX_HISTORY) state.history = state.history.slice(0, MAX_HISTORY);
  if (!Array.isArray(state.debts)) state.debts = [];
  if (!isPlainObject(state.pendingTakeover)) state.pendingTakeover = null;
  if (!isPlainObject(state.activeWash)) state.activeWash = null;
  if (!isPlainObject(state.activePing)) state.activePing = null;

  return state;
}

function normalizeHistoryForAdmin(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const rawItem of arr.slice(0, MAX_HISTORY)) {
    if (!isPlainObject(rawItem)) continue;
    const item = clone(rawItem);
    item.photo = validatePhoto(item.photo);
    item.note = item.note != null ? String(item.note) : '';
    if (item.reactions !== undefined) item.reactions = normalizeReactions(item.reactions);
    out.push(item);
  }
  return out;
}

function applyAdminUpdate(parsed) {
  const clean = {};
  for (const key of Object.keys(parsed)) {
    if (key.startsWith('_')) continue;
    clean[key] = clone(parsed[key]);
  }

  const next = { ...makeDefaultState(), ...clean };

  if (!isPlainObject(clean.members)) {
    next.members = clone(DEFAULT_STATE.members);
  } else {
    next.members = clone(clean.members);
  }

  if (!Array.isArray(clean.queue) || !clean.queue.every(x => typeof x === 'string')) {
    next.queue = [...DEFAULT_STATE.queue];
  } else {
    next.queue = clean.queue.slice();
  }

  if (!Array.isArray(clean.baseQueue) || !clean.baseQueue.every(x => typeof x === 'string')) {
    next.baseQueue = [...next.queue];
  } else {
    next.baseQueue = clean.baseQueue.slice();
  }

  const len = next.queue.length;
  next.currentQueueIndex = len > 0 ? clampIndex(next.currentQueueIndex, len) : 0;
  next.dutyStartedAt = toSafeNonNegInt(next.dutyStartedAt);

  const incomingStats = isPlainObject(clean.stats) ? clean.stats : {};
  const stats = {};
  for (const memberId of Object.keys(next.members)) {
    stats[memberId] = toSafeNonNegInt(incomingStats[memberId]);
  }
  next.stats = stats;

  next.history = normalizeHistoryForAdmin(clean.history);
  next.debts = Array.isArray(clean.debts)
    ? clean.debts.filter(d => isPlainObject(d)).map(d => clone(d))
    : [];
  next.pendingTakeover = isPlainObject(clean.pendingTakeover) ? clone(clean.pendingTakeover) : null;
  next.activeWash = isPlainObject(clean.activeWash) ? clone(clean.activeWash) : null;
  next.activePing = isPlainObject(clean.activePing) ? clone(clean.activePing) : null;

  // Defensive: never allow hidden keys to survive an admin full update.
  for (const key of Object.keys(next)) {
    if (key.startsWith('_')) delete next[key];
  }
  return next;
}

function loadDoc(raw) {
  let parsed = null;
  if (typeof raw === 'string' && raw.length > 0) {
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      console.error('Corrupt KV state, falling back to defaults:', e && e.message ? e.message : e);
      parsed = null;
    }
  }

  const state = makeDefaultState();
  let rollback = [];
  let version = 0;

  if (isPlainObject(parsed)) {
    for (const key of Object.keys(parsed)) {
      if (key.startsWith('_')) continue;
      state[key] = clone(parsed[key]);
    }
    if (Array.isArray(parsed._rollback)) {
      rollback = clone(parsed._rollback.filter(e => isPlainObject(e)));
    }
    if (typeof parsed._version === 'number' && Number.isFinite(parsed._version)) {
      version = Math.max(0, Math.floor(parsed._version));
    }
  }

  normalizeStateFields(state);
  return { state: stripHidden(state), rollback, version };
}

function makeSnapshot(state) {
  const snap = stripHidden(state);
  if (Array.isArray(snap.history)) {
    snap.history = snap.history.map(item => {
      if (!isPlainObject(item)) return item;
      const copy = clone(item);
      copy.photo = null;
      return copy;
    });
  }
  return snap;
}

function restoreSnapshot(snapshot, liveState) {
  const snapshotVisible = isPlainObject(snapshot) ? stripHidden(snapshot) : makeDefaultState();
  const restored = { ...makeDefaultState(), ...snapshotVisible };
  normalizeStateFields(restored);

  const liveById = new Map();
  if (Array.isArray(liveState.history)) {
    for (const item of liveState.history) {
      if (isPlainObject(item) && item.id != null) liveById.set(item.id, item);
    }
  }

  restored.history = (Array.isArray(restored.history) ? restored.history : []).map(item => {
    if (!isPlainObject(item)) return item;
    const live = liveById.get(item.id);
    if (!live) return item;
    const copy = clone(item);
    copy.photo = live.photo === undefined ? null : live.photo;
    if (live.reactions !== undefined) copy.reactions = normalizeReactions(live.reactions);
    return copy;
  });

  restored.activePing = isPlainObject(liveState.activePing) ? clone(liveState.activePing) : null;
  return stripHidden(restored);
}

function pushJournal(rollback, entry) {
  const arr = Array.isArray(rollback) ? rollback.slice() : [];
  arr.push(entry);
  while (arr.length > MAX_JOURNAL_ENTRIES) arr.shift();
  while (arr.length > 0 && JSON.stringify(arr).length > MAX_JOURNAL_BYTES) arr.shift();
  return arr;
}

function getDutyInfo(state) {
  const q = Array.isArray(state.queue) ? state.queue : [];
  const len = q.length;
  const idx = len > 0 ? clampIndex(state.currentQueueIndex, len) : 0;
  const scheduledId = len > 0 ? q[idx] : null;

  const pt = isPlainObject(state.pendingTakeover) ? state.pendingTakeover : null;
  if (pt && scheduledId != null && pt.coveredBy === scheduledId) {
    return {
      idx,
      scheduledId,
      dutyMemberId: scheduledId,
      isCovering: true,
      coveringFor: pt.skippedBy,
      pendingTakeover: pt,
      isDebtWorkoff: false,
      debt: null
    };
  }

  const debts = Array.isArray(state.debts) ? state.debts : [];
  let debt = null;
  if (scheduledId != null) {
    for (const d of debts) {
      if (isPlainObject(d) && d.toMemberId === scheduledId) {
        debt = d;
        break;
      }
    }
  }
  if (debt) {
    return {
      idx,
      scheduledId,
      dutyMemberId: debt.fromMemberId,
      isCovering: false,
      coveringFor: null,
      pendingTakeover: pt,
      isDebtWorkoff: true,
      debt
    };
  }

  return {
    idx,
    scheduledId,
    dutyMemberId: scheduledId,
    isCovering: false,
    coveringFor: null,
    pendingTakeover: pt,
    isDebtWorkoff: false,
    debt: null
  };
}

// ------------------------------------------------------------------
// Canonical action engine
// ------------------------------------------------------------------

function applyMutation(doc, parsed, auth, env, now, newVersion) {
  const isAdmin = auth.role === 'admin';
  const authUser = auth.username;
  const action = (isPlainObject(parsed) && typeof parsed._action === 'string') ? parsed._action : '';

  const state = stripHidden(doc.state);
  normalizeStateFields(state);
  const beforeState = clone(state);
  const beforeJson = JSON.stringify(beforeState);
  const rollback = Array.isArray(doc.rollback) ? doc.rollback : [];
  const dutyInfo = getDutyInfo(state);

  const err = (status, error) => ({ ok: false, status, error });

  const finish = (nextState, opts = {}) => {
    const cleanedNext = stripHidden(nextState);
    let nextRollback;
    if (opts.popJournal) {
      nextRollback = rollback.slice(0, -1);
    } else if (opts.pushJournal) {
      const changed = JSON.stringify(cleanedNext) !== beforeJson;
      if (changed) {
        const entry = {
          at: newVersion,
          action: opts.actionLabel !== undefined ? opts.actionLabel : action,
          before: makeSnapshot(beforeState),
          by: authUser
        };
        nextRollback = pushJournal(rollback, entry);
      } else {
        nextRollback = rollback.slice();
      }
    } else {
      nextRollback = rollback.slice();
    }
    return { ok: true, state: cleanedNext, rollback: nextRollback };
  };

  // --- reaction (monotonic max merge only) ---
  if (action === 'reaction') {
    const clientHist = Array.isArray(parsed.history) ? parsed.history : [];
    const clientMap = new Map();
    for (const item of clientHist) {
      if (isPlainObject(item) && item.id != null) clientMap.set(String(item.id), item);
    }
    if (Array.isArray(state.history)) {
      for (const hItem of state.history) {
        if (!isPlainObject(hItem)) continue;
        const clientItem = clientMap.get(String(hItem.id));
        if (!clientItem || !isPlainObject(clientItem.reactions)) continue;
        const cur = normalizeReactions(hItem.reactions);
        const incoming = clientItem.reactions;
        hItem.reactions = {
          love: Math.max(cur.love, toSafeNonNegInt(incoming.love)),
          clap: Math.max(cur.clap, toSafeNonNegInt(incoming.clap)),
          star: Math.max(cur.star, toSafeNonNegInt(incoming.star))
        };
      }
    }
    return finish(state, { pushJournal: false });
  }

  // --- ping ---
  if (action === 'ping') {
    state.activePing = { from: authUser, to: dutyInfo.dutyMemberId, timestamp: now };
    return finish(state, { pushJournal: false });
  }

  // --- start_wash ---
  if (action === 'start_wash') {
    if (!isAdmin && authUser !== dutyInfo.dutyMemberId) {
      return err(403, 'Включить таймер помывки может только дежурный');
    }
    let memberId = dutyInfo.dutyMemberId || authUser;
    if (isAdmin && isValidMemberId(state, parsed.memberId)) memberId = parsed.memberId;
    state.activeWash = { memberId, startedAt: now };
    return finish(state, { pushJournal: true });
  }

  // --- cancel_wash ---
  if (action === 'cancel_wash') {
    const aw = isPlainObject(state.activeWash) ? state.activeWash : null;
    if (aw) {
      if (!isAdmin && authUser !== aw.memberId) {
        return err(403, 'Остановить таймер помывки может только дежурный');
      }
    } else if (!isAdmin && authUser !== dutyInfo.dutyMemberId) {
      return err(403, 'Остановить таймер помывки может только дежурный');
    }
    state.activeWash = null;
    return finish(state, { pushJournal: true });
  }

  // --- wash / wash_done ---
  if (action === 'wash' || action === 'wash_done') {
    if (!isAdmin && authUser !== dutyInfo.dutyMemberId) {
      const dutyName = getMemberName(state, dutyInfo.dutyMemberId);
      return err(403, `Сейчас очередь дежурить: ${dutyName}. Отметить помывку может только он(а)`);
    }

    let washer = dutyInfo.dutyMemberId || authUser;
    if (isAdmin && isValidMemberId(state, parsed.memberId)) washer = parsed.memberId;

    const clientItem = (Array.isArray(parsed.history) && isPlainObject(parsed.history[0])) ? parsed.history[0] : {};
    const durationMs = toSafeNonNegInt(clientItem.durationMs);
    let noteVal = clientItem.note != null ? String(clientItem.note).trim() : '';
    noteVal = noteVal.slice(0, MAX_NOTE_LENGTH);
    const photoVal = validatePhoto(clientItem.photo);

    const isDebtWorkoff = !!dutyInfo.isDebtWorkoff;
    const isCovering = !!dutyInfo.isCovering;
    const scheduledId = dutyInfo.scheduledId;

    if (!noteVal) {
      if (isDebtWorkoff) {
        noteVal = `Отработка долга: возврат смены за ${getMemberName(state, scheduledId)} 🤝✨`;
      } else if (isCovering) {
        noteVal = `Выручка смены: помыто за ${getMemberName(state, dutyInfo.coveringFor)} (долг начислен) 🛡️🧼`;
      }
    }

    const history = Array.isArray(state.history) ? state.history : [];
    const entry = {
      id: nextHistoryId(history, now),
      memberId: washer,
      timestamp: now,
      durationMs,
      note: noteVal,
      isDebtWorkoff,
      isCovering,
      photo: photoVal,
      reactions: { love: 0, clap: 0, star: 0 }
    };
    if (isDebtWorkoff) entry.paidDebtTo = scheduledId || null;

    state.history = [entry, ...history].slice(0, MAX_HISTORY);

    if (!isPlainObject(state.stats)) state.stats = {};
    state.stats[washer] = toSafeNonNegInt(state.stats[washer]) + 1;

    if (isDebtWorkoff) {
      const debtId = dutyInfo.debt ? dutyInfo.debt.id : undefined;
      const debts = Array.isArray(state.debts) ? state.debts : [];
      state.debts = debts.filter(d => {
        if (!isPlainObject(d)) return true;
        if (debtId != null && d.id === debtId) return false;
        if (d.toMemberId === scheduledId) return false;
        return true;
      });
    }

    if (isCovering) {
      const skippedBy = dutyInfo.pendingTakeover ? dutyInfo.pendingTakeover.skippedBy : null;
      const debts = Array.isArray(state.debts) ? state.debts.slice() : [];
      debts.push({ id: now, fromMemberId: skippedBy, toMemberId: washer, createdAt: now });
      state.debts = debts;
      state.pendingTakeover = null;
    }

    // Queue rotation
    const currQ = Array.isArray(state.queue) ? state.queue : [];
    const len = currQ.length;
    const idx = dutyInfo.idx;
    if (len > 0) {
      if (idx >= len - 1) {
        const completedMember = scheduledId;
        const baseQ = state.baseQueue;
        if (Array.isArray(baseQ) && baseQ.length === len) {
          state.queue = [...baseQ];
          const basePos = baseQ.indexOf(completedMember);
          state.currentQueueIndex = basePos >= 0 ? (basePos + 1) % len : 0;
        } else {
          state.currentQueueIndex = 0;
        }
      } else {
        state.currentQueueIndex = idx + 1;
      }
    }

    state.activeWash = null;
    state.activePing = null;
    state.dutyStartedAt = now;

    return finish(state, {
      pushJournal: true,
      actionLabel: action === 'wash_done' ? 'wash_done' : 'wash'
    });
  }

  // --- undo (journal pop + restore) ---
  if (action === 'undo') {
    if (!rollback.length) {
      return err(400, 'Нет записей о помывке для отмены');
    }
    const entry = rollback[rollback.length - 1];
    const canUndo = isAdmin || (isPlainObject(entry) && typeof entry.by === 'string' && entry.by.length > 0 && entry.by === authUser);
    if (!canUndo) {
      return err(403, 'Отменить помывку может только тот, кто помыл, или Серёжа (Администратор)');
    }
    const restored = restoreSnapshot(isPlainObject(entry) ? entry.before : null, state);
    return finish(restored, { popJournal: true, actionLabel: 'undo' });
  }

  // --- skip ---
  if (action === 'skip') {
    if (!isAdmin && authUser !== dutyInfo.dutyMemberId) {
      return err(403, 'Пропустить или передать очередь может только текущий дежурный или Серёжа (Администратор)');
    }
    if (dutyInfo.isDebtWorkoff) {
      return err(400, 'Нельзя пропустить отработку долга');
    }

    const currQ = Array.isArray(state.queue) ? state.queue : [];
    const len = currQ.length;
    const idx = dutyInfo.idx;
    const skipped = dutyInfo.scheduledId;
    let nextIdx = 0;
    let nextMember = null;

    if (len > 0) {
      const baseQ = state.baseQueue;
      if (idx >= len - 1 && Array.isArray(baseQ) && baseQ.length === len) {
        state.queue = [...baseQ];
        nextIdx = (baseQ.indexOf(skipped) + 1) % len;
        nextMember = baseQ[nextIdx];
      } else {
        nextIdx = (idx + 1) % len;
        nextMember = currQ[nextIdx];
      }
    }

    state.pendingTakeover = { skippedBy: skipped, coveredBy: nextMember, timestamp: now };

    const history = Array.isArray(state.history) ? state.history : [];
    const skipEntry = {
      id: nextHistoryId(history, now),
      memberId: skipped,
      timestamp: now,
      isSkip: true,
      debtOwedTo: nextMember,
      note: `⏩ Пропуск смены: ${getMemberName(state, nextMember)} выручает ${getMemberName(state, skipped)} (будет записан долг) ⚠️`
    };
    state.history = [skipEntry, ...history].slice(0, MAX_HISTORY);
    state.currentQueueIndex = len > 0 ? nextIdx : 0;
    state.dutyStartedAt = now;

    return finish(state, { pushJournal: true });
  }

  // --- swap ---
  if (action === 'swap') {
    if (!isAdmin && authUser !== dutyInfo.dutyMemberId) {
      return err(403, 'Пропустить или передать очередь может только текущий дежурный или Серёжа (Администратор)');
    }

    const currQ = Array.isArray(state.queue) ? state.queue : [];
    const clientQ = parsed.queue;
    const idx = dutyInfo.idx;

    let valid = Array.isArray(clientQ) &&
      clientQ.length === currQ.length &&
      clientQ.every(id => typeof id === 'string' && isValidMemberId(state, id));

    if (valid) {
      const a = clientQ.slice().sort().join('\u0000');
      const b = currQ.slice().sort().join('\u0000');
      if (a !== b) valid = false;
    }

    if (valid) {
      const diff = [];
      for (let i = 0; i < currQ.length; i++) {
        if (clientQ[i] !== currQ[i]) diff.push(i);
      }
      if (diff.length !== 2) {
        valid = false;
      } else {
        const other = diff[0] === idx ? diff[1] : (diff[1] === idx ? diff[0] : -1);
        if (other === -1 || other >= currQ.length) {
          valid = false;
        } else if (!(clientQ[idx] === currQ[other] && clientQ[other] === currQ[idx])) {
          valid = false;
        }
      }
    }

    if (!valid) {
      return err(400, 'Некорректный обмен: можно поменять только текущего дежурного');
    }

    if (!Array.isArray(state.baseQueue) || state.baseQueue.length !== currQ.length) {
      state.baseQueue = [...currQ];
    }
    state.queue = clientQ.slice();
    state.dutyStartedAt = now;
    return finish(state, { pushJournal: true });
  }

  // --- reorder (admin only) ---
  if (action === 'reorder') {
    if (!isAdmin) return err(403, ADMIN_ONLY_ERROR);

    const currQ = Array.isArray(state.queue) ? state.queue : [];
    const clientQ = parsed.queue;
    let valid = Array.isArray(clientQ) &&
      clientQ.length === currQ.length &&
      clientQ.every(x => typeof x === 'string');

    if (valid) {
      const a = clientQ.slice().sort().join('\u0000');
      const b = currQ.slice().sort().join('\u0000');
      if (a !== b) valid = false;
    }
    if (!valid) return err(400, 'Некорректная очередь');

    state.queue = clientQ.slice();
    state.baseQueue = clientQ.slice();
    state.currentQueueIndex = 0;
    state.dutyStartedAt = now;
    return finish(state, { pushJournal: true });
  }

  // --- reset (admin only) ---
  if (action === 'reset') {
    if (!isAdmin) return err(403, ADMIN_ONLY_ERROR);
    return finish(makeDefaultState(), { pushJournal: true });
  }

  // --- admin_preview ---
  if (action === 'admin_preview') {
    if (!isAdmin) return err(403, ADMIN_ONLY_ERROR);
    if (!rollback.length) return err(409, 'Нет записей для отмены');
    const entry = rollback[rollback.length - 1];
    if (!isPlainObject(entry)) return err(409, 'Нет записей для отмены');

    const fromDuty = getDutyInfo(state).dutyMemberId;
    const beforeState = isPlainObject(entry.before) ? entry.before : {};
    const toDuty = getDutyInfo(beforeState).dutyMemberId;

    return {
      ok: true,
      preview: {
        version: doc.version,
        at: entry.at,
        action: entry.action,
        count: rollback.length,
        from: fromDuty,
        to: toDuty
      }
    };
  }

  // --- admin_restore ---
  if (action === 'admin_restore') {
    if (!isAdmin) return err(403, ADMIN_ONLY_ERROR);
    if (!rollback.length) return err(409, 'Нет записей для отмены');
    if (parsed.version !== doc.version) {
      return err(409, 'Версия состояния изменилась. Обновите данные и попробуйте снова');
    }
    const entry = rollback[rollback.length - 1];
    const restored = restoreSnapshot(isPlainObject(entry) ? entry.before : null, state);
    return finish(restored, { popJournal: true, actionLabel: 'admin_restore' });
  }

  // --- unknown action: admin full state update; non-admin denied ---
  if (!isAdmin) return err(403, ADMIN_ONLY_ERROR);

  const nextState = applyAdminUpdate(parsed);
  return finish(nextState, { pushJournal: true, actionLabel: action || 'update' });
}

// ------------------------------------------------------------------
// Serialization queue (within one isolate)
// ------------------------------------------------------------------

let stateQueue = Promise.resolve();

function enqueue(task) {
  const run = stateQueue.then(() => task());
  stateQueue = run.then(() => undefined, () => undefined);
  return run;
}

// ------------------------------------------------------------------
// HTTP handlers
// ------------------------------------------------------------------

async function handleLogin(request, env) {
  const cl = request.headers.get('content-length');
  if (cl && Number(cl) > MAX_LOGIN_BODY) {
    return jsonResponse(413, { error: 'Слишком большой запрос' });
  }

  const rawText = await request.text();
  if (new TextEncoder().encode(rawText).length > MAX_LOGIN_BODY) {
    return jsonResponse(413, { error: 'Слишком большой запрос' });
  }

  let creds = null;
  try {
    creds = JSON.parse(rawText);
  } catch (e) {
    return jsonResponse(400, { error: 'Некорректный JSON' });
  }
  if (!isPlainObject(creds)) {
    return jsonResponse(400, { error: 'Некорректный JSON' });
  }

  const user = String(creds.username || '').trim().toLowerCase();
  const pass = String(creds.password || '').trim();
  const ip = request.headers.get('cf-connecting-ip') || 'local';
  const key = `${ip}|${user}`;
  const now = Date.now();

  if (isRateLimited(key, now)) {
    return jsonResponse(429, { error: 'Слишком много попыток входа. Попробуйте позже.' }, { 'Retry-After': '60' });
  }

  const accounts = getAccounts(env);
  const acc = accounts[user];
  if (acc && acc.password === pass) {
    clearLoginFailures(key);
    const token = await generateToken(user, acc.password, env, now);
    return jsonResponse(200, {
      success: true,
      user: {
        username: acc.username,
        name: acc.name,
        role: acc.role,
        avatar: acc.avatar
      },
      token
    });
  }

  recordLoginFailure(key, now);
  return jsonResponse(401, { error: 'Неверный пароль. Попробуйте ещё раз' });
}

async function handleVersion(request, env, method) {
  let version;
  if (env && env.DISH_KV) {
    version = await enqueue(async () => {
      const raw = await env.DISH_KV.get('dish_state');
      const doc = loadDoc(raw);
      return doc.version;
    });
  } else {
    version = Date.now();
  }

  const etag = `"${version}"`;
  const headers = { ...corsHeaders, ETag: etag };
  if (method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }
  return new Response(JSON.stringify({ version, etag }), { status: 200, headers });
}

async function handleState(request, env, url, method) {
  const isAdminUndoRoute = url.pathname === '/api/admin/undo';

  if (method === 'GET' || method === 'HEAD') {
    if (isAdminUndoRoute) return jsonResponse(405, { error: 'Метод не поддерживается' });

    const auth = await verifyAuth(request, null, env);
    if (!auth) {
      return jsonResponse(401, { error: 'Требуется авторизация. Пожалуйста, войдите в аккаунт' });
    }
    if (!env || !env.DISH_KV) {
      return jsonResponse(503, { error: 'KV не настроен' });
    }

    return enqueue(async () => {
      const raw = await env.DISH_KV.get('dish_state');
      const doc = loadDoc(raw);
      const etag = `"${doc.version}"`;
      const inm = request.headers.get('if-none-match');
      if (inm && inm.trim() === etag) {
        return new Response(null, { status: 304, headers: { ...corsHeaders, ETag: etag } });
      }
      const headers = { ...corsHeaders, ETag: etag };
      if (method === 'HEAD') {
        return new Response(null, { status: 200, headers });
      }
      return new Response(JSON.stringify(stripHidden(doc.state)), { status: 200, headers });
    });
  }

  if (method !== 'POST' && method !== 'PUT') {
    return jsonResponse(405, { error: 'Метод не поддерживается' });
  }

  const cl = request.headers.get('content-length');
  if (cl && Number(cl) > MAX_STATE_BODY) {
    return jsonResponse(413, { error: 'Слишком большой запрос' });
  }

  const rawText = await request.text();
  if (new TextEncoder().encode(rawText).length > MAX_STATE_BODY) {
    return jsonResponse(413, { error: 'Слишком большой запрос' });
  }

  let parsed = null;
  try {
    parsed = JSON.parse(rawText);
  } catch (e) {
    return jsonResponse(400, { error: 'Некорректный JSON' });
  }
  if (!isPlainObject(parsed)) {
    return jsonResponse(400, { error: 'Некорректный JSON' });
  }

  const auth = await verifyAuth(request, parsed, env);
  if (!auth) {
    return jsonResponse(401, { error: 'Требуется авторизация. Пожалуйста, войдите в аккаунт' });
  }

  const action = typeof parsed._action === 'string' ? parsed._action : '';
  if (isAdminUndoRoute && action !== 'admin_preview' && action !== 'admin_restore') {
    return jsonResponse(400, { error: 'Некорректное действие' });
  }

  if (!env || !env.DISH_KV) {
    return jsonResponse(503, { error: 'KV не настроен' });
  }

  return enqueue(async () => {
    try {
      const raw = await env.DISH_KV.get('dish_state');
      const doc = loadDoc(raw);
      const now = Date.now();
      const newVersion = Math.max(now, doc.version + 1);

      const outcome = applyMutation(doc, parsed, auth, env, now, newVersion);
      if (!outcome.ok) {
        return jsonResponse(outcome.status, { error: outcome.error });
      }
      if (outcome.preview) {
        return jsonResponse(200, outcome.preview);
      }

      const docToStore = {
        ...stripHidden(outcome.state),
        _rollback: outcome.rollback,
        _version: newVersion
      };
      await env.DISH_KV.put('dish_state', JSON.stringify(docToStore));
      return jsonResponse(200, { success: true, etag: `"${newVersion}"` });
    } catch (e) {
      console.error('State persistence error:', e && e.stack ? e.stack : e);
      return jsonResponse(500, { error: 'Внутренняя ошибка сервера' });
    }
  });
}

export default {
  async fetch(request, env = {}) {
    try {
      const url = new URL(request.url);
      const method = request.method.toUpperCase();

      if (method === 'OPTIONS') {
        return new Response(null, { status: 204 });
      }

      if (url.pathname === '/api/login') {
        if (method !== 'POST') return jsonResponse(405, { error: 'Метод не поддерживается' });
        return await handleLogin(request, env);
      }

      if (url.pathname === '/api/version') {
        if (method !== 'GET' && method !== 'HEAD') {
          return jsonResponse(405, { error: 'Метод не поддерживается' });
        }
        return await handleVersion(request, env, method);
      }

      if (url.pathname === '/api/state' || url.pathname === '/api/admin/undo') {
        return await handleState(request, env, url, method);
      }

      // Serve static files from the public folder
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return new Response('Assets not configured', { status: 404 });
    } catch (e) {
      console.error('Worker internal error:', e && e.stack ? e.stack : e);
      return jsonResponse(500, { error: 'Внутренняя ошибка сервера' });
    }
  }
};
