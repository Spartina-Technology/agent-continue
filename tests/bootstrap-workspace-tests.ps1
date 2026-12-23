$ErrorActionPreference = 'Stop'
$source = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../bridge/install-bridge.ps1')
# Keep real parameter binding and splatting, without staging, downloads or persistence.
$start = $source.IndexOf('$ProgressPreference =')
$argsStart = $source.IndexOf('$passParams =')
$invoke = $source.IndexOf('& $installer @passParams')
if ($start -lt 0 -or $argsStart -le $start -or $invoke -le $argsStart) { throw 'Unexpected bootstrap layout' }
$probe = [scriptblock]::Create($source.Substring(0,$start) + '
    $installer = { param([string[]]$Workspace,[switch]$WorkspaceOnly,[switch]$WorkspaceReadOnly)
      @{roots=$Workspace; restricted=$WorkspaceOnly.IsPresent; supplied=$PSBoundParameters.ContainsKey("Workspace");
        readOnly=$WorkspaceReadOnly.IsPresent; release=$Version} }
    $effectivePairCode = "fixture"
    function Write-StepLog {}
' + $source.Substring($argsStart,$invoke-$argsStart) + '& $installer @passParams
} @args')
$old = $env:AC_INSTALL_WORKSPACE
$oldGuide = $env:AC_GUIDE
$sample = $null
$cfg = $null
$oldLocal = $env:LOCALAPPDATA
$root = Join-Path ([IO.Path]::GetTempPath()) ('[work] demo ' + [guid]::NewGuid())
$control = Join-Path ([IO.Path]::GetTempPath()) ('ac-control-' + [guid]::NewGuid())
function Assert-Rejected([scriptblock]$Run, [string]$Code) {
    try { $null = & $Run } catch {
        if ($_.Exception.Message -notlike ($Code + '*')) { throw }
        return
    }
    throw "Missing refusal: $Code"
}
try {
    $env:LOCALAPPDATA = $control
    Remove-Item Env:AC_GUIDE -ErrorAction SilentlyContinue
    [void][IO.Directory]::CreateDirectory($root)
    Remove-Item Env:AC_INSTALL_WORKSPACE -ErrorAction SilentlyContinue
    if ((& $probe).supplied) { throw 'Unexpected workspace' }
    $env:AC_INSTALL_WORKSPACE = $root
    $r = & $probe
    if (!$r.restricted -or $r.readOnly -or $r.roots.Count -ne 1 -or $r.roots[0] -ne $root) { throw 'Environment scope lost' }
    $r = & $probe -Workspace $PSScriptRoot
    if (!$r.restricted -or $r.roots[0] -ne $PSScriptRoot) { throw 'Explicit scope lost' }
    foreach ($bad in @(' ', $PSCommandPath, (Join-Path $root 'missing'))) {
        try { $null = & $probe -Workspace $bad } catch { continue }
        throw 'Invalid workspace accepted'
    }
    $env:AC_GUIDE = 'latest'
    Assert-Rejected { & $probe } 'BRIDGE_GUIDED_VERSION_MISMATCH'
    $env:AC_GUIDE = '5.11.1'
    Assert-Rejected { & $probe -Version '5.9.1' } 'BRIDGE_GUIDED_VERSION_MISMATCH'
    # Never inherit a broad ambient root in the browser flow.
    $env:AC_INSTALL_WORKSPACE = $PSScriptRoot
    $answer = ''
    function Read-Host { $answer }
    $env:AC_GUIDE = '5.11.1'
    Assert-Rejected { & $probe } 'BRIDGE_LOCAL_WORKSPACE_REQUIRED'
    if ($env:OS -eq 'Windows_NT') {
        $answer = $root
        $env:AC_GUIDE = '5.11.1'
        $r = & $probe
        if (!$r.readOnly -or !$r.restricted -or $r.roots[0] -cne $root -or
            $r.release -ne '5.11.1' -or $env:AC_GUIDE) { throw 'Guided pin or scope lost' }
        $inner = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../bridge/Install-WindowsBridge.ps1')
        $line = $inner.IndexOf('function Build-BridgeCliArgLine(')
        $end = $inner.IndexOf('$argLine = Build-BridgeCliArgLine')
        $preflight = [scriptblock]::Create($inner.Substring(0,$inner.IndexOf('$ProgressPreference =')) +
          $inner.Substring($line,$end-$line) + "Build-BridgeCliArgLine 'fixture'")
        $params = @{InstallDir=$control;WorkspaceReadOnly=$true;Workspace=@($root)}
        $cli = & $preflight @params
        if (!$cli.Contains('--workspace-only --workspace-read-only --workspace "'+$root+'"')) { throw 'Missing CLI scope' }
        Assert-Rejected { & $preflight -InstallDir $root -Workspace $root -WorkspaceReadOnly } 'BRIDGE_SEPARATE_WORKSPACE_REQUIRED'
        Assert-Rejected { & $preflight -InstallDir $control -WorkspaceReadOnly } 'BRIDGE_LOCAL_WORKSPACE_REQUIRED'
        Assert-Rejected { & $preflight -InstallDir $control -Workspace @($root,$root) -WorkspaceReadOnly } 'BRIDGE_LOCAL_WORKSPACE_REQUIRED'
        $sample = Join-Path $root 'fixture.txt'
        [IO.File]::WriteAllText($sample,'keep')
        Assert-Rejected { & $preflight @params } 'BRIDGE_EMPTY_WORKSPACE_REQUIRED'
        [void][IO.Directory]::CreateDirectory($control)
        $cfg = Join-Path $control 'bridge-config.json'
        [IO.File]::WriteAllText($cfg,'{"fullAccess":true}')
        $refusal = 'BRIDGE_REVIEW_EXISTING_INSTALL: The saved installation is not read-only. Upgrade will not replace its access grant.'
        Assert-Rejected { & $preflight @params } $refusal
        $env:AC_GUIDE = '5.11.1'
        $existing = 'BRIDGE_REVIEW_EXISTING_INSTALL: Existing configuration found.'
        Assert-Rejected { & $probe -InstallDir $control } $existing
        $stored = @{fullAccess=$false;workspaceRoots=@($root);workspaceReadOnly=$true} | ConvertTo-Json
        [IO.File]::WriteAllText($cfg,$stored)
        $env:AC_GUIDE = '5.11.1'
        Assert-Rejected { & $probe -InstallDir $control } $existing
        if ((& $preflight -InstallDir $control) -cne $cli) { throw 'Upgrade lost the existing read-only grant' }
        $mixed = $root.Substring(0,3) + $root.Substring(3).Replace('\','/')
        if ($mixed -ceq $root -or (& $preflight -InstallDir $control -Workspace $mixed) -cne $cli) {
            throw 'Equivalent separator spelling changed the saved scope'
        }
        foreach ($other in @("$mixed/../other","$mixed/.",$mixed.ToUpperInvariant(),'//server/share')) {
            if ($other -cne $mixed) {
                Assert-Rejected { & $preflight -InstallDir $control -Workspace $other } 'BRIDGE_LOCAL_WORKSPACE_REQUIRED'
            }
        }
        if ([IO.File]::ReadAllText($sample) -ne 'keep' -or [IO.File]::ReadAllText($cfg) -cne $stored) {
            throw 'Preflight mutated the sample or configuration'
        }

        # Verify pure ASCII install-bridge.ps1, separate TLS 1.2 / 1.3 try/catch, and Invoke-BridgeDownload fallback
        $outerBytes = [IO.File]::ReadAllBytes((Join-Path $PSScriptRoot '../bridge/install-bridge.ps1'))
        if ($outerBytes.Length -ge 3 -and $outerBytes[0] -eq 0xEF -and $outerBytes[1] -eq 0xBB -and $outerBytes[2] -eq 0xBF) {
            throw 'install-bridge.ps1 must not contain a UTF-8 BOM'
        }
        foreach ($b in $outerBytes) {
            if ($b -gt 0x7F) { throw "install-bridge.ps1 contains non-ASCII byte: $b" }
        }
        foreach ($scriptRel in @('../bridge/install-bridge.ps1', '../bridge/Install-WindowsBridge.ps1')) {
            $scriptPath = Join-Path $PSScriptRoot $scriptRel
            $scriptText = Get-Content -Raw -LiteralPath $scriptPath
            if ($scriptText -notmatch '-bor\s+3072' -or $scriptText -notmatch '-bor\s+12288') {
                throw "Missing TLS 1.2/1.3 -bor setup in $scriptRel"
            }
            $parseErrors = $null
            $ast = [Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$null, [ref]$parseErrors)
            if ($parseErrors -and $parseErrors.Count -gt 0) {
                throw ("Parse errors in ${scriptRel}: " + ($parseErrors | Out-String))
            }
            $dlFn = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Invoke-BridgeDownload' }, $true)
            if (-not $dlFn) { throw "Missing Invoke-BridgeDownload in $scriptRel" }

            $dlTestDir = Join-Path ([IO.Path]::GetTempPath()) ('ac-dl-test-' + [Guid]::NewGuid().ToString('N'))
            $null = New-Item -ItemType Directory -Path $dlTestDir -Force
            try {
                # 1. curl.exe succeeds -> returns immediately without Invoke-WebRequest
                $curlOk = Join-Path $dlTestDir 'curl-ok.cmd'
                [IO.File]::WriteAllText($curlOk, "@echo off`r`n:loop`r`nif `"%~1`"==`"-o`" (`r`n  echo curl-payload>`"%~2`"`r`n  exit /b 0`r`n)`r`nshift`r`nif not `"%~1`"==`"`" goto loop`r`nexit /b 1`r`n", [Text.Encoding]::ASCII)
                $outOk = Join-Path $dlTestDir 'ok.bin'
                & {
                    . ([scriptblock]::Create($dlFn.Extent.Text))
                    function Test-Path { param([string]$LiteralPath, [string]$PathType); if ($LiteralPath -like '*\System32\curl.exe') { return $false }; Microsoft.PowerShell.Management\Test-Path @PSBoundParameters }
                    function Get-Command { param([string]$Name, $ErrorAction); if ($Name -eq 'curl.exe') { return [pscustomobject]@{ Source = $curlOk } }; Microsoft.PowerShell.Core\Get-Command @PSBoundParameters }
                    function Invoke-WebRequest { throw 'Invoke-WebRequest should not run when curl succeeds' }
                    Invoke-BridgeDownload -Uri 'https://example.invalid/ok' -OutFile $outOk -TimeoutSec 15
                }
                if (-not (Test-Path -LiteralPath $outOk) -or (Get-Content -Raw -LiteralPath $outOk).Trim() -ne 'curl-payload') {
                    throw "curl success path failed in $scriptRel"
                }

                # 2. curl.exe leaves partial file and fails -> partial deleted, falls back to IWR with 2s backoff and succeeds on attempt 2
                $curlFail = Join-Path $dlTestDir 'curl-fail.cmd'
                [IO.File]::WriteAllText($curlFail, "@echo off`r`n:loop`r`nif `"%~1`"==`"-o`" (`r`n  echo partial>`"%~2`"`r`n  exit /b 22`r`n)`r`nshift`r`nif not `"%~1`"==`"`" goto loop`r`nexit /b 22`r`n", [Text.Encoding]::ASCII)
                $outFallback = Join-Path $dlTestDir 'fallback.bin'
                $fallbackResult = & {
                    . ([scriptblock]::Create($dlFn.Extent.Text))
                    $script:iwrAttempts = 0
                    $script:sleeps = [Collections.Generic.List[int]]::new()
                    $script:sawPartialBeforeRetry = $false
                    function Test-Path { param([string]$LiteralPath, [string]$PathType); if ($LiteralPath -like '*\System32\curl.exe') { return $false }; Microsoft.PowerShell.Management\Test-Path @PSBoundParameters }
                    function Get-Command { param([string]$Name, $ErrorAction); if ($Name -eq 'curl.exe') { return [pscustomobject]@{ Source = $curlFail } }; Microsoft.PowerShell.Core\Get-Command @PSBoundParameters }
                    function Start-Sleep { param([int]$Seconds); $script:sleeps.Add($Seconds) }
                    function Invoke-WebRequest {
                        param([string]$Uri, [string]$OutFile, [switch]$UseBasicParsing, [int]$TimeoutSec, $ErrorAction)
                        $script:iwrAttempts++
                        if (Microsoft.PowerShell.Management\Test-Path -LiteralPath $OutFile) { $script:sawPartialBeforeRetry = $true }
                        if ($script:iwrAttempts -eq 1) {
                            [IO.File]::WriteAllText($OutFile, 'partial-iwr')
                            throw 'transient failure'
                        }
                        [IO.File]::WriteAllText($OutFile, 'iwr-payload')
                    }
                    Invoke-BridgeDownload -Uri 'https://example.invalid/fallback' -OutFile $outFallback -TimeoutSec 15
                    @{ attempts = $script:iwrAttempts; sleeps = @($script:sleeps); sawPartial = $script:sawPartialBeforeRetry }
                }
                if ($fallbackResult.attempts -ne 2 -or $fallbackResult.sawPartial -or ($fallbackResult.sleeps -join ',') -ne '2' -or [IO.File]::ReadAllText($outFallback) -ne 'iwr-payload') {
                    throw "IWR fallback retry failed in $scriptRel"
                }

                # 3. curl.exe produces 0-byte file with exit 0 -> rejected, falls back to 3 IWR attempts with 2s/4s backoff and cleans partial
                $curlEmpty = Join-Path $dlTestDir 'curl-empty.cmd'
                [IO.File]::WriteAllText($curlEmpty, "@echo off`r`n:loop`r`nif `"%~1`"==`"-o`" (`r`n  type nul>`"%~2`"`r`n  exit /b 0`r`n)`r`nshift`r`nif not `"%~1`"==`"`" goto loop`r`nexit /b 0`r`n", [Text.Encoding]::ASCII)
                $outExhausted = Join-Path $dlTestDir 'exhausted.bin'
                $exhaustedResult = & {
                    . ([scriptblock]::Create($dlFn.Extent.Text))
                    $script:iwrAttempts = 0
                    $script:sleeps = [Collections.Generic.List[int]]::new()
                    $threw = $false
                    function Test-Path { param([string]$LiteralPath, [string]$PathType); if ($LiteralPath -like '*\System32\curl.exe') { return $false }; Microsoft.PowerShell.Management\Test-Path @PSBoundParameters }
                    function Get-Command { param([string]$Name, $ErrorAction); if ($Name -eq 'curl.exe') { return [pscustomobject]@{ Source = $curlEmpty } }; Microsoft.PowerShell.Core\Get-Command @PSBoundParameters }
                    function Start-Sleep { param([int]$Seconds); $script:sleeps.Add($Seconds) }
                    function Invoke-WebRequest {
                        param([string]$Uri, [string]$OutFile, [switch]$UseBasicParsing, [int]$TimeoutSec, $ErrorAction)
                        $script:iwrAttempts++
                        [IO.File]::WriteAllText($OutFile, 'partial-fail')
                        throw 'still failing'
                    }
                    try { Invoke-BridgeDownload -Uri 'https://example.invalid/fail' -OutFile $outExhausted -TimeoutSec 15 } catch { $threw = $true }
                    @{ threw = $threw; attempts = $script:iwrAttempts; sleeps = @($script:sleeps); exists = (Microsoft.PowerShell.Management\Test-Path -LiteralPath $outExhausted) }
                }
                if (-not $exhaustedResult.threw -or $exhaustedResult.attempts -ne 3 -or ($exhaustedResult.sleeps -join ',') -ne '2,4' -or $exhaustedResult.exists) {
                    throw "IWR 3-attempt exhaustion check failed in $scriptRel"
                }
            } finally {
                Remove-Item -LiteralPath $dlTestDir -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }
    'Bootstrap workspace checks passed'
} finally {
    $env:AC_INSTALL_WORKSPACE = $old
    $env:AC_GUIDE = $oldGuide
    $env:LOCALAPPDATA = $oldLocal
    if ($sample) { [IO.File]::Delete($sample) }
    if ($cfg) { [IO.File]::Delete($cfg) }
    if ([IO.Directory]::Exists($control)) { [IO.Directory]::Delete($control) }
    [IO.Directory]::Delete($root)
}
