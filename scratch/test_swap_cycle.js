const assert = require('assert');
const fs = require('fs');
const path = require('path');

// Load the real queue-advance block from public/app.js so the test cannot drift from production logic.
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const startMarker = '// 5. Move queue to next person';
const endMarker = 'state.dutyStartedAt = now;';
const start = appJs.indexOf(startMarker);
const end = appJs.indexOf(endMarker, start);
assert(start !== -1 && end !== -1, 'Could not locate queue-advance block in public/app.js');
const queueBlock = appJs.slice(start, end);
const advanceQueue = new Function('state', queueBlock);

function handleSwap(state, currentMemberId, targetMemberId) {
  const currentIdx = state.currentQueueIndex;
  assert.strictEqual(state.queue[currentIdx], currentMemberId, 'current slot mismatch');
  const targetIdx = state.queue.indexOf(targetMemberId);
  assert.ok(targetIdx !== -1 && targetIdx !== currentIdx, 'invalid swap target');
  if (!Array.isArray(state.baseQueue) || state.baseQueue.length !== state.queue.length) {
    state.baseQueue = [...state.queue];
  }
  const temp = state.queue[currentIdx];
  state.queue[currentIdx] = state.queue[targetIdx];
  state.queue[targetIdx] = temp;
  // index intentionally stays on the same slot
}

function handleWash(state, washerId) {
  const currentMemberId = state.queue[state.currentQueueIndex];
  assert.strictEqual(washerId, currentMemberId, `expected ${currentMemberId} to wash, got ${washerId}`);
  state.stats[washerId] = (state.stats[washerId] || 0) + 1;
  state.history.unshift({ id: Date.now(), memberId: washerId });
  const undoSnapshot = {
    prevQueue: [...state.queue],
    prevQueueIndex: state.currentQueueIndex,
    prevBaseQueue: state.baseQueue ? [...state.baseQueue] : null
  };
  advanceQueue(state);
  return undoSnapshot;
}

function makeState(overrides = {}) {
  return Object.assign({
    baseQueue: ['serezha', 'mama', 'vasya', 'papa'],
    queue: ['serezha', 'mama', 'vasya', 'papa'],
    currentQueueIndex: 0,
    stats: { serezha: 0, mama: 0, vasya: 0, papa: 0 },
    history: []
  }, overrides);
}

// --- Scenario 1: swap at the end of the cycle ---
{
  const state = makeState({ currentQueueIndex: 3 }); // Papa is on duty
  assert.strictEqual(state.queue[state.currentQueueIndex], 'papa');

  handleSwap(state, 'papa', 'mama');
  assert.deepStrictEqual(state.queue, ['serezha', 'papa', 'vasya', 'mama']);
  assert.strictEqual(state.currentQueueIndex, 3);
  assert.strictEqual(state.queue[state.currentQueueIndex], 'mama');

  // Mama washes on the last slot -> circle closes, next is Vasya (basePos 1 -> 2)
  const undo1 = handleWash(state, 'mama');
  assert.deepStrictEqual(state.queue, ['serezha', 'mama', 'vasya', 'papa']);
  assert.strictEqual(state.currentQueueIndex, 2);
  assert.strictEqual(state.queue[state.currentQueueIndex], 'vasya');
  // Undo snapshot still points to pre-wash state (swapped queue, index 3)
  assert.deepStrictEqual(undo1.prevQueue, ['serezha', 'papa', 'vasya', 'mama']);
  assert.strictEqual(undo1.prevQueueIndex, 3);

  // Vasya washes -> Papa (index 3)
  handleWash(state, 'vasya');
  assert.strictEqual(state.currentQueueIndex, 3);
  assert.strictEqual(state.queue[state.currentQueueIndex], 'papa');

  // Papa washes -> new circle starts with Serezha (index 0)
  handleWash(state, 'papa');
  assert.deepStrictEqual(state.queue, ['serezha', 'mama', 'vasya', 'papa']);
  assert.strictEqual(state.currentQueueIndex, 0);
  assert.strictEqual(state.queue[state.currentQueueIndex], 'serezha');
}

// --- Scenario 2: normal cycle without swap ---
{
  const state = makeState();
  handleWash(state, 'serezha');
  assert.strictEqual(state.currentQueueIndex, 1);
  handleWash(state, 'mama');
  assert.strictEqual(state.currentQueueIndex, 2);
  handleWash(state, 'vasya');
  assert.strictEqual(state.currentQueueIndex, 3);
  handleWash(state, 'papa');
  assert.deepStrictEqual(state.queue, ['serezha', 'mama', 'vasya', 'papa']);
  assert.strictEqual(state.currentQueueIndex, 0);
  assert.strictEqual(state.queue[state.currentQueueIndex], 'serezha');
}

// --- Scenario 3: missing baseQueue -> fallback index 0 ---
{
  const state = makeState({ currentQueueIndex: 3, queue: ['serezha', 'papa', 'vasya', 'mama'] });
  delete state.baseQueue;
  handleWash(state, 'mama');
  assert.strictEqual(state.currentQueueIndex, 0);
  assert.deepStrictEqual(state.queue, ['serezha', 'papa', 'vasya', 'mama']);
}

// --- Scenario 4: baseQueue of wrong length -> fallback index 0 ---
{
  const state = makeState({
    baseQueue: ['serezha', 'mama'],
    queue: ['serezha', 'papa', 'vasya', 'mama'],
    currentQueueIndex: 3
  });
  handleWash(state, 'mama');
  assert.strictEqual(state.currentQueueIndex, 0);
  assert.deepStrictEqual(state.queue, ['serezha', 'papa', 'vasya', 'mama']);
}

// --- Scenario 5: completed member not found in baseQueue -> fallback index 0 ---
{
  const state = makeState({
    baseQueue: ['serezha', 'mama', 'vasya', 'papa'],
    queue: ['serezha', 'mama', 'vasya', 'guest'],
    currentQueueIndex: 3
  });
  handleWash(state, 'guest');
  assert.deepStrictEqual(state.queue, ['serezha', 'mama', 'vasya', 'papa']);
  assert.strictEqual(state.currentQueueIndex, 0);
}

console.log('🎉 ALL SWAP CYCLE TESTS PASSED PERFECTLY!');
