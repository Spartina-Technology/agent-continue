#!/usr/bin/env bash
# Both Linux jobs run on a shared, unprivileged x64 runner. Install only
# job-local binaries, and leave the machine's package database untouched.
set -euo pipefail
work=$(mktemp -d "${RUNNER_TEMP:?}/extension-ci.XXXXXXXX")
version=7.6.11
sha256=8c0150127a24e1d2058b725d205fde9c64217934f9ff7bb1b5e14ccc68a2d798
url="https://github.com/PowerShell/PowerShell/releases/download/v$version/powershell-$version-linux-x64.tar.gz"
curl --fail --silent --show-error --location --proto '=https' --retry 3 --max-time 180 \
  "$url" --output "$work/pwsh.tar.gz"
echo "$sha256  $work/pwsh.tar.gz" | sha256sum --check -
mkdir "$work/powershell"
tar -xzf "$work/pwsh.tar.gz" -C "$work/powershell"
chmod u+x "$work/powershell/pwsh"
"$work/powershell/pwsh" -NoProfile -Version
echo "$work/powershell" >> "${GITHUB_PATH:?}"

# A disposable user-data-dir does not isolate Chromium's Linux crash database.
# Scope config to this job, including raw child-process launches after Playwright.
mkdir "$work/config"
printf 'XDG_CONFIG_HOME=%s\nCHROME_CONFIG_HOME=%s\n' "$work/config" "$work/config" >> "${GITHUB_ENV:?}"

# Preserve the headed tests. Playwright's --with-deps would require sudo.
export PLAYWRIGHT_BROWSERS_PATH="$work/browsers"
echo "PLAYWRIGHT_BROWSERS_PATH=$PLAYWRIGHT_BROWSERS_PATH" >> "${GITHUB_ENV:?}"
npx playwright install chromium
