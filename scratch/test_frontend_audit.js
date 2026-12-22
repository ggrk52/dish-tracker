// Static + VM checks for frontend audit fixes (XSS, auth sync, quota, updateState, cache busting)
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');

const root = path.join(__dirname, '..');
const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const swJs = fs.readFileSync(path.join(root, 'public', 'sw.js'), 'utf8');

// 1. updateState must exist and be callable from timer/ping handlers
assert.ok(/async\s+function\s+updateState\s*\(/.test(appJs), 'updateState() is not defined');
assert.ok(appJs.includes("updateState({ _action: 'start_wash' })"), 'start_wash still wired to updateState');
assert.ok(appJs.includes("updateState({ _action: 'cancel_wash' })"), 'cancel_wash still wired to updateState');
assert.ok(appJs.includes("updateState({ _action: 'ping' })"), 'ping still wired to updateState');

// 2. fetchStateOnce sends auth headers
const fetchStateBlock = appJs.slice(appJs.indexOf('async function fetchStateOnce'), appJs.indexOf('function startServerPolling'));
assert.ok(fetchStateBlock.includes("'X-Auth-User'"), 'fetchStateOnce missing X-Auth-User');
assert.ok(fetchStateBlock.includes("'X-Auth-Token'"), 'fetchStateOnce missing X-Auth-Token');
assert.ok(fetchStateBlock.includes('getAuthSession'), 'fetchStateOnce does not read session');
assert.ok(fetchStateBlock.includes('res.status === 401'), 'fetchStateOnce does not handle 401');

// 3. applyServerState must not throw on localStorage quota and must still render
const applyBlock = appJs.slice(appJs.indexOf('function applyServerState'), appJs.indexOf('async function fetchStateOnce'));
assert.ok(applyBlock.includes('try'), 'applyServerState localStorage write has no try/catch');
assert.ok(applyBlock.includes('renderAll()'), 'applyServerState must render even if storage fails');
assert.ok(applyBlock.includes('leanState') || applyBlock.includes('persistLocalState'), 'applyServerState missing lean storage fallback');
assert.ok(!/localStorage\.setItem\(STORAGE_KEY, JSON\.stringify\(state\)\);\s*renderAll/.test(applyBlock),
  'applyServerState still has unguarded localStorage.setItem before renderAll');

// 4. XSS: strict photo validator + escaped id/photo in renderHistory
assert.ok(/function\s+isSafePhotoDataUrl\s*\(/.test(appJs), 'isSafePhotoDataUrl helper missing');
const historyBlock = appJs.slice(appJs.indexOf('function renderHistory'), appJs.indexOf('let lastRenderedStatsHash'));
assert.ok(historyBlock.includes('isSafePhotoDataUrl'), 'renderHistory does not validate item.photo');
assert.ok(!historyBlock.includes('src="${item.photo}"'), 'renderHistory still interpolates raw item.photo');
assert.ok(!historyBlock.includes('data-id="${item.id}"'), 'renderHistory still interpolates raw item.id');
const viewerBlock = appJs.slice(appJs.indexOf('function openPhotoViewer'), appJs.indexOf('function closePhotoViewer'));
assert.ok(viewerBlock.includes('isSafePhotoDataUrl'), 'openPhotoViewer does not validate photo');
const washBlock = appJs.slice(appJs.indexOf('function handleWashDone'), appJs.indexOf('function handleUndo'));
assert.ok(washBlock.includes('isSafePhotoDataUrl'), 'handleWashDone does not validate photo');

// 5. pushStateToCloud reconciles canonical server state on success and reverts on errors
const pushBlock = appJs.slice(appJs.indexOf('async function pushStateToCloud'), appJs.indexOf('// Smart Battery Saver'));
assert.ok(pushBlock.includes('fetchStateOnce(true)'), 'pushStateToCloud does not fetch server state after push');
assert.ok(/status\s*===\s*400|status\s*>=\s*400|res\.status\s*!==\s*401/.test(pushBlock) || pushBlock.includes('else if'), 'pushStateToCloud missing generic error handling');

// 6. Cache busting synced
assert.ok(swJs.includes("dish-duty-v22"), 'sw.js CACHE_NAME not bumped to v22');
assert.ok(swJs.includes('?v=10.2'), 'sw.js asset query versions not bumped to 10.2');
assert.ok(indexHtml.includes('style.css?v=10.2'), 'index.html style.css version not bumped');
assert.ok(indexHtml.includes('app.js?v=10.2'), 'index.html app.js version not bumped');
const versions = [...swJs.matchAll(/\?v=([0-9.]+)/g)].map(m => m[1]);
assert.ok(versions.length >= 2 && versions.every(v => v === '10.2'), 'sw.js has mismatched ?v= versions');

// 7. Cleanup: dead source copy removed
assert.ok(!fs.existsSync(path.join(root, 'source-before-z5h2es82')), 'source-before-z5h2es82 still exists');

// 8. VM execution of key helpers
const sandbox = {
  window: {}, document: {
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener: () => {}, hidden: false, documentElement: { setAttribute: () => {} }
  },
  localStorage: {
    getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); }, removeItem: () => {}
  },
  navigator: {}, console, setTimeout, clearTimeout, setInterval, clearInterval,
  fetch: async () => { throw new Error('offline'); },
  URLSearchParams, Date, Math, JSON, Number, String, Boolean, Array, Object, RegExp, Error, Promise,
  encodeURIComponent, decodeURIComponent, parseInt, parseFloat, isNaN,
  location: { search: '', origin: 'http://localhost', href: 'http://localhost/' },
  requestAnimationFrame: () => {}, alert: () => {}, confirm: () => true,
};
sandbox.window = sandbox;
vm.createContext(sandbox);
// Evaluate only helper definitions by extracting safe chunks (whole app has DOM init at bottom)
try {
  vm.runInContext(appJs, sandbox, { timeout: 2000 });
} catch (e) {
  // Top-level DOMContentLoaded callbacks are not executed in vm; syntax/eval errors still matter
  throw new Error('app.js failed to load in VM: ' + e.message);
}
assert.strictEqual(sandbox.isSafePhotoDataUrl('data:image/png;base64,iVBORw0KGgo='), true);
assert.strictEqual(sandbox.isSafePhotoDataUrl('data:image/svg+xml;base64,PHN2Zz4='), false);
assert.strictEqual(sandbox.isSafePhotoDataUrl('data:image/png;base64,AAA" onerror="alert(1)'), false);
assert.strictEqual(sandbox.isSafePhotoDataUrl('javascript:alert(1)'), false);
assert.strictEqual(typeof sandbox.updateState, 'function', 'updateState missing from global scope');

console.log('✅ FRONTEND AUDIT FIX CHECKS PASSED');
