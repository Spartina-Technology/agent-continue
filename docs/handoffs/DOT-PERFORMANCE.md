# AgentContinue: Dot responsiveness

Active priority: keep the original Dot tab responsive during a long continuation.
The scheduler being online is not a receipt. Do not open a competing send,
reload an occupied profile or turn an unknown result into an automatic retry.

1. Reproduce input event amplification with synthetic multiline content. Keep
   ordinary text, line endings, literal markup, Unicode and one submission.
2. Measure batched writes on the supported Dot markdown surface. Preserve
   the existing model-first path and the plain fallback for unsupported editors.
   A modified draft, unexpected attachment or ambiguous accepted edit must
   not turn into a partial submission. Preserve manual pause.
3. Keep observing the same isolated invocation after a service worker restart.
   A browser restart is a separate case. Never use elapsed time or a zero
   dispatch counter to infer a safe replay.
4. Verify in an isolated installed profile before production adoption. Use
   the normal task cadence, check the visible page is responsive while writing,
   and compare several successive full turns at the same prompt size. Require
   one matching user turn per dispatch and a real follow-up, not just a click.
   Any multi-second synchronous write is still a performance issue.

Reproduction: run `node tests/dot-adapter-tests.mjs` and
`node tests/background-v2-tests.mjs`. Use
`node scripts/activity-recovery.mjs <local-export>` locally. In
`lastEditorCost`, compare input events with chunks, cumulative and longest
write times with elapsed time, and check attempts separately. Older exports
lack both new counts; null is not zero. Keep raw exports and profiles private.

## Candidate evidence

Steps 1-3 passed offline. The 36,859 UTF-16 unit synthetic fixture took
38 chunks in both builds. Native input events fell from 2,159 to 38, with
one exact synthetic submission. The Windows preview 9315bcb41ba10614
passed 95 adapter scenarios from the extracted package. Its measured
synchronous writes totaled 148 ms (longest 14 ms) on this run. Use event
counts and exact text for regression tests, not machine-dependent timings.
Worker lifecycle tests (395) and UI scenarios (97) passed separately.

Step 4 is open. Check the preview fingerprint, not just the 5.13.0 version.
Only a compatible plain, preformatted Dot composer uses batching. A zero
`batchedChunks` count with many inputs still needs investigation. A stale
progress label after 30 seconds is an observation, not a retry deadline.
Do not infer a memory leak, server outage or live recovery from the fixture.
Independent ChatGPT, Windows, Linux and upstream MCP acceptance requirements
are unchanged.
