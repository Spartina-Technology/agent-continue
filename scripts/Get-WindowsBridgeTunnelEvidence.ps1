[CmdletBinding()]
param(
  [ValidateRange(39140, 39150)][int]$BridgePort = 39140,
  [switch]$CompareDefaultInstall,
  [ValidateRange(0,2147483647)][int]$ReportedWorkerPid = 0,
  [datetimeoffset]$CallObservedAt = [datetimeoffset]::MinValue
)

function ConvertTo-TunnelLoopbackUri([string]$Value) {
  if ($Value -cnotmatch '\Ahttp://(127\.0\.0\.1|\[::1\]):[0-9]{1,5}/?\z') { return $null }
  $uri = $null
  if (![Uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$uri) -or $uri.Port -lt 1) { return $null }
  return $uri
}

function Get-TunnelListenerOwner([string]$Address, [int]$Port, [object[]]$Listeners) {
  $exact = @($Listeners | Where-Object { $_.LocalPort -eq $Port -and $_.LocalAddress -ceq $Address })
  if ($exact.Count -eq 0) { return $null }
  $owners = @($Listeners | Where-Object {
    $_.LocalPort -eq $Port -and $_.LocalAddress -cin @($Address, '::', '0.0.0.0')
  } | Select-Object -ExpandProperty OwningProcess -Unique)
  if ($owners.Count -ne 1 -or [int]$owners[0] -le 0) { return $null }
  return [int]$owners[0]
}

function Select-TunnelEvidenceEndpoint {
  param([object[]]$CandidateUris, [object[]]$Listeners, [int[]]$AllowedPids)
  $owned = @{}
  foreach ($uri in $CandidateUris) {
    if ($uri -isnot [Uri]) { continue }
    $safe = ConvertTo-TunnelLoopbackUri $uri.OriginalString
    if (-not $safe) { continue }
    $address = [Net.IPAddress]::Parse($safe.DnsSafeHost).ToString()
    $owner = Get-TunnelListenerOwner $address $safe.Port $Listeners
    if ($null -ne $owner -and $owner -in $AllowedPids) {
      $owned["$address/$($safe.Port)/$owner"] = [pscustomobject]@{
        Uri = $safe; ProcessId = $owner; Address = $address
      }
    }
  }
  if ($owned.Count -eq 1) { return @($owned.Values)[0] }
  return $null
}

function Test-NonLoopbackAddress([ipaddress]$Address) {
  if ($Address.IsIPv4MappedToIPv6) { $Address = $Address.MapToIPv4() }
  return ![Net.IPAddress]::IsLoopback($Address)
}

function Get-ControlTimestamp($Value) {
  if ($Value -is [datetime] -and $Value.Kind -ne [DateTimeKind]::Unspecified) {
    return [DateTimeOffset]$Value
  }
  if ($Value -isnot [string] -or $Value -cnotmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,7})?(Z|[+-]\d{2}:\d{2})$') { return }
  $parsed = [DateTimeOffset]::MinValue
  if ([DateTimeOffset]::TryParse($Value, [Globalization.CultureInfo]::InvariantCulture,
      [Globalization.DateTimeStyles]::None, [ref]$parsed)) { return $parsed }
}

function Get-ControlPlaneReadiness($Http, $Control) {
  if ($Control.ConsecutiveFailures -gt 0) { return $false }
  if ($Control.PollOverdue -eq $true -or ($null -ne $Http -and $Http -ne 200) -or
      $Control.State -cin @('paused','disabled','failed','backoff') -or
      $Control.Status -cin @('degraded','disabled')) { return $false }
  if ($Http -eq 200 -and $Control.ComponentVerified -eq $true -and
      $Control.Status -ceq 'ok' -and $Control.State -ceq 'polling' -and
      $Control.PollOverdue -is [bool]) { return $true }
  return $null
}

function ConvertTo-TunnelComponentEvidence($Http, [string]$Body, [string]$Component) {
  $out = [ordered]@{ Http = $Http }
  if ($Http -ne 200 -or $Body.Length -gt 65536 -or -not $Body.TrimStart().StartsWith('{')) {
    return [pscustomobject]$out
  }
  try { $data = ConvertFrom-Json -InputObject $Body -ErrorAction Stop } catch { return [pscustomobject]$out }
  if (($data.schema_version -isnot [int] -and $data.schema_version -isnot [long]) -or
      $data.schema_version -ne 1 -or $data.component -isnot [string] -or $data.component -cne $Component) {
    return [pscustomobject]$out
  }
  $out.ComponentVerified = $true
  if ($data.status -is [string] -and $data.status -cin @('ok', 'degraded', 'unknown', 'disabled')) {
    $out.Status = $data.status
  }
  $states = if ($Component -ceq 'mcp') {
    @('not_observed', 'not_applicable', 'initialized', 'server_discovered', 'discovered', 'failed', 'disabled')
  } else { @('polling', 'idle', 'backoff', 'waiting', 'paused', 'disabled', 'failed') }
  if ($data.state -is [string] -and $data.state -cin $states) {
    $out.State = $data.state
  }
  # A wedged long poll can keep reporting ok with zero completed failures.
  if ($Component -ceq 'control-plane' -and $out.State -ceq 'polling' -and
      $data.details -is [pscustomobject]) {
    $age = $data.details.current_poll_age_seconds
    $failures = $data.details.consecutive_failures
    if (($failures -is [int] -or $failures -is [long]) -and $failures -ge 0) {
      $out.ConsecutiveFailures = $failures
    }
    $snapshot = Get-ControlTimestamp $data.snapshot_at
    if ($snapshot) {
      foreach ($field in 'last_attempt','last_success') {
        $stamp = Get-ControlTimestamp $data.details.$field
        if ($stamp -and $stamp -le $snapshot) {
          $label = if ($field -eq 'last_attempt') { 'AttemptAgeSeconds' } else { 'SuccessAgeSeconds' }
          $out[$label] = [math]::Round(($snapshot - $stamp).TotalSeconds, 1)
        }
      }
    }
    $deadline = $data.details.deadline_seconds
    if (($age -is [int] -or $age -is [long] -or $age -is [double] -or $age -is [decimal]) -and
        ($deadline -is [int] -or $deadline -is [long] -or $deadline -is [double] -or $deadline -is [decimal]) -and
        $age -ge 0 -and [double]$age -le [double]::MaxValue -and
        $deadline -gt 0 -and [double]$deadline -le [double]::MaxValue) {
      $out.PollAgeSeconds = $age
      $out.DeadlineSeconds = $deadline
      $out.PollOverdue = $age -gt $deadline
    }
  }
  return [pscustomobject]$out
}

function Read-TunnelEvidenceHttp($Client, [Uri]$BaseUri, [string]$Path) {
  try {
    $reply = $Client.GetAsync([Uri]::new($BaseUri, $Path)).GetAwaiter().GetResult()
    try {
      return [pscustomobject]@{ Http = [int]$reply.StatusCode; Body = $reply.Content.ReadAsStringAsync().GetAwaiter().GetResult() }
    } finally { $reply.Dispose() }
  } catch { return [pscustomobject]@{ Http = $null; Body = '' } }
}

function Get-TunnelEvidenceProcess([int]$ProcessId) {
  $query = 'SELECT ProcessId, ParentProcessId, CreationDate, SessionId FROM Win32_Process WHERE ProcessId={0}' -f $ProcessId
  Get-CimInstance -Query $query -ErrorAction SilentlyContinue
}

# A desktop session is not an account. Only a direct child from the same
# session can supply a health endpoint; other rows only explain missing evidence.
function Select-TunnelClientSnapshot($Bridge, [object[]]$Clients) {
  $unknown = @{ Observation = 'Uncertain'; UnownedObservation = 'Uncertain'; Children = @() }
  if ($null -eq $Clients -or $null -eq $Bridge.SessionId -or $Bridge.ProcessId -le 0 -or
      $Bridge.CreationDate -isnot [datetime]) { return $unknown }
  $same = $other = $false
  $seen = @{}
  $children = [Collections.Generic.List[object]]::new()
  foreach ($item in $Clients) {
    if ($item.ProcessId -le 0 -or $item.ProcessId -eq $Bridge.ProcessId -or
        $null -eq $item.ParentProcessId -or $null -eq $item.SessionId -or
        $seen.ContainsKey($item.ProcessId)) { return $unknown }
    $seen[$item.ProcessId] = $true
    if ($item.ParentProcessId -eq $Bridge.ProcessId) {
      if ($item.SessionId -ne $Bridge.SessionId -or $item.CreationDate -isnot [datetime] -or
          $item.CreationDate -lt $Bridge.CreationDate) { return $unknown }
      $children.Add($item)
    } elseif ($item.SessionId -eq $Bridge.SessionId) { $same = $true }
    else { $other = $true }
  }
  $unowned = if ($same -and $other) { 'MixedUnowned' }
    elseif ($same) { 'SameSessionUnowned' }
    elseif ($other) { 'OtherSessionOnly' }
    else { 'NoneObserved' }
  $label = if ($children.Count -gt 1) { 'MultipleBridgeChildren' }
    elseif ($children.Count -eq 1) { 'OneBridgeChild' }
    else { $unowned }
  return @{ Observation = $label; UnownedObservation = $unowned; Children = $children.ToArray() }
}

function Get-TunnelClientSnapshot($Bridge) {
  $query = "SELECT ProcessId, ParentProcessId, CreationDate, SessionId FROM Win32_Process WHERE Name='tunnel-client.exe'"
  try { $clients = @(Get-CimInstance -Query $query -ErrorAction Stop) }
  catch { return @{ Observation = 'NotObserved'; UnownedObservation = 'NotObserved'; Children = @() } }
  return Select-TunnelClientSnapshot -Bridge $Bridge -Clients $clients
}

function Test-TunnelListenerOwner($Endpoint, $Original) {
  if (-not $Original -or -not $Original.CreationDate) { return $false }
  $now = Get-TunnelEvidenceProcess $Endpoint.ProcessId
  if (-not $now -or $now.CreationDate -ne $Original.CreationDate -or
      $now.ParentProcessId -ne $Original.ParentProcessId -or $now.SessionId -ne $Original.SessionId) { return $false }
  $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $Endpoint.Uri.Port -ErrorAction SilentlyContinue)
  return (Get-TunnelListenerOwner $Endpoint.Address $Endpoint.Uri.Port $listeners) -eq $Endpoint.ProcessId
}

function Get-LaunchReceiptId($Root, $ProcessInfo, $Port) {
  if (!$ProcessInfo.CreationDate) { return }
  try {
    $dir = Get-Item -LiteralPath $Root -Force -ErrorAction Stop
    if (!$dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
    $file = Get-Item -LiteralPath (Join-Path $Root 'bridge-port.json') -Force -ErrorAction Stop
    if ($file -isnot [IO.FileInfo] -or $file.Length -gt 16384 -or
        ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
    $row = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($file.FullName)) -ErrorAction Stop
    if ($row -isnot [pscustomobject] -or ($row.pid -isnot [long] -and $row.pid -isnot [int]) -or
        ($row.port -isnot [long] -and $row.port -isnot [int]) -or
        $row.pid -ne $ProcessInfo.ProcessId -or $row.port -ne $Port -or
        $row.releaseId -isnot [string] -or $row.releaseId -cnotmatch '\A\d{1,6}\.\d{1,6}\.\d{1,6}-[a-f0-9]{12}\z') { return }
    $age = ([datetimeoffset]$row.updatedAt - [datetimeoffset]$ProcessInfo.CreationDate).TotalSeconds
    if ($age -ge 0 -and $age -le 120) { return $row.releaseId }
  } catch { return }
}

function Get-DefaultInstallLabel([string]$RuntimeVersion, [string]$Root, $ProcessInfo, $Port) {
  $id = Get-LaunchReceiptId $Root $ProcessInfo $Port
  $current = Get-ReleaseLabel $RuntimeVersion $Root -LaunchId $id
  $previous = Get-ReleaseLabel $RuntimeVersion $Root -Previous -LaunchId $id
  $current.LaunchReceiptLocation = if ($current.IdMatch -and $previous.IdMatch) { 'Both' }
    elseif ($current.IdMatch) { 'Current' }
    elseif ($previous.IdMatch) { 'Previous' }
    elseif ($null -ne $current.IdMatch -and $null -ne $previous.IdMatch) { 'Neither' }
    else { 'NotObserved' }
  $current.Remove('IdMatch')
  $current.PreviousPointerVersion = $previous.PointerVersion
  $current.PreviousComparison = $previous.Comparison
  # Version labels alone cannot establish build identity or safe restart.
  $current.RuntimeLabelLocation = if ($current.Comparison -eq 'LabelsMatch') {
    if ($previous.Comparison -eq 'LabelsMatch') { 'Both' } else { 'Current' }
  } elseif ($previous.Comparison -eq 'LabelsMatch') {
    'Previous'
  } elseif ($current.Comparison -eq 'LabelsDiffer' -and $previous.Comparison -eq 'LabelsDiffer') {
    'Neither'
  } else { 'NotObserved' }
  return $current
}

function Get-ReleaseLabel([string]$RuntimeVersion, [string]$Root, [switch]$Previous, [string]$LaunchId) {
  # A pointer is metadata, not proof of which code owns the listening socket.
  $label = [ordered]@{ PointerVersion = $null; Comparison = 'NotObserved'; IdMatch = $null }
  try {
    $dir = Get-Item -LiteralPath $Root -Force -ErrorAction Stop
    if (!$dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $label }
    $name = if ($Previous) { 'previous-release.json' } else { 'current-release.json' }
    $file = Get-Item -LiteralPath (Join-Path $Root $name) -Force -ErrorAction Stop
    if ($file -isnot [IO.FileInfo] -or $file.Length -gt 16384 -or
        ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $label }
    $pointer = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($file.FullName)) -ErrorAction Stop
    if ($pointer.schemaVersion -ne 1 -or $pointer.capability -cne 'immutable-release-v1' -or
        $pointer.version -isnot [string] -or $pointer.version -cnotmatch '\A[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}\z') { return $label }
    $label.PointerVersion = $pointer.version
    if ($LaunchId -and $pointer.releaseId -is [string] -and
        $pointer.releaseId -cmatch ('\A' + [regex]::Escape($pointer.version) + '-[a-f0-9]{12}\z')) {
      $label.IdMatch = $LaunchId -ceq $pointer.releaseId
    }
    if ($RuntimeVersion) {
      $label.Comparison = if ($RuntimeVersion -ceq $pointer.version) { 'LabelsMatch' } else { 'LabelsDiffer' }
    }
  } catch { return $label }
  return $label
}

function Compare-WorkerParent($Worker, $Tunnel, [datetimeoffset]$At) {
  if (!$Worker -or !$Tunnel -or !$Worker.CreationDate -or !$Tunnel.CreationDate -or
      !$Worker.ParentProcessId -or !$Tunnel.ProcessId -or $At -gt [datetimeoffset]::UtcNow -or
      [datetimeoffset]$Worker.CreationDate -gt $At -or [datetimeoffset]$Tunnel.CreationDate -gt $At) {
    return 'NotObserved'
  }
  if ($Worker.ParentProcessId -ne $Tunnel.ProcessId) { return 'DifferentParent' }
  if ($Worker.CreationDate -lt $Tunnel.CreationDate) { return 'NotObserved' }
  return 'ParentMatchesOnly'
}

function Get-WindowsBridgeTunnelEvidence([int]$Port, [switch]$CompareInstall, [int]$WorkerPid = 0,
    [datetimeoffset]$ObservedCall = [datetimeoffset]::MinValue) {
  $result = [ordered]@{
    ObservedAt = [DateTimeOffset]::UtcNow.ToString('o')
    Bridge = [ordered]@{ Port = $Port; Ready = $false; Mode = $null; Version = $null }
    Startup = [ordered]@{ TaskObserved = $false; LogonTriggerConfigured = $false; RecoveryNotTested = $true }
    Tunnel = [ordered]@{ Attribution = 'NotObserved'; ClientObservation = 'NotObserved'
      UnownedObservation = 'NotObserved'
      OwnedClientCount = 0; Ready = $null; ControlPlane = $null; Mcp = $null }
    HostedCall = 'NotTested'
  }
  $task = Get-ScheduledTask -TaskPath '\' -TaskName 'AgentContinue Bridge Daemon' -ErrorAction SilentlyContinue
  if ($task) {
    $result.Startup.TaskObserved = $true
    $result.Startup.LogonTriggerConfigured = $task.State -ne 'Disabled' -and
      [bool]($task.Triggers | Where-Object { $_.Enabled -and $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' })
  }
  $bridgeSockets = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
  $bridgeProcessId = Get-TunnelListenerOwner '127.0.0.1' $Port $bridgeSockets
  if ($null -eq $bridgeProcessId) { return [pscustomobject]$result }
  $bridgeProc = Get-TunnelEvidenceProcess $bridgeProcessId
  if (-not $bridgeProc -or -not $bridgeProc.CreationDate) { return [pscustomobject]$result }
  $bridgeEndpoint = [pscustomobject]@{
    Uri = [Uri]"http://127.0.0.1:$Port/"; ProcessId = $bridgeProcessId; Address = '127.0.0.1'
  }
  Add-Type -AssemblyName System.Net.Http -ErrorAction Stop
  $handler = [System.Net.Http.HttpClientHandler]::new()
  $handler.UseProxy = $false
  $handler.AllowAutoRedirect = $false
  $client = [System.Net.Http.HttpClient]::new($handler)
  $client.Timeout = [TimeSpan]::FromSeconds(3)
  $client.MaxResponseContentBufferSize = 65536
  try {
    if (!(Test-TunnelListenerOwner $bridgeEndpoint $bridgeProc)) { return [pscustomobject]$result }
    $reply = Read-TunnelEvidenceHttp $client $bridgeEndpoint.Uri '/readyz'
    if ($reply.Http -ne 200 -or !(Test-TunnelListenerOwner $bridgeEndpoint $bridgeProc)) { return [pscustomobject]$result }
    try { $bridge = ConvertFrom-Json -InputObject $reply.Body -ErrorAction Stop } catch { return [pscustomobject]$result }
    if ($bridge.bridge -isnot [bool] -or -not $bridge.bridge -or
        $bridge.ready -isnot [bool] -or -not $bridge.ready -or
        $bridge.paused -isnot [bool]) { return [pscustomobject]$result }
    $result.Bridge.Ready = $true
    $result.Bridge.Paused = $bridge.paused -eq $true
    if ($bridge.tunnelMode -in @('local', 'openai', 'tailscale', 'cloudflare')) { $result.Bridge.Mode = $bridge.tunnelMode }
    if ($bridge.version -is [string] -and $bridge.version -match '\A[0-9]+\.[0-9]+\.[0-9]+\z') {
      $result.Bridge.Version = $bridge.version
    }
    if ($CompareInstall) {
      $result.DefaultInstall = Get-DefaultInstallLabel $result.Bridge.Version (Join-Path $env:LOCALAPPDATA 'AgentContinueBridge') $bridgeProc $Port
    }
    if ($result.Bridge.Mode -ne 'openai' -or $result.Bridge.Paused) { return [pscustomobject]$result }

    $snapshot = Get-TunnelClientSnapshot -Bridge $bridgeProc
    if (!(Test-TunnelListenerOwner $bridgeEndpoint $bridgeProc)) {
      $result.Tunnel.Attribution = 'ChangedDuringObservation'
      return [pscustomobject]$result
    }
    $result.Tunnel.ClientObservation = $snapshot.Observation
    $result.Tunnel.UnownedObservation = $snapshot.UnownedObservation
    $children = $snapshot.Children
    $result.Tunnel.OwnedClientCount = $children.Count
    if ($children.Count -ne 1) {
      if ($children.Count -gt 1) { $result.Tunnel.Attribution = 'MultipleOwnedClients' }
      return [pscustomobject]$result
    }
    $ownedSockets = @(Get-NetTCPConnection -State Listen -OwningProcess $children[0].ProcessId -ErrorAction SilentlyContinue)
    $candidates = @(foreach ($socket in $ownedSockets) {
      if ($socket.LocalAddress -ceq '127.0.0.1') { [Uri]"http://127.0.0.1:$($socket.LocalPort)/" }
      if ($socket.LocalAddress -ceq '::1') { [Uri]"http://[::1]:$($socket.LocalPort)/" }
    })
    $sockets = @(foreach ($candidate in $candidates) {
      Get-NetTCPConnection -State Listen -LocalPort $candidate.Port -ErrorAction SilentlyContinue
    })
    $endpoint = Select-TunnelEvidenceEndpoint -CandidateUris $candidates -Listeners $sockets -AllowedPids @($children.ProcessId)
    if (-not $endpoint) {
      $result.Tunnel.Attribution = 'MissingOrAmbiguous'
      return [pscustomobject]$result
    }
    $child = $children | Where-Object ProcessId -EQ $endpoint.ProcessId | Select-Object -First 1
    if (!(Test-TunnelListenerOwner $endpoint $child)) {
      $result.Tunnel.Attribution = 'ChangedDuringObservation'
      return [pscustomobject]$result
    }
    $ready = Read-TunnelEvidenceHttp $client $endpoint.Uri '/readyz'
    $control = Read-TunnelEvidenceHttp $client $endpoint.Uri '/health/control-plane'
    $mcp = Read-TunnelEvidenceHttp $client $endpoint.Uri '/health/mcp'
    $external = $null
    try {
      $connections = @(Get-NetTCPConnection -OwningProcess $child.ProcessId -ErrorAction Stop)
      $external = @($connections | Where-Object {
        $_.State -eq 'Established' -and (Test-NonLoopbackAddress $_.RemoteAddress)
      }).Count
    } catch { $external = $null }
    # A second child can appear without changing either listener.
    $finalSnapshot = Get-TunnelClientSnapshot -Bridge $bridgeProc
    if ($finalSnapshot.Children.Count -ne 1 -or
        $finalSnapshot.Children[0].ProcessId -ne $child.ProcessId -or
        $finalSnapshot.Children[0].CreationDate -ne $child.CreationDate -or
        !(Test-TunnelListenerOwner $endpoint $child) -or !(Test-TunnelListenerOwner $bridgeEndpoint $bridgeProc)) {
      $result.Tunnel.Attribution = 'ChangedDuringObservation'
      return [pscustomobject]$result
    }
    $result.Tunnel.ControlPlane = ConvertTo-TunnelComponentEvidence $control.Http $control.Body 'control-plane'
    $result.Tunnel.Mcp = ConvertTo-TunnelComponentEvidence $mcp.Http $mcp.Body 'mcp'
    if (-not $result.Tunnel.ControlPlane.ComponentVerified -and -not $result.Tunnel.Mcp.ComponentVerified) {
      $result.Tunnel.Attribution = 'UnrecognizedHealthEndpoint'
      return [pscustomobject]$result
    }
    $result.Tunnel.Attribution = 'BridgeChildVerified'
    if ($WorkerPid -gt 0) {
      $worker = Get-CimInstance -Query "SELECT ParentProcessId,CreationDate FROM Win32_Process WHERE Name='node.exe' AND ProcessId=$WorkerPid" -ErrorAction SilentlyContinue
      $result.Tunnel.WorkerAttribution = Compare-WorkerParent $worker $child $ObservedCall
    }
    $result.Tunnel.EstablishedNonLoopbackTcp = $external
    $result.Tunnel.ReadyHttp = $ready.Http
    $result.Tunnel.Ready = Get-ControlPlaneReadiness $ready.Http $result.Tunnel.ControlPlane
    return [pscustomobject]$result
  } finally { $client.Dispose() }
}

if ($MyInvocation.InvocationName -ne '.') {
  $report = Get-WindowsBridgeTunnelEvidence -Port $BridgePort -CompareInstall:$CompareDefaultInstall -WorkerPid $ReportedWorkerPid -ObservedCall $CallObservedAt
  if ($CompareDefaultInstall -and !$report.DefaultInstall) {
    $label = Get-DefaultInstallLabel $report.Bridge.Version (Join-Path $env:LOCALAPPDATA 'AgentContinueBridge')
    $report | Add-Member -NotePropertyName DefaultInstall -NotePropertyValue $label
  }
  $report | ConvertTo-Json -Depth 6
}
