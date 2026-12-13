$ErrorActionPreference = 'Stop'
$definitionPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts\Get-WindowsBridgeTunnelEvidence.ps1'
$fixtureFailures = [Collections.Generic.List[string]]::new()

function Assert-Fixture([bool]$Condition, [string]$Label) {
    if (-not $Condition) { $fixtureFailures.Add($Label) }
}

function Invoke-RestMethod { throw 'Offline fixture attempted an HTTP request' }
function Invoke-WebRequest { throw 'Offline fixture attempted an HTTP request' }
function Get-NetTCPConnection { throw 'Offline fixture attempted live listener discovery' }
function Get-Process { throw 'Offline fixture attempted live process discovery' }
function Get-CimInstance { throw 'Offline fixture attempted live CIM discovery' }
function Start-Process { throw 'Offline fixture attempted to start a process' }

if (-not (Test-Path -LiteralPath $definitionPath -PathType Leaf)) {
    throw "Production tunnel evidence script is missing: $definitionPath"
}
$initialOutput = @(. $definitionPath)
Assert-Fixture ($initialOutput.Count -eq 0) 'dot-sourcing exports functions without running the dispatcher'

foreach ($case in @(
    @{ Value = 'http://127.0.0.1:39140'; Host = '127.0.0.1'; Port = 39140 },
    @{ Value = 'http://127.0.0.1:80/'; Host = '127.0.0.1'; Port = 80 },
    @{ Value = 'http://[::1]:39140/'; Host = '::1'; Port = 39140 },
    @{ Value = 'http://[::1]:65535'; Host = '::1'; Port = 65535 }
)) {
    $uri = ConvertTo-TunnelLoopbackUri -Value $case.Value
    Assert-Fixture ($uri -is [uri] -and $uri.Scheme -ceq 'http' -and
        $uri.HostNameType -in @([UriHostNameType]::IPv4, [UriHostNameType]::IPv6) -and
        ([Net.IPAddress]::Parse($uri.DnsSafeHost)).Equals([Net.IPAddress]::Parse($case.Host)) -and
        $uri.Port -eq $case.Port -and
        $uri.AbsolutePath -ceq '/') "literal loopback URI accepted: $($case.Value)"
}

foreach ($value in @(
    '', 'http://127.0.0.1', 'http://[::1]/',
    'https://127.0.0.1:39140', 'http://localhost:39140', 'http://127.0.0.2:39140',
    'http://127.1:39140', 'http://2130706433:39140', 'http://0.0.0.0:39140',
    'http://[::]:39140', 'http://[0:0:0:0:0:0:0:1]:39140', 'http://[::ffff:127.0.0.1]:39140',
    'http://192.0.2.10:39140', 'http://127.0.0.1.example.test:39140',
    'http://fixture:fixture@127.0.0.1:39140', 'http://@127.0.0.1:39140',
    'http://127.0.0.1:39140?probe=1', 'http://[::1]:39140/#fragment',
    'http://127.0.0.1:39140/health', 'http://127.0.0.1:39140//', 'http://127.0.0.1:39140/./',
    'http://127.0.0.1:65536', 'http://[::1]:invalid', ' http://127.0.0.1:39140',
    ('http://127.0.0.1:39140/' + [char]10)
)) {
    $uri = ConvertTo-TunnelLoopbackUri -Value $value
    Assert-Fixture ($null -eq $uri) "nonexact or unsafe URI rejected: [$value]"
}

function New-ListenerFixture([string]$Address, [int]$Port, [int]$OwnerPid) {
    [pscustomobject]@{ LocalAddress = $Address; LocalPort = $Port; OwningProcess = $OwnerPid }
}

$v4 = [uri]'http://127.0.0.1:39140'
$v4Slash = [uri]'http://127.0.0.1:39140/'
$v4OtherPort = [uri]'http://127.0.0.1:39141'
$v6 = [uri]'http://[::1]:39140'
$ownedV4 = New-ListenerFixture '127.0.0.1' 39140 8042
$ownedV6 = New-ListenerFixture '::1' 39140 8042
$ownedOtherPort = New-ListenerFixture '127.0.0.1' 39141 8042
$otherSessionV4 = New-ListenerFixture '127.0.0.1' 39140 9042
$otherSessionV6 = New-ListenerFixture '::1' 39140 9042
$wildcardV4 = New-ListenerFixture '0.0.0.0' 39140 8042
$wildcardV6 = New-ListenerFixture '::' 39140 8042
$foreignWildcard = New-ListenerFixture '0.0.0.0' 39140 9042
$wrongV4 = New-ListenerFixture '127.0.0.2' 39140 8042
$wrongV6 = New-ListenerFixture '::ffff:127.0.0.1' 39140 8042

$duplicates = @{
    CandidateUris = @($v4, $v4Slash, $v6)
    Listeners = @($ownedV4, $ownedV4, $otherSessionV6, $wildcardV6)
    AllowedPids = @(8042)
}
$unique = @(Select-TunnelEvidenceEndpoint @duplicates)
Assert-Fixture ($unique.Count -eq 1 -and $null -ne $unique[0] -and
    $unique[0].Uri.DnsSafeHost -ceq '127.0.0.1' -and $unique[0].Uri.Port -eq 39140 -and
    $unique[0].ProcessId -eq 8042) 'duplicate URI and listener rows resolve to the exact owned IPv4 endpoint'
$uniqueV6 = Select-TunnelEvidenceEndpoint -CandidateUris @($v6) -Listeners @($ownedV6) -AllowedPids @(8042)
Assert-Fixture ($null -ne $uniqueV6 -and $uniqueV6.Address -ceq '::1' -and
    $uniqueV6.Uri.Port -eq 39140 -and $uniqueV6.ProcessId -eq 8042) 'literal IPv6 loopback resolves to the exact owned listener'

foreach ($case in @(
    @{ Candidates = @($v4); Listeners = @($otherSessionV4); Label = 'exact address owned by another session PID' },
    @{ Candidates = @($v4); Listeners = @($ownedV4, $otherSessionV4); Label = 'competing exact owners' },
    @{ Candidates = @($v4); Listeners = @($ownedV4, $foreignWildcard); Label = 'competing wildcard owner' },
    @{ Candidates = @($v6); Listeners = @($ownedV6, $otherSessionV6); Label = 'competing IPv6 owners' },
    @{ Candidates = @($v4); Listeners = @($wildcardV4, $wrongV4); Label = 'IPv4 wildcard and different loopback address' },
    @{ Candidates = @($v6); Listeners = @($wildcardV6, $wrongV6); Label = 'IPv6 wildcard and mapped address' },
    @{ Candidates = @($v4); Listeners = @($ownedV6); Label = 'IPv6 socket for an IPv4 candidate' },
    @{ Candidates = @($v4); Listeners = @($ownedOtherPort); Label = 'same address and owner but different port' },
    @{ Candidates = @($v4, $v4OtherPort); Listeners = @($ownedV4, $ownedOtherPort); Label = 'unresolved ambiguity across ports' },
    @{ Candidates = @($v4, $v6); Listeners = @($ownedV4, $ownedV6); Label = 'unresolved ambiguity across addresses' }
)) {
    $result = Select-TunnelEvidenceEndpoint -CandidateUris $case.Candidates -Listeners $case.Listeners -AllowedPids @(8042)
    Assert-Fixture ($null -eq $result) "fail closed: $($case.Label)"
}
$noOwner = Select-TunnelEvidenceEndpoint -CandidateUris @($v4) -Listeners @($ownedV4) -AllowedPids @()
Assert-Fixture ($null -eq $noOwner) 'no allowed process cannot select a listener'

function Assert-ComponentProjection($Evidence, [int]$Http) {
    Assert-Fixture ($null -ne $Evidence -and $Evidence.Http -eq $Http) "HTTP status $Http retained"
    $names = if ($Evidence -is [Collections.IDictionary]) {
        @($Evidence.Keys)
    } else {
        @($Evidence.PSObject.Properties.Name)
    }
    foreach ($name in $names) {
        Assert-Fixture ($name -in @('Http', 'State', 'Status', 'ComponentVerified')) "only evidence fields retained: $name"
    }
    $json = $Evidence | ConvertTo-Json -Depth 8 -Compress
    Assert-Fixture ($json -notmatch 'fixture_private_marker') 'raw component data is not retained'
}

$body = @{
    schema_version = 1
    component = 'mcp'
    State = 'discovered'
    Status = 'ok'
    reason_code = 'not_configured'
    Ready = $true
    Limited = $false
    PrivateDetail = 'fixture_private_marker'
    Nested = @{ endpoint = 'fixture_private_marker' }
}
$projected = ConvertTo-TunnelComponentEvidence -Http 200 -Component mcp -Body ($body | ConvertTo-Json -Depth 4 -Compress)
Assert-ComponentProjection $projected 200
Assert-Fixture ($projected.ComponentVerified -and $projected.State -ceq 'discovered' -and
    $projected.Status -ceq 'ok') 'known component, state and status retained'

foreach ($case in @(
    @{ Http = 503; Component = 'mcp'; Version = 1 },
    @{ Http = 200; Component = 'control-plane'; Version = 1 },
    @{ Http = 200; Component = 'mcp'; Version = 2 },
    @{ Http = 200; Component = 'mcp'; Version = '1' }
)) {
    $wrong = @{ schema_version = $case.Version; component = $case.Component; status = 'ok'; state = 'discovered' }
    $projected = ConvertTo-TunnelComponentEvidence -Http $case.Http -Component mcp -Body ($wrong | ConvertTo-Json -Compress)
    Assert-ComponentProjection $projected $case.Http
    Assert-Fixture (-not $projected.ComponentVerified -and -not $projected.State -and -not $projected.Status) 'wrong component, schema or HTTP status is not discovery evidence'
}

foreach ($body in @(
    @{
        State = 'fixture_private_marker'; Status = 'fixture_private_marker'
        reason_code = 'fixture_private_marker: raw provider exception / private endpoint'
    },
    @{ State = @('fixture_private_marker'); Status = @{ value = 'fixture_private_marker' } }
)) {
    $body.schema_version = 1
    $body.component = 'mcp'
    $projected = ConvertTo-TunnelComponentEvidence -Http 200 -Component mcp -Body ($body | ConvertTo-Json -Depth 4 -Compress)
    Assert-ComponentProjection $projected 200
    Assert-Fixture ($projected.ComponentVerified -and -not $projected.State -and -not $projected.Status) 'unknown state or status is not copied to output'
}
$nonJson = ConvertTo-TunnelComponentEvidence -Http 200 -Component mcp -Body '<html>fixture_private_marker</html>'
foreach ($age in @(94043.36, 35, 0, -1, '94043', $null)) {
    $sample = @{schema_version=1; component='control-plane'; status='ok'; state='polling'
        details=@{current_poll_age_seconds=$age; deadline_seconds=35; private='fixture_private_marker'}}
    $poll = ConvertTo-TunnelComponentEvidence 200 ($sample | ConvertTo-Json -Compress) 'control-plane'
    Assert-Fixture (($poll | ConvertTo-Json) -notmatch 'fixture_private_marker') 'poll details remain private'
    if ($null -eq $age -or $age -is [string] -or $age -lt 0) {
        Assert-Fixture ($null -eq $poll.PSObject.Properties['PollOverdue']) 'invalid poll age stays unknown'
    } else {
        Assert-Fixture ($poll.PollOverdue -is [bool] -and $poll.PollOverdue -eq ($age -gt 35)) 'poll deadline checked independently of ok'
    }
}
Assert-ComponentProjection $nonJson 200

$root = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
$file = Join-Path $root 'current-release.json'
$previousFile = Join-Path $root 'previous-release.json'
[void][IO.Directory]::CreateDirectory($root)
try {
    Assert-Fixture ((Get-DefaultInstallLabel '5.7.0' $root).Comparison -eq 'NotObserved') 'absent pointer'
    [IO.File]::WriteAllText($file, '{"schemaVersion":1,"capability":"immutable-release-v1","version":"5.6.0"}')
    Assert-Fixture ((Get-DefaultInstallLabel '5.7.0' $root).Comparison -eq 'LabelsDiffer') 'different labels'
    Assert-Fixture ((Get-DefaultInstallLabel '5.6.0' $root).Comparison -eq 'LabelsMatch') 'matching labels'
    Assert-Fixture ((Get-DefaultInstallLabel '' $root).Comparison -eq 'NotObserved') 'missing runtime'
    Assert-Fixture ((Get-DefaultInstallLabel '5.7.0' $root).PreviousComparison -eq 'NotObserved') 'missing previous'
    [IO.File]::WriteAllText($previousFile, '{"schemaVersion":1,"capability":"immutable-release-v1","version":"5.5.0"}')
    $labels = Get-DefaultInstallLabel '5.7.0' $root
    Assert-Fixture ($labels.RuntimeLabelLocation -eq 'Neither') 'runtime text differs from both package labels'
    $receipt = Join-Path $root 'bridge-port.json'
    $proc = [pscustomobject]@{ProcessId=123; CreationDate=[datetime]'2026-12-11T00:00:00Z'}
    [IO.File]::WriteAllText($receipt, '{"pid":123,"port":39140,"releaseId":"5.5.0-123456789abc","updatedAt":"2026-12-11T00:00:03Z"}')
    [IO.File]::WriteAllText($previousFile, '{"schemaVersion":1,"capability":"immutable-release-v1","version":"5.5.0","releaseId":"5.5.0-123456789abc"}')
    $match = Get-DefaultInstallLabel '5.7.0' $root $proc 39140
    Assert-Fixture ($match.LaunchReceiptLocation -eq 'Previous' -and $match.RuntimeLabelLocation -eq 'Neither') 'launch id independent of server label'
    Assert-Fixture (-not (Get-LaunchReceiptId $root $proc 39141)) 'wrong port'
    $proc.ProcessId = 124
    Assert-Fixture (-not (Get-LaunchReceiptId $root $proc 39140)) 'wrong pid'
    $proc.ProcessId = 123
    $proc.CreationDate = $proc.CreationDate.AddMinutes(1)
    Assert-Fixture (-not (Get-LaunchReceiptId $root $proc 39140)) 'reused pid'
    Assert-Fixture ((Get-DefaultInstallLabel '5.6.0' $root).RuntimeLabelLocation -eq 'Current') 'selected runtime label'
    Assert-Fixture ((Get-DefaultInstallLabel '5.5.0' $root).RuntimeLabelLocation -eq 'Previous') 'previous runtime label'
    Assert-Fixture ((Get-DefaultInstallLabel '' $root).RuntimeLabelLocation -eq 'NotObserved') 'unknown runtime is not drift'
    [IO.File]::Copy($previousFile, $file, $true)
    Assert-Fixture ((Get-DefaultInstallLabel '5.5.0' $root).RuntimeLabelLocation -eq 'Both') 'duplicate fallback label'
    Assert-Fixture ($labels.PreviousPointerVersion -eq '5.5.0' -and $labels.PreviousComparison -eq 'LabelsDiffer' -and $labels.PointerVersion -eq '5.6.0') 'three distinct versions'
    [IO.File]::WriteAllText($file, '{"schemaVersion":1,"capability":"immutable-release-v1","version":"fixture_private_marker"}')
    Assert-Fixture (-not (Get-DefaultInstallLabel '5.7.0' $root).PointerVersion) 'invalid version redacted'
    Assert-Fixture ((Get-DefaultInstallLabel '5.5.0' $root).PreviousComparison -eq 'LabelsMatch') 'previous independent of invalid current'
} finally {
    [IO.File]::Delete($previousFile)
    [IO.File]::Delete((Join-Path $root 'bridge-port.json'))
    [IO.File]::Delete($file)
    [IO.Directory]::Delete($root)
}

$timing = '{"schema_version":1,"component":"control-plane","status":"ok","state":"polling","snapshot_at":"2026-12-12T11:00:00Z","details":{"last_attempt":"2026-12-12T10:59:55Z","last_success":"2026-12-11T02:00:00-06:00","consecutive_failures":2,"deadline_seconds":35,"current_poll_age_seconds":5}}'
$stats = ConvertTo-TunnelComponentEvidence 200 $timing 'control-plane'
Assert-Fixture ($stats.AttemptAgeSeconds -eq 5 -and $stats.SuccessAgeSeconds -eq 97200) 'timezone independent control ages'
Assert-Fixture ($false -eq (Get-ControlPlaneReadiness 200 $stats)) 'failed retries do not prove recovery'
$future = ConvertTo-TunnelComponentEvidence 200 ($timing.Replace('2026-12-11','2026-12-13')) 'control-plane'
Assert-Fixture ($null -eq $future.SuccessAgeSeconds) 'discard future success timestamps'

$plane = [pscustomobject]@{ComponentVerified=$true;Status='ok';State='polling';PollOverdue=$true}
Assert-Fixture ($false -eq (Get-ControlPlaneReadiness 200 $plane)) 'overdue poll overrides HTTP success'
$plane.PollOverdue = $null
Assert-Fixture ($null -eq (Get-ControlPlaneReadiness 200 $plane)) 'missing timing is unknown'
$plane.PollOverdue = $false
Assert-Fixture ($true -eq (Get-ControlPlaneReadiness 200 $plane)) 'fresh poll and ready endpoint'
Assert-Fixture ($false -eq (Get-ControlPlaneReadiness 503 $plane)) 'unready HTTP overrides fresh poll'
Assert-Fixture ($null -eq (Get-ControlPlaneReadiness $null $plane)) 'no HTTP observation'

foreach ($address in '127.0.0.1','::1','::ffff:127.0.0.1') {
    Assert-Fixture (!(Test-NonLoopbackAddress $address)) 'exclude local health checks'
}
Assert-Fixture (Test-NonLoopbackAddress '192.0.2.1') 'count non-loopback TCP'

$at = [datetimeoffset]::UtcNow.AddSeconds(-5)
$worker = @{ParentProcessId=11; CreationDate=$at.AddSeconds(-2)}
$parent = @{ProcessId=11; CreationDate=$at.AddSeconds(-3)}
Assert-Fixture ((Compare-WorkerParent $worker $parent $at) -eq 'ParentMatchesOnly') 'parent match is not a receipt'
Assert-Fixture ((Compare-WorkerParent $worker $parent $at.AddSeconds(-4)) -eq 'NotObserved') 'PID reused after call'
$parent.ProcessId = 12
Assert-Fixture ((Compare-WorkerParent $worker $parent $at) -eq 'DifferentParent') 'independent tunnel'
Assert-Fixture ((Compare-WorkerParent $null $parent $at) -eq 'NotObserved') 'missing worker'

$bridge = @{ProcessId=1720; SessionId=3; CreationDate=$at.UtcDateTime.AddMinutes(-2)}
$owned = @{ProcessId=1801; ParentProcessId=1720; SessionId=3; CreationDate=$at.UtcDateTime}
$sibling = $owned + @{}
$sibling.ProcessId = 1802
$other = @{ProcessId=1803; ParentProcessId=1700; SessionId=0; CreationDate=$at.UtcDateTime}
$peer = @{ProcessId=1804; ParentProcessId=1701; SessionId=3; CreationDate=$at.UtcDateTime}
foreach ($case in @(
    @{Rows=@(); Label='NoneObserved'; Count=0},
    @{Rows=@($other); Label='OtherSessionOnly'; Count=0},
    @{Rows=@($peer); Label='SameSessionUnowned'; Count=0},
    @{Rows=@($peer,$other); Label='MixedUnowned'; Count=0},
    @{Rows=@($owned,$peer,$other); Label='OneBridgeChild'; Count=1},
    @{Rows=@($owned,$sibling); Label='MultipleBridgeChildren'; Count=2},
    @{Rows=@($owned,$owned); Label='Uncertain'; Count=0}
)) {
    $snapshot = Select-TunnelClientSnapshot -Bridge $bridge -Clients $case.Rows
    Assert-Fixture ($snapshot.Observation -ceq $case.Label -and
      $snapshot.Children.Count -eq $case.Count) "client attribution: $($case.Label)"
    if ($case.Count -eq 1) {
        Assert-Fixture ($snapshot.Children[0].ProcessId -eq $owned.ProcessId) 'one owned child excludes other sessions and unrelated processes'
    }
}
foreach ($change in @(
    @{CreationDate=$bridge.CreationDate.AddSeconds(-1)}, @{CreationDate=$null},
    @{SessionId=$null}, @{SessionId=0}, @{ProcessId=0}, @{ParentProcessId=$null}
)) {
    $bad = $owned + @{}
    foreach ($key in $change.Keys) { $bad[$key] = $change[$key] }
    $snapshot = Select-TunnelClientSnapshot -Bridge $bridge -Clients @($bad)
    Assert-Fixture ($snapshot.Observation -ceq 'Uncertain' -and !$snapshot.Children.Count) 'unproven ownership cannot select a listener'
}
$missing = Get-TunnelClientSnapshot -Bridge $bridge
Assert-Fixture ($missing.Observation -ceq 'NotObserved' -and !$missing.Children.Count) 'CIM failure is not an empty snapshot'

function Invoke-OwnerFixture([object[]]$Rows, [switch]$Paused, [switch]$Swap, [string]$Mode='openai', [object[]]$FinalRows) {
    $fixture = @{Rows=$Rows; Owner=$bridge; Child=$owned; Paused=[bool]$Paused; Mode=$Mode; Swap=[bool]$Swap
      Snapshots=0; TunnelQueries=0; Reads=[Collections.Generic.List[string]]::new()}
    function Get-ScheduledTask {}
    function Get-TunnelEvidenceProcess([int]$ProcessId) {
        if ($ProcessId -eq $fixture.Child.ProcessId) { return $fixture.Child }
        if ($ProcessId -ne $fixture.Owner.ProcessId) { throw 'Unowned process inspection' }
        if ($fixture.Swap -and $fixture.Snapshots) {
            $changed = $fixture.Owner + @{}
            $changed.SessionId = 4
            return $changed
        }
        return $fixture.Owner
    }
    function Get-NetTCPConnection($State, $LocalPort, $OwningProcess) {
        if ($LocalPort -eq 39140) { return New-ListenerFixture '127.0.0.1' 39140 $fixture.Owner.ProcessId }
        $fixture.TunnelQueries++
        if ($LocalPort -ne 41900 -and $OwningProcess -ne $fixture.Child.ProcessId) { throw 'Unowned listener inspection' }
        if ($State -eq 'Listen') { return New-ListenerFixture '127.0.0.1' 41900 $fixture.Child.ProcessId }
    }
    function Get-CimInstance($Query) {
        $fixture.Snapshots++
        Assert-Fixture ($Query -ceq "SELECT ProcessId, ParentProcessId, CreationDate, SessionId FROM Win32_Process WHERE Name='tunnel-client.exe'") 'only required process metadata'
        if ($fixture.Snapshots -gt 1 -and $null -ne $FinalRows) { return $FinalRows }
        return $fixture.Rows
    }
    function Read-TunnelEvidenceHttp($Client,[uri]$BaseUri,$Path) {
        $fixture.Reads.Add("$($BaseUri.Port)$Path")
        if ($BaseUri.Port -eq 39140) {
            return @{Http=200; Body=(@{bridge=$true;ready=$true;paused=$fixture.Paused;tunnelMode=$fixture.Mode} | ConvertTo-Json)}
        }
        if ($BaseUri.Port -ne 41900) { throw 'Unowned health request' }
        $component = $Path -replace '^/health/',''
        return @{Http=200;Body=(@{schema_version=1;component=$component;status='unknown'} | ConvertTo-Json)}
    }
    $result = Get-WindowsBridgeTunnelEvidence -Port 39140
    Assert-Fixture ($result.HostedCall -ceq 'NotTested') 'health evidence is not a client call'
    Assert-Fixture (($result | ConvertTo-Json -Depth 9) -notmatch 'ParentProcessId|CreationDate|SessionId|ProcessId|:\s*(1720|180[1-4])\b') 'omit raw process information'
    if ($Paused -or $Mode -eq 'local') {
        Assert-Fixture ($fixture.Snapshots -eq 0) 'no process snapshot when paused or local'
    }
    if ($result.Tunnel.Attribution -ne 'BridgeChildVerified' -and $null -eq $FinalRows) {
        Assert-Fixture ($fixture.TunnelQueries -eq 0 -and $fixture.Reads.Count -eq 1 -and
          $fixture.Reads[0] -eq '39140/readyz') 'only the Bridge was contacted'
    } else {
        Assert-Fixture (($fixture.Reads -join ',') -ceq '39140/readyz,41900/readyz,41900/health/control-plane,41900/health/mcp') 'only the attributed child was contacted'
    }
    return $result.Tunnel
}

Assert-Fixture ((Invoke-OwnerFixture @($other)).ClientObservation -ceq 'OtherSessionOnly') 'unowned process without health requests'
Assert-Fixture ((Invoke-OwnerFixture @($owned,$sibling)).Attribution -ceq 'MultipleOwnedClients') 'do not select among competing children'
Assert-Fixture ((Invoke-OwnerFixture @($owned) -Swap).Attribution -ceq 'ChangedDuringObservation') 'recheck the parent session'
Assert-Fixture ((Invoke-OwnerFixture @($owned) -Paused).ClientObservation -ceq 'NotObserved') 'skip paused'
Assert-Fixture ((Invoke-OwnerFixture @($owned) -Mode local).ClientObservation -ceq 'NotObserved') 'skip local'
$mixed = Invoke-OwnerFixture @($peer,$owned,$other)
Assert-Fixture ($mixed.Attribution -ceq 'BridgeChildVerified' -and $mixed.UnownedObservation -ceq 'MixedUnowned') 'retain both ownership observations'
$race = Invoke-OwnerFixture @($owned) -FinalRows @($owned,$sibling)
Assert-Fixture ($race.Attribution -ceq 'ChangedDuringObservation' -and $null -eq $race.Mcp -and
    $null -eq $race.ControlPlane -and $null -eq $race.Ready) 'discard health when another child arrives'

if ($fixtureFailures.Count -gt 0) {
    throw ("Tunnel evidence fixture failures ({0}):{1}{2}" -f $fixtureFailures.Count,
        [Environment]::NewLine, ($fixtureFailures -join [Environment]::NewLine))
}
'WindowsTunnelEvidenceFixturesPassed'
