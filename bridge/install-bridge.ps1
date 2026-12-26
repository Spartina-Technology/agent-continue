<#
.SYNOPSIS
  Zero-Git One-Line Bootstrapper for Agent Continue Windows Bridge.
.EXAMPLE
  .\install-bridge.ps1 -Workspace 'D:\Work\[Project] Demo' -NoOpenBrowser
.EXAMPLE
  powershell -NoP -EP Bypass -c "try{$s=curl.exe -fL https://github.com/Spartina-Technology/agent-continue/releases/latest/download/install-bridge.ps1;if(!$?){throw}$s|Out-String|iex}catch{$_|tee ~\ac.log;pause}"
#>
& {
  param(
    [string]$Version = 'latest',
    [ValidateSet('openai', 'tailscale', 'cloudflare', 'local')]
    [string]$Mode = 'openai',
    [string]$OpenAIProfile = 'private-research',
    [int]$Port = 39140,
    [string]$InstallDir = '',
    [string]$PairCode = '',
    [switch]$NoOpenBrowser,
    [string]$Workspace,
    [switch]$WorkspaceReadOnly,
    [switch]$ApplyBrowserLimits
  )

  $ErrorActionPreference = 'Stop'
  if (-not $InstallDir) {
    $localRoot = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\Local' }
    $InstallDir = Join-Path $localRoot 'AgentContinueBridge'
  }
  $guidedVersion = $env:AC_GUIDE
  $env:AC_GUIDE = $null
  $guided = $null -ne $guidedVersion
  if ($guided) {
    if ($guidedVersion -cnotmatch '^\d+\.\d+\.\d+\z' -or
        ($PSBoundParameters.ContainsKey('Version') -and $Version -cne $guidedVersion)) {
      throw 'BRIDGE_GUIDED_VERSION_MISMATCH'
    }
    $Version = $guidedVersion
    $WorkspaceReadOnly = $true
  }
  # Resolve before staging. Piped installs can supply the same single root via AC_INSTALL_WORKSPACE.
  $hasWorkspace = $PSBoundParameters.ContainsKey('Workspace')
  if ($guided -and !$hasWorkspace) {
    if (Test-Path -LiteralPath (Join-Path $InstallDir 'bridge-config.json')) {
      throw 'BRIDGE_REVIEW_EXISTING_INSTALL: Existing configuration found. First-time setup will not replace it. Review the saved workspace permissions and original Tunnel in the local Bridge.'
    }
    # Only on the initial, user-invoked setup. Never evaluate the reply or open a file dialog.
    $Workspace = Read-Host 'Full path to an existing EMPTY local test folder (read-only MCP access; blank cancels)'
    $hasWorkspace = $true
  } elseif (!$hasWorkspace -and $null -ne $env:AC_INSTALL_WORKSPACE) {
    $Workspace = $env:AC_INSTALL_WORKSPACE
    $hasWorkspace = $true
  }
  if ($WorkspaceReadOnly -and (!$hasWorkspace -or $Workspace -notmatch '^[A-Za-z]:[\\/]')) {
    throw 'BRIDGE_LOCAL_WORKSPACE_REQUIRED'
  }
  if ($hasWorkspace) {
    if ([string]::IsNullOrWhiteSpace($Workspace)) { throw 'BRIDGE_WORKSPACE_REQUIRED' }
    try { $folder = Get-Item -LiteralPath $Workspace -Force -ErrorAction Stop }
    catch { throw 'BRIDGE_WORKSPACE_DIRECTORY_REQUIRED' }
    if ($folder -isnot [IO.DirectoryInfo]) { throw 'BRIDGE_WORKSPACE_DIRECTORY_REQUIRED' }
    $Workspace = $folder.FullName
  }
  $ProgressPreference = 'SilentlyContinue'
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072
  } catch {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
  }
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 12288
  } catch { }

  function Invoke-BridgeDownload {
    param(
      [Parameter(Mandatory = $true)][string]$Uri,
      [Parameter(Mandatory = $true)][string]$OutFile,
      [int]$TimeoutSec = 60
    )
    $curlExe = $null
    $sysCurl = if ($env:SystemRoot) { Join-Path $env:SystemRoot 'System32\curl.exe' } else { $null }
    if ($sysCurl -and (Test-Path -LiteralPath $sysCurl -PathType Leaf)) {
      $curlExe = $sysCurl
    } else {
      $curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($curlCmd -and $curlCmd.Source) { $curlExe = $curlCmd.Source }
    }
    if ($curlExe) {
      try {
        Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
        $global:LASTEXITCODE = 1
        & $curlExe -fLsS --retry 4 --retry-delay 2 --connect-timeout 20 --max-time $TimeoutSec -o $OutFile $Uri
        if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $OutFile -PathType Leaf) -and (Get-Item -LiteralPath $OutFile).Length -gt 0) {
          return
        }
      } catch {
        # Fall through to cleanup and Invoke-WebRequest fallback.
      }
      Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
    }
    $lastError = $null
    for ($attempt = 1; $attempt -le 3; $attempt++) {
      Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
      try {
        Invoke-WebRequest -Uri $Uri -OutFile $OutFile -UseBasicParsing -TimeoutSec $TimeoutSec -ErrorAction Stop
        if ((Test-Path -LiteralPath $OutFile -PathType Leaf) -and (Get-Item -LiteralPath $OutFile).Length -gt 0) {
          return
        }
        throw "Download produced empty file for $Uri"
      } catch {
        $lastError = $_
        Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
        if ($attempt -lt 3) {
          Start-Sleep -Seconds (2 * $attempt)
        }
      }
    }
    if ($lastError) { throw $lastError }
    throw "Download failed for $Uri"
  }

  $effectivePairCode = if ($PairCode) { $PairCode.Trim() } elseif ($env:AC_PAIR) { $env:AC_PAIR.Trim() } else { '' }
  if ($env:AC_PAIR) { $env:AC_PAIR = $null }

  $primaryLog = Join-Path $InstallDir 'install.log'
  $tempLog = Join-Path ([IO.Path]::GetTempPath()) 'agent-continue-install.log'
  $bootstrapLog = [Collections.Generic.List[string]]::new()

  function Write-StepLog {
    param(
      [string]$Message,
      [string]$Level = 'INFO'
    )
    $line = "$([DateTimeOffset]::Now.ToString('yyyy-MM-ddTHH:mm:ss.fffK')) [$Level] $Message"
    $bootstrapLog.Add($line)
    try {
      [System.IO.File]::AppendAllText($tempLog, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
    } catch { }
  }

  function Stage-BridgeGuardedBundle([string]$ZipFile, [string]$SumsFile, [string]$Stage) {
    $zipName = [IO.Path]::GetFileName($ZipFile)
    $entries = @(Get-Content -LiteralPath $SumsFile | Where-Object { $_ -match ("(^|\s)\*?" + [Regex]::Escape($zipName) + '$') })
    if ($entries.Count -ne 1 -or $entries[0] -notmatch ('^[a-f0-9]{64}\s+\*?' + [Regex]::Escape($zipName) + '$')) {
      throw "SHA-256 verification failed: expected one valid entry for $zipName."
    }
    $expectedHash = $entries[0].Substring(0, 64).ToLowerInvariant()
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
      $stream = [IO.File]::OpenRead($ZipFile)
      try {
        $actualHash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
      } finally { $stream.Dispose() }
    } finally { $sha.Dispose() }
    if ($actualHash -cne $expectedHash) {
      throw "SHA-256 verification failed for $zipName (expected $expectedHash, got $actualHash)."
    }
    Write-Host "SHA-256 verified ($($actualHash.Substring(0, 12))...)."
    Write-StepLog "SHA-256 verified: $actualHash"

    # Keep the archive outside the installed tree. The marker is a compatibility gate, not a signature.
    $bundleDir = Join-Path $stage 'payload'
    New-Item -ItemType Directory -Path $bundleDir -Force | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($ZipFile, $bundleDir)
    Write-StepLog "Staged verified $zipName in $bundleDir"

    $installer = Join-Path $bundleDir 'bridge\Install-WindowsBridge.ps1'
    if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) {
      throw 'Extracted archive is missing bridge\Install-WindowsBridge.ps1.'
    }
    $capability = Get-Content -LiteralPath $installer -TotalCount 1 -ErrorAction Stop
    if ($capability -cne '# AgentContinue-BridgeBundle-Capability: runtime-identity-precopy-v2') {
      throw 'BRIDGE_BUNDLE_PRECOPY_GUARD_REQUIRED: The verified bundle does not declare the pre-copy runtime guard. Use a guard-capable release with this bootstrap; the staged installer was not invoked.'
    }
    if ($WorkspaceReadOnly -and (Get-Content -LiteralPath $installer -TotalCount 2)[1] -cne '# AgentContinue-Workspace-Policy: read-only-v1') {
      throw 'BRIDGE_WORKSPACE_UPGRADE_REQUIRED'
    }
    if ($guided) {
      $runtime = Join-Path $bundleDir 'bridge\streamable-http-server.mjs'
      $labels = [regex]::Matches([IO.File]::ReadAllText($runtime), '(?m)^const BRIDGE_VERSION\s*=\s*([''"])(\d+\.\d+\.\d+)\1;?\r?$')
      if ($labels.Count -ne 1 -or $labels[0].Groups[2].Value -cne $guidedVersion) {
        throw 'BRIDGE_GUIDED_VERSION_MISMATCH'
      }
    }
    return $installer
  }

  Write-StepLog "=== Agent Continue Bridge bootstrap starting (PS $($PSVersionTable.PSVersion), Arch=$($env:PROCESSOR_ARCHITECTURE)) ==="
  Write-StepLog "InstallDir=$InstallDir Mode=$Mode Port=$Port PairFlag=$($effectivePairCode.Length -ge 16) TLS=$([Net.ServicePointManager]::SecurityProtocol)"
  try {
    $proxyUri = [System.Net.WebRequest]::DefaultWebProxy.GetProxy([Uri]'https://github.com')
    if ($proxyUri -and $proxyUri.Host -and $proxyUri.Host -ne 'github.com') {
      Write-StepLog "SystemProxy=$($proxyUri.Scheme)://$($proxyUri.Host):$($proxyUri.Port)"
    }
  } catch { }

  $repo = 'Spartina-Technology/agent-continue'
  $base = if ($env:AC_TEST_BASE_URL -and $env:AC_TEST_BASE_URL -match '^http://127\.0\.0\.1:\d{2,5}$') {
    $env:AC_TEST_BASE_URL.TrimEnd('/')
  } elseif ($Version -eq 'latest') {
    "https://github.com/$repo/releases/latest/download"
  } else {
    $tag = if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
    "https://github.com/$repo/releases/download/$tag"
  }
  Write-StepLog "DownloadBase=$base"

  $zipName = 'agent-continue-windows-bridge.zip'
  $stage = Join-Path ([IO.Path]::GetTempPath()) ("ac-bridge-bootstrap-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Path $stage -Force | Out-Null

  try {
    $sumsFile = Join-Path $stage 'SHA256SUMS'
    $zipFile = Join-Path $stage $zipName
    Write-Host "Downloading Agent Continue Windows Bridge ($Version)..."
    Write-StepLog "Fetching $base/SHA256SUMS"
    Invoke-BridgeDownload -Uri "$base/SHA256SUMS" -OutFile $sumsFile -TimeoutSec 30
    Write-StepLog "Fetching $base/$zipName"
    Invoke-BridgeDownload -Uri "$base/$zipName" -OutFile $zipFile -TimeoutSec 90

    $installer = Stage-BridgeGuardedBundle -ZipFile $zipFile -SumsFile $sumsFile -Stage $stage

    $passParams = @{
      Mode          = $Mode
      OpenAIProfile = $OpenAIProfile
      Port          = $Port
      InstallDir    = $InstallDir
    }
    if ($hasWorkspace) {
      $passParams.Workspace = @($Workspace)
      $passParams.WorkspaceOnly = $true
      if ($WorkspaceReadOnly) { $passParams.WorkspaceReadOnly = $true }
    }
    if ($effectivePairCode) {
      $passParams.PairCode = $effectivePairCode
      $passParams.NoOpenBrowser = $true
      $passParams.SkipOneClick = $true
    } elseif ($NoOpenBrowser) {
      $passParams.NoOpenBrowser = $true
    }
    if ($env:AC_INSTALL_NO_START -eq '1') {
      $passParams.NoStart = $true
      $passParams.NoTray = $true
    }
    if ($env:AC_INSTALL_NO_PERSIST -eq '1') {
      $passParams.NoPersist = $true
    }
    # -ApplyBrowserLimits targets v6.6.1+ Bridge bundles; older pinned -Version builds reject this switch.
    if ($ApplyBrowserLimits -and -not $WorkspaceReadOnly -and -not $guided) {
      $passParams.ApplyBrowserLimits = $true
    }

    Write-StepLog "Invoking Install-WindowsBridge.ps1 (PairMode=$($effectivePairCode.Length -ge 16))"
    & $installer @passParams
    Write-StepLog 'Bootstrap completed successfully.'
    try {
      [IO.File]::AppendAllLines($primaryLog, $bootstrapLog, [Text.UTF8Encoding]::new($false))
    } catch { }
    if ($effectivePairCode) {
      Write-Host ''
      Write-Host 'Done -- return to your browser, Agent Continue will finish setup automatically.' -ForegroundColor Green
    }
  } catch {
    $errMsg = $_.Exception.Message
    $innerMsg = if ($_.Exception.InnerException) { $_.Exception.InnerException.Message } else { '' }
    $stackText = ($_.ScriptStackTrace | Out-String).Trim()
    Write-StepLog "FAILED: $errMsg" 'ERROR'
    if ($innerMsg -and $innerMsg -ne $errMsg) {
      Write-StepLog "INNER_ERROR: $innerMsg" 'ERROR'
    }
    if ($stackText) {
      Write-StepLog "STACK: $stackText" 'ERROR'
    }
    Write-Host ''
    if ($errMsg -match '^BRIDGE_UPGRADE_(RESTART_REQUIRED|IDENTITY_UNVERIFIED|TASK_ACTIVE|RUNTIME_CHANGED):') {
      Write-Host "Upgrade deferred: $errMsg" -ForegroundColor Yellow
    } else {
      Write-Host "Installation failed: $errMsg" -ForegroundColor Red
    }
    Write-Host 'Bootstrap diagnostics:' -ForegroundColor Yellow
    Write-Host "  $tempLog" -ForegroundColor Yellow
    if ([Environment]::UserInteractive -and $env:AC_NONINTERACTIVE -ne '1') {
      try { Read-Host 'Review the error and log paths above, then press Enter to close' | Out-Null } catch { }
    }
    exit 1
  } finally {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
  }
} @args
