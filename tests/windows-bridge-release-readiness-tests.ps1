$ErrorActionPreference = 'Stop'
$definitionPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'bridge\Install-WindowsBridge.ps1'
$ast = [Management.Automation.Language.Parser]::ParseFile($definitionPath, [ref]$null, [ref]$null)
foreach ($name in 'Get-BridgeDaemonObservation','Test-BridgeSameDaemonObservation','Start-BridgeDaemonWithVerifiedIdentity','Assert-BridgeNonReparseDirectoryIfExists','Publish-BridgeCompatibilityTree','Assert-BridgePayloadUpdateAllowed','Select-BridgeInstallerStartup','Assert-BridgeImmutableStartupTarget','Test-NodeBinaryVersion') {
  $node = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name }, $true)
  if (-not $node) { throw "Missing production definition: $name" }
  . ([scriptblock]::Create($node.Extent.Text))
}

function Assert-Fixture([bool]$Condition, [string]$Label) {
  if (-not $Condition) { throw "Fixture failed: $Label" }
}

$nodeFixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ('ac-node-version-fixture-' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $nodeFixtureRoot
function New-NodeVersionFixture([string]$Version, [int]$ExitCode = 0) {
  $path = Join-Path $nodeFixtureRoot ('node-' + $Version + '.cmd')
  [IO.File]::WriteAllText($path, "@echo off`r`necho $Version`r`nexit /b $ExitCode`r`n", [Text.Encoding]::ASCII)
  return $path
}
try {
  Assert-Fixture (-not (Test-NodeBinaryVersion (New-NodeVersionFixture '21.9.0'))) 'Node 21 is rejected'
  Assert-Fixture (-not (Test-NodeBinaryVersion (New-NodeVersionFixture '22.12.0'))) 'Node 22.12 is rejected'
  Assert-Fixture (-not (Test-NodeBinaryVersion (New-NodeVersionFixture '22.13.0' 7))) 'failed probe cannot report a supported version'
  Assert-Fixture (Test-NodeBinaryVersion (New-NodeVersionFixture '22.13.0')) 'Node 22.13 is accepted'
  Assert-Fixture (Test-NodeBinaryVersion (New-NodeVersionFixture '23.0.0')) 'Node 23 is accepted'
  Assert-Fixture ($LASTEXITCODE -eq 0) 'successful probe completed without pipeline cancellation'
  Assert-Fixture (-not (Test-NodeBinaryVersion (Join-Path $nodeFixtureRoot 'missing.exe'))) 'missing Node is rejected'
} finally {
  Remove-Item -LiteralPath $nodeFixtureRoot -Recurse -Force
}

$policy = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Test-BridgeReadOnlyManifest' }, $true)
. ([scriptblock]::Create($policy.Extent.Text))
foreach ($json in '1','1.0','"1"','true','[1]','[]','null','0','2','{}') {
  $manifest = ConvertFrom-Json ('{"workspacePolicyVersion":' + $json + '}')
  Assert-Fixture ((Test-BridgeReadOnlyManifest $manifest) -eq ($json -in '1','1.0')) "policy type $json"
}
foreach ($json in '{}','{"WorkspacePolicyVersion":1}') {
  Assert-Fixture (!(Test-BridgeReadOnlyManifest (ConvertFrom-Json $json))) 'policy key must match exactly'
}

$InstallDir = 'C:\ac-release-readiness-fixture'
$Port = 39140
$nodeExe = 'C:\fixture\node.exe'
$expected = '5.9.1-deadbeef'
$older = '5.6.0-cafebabe'
$activation = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Write-BridgeActivationLog' }, $true)
& {
  . ([scriptblock]::Create($activation.Extent.Text))
  function Write-BridgeInstallLog($Message, $Level) { "$Level $Message" }
  Assert-Fixture ((Write-BridgeActivationLog $expected $expected) -like 'INFO Activation=Matched;*') 'matched activation'
  Assert-Fixture ((Write-BridgeActivationLog $expected $older) -like 'WARN Activation=Pending;*') 'pending activation'
  foreach ($unknown in @('', "$expected`nprivate")) {
    $entry = Write-BridgeActivationLog $expected $unknown
    Assert-Fixture ($entry -like 'WARN Activation=Unverified;*' -and $entry -notmatch 'private') 'unknown activation redacted'
  }
}
$effectiveMode = 'openai'
$OpenAIProfile = 'fixture'
$launcherArgLine = 'fixture-immutable-launcher --supervisor'
$launcherCliEntry = Join-Path (Split-Path -Parent $PSScriptRoot) 'bridge\bridge-launcher.mjs'
$argLine = 'fixture-only'
$started = [datetime]::new(2026,1,1,12,0,0,400,[DateTimeKind]::Utc)
$script:receiptAt = '2026-01-01T12:00:00.401Z'

function Read-BridgeRuntimeFile([string]$Path) {
  if ($Path.EndsWith('local-control-token.txt')) { return 'fixture' }
  return (@{ port=$Port; pid=12345; supervisorPid=12346; updatedAt=$script:receiptAt } | ConvertTo-Json -Compress)
}
function Get-NetTCPConnection {
  [CmdletBinding()] param([string]$State)
  [pscustomobject]@{ State='Listen'; LocalAddress='127.0.0.1'; LocalPort=$Port; OwningProcess=12345 }
}
function Get-Process {
  [CmdletBinding()] param([int]$Id)
  $start = if ($Id -eq 12346) { $started.AddSeconds(-1) } else { $started }
  [pscustomobject]@{ Id=$Id; Path=$nodeExe; StartTime=$start; HasExited=$false }
}
function Get-CimInstance {
  [CmdletBinding()] param([string]$ClassName, [string]$Filter)
  [pscustomobject]@{ ProcessId=12345; ParentProcessId=12346 }
}
function Invoke-RestMethod {
  [CmdletBinding()]
  param([string]$Uri, $Headers, [switch]$UseBasicParsing, [int]$TimeoutSec, [int]$MaximumRedirection)
  Assert-Fixture ($Uri -eq "http://127.0.0.1:$Port/api/runtime-identity") 'local identity request only'
  return $script:identity
}

$script:identity = [pscustomobject]@{ ok=$true; pid=12345; supervisorPid=12346; port=$Port; dataDir=$InstallDir; mode='openai'; profile='fixture'; releaseId=$expected }
$matched = Get-BridgeDaemonObservation -DataDir $InstallDir -RequestedPort $Port
Assert-Fixture ($matched.State -eq 'Authenticated' -and $matched.ReleaseId -ceq $expected) 'preserve exact authenticated release ID'
$script:identity.releaseId = $older
$previous = Get-BridgeDaemonObservation -DataDir $InstallDir -RequestedPort $Port
Assert-Fixture (-not (Test-BridgeSameDaemonObservation $matched $previous)) 'changed release claim fails stability check'
$script:identity.releaseId = '../invalid'
Assert-Fixture ((Get-BridgeDaemonObservation -DataDir $InstallDir -RequestedPort $Port).State -eq 'Unverified') 'malformed authenticated release rejected'
$script:identity.PSObject.Properties.Remove('releaseId')
$legacy = Get-BridgeDaemonObservation -DataDir $InstallDir -RequestedPort $Port
Assert-Fixture ($legacy.State -eq 'Authenticated' -and $legacy.ReleaseId -ceq '') 'legacy identity is retained without false release claim'
foreach ($fixture in @(
  @{At='2026-01-01T12:00:00.399Z'; Expected='Unverified'},
  @{At='2026-01-01T12:00:00.400Z'; Expected='Authenticated'},
  @{At='2026-01-01T06:00:00.401-06:00'; Expected='Authenticated'},
  @{At='2026-01-01T12:00:00.401'; Expected='Unverified'})) {
  $script:receiptAt = $fixture.At
  $age = Get-BridgeDaemonObservation -DataDir $InstallDir -RequestedPort $Port
  Assert-Fixture ($age.State -eq $fixture.Expected) "precise, zoned receipt age: $($fixture.At)"
}

function Get-BridgeDaemonObservation {
  param($DataDir, $RequestedPort, $ExpectedPid)
  return $script:observations.Dequeue()
}
$script:startupFixture = @{Task=$null; Shortcut=$null}
function Assert-BridgeStartupPreflight { return $script:startupFixture }
function Start-Process {
  [CmdletBinding()]
  param($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle, [switch]$PassThru)
  Assert-Fixture ($ArgumentList -ceq $launcherArgLine) 'fresh launch takes only the immutable launcher'
  $script:launchCount++
  if ($script:launchCount -le $script:failedStarts) {
    return [pscustomobject]@{Id=12346; HasExited=$true; ExitCode=42}
  }
  return [pscustomobject]@{Id=12346; HasExited=$false}
}
function Set-FixtureObservations([object[]]$Entries) {
  $script:observations = [Collections.Queue]::new()
  foreach ($item in $Entries) { $script:observations.Enqueue($item) }
  $script:launchCount = 0
}

foreach ($reused in @($matched, $previous, $legacy)) {
  Set-FixtureObservations @($reused, $reused)
  $result = Start-BridgeDaemonWithVerifiedIdentity -ExpectedReleaseId $expected
  Assert-Fixture ($result.Origin -eq 'reused' -and $result.ReleaseId -ceq $reused.ReleaseId -and $script:launchCount -eq 0) 'never relaunch or relabel an authenticated existing daemon'
}

$absent = @{State='Absent'}
$script:failedStarts = 1
$script:restores = 0
function Restore-BridgePreviousRelease($TargetInstallDir,$ExpectedCurrent,$ExpectedPrevious,[switch]$FailedColdLaunch) {
  Assert-Fixture $FailedColdLaunch.IsPresent 'failed launch never becomes the fallback'
  Assert-Fixture ($ExpectedCurrent -ceq $expected -and $ExpectedPrevious -ceq $older) 'compare both release IDs'
  $script:restores++
  return @{ActiveReleaseId=$older}
}
Set-FixtureObservations @($absent,$absent,$absent,$absent,$absent,$previous)
$result = Start-BridgeDaemonWithVerifiedIdentity $expected $older
Assert-Fixture ($result.Origin -eq 'recovered' -and $result.ReleaseId -ceq $older -and $script:launchCount -eq 2 -and $script:restores -eq 1) 'one verified fallback'
foreach ($next in @($matched,$absent)) {
  $script:failedStarts = 2
  $script:restores = 0
  Set-FixtureObservations @($absent,$absent,$next,$absent,$absent)
  try {
    $null = Start-BridgeDaemonWithVerifiedIdentity $expected $older
    throw 'unexpected recovery'
  } catch { Assert-Fixture ($_.Exception.Message -like 'The newly launched*') 'reject unresolved startup' }
  $count = if ($next.State -eq 'Absent') { 1 } else { 0 }
  Assert-Fixture ($script:restores -eq $count -and $script:launchCount -eq (1+$count)) 'no duplicate or recursive recovery'
}
$script:failedStarts = 0
Set-FixtureObservations @($absent, $absent, $matched)
$result = Start-BridgeDaemonWithVerifiedIdentity -ExpectedReleaseId $expected
Assert-Fixture ($result.Origin -eq 'launched' -and $result.ReleaseId -ceq $expected -and $script:launchCount -eq 1) 'launch verifies prepared release'
foreach ($bad in @($previous, $legacy)) {
  Set-FixtureObservations @($absent, $absent, $bad)
  try {
    $null = Start-BridgeDaemonWithVerifiedIdentity -ExpectedReleaseId $expected
    throw 'Unexpected launch verification success'
  } catch {
    Assert-Fixture ($_.Exception.Message.StartsWith('BRIDGE_LAUNCHED_RELEASE_UNVERIFIED:')) 'distinct unverified-release error'
  }
  Assert-Fixture ($script:launchCount -eq 1) 'no duplicate launch on wrong or missing release'
}
$launcherCliEntry = Join-Path $InstallDir 'missing-launcher.mjs'
Set-FixtureObservations @($absent, $absent)
try {
  $null = Start-BridgeDaemonWithVerifiedIdentity -ExpectedReleaseId $expected
  throw 'Unexpected launch with unavailable immutable launcher'
} catch {
  Assert-Fixture ($_.Exception.Message.StartsWith('BRIDGE_IMMUTABLE_LAUNCHER_MISSING:')) 'missing launcher fails before spawning'
}
Assert-Fixture ($script:launchCount -eq 0) 'missing launcher cannot fall back to the direct CLI'
Set-FixtureObservations @($previous, $previous)
$existing = Start-BridgeDaemonWithVerifiedIdentity -ExpectedReleaseId $expected
Assert-Fixture ($existing.Origin -eq 'reused' -and $script:launchCount -eq 0) 'existing daemon reuse does not require a new launcher'

$psRunner = 'C:\fixture\powershell.exe'
$wscriptExe = 'C:\fixture\wscript.exe'
$launcherHiddenPsCmd = 'immutable startup'
$launcherDaemonArgs = 'immutable shortcut'
$directTask = [pscustomobject]@{State='Ready';Actions=@([pscustomobject]@{Execute=$psRunner;Arguments='legacy app startup'})}
$script:startupFixture = @{Task=$directTask;Shortcut=$null}
$NoPersist = $false
Set-FixtureObservations @($absent)
try {
  Assert-BridgePayloadUpdateAllowed
  throw 'Unexpected persistence success with an owned legacy task'
} catch {
  Assert-Fixture ($_.Exception.Message.StartsWith('BRIDGE_LEGACY_STARTUP_NOT_UPGRADED:')) 'legacy task blocks persistent upgrade before applying payload'
}
Assert-Fixture ($directTask.Actions[0].Arguments -ceq 'legacy app startup') 'legacy task was preserved without retargeting'
$NoPersist = $true
Set-FixtureObservations @($absent,$absent)
Assert-BridgePayloadUpdateAllowed
Assert-Fixture ($script:observations.Count -eq 0) 'no-persistence path does not require a new startup target'
$NoPersist = $false
$directTask.State = 'Disabled'
$script:startupFixture.Shortcut = [pscustomobject]@{Arguments=$launcherDaemonArgs}
Set-FixtureObservations @($absent,$absent)
Assert-BridgePayloadUpdateAllowed
$script:startupFixture = @{Task=$null;Shortcut=[pscustomobject]@{Arguments='legacy app shortcut'}}
Set-FixtureObservations @($absent)
try {
  Assert-BridgePayloadUpdateAllowed
  throw 'Unexpected persistence success with an owned legacy shortcut'
} catch {
  Assert-Fixture ($_.Exception.Message.StartsWith('BRIDGE_LEGACY_STARTUP_NOT_UPGRADED:')) 'legacy shortcut blocks persistent upgrade before applying payload'
}

$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$fixtureName = 'bridge-compat-fixture-' + [Guid]::NewGuid().ToString('N')
$fixtureRoot = [IO.Path]::GetFullPath((Join-Path $temp $fixtureName))
try {
  $releaseRoot = Join-Path $fixtureRoot 'release'
  $fixtureInstall = Join-Path $fixtureRoot 'install'
  $sourceBridge = Join-Path $releaseRoot 'bridge'
  $sourceMcp = Join-Path $releaseRoot 'native\desktop-commander'
  $null = New-Item -ItemType Directory -Path $sourceBridge,$sourceMcp,$fixtureInstall -Force
  $sourceFile = Join-Path $sourceBridge 'windows-bridge-cli.mjs'
  Set-Content -LiteralPath $sourceFile -Value 'original fixture'
  Set-Content -LiteralPath (Join-Path $sourceMcp 'windows-full-mcp.mjs') -Value 'mock fixture'
  Assert-Fixture (Publish-BridgeCompatibilityTree -TargetInstallDir $fixtureInstall -ReleaseRoot $releaseRoot -BridgeFiles 'windows-bridge-cli.mjs') 'first compatibility tree published'
  $output = Join-Path $fixtureInstall 'app\bridge\windows-bridge-cli.mjs'
  Assert-Fixture ((Get-Content -LiteralPath $output) -ceq 'original fixture') 'compatibility copy has exact fixture contents'
  Set-Content -LiteralPath $sourceFile -Value 'second fixture'
  Assert-Fixture (-not (Publish-BridgeCompatibilityTree -TargetInstallDir $fixtureInstall -ReleaseRoot $releaseRoot -BridgeFiles 'windows-bridge-cli.mjs')) 'never replace a pre-existing legacy tree'
  Assert-Fixture ((Get-Content -LiteralPath $output) -ceq 'original fixture') 'pre-existing legacy bytes remain unchanged'

  $racingInstall = Join-Path $fixtureRoot 'race-install'
  $racingLegacy = Join-Path $racingInstall 'app\bridge'
  function Copy-Item {
    [CmdletBinding()]
    param([string]$LiteralPath, [string]$Destination)
    Microsoft.PowerShell.Management\Copy-Item -LiteralPath $LiteralPath -Destination $Destination -ErrorAction Stop
    if (-not (Test-Path -LiteralPath $racingLegacy)) {
      $null = New-Item -ItemType Directory -Path $racingLegacy -Force
      Set-Content -LiteralPath (Join-Path $racingLegacy 'windows-bridge-cli.mjs') -Value 'concurrent legacy fixture'
    }
  }
  Assert-Fixture (-not (Publish-BridgeCompatibilityTree -TargetInstallDir $racingInstall -ReleaseRoot $releaseRoot -BridgeFiles 'windows-bridge-cli.mjs')) 'concurrent legacy tree wins without replacement'
  Assert-Fixture ((Get-Content -LiteralPath (Join-Path $racingLegacy 'windows-bridge-cli.mjs')) -ceq 'concurrent legacy fixture') 'atomic move did not overwrite the competing tree'
  Assert-Fixture (-not (Test-Path -LiteralPath (Join-Path $racingInstall 'app\native'))) 'atomic move did not merge a partial tree'
} finally {
  if ([IO.Path]::GetDirectoryName($fixtureRoot) -ieq $temp.TrimEnd([char]'\') -and
      [IO.Path]::GetFileName($fixtureRoot) -ceq $fixtureName -and (Test-Path -LiteralPath $fixtureRoot -PathType Container)) {
    Remove-Item -LiteralPath $fixtureRoot -Recurse -Force
  }
}
Write-Output 'BridgeReleaseReadinessFixturesPassed'
