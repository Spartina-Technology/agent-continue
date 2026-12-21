# Unified Load Unpacked Extension Guide (Chrome / Edge / Firefox)

This single archive (`agent-continue-5.19.0.zip`) supports **Google Chrome** and **Microsoft Edge** out of the box without splitting into separate downloads (a dedicated Firefox MV3 archive `agent-continue-5.19.0-firefox.zip` is also shipped on GitHub Releases, or switchable via `node scripts/switch-manifest.mjs firefox`).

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
