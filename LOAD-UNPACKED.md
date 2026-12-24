# Unified Load Unpacked Extension Guide (Chrome / Edge / Firefox)

This single archive (`agent-continue-6.3.0.zip`) supports **Google Chrome** and **Microsoft Edge** out of the box without splitting into separate downloads (a dedicated Firefox MV3 archive `agent-continue-6.3.0-firefox.zip` is also shipped on GitHub Releases, or switchable via `node scripts/switch-manifest.mjs firefox`).

## 1. Chrome & Edge (Default Ready)

The unified ZIP uses Chromium MV3 with a service worker and optional loopback permission (`http://127.0.0.1/*`). Connecting to the local HTTP Bridge does not verify native messaging.

| Chromium artifact | Extension identity | Optional native messaging |
| --- | --- | --- |
| Unified developer ZIP | Fixed development ID | No |
| Chromium source checkout | Fixed development ID | Yes |
| Windows device preview ZIP | Check the ID after loading the permanent folder | Yes |

The fixed development ID is `kpjgmkakklpdhjmbfahlkffgkcphebkc`. Do not load the unified ZIP over an active source installation to test native messaging. The Windows preview intentionally omits the development key. Use the actual loaded ID for the supported native host registration flow; never assume a previous registration applies. An optional permission must also be granted. Neither registration nor permission proves account pairing or a successful MCP call.

1. Extract this ZIP into a permanent local folder (for example `C:\Extensions\AgentContinue` or `~/Extensions/AgentContinue`).
2. Open `chrome://extensions` (Chrome) or `edge://extensions` (Edge).
3. Enable **Developer mode**, click **Load unpacked**, and select the extracted folder.
4. Click the extension toolbar icon -> **Connect this PC** (`connect.html`) to install/pair the Windows Bridge and configure your OpenAI / Gemini / Claude connection in 3 steps.

## 2. Firefox (Temporary Add-on)

Firefox MV3 requires `background.scripts` instead of `background.service_worker` and adds `browser_specific_settings.gecko`. Before loading in Firefox, switch the active manifest once inside the extracted folder:

```bash
node scripts/switch-manifest.mjs firefox
```

Then open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on...**, and select `manifest.json`.

To switch back to Chrome / Edge later:

```bash
node scripts/switch-manifest.mjs chromium
```

To inspect the currently active profile:

```bash
node scripts/switch-manifest.mjs status
```

## 3. Optional 24h Update Check & Single-Reload Update (Unpacked Installs)

When paired with the local Windows Bridge (which requires **Node.js >= 22.13.0** and runs Bridge auto-update **ON by default** unless disabled with `AC_BRIDGE_AUTO_UPDATE=0` before launch), the unpacked extension checks for new releases on startup and every 24 hours via `POST /ext/update-status` without adding GitHub host permissions to the extension manifest.

- **Register your permanent unpacked folder (local operator only):** Call `POST /api/extension-dir` on the local Bridge to save the extracted folder in protected `extension-update-target.json` (must be a local non-symlink folder outside the Bridge data directory and outside any `.git` checkout/worktree, containing valid Agent Continue MV3 sentinel files).
- **Single-reload apply:** When a newer formal GitHub Release is available, clicking **Apply & Reload** invokes `POST /ext/extension-update/apply`, verifies the extension ZIP against `SHA256SUMS`, enforces strict upgrade (`targetVersion > installedVersion`) plus exact browser flavor (`chromium` / `firefox`) and manifest `key` equality (preserving your extension ID, `chrome.storage.local`, and pairing), swaps files with backup/rollback, and finishes with a single extension reload (deferred safely if a prompt send is in progress).
- **Chrome Web Store installs:** Extensions installed from the Chrome Web Store (`manifest.json` includes `update_url`) update natively through the Store; unpacked disk apply is automatically suppressed.
