import assert from 'node:assert/strict';

// Both integration suites start with a fresh profile and no paired bridge.
// The heartbeat dispatches work. Telemetry runs separately while a task is active.
export async function assertTaskAlarms(worker, enabled) {
  const alarms = await worker.evaluate(() => chrome.alarms.getAll());
  const scheduled = alarms
    .map(({ name, periodInMinutes }) => [name, periodInMinutes])
    .sort(([a], [b]) => a.localeCompare(b));
  assert.deepEqual(scheduled, enabled ? [
    ['ac-telemetry-keepwarm', 1],
    ['agent-continue-heartbeat', 1],
  ] : []);
}
