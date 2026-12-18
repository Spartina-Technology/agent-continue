import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Script } from 'node:vm';

// The injected adapter is self-contained. Exercise its actual synchronous blocks.
const source = readFileSync(process.env.EXTENSION_ROOT
  ? resolve(process.env.EXTENSION_ROOT, 'adapter.js')
  : new URL('../adapter.js', import.meta.url), 'utf8');
function block(start, stop) {
  const i = source.indexOf(start);
  const j = source.indexOf(stop, i);
  assert.ok(i >= 0 && j > i);
  return source.slice(i, j);
}
const next = new Script('(logicalValue, offset, chunkSize) => {' +
  block('let end = Math.min(offset + chunkSize', 'let inputObserved') + 'return end;}').runInNewContext();
for (const text of ['a'.repeat(2048), 'a\n\nb\nc\u{1F680}'.repeat(300), '\n'.repeat(2048)]) {
  for (const size of [1, 2, 3, 64, 128, 250, 500, 1000]) {
    for (let offset = 0; offset < text.length;) {
      let end = Math.min(text.length, offset + size);
      if (end < text.length) {
        const min = offset + Math.floor(size / 2);
        const p = text.lastIndexOf('\n\n', end - 2);
        const l = text.lastIndexOf('\n', end - 1);
        if (p >= min) end = p + 2;
        else if (l >= min) end = l + 1;
        if (text.codePointAt(end - 1) > 65535) end += end - offset > 1 ? -1 : 1;
      }
      // lastIndexOf clamps a negative start to zero, even outside a one-unit window.
      if (size === 1 && offset === 0 && text.startsWith('\n\n')) end = 1;
      assert.equal(next(text, offset, size), end);
      offset = end;
    }
  }
}
const simulate = new Script('(delays, counters, lengthFor = size => size) => { const metrics = { counters }; const usedBatch = false; let chunkSize = 1000;'+
  block('let prevSlowRate = 0;', 'const readChunkDraft') +
  'return delays.map(chunkElapsed => { const chunk = {length: lengthFor(chunkSize)};' +
  block('const isolatedStall =', 'if (offset < logicalValue.length)') +
  'return chunkSize; }); }').runInNewContext();
const delays = [600, 600, 600, 90, 90, 90, 90, 600, 90, 90, 90, 90];
const flat = Array(6).fill(600);
assert.deepEqual([...simulate(flat, {slowChunks:0})], [500,250,128,128,128,1000]);
assert.equal(simulate([...flat,...flat], {slowChunks:0}).at(-1),1000);
assert.equal(simulate([...flat,900,...flat], {slowChunks:0}).at(-1),128);
assert.equal(simulate([...flat,2500], {slowChunks:0}).at(-1),250);
assert.equal(simulate([1500,...flat], {slowChunks:0}).at(-1),128);
assert.equal(simulate(flat, {slowChunks:0}, n => n / 2).at(-1),128);
for (const key of ['chunkRestarts','chunkDifferences','rejectedChunks']) {
  assert.equal(simulate(flat, {slowChunks:0,[key]:1}).at(-1),128);
}
for (const [initial, reduced] of [[[600], 500], [[600, 600], 250]]) {
  const fast = Array(4).fill(90);
  const sequence = [...initial, ...fast, 600, ...fast];
  const sizes = simulate(sequence, {slowChunks:0});
  assert.equal(sizes[initial.length + 2], reduced);
  assert.equal(sizes[initial.length + 3], reduced * 2);
  assert.equal(sizes.at(-1), reduced); // no repeated probing after another slowdown
  assert.equal(simulate([...initial, ...fast], {slowChunks:0}, n => n / 2).at(-1), reduced);
  for (const key of ['chunkDifferences', 'chunkRestarts', 'rejectedChunks']) {
    assert.equal(simulate([...initial, ...fast], {slowChunks:0, [key]:1}).at(-1), reduced);
  }
}
assert.deepEqual([...simulate(delays, {slowChunks: 0})],
  [500, 250, 128, 128, 128, 128, 250, 128, 128, 128, 128, 128]);
for (const key of ['chunkDifferences', 'chunkRestarts', 'rejectedChunks']) {
  assert.equal(simulate(delays, {slowChunks: 0, [key]: 1})[6], 128);
}
assert.equal(simulate([2100, 90, 90, 90, 90], {slowChunks: 0}).at(-1), 500);
// A first stall after moderate backoff has no previous slow rate to compare.
assert.deepEqual([...simulate([600, 600, 2100, 600], {slowChunks: 0})], [500, 250, 250, 128]);
assert.deepEqual([...simulate([600, 600, 600, 2100], {slowChunks: 0})], [500, 250, 128, 128]);
assert.deepEqual([...simulate([2100, 2100], {slowChunks: 0})], [250, 1000]);
const prompt = 'a'.repeat(10000);
const sizes = simulate([600, 600, 600, ...Array(80).fill(90)], {slowChunks: 0});
function writes(recover) {
  let offset = 0;
  let count = 0;
  while (offset < prompt.length) {
    const size = count === 0 ? 1000 : sizes[count - 1];
    offset = next(prompt, offset, !recover && count >= 7 ? 128 : size);
    count++;
  }
  return count;
}
assert.equal(writes(false), 68);
assert.equal(writes(true), 38);

const paragraphs = ('x'.repeat(98) + '\n\n').repeat(100);
function paragraphWrites(label) {
  let offset = 0;
  const windows = simulate([600, 600, 600, ...Array(100).fill(90)], {slowChunks: 0}, size => {
    if (offset === paragraphs.length) return 0;
    const end = next(paragraphs, offset, size);
    const length = end - offset;
    offset = end;
    label.push(length);
    return length;
  });
  assert.equal(windows[7], 128); // 500 units, still short of 4 * 128
  assert.equal(windows[8], 250);
  assert.equal(offset, paragraphs.length);
}
const chunks = [];
paragraphWrites(chunks);
assert.equal(chunks.length, 48);
// Five 200-unit writes recover from a stall. Interrupted streaks must start over.
const shortWrites = [2100, 90, 90, 90, 90, 90];
assert.deepEqual([...simulate(shortWrites, {slowChunks: 0}, () => 200)], [250, 250, 250, 250, 250, 500]);
for (const key of ['chunkDifferences', 'chunkRestarts', 'rejectedChunks']) {
  assert.equal(simulate(shortWrites, {slowChunks: 0, [key]: 1}, () => 200).at(-1), 250);
}
assert.deepEqual([...simulate([2100, 90, 90, 90, 90, 200, 90, 90, 90, 90, 90],
  {slowChunks: 0}, () => 200)].slice(5), [250, 250, 250, 250, 250, 500]);
assert.equal(simulate([2100, 90, 90, 90, 90, 210, 90], {slowChunks: 0}, () => 200).at(-1), 250);

// A suspended renderer may never deliver frames before the fallback timer.
const frames = new Map(), timers = new Map();
let serial = 0;
const document = { visibilityState: 'visible' };
const yieldFrame = new Script(block('const yieldFrame =', '// In background tabs') + 'yieldFrame')
  .runInNewContext({
    document,
    requestAnimationFrame(fn) { frames.set(serial, fn); return serial++; },
    cancelAnimationFrame(id) { frames.delete(id); },
    setTimeout(fn) { timers.set(serial, fn); return serial++; },
    clearTimeout(id) { timers.delete(id); },
  });
function fire(queue) {
  const [id, fn] = queue.entries().next().value;
  queue.delete(id);
  fn();
}
for (let i = 0; i < 500; i++) {
  const pending = yieldFrame();
  fire(i % 10 ? timers : frames);
  await pending;
  assert.equal(frames.size + timers.size, 0);
}
document.visibilityState = 'hidden';
await yieldFrame();
assert.equal(frames.size + timers.size, 0);

const writeChunk = new Script('(editor, selectContents, write) => {' +
  'const offset = 0, args = {persistentDelivery:true}, batchEditor = null, chunk = "sample";' +
  block('const requireBatchTarget =', 'let prevSlowRate =') +
  block('let inputObserved = false;', 'const chunkElapsed =') + '}').runInNewContext({ performance });
const listeners = new Set();
const editor = {
  addEventListener(_, callback) { listeners.add(callback); },
  removeEventListener(_, callback) { listeners.delete(callback); },
};
const fail = () => { throw new Error('editor detached'); };
for (const select of [fail, () => {}]) {
  assert.throws(() => writeChunk(editor, select, fail), /editor detached/);
  assert.equal(listeners.size, 0);
}
