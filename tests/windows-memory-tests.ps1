$ErrorActionPreference = 'Stop'
$script:sample = 0
function Start-Sleep { param($Seconds) }
function Get-CimInstance {
    param($ClassName, $Property)
    if ($ClassName -eq 'Win32_PerfFormattedData_PerfOS_Memory') {
        $script:sample++
        return [pscustomobject]@{CommitLimit=8GB;CommittedBytes=4GB;AvailableMBytes=1000}
    }
    if ($ClassName -ne 'Win32_PerfRawData_PerfProc_Process') { throw 'unexpected counter' }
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
if ($rows.Count -ne 4 -or $rows[0].CommitDeltaMiB -ne -2 -or $rows[0].HandleDelta -ne -2 -or
    $rows[0].PeakCommitMiB -ne 5 -or $rows[0].State -ne 'ObservedThroughout') { throw 'stable delta' }
foreach ($row in $rows[1..2]) {
    if ($row.State -ne 'ContinuityUnknown' -or $null -ne $row.CommitDeltaMiB) { throw 'false continuity' }
}
if ($rows[3].State -ne 'NotObservedAtStart') { throw 'missing baseline' }
'Memory fixtures passed'
