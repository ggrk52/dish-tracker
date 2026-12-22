// ========================================================
// ЧИСТАЯ ТАРЕЛКА 2.0 — График и Журнал мытья посуды
// Семья: Мама, Папа, Серёжа, Вася
// Поддержка Firebase Realtime DB, локального Wi-Fi и PWA
// ========================================================

const STORAGE_KEY = 'dish_duty_v2_data';
const SETTINGS_KEY = 'dish_duty_v2_settings';

// Default initial state
const DEFAULT_STATE = {
  members: {
    mama: { id: 'mama', name: 'Мама', avatar: '👩', color: '#ec4899', title: 'Хранительница очага' },
    papa: { id: 'papa', name: 'Папа', avatar: '👨', color: '#0284c7', title: 'Гроза сковородок' },
    serezha: { id: 'serezha', name: 'Серёжа', avatar: '👦', color: '#10b981', title: 'Мастер мыльной пены' },
    vasya: { id: 'vasya', name: 'Вася', avatar: '🧒', color: '#f59e0b', title: 'Повелитель тарелок' }
  },
  baseQueue: ['serezha', 'mama', 'vasya', 'papa'],
  queue: ['serezha', 'mama', 'vasya', 'papa'],
  currentQueueIndex: 0,
  dutyStartedAt: Date.now(),
  stats: {
    mama: 0,
    papa: 0,
    serezha: 0,
    vasya: 0
  },
  history: [],
  debts: [],
  pendingTakeover: null
};

// Default settings
const DEFAULT_SETTINGS = {
  sound: true,
  theme: 'light',
  wakeLock: false,
  firebaseUrl: '', // e.g. https://my-family-default-rtdb.firebaseio.com
  activeTab: 'tab-duty'
};

let state = loadState();
let settings = loadSettings();
let undoAction = null;
let wakeLockSentinel = null;
let isInitialSyncDone = false;
let isFetchingState = false;
let currentHistoryFilter = 'all';
let currentAttachedPhoto = null;

// ========================================================
// AUTH & FAMILY ACCOUNTS SYSTEM
// Семейные аккаунты управляются сервером; вход через форму логина.
// ========================================================
const AUTH_SESSION_KEY = 'dish_auth_session_v2';

function getAuthSession() {
  try {
    const raw = localStorage.getItem(AUTH_SESSION_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function setAuthSession(sessionData) {
  if (sessionData && sessionData.user && sessionData.token) {
    localStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(sessionData));
  } else {
    localStorage.removeItem(AUTH_SESSION_KEY);
  }
  renderAll();
}

function isLoggedIn() {
  const s = getAuthSession();
  return Boolean(s && s.user && s.token);
}

function getCurrentUser() {
  return getAuthSession()?.user || null;
}

function isAdmin() {
  return getCurrentUser()?.role === 'admin';
}

function getCurrentUserProfile() {
  return getCurrentUser()?.username || '';
}

window.getAuthSession = getAuthSession;
window.setAuthSession = setAuthSession;
window.isLoggedIn = isLoggedIn;
window.getCurrentUser = getCurrentUser;
window.isAdmin = isAdmin;
window.getCurrentUserProfile = getCurrentUserProfile;

function getCloudApiUrl(endpoint = '/api/state') {
  const raw = (settings && settings.firebaseUrl ? settings.firebaseUrl : '').trim();
  if (!raw) return endpoint;

  let base = raw.replace(/\/+$/, '');

  // If user entered full URL including /api/state
  if (base.endsWith('/api/state')) {
    if (endpoint === '/api/login') {
      return base.replace(/\/api\/state$/, '/api/login');
    }
    return base;
  }

  // If Firebase Realtime Database
  if (base.includes('firebaseio.com')) {
    if (endpoint === '/api/state') {
      return `${base}/dish_state.json`;
    }
    return endpoint;
  }

  return `${base}${endpoint}`;
}

async function loginUser(username, password) {
  const loginUrl = getCloudApiUrl('/api/login');
  try {
    let res;
    try {
      res = await fetch(loginUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      if (!res.ok && res.status >= 500 && loginUrl !== '/api/login') {
        res = await fetch('/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password })
        });
      }
    } catch (netErr) {
      if (loginUrl !== '/api/login') {
        res = await fetch('/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password })
        });
      } else {
        throw netErr;
      }
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      setAuthSession({ user: data.user, token: data.token });
      lastServerETag = null;
      closeAllModals();
      if (window.soundFx) soundFx.playVictory();
      showToast(`Добро пожаловать, ${data.user.name}! 👋`, data.user.avatar);
      await fetchStateOnce(true);
      startServerPolling();
      return { success: true };
    } else {
      return { success: false, error: data.error || 'Неверный пароль' };
    }
  } catch (err) {
    console.error('Login error:', err);
    return { success: false, error: 'Ошибка подключения к серверу' };
  }
}

function logoutUser() {
  setAuthSession(null);
  lastServerETag = null;
  closeAllModals();
  if (window.soundFx) soundFx.playClick();
  showToast('Вы вышли из аккаунта', '🔒');
  openLoginModal('admin');
}

function requireAdmin(actionCallback) {
  if (isAdmin()) {
    actionCallback();
    return;
  }
  showToast('Изменение очереди доступно только Администратору 🔒', '👑');
  if (window.soundFx) soundFx.playPop();
}

function openLoginModal(preselectUser = 'admin') {
  const modal = document.getElementById('modal-login');
  if (!modal) return;

  const usernameInput = document.getElementById('login-username');
  const passInput = document.getElementById('login-password');
  const errorMsg = document.getElementById('login-error-msg');
  const labelEl = document.getElementById('login-label-user');
  const userGrid = document.getElementById('login-user-grid');

  if (userGrid && state && state.members) {
    let pillsHtml = '';
    const memberKeys = Object.keys(state.members);
    if (!preselectUser || !state.members[preselectUser]) {
      preselectUser = memberKeys[0] || 'admin';
    }
    for (const [id, m] of Object.entries(state.members)) {
      const active = id === preselectUser ? ' active' : '';
      const crown = m.role === 'admin' || id === 'admin' ? ' 👑' : '';
      pillsHtml += `<button type="button" class="login-user-pill${active}" data-user="${id}">
        <span class="login-user-avatar">${m.avatar || '👤'}</span>
        <span class="login-user-name">${m.name}${crown}</span>
      </button>`;
    }
    userGrid.innerHTML = pillsHtml;
    userGrid.querySelectorAll('.login-user-pill').forEach(pill => {
      pill.addEventListener('click', () => {
        const u = pill.getAttribute('data-user');
        if (usernameInput) usernameInput.value = u;
        userGrid.querySelectorAll('.login-user-pill').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
        const nameText = pill.querySelector('.login-user-name')?.textContent || u;
        if (labelEl) labelEl.textContent = `Пароль для ${nameText}:`;
        if (passInput) {
          passInput.value = '';
          passInput.focus();
        }
      });
    });
  }

  if (usernameInput) usernameInput.value = preselectUser;
  if (passInput) {
    passInput.value = '';
    passInput.type = 'password';
  }
  if (errorMsg) errorMsg.classList.add('hidden');

  document.querySelectorAll('.login-user-pill').forEach(pill => {
    const u = pill.getAttribute('data-user');
    if (u === preselectUser) {
      pill.classList.add('active');
      const nameText = pill.querySelector('.login-user-name')?.textContent || u;
      if (labelEl) labelEl.textContent = `Пароль для ${nameText}:`;
    } else {
      pill.classList.remove('active');
    }
  });

  openModal('modal-login');
  setTimeout(() => { if (passInput) passInput.focus(); }, 150);
}

function openAccountModal() {
  const user = getCurrentUser();
  if (!user) {
    openLoginModal('admin');
    return;
  }

  const avatarEl = document.getElementById('acc-modal-avatar');
  const nameEl = document.getElementById('acc-modal-name');
  const roleEl = document.getElementById('acc-modal-role');
  const descEl = document.getElementById('acc-modal-desc');

  if (avatarEl) avatarEl.textContent = user.avatar || '👤';
  if (nameEl) nameEl.textContent = user.name || user.username;
  if (roleEl) {
    if (user.role === 'admin') {
      roleEl.textContent = '👑 Администратор';
      roleEl.style.background = 'rgba(16, 185, 129, 0.15)';
      roleEl.style.color = '#10b981';
    } else {
      roleEl.textContent = 'Дежурный';
      roleEl.style.background = 'rgba(59, 130, 246, 0.15)';
      roleEl.style.color = '#3b82f6';
    }
  }
  if (descEl) {
    if (user.role === 'admin') {
      descEl.textContent = 'Вы авторизованы как Серёжа. Вам доступны все права: изменение очереди, пропуск, обмен и сброс.';
    } else {
      descEl.textContent = `Вы авторизованы как ${user.name}. Вы можете отмечать помывку, когда наступит ваша очередь.`;
    }
  }

  openModal('modal-account');
}

// ========================================================
// STORAGE & SETTINGS LOAD/SAVE
// ========================================================
function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return JSON.parse(JSON.stringify(DEFAULT_STATE));
    const parsed = JSON.parse(raw);
    const baseQueue = (Array.isArray(parsed.baseQueue) && parsed.baseQueue.length > 0)
      ? parsed.baseQueue
      : (Array.isArray(parsed.queue) ? [...parsed.queue] : [...DEFAULT_STATE.baseQueue]);
    return {
      ...DEFAULT_STATE,
      ...parsed,
      baseQueue,
      debts: Array.isArray(parsed.debts) ? parsed.debts : [],
      pendingTakeover: parsed.pendingTakeover || null
    };
  } catch (e) {
    console.error('Failed to load state:', e);
    return JSON.parse(JSON.stringify(DEFAULT_STATE));
  }
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch (e) {
    return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch (e) {
    console.error('Failed to save settings:', e);
  }
}

function persistLocalState(stateObj) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stateObj));
  } catch (e) {
    console.warn('Failed to save full state to localStorage, attempting lean fallback without older photos:', e);
    try {
      // Keep full history records, but retain heavy base64 photos only for the 15 most recent entries in localStorage
      const leanState = {
        ...stateObj,
        history: (stateObj.history || []).map((h, idx) => (idx < 15 ? h : { ...h, photo: null }))
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(leanState));
    } catch (e2) {
      console.error('Failed to save even lean state to localStorage:', e2);
    }
  }
}

function saveState(skipCloudPush = false, actionType = null, memberId = null) {
  persistLocalState(state);

  if (!skipCloudPush) {
    pushStateToCloud(actionType, memberId);
  }
}

// ========================================================
// SOUND ENGINE (Web Audio API Synthesizer)
// ========================================================
class SoundEngine {
  constructor() {
    this.ctx = null;
  }

  init() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) this.ctx = new AudioCtx();
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume();
    }
  }

  playPop() {
    if (!settings.sound) return;
    this.init();
    if (!this.ctx) return;

    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    const now = this.ctx.currentTime;

    osc.type = 'sine';
    osc.frequency.setValueAtTime(320, now);
    osc.frequency.exponentialRampToValueAtTime(800, now + 0.08);

    gain.gain.setValueAtTime(0.35, now);
    gain.gain.exponentialRampToValueAtTime(0.01, now + 0.09);

    osc.connect(gain);
    gain.connect(this.ctx.destination);

    osc.start(now);
    osc.stop(now + 0.1);
  }

  // Pure Crystal Glass Ping (Символ идеальной чистоты)
  playCrystalChime() {
    if (!settings.sound) return;
    this.init();
    if (!this.ctx) return;

    const now = this.ctx.currentTime;
    const freqs = [2349.3, 4698.6]; // D7 fundamental + sparkling octave overtone

    freqs.forEach((freq, idx) => {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      const filter = this.ctx.createBiquadFilter();

      osc.type = idx === 0 ? 'sine' : 'triangle';
      osc.frequency.setValueAtTime(freq, now);

      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(freq, now);
      filter.Q.setValueAtTime(12, now);

      const amp = idx === 0 ? 0.38 : 0.18;
      gain.gain.setValueAtTime(amp, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + (idx === 0 ? 0.85 : 0.45));

      osc.connect(filter);
      filter.connect(gain);
      gain.connect(this.ctx.destination);

      osc.start(now);
      osc.stop(now + 0.9);
    });
  }

  // Sub-bass tactile pop for buttons (80Hz -> 30Hz)
  playSubClick() {
    if (!settings.sound) return;
    this.init();
    if (!this.ctx) return;

    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(95, now);
    osc.frequency.exponentialRampToValueAtTime(35, now + 0.04);

    gain.gain.setValueAtTime(0.24, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.045);

    osc.connect(gain);
    gain.connect(this.ctx.destination);

    osc.start(now);
    osc.stop(now + 0.05);
  }

  playVictory() {
    if (!settings.sound) return;
    this.init();
    if (!this.ctx) return;

    // Harmonic chord with subtle chorus detuning
    const notes = [523.25, 659.25, 783.99, 1046.50]; // C5, E5, G5, C6
    const now = this.ctx.currentTime;

    notes.forEach((freq, idx) => {
      [-4, 4].forEach(detuneCents => {
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        const startTime = now + idx * 0.07;

        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, startTime);
        osc.detune.setValueAtTime(detuneCents, startTime);

        gain.gain.setValueAtTime(0.18, startTime);
        gain.gain.exponentialRampToValueAtTime(0.001, startTime + 0.45);

        osc.connect(gain);
        gain.connect(this.ctx.destination);

        osc.start(startTime);
        osc.stop(startTime + 0.46);
      });
    });
  }

  playClick() {
    if (!settings.sound) return;
    this.playSubClick();
    this.init();
    if (!this.ctx) return;

    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    const now = this.ctx.currentTime;

    osc.type = 'sine';
    osc.frequency.setValueAtTime(850, now);
    gain.gain.setValueAtTime(0.08, now);
    gain.gain.exponentialRampToValueAtTime(0.01, now + 0.04);

    osc.connect(gain);
    gain.connect(this.ctx.destination);

    osc.start(now);
    osc.stop(now + 0.05);
  }

  playWash() {
    if (!settings.sound) return;
    this.init();
    if (!this.ctx) return;

    const now = this.ctx.currentTime;
    [420, 580, 720, 960].forEach((startFreq, i) => {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      const st = now + i * 0.05;

      osc.type = 'sine';
      osc.frequency.setValueAtTime(startFreq, st);
      osc.frequency.exponentialRampToValueAtTime(startFreq * 1.6, st + 0.1);

      gain.gain.setValueAtTime(0.2, st);
      gain.gain.exponentialRampToValueAtTime(0.001, st + 0.12);

      osc.connect(gain);
      gain.connect(this.ctx.destination);

      osc.start(st);
      osc.stop(st + 0.13);
    });
  }

  playCeramicClink() {
    if (!settings.sound) return;
    this.init();
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    [1318.5, 2637].forEach((freq, i) => {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(i === 0 ? 0.15 : 0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start(now);
      osc.stop(now + 0.3);
    });
  }

  playGentleChime() {
    if (!settings.sound) return;
    this.init();
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const notes = [659.25, 880.0, 1174.66]; // E5, A5, D6 friendly bell
    notes.forEach((freq, idx) => {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      const st = now + idx * 0.12;
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, st);
      gain.gain.setValueAtTime(0.12, st);
      gain.gain.exponentialRampToValueAtTime(0.001, st + 0.5);
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start(st);
      osc.stop(st + 0.52);
    });
  }

  playHaptic(style = 'light') {
    if (!('vibrate' in navigator)) return;
    try {
      if (style === 'tap') {
        navigator.vibrate(8);
      } else if (style === 'light') {
        navigator.vibrate(14);
      } else if (style === 'medium') {
        navigator.vibrate(26);
      } else if (style === 'reaction') {
        navigator.vibrate([10, 30, 15]);
      } else if (style === 'success' || style === 'victory') {
        navigator.vibrate([20, 50, 25, 40, 30]);
      } else if (style === 'error') {
        navigator.vibrate([40, 30, 40]);
      }
    } catch (e) {
      // Ignore vibration error
    }
  }
}

const soundFx = new SoundEngine();
window.soundFx = soundFx;

// ========================================================
// CELEBRATION FX (Confetti & Soap Bubbles)
// ========================================================
class CelebrationFX {
  constructor(canvasId) {
    this.canvas = document.getElementById(canvasId);
    this.ctx = this.canvas && typeof this.canvas.getContext === 'function' ? this.canvas.getContext('2d') : null;
    this.particles = [];
    this.animating = false;
    this.resizeTimer = null;
    if (this.canvas) {
      this.resize();
      window.addEventListener('resize', () => {
        if (this.resizeTimer) clearTimeout(this.resizeTimer);
        this.resizeTimer = setTimeout(() => this.resize(), 200);
      }, { passive: true });
    }
  }

  resize() {
    if (!this.canvas) return;
    this.width = this.canvas.width = window.innerWidth;
    this.height = this.canvas.height = window.innerHeight;
  }

  burst(accentColor = '#2563eb') {
    if (!this.canvas || !this.ctx) return;
    this.resize();
    const colors = [accentColor, '#facc15', '#38bdf8', '#4ade80', '#ec4899', '#ffffff'];

    const isLowPower = window.innerWidth < 640 || (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4);
    const confettiCount = isLowPower ? 55 : 90;
    const bubbleCount = isLowPower ? 20 : 35;
    const sparkleCount = isLowPower ? 14 : 24;

    for (let i = 0; i < confettiCount; i++) {
      this.particles.push({
        type: 'confetti',
        x: this.width / 2 + (Math.random() - 0.5) * 160,
        y: this.height * 0.42,
        vx: (Math.random() - 0.5) * 14,
        vy: -Math.random() * 16 - 6,
        size: Math.random() * 9 + 6,
        color: colors[Math.floor(Math.random() * colors.length)],
        rotation: Math.random() * 360,
        vRot: (Math.random() - 0.5) * 12,
        opacity: 1
      });
    }

    for (let i = 0; i < bubbleCount; i++) {
      this.particles.push({
        type: 'bubble',
        x: this.width * Math.random(),
        y: this.height * 0.6 + Math.random() * 100,
        vx: (Math.random() - 0.5) * 2,
        vy: -Math.random() * 3.5 - 1.5,
        radius: Math.random() * 20 + 10,
        wobble: Math.random() * Math.PI * 2,
        opacity: 0.85
      });
    }

    // 4-pointed golden sparkling stars
    for (let i = 0; i < sparkleCount; i++) {
      this.particles.push({
        type: 'sparkle',
        x: this.width / 2 + (Math.random() - 0.5) * 220,
        y: this.height * 0.45 + (Math.random() - 0.5) * 180,
        vx: (Math.random() - 0.5) * 5,
        vy: (Math.random() - 0.5) * 5,
        size: Math.random() * 8 + 4,
        scale: 0,
        maxScale: Math.random() * 1.2 + 0.8,
        color: '#facc15',
        opacity: 1
      });
    }

    if (!this.animating) {
      this.animating = true;
      this.animate();
    }
  }

  animate() {
    if (this.particles.length === 0) {
      this.ctx.clearRect(0, 0, this.width, this.height);
      this.animating = false;
      return;
    }

    this.ctx.clearRect(0, 0, this.width, this.height);

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];

      if (p.type === 'confetti') {
        p.x += p.vx;
        p.y += p.vy;
        p.vy += 0.45;
        p.vx *= 0.98;
        p.rotation += p.vRot;
        p.opacity -= 0.007;

        this.ctx.save();
        this.ctx.globalAlpha = Math.max(0, p.opacity);
        this.ctx.translate(p.x, p.y);
        this.ctx.rotate((p.rotation * Math.PI) / 180);
        this.ctx.fillStyle = p.color;
        this.ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.6);
        this.ctx.restore();
      } else if (p.type === 'bubble') {
        p.x += p.vx + Math.sin(p.wobble) * 0.8;
        p.y += p.vy;
        p.wobble += 0.05;
        p.opacity -= 0.006;

        this.ctx.save();
        this.ctx.globalAlpha = Math.max(0, p.opacity);
        this.ctx.beginPath();
        this.ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
        this.ctx.fillStyle = 'rgba(224, 242, 254, 0.25)';
        this.ctx.fill();
        this.ctx.lineWidth = 1.5;
        this.ctx.strokeStyle = 'rgba(56, 189, 248, 0.7)';
        this.ctx.stroke();

        this.ctx.beginPath();
        this.ctx.arc(p.x - p.radius * 0.35, p.y - p.radius * 0.35, p.radius * 0.25, 0, Math.PI * 2);
        this.ctx.fillStyle = 'rgba(255, 255, 255, 0.8)';
        this.ctx.fill();
        this.ctx.restore();
      } else if (p.type === 'sparkle') {
        p.x += p.vx;
        p.y += p.vy;
        p.vx *= 0.95;
        p.vy *= 0.95;
        p.scale += 0.08;
        p.opacity -= 0.015;

        const currentScale = Math.min(p.scale, p.maxScale);
        const sz = p.size * currentScale;

        this.ctx.save();
        this.ctx.globalAlpha = Math.max(0, p.opacity);
        this.ctx.translate(p.x, p.y);
        this.ctx.fillStyle = p.color;
        
        // Draw 4-point star
        this.ctx.beginPath();
        this.ctx.moveTo(0, -sz);
        this.ctx.quadraticCurveTo(0, 0, sz, 0);
        this.ctx.quadraticCurveTo(0, 0, 0, sz);
        this.ctx.quadraticCurveTo(0, 0, -sz, 0);
        this.ctx.quadraticCurveTo(0, 0, 0, -sz);
        this.ctx.fill();
        this.ctx.restore();
      }

      if (p.opacity <= 0 || p.y > this.height + 50) {
        this.particles.splice(i, 1);
      }
    }

    requestAnimationFrame(() => this.animate());
  }
}

const celebration = new CelebrationFX('fx-canvas');
window.celebration = celebration;

// ========================================================
// GESTURE CONTROLLER (VisionOS Mobile Micro-Interactions)
// ========================================================
class GestureController {
  constructor() {
    this.startX = 0;
    this.startY = 0;
    this.currentX = 0;
    this.currentY = 0;
    this.isDragging = false;
    this.isPTR = false;
    this.isRefreshing = false;
    this.isSheetDrag = false;
    this.activeSheet = null;
    this.rafPending = false;
    this.init();
  }

  init() {
    const ptrIndicator = document.getElementById('ptr-indicator');
    const ptrIcon = document.getElementById('ptr-icon');
    const ptrText = document.getElementById('ptr-text');

    document.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      this.startX = touch.clientX;
      this.startY = touch.clientY;
      this.currentX = touch.clientX;
      this.currentY = touch.clientY;
      this.isDragging = true;
      this.isPTR = false;
      this.isSheetDrag = false;
      this.activeSheet = null;

      // 1. Check if touch starts on an active Bottom Sheet Modal
      const openModal = document.querySelector('.modal-backdrop:not(.hidden)');
      if (openModal) {
        const modalCard = openModal.querySelector('.modal-card');
        if (modalCard) {
          const isHeader = Boolean(e.target.closest('.sheet-grab-bar, .modal-head'));
          const isAtTop = modalCard.scrollTop <= 2;
          if (isHeader || isAtTop) {
            this.isSheetDrag = true;
            this.activeSheet = modalCard;
          }
        }
        return;
      }

      // 2. Check if candidate for Pull-to-Refresh
      const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
      const inInteractive = Boolean(e.target.closest('input, textarea, select, button, #queue-track, .queue-card, .toast-notification'));
      if (scrollY <= 2 && !inInteractive && !this.isRefreshing) {
        this.isPTR = true;
      }
    }, { passive: true });

    document.addEventListener('touchmove', (e) => {
      if (!this.isDragging || e.touches.length !== 1) return;
      const touch = e.touches[0];
      this.currentX = touch.clientX;
      this.currentY = touch.clientY;

      if (!this.rafPending) {
        this.rafPending = true;
        requestAnimationFrame(() => {
          this.rafPending = false;
          if (!this.isDragging) return;

          const dx = this.currentX - this.startX;
          const dy = this.currentY - this.startY;

          // 1. Bottom Sheet dragging with Apple rubber-banding
          if (this.isSheetDrag && this.activeSheet) {
            if (dy > 0) {
              this.activeSheet.style.transform = `translateY(${dy}px)`;
            } else {
              // Upward rubber-banding resistance
              this.activeSheet.style.transform = `translateY(${dy * 0.22}px)`;
            }
            this.activeSheet.style.transition = 'none';
            return;
          }

          // 2. Pull-to-Refresh dragging
          if (this.isPTR && ptrIndicator && !this.isRefreshing) {
            const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
            if (scrollY <= 2 && dy > 0 && Math.abs(dy) > Math.abs(dx)) {
              const pullDist = Math.min(dy * 0.42, 70);
              if (pullDist > 8) {
                ptrIndicator.style.height = `${pullDist}px`;
                ptrIndicator.style.opacity = `${Math.min(pullDist / 36, 1)}`;
                if (ptrIcon) ptrIcon.style.transform = `rotate(${pullDist * 4.5}deg)`;
                if (ptrText) {
                  ptrText.textContent = pullDist >= 44 ? 'Отпустите для обновления...' : 'Потяните для обновления...';
                }
              }
            } else if (dy < 0) {
              this.isPTR = false;
              ptrIndicator.style.height = '0px';
              ptrIndicator.style.opacity = '0';
            }
          }
        });
      }
    }, { passive: true });

    document.addEventListener('touchend', async () => {
      if (!this.isDragging) return;
      this.isDragging = false;
      this.rafPending = false;
      const dx = this.currentX - this.startX;
      const dy = this.currentY - this.startY;

      // 1. Bottom Sheet release
      if (this.isSheetDrag && this.activeSheet) {
        const sheet = this.activeSheet;
        this.isSheetDrag = false;
        this.activeSheet = null;

        if (dy > 90) {
          sheet.style.transition = 'transform 0.24s cubic-bezier(0.16, 1, 0.3, 1)';
          sheet.style.transform = 'translateY(100%)';
          if (window.soundFx) soundFx.playHaptic('light');
          setTimeout(() => {
            closeAllModals();
            sheet.style.transform = '';
            sheet.style.transition = '';
          }, 220);
        } else {
          sheet.style.transition = 'transform 0.3s cubic-bezier(0.16, 1, 0.3, 1)';
          sheet.style.transform = 'translateY(0)';
          setTimeout(() => {
            sheet.style.transform = '';
            sheet.style.transition = '';
          }, 300);
        }
        return;
      }

      // 2. Pull-to-Refresh release
      if (this.isPTR && ptrIndicator && !this.isRefreshing) {
        this.isPTR = false;
        const pullDist = Math.min(dy * 0.42, 70);
        if (pullDist >= 44) {
          this.isRefreshing = true;
          ptrIndicator.style.height = '50px';
          ptrIndicator.style.opacity = '1';
          if (ptrIcon) ptrIcon.classList.add('ptr-spin');
          if (ptrText) ptrText.textContent = 'Обновление данных...';
          if (window.soundFx) soundFx.playHaptic('tap');

          try {
            await fetchStateOnce(true);
            if (ptrText) ptrText.textContent = 'Обновлено! ✨';
            if (window.soundFx) soundFx.playCrystalChime();
          } catch (err) {
            if (ptrText) ptrText.textContent = 'Ошибка обновления';
          }

          setTimeout(() => {
            ptrIndicator.style.height = '0px';
            ptrIndicator.style.opacity = '0';
            if (ptrIcon) {
              ptrIcon.classList.remove('ptr-spin');
              ptrIcon.style.transform = '';
            }
            this.isRefreshing = false;
          }, 450);
          return;
        } else {
          ptrIndicator.style.height = '0px';
          ptrIndicator.style.opacity = '0';
          if (ptrIcon) ptrIcon.style.transform = '';
        }
      }

      // 3. Tab horizontal swipe
      const hasOpenModal = Boolean(document.querySelector('.modal-backdrop:not(.hidden)'));
      if (hasOpenModal) return;

      const target = document.elementFromPoint(this.startX, this.startY);
      if (target && target.closest('#queue-track, input, textarea, select, button, .queue-card, .toast-notification')) {
        return;
      }

      if (Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 1.6) {
        const tabs = ['tab-duty', 'tab-history', 'tab-stats'];
        const currentTab = settings.activeTab || 'tab-duty';
        const currentIndex = tabs.indexOf(currentTab);

        if (dx < -65 && currentIndex < tabs.length - 1) {
          switchTab(tabs[currentIndex + 1]);
          if (window.soundFx) soundFx.playHaptic('tap');
        } else if (dx > 65 && currentIndex > 0) {
          switchTab(tabs[currentIndex - 1]);
          if (window.soundFx) soundFx.playHaptic('tap');
        }
      }
    });

    window.addEventListener('resize', () => {
      updateTabIndicator();
    });

    window.addEventListener('orientationchange', () => {
      setTimeout(updateTabIndicator, 100);
    });
  }
}

// ========================================================
// SYNCHRONIZATION ENGINE (In-Memory ETag 304 + Ultra-Fast Adaptive Polling + Battery Saver)
// ========================================================
let serverPollInterval = null;
let lastServerETag = null;

function updateConnectionUI(online) {
  const dot = document.querySelector('.cloud-dot');
  const label = document.getElementById('cloud-status-label');
  if (online) {
    if (dot) dot.className = 'cloud-dot local-connected';
    if (label) label.textContent = 'Сервер онлайн 🟢';
  } else {
    if (dot) dot.className = 'cloud-dot';
    if (label) label.textContent = 'Офлайн (локально)';
  }
}

let lastProcessedPingTs = 0;

function applyServerState(serverState) {
  if (!serverState || !serverState.queue || !Array.isArray(serverState.queue)) return;

  const sTakeover = serverState.pendingTakeover ? `${serverState.pendingTakeover.skippedBy}->${serverState.pendingTakeover.coveredBy}` : 'none';
  const lTakeover = state.pendingTakeover ? `${state.pendingTakeover.skippedBy}->${state.pendingTakeover.coveredBy}` : 'none';
  const sBase = Array.isArray(serverState.baseQueue) ? serverState.baseQueue.join(',') : '';
  const lBase = Array.isArray(state.baseQueue) ? state.baseQueue.join(',') : '';
  const sWash = serverState.activeWash ? `${serverState.activeWash.memberId}-${serverState.activeWash.startedAt}` : 'none';
  const lWash = state.activeWash ? `${state.activeWash.memberId}-${state.activeWash.startedAt}` : 'none';
  const sPing = serverState.activePing ? `${serverState.activePing.from}-${serverState.activePing.to}-${serverState.activePing.timestamp}` : 'none';
  const lPing = state.activePing ? `${state.activePing.from}-${state.activePing.to}-${state.activePing.timestamp}` : 'none';
  const sHist = (serverState.history || []).slice(0, 2).map(h => `${h.id}:${h.isSkip ? 's' : 'w'}`).join(',');
  const lHist = (state.history || []).slice(0, 2).map(h => `${h.id}:${h.isSkip ? 's' : 'w'}`).join(',');
  
  const sHash = `${serverState.currentQueueIndex}-${serverState.dutyStartedAt}-${(serverState.history || []).length}-${(serverState.debts || []).length}-${sTakeover}-${sBase}-${sWash}-${sPing}-${sHist}`;
  const lHash = `${state.currentQueueIndex}-${state.dutyStartedAt}-${(state.history || []).length}-${(state.debts || []).length}-${lTakeover}-${lBase}-${lWash}-${lPing}-${lHist}`;

  // Process incoming gentle reminder ping
  if (serverState.activePing && serverState.activePing.timestamp > lastProcessedPingTs) {
    lastProcessedPingTs = serverState.activePing.timestamp;
    if (Date.now() - serverState.activePing.timestamp < 45000) {
      const fromName = (serverState.members && serverState.members[serverState.activePing.from]) ? serverState.members[serverState.activePing.from].name : 'Семья';
      const toName = (serverState.members && serverState.members[serverState.activePing.to]) ? serverState.members[serverState.activePing.to].name : 'дежурному';
      const me = getCurrentUser();
      if (me && me.username === serverState.activePing.to) {
        showToast(`🔔 ${fromName} деликатно напоминает: раковина ждёт героя ✨`, 5000);
        if (window.soundFx) {
          soundFx.playGentleChime();
          soundFx.playHaptic('reaction');
        }
      } else if (!me || me.username !== serverState.activePing.from) {
        showToast(`🔔 ${fromName} напомнил(а) ${toName} о дежурстве ✨`, 4000);
      }
    }
  }

  const wasInitial = !isInitialSyncDone;
  isInitialSyncDone = true;

  if (sHash !== lHash || wasInitial || JSON.stringify(serverState.queue) !== JSON.stringify(state.queue) || JSON.stringify(serverState.stats) !== JSON.stringify(state.stats)) {
    const prevWasher = getCurrentDutyMember() ? getCurrentDutyMember().name : null;
    const baseQueue = (Array.isArray(serverState.baseQueue) && serverState.baseQueue.length > 0)
      ? serverState.baseQueue
      : (Array.isArray(serverState.queue) ? [...serverState.queue] : [...DEFAULT_STATE.baseQueue]);
    state = {
      ...DEFAULT_STATE,
      ...serverState,
      baseQueue,
      debts: Array.isArray(serverState.debts) ? serverState.debts : [],
      pendingTakeover: serverState.pendingTakeover || null,
      activeWash: serverState.activeWash || null,
      activePing: serverState.activePing || null
    };
    try {
      persistLocalState(state);
    } catch (e) {
      console.warn('Failed to persist server state locally:', e);
    }
    renderAll();

    const newWasher = getCurrentDutyMember() ? getCurrentDutyMember().name : null;
    // Play celebration sound and effects only on user-driven transitions, not on hydration
    if (!wasInitial && prevWasher && newWasher && prevWasher !== newWasher) {
      soundFx.playCeramicClink();
      soundFx.playVictory();
      celebration.burst(getCurrentDutyMember().color);
    }
  }
}

async function fetchStateOnce(force = false) {
  if (document.hidden && !force) return;
  if (isFetchingState && !force) return;

  isFetchingState = true;
  try {
    const session = getAuthSession();
    const headers = {};
    if (lastServerETag && !force) {
      headers['If-None-Match'] = lastServerETag;
    }
    if (session && session.user && session.user.username && session.token) {
      headers['X-Auth-User'] = encodeURIComponent(session.user.username);
      headers['X-Auth-Token'] = encodeURIComponent(session.token);
    }

    const apiUrl = getCloudApiUrl('/api/state');
    const isFirebase = apiUrl.includes('firebaseio.com');
    let res;
    try {
      res = await fetch(apiUrl, { headers: isFirebase ? {} : headers, cache: 'no-store' });
      if (!res.ok && apiUrl !== '/api/state') {
        res = await fetch('/api/state', { headers, cache: 'no-store' });
      }
    } catch (netErr) {
      if (apiUrl !== '/api/state') {
        res = await fetch('/api/state', { headers, cache: 'no-store' });
      } else {
        throw netErr;
      }
    }

    if (res.status === 304) {
      // 304 Not Modified: 0 body bytes transferred! In-memory check passed in <1ms.
      updateConnectionUI(true);
      return;
    }

    if (res.status === 401) {
      if (session && session.user && session.token) {
        setAuthSession(null);
        openLoginModal('admin');
      }
      updateConnectionUI(false);
      return;
    }

    if (res.status === 503) {
      const errData = await res.json().catch(() => ({}));
      if (errData && errData.maintenance) {
        window.location.href = './maintenance.html';
        return;
      }
    }

    if (res.ok) {
      const etag = res.headers.get('ETag');
      if (etag) lastServerETag = etag;

      const data = await res.json();
      const serverState = (data && data.state) ? data.state : data;
      applyServerState(serverState);
      updateConnectionUI(true);
    } else {
      updateConnectionUI(false);
    }
  } catch (e) {
    updateConnectionUI(false);
  } finally {
    isFetchingState = false;
  }
}

function startServerPolling() {
  if (serverPollInterval) {
    clearInterval(serverPollInterval);
    serverPollInterval = null;
  }

  // If tab is in background, never poll (saves mobile battery and CPU)
  if (document.hidden) return;

  // Ultra-light in-memory ETag polling every 3.5s (0 body bytes overhead when 304)
  serverPollInterval = setInterval(() => {
    if (!document.hidden) {
      fetchStateOnce();
    }
  }, 3500);
}

function stopServerPolling() {
  if (serverPollInterval) {
    clearInterval(serverPollInterval);
    serverPollInterval = null;
  }
}

async function initCloudSync() {
  await fetchStateOnce(true);
  startServerPolling();
}

async function pushStateToCloud(actionType = null) {
  const session = getAuthSession();
  if (!session || !session.user || !session.token) {
    console.warn('Blocked: Not authenticated.');
    return;
  }

  try {
    const apiUrl = getCloudApiUrl('/api/state');
    const isFirebase = apiUrl.includes('firebaseio.com');

    const payload = {
      ...state,
      _authUser: session.user.username,
      _authToken: session.token,
      _action: actionType || ''
    };
    const headers = {
      'Content-Type': 'application/json',
      'X-Auth-User': encodeURIComponent(session.user.username),
      'X-Auth-Token': encodeURIComponent(session.token)
    };

    let fetchOpts;
    if (isFirebase) {
      // Firebase Realtime Database: PUT replaces the node, only standard headers allowed by Firebase CORS
      fetchOpts = {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state)
      };
    } else {
      fetchOpts = {
        method: 'POST',
        headers,
        body: JSON.stringify(payload)
      };
    }

    let res;
    try {
      res = await fetch(apiUrl, fetchOpts);
      if (!res.ok && res.status !== 401 && res.status !== 403 && apiUrl !== '/api/state') {
        res = await fetch('/api/state', {
          method: 'POST',
          headers,
          body: JSON.stringify(payload)
        });
      }
    } catch (netErr) {
      if (apiUrl !== '/api/state') {
        res = await fetch('/api/state', {
          method: 'POST',
          headers,
          body: JSON.stringify(payload)
        });
      } else {
        throw netErr;
      }
    }

    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && data.etag) {
        lastServerETag = data.etag;
      }
      updateConnectionUI(true);
      await fetchStateOnce(true);
    } else if (res.status === 401) {
      console.warn('Authentication token expired or rejected by server.');
      setAuthSession(null);
      openLoginModal('admin');
    } else if (res.status === 403) {
      const errData = await res.json().catch(() => ({}));
      showToast(errData.error || 'Действие отклонено сервером', '🔒');
      await fetchStateOnce(true);
    } else {
      const errData = await res.json().catch(() => ({}));
      showToast(errData.error || 'Не удалось сохранить изменения', '⚠️');
      await fetchStateOnce(true);
    }
  } catch (e) {
    console.warn('Failed to push state to server:', e);
    const label = document.getElementById('cloud-status-label');
    if (label) label.textContent = 'Ошибка отправки 🔴';
  }
}

async function updateState(actionPayload) {
  const session = getAuthSession();
  if (!session || !session.user || !session.token) {
    openLoginModal('admin');
    return null;
  }

  try {
    const headers = {
      'Content-Type': 'application/json',
      'X-Auth-User': encodeURIComponent(session.user.username),
      'X-Auth-Token': encodeURIComponent(session.token)
    };
    const res = await fetch(getCloudApiUrl('/api/state'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...actionPayload,
        _authUser: session.user.username,
        _authToken: session.token
      })
    });

    if (res.ok) {
      const data = await res.json().catch(() => null);
      const etag = (data && data.etag) || res.headers.get('ETag');
      if (etag) lastServerETag = etag;
      await fetchStateOnce(true);
      return data;
    }

    if (res.status === 401) {
      setAuthSession(null);
      openLoginModal('admin');
      return null;
    }

    if (res.status === 403) {
      const errData = await res.json().catch(() => ({}));
      showToast(errData.error || 'Действие отклонено сервером', '🔒');
      return null;
    }

    const errData = await res.json().catch(() => ({}));
    showToast(errData.error || 'Не удалось выполнить действие', '⚠️');
    await fetchStateOnce(true);
    return null;
  } catch (e) {
    console.warn('Failed to update state:', e);
    showToast('Не удалось выполнить действие', '⚠️');
    return null;
  }
}

// Smart Battery Saver: Pause sync and polling when screen is locked or tab is hidden
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopServerPolling();
  } else {
    fetchStateOnce();
    startServerPolling();
  }
});

let resumeThrottleTimer = null;
function handleThrottledResume() {
  if (document.hidden) return;
  if (resumeThrottleTimer) return;
  resumeThrottleTimer = setTimeout(() => {
    resumeThrottleTimer = null;
  }, 1200);
  fetchStateOnce();
}

if (typeof window.addEventListener === 'function') {
  window.addEventListener('pageshow', handleThrottledResume);
  window.addEventListener('focus', handleThrottledResume);
}

// ========================================================
// CORE TURN & WASH LOGIC
// ========================================================
function getActiveDebts() {
  if (!state.debts || !Array.isArray(state.debts)) return [];
  return state.debts;
}

function getActiveDebtForMember(scheduledMemberId) {
  const debts = getActiveDebts();
  return debts.find(d => d.toMemberId === scheduledMemberId);
}

function getCurrentDutyInfo() {
  const scheduledMemberId = state.queue[state.currentQueueIndex];
  const scheduledMember = (state.members && state.members[scheduledMemberId]) || (DEFAULT_STATE.members[scheduledMemberId] || DEFAULT_STATE.members.mama);

  // Check if current person is covering an immediate skip
  if (state.pendingTakeover && state.pendingTakeover.coveredBy === scheduledMemberId) {
    const skippedMember = (state.members && state.members[state.pendingTakeover.skippedBy]) || DEFAULT_STATE.members.mama;
    return {
      member: scheduledMember,
      scheduledMember: scheduledMember,
      isDebtWorkoff: false,
      debt: null,
      isCovering: true,
      coveringFor: skippedMember
    };
  }

  // Check if someone owes a debt to scheduledMember
  const debt = getActiveDebtForMember(scheduledMemberId);
  if (debt && state.members && state.members[debt.fromMemberId]) {
    return {
      member: state.members[debt.fromMemberId],
      scheduledMember: scheduledMember,
      isDebtWorkoff: true,
      debt: debt,
      isCovering: false,
      coveringFor: null
    };
  }

  return {
    member: scheduledMember,
    scheduledMember: scheduledMember,
    isDebtWorkoff: false,
    debt: null,
    isCovering: false,
    coveringFor: null
  };
}

const getEffectiveDuty = getCurrentDutyInfo;

function getCurrentDutyMember() {
  return getCurrentDutyInfo().member;
}

function handleWashDone(note = '', photo = null) {
  const dutyInfo = getCurrentDutyInfo();
  const currentMember = dutyInfo.member;
  const user = getCurrentUser();
  const isAdm = isAdmin();

  if (!isLoggedIn()) {
    openLoginModal();
    return;
  }

  if (!isAdm && user.username !== currentMember.id) {
    showToast(`Сейчас дежурит ${currentMember.name}. Отметить может только он(а)!`, '⏳');
    if (window.soundFx) soundFx.playPop();
    return;
  }

  const now = Date.now();
  const durationMs = Math.max(0, now - (state.dutyStartedAt || now));

  // Store undo action
  undoAction = {
    memberId: currentMember.id,
    prevQueueIndex: state.currentQueueIndex,
    prevQueue: [...state.queue],
    prevBaseQueue: state.baseQueue ? [...state.baseQueue] : null,
    prevStats: { ...state.stats },
    prevDebts: JSON.parse(JSON.stringify(state.debts || [])),
    prevPendingTakeover: state.pendingTakeover ? { ...state.pendingTakeover } : null,
    prevDutyStartedAt: state.dutyStartedAt,
    historyItemId: now
  };

  // 1. Increment individual count
  state.stats[currentMember.id] = (state.stats[currentMember.id] || 0) + 1;

  // 2. If this was a debt payback, settle the debt!
  let noteText = (note || '').trim();
  if (dutyInfo.isDebtWorkoff) {
    state.debts = (state.debts || []).filter(d => d.id !== dutyInfo.debt.id);
    if (!noteText) {
      noteText = `Отработка долга: возврат смены за ${dutyInfo.scheduledMember.name} 🤝✨`;
    }
  }

  // 3. If this was covering a skip, create the debt owed to currentMember!
  if (dutyInfo.isCovering && state.pendingTakeover) {
    if (!state.debts) state.debts = [];
    state.debts.push({
      id: Date.now(),
      fromMemberId: state.pendingTakeover.skippedBy,
      toMemberId: currentMember.id,
      createdAt: Date.now()
    });
    if (!noteText) {
      noteText = `Выручка смены: помыто за ${dutyInfo.coveringFor.name} (долг начислен) 🛡️🧼`;
    }
    state.pendingTakeover = null;
  }

  // 4. Add rich history entry
  const historyItem = {
    id: now,
    memberId: currentMember.id,
    timestamp: now,
    durationMs: durationMs,
    note: noteText,
    isDebtWorkoff: dutyInfo.isDebtWorkoff,
    paidDebtTo: dutyInfo.isDebtWorkoff ? dutyInfo.scheduledMember.id : null,
    isCovering: dutyInfo.isCovering,
    photo: isSafePhotoDataUrl(photo) ? photo : null,
    reactions: { love: 0, clap: 0, star: 0 }
  };
  state.history.unshift(historyItem);

  // Keep up to 200 history entries
  if (state.history.length > 200) state.history.pop();

  // 5. Move queue to next person (since scheduled shift was fulfilled)
  const isEndOfCycle = (state.currentQueueIndex >= state.queue.length - 1);
  if (isEndOfCycle) {
    // Remember who actually closed the circle before restoring baseQueue
    const completedMember = state.queue[state.currentQueueIndex];
    const hasValidBaseQueue = Array.isArray(state.baseQueue) && state.baseQueue.length === state.queue.length;
    if (hasValidBaseQueue) {
      state.queue = [...state.baseQueue];
      const basePos = state.baseQueue.indexOf(completedMember);
      state.currentQueueIndex = basePos >= 0 ? (basePos + 1) % state.baseQueue.length : 0;
    } else {
      state.currentQueueIndex = 0;
    }
  } else {
    state.currentQueueIndex = state.currentQueueIndex + 1;
  }
  state.dutyStartedAt = now;

  saveState(false, 'wash');
  renderAll();

  // Celebratory FX & Spatial Audio
  if (window.soundFx) {
    soundFx.playCrystalChime();
    soundFx.playWash();
    soundFx.playVictory();
    soundFx.playHaptic('victory');
  }
  if (window.celebration) celebration.burst(currentMember.color);

  // Show Toast
  const verb = (currentMember.id === 'mama') ? 'помыла' : 'помыл';
  const photoText = historyItem.photo ? ' 📸 с фото чистоты!' : '';
  if (dutyInfo.isDebtWorkoff) {
    showUndoToast(`${currentMember.name} ${verb} посуду и закрыл(а) долг перед ${dutyInfo.scheduledMember.name}! 🤝✨`);
  } else if (dutyInfo.isCovering) {
    showUndoToast(`${currentMember.name} ${verb} посуду за ${dutyInfo.coveringFor.name}! Долг начислен 🛡️✨`);
  } else {
    showUndoToast(`${currentMember.name} ${verb} посуду!${photoText} Отлично! 🧼`);
  }
}

function handleUndo() {
  if (!undoAction) return;

  const user = getCurrentUser();
  const isAdm = isAdmin();

  if (!isAdm && (!user || user.username !== undoAction.memberId)) {
    showToast('Отменить помывку может только тот, кто помыл, или Серёжа 🔒', 'ℹ️');
    return;
  }

  state.stats = { ...undoAction.prevStats };
  if (undoAction.prevDebts) {
    state.debts = JSON.parse(JSON.stringify(undoAction.prevDebts));
  }
  if (undoAction.prevPendingTakeover !== undefined) {
    state.pendingTakeover = undoAction.prevPendingTakeover ? { ...undoAction.prevPendingTakeover } : null;
  }
  if (undoAction.prevQueue) {
    state.queue = [...undoAction.prevQueue];
  }
  if (undoAction.prevBaseQueue) {
    state.baseQueue = [...undoAction.prevBaseQueue];
  }
  state.currentQueueIndex = undoAction.prevQueueIndex;
  state.dutyStartedAt = undoAction.prevDutyStartedAt;
  state.history = state.history.filter(h => h.id !== undoAction.historyItemId);

  undoAction = null;
  hideUndoToast();
  saveState(false, 'undo');
  renderAll();
  if (window.soundFx) soundFx.playClick();
  showToast('Действие отменено ↩️', 'ℹ️');
}

function handleSkipTurn() {
  const dutyInfo = getCurrentDutyInfo();
  const current = dutyInfo.member;

  // Cannot skip a debt workoff shift!
  if (dutyInfo.isDebtWorkoff) {
    showToast(`Нельзя пропустить отработку долга! Вы должны вернуть смену ${dutyInfo.scheduledMember.name} 🔒`, '⚠️');
    if (window.soundFx) soundFx.playPop();
    return;
  }

  // Next person takes the shift
  const nextIdx = (state.currentQueueIndex + 1) % state.queue.length;
  const nextMemberId = state.queue[nextIdx];
  const nextMember = state.members[nextMemberId] || current;

  // Store undo action
  undoAction = {
    memberId: current.id,
    prevQueueIndex: state.currentQueueIndex,
    prevStats: { ...state.stats },
    prevDebts: JSON.parse(JSON.stringify(state.debts || [])),
    prevPendingTakeover: state.pendingTakeover ? { ...state.pendingTakeover } : null,
    prevDutyStartedAt: state.dutyStartedAt,
    historyItemId: Date.now()
  };

  // Set pendingTakeover: nextMember will cover current's shift
  state.pendingTakeover = {
    skippedBy: current.id,
    coveredBy: nextMember.id,
    timestamp: Date.now()
  };

  state.currentQueueIndex = nextIdx;
  state.dutyStartedAt = Date.now();

  // Add history record for skip
  const skipHistoryItem = {
    id: undoAction.historyItemId,
    memberId: current.id,
    timestamp: Date.now(),
    isSkip: true,
    debtOwedTo: nextMember.id,
    note: `⏩ Пропуск смены: ${nextMember.name} выручает ${current.name} (будет записан долг) ⚠️`
  };
  state.history.unshift(skipHistoryItem);
  if (state.history.length > 200) state.history.pop();

  saveState(false, 'skip');
  renderAll();
  if (window.soundFx) {
    soundFx.playPop();
    soundFx.playHaptic('medium');
  }
  showUndoToast(`Очередь передана ${nextMember.name}. После помывки ${current.name} останется должен 1 смену ⏩`, 6000);
}

function handleSwapTurn(targetMemberId) {
  const currentMember = getCurrentDutyMember();
  if (targetMemberId === currentMember.id) return;

  const targetIdx = state.queue.indexOf(targetMemberId);
  if (targetIdx !== -1) {
    if (!Array.isArray(state.baseQueue) || state.baseQueue.length !== state.queue.length) {
      state.baseQueue = [...state.queue];
    }

    undoAction = {
      memberId: currentMember.id,
      prevQueueIndex: state.currentQueueIndex,
      prevQueue: [...state.queue],
      prevBaseQueue: [...state.baseQueue],
      prevStats: { ...state.stats },
      prevDebts: JSON.parse(JSON.stringify(state.debts || [])),
      prevPendingTakeover: state.pendingTakeover ? { ...state.pendingTakeover } : null,
      prevDutyStartedAt: state.dutyStartedAt,
      historyItemId: Date.now()
    };

    const temp = state.queue[state.currentQueueIndex];
    state.queue[state.currentQueueIndex] = state.queue[targetIdx];
    state.queue[targetIdx] = temp;

    state.dutyStartedAt = Date.now();
    saveState(false, 'swap');
    renderAll();
    if (window.soundFx) {
      soundFx.playClick();
      soundFx.playHaptic('medium');
    }
    closeAllModals();
    showToast(`Обмен применён на текущий круг. В конце цикла очередь вернётся к исходной 🔄`, 'ℹ️');
  }
}

function handleReaction(historyId, reactionType) {
  const item = state.history.find(h => h.id === historyId);
  if (!item) return;

  if (!item.reactions) item.reactions = { love: 0, clap: 0, star: 0 };
  item.reactions[reactionType] = (item.reactions[reactionType] || 0) + 1;

  if (window.soundFx) {
    soundFx.playPop();
    soundFx.playHaptic('reaction');
  }
  saveState(false, 'reaction');
  renderHistory();
}

// ========================================================
// RENDERING & TAB SWITCHING ENGINE
// ========================================================
// VisionOS Glass Sliding Tab Highlight
function updateTabIndicator(activeBtn) {
  const indicator = document.getElementById('tab-sliding-indicator');
  const pill = document.getElementById('tab-bar-pill');
  if (!indicator || !pill) return;
  const targetBtn = activeBtn || pill.querySelector('.tab-item.active');
  if (!targetBtn) return;

  const pillRect = pill.getBoundingClientRect();
  const btnRect = targetBtn.getBoundingClientRect();

  if (pillRect.width === 0 || btnRect.width === 0) return;

  const left = btnRect.left - pillRect.left;
  const width = btnRect.width;

  indicator.style.transform = `translateX(${left}px)`;
  indicator.style.width = `${width}px`;
  indicator.style.opacity = '1';
}

// High-performance DOM Element Cache for low-end mobile devices
const domCache = new Map();
function getCachedEl(id) {
  let el = domCache.get(id);
  if (!el || (typeof el.isConnected === 'boolean' && !el.isConnected)) {
    el = document.getElementById(id);
    if (el) domCache.set(id, el);
  }
  return el;
}

let isDutyDirty = true;
let isHistoryDirty = true;
let isStatsDirty = true;

function markAllTabsDirty() {
  isDutyDirty = true;
  isHistoryDirty = true;
  isStatsDirty = true;
}

function updateLiveTickers() {
  if (state.activeWash && state.activeWash.startedAt) {
    const liveWashText = getCachedEl('hero-live-wash-text');
    if (liveWashText) {
      const washerId = state.activeWash.memberId;
      const washerMember = (state.members && state.members[washerId]) ? state.members[washerId] : getCurrentDutyMember();
      const elapsedSec = Math.max(0, Math.floor((Date.now() - state.activeWash.startedAt) / 1000));
      const mins = Math.floor(elapsedSec / 60);
      const secs = elapsedSec % 60;
      const timeStr = mins > 0 ? `${mins} мин ${secs} сек` : `${secs} сек`;
      const expectedText = `${washerMember.name} моет прямо сейчас (${timeStr})`;
      if (liveWashText.textContent !== expectedText) {
        liveWashText.textContent = expectedText;
      }
    }
  }

  const heroTimer = getCachedEl('hero-timer');
  if (heroTimer && state.dutyStartedAt) {
    const expectedDuty = `⏱️ ${formatDutyDuration(state.dutyStartedAt)}`;
    if (heroTimer.textContent !== expectedDuty) {
      heroTimer.textContent = expectedDuty;
    }
  }

  const progressFill = getCachedEl('dish-progress-fill');
  if (progressFill && state.dutyStartedAt) {
    const elapsedHours = (Date.now() - state.dutyStartedAt) / 3600000;
    const progress = Math.min(1, Math.max(0.04, elapsedHours / 24));
    const circumference = 339.29;
    const offset = String(circumference * (1 - progress));
    if (progressFill.style.strokeDashoffset !== offset) {
      progressFill.style.strokeDashoffset = offset;
    }
  }
}

let liveTickerInterval = null;
function initLiveTicker() {
  if (liveTickerInterval) clearInterval(liveTickerInterval);
  liveTickerInterval = setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return;
    updateLiveTickers();
  }, 1000);
}

// Rolling Number Ticker with Micro-Punch
function animateNumber(element, startVal, endVal, duration = 650, templateFn = (v) => v) {
  if (!element) return;
  if (isNaN(startVal) || isNaN(endVal) || startVal === endVal) {
    element.textContent = templateFn(endVal);
    return;
  }
  const startTime = performance.now();
  element.classList.add('number-pop');

  function update(now) {
    const elapsed = now - startTime;
    const progress = Math.min(elapsed / duration, 1);
    const ease = 1 - Math.pow(1 - progress, 3);
    const currentVal = Math.round(startVal + (endVal - startVal) * ease);
    element.textContent = templateFn(currentVal);

    if (progress < 1) {
      requestAnimationFrame(update);
    } else {
      element.textContent = templateFn(endVal);
      setTimeout(() => element.classList.remove('number-pop'), 200);
    }
  }
  requestAnimationFrame(update);
}

function switchTab(targetTabId, shouldScroll = true) {
  if (!targetTabId || !getCachedEl(targetTabId)) {
    targetTabId = 'tab-duty';
  }

  // Update nav buttons in bottom dock
  let activeTabBtn = null;
  document.querySelectorAll('.tab-item').forEach(b => {
    const isTarget = b.getAttribute('data-tab') === targetTabId;
    b.classList.toggle('active', isTarget);
    if (isTarget) activeTabBtn = b;
  });

  // Update tab views
  document.querySelectorAll('.tab-view').forEach(view => {
    const isTarget = view.id === targetTabId;
    view.classList.toggle('active', isTarget);
  });

  updateTabIndicator(activeTabBtn);

  settings.activeTab = targetTabId;
  saveSettings();

  // Lazy render: only render target tab if dirty or not yet rendered
  if (targetTabId === 'tab-duty' && isDutyDirty) {
    renderDutyTab();
    isDutyDirty = false;
  } else if (targetTabId === 'tab-history' && isHistoryDirty) {
    renderHistory();
    isHistoryDirty = false;
  } else if (targetTabId === 'tab-stats' && isStatsDirty) {
    renderStats();
    isStatsDirty = false;
  }

  if (shouldScroll) {
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
}

function renderActiveTab() {
  renderAll();
}

function renderAll(forceAll = false) {
  renderAuthStatus();
  renderProfileUI();

  if (forceAll) {
    renderDutyTab();
    renderHistory();
    renderStats();
    isDutyDirty = false;
    isHistoryDirty = false;
    isStatsDirty = false;
    return;
  }

  markAllTabsDirty();

  const activeTab = settings.activeTab || 'tab-duty';
  if (activeTab === 'tab-duty') {
    renderDutyTab();
    isDutyDirty = false;
  } else if (activeTab === 'tab-history') {
    renderHistory();
    isHistoryDirty = false;
  } else if (activeTab === 'tab-stats') {
    renderStats();
    isStatsDirty = false;
  } else {
    renderDutyTab();
    isDutyDirty = false;
  }
}

let lastRenderedQueueHash = '';

function renderDutyTab() {
  const dutyInfo = getCurrentDutyInfo();
  const current = dutyInfo.member;
  const debts = getActiveDebts();

  // Hero components
  const heroCard = getCachedEl('duty-hero');
  const heroAmbientGlow = getCachedEl('hero-ambient-glow');
  const heroAvatar = getCachedEl('hero-avatar');
  const heroName = getCachedEl('hero-name');
  const heroRoleTitle = getCachedEl('hero-role-title');
  const heroTimer = getCachedEl('hero-timer');
  const heroStreak = getCachedEl('hero-streak');
  const heroAura = getCachedEl('hero-aura');
  const heroDebtBadge = getCachedEl('hero-debt-badge');
  const washBtnTitle = getCachedEl('wash-btn-title');
  const washBtnSub = getCachedEl('wash-btn-sub');

  if (heroDebtBadge) {
    if (dutyInfo.isDebtWorkoff) {
      heroDebtBadge.className = 'hero-debt-badge workoff';
      heroDebtBadge.innerHTML = `Отработка долга за ${getMemberAccusative(dutyInfo.scheduledMember)}`;
      heroDebtBadge.classList.remove('hidden');
      if (washBtnTitle) washBtnTitle.textContent = 'Закрыть долг';
      if (washBtnSub) washBtnSub.textContent = `Помыть за ${getMemberAccusative(dutyInfo.scheduledMember)}`;
    } else if (dutyInfo.isCovering) {
      heroDebtBadge.className = 'hero-debt-badge workoff';
      heroDebtBadge.innerHTML = `Выручка: ${dutyInfo.member.name} моет за ${dutyInfo.coveringFor.name}`;
      heroDebtBadge.classList.remove('hidden');
      if (washBtnTitle) washBtnTitle.textContent = 'Выручить и помыть';
      if (washBtnSub) washBtnSub.textContent = `Смена запишется в долг ${dutyInfo.coveringFor.name}`;
    } else {
      const myDebts = debts.filter(d => d.fromMemberId === current.id);
      const debtsToMe = debts.filter(d => d.toMemberId === current.id);

      if (myDebts.length > 0) {
        const creditorNames = myDebts.map(d => state.members[d.toMemberId]?.name || 'семьей').join(', ');
        heroDebtBadge.className = 'hero-debt-badge pending';
        heroDebtBadge.innerHTML = `Долг: ${myDebts.length} ${pluralize(myDebts.length, 'мойка', 'мойки', 'моек')} (перед ${creditorNames})`;
        heroDebtBadge.classList.remove('hidden');
      } else if (debtsToMe.length > 0) {
        const debtorNames = debtsToMe.map(d => state.members[d.fromMemberId]?.name || 'кто-то').join(', ');
        heroDebtBadge.className = 'hero-debt-badge owed';
        heroDebtBadge.innerHTML = `Вам должны: ${debtsToMe.length} ${pluralize(debtsToMe.length, 'мойку', 'мойки', 'моек')} (${debtorNames})`;
        heroDebtBadge.classList.remove('hidden');
      } else {
        heroDebtBadge.className = 'hero-debt-badge hidden';
      }

      if (washBtnTitle) washBtnTitle.textContent = 'Посуда помыта';
      if (washBtnSub) washBtnSub.textContent = 'Передать очередь следующему';
    }
  }

  const skipBtn = getCachedEl('btn-skip-duty');
  if (skipBtn) {
    if (dutyInfo.isDebtWorkoff) {
      skipBtn.style.opacity = '0.4';
      skipBtn.title = `Нельзя пропустить: долг перед ${dutyInfo.scheduledMember.name}`;
    } else {
      skipBtn.style.opacity = '1';
      skipBtn.title = 'Пропустить дежурство (начислить долг)';
    }
  }

  if (heroAmbientGlow) {
    heroAmbientGlow.style.background = `radial-gradient(circle at 50% 30%, ${current.color}35 0%, transparent 70%)`;
  }
  if (heroAvatar && heroAvatar.textContent !== current.avatar) {
    heroAvatar.textContent = current.avatar;
  }
  if (heroName) {
    if (heroName.textContent !== current.name) heroName.textContent = current.name;
    if (heroName.style.color !== current.color) heroName.style.color = current.color;
  }
  const roleTitle = current.title || 'Член семьи';
  if (heroRoleTitle && heroRoleTitle.textContent !== roleTitle) {
    heroRoleTitle.textContent = roleTitle;
  }
  if (heroAura) {
    heroAura.style.borderTopColor = current.color;
    heroAura.style.borderRightColor = current.color;
  }
  if (heroCard) {
    heroCard.style.setProperty('--primary-glow', `${current.color}66`);
    heroCard.style.borderColor = `${current.color}45`;
  }

  const timerText = `⏱️ ${formatDutyDuration(state.dutyStartedAt)}`;
  if (heroTimer && heroTimer.textContent !== timerText) {
    heroTimer.textContent = timerText;
  }
  const totalMemberWashes = state.stats[current.id] || 0;
  if (heroStreak) {
    const prevStreak = parseInt(heroStreak.getAttribute('data-val'), 10);
    if (isNaN(prevStreak)) {
      heroStreak.setAttribute('data-val', totalMemberWashes);
      heroStreak.textContent = `🧼 Помыто: ${totalMemberWashes}`;
    } else if (prevStreak !== totalMemberWashes) {
      heroStreak.setAttribute('data-val', totalMemberWashes);
      animateNumber(heroStreak, prevStreak, totalMemberWashes, 600, v => `🧼 Помыто: ${v}`);
    }
  }

  // Circular dish progress ring update
  const progressFill = getCachedEl('dish-progress-fill');
  if (progressFill && state.dutyStartedAt) {
    const elapsedHours = (Date.now() - state.dutyStartedAt) / 3600000;
    const progress = Math.min(1, Math.max(0.04, elapsedHours / 24));
    const circumference = 339.29;
    const offset = circumference * (1 - progress);
    progressFill.style.strokeDashoffset = offset;
    if (elapsedHours < 12) {
      progressFill.style.stroke = 'var(--teal)';
    } else if (elapsedHours < 24) {
      progressFill.style.stroke = 'var(--amber)';
    } else {
      progressFill.style.stroke = 'var(--danger)';
    }
  }

  // Live Wash status bar & action buttons
  const liveWashBar = getCachedEl('hero-live-wash-bar');
  const liveWashText = getCachedEl('hero-live-wash-text');
  const btnStartWash = getCachedEl('btn-start-wash');
  const btnPingDuty = getCachedEl('btn-ping-duty');

  if (state.activeWash && state.activeWash.startedAt) {
    const washerId = state.activeWash.memberId;
    const washerMember = (state.members && state.members[washerId]) ? state.members[washerId] : current;
    const elapsedSec = Math.max(0, Math.floor((Date.now() - state.activeWash.startedAt) / 1000));
    const mins = Math.floor(elapsedSec / 60);
    const secs = elapsedSec % 60;
    const timeStr = mins > 0 ? `${mins} мин ${secs} сек` : `${secs} сек`;
    if (liveWashBar) {
      liveWashBar.classList.remove('hidden');
      if (liveWashText) liveWashText.textContent = `${washerMember.name} моет прямо сейчас (${timeStr})`;
    }
    if (btnStartWash) {
      btnStartWash.classList.add('active-washing');
      const fullText = btnStartWash.querySelector('.btn-text-full');
      const shortText = btnStartWash.querySelector('.btn-text-short');
      if (fullText) fullText.textContent = 'Моет...';
      if (shortText) shortText.textContent = 'Моет';
    }
  } else {
    if (liveWashBar) liveWashBar.classList.add('hidden');
    if (btnStartWash) {
      btnStartWash.classList.remove('active-washing');
      const fullText = btnStartWash.querySelector('.btn-text-full');
      const shortText = btnStartWash.querySelector('.btn-text-short');
      if (fullText) fullText.textContent = 'Мою сейчас';
      if (shortText) shortText.textContent = 'Мою';
    }
  }

  if (btnPingDuty) {
    const me = getCurrentUser();
    if (me && me.username === current.id) {
      btnPingDuty.style.opacity = '0.5';
      btnPingDuty.title = 'Вы сейчас дежурный';
    } else {
      btnPingDuty.style.opacity = '1';
      btnPingDuty.title = `Напомнить ${current.name} о посуде`;
    }
  }

  // Queue track
  renderQueueTrack();

  // Activity glance on Tab 1
  renderActivityGlance();
}

function renderQueueTrack() {
  const track = getCachedEl('queue-track');
  if (!track) return;

  const currentBase = Array.isArray(state.baseQueue) ? state.baseQueue.join(',') : '';
  const currentHash = `${state.currentQueueIndex}:${state.queue.join(',')}:${currentBase}:${(state.debts || []).length}:${state.pendingTakeover ? state.pendingTakeover.skippedBy : '0'}`;
  if (currentHash === lastRenderedQueueHash && track.children.length > 0) {
    return; // Queue structure and index unchanged, skip DOM rebuild!
  }
  lastRenderedQueueHash = currentHash;
  track.innerHTML = '';

  state.queue.forEach((memberId, idx) => {
    const member = state.members[memberId];
    if (!member) return;

    const isActive = idx === state.currentQueueIndex;
    const isNext = idx === (state.currentQueueIndex + 1) % state.queue.length;

    let label = 'В очереди';
    if (isActive) {
      label = 'Сейчас';
    } else if (isNext) {
      label = 'Далее';
    } else {
      const turnsAway = (idx - state.currentQueueIndex + state.queue.length) % state.queue.length;
      label = `Через ${turnsAway} ${pluralize(turnsAway, 'смену', 'смены', 'смен')}`;
    }

    const activeDebt = getActiveDebtForMember(memberId);
    let debtTag = '';
    if (state.pendingTakeover && state.pendingTakeover.coveredBy === memberId) {
      const skipped = state.members[state.pendingTakeover.skippedBy] || { name: 'кого-то' };
      debtTag = `<div class="queue-debt-pill" title="${member.name} выручает ${skipped.name}">🛡️ за ${skipped.name}</div>`;
    } else if (activeDebt && state.members[activeDebt.fromMemberId]) {
      const debtor = state.members[activeDebt.fromMemberId];
      debtTag = `<div class="queue-debt-pill" title="${debtor.name} отработает смену за ${member.name}">⚡ ${debtor.name} за ${member.name}</div>`;
    }

    const card = document.createElement('div');
    card.className = `queue-card ${isActive ? 'active' : ''}`;
    card.innerHTML = `
      <span class="queue-pos-badge">0${idx + 1}</span>
      <div class="queue-avatar">${member.avatar}</div>
      <div class="queue-name">${member.name}</div>
      <div class="queue-label">${label}</div>
      ${debtTag}
    `;

    card.addEventListener('click', () => {
      soundFx.playClick();
      soundFx.playHaptic('light');
    });

    track.appendChild(card);
  });

  const swapNotice = document.getElementById('queue-swap-notice');
  if (swapNotice) {
    const isSwapped = Array.isArray(state.baseQueue) && state.baseQueue.length === state.queue.length && state.queue.join(',') !== state.baseQueue.join(',');
    if (isSwapped) {
      swapNotice.innerHTML = `<span>🔄</span> <span>Активен временный обмен на этот круг. После 4-го дежурного очередь вернётся к исходной.</span>`;
      swapNotice.classList.remove('hidden');
    } else {
      swapNotice.classList.add('hidden');
      swapNotice.innerHTML = '';
    }
  }
}

let lastRenderedGlanceHash = '';

function renderActivityGlance() {
  const glanceBox = getCachedEl('recent-glance-box');
  if (!glanceBox) return;

  if (!state.history || state.history.length === 0) {
    if (lastRenderedGlanceHash === 'empty' && glanceBox.children.length > 0) return;
    lastRenderedGlanceHash = 'empty';
    glanceBox.innerHTML = `<div style="text-align:center; color:var(--text-muted); padding:10px; font-size:0.85rem;">Здесь появятся первые помывки.</div>`;
    return;
  }

  const recentSlice = state.history.slice(0, 3);
  const currentHash = recentSlice.map(item => `${item.id}-${item.timestamp}-${item.memberId}-${item.photo ? '1' : '0'}-${item.note || ''}`).join('|');
  if (currentHash === lastRenderedGlanceHash && glanceBox.children.length > 0) {
    return;
  }
  lastRenderedGlanceHash = currentHash;
  glanceBox.innerHTML = '';

  recentSlice.forEach(item => {
    const member = state.members[item.memberId] || { name: 'Неизвестный', avatar: '👤' };
    const dateStr = formatCompactDate(item.timestamp);

    const div = document.createElement('div');
    div.className = 'glance-item';
    div.innerHTML = `
      <div style="display:flex; align-items:center; gap:8px;">
        <span>${escapeHtml(member.avatar)}</span>
        <span style="font-weight:700;">${escapeHtml(member.name)}</span>
        ${isSafePhotoDataUrl(item.photo) ? `<button type="button" class="glance-photo-badge" title="Посмотреть фото чистоты" aria-label="Посмотреть фото чистоты">📸</button>` : ''}
        ${item.note ? `<span style="font-size:0.75rem; color:var(--text-muted);">(${escapeHtml(item.note)})</span>` : ''}
      </div>
      <span style="font-size:0.75rem; color:var(--text-muted);">${dateStr}</span>
    `;

    const photoBtn = div.querySelector('.glance-photo-badge');
    if (photoBtn) {
      photoBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPhotoViewer(item);
      });
    }

    glanceBox.appendChild(div);
  });
}

let historyRenderLimit = 25;

let lastRenderedHistoryHash = '';

// Render Tab 2: Detailed History (Virtual Pagination & Delegated Events)
function renderHistory() {
  const timeline = getCachedEl('history-timeline');
  if (!timeline) return;

  const historyLen = (state.history || []).length;
  const firstId = historyLen > 0 ? state.history[0].id : 0;
  const lastId = historyLen > 0 ? state.history[historyLen - 1].id : 0;
  const rxHash = historyLen > 0 ? (state.history || []).slice(0, 5).map(h => `${h.id}-${Object.values(h.reactions || {}).reduce((a, b) => a + b, 0)}`).join(':') : '';
  const currentHash = `${historyLen}:${currentHistoryFilter}:${historyRenderLimit}:${firstId}:${lastId}:${rxHash}`;

  if (currentHash === lastRenderedHistoryHash && timeline.children.length > 0) {
    return;
  }
  lastRenderedHistoryHash = currentHash;
  timeline.innerHTML = '';

  // Filter history
  let filtered = state.history || [];
  if (currentHistoryFilter !== 'all') {
    filtered = filtered.filter(h => h.memberId === currentHistoryFilter);
  }

  // Update filter chip buttons dynamically from state.members
  const filterBar = getCachedEl('history-filter-bar') || document.querySelector('.history-filter-bar');
  if (filterBar && state && state.members) {
    const totalCount = (state.history || []).length;
    let chipsHtml = `<button class="filter-chip ${currentHistoryFilter === 'all' ? 'active' : ''}" data-filter="all">Все (${totalCount})</button>`;
    for (const [id, m] of Object.entries(state.members)) {
      const active = currentHistoryFilter === id ? 'active' : '';
      const safeFilterId = escapeHtml(String(id));
      chipsHtml += `<button class="filter-chip ${active}" data-filter="${safeFilterId}">${escapeHtml(m.avatar || '👤')} ${escapeHtml(m.name)}</button>`;
    }
    filterBar.innerHTML = chipsHtml;
    filterBar.querySelectorAll('.filter-chip').forEach(chip => {
      chip.addEventListener('click', () => {
        currentHistoryFilter = chip.getAttribute('data-filter');
        filterBar.querySelectorAll('.filter-chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        renderHistory();
      });
    });
  } else {
    document.querySelectorAll('.filter-chip').forEach(chip => {
      const filter = chip.getAttribute('data-filter');
      if (filter === 'all') {
        chip.textContent = `Все (${(state.history || []).length})`;
      }
    });
  }

  if (filtered.length === 0) {
    timeline.innerHTML = `<div style="text-align:center; padding:30px; color:var(--text-muted); font-family:var(--font-mono); font-size:0.85rem;">История пуста. Начните отмечать дежурства! 🍽️</div>`;
    return;
  }

  // Delegate reaction & photo viewer clicks once on timeline container (zero memory leak)
  if (!timeline._hasReactionDelegation) {
    timeline._hasReactionDelegation = true;
    timeline.addEventListener('click', (e) => {
      const photoTrigger = e.target.closest('.timeline-photo-box');
      if (photoTrigger) {
        const id = Number(photoTrigger.getAttribute('data-id'));
        if (id) {
          const item = (state.history || []).find(h => h.id === id);
          if (item && item.photo) {
            openPhotoViewer(item);
            return;
          }
        }
      }

      const btn = e.target.closest('.reaction-btn');
      if (!btn) return;
      const id = Number(btn.getAttribute('data-id'));
      const type = btn.getAttribute('data-type');
      if (id && type) {
        handleReaction(id, type);
      }
    });

    timeline.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        const photoTrigger = e.target.closest('.timeline-photo-box');
        if (photoTrigger) {
          e.preventDefault();
          const id = Number(photoTrigger.getAttribute('data-id'));
          if (id) {
            const item = (state.history || []).find(h => h.id === id);
            if (item && item.photo) {
              openPhotoViewer(item);
            }
          }
        }
      }
    });
  }

  // Slice items up to limit for instant render
  const visibleItems = filtered.slice(0, historyRenderLimit);

  // Group by calendar day
  const groups = {};
  visibleItems.forEach(item => {
    const dayKey = getDayGroupKey(item.timestamp);
    if (!groups[dayKey]) groups[dayKey] = [];
    groups[dayKey].push(item);
  });

  for (const [dayTitle, items] of Object.entries(groups)) {
    const groupEl = document.createElement('div');
    groupEl.className = 'timeline-day-group';

    const label = document.createElement('div');
    label.className = 'timeline-date-label';
    label.textContent = dayTitle;
    groupEl.appendChild(label);

    items.forEach(item => {
      const member = state.members[item.memberId] || { name: 'Неизвестно', avatar: '👤', color: '#94a3b8' };
      const timeStr = formatExactTime(item.timestamp);
      const durationStr = formatDurationBadge(item.durationMs);
      const reactions = item.reactions || { love: 0, clap: 0, star: 0 };

      const card = document.createElement('div');
      card.className = 'timeline-card';
      card.style.borderLeft = `4px solid ${escapeHtml(member.color || '#94a3b8')}`;

      const safeId = escapeHtml(String(item.id));
      const safePhoto = isSafePhotoDataUrl(item.photo) ? escapeHtml(item.photo) : null;

      card.innerHTML = `
        <div class="timeline-card-top">
          <div class="card-person-info">
            <div class="history-avatar-sm">${escapeHtml(member.avatar)}</div>
            <div class="history-name-block">
              <span class="history-name">${escapeHtml(member.name)}</span>
              <span class="history-time-meta">${timeStr}</span>
            </div>
          </div>
          ${durationStr ? `<span class="history-duration-tag">⏱️ ${durationStr}</span>` : ''}
        </div>

        ${item.note ? `<div class="timeline-card-note">💬 ${escapeHtml(item.note)}</div>` : ''}

        ${safePhoto ? `
          <div class="timeline-photo-box" data-id="${safeId}" role="button" tabindex="0" title="Нажмите, чтобы открыть фото">
            <span class="timeline-photo-badge">📸 Фото чистоты</span>
            <div class="timeline-photo-thumb-wrap">
              <img src="${safePhoto}" alt="Фото чистой раковины от ${escapeHtml(member.name)}" class="timeline-photo-thumb" loading="lazy">
              <div class="timeline-photo-overlay">
                <span class="timeline-photo-zoom-icon">🔍 Открыть</span>
              </div>
            </div>
          </div>
        ` : ''}

        <div class="history-reactions-row">
          <button class="reaction-btn" data-id="${safeId}" data-type="love" title="Сказать спасибо">
            <span>❤️</span> <span>${reactions.love || 0}</span>
          </button>
          <button class="reaction-btn" data-id="${safeId}" data-type="clap" title="Похвалить">
            <span>👏</span> <span>${reactions.clap || 0}</span>
          </button>
          <button class="reaction-btn" data-id="${safeId}" data-type="star" title="Суперчисто">
            <span>🌟</span> <span>${reactions.star || 0}</span>
          </button>
        </div>
      `;

      groupEl.appendChild(card);
    });

    timeline.appendChild(groupEl);
  }

  // "Показать ещё" button if more items remain
  if (filtered.length > historyRenderLimit) {
    const moreWrap = document.createElement('div');
    moreWrap.className = 'history-more-wrap';
    const remaining = filtered.length - historyRenderLimit;
    moreWrap.innerHTML = `
      <button class="btn-history-more" type="button">
        <span>📜</span>
        <span>Показать ещё (+${remaining > 30 ? 30 : remaining})</span>
      </button>
    `;
    const moreBtn = moreWrap.querySelector('.btn-history-more');
    moreBtn.addEventListener('click', () => {
      if (window.soundFx) soundFx.playClick();
      historyRenderLimit += 30;
      renderHistory();
    });
    timeline.appendChild(moreWrap);
  }
}

let lastRenderedStatsHash = '';

// Render Tab 3: Stats & Awards
function renderStats() {
  const container = getCachedEl('leaderboard-list');
  const totalBadge = getCachedEl('stat-total-badge');
  const awardsContainer = getCachedEl('awards-grid');
  const podiumContainer = getCachedEl('podium-container');
  const shareBox = getCachedEl('duty-share-box');

  const stats = state.stats || {};
  const debts = getActiveDebts();
  const historyLen = (state.history || []).length;
  const queueStr = (state.queue || []).join(',');
  const currentHash = `${JSON.stringify(stats)}:${debts.length}:${historyLen}:${queueStr}`;

  if (currentHash === lastRenderedStatsHash && container && container.children.length > 0) {
    return;
  }
  lastRenderedStatsHash = currentHash;

  if (container) container.innerHTML = '';
  if (awardsContainer) awardsContainer.innerHTML = '';

  const memberList = Object.values(state.members || DEFAULT_STATE.members).map(m => {
    const count = stats[m.id] || 0;
    const debtsOwed = debts.filter(d => d.fromMemberId === m.id).length;
    const debtsWaiting = debts.filter(d => d.toMemberId === m.id).length;
    const fairScore = count - debtsOwed;
    return {
      ...m,
      count,
      debtsOwed,
      debtsWaiting,
      fairScore
    };
  });

  // Sort descending primarily by fairScore, secondarily by count
  memberList.sort((a, b) => {
    if (b.fairScore !== a.fairScore) return b.fairScore - a.fairScore;
    return b.count - a.count;
  });

  const totalWashes = memberList.reduce((sum, m) => sum + m.count, 0);
  if (totalBadge) {
    const badgeText = `Всего: ${totalWashes} ${pluralize(totalWashes, 'мойка', 'мойки', 'моек')}${debts.length > 0 ? ` (долгов: ${debts.length})` : ''}`;
    totalBadge.textContent = badgeText;
  }

  // 0. Render Weekly Digest / Highlights
  const weeklyBox = getCachedEl('weekly-digest-box');
  if (weeklyBox) {
    const oneWeekAgo = Date.now() - 7 * 86400000;
    const weekHistory = (state.history || []).filter(h => (h.timestamp || 0) >= oneWeekAgo);
    const weekWashes = weekHistory.length;
    const weekCounts = {};
    let weekDebtSettled = 0;
    weekHistory.forEach(h => {
      if (h.memberId) {
        weekCounts[h.memberId] = (weekCounts[h.memberId] || 0) + 1;
      }
      if (h.isDebtWorkoff) weekDebtSettled++;
    });

    let topWeekMember = null;
    let maxWeekCount = 0;
    for (const [mid, cnt] of Object.entries(weekCounts)) {
      if (cnt > maxWeekCount) {
        maxWeekCount = cnt;
        topWeekMember = state.members[mid];
      }
    }

    weeklyBox.innerHTML = `
      <div class="weekly-digest-header">
        <span class="weekly-digest-badge">Итоги недели</span>
        <span class="weekly-digest-total">Всего за 7 дней: <strong>${weekWashes}</strong></span>
      </div>
      <div class="weekly-digest-grid">
        <div class="weekly-metric-card">
          <span class="weekly-metric-icon">🦸‍♂️</span>
          <div class="weekly-metric-info">
            <span class="weekly-metric-label">Герой недели</span>
            <span class="weekly-metric-val">${topWeekMember ? topWeekMember.name : 'Вся семья'}${maxWeekCount > 0 ? ` (${maxWeekCount})` : ''}</span>
          </div>
        </div>
        <div class="weekly-metric-card">
          <span class="weekly-metric-icon">🤝</span>
          <div class="weekly-metric-info">
            <span class="weekly-metric-label">Возврат долгов</span>
            <span class="weekly-metric-val">${weekDebtSettled} ${pluralize(weekDebtSettled, 'смена', 'смены', 'смен')}</span>
          </div>
        </div>
      </div>
    `;
  }

  // 1. Render 3D Podium for Top 3
  if (podiumContainer) {
    podiumContainer.innerHTML = '';
    if (memberList.length >= 3 && totalWashes > 0) {
      const top1 = memberList[0];
      const top2 = memberList[1];
      const top3 = memberList[2];

      const podiumOrder = [
        { member: top2, rank: 2, medal: '🥈', label: '2 место' },
        { member: top1, rank: 1, medal: '🥇', label: '1 место' },
        { member: top3, rank: 3, medal: '🥉', label: '3 место' }
      ];

      podiumOrder.forEach(item => {
        const m = item.member;
        const step = document.createElement('div');
        step.className = `podium-step rank-${item.rank}`;
        step.innerHTML = `
          <div class="podium-avatar-wrap">
            ${item.rank === 1 ? '<span class="podium-crown">👑</span>' : ''}
            <div class="podium-avatar" style="border-color:${m.color}">${m.avatar}</div>
          </div>
          <div class="podium-name">${m.name}</div>
          <div class="podium-count">${m.fairScore} ${pluralize(m.fairScore, 'балл', 'балла', 'баллов')}</div>
          ${m.debtsOwed > 0 ? `<div class="badge-debt" style="margin:2px auto 0 auto;">⚠️ -${m.debtsOwed} долг</div>` : `<div style="font-size:0.7rem; color:var(--muted);">${m.count} ${pluralize(m.count, 'мойка', 'мойки', 'моек')}</div>`}
          <div class="podium-pillar" style="color:${m.color}">${item.medal}</div>
        `;
        podiumContainer.appendChild(step);
      });
    } else {
      podiumContainer.innerHTML = `
        <div class="podium-empty-box">
          <span class="podium-empty-icon">🏆</span>
          <div class="podium-empty-title">Пьедестал почёта</div>
          <div class="podium-empty-sub">Здесь появятся лидеры, как только семья начнёт отмечать помытую посуду!</div>
        </div>
      `;
    }
  }

  // 2. Render Duty Distribution Share Bar
  if (shareBox) {
    if (totalWashes > 0) {
      let segmentsHtml = '';
      memberList.forEach(m => {
        const pct = Math.round((m.count / totalWashes) * 100);
        if (pct > 0) {
          segmentsHtml += `<div class="share-segment" style="width:${pct}%; background-color:${m.color};" title="${m.name}: ${pct}%"></div>`;
        }
      });
      shareBox.innerHTML = `
        <div class="duty-share-title">
          <span>Вклад семьи в чистую кухню</span>
          <span>100%</span>
        </div>
        <div class="duty-share-bar">
          ${segmentsHtml}
        </div>
      `;
    } else {
      shareBox.innerHTML = `
        <div class="duty-share-title">
          <span>Вклад семьи в чистую кухню</span>
          <span>0%</span>
        </div>
        <div class="duty-share-bar">
          <div class="share-segment empty" style="width:100%; background:var(--line-strong);" title="Ожидание первых моек"></div>
        </div>
      `;
    }
  }

  // 3. Render Detailed Leaderboard List
  const medals = ['🥇', '🥈', '🥉', '✨'];
  const maxWashes = memberList[0]?.count || 1;

  memberList.forEach((m, idx) => {
    const percent = totalWashes > 0 ? Math.round((m.count / totalWashes) * 100) : 0;
    const barWidth = maxWashes > 0 ? Math.round((m.count / maxWashes) * 100) : 0;

    const row = document.createElement('div');
    row.className = 'leader-card-item';
    row.innerHTML = `
      <div class="leader-bg-bar" style="width: ${barWidth}%; background-color: ${m.color}"></div>
      <div class="leader-item-left">
        <span class="leader-medal">${medals[idx] || '✨'}</span>
        <span class="leader-avatar-box">${m.avatar}</span>
        <div class="leader-title-box">
          <span class="leader-person-name">${m.name}</span>
          <span class="leader-person-title">${m.title}</span>
        </div>
      </div>
      <div class="leader-item-right" style="display:flex; flex-direction:column; align-items:flex-end; gap:2px;">
        <span class="stat-fair-score" style="color:${m.color}">${m.fairScore} ${pluralize(m.fairScore, 'балл', 'балла', 'баллов')}</span>
        <span class="leader-washes-pct">${m.count} ${pluralize(m.count, 'мойка', 'мойки', 'моек')} (${percent}%)</span>
        <div style="display:flex; gap:4px; margin-top:2px;">
          ${m.debtsOwed > 0 ? `<span class="badge-debt">⚠️ Долг: ${m.debtsOwed}</span>` : ''}
          ${m.debtsWaiting > 0 ? `<span class="badge-owed">🤝 Ждёт: ${m.debtsWaiting}</span>` : ''}
        </div>
      </div>
    `;
    if (container) container.appendChild(row);
  });

  // Calculate Family Awards
  // 1. Most active washer
  const topWasher = memberList[0]?.count > 0 ? memberList[0] : null;
  // 2. Most loved washer (reactions - dynamically computed from state.members)
  const memberKeys = Object.keys(state.members || {});
  const reactionCounts = {};
  memberKeys.forEach(mId => {
    reactionCounts[mId] = 0;
  });

  (state.history || []).forEach(h => {
    if (h && h.memberId && h.reactions && reactionCounts[h.memberId] !== undefined) {
      reactionCounts[h.memberId] += (h.reactions.love || 0) + (h.reactions.clap || 0) + (h.reactions.star || 0);
    }
  });

  const fallbackId = memberKeys[0] || 'mama';
  let mostLovedMemberId = memberKeys.length > 0
    ? memberKeys.reduce((a, b) => (reactionCounts[a] || 0) > (reactionCounts[b] || 0) ? a : b, fallbackId)
    : fallbackId;
  const mostLoved = (reactionCounts[mostLovedMemberId] > 0 && state.members[mostLovedMemberId]) ? state.members[mostLovedMemberId] : null;

  if (awardsContainer) {
    awardsContainer.innerHTML = `
      <div class="award-box">
        <span class="award-icon">🍳</span>
        <span class="award-name">Гроза сковородок</span>
        <span class="award-winner">${topWasher ? `${topWasher.name} (${topWasher.count} раз)` : 'Пока никто'}</span>
      </div>
      <div class="award-box">
        <span class="award-icon">💖</span>
        <span class="award-name">Любимчик кухни</span>
        <span class="award-winner">${mostLoved ? `${mostLoved.name} (${reactionCounts[mostLovedMemberId]} ❤️)` : 'Ждёт реакций'}</span>
      </div>
      <div class="award-box">
        <span class="award-icon">🧼</span>
        <span class="award-name">Чистюля недели</span>
        <span class="award-winner">${topWasher ? topWasher.name : 'Вся семья'}</span>
      </div>
      <div class="award-box">
        <span class="award-icon">🌟</span>
        <span class="award-name">Мастер блеска</span>
        <span class="award-winner">Мама & Папа & Дети</span>
      </div>
    `;
  }
}

// ========================================================
// SHARE FAMILY REPORT (Telegram / WhatsApp Digest)
// ========================================================
function shareFamilyReport() {
  if (window.soundFx) {
    soundFx.playClick();
    soundFx.playHaptic('medium');
  }

  const memberList = Object.values(state.members).map(m => ({
    ...m,
    count: state.stats[m.id] || 0
  })).sort((a, b) => b.count - a.count);

  const totalWashes = memberList.reduce((sum, m) => sum + m.count, 0);
  const current = getCurrentDutyMember();
  const medals = ['🥇', '🥈', '🥉', '✨'];

  let text = `🍽️ ЧИСТАЯ ТАРЕЛКА PRO • СЕМЕЙНЫЙ РЕЙТИНГ\n`;
  text += `━━━━━━━━━━━━━━━━━━━━━\n`;
  text += `🧼 Сейчас дежурит: ${current.name} ${current.avatar}\n`;
  text += `📊 Всего вымыто: ${totalWashes} ${pluralize(totalWashes, 'раз', 'раза', 'раз')}\n\n`;
  text += `🏆 ДОСКА ПОЧЁТА СЕМЬИ:\n`;

  memberList.forEach((m, idx) => {
    const medal = medals[idx] || '✨';
    const pct = totalWashes > 0 ? Math.round((m.count / totalWashes) * 100) : 0;
    text += `${medal} ${m.name}: ${m.count} моек (${pct}%)\n`;
  });

  text += `━━━━━━━━━━━━━━━━━━━━━\n`;
  const currentOrigin = (typeof window !== 'undefined' && window.location && window.location.origin)
    ? window.location.origin
    : 'http://127.0.0.1:8080';
  text += `📱 Домашний график: ${currentOrigin}`;

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => {
      showToast('Отчёт скопирован для Telegram / WhatsApp! 📋', '✨');
      soundFx.playVictory();
    }).catch(() => {
      prompt('Скопируйте отчёт:', text);
    });
  } else {
    prompt('Скопируйте отчёт:', text);
  }
}

// ========================================================
// EXPORT HISTORY TO CSV
// ========================================================
function exportHistoryToCSV() {
  soundFx.playClick();
  if (state.history.length === 0) {
    alert('История пуста для экспорта.');
    return;
  }

  let csv = 'Дата,Время,Кто мыл,Время дежурства,Заметка,Фото чистоты,Лайки ❤️\n';
  state.history.forEach(h => {
    const d = new Date(h.timestamp);
    const dateStr = d.toLocaleDateString('ru-RU');
    const timeStr = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    const name = state.members[h.memberId]?.name || h.memberId;
    const dur = formatDurationBadge(h.durationMs) || '0';
    const note = (h.note || '').replace(/"/g, '""');
    const hasPhoto = h.photo ? 'Да 📸' : 'Нет';
    const loves = h.reactions ? (h.reactions.love || 0) : 0;
    csv += `"${dateStr}","${timeStr}","${name}","${dur}","${note}","${hasPhoto}","${loves}"\n`;
  });

  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `istoriya-posudy-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// Backup Export / Import JSON
function exportBackupJSON() {
  soundFx.playClick();
  const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(state, null, 2));
  const a = document.createElement('a');
  a.href = dataStr;
  a.download = `dish-duty-backup-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function handleImportJSON(e) {
  const file = e.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = (event) => {
    try {
      const imported = JSON.parse(event.target.result);
      if (imported.members && imported.queue) {
        state = { ...DEFAULT_STATE, ...imported };
        saveState();
        renderAll();
        soundFx.playVictory();
        alert('Данные и история успешно восстановлены!');
      } else {
        alert('Некорректный файл резервной копии.');
      }
    } catch (err) {
      alert('Ошибка при чтении файла.');
    }
  };
  reader.readAsText(file);
  e.target.value = '';
}

// ========================================================
// FORMATTING HELPERS
// ========================================================
function formatDutyDuration(startedAt) {
  if (!startedAt) return 'Дежурит';
  const diffMin = Math.floor((Date.now() - startedAt) / 60000);
  if (diffMin < 1) return 'Только заступил(а)';
  if (diffMin < 60) return `Дежурит ${diffMin} мин.`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return `Дежурит ${h} ч. ${m} мин.`;
}

function formatDurationBadge(ms) {
  if (!ms || ms < 60000) return 'быстро';
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins} мин.`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h} ч. ${m} мин.`;
}

function formatExactTime(ts) {
  const d = new Date(ts);
  const hh = d.getHours().toString().padStart(2, '0');
  const mm = d.getMinutes().toString().padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatCompactDate(ts) {
  const d = new Date(ts);
  const now = new Date();
  const time = formatExactTime(ts);
  if (d.toDateString() === now.toDateString()) return `Сегодня, ${time}`;
  return `${d.getDate()} окт, ${time}`;
}

function getDayGroupKey(ts) {
  const d = new Date(ts);
  const now = new Date();
  const isToday = d.toDateString() === now.toDateString();

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday = d.toDateString() === yesterday.toDateString();

  if (isToday) return 'Сегодня';
  if (isYesterday) return 'Вчера';

  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
}

function pluralize(n, one, two, five) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 19) return five;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return two;
  return five;
}

function getMemberAccusative(memberOrName) {
  const name = (typeof memberOrName === 'string' ? memberOrName : (memberOrName?.name || '')).trim();
  if (!name) return '';
  if (name.endsWith('а')) return name.slice(0, -1) + 'у';
  if (name.endsWith('я')) return name.slice(0, -1) + 'ю';
  return name;
}

function escapeHtml(text) {
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
  return String(text == null ? '' : text).replace(/[&<>"']/g, m => map[m]);
}

function isSafePhotoDataUrl(value) {
  return typeof value === 'string' &&
    value.length <= 4 * 1024 * 1024 &&
    /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}

// ========================================================
// TOAST NOTIFICATION
// ========================================================
let toastTimeout = null;

function showToast(text, icon = '✨', duration = 4000) {
  const toast = document.getElementById('undo-toast');
  const textEl = document.getElementById('undo-text');
  const iconEl = toast ? toast.querySelector('.toast-icon') : null;
  const undoBtn = document.getElementById('btn-undo');
  if (textEl) textEl.textContent = text;
  if (iconEl) iconEl.textContent = icon;
  if (undoBtn) undoBtn.style.display = 'none';
  if (toast) toast.classList.remove('hidden');

  if (toastTimeout) clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => {
    hideUndoToast();
  }, duration);
}

function showUndoToast(text, duration = 8000) {
  const toast = document.getElementById('undo-toast');
  const textEl = document.getElementById('undo-text');
  const iconEl = toast ? toast.querySelector('.toast-icon') : null;
  const undoBtn = document.getElementById('btn-undo');
  if (textEl) textEl.textContent = text;
  if (iconEl) iconEl.textContent = '🧼';
  if (undoBtn) undoBtn.style.display = '';
  if (toast) toast.classList.remove('hidden');

  if (toastTimeout) clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => {
    hideUndoToast();
  }, duration);
}

function hideUndoToast() {
  const toast = document.getElementById('undo-toast');
  if (toast) toast.classList.add('hidden');
  const undoBtn = document.getElementById('btn-undo');
  if (undoBtn) undoBtn.style.display = '';
  const iconEl = toast ? toast.querySelector('.toast-icon') : null;
  if (iconEl) iconEl.textContent = '🧼';
  if (toastTimeout) clearTimeout(toastTimeout);
}

// ========================================================
// AUTH UI STATUS RENDERING
// ========================================================
function renderAuthStatus() {
  const user = getCurrentUser();
  const admin = isAdmin();

  document.querySelectorAll('[data-restore]').forEach(el => el.classList.toggle('hidden', !admin));
  // 1. Top nav account pill button
  const accBtn = document.getElementById('btn-account-badge');
  const accAvatar = document.getElementById('account-badge-avatar');
  const accName = document.getElementById('account-badge-name');
  const accRole = document.getElementById('account-badge-role');

  if (accBtn && accAvatar && accName) {
    if (user) {
      accAvatar.textContent = user.avatar || '👤';
      accName.textContent = user.name || user.username;
      if (accRole) {
        accRole.textContent = admin ? '👑' : '▾';
      }
      accBtn.classList.toggle('is-admin', admin);
      accBtn.title = `Вы вошли как ${user.name} (${admin ? 'Администратор' : 'Дежурный'}). Нажмите для просмотра`;
    } else {
      accAvatar.textContent = '👤';
      accName.textContent = 'Войти';
      if (accRole) accRole.textContent = '▾';
      accBtn.classList.remove('is-admin');
      accBtn.title = 'Нажмите, чтобы войти в аккаунт';
    }
  }

  // 2. Settings modal section
  const settingsBadge = document.getElementById('settings-auth-badge');
  const settingsDesc = document.getElementById('settings-auth-desc');
  const settingsActions = document.getElementById('settings-auth-actions');
  if (settingsBadge && settingsDesc && settingsActions) {
    if (user) {
      if (admin) {
        settingsBadge.className = 'setup-badge';
        settingsBadge.textContent = '👑 Администратор (Серёжа)';
        settingsDesc.textContent = 'Вам доступны все права: управление очередью, пропуск, обмен и сброс данных.';
        settingsActions.innerHTML = `
          <button type="button" class="secondary-action-btn" onclick="openAccountModal();">
            Мой аккаунт (Серёжа) 👤
          </button>
        `;
      } else {
        settingsBadge.className = 'setup-badge neutral';
        settingsBadge.textContent = `${user.name} (Дежурный)`;
        settingsDesc.textContent = 'Вы можете отмечать помывку посуды, когда наступит ваша очередь. Изменение очереди закрыто.';
        settingsActions.innerHTML = `
          <button type="button" class="secondary-action-btn" onclick="openAccountModal();">
            Мой аккаунт (${user.name}) 👤
          </button>
        `;
      }
    } else {
      settingsBadge.className = 'setup-badge neutral';
      settingsBadge.textContent = '🔒 Не авторизован';
      settingsDesc.textContent = 'Войдите в аккаунт, чтобы отмечать помытую посуду.';
      settingsActions.innerHTML = `
        <button type="button" class="primary-action-btn" onclick="closeAllModals(); openLoginModal('admin');">
          Войти в аккаунт 🔓
        </button>
      `;
    }
  }
}

// ========================================================
// PROFILE & DYNAMIC TURN UI RENDERING
// ========================================================
function renderProfileUI() {
  const user = getCurrentUser();
  const currentDuty = getCurrentDutyMember();
  const isAdm = isAdmin();

  // 1. Personal duty status banner
  const banner = document.getElementById('banner-duty-status');
  const bannerIcon = document.getElementById('banner-status-icon');
  const bannerTitle = document.getElementById('banner-status-title');
  const bannerSub = document.getElementById('banner-status-sub');
  const bannerBtn = document.getElementById('btn-banner-profile');

  if (banner && bannerIcon && bannerTitle && bannerSub) {
    if (!user) {
      banner.className = 'duty-status-banner no-profile';
      bannerIcon.textContent = '👤';
      bannerTitle.textContent = 'Войдите в свой аккаунт';
      bannerSub.textContent = 'Отмечать помывку сможет только тот, чья сейчас очередь';
      if (bannerBtn) bannerBtn.textContent = 'Войти 🔓';
    } else if (user.username === currentDuty.id) {
      banner.className = 'duty-status-banner is-my-turn';
      bannerIcon.textContent = '✨';
      bannerTitle.textContent = `${user.name || currentDuty.name}, ваша очередь`;
      bannerSub.textContent = 'Когда закончите, нажмите «Посуда помыта»';
      if (bannerBtn) bannerBtn.textContent = 'Профиль';
    } else if (isAdm) {
      banner.className = 'duty-status-banner is-my-turn';
      bannerIcon.textContent = '👑';
      bannerTitle.textContent = `Режим администратора`;
      bannerSub.textContent = 'Можно менять очередь и отменять действия в истории.';
      if (bannerBtn) bannerBtn.textContent = 'Профиль';
    } else {
      banner.className = 'duty-status-banner is-not-my-turn';
      bannerIcon.textContent = '⏳';
      bannerTitle.textContent = `Сейчас дежурит: ${currentDuty.name} ${currentDuty.avatar}`;

      const userQueueIdx = state.queue.indexOf(user.username);
      let turnsRemaining = -1;
      if (userQueueIdx !== -1) {
        turnsRemaining = (userQueueIdx - state.currentQueueIndex + state.queue.length) % state.queue.length;
      }

      if (turnsRemaining === 1) {
        bannerSub.textContent = `🔔 Вы следующий(ая) в очереди! Приготовьтесь после ${currentDuty.name}`;
      } else if (turnsRemaining > 1) {
        bannerSub.textContent = `Ваш черёд через ${turnsRemaining} ${pluralize(turnsRemaining, 'смену', 'смены', 'смен')}. На этом телефоне доступен просмотр`;
      } else {
        bannerSub.textContent = `Ваш черёд наступит позже (${user.name}). На этом телефоне доступен просмотр`;
      }
      if (bannerBtn) bannerBtn.textContent = 'Профиль';
    }
  }

  // 2. Wash button styling & text
  const washBtn = document.getElementById('btn-wash-done');
  if (washBtn) {
    washBtn.classList.remove('btn-locked', 'btn-my-turn', 'btn-not-my-turn', 'btn-no-profile');

    if (!user) {
      washBtn.classList.add('btn-no-profile');
      washBtn.innerHTML = `
        <span class="wash-icon">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="5"/><path d="M20 21a8 8 0 0 0-16 0"/></svg>
        </span>
        <div class="wash-label-box">
          <span class="wash-title">Кто помыл посуду?</span>
          <span class="wash-sub">Войдите в профиль, чтобы отметить</span>
        </div>
      `;
    } else if (user.username === currentDuty.id) {
      washBtn.classList.add('btn-my-turn');
      const dutyInfo = getCurrentDutyInfo();
      const actionTitle = dutyInfo.isDebtWorkoff ? 'Закрыть долг' : 'Посуда помыта';
      const actionSub = dutyInfo.isDebtWorkoff 
        ? `Помыть за ${getMemberAccusative(dutyInfo.scheduledMember)}`
        : 'Передать очередь следующему (+1 к рейтингу)';
      washBtn.innerHTML = `
        <span class="wash-icon">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><path d="M12 3v2"/></svg>
        </span>
        <div class="wash-label-box">
          <span class="wash-title">${actionTitle}</span>
          <span class="wash-sub">${actionSub}</span>
        </div>
      `;
    } else if (isAdm) {
      washBtn.classList.add('btn-my-turn');
      const dutyInfo = getCurrentDutyInfo();
      const actionTitle = dutyInfo.isDebtWorkoff ? `Закрыть долг: ${currentDuty.name}` : `Отметить за: ${currentDuty.name}`;
      const actionSub = dutyInfo.isDebtWorkoff ? `Отработка за ${getMemberAccusative(dutyInfo.scheduledMember)}` : 'Режим администратора';
      washBtn.innerHTML = `
        <span class="wash-icon">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.45 1-1 1H8c-.55 0-1 .45-1 1v1h10v-1c0-.55-.45-1-1-1h-1c-.55 0-1-.45-1-1v-2.34"/><path d="M6 4h12v7a6 6 0 0 1-12 0V4Z"/></svg>
        </span>
        <div class="wash-label-box">
          <span class="wash-title">${actionTitle}</span>
          <span class="wash-sub">${actionSub}</span>
        </div>
      `;
    } else {
      washBtn.classList.add('btn-locked', 'btn-not-my-turn');
      const userQueueIdx = state.queue.indexOf(user.username);
      let turnsRemaining = -1;
      if (userQueueIdx !== -1) {
        turnsRemaining = (userQueueIdx - state.currentQueueIndex + state.queue.length) % state.queue.length;
      }
      const subMsg = (turnsRemaining === 1) ? 'Вы следующий в очереди' : `Отметить может только ${currentDuty.name}`;
      washBtn.innerHTML = `
        <span class="wash-icon">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
        </span>
        <div class="wash-label-box">
          <span class="wash-title">Сейчас дежурит ${currentDuty.name}</span>
          <span class="wash-sub">${subMsg}</span>
        </div>
      `;
    }
  }
}

// ========================================================
// PHOTO PROOF OF CLEANLINESS (Пункт 8)
// ========================================================
let photoCompressionCounter = 0;

function resetNotePhoto() {
  photoCompressionCounter++;
  currentAttachedPhoto = null;
  const photoInput = document.getElementById('note-photo-input');
  if (photoInput) photoInput.value = '';
  const previewWrap = document.getElementById('note-photo-preview-wrap');
  if (previewWrap) previewWrap.classList.add('hidden');
  const previewImg = document.getElementById('note-photo-preview-img');
  if (previewImg) previewImg.src = '';
  const sizeBadge = document.getElementById('note-photo-size-badge');
  if (sizeBadge) sizeBadge.textContent = '0 KB ✨';
  const btnTrigger = document.getElementById('btn-trigger-photo');
  if (btnTrigger) {
    btnTrigger.classList.remove('hidden');
    btnTrigger.disabled = false;
    btnTrigger.innerHTML = '<span>📷</span><span>Добавить фото раковины</span>';
  }
  const btnSubmit = document.getElementById('btn-submit-note-wash');
  if (btnSubmit) {
    btnSubmit.disabled = false;
    btnSubmit.style.opacity = '';
    btnSubmit.style.pointerEvents = '';
  }
}

function compressImage(file, maxWidth = 800, maxHeight = 800, quality = 0.7) {
  return new Promise(async (resolve, reject) => {
    const isImage = file && (
      (file.type && file.type.startsWith('image/')) ||
      (file.name && /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(file.name))
    );
    if (!isImage) {
      reject(new Error('Выбранный файл не является изображением'));
      return;
    }

    try {
      let source = null;
      let naturalWidth = 0;
      let naturalHeight = 0;
      let cleanup = null;

      // 1. Try createImageBitmap with automatic EXIF orientation (supported in modern browsers)
      if (typeof window.createImageBitmap === 'function') {
        try {
          const bitmap = await window.createImageBitmap(file, { imageOrientation: 'from-image' });
          source = bitmap;
          naturalWidth = bitmap.width;
          naturalHeight = bitmap.height;
          cleanup = () => {
            if (typeof bitmap.close === 'function') bitmap.close();
          };
        } catch (bmErr) {
          source = null;
        }
      }

      // 2. Fallback to HTMLImageElement via object URL or FileReader
      if (!source) {
        const img = new Image();
        const objectUrl = (window.URL && typeof window.URL.createObjectURL === 'function')
          ? window.URL.createObjectURL(file)
          : null;

        await new Promise((imgResolve, imgReject) => {
          img.onload = () => imgResolve();
          img.onerror = () => imgReject(new Error('Не удалось загрузить изображение'));
          if (objectUrl) {
            img.src = objectUrl;
          } else {
            const reader = new FileReader();
            reader.onload = (e) => { img.src = e.target.result; };
            reader.onerror = () => imgReject(new Error('Не удалось прочитать файл'));
            reader.readAsDataURL(file);
          }
        });

        source = img;
        naturalWidth = img.naturalWidth || img.width;
        naturalHeight = img.naturalHeight || img.height;
        cleanup = () => {
          if (objectUrl && window.URL && typeof window.URL.revokeObjectURL === 'function') {
            window.URL.revokeObjectURL(objectUrl);
          }
        };
      }

      let width = naturalWidth;
      let height = naturalHeight;

      if (width > maxWidth || height > maxHeight) {
        if (width / height > maxWidth / maxHeight) {
          height = Math.round((height * maxWidth) / width);
          width = maxWidth;
        } else {
          width = Math.round((width * maxHeight) / height);
          height = maxHeight;
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, width);
      canvas.height = Math.max(1, height);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        if (cleanup) cleanup();
        reject(new Error('Не удалось получить 2D контекст canvas'));
        return;
      }

      // Fill white background for transparent PNG/WebP falling back to JPEG
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);

      if (cleanup) cleanup();

      let dataUrl = canvas.toDataURL('image/webp', quality);
      if (!dataUrl || !dataUrl.startsWith('data:image/webp')) {
        dataUrl = canvas.toDataURL('image/jpeg', quality);
      }

      const commaIdx = dataUrl.indexOf(',');
      const base64Len = commaIdx >= 0 ? dataUrl.length - (commaIdx + 1) : dataUrl.length;
      const sizeBytes = Math.round((base64Len * 3) / 4);
      const sizeKb = Math.max(1, Math.round(sizeBytes / 1024));

      resolve({
        dataUrl,
        width: canvas.width,
        height: canvas.height,
        sizeKb
      });
    } catch (err) {
      reject(err);
    }
  });
}

function openPhotoViewer(item) {
  const modal = document.getElementById('modal-photo-viewer');
  if (!modal || !item || !isSafePhotoDataUrl(item.photo)) return;

  const member = (state.members && state.members[item.memberId]) || { name: 'Дежурный', avatar: '👤', color: 'var(--accent)' };
  const d = new Date(item.timestamp);
  const dateStr = d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
  const timeStr = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

  const imgEl = document.getElementById('photo-viewer-img');
  if (imgEl) {
    imgEl.src = item.photo;
  }

  const titleEl = document.getElementById('photo-viewer-title');
  if (titleEl) {
    titleEl.textContent = `Фото чистоты ✨`;
  }

  const metaEl = document.getElementById('photo-viewer-meta');
  if (metaEl) {
    metaEl.textContent = `${member.avatar} ${member.name} • ${dateStr}, ${timeStr}`;
  }

  const captionEl = document.getElementById('photo-viewer-caption');
  if (captionEl) {
    if (item.note && item.note.trim()) {
      captionEl.textContent = `💬 ${item.note.trim()}`;
      captionEl.classList.remove('hidden');
    } else {
      captionEl.textContent = '';
      captionEl.classList.add('hidden');
    }
  }

  if (window.soundFx && typeof window.soundFx.playPop === 'function') {
    soundFx.playPop();
  }

  openModal('modal-photo-viewer');
}

window.resetNotePhoto = resetNotePhoto;
window.compressImage = compressImage;
window.openPhotoViewer = openPhotoViewer;

// ========================================================
// MODAL CONTROLS
// ========================================================
function openModal(id) {
  if (id === 'modal-note') {
    resetNotePhoto();
  }
  const modal = document.getElementById(id);
  if (modal) {
    modal.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  }
}

function closeAllModals() {
  document.querySelectorAll('.modal-backdrop').forEach(m => {
    m.classList.add('hidden');
  });
  document.body.style.overflow = '';
  resetNotePhoto();
  const photoViewerImg = document.getElementById('photo-viewer-img');
  if (photoViewerImg) photoViewerImg.src = '';
}

// Expose globally so inline onclick="closeAllModals()" always works
window.openModal = openModal;
window.closeAllModals = closeAllModals;

// Delegated click handler on document for closing modals
document.addEventListener('click', (e) => {
  const closeBtn = e.target.closest('.modal-close-btn');
  if (closeBtn) {
    e.preventDefault();
    closeAllModals();
    if (window.soundFx && typeof window.soundFx.playClick === 'function') {
      window.soundFx.playClick();
    }
    return;
  }

  if (e.target.classList.contains('modal-backdrop')) {
    e.preventDefault();
    closeAllModals();
    if (window.soundFx && typeof window.soundFx.playClick === 'function') {
      window.soundFx.playClick();
    }
  }
});

// Escape key to close any modal
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' || e.key === 'Esc') {
    closeAllModals();
  }
});


function openSwapModal() {
  const current = getCurrentDutyMember();
  const grid = document.getElementById('swap-member-list');
  grid.innerHTML = '';

  Object.values(state.members).forEach(m => {
    if (m.id === current.id) return;
    const card = document.createElement('div');
    card.className = 'swap-card';
    card.innerHTML = `
      <span style="font-size:2.2rem;">${m.avatar}</span>
      <span style="font-weight:700; font-size:0.95rem;">${m.name}</span>
    `;
    card.addEventListener('click', () => {
      requireAdmin(() => handleSwapTurn(m.id));
    });
    grid.appendChild(card);
  });

  openModal('modal-swap');
}

function openConfirmSkipModal() {
  const dutyInfo = getCurrentDutyInfo();
  const current = dutyInfo.member;
  if (!current) return;

  if (dutyInfo.isDebtWorkoff) {
    showToast(`Нельзя пропустить отработку долга! Вы должны вернуть смену ${dutyInfo.scheduledMember.name} 🔒`, '⚠️');
    if (window.soundFx) soundFx.playPop();
    return;
  }

  const nextIdx = (state.currentQueueIndex + 1) % state.queue.length;
  const nextMemberId = state.queue[nextIdx];
  const nextMember = state.members[nextMemberId];

  const avatarEl = document.getElementById('confirm-skip-avatar');
  const nameEl = document.getElementById('confirm-skip-name');
  const nextAvatarEl = document.getElementById('confirm-skip-next-avatar');
  const nextNameEl = document.getElementById('confirm-skip-next-name');
  const descEl = document.getElementById('confirm-skip-desc');
  const warningEl = document.getElementById('confirm-skip-debt-warning');

  if (avatarEl) {
    avatarEl.textContent = current.avatar;
    avatarEl.style.borderColor = current.color;
  }
  if (nameEl) {
    nameEl.textContent = current.name;
    nameEl.style.color = current.color;
  }

  if (nextMember) {
    if (nextAvatarEl) {
      nextAvatarEl.textContent = nextMember.avatar;
      nextAvatarEl.style.borderColor = nextMember.color;
    }
    if (nextNameEl) {
      nextNameEl.textContent = nextMember.name;
      nextNameEl.style.color = nextMember.color;
    }
    if (warningEl) {
      warningEl.textContent = `⚠️ Вам будет начислен личный долг: 1 мойка перед ${nextMember.name}`;
    }
    if (descEl) {
      descEl.textContent = `Очередь перейдёт к ${nextMember.name}. Вы будете обязаны отработать мойку за ${nextMember.name}, когда подойдёт его очередь!`;
    }
  }

  openModal('modal-confirm-skip');
  if (window.soundFx) soundFx.playClick();
}

function openReorderModal() {
  const container = document.getElementById('reorder-rows-container');
  const tempQueue = [...state.queue];

  function renderRows() {
    container.innerHTML = '';
    tempQueue.forEach((mId, idx) => {
      const m = state.members[mId];
      const row = document.createElement('div');
      row.className = 'reorder-row-item';
      row.innerHTML = `
        <div style="display:flex; align-items:center; gap:10px;">
          <span style="font-size:1.6rem;">${m.avatar}</span>
          <span style="font-weight:700;">${m.name}</span>
        </div>
        <div class="reorder-arrows-box">
          <button class="btn-arrow" ${idx === 0 ? 'disabled' : ''} data-dir="up" data-idx="${idx}">▲</button>
          <button class="btn-arrow" ${idx === tempQueue.length - 1 ? 'disabled' : ''} data-dir="down" data-idx="${idx}">▼</button>
        </div>
      `;
      container.appendChild(row);
    });

    container.querySelectorAll('.btn-arrow').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const dir = e.currentTarget.dataset.dir;
        const i = parseInt(e.currentTarget.dataset.idx, 10);
        const swapI = dir === 'up' ? i - 1 : i + 1;
        if (swapI >= 0 && swapI < tempQueue.length) {
          const tmp = tempQueue[i];
          tempQueue[i] = tempQueue[swapI];
          tempQueue[swapI] = tmp;
          soundFx.playClick();
          renderRows();
        }
      });
    });
  }

  renderRows();

  document.getElementById('btn-save-reorder-modal').onclick = () => {
    requireAdmin(() => {
      state.baseQueue = [...tempQueue];
      state.queue = [...tempQueue];
      state.currentQueueIndex = 0;
      state.dutyStartedAt = Date.now();
      saveState(false, 'reorder');
      renderAll();
      closeAllModals();
      soundFx.playVictory();
      showToast('Базовый порядок очереди сохранён! ✨', '✅');
    });
  };

  openModal('modal-reorder');
}

// ========================================================
// WAKE LOCK & THEME
// ========================================================
async function toggleWakeLock() {
  const btn = document.getElementById('btn-wake');
  const val = document.getElementById('quick-wake-val');
  const icon = document.getElementById('quick-wake-icon');
  if (!('wakeLock' in navigator)) {
    alert('Ваш браузер не поддерживает удержание экрана активным.');
    return;
  }

  try {
    if (wakeLockSentinel) {
      await wakeLockSentinel.release();
      wakeLockSentinel = null;
      if (btn) btn.classList.remove('active');
      if (val) val.textContent = 'Не гасить';
      if (icon) icon.innerHTML = `<svg class="ui-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>`;
      soundFx.playClick();
      showToast('Удержание экрана выключено', 'ℹ️');
    } else {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      if (btn) btn.classList.add('active');
      if (val) val.textContent = 'Включён';
      if (icon) icon.innerHTML = `<svg class="ui-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--amber)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>`;
      soundFx.playPop();
      showToast('Экран кухни: удержание включено', '⚡');
      wakeLockSentinel.addEventListener('release', () => {
        if (btn) btn.classList.remove('active');
        if (val) val.textContent = 'Не гасить';
        if (icon) icon.innerHTML = `<svg class="ui-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>`;
        wakeLockSentinel = null;
      });
    }
  } catch (err) {
    console.warn('Wake Lock error:', err);
  }
}

// ========================================================
// DOM INITIALIZATION
// ========================================================
document.addEventListener('DOMContentLoaded', () => {
  // Theme & Sound UI synchronization
  function syncThemeUI(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    const themeBtnIcon = document.getElementById('btn-theme')?.querySelector('.btn-icon');
    if (themeBtnIcon) {
      if (theme === 'dark') {
        themeBtnIcon.innerHTML = `<svg class="ui-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>`;
      } else {
        themeBtnIcon.innerHTML = `<svg class="ui-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`;
      }
    }
    const quickThemeIcon = document.getElementById('quick-theme-icon');
    const quickThemeVal = document.getElementById('quick-theme-val');
    if (quickThemeIcon) {
      quickThemeIcon.innerHTML = (theme === 'dark')
        ? `<svg class="ui-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`
        : `<svg class="ui-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>`;
    }
    if (quickThemeVal) {
      quickThemeVal.textContent = (theme === 'dark') ? 'Тёмная' : 'Светлая';
    }
  }

  function syncSoundUI(soundEnabled) {
    const btnSound = document.getElementById('btn-sound');
    if (btnSound) {
      const icon = btnSound.querySelector('.btn-icon');
      if (icon) {
        if (soundEnabled) {
          icon.innerHTML = `<svg class="ui-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`;
        } else {
          icon.innerHTML = `<svg class="ui-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" x2="16" y1="9" y2="15"/><line x1="16" x2="22" y1="9" y2="15"/></svg>`;
        }
      }
    }
    const quickSoundIcon = document.getElementById('quick-sound-icon');
    const quickSoundVal = document.getElementById('quick-sound-val');
    if (quickSoundIcon) {
      quickSoundIcon.innerHTML = soundEnabled
        ? `<svg class="ui-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`
        : `<svg class="ui-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" x2="16" y1="9" y2="15"/><line x1="16" x2="22" y1="9" y2="15"/></svg>`;
    }
    if (quickSoundVal) {
      quickSoundVal.textContent = soundEnabled ? 'Включены' : 'Выключены';
    }
  }

  function handleThemeToggle() {
    if (window.soundFx) soundFx.playClick();
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const newTheme = isDark ? 'light' : 'dark';
    settings.theme = newTheme;
    syncThemeUI(newTheme);
    saveSettings();
  }

  function handleSoundToggle() {
    settings.sound = !settings.sound;
    syncSoundUI(settings.sound);
    saveSettings();
    if (settings.sound && window.soundFx) soundFx.playPop();
  }

  // Initialize Theme & Sound
  const currentTheme = settings.theme || 'dark';
  syncThemeUI(currentTheme);
  syncSoundUI(!!settings.sound);

  // Theme switch buttons (Header + Settings Modal)
  document.getElementById('btn-theme')?.addEventListener('click', handleThemeToggle);
  document.getElementById('btn-quick-theme')?.addEventListener('click', handleThemeToggle);

  // Sound toggle buttons (Header + Settings Modal)
  document.getElementById('btn-sound')?.addEventListener('click', handleSoundToggle);
  document.getElementById('btn-quick-sound')?.addEventListener('click', handleSoundToggle);

  // Wake lock
  const btnWake = document.getElementById('btn-wake');
  if (btnWake) {
    btnWake.addEventListener('click', toggleWakeLock);
  }

  // Bottom Tab Navigation
  document.querySelectorAll('.tab-item').forEach(tabBtn => {
    tabBtn.addEventListener('click', (e) => {
      e.preventDefault();
      soundFx.playClick();
      soundFx.playHaptic('light');
      const targetTabId = tabBtn.getAttribute('data-tab');
      switchTab(targetTabId, true);
    });
  });

  // Hamburger Settings button
  const btnMenu = document.getElementById('btn-menu');
  if (btnMenu) {
    btnMenu.addEventListener('click', () => {
      soundFx.playClick();
      openModal('modal-settings');
    });
  }

  // Ensure active tab exists and sync initial UI
  if (!document.getElementById(settings.activeTab)) {
    settings.activeTab = 'tab-duty';
  }
  switchTab(settings.activeTab, false);

  // Account badge in header
  const btnAccountBadge = document.getElementById('btn-account-badge');
  if (btnAccountBadge) {
    btnAccountBadge.addEventListener('click', (e) => {
      e.preventDefault();
      if (isLoggedIn()) {
        openAccountModal();
      } else {
        openLoginModal('admin');
      }
      if (window.soundFx) soundFx.playClick();
    });
  }

  // Account button on duty banner
  const btnBannerProfile = document.getElementById('btn-banner-profile');
  if (btnBannerProfile) {
    btnBannerProfile.addEventListener('click', (e) => {
      e.preventDefault();
      if (isLoggedIn()) {
        openAccountModal();
      } else {
        openLoginModal('admin');
      }
      if (window.soundFx) soundFx.playClick();
    });
  }

  // User pills in login modal
  document.querySelectorAll('.login-user-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      const u = pill.getAttribute('data-user');
      if (!u) return;
      document.querySelectorAll('.login-user-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      const hiddenInput = document.getElementById('login-username');
      if (hiddenInput) hiddenInput.value = u;
      const labelEl = document.getElementById('login-label-user');
      const nameText = pill.querySelector('.login-user-name')?.textContent || u;
      if (labelEl) labelEl.textContent = `Пароль для ${nameText}:`;
      const passInput = document.getElementById('login-password');
      if (passInput) {
        passInput.value = '';
        passInput.focus();
      }
      const errorMsg = document.getElementById('login-error-msg');
      if (errorMsg) errorMsg.classList.add('hidden');
      if (window.soundFx) soundFx.playClick();
    });
  });

  // Login form submission
  const formLogin = document.getElementById('form-login');
  if (formLogin) {
    formLogin.addEventListener('submit', async (e) => {
      e.preventDefault();
      const usernameInput = document.getElementById('login-username');
      const passInput = document.getElementById('login-password');
      const errorMsg = document.getElementById('login-error-msg');
      const submitBtn = document.getElementById('btn-submit-login');

      const username = usernameInput ? usernameInput.value : '';
      const password = passInput ? passInput.value : '';

      if (!username || !password) return;

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Входим... ⏳';
      }

      const res = await loginUser(username, password);

      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Войти в аккаунт 🔓';
      }

      if (!res.success) {
        if (errorMsg) {
          errorMsg.textContent = `❌ ${res.error || 'Неверный пароль'}`;
          errorMsg.classList.remove('hidden');
        }
        if (passInput) {
          passInput.value = '';
          passInput.focus();
        }
        if (window.soundFx) soundFx.playPop();
      }
    });
  }

  // Toggle password visibility button
  const btnTogglePass = document.getElementById('btn-toggle-login-pass');
  if (btnTogglePass) {
    btnTogglePass.addEventListener('click', () => {
      const passInput = document.getElementById('login-password');
      if (passInput) {
        if (passInput.type === 'password') {
          passInput.type = 'text';
          btnTogglePass.textContent = '🙈';
        } else {
          passInput.type = 'password';
          btnTogglePass.textContent = '👁️';
        }
      }
    });
  }

  // Logout button in account modal
  const btnLogoutAccount = document.getElementById('btn-logout-account');
  if (btnLogoutAccount) {
    btnLogoutAccount.addEventListener('click', () => {
      const u = getCurrentUser();
      const name = u ? u.name : 'пользователя';
      if (confirm(`Выйти из аккаунта ${name} на этом устройстве?`)) {
        logoutUser();
      }
    });
  }

  // Main Wash button
  const btnWashDone = document.getElementById('btn-wash-done');
  if (btnWashDone) {
    btnWashDone.addEventListener('click', () => {
      const user = getCurrentUser();
      const currentMember = getCurrentDutyMember();
      const isAdm = isAdmin();

      if (!user) {
        openLoginModal('admin');
        return;
      }

      if (user.username === currentMember.id || isAdm) {
        handleWashDone();
      } else {
        showToast(`Сейчас дежурит ${currentMember.name}. Отметить может только он(а)! 🔒`, '⏳');
        if (window.soundFx) soundFx.playPop();
      }
    });
  }

  // Undo button
  const btnUndo = document.getElementById('btn-undo');
  if (btnUndo) {
    btnUndo.addEventListener('click', () => {
      if (isAdmin() && !settings.firebaseUrl && !location.search.includes('demo=1')) {
        document.querySelector('#tab-history [data-restore]').click();
      } else {
        handleUndo();
      }
    });
  }

  // Start/Cancel Live Wash Timer
  const btnStartWash = document.getElementById('btn-start-wash');
  if (btnStartWash) {
    btnStartWash.addEventListener('click', async () => {
      const user = getCurrentUser();
      const currentDuty = getCurrentDutyMember();
      if (!user) {
        openLoginModal('admin');
        return;
      }
      if (user.username !== currentDuty.id && !isAdmin()) {
        showToast(`Включить таймер может только ${currentDuty.name} (или Серёжа)`, '⏳');
        if (window.soundFx) soundFx.playPop();
        return;
      }

      if (state.activeWash) {
        if (window.soundFx) soundFx.playClick();
        await updateState({ _action: 'cancel_wash' });
        showToast('Таймер помывки остановлен', '⏹️');
      } else {
        if (window.soundFx) {
          soundFx.playWash();
          soundFx.playHaptic('medium');
        }
        await updateState({ _action: 'start_wash' });
        showToast(`⏱️ ${currentDuty.name} моет посуду! Таймер запущен`, '🧼');
      }
    });
  }

  const btnCancelWash = document.getElementById('btn-cancel-wash');
  if (btnCancelWash) {
    btnCancelWash.addEventListener('click', async () => {
      if (window.soundFx) soundFx.playClick();
      await updateState({ _action: 'cancel_wash' });
      showToast('Таймер помывки сброшен', '✕');
    });
  }

  // Gentle Reminder Ping
  const btnPingDuty = document.getElementById('btn-ping-duty');
  if (btnPingDuty) {
    btnPingDuty.addEventListener('click', async () => {
      const user = getCurrentUser();
      const currentDuty = getCurrentDutyMember();
      if (!user) {
        openLoginModal('admin');
        return;
      }
      if (user.username === currentDuty.id) {
        showToast('Вы сами дежурный! Пора мыть посуду 😊', '🧼');
        if (window.soundFx) soundFx.playPop();
        return;
      }

      if (window.soundFx) {
        soundFx.playGentleChime();
        soundFx.playHaptic('reaction');
      }
      await updateState({ _action: 'ping' });
      showToast(`🔔 Напоминание отправлено ${currentDuty.name}!`, '✨');
    });
  }

  // Turn Modifiers (Admin only)
  const btnSkipDuty = document.getElementById('btn-skip-duty');
  if (btnSkipDuty) {
    btnSkipDuty.addEventListener('click', () => {
      requireAdmin(() => openConfirmSkipModal());
    });
  }

  const btnConfirmSkipSubmit = document.getElementById('btn-confirm-skip-submit');
  if (btnConfirmSkipSubmit) {
    btnConfirmSkipSubmit.addEventListener('click', () => {
      closeAllModals();
      handleSkipTurn();
    });
  }

  const btnSwapDuty = document.getElementById('btn-swap-duty');
  if (btnSwapDuty) {
    btnSwapDuty.addEventListener('click', () => {
      requireAdmin(() => openSwapModal());
    });
  }

  const btnReorderQueue = document.getElementById('btn-reorder-queue');
  if (btnReorderQueue) {
    btnReorderQueue.addEventListener('click', () => {
      requireAdmin(() => openReorderModal());
    });
  }

  // Note Modal
  const btnAddNote = document.getElementById('btn-add-note');
  if (btnAddNote) {
    btnAddNote.addEventListener('click', () => {
      const user = getCurrentUser();
      const currentMember = getCurrentDutyMember();
      const isAdm = isAdmin();

      if (!user) {
        openLoginModal('admin');
        return;
      }

      if (user.username === currentMember.id || isAdm) {
        const textEl = document.getElementById('modal-note-text');
        if (textEl) textEl.value = '';
        resetNotePhoto();
        openModal('modal-note');
      } else {
        showToast(`Сейчас дежурит ${currentMember.name}!`, '⏳');
        if (window.soundFx) soundFx.playPop();
      }
    });
  }

  // Photo Attachment in Note Modal
  const btnTriggerPhoto = document.getElementById('btn-trigger-photo');
  const notePhotoInput = document.getElementById('note-photo-input');
  if (btnTriggerPhoto && notePhotoInput) {
    btnTriggerPhoto.addEventListener('click', () => {
      if (btnTriggerPhoto.disabled) return;
      if (window.soundFx) soundFx.playClick();
      notePhotoInput.click();
    });
  }

  if (notePhotoInput) {
    notePhotoInput.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;

      const jobId = ++photoCompressionCounter;
      const btnSubmit = document.getElementById('btn-submit-note-wash');
      if (btnSubmit) {
        btnSubmit.disabled = true;
        btnSubmit.style.opacity = '0.6';
        btnSubmit.style.pointerEvents = 'none';
      }
      if (btnTriggerPhoto) {
        btnTriggerPhoto.disabled = true;
        btnTriggerPhoto.innerHTML = '<span>⏳</span><span>Сжимаем фото...</span>';
      }

      try {
        const result = await compressImage(file, 800, 800, 0.7);
        if (jobId !== photoCompressionCounter) return;

        currentAttachedPhoto = result.dataUrl;

        const previewWrap = document.getElementById('note-photo-preview-wrap');
        const previewImg = document.getElementById('note-photo-preview-img');
        const sizeBadge = document.getElementById('note-photo-size-badge');

        if (previewImg) previewImg.src = result.dataUrl;
        if (sizeBadge) sizeBadge.textContent = `${result.sizeKb} KB ✨`;
        if (previewWrap) previewWrap.classList.remove('hidden');
        if (btnTriggerPhoto) {
          btnTriggerPhoto.classList.add('hidden');
          btnTriggerPhoto.disabled = false;
          btnTriggerPhoto.innerHTML = '<span>📷</span><span>Добавить фото раковины</span>';
        }

        if (btnSubmit) {
          btnSubmit.disabled = false;
          btnSubmit.style.opacity = '';
          btnSubmit.style.pointerEvents = '';
        }

        if (window.soundFx) soundFx.playClick();
        if (window.soundFx && soundFx.playHaptic) soundFx.playHaptic('light');
      } catch (err) {
        console.error('Photo compression error:', err);
        if (jobId !== photoCompressionCounter) return;

        showToast('Не удалось обработать фото', '⚠️');
        if (btnTriggerPhoto) {
          btnTriggerPhoto.disabled = false;
          btnTriggerPhoto.innerHTML = '<span>📷</span><span>Добавить фото раковины</span>';
        }
        if (btnSubmit) {
          btnSubmit.disabled = false;
          btnSubmit.style.opacity = '';
          btnSubmit.style.pointerEvents = '';
        }
        if (notePhotoInput) notePhotoInput.value = '';
        if (window.soundFx) soundFx.playPop();
      }
    });
  }

  const btnRemovePhoto = document.getElementById('btn-remove-photo');
  if (btnRemovePhoto) {
    btnRemovePhoto.addEventListener('click', (e) => {
      e.stopPropagation();
      resetNotePhoto();
      if (window.soundFx) soundFx.playPop();
    });
  }

  document.querySelectorAll('.note-tag-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const textarea = document.getElementById('modal-note-text');
      const tag = btn.getAttribute('data-tag');
      if (textarea && tag) {
        textarea.value = textarea.value ? `${textarea.value} ${tag}` : tag;
        if (window.soundFx) soundFx.playClick();
      }
    });
  });

  const btnSubmitNoteWash = document.getElementById('btn-submit-note-wash');
  if (btnSubmitNoteWash) {
    btnSubmitNoteWash.addEventListener('click', () => {
      const textEl = document.getElementById('modal-note-text');
      const note = textEl ? textEl.value : '';
      const photo = currentAttachedPhoto;
      closeAllModals();
      handleWashDone(note, photo);
    });
  }

  // View all history button from Tab 1
  const btnViewAllHistory = document.getElementById('btn-view-all-history');
  if (btnViewAllHistory) {
    btnViewAllHistory.addEventListener('click', () => {
      const histTab = document.querySelector('[data-tab="tab-history"]');
      if (histTab) histTab.click();
    });
  }

  // History Filter Chips
  document.querySelectorAll('.filter-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      if (window.soundFx) soundFx.playClick();
      document.querySelectorAll('.filter-chip').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      currentHistoryFilter = chip.getAttribute('data-filter');
      renderHistory();
    });
  });

  // Export History CSV
  const btnExportHistory = document.getElementById('btn-export-history');
  if (btnExportHistory) {
    btnExportHistory.addEventListener('click', exportHistoryToCSV);
  }

  // Share Family Report
  const btnShareReport = document.getElementById('btn-share-family-report');
  if (btnShareReport) {
    btnShareReport.addEventListener('click', shareFamilyReport);
  }

  // Cloud Settings Tab
  const inputFirebase = document.getElementById('input-firebase-url');
  if (inputFirebase) inputFirebase.value = settings.firebaseUrl || '';

  const btnSaveCloud = document.getElementById('btn-save-cloud');
  if (btnSaveCloud) {
    btnSaveCloud.addEventListener('click', () => {
      if (inputFirebase) {
        settings.firebaseUrl = inputFirebase.value.trim();
        saveSettings();
        soundFx.playVictory();
        alert('Настройки облака сохранены! Подключаемся...');
        initCloudSync();
      }
    });
  }

  // Cloud guide modal
  const btnCloudGuide = document.getElementById('btn-cloud-guide');
  if (btnCloudGuide) {
    btnCloudGuide.addEventListener('click', () => {
      openModal('modal-cloud-guide');
    });
  }

  // Set current origin to local-ip-code element
  const codeEl = document.getElementById('local-ip-code');
  if (codeEl && typeof window !== 'undefined' && window.location && window.location.origin) {
    codeEl.textContent = window.location.origin;
  }

  // Copy local IP / origin
  const btnCopyLocalIp = document.getElementById('btn-copy-local-ip');
  if (btnCopyLocalIp) {
    btnCopyLocalIp.addEventListener('click', () => {
      const currentOrigin = (typeof window !== 'undefined' && window.location && window.location.origin)
        ? window.location.origin
        : 'http://127.0.0.1:8080';
      const currentCodeEl = document.getElementById('local-ip-code');
      const code = (currentCodeEl && currentCodeEl.textContent && !currentCodeEl.textContent.includes('192.168.1.75')) ? currentCodeEl.textContent : currentOrigin;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(code).then(() => {
          soundFx.playPop();
          alert('Адрес скопирован в буфер обмена!');
        }).catch(() => {
          alert('Адрес: ' + code);
        });
      } else {
        alert('Адрес: ' + code);
      }
    });
  }

  // Backup handlers
  const btnExportBackup = document.getElementById('btn-export-backup');
  if (btnExportBackup) btnExportBackup.addEventListener('click', exportBackupJSON);

  const btnImportBackup = document.getElementById('btn-import-backup');
  const fileImportInput = document.getElementById('file-import-input');
  if (btnImportBackup && fileImportInput) {
    btnImportBackup.addEventListener('click', () => {
      requireAdmin(() => fileImportInput.click());
    });
    fileImportInput.addEventListener('change', handleImportJSON);
  }

  // Reset data handler
  const btnResetData = document.getElementById('btn-reset-data');
  if (btnResetData) {
    btnResetData.addEventListener('click', () => {
      requireAdmin(() => {
        if (confirm('ВНИМАНИЕ: Вы уверены, что хотите сбросить всю историю и статистику мытья посуды?')) {
          state.history = [];
          state.stats = { mama: 0, papa: 0, serezha: 0, vasya: 0 };
          saveState(false, 'reset');
          renderAll();
          soundFx.playClick();
          alert('Данные сброшены.');
        }
      });
    });
  }

  // Direct modal close bindings
  document.querySelectorAll('.modal-close-btn').forEach(btn => {
    btn.addEventListener('click', closeAllModals);
  });
  document.querySelectorAll('.modal-backdrop').forEach(bg => {
    bg.addEventListener('click', (e) => {
      if (e.target === bg) closeAllModals();
    });
  });

  // Unified lightweight live ticker (1s interval, auto-pauses when tab hidden)
  initLiveTicker();

  // URL query params support for demo showcase & tab selection
  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.get('demo') === '1' || urlParams.get('mock') === 'demo') {
    settings.theme = 'dark';
    document.documentElement.setAttribute('data-theme', 'dark');
    state = {
      members: {
        admin: { id: 'admin', name: 'Администратор', role: 'admin', avatar: '👑', color: '#10b981', title: 'Координатор чистоты' },
        user1: { id: 'user1', name: 'Дежурный 1', role: 'member', avatar: '👨‍🍳', color: '#f97316', title: 'Хранитель уюта' },
        user2: { id: 'user2', name: 'Дежурный 2', role: 'member', avatar: '👩‍🍳', color: '#06b6d4', title: 'Гроза сковородок' },
        user3: { id: 'user3', name: 'Дежурный 3', role: 'member', avatar: '🧑‍🍳', color: '#eab308', title: 'Мастер мыльной пены' }
      },
      queue: ['admin', 'user1', 'user2', 'user3'],
      currentQueueIndex: 0,
      dutyStartedAt: Date.now() - (2.5 * 3600 * 1000),
      stats: { admin: 28, user1: 24, user2: 19, user3: 15 },
      history: [
        {
          id: Date.now() - 3600 * 1000,
          timestamp: Date.now() - 3600 * 1000,
          memberId: 'user1',
          durationMs: 5400000,
          note: 'Блестит до скрипа ✨ Все тарелки и сковородки вымыты!',
          reactions: { heart: 0, clap: 0, star: 0 }
        },
        {
          id: Date.now() - 14 * 3600 * 1000,
          timestamp: Date.now() - 14 * 3600 * 1000,
          memberId: 'admin',
          durationMs: 7200000,
          note: 'Гора кастрюль 🍳 Помыто без напоминаний!',
          reactions: { heart: 0, clap: 0, star: 0 }
        },
        {
          id: Date.now() - 26 * 3600 * 1000,
          timestamp: Date.now() - 26 * 3600 * 1000,
          memberId: 'user3',
          durationMs: 4200000,
          note: 'Только чашки и столовые приборы ☕ Смена закрыта',
          reactions: { heart: 0, clap: 0, star: 0 }
        }
      ]
    };
    setAuthSession({
      user: { username: 'admin', name: 'Администратор', role: 'admin', avatar: '👑' },
      token: 'demo-token'
    });
  }

  // Initial render
  renderAll();

  // Initialize Gesture Controller (PTR, Bottom-sheet dismiss, Tab swipe)
  window.gestureController = new GestureController();

  // Position VisionOS sliding tab highlight
  requestAnimationFrame(() => updateTabIndicator());
  setTimeout(() => updateTabIndicator(), 150);

  const reqTab = urlParams.get('tab');
  if (reqTab === 'history') switchTab('tab-history');
  else if (reqTab === 'podium' || reqTab === 'stats') switchTab('tab-stats');
  else if (reqTab === 'duty') switchTab('tab-duty');

  if (urlParams.get('modal') === 'login') {
    setTimeout(() => openLoginModal('admin'), 100);
  } else if (!isLoggedIn() && !urlParams.get('demo')) {
    setTimeout(() => {
      openLoginModal('admin');
    }, 450);
  }

  // Initialize Cloud Sync
  initCloudSync();

  // Register PWA service worker
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(err => {
        console.log('SW registration skipped:', err);
      });
    });
  }
});

// Only the authenticated server chooses the snapshot. The browser sends a revision.
document.addEventListener('DOMContentLoaded', () => {
  const confirm = document.getElementById('restore-confirm');
  const detail = document.getElementById('restore-detail');
  const change = document.getElementById('restore-change');
  if (!confirm) return;
  let revision, busy = false;
  const labels = {skip:'Пропуск смены', swap:'Обмен сменами', reorder:'Порядок очереди',
    wash:'Помывка', wash_done:'Помывка', reset:'Сброс данных', undo:'Быстрая отмена',
    start_wash:'Запуск таймера', cancel_wash:'Остановка таймера'};
  async function restore(commit) {
    if (busy || !isAdmin() || (commit && !revision)) return;
    busy = true;
    confirm.classList.add('hidden');
    change.textContent = '';
    detail.textContent = commit ? 'Восстанавливаем очередь…' : 'Проверяем историю…';
    if (!commit) {
      closeAllModals();
      openModal('modal-restore');
    }
    try {
      const session = getAuthSession();
      const url = new URL(getCloudApiUrl('/api/state'), location.href);
      if (url.pathname !== '/api/state') throw Error();
      const res = await fetch(url.origin + '/api/admin/undo', {
        method:'POST', cache:'no-store', redirect:'error',
        headers:{'Content-Type':'application/json','X-Auth-User':encodeURIComponent(session.user.username),
          'X-Auth-Token':encodeURIComponent(session.token)},
        body: JSON.stringify(commit ? {_action:'admin_restore', version:revision} : {_action:'admin_preview'})
      });
      if (res.status === 409) {
        detail.textContent = commit ? 'Очередь уже изменилась. Откройте отмену заново.' :
          'Пока нечего отменять. Здесь появятся новые изменения очереди и таймера.';
        return;
      }
      if (!res.ok) throw Error();
      const data = await res.json();
      if (!commit && data.version) {
        revision = data.version;
        const name = id => state.members[id]?.name || id;
        const date = new Date(data.at).toLocaleString('ru-RU',{day:'numeric', month:'short',hour:'2-digit',minute:'2-digit'});
        detail.textContent = (labels[data.action] || 'Изменение статуса') + ' · ' + date;
        change.textContent = data.from === data.to ? 'Дежурный останется прежним · ' + name(data.to) :
          name(data.from) + ' → ' + name(data.to);
        confirm.classList.remove('hidden');
      } else if (commit && data.success) {
        undoAction = null;
        hideUndoToast();
        closeAllModals();
        isInitialSyncDone = false;
        await fetchStateOnce(true);
        showToast('Действие отменено', '✓', 3200);
      } else throw Error();
    } catch {
      detail.textContent = 'Не удалось проверить статус. Проверьте соединение и вход в аккаунт.';
    } finally { busy = false; }
  }
  document.querySelectorAll('[data-restore]').forEach(el => el.addEventListener('click', () => restore(false)));
  confirm.addEventListener('click', () => restore(true));
});
