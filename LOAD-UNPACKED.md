# Unified Load Unpacked Extension Guide (Chrome / Edge / Firefox)

This single archive (`agent-continue-5.9.2.zip`) supports **Google Chrome** and **Microsoft Edge** out of the box without splitting into separate downloads (a dedicated Firefox MV3 archive `agent-continue-5.9.2-firefox.zip` is also shipped on GitHub Releases, or switchable via `node scripts/switch-manifest.mjs firefox`).

## 1. Chrome & Edge (Default Ready)

The default `manifest.json` in this folder is preconfigured for Chromium MV3 (`background.service_worker` only, deterministic development identity `kpjgmkakklpdhjmbfahlkffgkcphebkc`, and explicit loopback access `http://127.0.0.1:39140/*`..`39150/*`):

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
