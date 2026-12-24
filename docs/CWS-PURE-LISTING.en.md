# Chrome Web Store Pure Listing Copy (v5.9.0 — Single-Purpose Edition)

> **Historical v5.9.0 listing copy.** The current v6.2.0 review source is [`STORE-LISTING.en.md`](STORE-LISTING.en.md). This file is retained for audit provenance and does not certify the current package.

Use this listing copy together with **`agent-continue-5.9.0-cws-store.zip`** (built by `python scripts/package.py --cws-pure`).

## Single Purpose Statement (Chrome Web Store Privacy Tab)
Schedule and send user-authored prompts to a single user-selected ChatGPT, Your dot, or optionally authorized Google Gemini / Anthropic Claude web conversation, with local prompt queues, pause/resume controls, and optional routine confirmation assistance.

## Permission Justifications (Chrome Web Store Privacy Tab)
- **`activeTab`**: Reads the currently active ChatGPT, Your dot, Gemini, or Claude tab URL only when the user opens the popup and chooses to bind that conversation.
- **`scripting`**: Registers and injects content scripts and main-world editor commit helpers strictly into `https://chatgpt.com/*` (or optionally authorized `https://gemini.google.com/*` / `https://claude.ai/*` conversation tabs) to insert and submit the user's configured prompt.
- **`storage`**: Persists the user's local prompt drafts, prompt queues, templates, schedule intervals, language/theme preferences, and sanitized activity logs locally in browser storage.
- **`alarms`**: Schedules periodic wakeups in the Manifest V3 service worker so configured prompt intervals continue running in the background.
- **`power` (optional)**: Requested only if the user explicitly checks "Prevent idle computer sleep while running" in Settings; released immediately when paused.
- **Host permission (`https://chatgpt.com/*`) & optional host permissions (`https://gemini.google.com/*`, `https://claude.ai/*`, `http://127.0.0.1:39140/*`..`39150/*`)**: Install-time host access remains strictly `https://chatgpt.com/*`; Gemini and Claude site permissions are requested at runtime only on explicit user click to schedule existing conversations and opt into routine tool confirmations, and local loopback ports `127.0.0.1:39140..39150` are requested only when connecting a local bridge.
- **Remote code**: **No**, I am not using remote code. All JavaScript, CSS, HTML, and offline PDF.js parsing assets are bundled inside the extension package, and CSP restricts all directives strictly to `'self'`.

## Store Description (English)
Schedule your own prompts in a chosen ChatGPT or Your dot conversation. Repeat a prompt, work through a queue, set an interval, and pause whenever needed. Type a prompt or import local document text (TXT, Markdown, DOCX, or text-based PDF) — parsed 100% locally in your browser.

Key features:
- Background scheduled sending without switching tabs or touching your system clipboard.
- **Prompt queue, local templates & handoff card**: Repeat or run queues once, save local templates, and copy or fill a localized 26-tool maintenance handoff prompt at the bottom of the Prompt tab; plus live connector/auto-heal logs on the Logs tab when paired.
- Optional off-by-default controls for routine tool confirmations (pausing automatically on sign-in, OAuth, or CAPTCHA challenges).
- Supports English and Simplified Chinese interfaces with Light and Dark themes.
- 100% local in your browser: no developer backend, no analytics, no telemetry.

Important notes:
- The browser and computer must remain running with the target conversation signed in.
- Manual Pause overrides scheduled actions, but cannot retract an already submitted message.
- Scheduled sends replace unsent draft text and remove pending attachments in the bound conversation before submitting.
- This extension does not increase ChatGPT quotas or guarantee server acceptance.

Free and open source under the MIT license.
Developer: Zhentong Ye
Email: zhentongye2028@u.northwestern.edu
Source & issues: https://github.com/Spartina-Technology/agent-continue
Privacy policy: https://github.com/Spartina-Technology/agent-continue/blob/main/PRIVACY.md
