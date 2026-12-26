// SEND_NOW reports the job result before its final diagnostic write commits.
// These fixtures run a single isolated send. Observe its terminal state, then
// let the caller test the counters. Never wait for the desired counter value.
import { setTimeout as delay } from 'node:timers/promises';

export async function markSend(read) {
  const last = await read();
  return { previous: last?.sequence ?? 0, earliest: Date.now() };
}

export async function readSentTrace(read, { previous, earliest }, timeoutMs = 5000) {
  let sequence;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Missing terminal diagnostic for this send')), timeoutMs);
  });
  try {
    for (;;) {
      const trace = await Promise.race([read(), deadline]);
      if (trace?.sequence > previous && trace.startedAt >= earliest) {
        sequence ??= trace.sequence;
        if (trace.sequence !== sequence) throw new Error('Another send overtook this diagnostic');
        if (trace.state === 'sent') return trace;
        if (trace.state !== 'running') throw new Error('Unexpected terminal delivery state: ' + trace.state);
      }
      await Promise.race([delay(50), deadline]);
    }
  } finally {
    clearTimeout(timer);
  }
}
