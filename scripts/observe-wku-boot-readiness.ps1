[CmdletBinding()]
param([string]$McpAuditPath = '')

$ErrorActionPreference = 'Stop'

function Get-LatestReconcileReceipt {
    $root = Join-Path $env:ProgramFiles 'WKU-EasyConnect-Routing'
    foreach ($name in @('reconcile.jsonl', 'reconcile.previous.jsonl')) {
        $path = Join-Path $root $name
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
        try {
            $lines = @(Get-Content -LiteralPath $path -Tail 32 -ErrorAction Stop)
            for ($i = $lines.Count - 1; $i -ge 0; $i--) {
                if (-not $lines[$i]) { continue }
                try {
                    $row = $lines[$i] | ConvertFrom-Json -ErrorAction Stop
                    if ($row.Apply -is [bool] -and $row.Apply -and $row.Result.State) {
                        return [pscustomobject]@{
                            Source = $name
                            StartedAt = $row.StartedAt
                            At = $row.At
                            State = $row.Result.State
                            InitialPlan = $row.Result.InitialPlan
                            Added = @($row.Result.Added).Count
                            Removed = @($row.Result.Removed).Count
                            CampusDnsVerified = ($row.Result.CampusDnsVerified -is [bool] -and $row.Result.CampusDnsVerified)
                            RolledBack = if ($row.Result.RolledBack -is [bool]) { $row.Result.RolledBack } else { $null }
                        }
                    }
                } catch { }
            }
        } catch { }
    }
    return $null
}

function Read-TailLinesShared([string]$Path, [int]$MaxBytes = 65536) {
    $stream = [IO.FileStream]::new($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    try {
        $truncated = $stream.Length -gt $MaxBytes
        if ($truncated) { [void]$stream.Seek(-$MaxBytes, [IO.SeekOrigin]::End) }
        $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8, $true)
        try {
            $raw = $reader.ReadToEnd()
            if ($truncated) {
                $newline = $raw.IndexOf("`n")
                if ($newline -ge 0) { $raw = $raw.Substring($newline + 1) }
            }
            $raw -split "\r?\n"
        } finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
}

function Read-VendorLogTimestamp([string]$Line) {
    if ($Line -notmatch '^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,7})?)\]') { return $null }
    $format = if ($matches[1].Contains('.')) { 'yyyy-MM-dd HH:mm:ss.FFFFFFF' } else { 'yyyy-MM-dd HH:mm:ss' }
    return [DateTimeOffset]::ParseExact($matches[1], $format,
        [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeLocal)
}

function Get-EasyConnectLoginObservation {
    $unknown = [pscustomobject]@{ State = 'Unknown'; ObservedAt = $null; AutoLoginObservedAt = $null }
    $vendorLog = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Sangfor\SSL\Log\EasyConnect.exe.log'
    try {
        if (!(Test-Path -LiteralPath $vendorLog -PathType Leaf)) { return $unknown }
        $lines = @(Read-TailLinesShared $vendorLog 262144)
        $state = $null
        $observedAt = $null
        $autoLoginAt = $null
        for ($i = $lines.Count - 1; $i -ge 0; $i--) {
            if ($null -eq $state) {
                if ($lines[$i] -match 'current login state:\s*online') { $state = 'Online' }
                elseif ($lines[$i] -match 'User not login\. Reason:\s*By User Action') { $state = 'LoginRequired' }
                elseif ($lines[$i] -match '\bautoConnect\b') { $state = 'Starting' }
                if ($null -ne $state) {
                    $parsed = Read-VendorLogTimestamp $lines[$i]
                    if ($null -eq $parsed) { return $unknown }
                    $observedAt = $parsed.ToString('o')
                }
            }
            if ($null -eq $autoLoginAt -and $lines[$i] -match '\[local:connect\]\s*auto login') {
                $parsed = Read-VendorLogTimestamp $lines[$i]
                if ($null -eq $parsed) { return $unknown }
                $autoLoginAt = $parsed.ToString('o')
            }
            if ($null -ne $state -and $null -ne $autoLoginAt) { break }
        }
        if ($null -eq $state) { return $unknown }
        return [pscustomobject]@{ State = $state; ObservedAt = $observedAt; AutoLoginObservedAt = $autoLoginAt }
    } catch { return $unknown }
}

function Get-StartupRepairReceipt {
    $path = Join-Path (Join-Path $env:LOCALAPPDATA 'AgentContinue') 'official-runtime-operation.json'
    try {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
        $item = Get-Item -LiteralPath $path
        if ($item.Length -gt 1024) { return $null }
        $row = (Get-Content -LiteralPath $path -Raw -ErrorAction Stop) | ConvertFrom-Json -ErrorAction Stop
        $keys = @($row.PSObject.Properties.Name)
        if ($keys.Count -ne 5) { return $null }
        foreach ($name in @('format', 'version', 'id', 'action', 'status')) {
            if ($keys -notcontains $name) { return $null }
        }
        if ($row.format -ne 'agent-continue-official-operation' -or $row.version -ne 1) { return $null }
        return [pscustomobject]@{
            Id = $row.id
            Action = $row.action
            Status = $row.status
            LastWriteTime = $item.LastWriteTime.ToString('o')
        }
    } catch { return $null }
}

$os = Get-CimInstance Win32_OperatingSystem -Property LastBootUpTime, LocalDateTime
$physical = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object {
    $_.InterfaceDescription -match 'Wi-Fi|Wireless|Ethernet' -and $_.Status -eq 'Up'
} | Select-Object Name, InterfaceDescription, Status, ifIndex, LinkSpeed)
$vpn = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object {
    $_.InterfaceDescription -match 'Sangfor SSL VPN.*VNIC'
} | Select-Object Name, InterfaceDescription, Status, ifIndex, LinkSpeed)
$physicalIp = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {
    $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and
    $_.InterfaceIndex -in @($physical | ForEach-Object ifIndex)
} | Select-Object InterfaceIndex, IPAddress, PrefixLength)
$vpnIp = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {
    $_.InterfaceIndex -in @($vpn | ForEach-Object ifIndex)
} | Select-Object InterfaceIndex, IPAddress, PrefixLength)
$gateways = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.InterfaceAlias -in @($physical | ForEach-Object Name) } |
    Select-Object InterfaceAlias, NextHop, RouteMetric)
$client = @(Get-CimInstance Win32_Process -Filter "Name='EasyConnect.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
    $parent = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $_.ParentProcessId) -ErrorAction SilentlyContinue
    [pscustomobject]@{
        ProcessId = $_.ProcessId
        ParentProcessId = $_.ParentProcessId
        ParentName = $parent.Name
        CreationDate = $_.CreationDate
        ExecutablePath = $_.ExecutablePath
    }
})
$tunnelClients = @(Get-CimInstance Win32_Process -Filter "Name='tunnel-client.exe'" -ErrorAction SilentlyContinue -Property Name,ProcessId,ParentProcessId,ExecutablePath,CreationDate |
    Select-Object Name, ProcessId, ParentProcessId, ExecutablePath, @{Name='CreationDate';Expression={
    if ($_.CreationDate -is [datetime]) { $_.CreationDate.ToUniversalTime().ToString('o') }
}})
$healthFile = Join-Path $env:USERPROFILE '.local\state\tunnel-client\health\private-research.url'
$auditFile = if ($McpAuditPath) { $McpAuditPath } else { $env:AGENT_CONTINUE_MCP_AUDIT_PATH }
function Get-HealthOwner($file, $clients) {
    try {
        if ($file.Length -gt 128 -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
        $url = (Get-Content -LiteralPath $file.FullName -Raw -ErrorAction Stop).Trim()
        if ($url -cnotmatch '^http://127\.0\.0\.1:([1-9][0-9]{0,4})(?:/healthz?|/)?$') { return }
        $port = [int]$Matches[1]
        if ($port -gt 65535) { return }
        $listeners = @(Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -State Listen -ErrorAction Stop)
        if ($listeners.Count -ne 1) { return }
        $owner = $listeners[0].OwningProcess
        $matchesById = @($clients | Where-Object { $_.ProcessId -eq $owner })
        if ($matchesById.Count -ne 1) { return }
        $live = Get-CimInstance Win32_Process -Filter "ProcessId=$owner" -Property Name,CreationDate -ErrorAction Stop
        if ($live.Name -ne 'tunnel-client.exe' -or
            $live.CreationDate.ToUniversalTime().ToString('o') -ne $matchesById[0].CreationDate -or
            $live.CreationDate.ToUniversalTime() -gt $file.LastWriteTimeUtc) { return }
        $current = Get-Item -LiteralPath $file.FullName -ErrorAction Stop
        if ($current.LastWriteTimeUtc -eq $file.LastWriteTimeUtc -and $current.Length -eq $file.Length) { return $owner }
    } catch { return }
}
$healthInfo = if (Test-Path -LiteralPath $healthFile -PathType Leaf) {
    $file = Get-Item -LiteralPath $healthFile
    $ownerId = Get-HealthOwner $file $tunnelClients
    $file | Select-Object FullName, Length, @{Name='LastWriteTime';Expression={$_.LastWriteTime.ToString('o')}},
        @{Name='ListenerProcessId';Expression={$ownerId}}
} else { $null }
$auditInfo = if ($auditFile -and (Test-Path -LiteralPath $auditFile -PathType Leaf)) {
    Get-Item -LiteralPath $auditFile | Select-Object FullName, Length, @{Name='LastWriteTime';Expression={$_.LastWriteTime.ToString('o')}}
} else { $null }
$tasks = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object {
    $_.TaskName -in @('WKU-EasyConnect-Route-Reconcile', 'WKU-EasyConnect-Transport-Observation',
        'WKU-EasyConnect-User-Tray', 'WKU-Kean-VPN-Tray', 'Private Research MCP Admin',
        'Private Research MCP Login Resume', 'AgentContinue Official Runtime',
        'AgentContinue Bridge Daemon', 'WKU-EasyConnect-Private-LLM-Relay')
} | ForEach-Object {
    $task = $_
    $runInfo = $null
    try { $runInfo = Get-ScheduledTaskInfo -InputObject $task -ErrorAction Stop } catch { }
    [pscustomobject]@{
        TaskName = $task.TaskName
        State = [string]$task.State
        LastRunTime = if ($runInfo.LastRunTime -is [datetime]) { $runInfo.LastRunTime.ToUniversalTime().ToString('o') } else { $null }
        LastTaskResult = $runInfo.LastTaskResult
    }
})
$networkEvents = @(Get-WinEvent -FilterHashtable @{
    LogName = 'Microsoft-Windows-NetworkProfile/Operational'
    StartTime = $os.LastBootUpTime
} -ErrorAction SilentlyContinue | Where-Object { $_.Id -in @(10000, 10001) } |
    Select-Object -First 12 TimeCreated, Id, LevelDisplayName, Message)
$receipt = Get-LatestReconcileReceipt
$startupRepair = Get-StartupRepairReceipt
$easyConnectLogin = Get-EasyConnectLoginObservation
$autoLoginObservedAt = $easyConnectLogin.AutoLoginObservedAt
if ($autoLoginObservedAt) {
    $bootAt = [DateTimeOffset]::Parse($os.LastBootUpTime.ToString('o'))
    if ([DateTimeOffset]::Parse($autoLoginObservedAt) -le $bootAt) { $autoLoginObservedAt = $null }
}

[pscustomobject]@{
    Format = 'agent-continue-wku-boot-readiness'
    Version = 5
    ObservedAt = [DateTimeOffset]::Now.ToString('o')
    LastBootUpTime = $os.LastBootUpTime.ToString('o')
    PhysicalAdaptersUp = $physical
    PhysicalIPv4 = $physicalIp
    PhysicalDefaultGateways = $gateways
    EasyConnectAdapters = $vpn
    EasyConnectIPv4 = $vpnIp
    EasyConnectProcesses = $client
    EasyConnectLoginState = $easyConnectLogin.State
    EasyConnectLoginObservedAt = $easyConnectLogin.ObservedAt
    EasyConnectAutoLoginObservedAt = $autoLoginObservedAt
    TunnelClientProcesses = $tunnelClients
    TunnelHealthFile = $healthInfo
    McpAuditFile = $auditInfo
    StartupRepairReceipt = $startupRepair
    ScheduledTasks = $tasks
    NetworkProfileEvents = $networkEvents
    LatestReconcileReceipt = $receipt
    ActionsTaken = @()
} | ConvertTo-Json -Depth 8 -Compress
