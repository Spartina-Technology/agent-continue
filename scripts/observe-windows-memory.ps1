[CmdletBinding()]
param(
    [ValidateRange(2, 60)][int]$Samples = 4,
    [ValidateRange(1, 60)][int]$IntervalSeconds = 5,
    [ValidateCount(0, 32)][int[]]$TrackProcessId = @()
)
$ErrorActionPreference = 'Stop'

function Get-Snapshot {
    $memory = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
    $rows = @{}
    $fields = 'Name','IDProcess','ElapsedTime','WorkingSetPrivate','PrivateBytes','HandleCount'
    foreach ($p in (Get-CimInstance Win32_PerfRawData_PerfProc_Process -Property $fields)) {
        if (!$p.IDProcess -or !$p.ElapsedTime) { continue }
        # Raw ElapsedTime is the counter's start tick, not the formatted duration.
        $rows["$($p.IDProcess):$($p.ElapsedTime)"] = $p
    }
    if (!$rows.Count -or !$memory.CommitLimit) { throw 'Memory counters unavailable' }
    # Counters are sampled separately. Do not attribute the difference to a leak.
    $private = ($rows.Values | Measure-Object -Property PrivateBytes -Sum).Sum
    [pscustomobject]@{
        Rows = $rows
        System = [ordered]@{
            At = [DateTimeOffset]::Now.ToString('o')
            AvailableMiB = $memory.AvailableMBytes
            PagesInPerSecond = $memory.PagesInputPersec
            PagesOutPerSecond = $memory.PagesOutputPersec
            CommitMiB = [math]::Round($memory.CommittedBytes / 1MB)
            ObservedProcesses = $rows.Count
            ObservedPrivateMiB = [math]::Round($private / 1MB)
            PagedPoolMiB = $(if ($null -ne $memory.PoolPagedBytes) { [math]::Round($memory.PoolPagedBytes / 1MB) } else { $null })
            NonPagedPoolMiB = $(if ($null -ne $memory.PoolNonpagedBytes) { [math]::Round($memory.PoolNonpagedBytes / 1MB) } else { $null })
            LimitMiB = [math]::Round($memory.CommitLimit / 1MB)
        }
    }
}

# Sum simultaneous samples, not the individual high-water marks of different processes.
$peaks = @{}
function Update-GroupPeaks($Rows) {
    $totals = @{}
    foreach ($row in $Rows.Values) {
        $name = $row.Name -replace '#\d+$',''
        $totals[$name] = [long]$totals[$name] + [long]$row.PrivateBytes
    }
    foreach ($name in $totals.Keys) {
        $peaks[$name] = [math]::Max([long]$peaks[$name], [long]$totals[$name])
    }
}

$first = Get-Snapshot
Update-GroupPeaks $first.Rows
$initialCommit = $peaks.Clone()
$initialCount = @{}
foreach ($row in $first.Rows.Values) {
    $name = $row.Name -replace '#\d+$',''
    $initialCount[$name] = 1 + [int]$initialCount[$name]
}
$timeline = @($first.System)
$stable = $first.Rows.Clone()
$growth = @{}
foreach ($key in $stable.Keys) {
    $initial = [long]$stable[$key].PrivateBytes
    $growth[$key] = @{Last=$initial; Peak=$initial; Increases=0; Decreases=0}
}
for ($i = 1; $i -lt $Samples; $i++) {
    Start-Sleep -Seconds $IntervalSeconds
    $last = Get-Snapshot
    Update-GroupPeaks $last.Rows
    $timeline += $last.System
    foreach ($key in @($stable.Keys)) {
        if (!$last.Rows.ContainsKey($key)) {
            $stable.Remove($key)
            $growth.Remove($key)
            continue
        }
        $point = $growth[$key]
        $value = [long]$last.Rows[$key].PrivateBytes
        if ($value -gt $point.Last) { $point.Increases++ }
        if ($value -lt $point.Last) { $point.Decreases++ }
        $point.Last = $value
        $point.Peak = [math]::Max($point.Peak, $value)
    }
}
$groups = foreach ($group in ($last.Rows.Values | Group-Object { $_.Name -replace '#\d+$','' })) {
    $ws = $commit = $deltaWS = $deltaCommit = $matched = $newCommit = 0
    foreach ($p in $group.Group) {
        $ws += [long]$p.WorkingSetPrivate
        $commit += [long]$p.PrivateBytes
        $old = $stable["$($p.IDProcess):$($p.ElapsedTime)"]
        if ($old) {
            $matched++
            $deltaWS += [long]$p.WorkingSetPrivate - [long]$old.WorkingSetPrivate
            $deltaCommit += [long]$p.PrivateBytes - [long]$old.PrivateBytes
        } else { $newCommit += [long]$p.PrivateBytes }
    }
    [pscustomobject]@{
        Name = $group.Name
        InitialCount = [int]$initialCount[$group.Name]
        NetCommitDeltaMiB = [math]::Round(($commit - [long]$initialCommit[$group.Name]) / 1MB, 1)
        UnmatchedCommitMiB = [math]::Round($newCommit / 1MB, 1)
        Count = $group.Count
        Stable = $matched
        PrivateResidentMiB = [math]::Round($ws / 1MB, 1)
        PrivateCommitMiB = [math]::Round($commit / 1MB, 1)
        SampledGroupPeakMiB = [math]::Round($peaks[$group.Name] / 1MB, 1)
        BelowGroupPeakMiB = [math]::Round(($peaks[$group.Name] - $commit) / 1MB, 1)
        StableResidentDeltaMiB = $(if ($matched) { [math]::Round($deltaWS / 1MB, 1) } else { $null })
        StableCommitDeltaMiB = $(if ($matched) { [math]::Round($deltaCommit / 1MB, 1) } else { $null })
    }
}
$trends = foreach ($key in $stable.Keys) {
    $p = $last.Rows[$key]
    if ($p.IDProcess -eq $PID) { continue }
    $point = $growth[$key]
    $delta = $point.Last - [long]$stable[$key].PrivateBytes
    if ($delta -lt 1MB) { continue }
    [pscustomobject]@{
        Name = $p.Name -replace '#\d+$',''
        ProcessId = $p.IDProcess
        StartTick = [string]$p.ElapsedTime
        CommitDeltaMiB = [math]::Round($delta / 1MB, 1)
        PeakCommitMiB = [math]::Round($point.Peak / 1MB, 1)
        Increases = $point.Increases
        Decreases = $point.Decreases
    }
}
$tracked = foreach ($id in ($TrackProcessId | Sort-Object -Unique)) {
    $initialRows = @($first.Rows.Values | Where-Object IDProcess -eq $id)
    if ($initialRows.Count -ne 1) {
        [pscustomobject]@{ProcessId=$id; State='NotObservedAtStart'}
        continue
    }
    $old = $initialRows[0]
    $key = "${id}:$($old.ElapsedTime)"
    if (!$stable.ContainsKey($key)) {
        [pscustomobject]@{ProcessId=$id; State='ContinuityUnknown'; StartTick=[string]$old.ElapsedTime}
        continue
    }
    $p = $last.Rows[$key]
    [pscustomobject]@{
        ProcessId = $id
        State = 'ObservedThroughout'
        Name = $p.Name -replace '#\d+$',''
        StartTick = [string]$p.ElapsedTime
        PrivateResidentMiB = [math]::Round($p.WorkingSetPrivate / 1MB, 1)
        PrivateCommitMiB = [math]::Round($p.PrivateBytes / 1MB, 1)
        PeakCommitMiB = [math]::Round($growth[$key].Peak / 1MB, 1)
        CommitDeltaMiB = [math]::Round(([long]$p.PrivateBytes - [long]$old.PrivateBytes) / 1MB, 1)
        Handles = $p.HandleCount
        HandleDelta = [long]$p.HandleCount - [long]$old.HandleCount
    }
}
[ordered]@{
    TrackedProcesses = @($tracked)
    System = $timeline
    TopProcessGrowth = @($trends | Sort-Object CommitDeltaMiB -Descending | Select-Object -First 10)
    TopResident = @($groups | Sort-Object PrivateResidentMiB -Descending | Select-Object -First 10)
    TopNetGrowth = @($groups | Where-Object { $_.NetCommitDeltaMiB -gt 0 } |
        Sort-Object NetCommitDeltaMiB -Descending | Select-Object -First 5)
    TopGrowth = @($groups | Where-Object { $_.StableCommitDeltaMiB -gt 0 } |
        Sort-Object StableCommitDeltaMiB -Descending | Select-Object -First 5)
} | ConvertTo-Json -Depth 4 -Compress
