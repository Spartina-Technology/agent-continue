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
    $env:AC_GUIDE = '5.10.0'
    Assert-Rejected { & $probe -Version '5.9.1' } 'BRIDGE_GUIDED_VERSION_MISMATCH'
    # Never inherit a broad ambient root in the browser flow.
    $env:AC_INSTALL_WORKSPACE = $PSScriptRoot
    $answer = ''
    function Read-Host { $answer }
    $env:AC_GUIDE = '5.10.0'
    Assert-Rejected { & $probe } 'BRIDGE_LOCAL_WORKSPACE_REQUIRED'
    if ($env:OS -eq 'Windows_NT') {
        $answer = $root
        $env:AC_GUIDE = '5.10.0'
        $r = & $probe
        if (!$r.readOnly -or !$r.restricted -or $r.roots[0] -cne $root -or
            $r.release -ne '5.10.0' -or $env:AC_GUIDE) { throw 'Guided pin or scope lost' }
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
        $env:AC_GUIDE = '5.10.0'
        $existing = 'BRIDGE_REVIEW_EXISTING_INSTALL: Existing configuration found.'
        Assert-Rejected { & $probe -InstallDir $control } $existing
        $stored = @{fullAccess=$false;workspaceRoots=@($root);workspaceReadOnly=$true} | ConvertTo-Json
        [IO.File]::WriteAllText($cfg,$stored)
        $env:AC_GUIDE = '5.10.0'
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
