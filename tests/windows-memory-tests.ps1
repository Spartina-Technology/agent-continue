$ErrorActionPreference = 'Stop'
$script:sample = 0
function Start-Sleep { param($Seconds) }
function Get-CimInstance {
    param($ClassName, $Property)
    if ($ClassName -eq 'Win32_PerfFormattedData_PerfOS_Memory') {
        $script:sample++
        if ($script:sample -eq 2) { return [pscustomobject]@{CommitLimit=8GB;CommittedBytes=4GB;AvailableMBytes=1000} }
        return [pscustomobject]@{CommitLimit=8GB;CommittedBytes=4GB;AvailableMBytes=1000;PoolPagedBytes=42MB;PoolNonpagedBytes=17MB}
    }
    if ($ClassName -ne 'Win32_PerfRawData_PerfProc_Process') { throw 'unexpected counter' }
    if ($script:sample -eq 3) {
        [pscustomobject]@{IDProcess=17; ElapsedTime=300; Name='fresh'; PrivateBytes=2MB; WorkingSetPrivate=1MB}
    }
    foreach ($id in 11,12,13) {
        if ($id -eq 13 -and $script:sample -eq 2) { continue }
        $tick = if ($id -eq 12 -and $script:sample -gt 1) { 200 } else { 100 }
        [pscustomobject]@{IDProcess=$id; ElapsedTime=$tick; Name='node#1'
            PrivateBytes=(6-$script:sample)*1MB; WorkingSetPrivate=1MB; HandleCount=10-$script:sample}
    }
}
$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts/observe-windows-memory.ps1'
$result = & $scriptPath -Samples 3 -TrackProcessId 11,12,13,14,11 | ConvertFrom-Json
$rows = $result.TrackedProcesses
$group = $result.TopResident[0]
if ($group.InitialCount -ne 3 -or $group.NetCommitDeltaMiB -ne -6 -or
    $group.StableCommitDeltaMiB -ne -2) { throw 'group net and stable growth conflated' }
if ($result.TopNetGrowth.Count -ne 1 -or $result.TopNetGrowth[0].InitialCount -ne 0 -or
    $result.TopNetGrowth[0].NetCommitDeltaMiB -ne 2 -or $result.TopGrowth.Count -ne 0) {
    throw 'new group must affect net growth only'
}
if ($group.SampledGroupPeakMiB -ne 15 -or $group.BelowGroupPeakMiB -ne 6 -or
    $group.PrivateCommitMiB -ne 9) { throw 'group peak must include unmatched processes' }
if ($result.System[0].ObservedPrivateMiB -ne 15 -or $result.System[1].ObservedPrivateMiB -ne 8 -or
    $result.System[1].ObservedProcesses -ne 2 -or $result.System[0].PagedPoolMiB -ne 42 -or
    $result.System[0].NonPagedPoolMiB -ne 17 -or $null -ne $result.System[1].NonPagedPoolMiB) { throw 'system counters' }
if ($rows.Count -ne 4 -or $rows[0].CommitDeltaMiB -ne -2 -or $rows[0].HandleDelta -ne -2 -or
    $rows[0].PeakCommitMiB -ne 5 -or $rows[0].State -ne 'ObservedThroughout') { throw 'stable delta' }
foreach ($row in $rows[1..2]) {
    if ($row.State -ne 'ContinuityUnknown' -or $null -ne $row.CommitDeltaMiB) { throw 'false continuity' }
}
if ($rows[3].State -ne 'NotObservedAtStart') { throw 'missing baseline' }
'Memory fixtures passed'
