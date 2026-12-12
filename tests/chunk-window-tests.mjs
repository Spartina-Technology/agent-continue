import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';

// The injected adapter is self-contained. Exercise its actual synchronous blocks.
const source = readFileSync(new URL('../adapter.js', import.meta.url), 'utf8');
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
const simulate = new Script('(delays, counters) => { const metrics = { counters }; let chunkSize = 1000;'+
  block('let prevSlowRate = 0;', 'const readChunkDraft') +
  'return delays.map(chunkElapsed => { const chunk = {length: chunkSize};' +
  block('const isolatedStall =', 'if (offset < logicalValue.length)') +
  'return chunkSize; }); }').runInNewContext();
const delays = [600, 600, 600, 90, 90, 90, 90, 600, 90, 90, 90, 90];
assert.deepEqual([...simulate(delays, {slowChunks: 0})],
  [500, 250, 128, 128, 128, 128, 250, 128, 128, 128, 128, 128]);
for (const key of ['chunkDifferences', 'chunkRestarts', 'rejectedChunks']) {
  assert.equal(simulate(delays, {slowChunks: 0, [key]: 1})[6], 128);
}
assert.equal(simulate([2100, 90, 90, 90, 90], {slowChunks: 0}).at(-1), 500);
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
