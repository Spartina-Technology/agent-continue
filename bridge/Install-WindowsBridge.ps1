# AgentContinue-BridgeBundle-Capability: runtime-identity-precopy-v2
# AgentContinue-Workspace-Policy: read-only-v1
param(
  [ValidateSet('openai', 'auto', 'tailscale', 'cloudflare', 'local')]
  [string]$Mode = 'openai',
  [int]$Port = 39140,
  [string]$PublicUrl = '',
  [string]$CloudflareToken = '',
  [string]$OpenAIProfile = 'private-research',
  [string]$TunnelId = '',
  [string]$ApiKey = '',
  [string]$PairCode = '',
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'AgentContinueBridge'),
  [switch]$WorkspaceOnly,
  [string[]]$Workspace = @(),
  [switch]$NoTray,
  [switch]$NoStart,
  [switch]$NoOpenBrowser,
  [switch]$SkipOneClick,
  [switch]$NoPersist,
  [switch]$PreflightOnly,
  [switch]$Uninstall,
  [switch]$WorkspaceReadOnly,
  [switch]$ApplyBrowserLimits
)

$ErrorActionPreference = 'Stop'
if ($PreflightOnly -and $Uninstall) { throw 'BRIDGE_PREFLIGHT_CONFLICT: Preflight cannot uninstall.' }
if (!$Uninstall) {
  $scopeFile = Join-Path $InstallDir 'bridge-config.json'
  $hasSavedScope = Test-Path -LiteralPath $scopeFile
  if ($hasSavedScope) {
    try { $savedScope = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($scopeFile)) -ErrorAction Stop }
    catch { throw 'BRIDGE_WORKSPACE_CONFIG_UNREADABLE' }
    if ($savedScope.PSObject.Properties['workspaceReadOnly'] -and $savedScope.workspaceReadOnly -isnot [bool]) {
      throw 'BRIDGE_WORKSPACE_CONFIG_UNREADABLE'
    }
    if ($savedScope.workspaceReadOnly -eq $true) {
      if ($savedScope.fullAccess -isnot [bool] -or $savedScope.fullAccess -or
          $savedScope.workspaceRoots -isnot [array] -or $savedScope.workspaceRoots.Count -ne 1 -or
          $savedScope.workspaceRoots[0] -isnot [string] -or ($savedScope.PSObject.Properties['protectSensitivePaths'] -and
            ($savedScope.protectSensitivePaths -isnot [bool] -or !$savedScope.protectSensitivePaths))) {
        throw 'BRIDGE_WORKSPACE_CONFIG_UNREADABLE'
      }
      $WorkspaceReadOnly = $true
      if (!$PSBoundParameters.ContainsKey('Workspace')) { $Workspace = @($savedScope.workspaceRoots[0]) }
    } elseif ($WorkspaceReadOnly) {
      throw 'BRIDGE_REVIEW_EXISTING_INSTALL: The saved installation is not read-only. Upgrade will not replace its access grant. Review the original workspace and Tunnel in the local Bridge before a separate scope migration.'
    }
    if ($null -ne $savedScope -and $savedScope -isnot [array] -and $savedScope.GetType().FullName -eq 'System.Management.Automation.PSCustomObject') {
      if (!$PSBoundParameters.ContainsKey('Mode') -and
          $savedScope.mode -is [string] -and
          $savedScope.mode -cin @('openai', 'auto', 'tailscale', 'cloudflare', 'local')) {
        $Mode = $savedScope.mode
      }
      if (!$PSBoundParameters.ContainsKey('Port') -and
          ($savedScope.port -is [int] -or $savedScope.port -is [long]) -and
          $savedScope.port -ge 1024 -and $savedScope.port -le 65535) {
        $Port = [int]$savedScope.port
      }
      if (!$PSBoundParameters.ContainsKey('OpenAIProfile') -and
          $savedScope.openaiProfile -is [string] -and
          $savedScope.openaiProfile.Trim() -imatch '^[a-z0-9][a-z0-9_-]{0,48}\z') {
        $OpenAIProfile = $savedScope.openaiProfile.Trim()
      }
    }
  }
  if ($WorkspaceReadOnly) {
    # Match the CLI's separator spelling without resolving aliases or dot segments.
    if ($Workspace.Count -ne 1 -or $Workspace[0] -notmatch '^[A-Za-z]:[\\/]' -or
        ($hasSavedScope -and ![string]::Equals($Workspace[0].Replace('/','\'),
            $savedScope.workspaceRoots[0], [StringComparison]::Ordinal))) {
      throw 'BRIDGE_LOCAL_WORKSPACE_REQUIRED'
    }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Workspace[0]))
    if ($drive.DriveType -ne [IO.DriveType]::Fixed) { throw 'BRIDGE_LOCAL_WORKSPACE_REQUIRED' }
    try { $testRoot = Get-Item -LiteralPath $Workspace[0] -Force -ErrorAction Stop }
    catch { throw 'BRIDGE_WORKSPACE_DIRECTORY_REQUIRED' }
    if ($testRoot -isnot [IO.DirectoryInfo] -or !$testRoot.Parent) { throw 'BRIDGE_WORKSPACE_DIRECTORY_REQUIRED' }
    for ($part = $testRoot; $part; $part = $part.Parent) {
      if ($part.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'BRIDGE_LOCAL_WORKSPACE_REQUIRED' }
    }
    $control = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\') + '\'
    $selected = $testRoot.FullName.TrimEnd('\') + '\'
    if ($selected.StartsWith($control,[StringComparison]::OrdinalIgnoreCase) -or
        $control.StartsWith($selected,[StringComparison]::OrdinalIgnoreCase)) {
      throw 'BRIDGE_SEPARATE_WORKSPACE_REQUIRED'
    }
    if (!$hasSavedScope -and (Get-ChildItem -LiteralPath $testRoot.FullName -Force | Select-Object -First 1)) {
      throw 'BRIDGE_EMPTY_WORKSPACE_REQUIRED'
    }
    $Workspace = @($testRoot.FullName)
    $WorkspaceOnly = $true
  }
}
if (!$Uninstall -and $PSBoundParameters.ContainsKey('Workspace')) {
  if (!$Workspace.Count) { throw 'BRIDGE_WORKSPACE_REQUIRED' }
  # Resolve once so a sign-in task cannot reinterpret a relative workspace.
  $Workspace = @(foreach ($root in $Workspace) {
    if ([string]::IsNullOrWhiteSpace($root)) { throw 'BRIDGE_WORKSPACE_REQUIRED' }
    $folder = Get-Item -LiteralPath $root -Force -ErrorAction Stop
    if ($folder -isnot [IO.DirectoryInfo]) { throw 'BRIDGE_WORKSPACE_DIRECTORY_REQUIRED' }
    $folder.FullName
  })
  $WorkspaceOnly = $true
}
$ProgressPreference = 'SilentlyContinue'
$taskName = 'AgentContinue Bridge Daemon'
$startupDir = [Environment]::GetFolderPath('Startup')
$trayShortcut = Join-Path $startupDir 'AgentContinue Bridge Tray.lnk'
$daemonShortcut = Join-Path $startupDir 'AgentContinue Bridge Daemon.lnk'
$installLogPath = Join-Path $InstallDir 'install.log'

function Write-BridgeInstallLog {
  param(
    [string]$Message,
    [string]$Level = 'INFO'
  )
  $line = "$([DateTimeOffset]::Now.ToString('yyyy-MM-ddTHH:mm:ss.fffK')) [$Level] [BridgeSetup] $Message"
  try {
    if (-not (Test-Path -LiteralPath $InstallDir)) {
      New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    }
    [System.IO.File]::AppendAllText($installLogPath, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  } catch { }
}

function Resolve-BridgeStartupSid([string]$Value) {
  if (-not $Value) { return $null }
  try {
    if ($Value -match '^S-\d+(?:-\d+)+$') { return [Security.Principal.SecurityIdentifier]::new($Value).Value }
    return [Security.Principal.NTAccount]::new($Value).Translate([Security.Principal.SecurityIdentifier]).Value
  } catch { return $null }
}

function Get-BridgeRootStartupTask {
  try {
    $task = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction Stop
  } catch {
    if ($_.FullyQualifiedErrorId -eq 'CmdletizationQuery_NotFound,Get-ScheduledTask' -and
        $_.CategoryInfo.Category -eq 'ObjectNotFound') { return $null }
    throw 'The root scheduled task lookup failed; startup registrations were preserved.'
  }
  if (-not $task -or @($task).Count -ne 1 -or $task.TaskName -ine $taskName -or $task.TaskPath -ne '\') {
    throw 'The root scheduled task lookup was inconclusive; startup registrations were preserved.'
  }
  return $task
}

function Assert-BridgeOwnedTask($Task) {
  $mismatch = 'The root scheduled task does not match the intended Bridge registration; it was preserved.'
  if (-not $ownerSid -or -not $daemonArgs -or -not $hiddenPsCmd -or
      $Task.TaskName -ine $taskName -or $Task.TaskPath -ne '\' -or
      [string]$Task.State -notin 'Disabled','Ready','Running','Queued' -or
      @($Task.Actions).Count -ne 1 -or $Task.Principal.GroupId -or
      (Resolve-BridgeStartupSid $Task.Principal.UserId) -cne $ownerSid -or
      [string]$Task.Principal.LogonType -notin 'Interactive','3' -or
      [string]$Task.Principal.RunLevel -notin 'Limited','0') { throw $mismatch }
  $action = $Task.Actions[0]
  $triggers = @($Task.Triggers)
  $logon = @($triggers | Where-Object {
    $_.Enabled -eq $true -and $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' -and
    (Resolve-BridgeStartupSid $_.UserId) -ceq $ownerSid
  })
  $boot = @($triggers | Where-Object { $_.Enabled -eq $true -and $_.CimClass.CimClassName -eq 'MSFT_TaskBootTrigger' })
  $interactive = $action.Execute -ieq $psRunner -and ($action.Arguments -ceq $hiddenPsCmd -or ($launcherHiddenPsCmd -and $action.Arguments -ceq $launcherHiddenPsCmd)) -and $triggers.Count -eq 1
  # Installing pwsh later does not change the host of an existing immutable launcher.
  $windowsPs = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
  if ($action.Execute -ieq $windowsPs -and $launcherHiddenPsCmd -and $action.Arguments -ceq $launcherHiddenPsCmd -and $triggers.Count -eq 1) {
    $interactive = $true
  }
  $systemLauncher = $action.Execute -ieq $wscriptExe -and ($action.Arguments -ceq $daemonArgs -or ($launcherDaemonArgs -and $action.Arguments -ceq $launcherDaemonArgs)) -and
    $triggers.Count -eq 2 -and $boot.Count -eq 1
  if ($action.WorkingDirectory -ine $InstallDir -or $logon.Count -ne 1 -or -not ($interactive -or $systemLauncher)) {
    if ($action.WorkingDirectory -is [string] -and $action.WorkingDirectory -ine $InstallDir -and
        ![string]::IsNullOrWhiteSpace($action.WorkingDirectory)) {
      throw "$mismatch BRIDGE_STARTUP_DIRECTORY_MISMATCH: The existing sign-in task targets a different directory. Review the original installation first. Changing the port or using -NoPersist does not isolate this task."
    }
    throw $mismatch
  }
}

function Read-BridgeStartupShortcut([string]$Path) {
  try { $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop }
  catch {
    if ($_.FullyQualifiedErrorId -eq 'PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand' -and
        $_.CategoryInfo.Category -eq 'ObjectNotFound') { return $null }
    throw 'The current-user Startup shortcut could not be read; it was preserved.'
  }
  if ($item -isnot [IO.FileInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'The current-user Startup entry is not a regular shortcut; it was preserved.'
  }
  try { return (New-Object -ComObject WScript.Shell).CreateShortcut($Path) }
  catch { throw 'The current-user Startup shortcut could not be decoded; it was preserved.' }
}

function Get-BridgeOwnedStartupShortcut([string]$Path, [string]$ExpectedArguments, [string]$AlternateArguments = '') {
  $shortcut = Read-BridgeStartupShortcut $Path
  $argsMatch = $ExpectedArguments -and ($shortcut.Arguments -ceq $ExpectedArguments -or ($AlternateArguments -and $shortcut.Arguments -ceq $AlternateArguments))
  if ($shortcut -and (-not $argsMatch -or $shortcut.TargetPath -ine $wscriptExe -or
      $shortcut.WorkingDirectory -ine $InstallDir)) {
    throw 'The current-user Startup shortcut does not match the intended Bridge registration; it was preserved.'
  }
  return $shortcut
}

function Assert-BridgeStartupPreflight {
  $task = Get-BridgeRootStartupTask
  if ($task) { Assert-BridgeOwnedTask $task }
  $shortcut = Get-BridgeOwnedStartupShortcut $daemonShortcut $daemonArgs $launcherDaemonArgs
  return @{Task=$task; Shortcut=$shortcut}
}

function Assert-BridgeStartupTaskPresent {
  param([switch]$AllowCompanion)
  $current = Assert-BridgeStartupPreflight
  if (-not $current.Task -or $current.Task.State -notin 'Ready','Running','Queued') {
    throw 'The intended root scheduled task is absent or is not enabled; startup registrations were preserved.'
  }
  Assert-BridgeImmutableStartupTarget $current 'task'
  if ($current.Shortcut -and -not $AllowCompanion) {
    throw 'Both the startup task and shortcut are still present; startup was not verified.'
  }
}

function Select-BridgeInstallerStartup($Current) {
  if ($Current.Task -and $Current.Task.State -ne 'Disabled') { return 'task' }
  if ($Current.Shortcut) { return 'shortcut' }
  if ($Current.Task) { throw 'The matching root scheduled task is disabled and there is no matching Startup shortcut; registrations were preserved.' }
  return 'register'
}

function Assert-BridgeImmutableStartupTarget($Current, [string]$Selection) {
  if ($Selection -eq 'register') { return }
  if ($Selection -eq 'task') {
    $action = $Current.Task.Actions[0]
    $windowsPs = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
    if (($launcherHiddenPsCmd -and $action.Execute -iin @($psRunner, $windowsPs) -and $action.Arguments -ceq $launcherHiddenPsCmd) -or
        ($launcherDaemonArgs -and $action.Execute -ieq $wscriptExe -and $action.Arguments -ceq $launcherDaemonArgs)) { return }
  }
  if ($Selection -eq 'shortcut' -and $launcherDaemonArgs -and $Current.Shortcut.Arguments -ceq $launcherDaemonArgs) { return }
  throw 'BRIDGE_LEGACY_STARTUP_NOT_UPGRADED: The owned startup entry does not use the immutable launcher. Persistent startup was not upgraded; the startup entry was preserved.'
}

function Assert-BridgeStartupShortcutPresent {
  param([switch]$AllowDisabledTask)
  if (-not $launcherDaemonArgs -or -not (Get-BridgeOwnedStartupShortcut $daemonShortcut $launcherDaemonArgs)) {
    throw 'The current-user Startup shortcut could not be verified after save or selection.'
  }
  $task = Get-BridgeRootStartupTask
  if ($task) {
    if (-not $AllowDisabledTask -or $task.State -ne 'Disabled') {
      throw 'The exact root scheduled task is present; shortcut startup was not verified.'
    }
    Assert-BridgeOwnedTask $task
  }
}

function Read-BridgeRuntimeFile([string]$Path) {
  try { $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop }
  catch {
    if ($_.FullyQualifiedErrorId -eq 'PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand' -and
        $_.CategoryInfo.Category -eq 'ObjectNotFound') { return $null }
    throw
  }
  if ($item -isnot [IO.FileInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      $item.Length -gt 4096) { throw 'Invalid Bridge runtime evidence file.' }
  return [IO.File]::ReadAllText($item.FullName)
}

function Get-BridgeDaemonObservation {
  param(
    [string]$DataDir,
    [int]$RequestedPort,
    [Alias('ExpectedSupervisorPid')][int]$ExpectedPid = 0
  )
  try {
    $record = Read-BridgeRuntimeFile (Join-Path $DataDir 'bridge-port.json')
    $recordPort = 0
    $recordPid = 0
    $recordSupervisorPid = 0
    $writtenAt = [DateTimeOffset]::MinValue
    if ($null -ne $record) {
      $receipt = ConvertFrom-Json -InputObject $record -ErrorAction Stop
      if (-not [int]::TryParse([string]$receipt.port, [ref]$recordPort) -or $recordPort -lt 1024 -or $recordPort -gt 65535 -or
          -not [int]::TryParse([string]$receipt.pid, [ref]$recordPid) -or $recordPid -lt 1) {
        return @{State='Unverified'; Reason='receipt_invalid_port_or_pid'}
      }
      $supervisorProperty = $receipt.PSObject.Properties['supervisorPid']
      if ($supervisorProperty -and $null -ne $supervisorProperty.Value -and
          (-not [int]::TryParse([string]$supervisorProperty.Value, [ref]$recordSupervisorPid) -or
           $recordSupervisorPid -lt 1 -or $recordSupervisorPid -eq $recordPid)) {
        return @{State='Unverified'; Reason='receipt_invalid_supervisor_pid'}
      }
      $receiptTime = $receipt.updatedAt
      # PowerShell 7 may decode an ISO timestamp to DateTime; do not stringify it and lose its offset or precision.
      if ($receiptTime -is [DateTimeOffset]) {
        $writtenAt = $receiptTime
      } elseif ($receiptTime -is [datetime] -and $receiptTime.Kind -ne [DateTimeKind]::Unspecified) {
        $writtenAt = [DateTimeOffset]::new($receiptTime)
      } elseif ($receiptTime -is [string] -and $receiptTime -cmatch 'T.*(?:Z|[+-]\d{2}:\d{2})\z') {
        if (-not [DateTimeOffset]::TryParse($receiptTime, [Globalization.CultureInfo]::InvariantCulture,
            [Globalization.DateTimeStyles]::None, [ref]$writtenAt)) {
          return @{State='Unverified'; Reason='receipt_invalid_timestamp'}
        }
      } else {
        return @{State='Unverified'; Reason='receipt_missing_or_invalid_timestamp'}
      }
    }
    $lastPort = [Math]::Min(65535, $RequestedPort + 10)
    $allListeners = @()
    try {
      $allListeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop)
    } catch {
      $isEmpty = (
        $_.CategoryInfo.Category -eq 'ObjectNotFound' -and (
          $_.FullyQualifiedErrorId -eq 'CmdletizationQuery_NotFound,Get-NetTCPConnection' -or
          $_.Exception.Message -match 'No (?:matching )?MSFT_NetTCPConnection objects found'
        )
      )
      if (-not $isEmpty) { throw }
      $allListeners = @()
    }
    $listeners = @($allListeners | Where-Object {
      $_.LocalPort -eq $recordPort -or
        ($_.LocalPort -ge $RequestedPort -and $_.LocalPort -le $lastPort)
    })
    if ($ExpectedPid -and $recordSupervisorPid -ne $ExpectedPid) {
      return @{State='Unverified'; Reason='expected_supervisor_pid_mismatch'}
    }
    $ipv4Owners = @($listeners | Where-Object {
      $_.LocalPort -eq $recordPort -and $_.LocalAddress -in '127.0.0.1','0.0.0.0'
    } | Select-Object -ExpandProperty OwningProcess -Unique)
    if (-not $recordPid -or $ipv4Owners.Count -ne 1 -or $ipv4Owners[0] -ne $recordPid) {
      if ($ExpectedPid) {
        return @{State='Unverified'; Reason='expected_listener_not_ready'}
      }
      if ($recordPid -and @(Get-Process -ErrorAction Stop | Where-Object Id -eq $recordPid).Count) {
        return @{State='Unverified'; Reason='receipt_pid_alive_listener_mismatch'}
      }
      $occupied = @($listeners | Select-Object -ExpandProperty LocalPort -Unique)
      if (-not @($RequestedPort..$lastPort | Where-Object { $_ -notin $occupied }).Count) {
        return @{State='Unverified'; Reason='port_range_exhausted'}
      }
      # An unidentified Node listener could be this Bridge before it publishes its receipt.
      foreach ($listenerPid in @($listeners | Select-Object -ExpandProperty OwningProcess -Unique)) {
        if (-not $listenerPid) { return @{State='Unverified'; Reason='listener_pid_missing'} }
        $other = Get-Process -Id $listenerPid -ErrorAction Stop
        if ($other.Id -ne $listenerPid -or $other.HasExited -or -not $other.Path -or
            -not [IO.Path]::IsPathRooted($other.Path)) {
          return @{State='Unverified'; Reason='listener_owner_unverified'}
        }
        if ([IO.Path]::GetFileName($other.Path) -ieq 'node.exe') {
          return @{State='Unverified'; Reason='unidentified_node_listener'}
        }
      }
      return @{State='Absent'}
    }
    if (-not $nodeExe -or [string]::IsNullOrWhiteSpace($nodeExe)) {
      return @{State='Unverified'; Reason='node_exe_missing'}
    }
    $expectedNodePath = [IO.Path]::GetFullPath($nodeExe)
    $daemonProcess = Get-Process -Id $recordPid -ErrorAction Stop
    if (-not $daemonProcess.Path) { return @{State='Unverified'; Reason='daemon_path_missing'} }
    $daemonPath = [IO.Path]::GetFullPath($daemonProcess.Path)
    if ($daemonPath -ine $expectedNodePath) { return @{State='Unverified'; Reason='daemon_path_mismatch'} }
    if (-not $daemonProcess.StartTime -or $daemonProcess.StartTime.ToUniversalTime() -gt $writtenAt.UtcDateTime) {
      return @{State='Unverified'; Reason='daemon_start_time_mismatch'}
    }
    $supervisorProcess = $null
    if ($recordSupervisorPid) {
      $supervisorProcess = Get-Process -Id $recordSupervisorPid -ErrorAction Stop
      if (-not $supervisorProcess.Path) { return @{State='Unverified'; Reason='supervisor_path_missing'} }
      $supervisorPath = [IO.Path]::GetFullPath($supervisorProcess.Path)
      if ($supervisorPath -ine $expectedNodePath) { return @{State='Unverified'; Reason='supervisor_path_mismatch'} }
      if (-not $supervisorProcess.StartTime -or $supervisorProcess.HasExited -or
          $supervisorProcess.StartTime.ToUniversalTime() -gt $daemonProcess.StartTime.ToUniversalTime()) {
        return @{State='Unverified'; Reason='supervisor_start_time_mismatch'}
      }
      $childProcess = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $recordPid" -ErrorAction Stop
      if (-not $childProcess -or @($childProcess).Count -ne 1 -or
          [int]$childProcess[0].ParentProcessId -ne $recordSupervisorPid -or
          [int]$childProcess[0].ProcessId -ne $recordPid) {
        return @{State='Unverified'; Reason='supervisor_parent_mismatch'}
      }
    }
    $statusUri = "http://127.0.0.1:$recordPort/api/runtime-identity"
    $localToken = Read-BridgeRuntimeFile (Join-Path $DataDir 'local-control-token.txt')
    if (-not $localToken -or -not $localToken.Trim()) {
      return @{State='Unverified'; Reason='local_token_missing'}
    }
    $headers = @{ 'X-Bridge-Local-Token' = $localToken.Trim() }
    try {
      $identity = Invoke-RestMethod -Uri $statusUri -Headers $headers -UseBasicParsing -TimeoutSec 5 -MaximumRedirection 0 -ErrorAction Stop
    } catch {
      $httpStatus = $null
      if ($_.Exception.Response -and $null -ne $_.Exception.Response.StatusCode) {
        try { $httpStatus = [int]$_.Exception.Response.StatusCode } catch { $httpStatus = $null }
      }
      if ($httpStatus -eq 404) {
        return @{State='LegacyIdentityUnavailable'; Reason='legacy_identity_404'}
      }
      if ($httpStatus -eq 423) {
        return @{State='Paused'; Reason='bridge_paused_423'}
      }
      if ($null -ne $httpStatus -and $httpStatus -ge 100 -and $httpStatus -le 599) {
        return @{State='Unverified'; Reason="identity_http_$httpStatus"}
      }
      $reqErrType = if ($_.Exception) { $_.Exception.GetType().Name } else { 'Error' }
      if ($reqErrType -cnotmatch '^[A-Za-z0-9_.]{1,40}\z') { $reqErrType = 'Error' }
      return @{State='Unverified'; Reason="identity_request_failed:$reqErrType"}
    }
    $expectedDir = [IO.Path]::GetFullPath($DataDir)
    if ($expectedDir -ine [IO.Path]::GetPathRoot($expectedDir)) { $expectedDir = $expectedDir.TrimEnd([char]'\') }
    if ($identity.ok -isnot [bool] -or -not $identity.ok) {
      return @{State='Unverified'; Reason='identity_not_ok'}
    }
    if ($identity.port -ne $recordPort) {
      return @{State='Unverified'; Reason='identity_port_mismatch'}
    }
    if ($identity.pid -ne $recordPid) {
      return @{State='Unverified'; Reason='identity_pid_mismatch'}
    }
    if ($identity.dataDir -ine $expectedDir) {
      return @{State='Unverified'; Reason='identity_datadir_mismatch'}
    }
    if ($identity.mode -cne $effectiveMode) {
      return @{State='Unverified'; Reason='identity_mode_mismatch'}
    }
    if ($identity.profile -cne $OpenAIProfile.Trim()) {
      return @{State='Unverified'; Reason='identity_profile_mismatch'}
    }
    if ($daemonProcess.HasExited) {
      return @{State='Unverified'; Reason='daemon_exited'}
    }
    $identitySupervisorPid = 0
    $identitySupervisorProperty = $identity.PSObject.Properties['supervisorPid']
    if ($identitySupervisorProperty -and $null -ne $identitySupervisorProperty.Value) {
      if (-not [int]::TryParse([string]$identitySupervisorProperty.Value, [ref]$identitySupervisorPid) -or
          $identitySupervisorPid -lt 1) {
        return @{State='Unverified'; Reason='identity_invalid_supervisor_pid'}
      }
    }
    if ($identitySupervisorPid -ne $recordSupervisorPid) {
      return @{State='Unverified'; Reason='identity_supervisor_pid_mismatch'}
    }
    if ($supervisorProcess -and $supervisorProcess.HasExited) {
      return @{State='Unverified'; Reason='supervisor_exited'}
    }
    $releaseId = ''
    $releaseProperty = $identity.PSObject.Properties['releaseId']
    if ($releaseProperty) {
      if ($releaseProperty.Value -isnot [string] -or $releaseProperty.Value -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\z') {
        return @{State='Unverified'; Reason='identity_invalid_release_id'}
      }
      $releaseId = $releaseProperty.Value
    }
    return @{State='Authenticated'; Pid=$recordPid; Port=$recordPort; StartedAt=$daemonProcess.StartTime.ToUniversalTime().Ticks; SupervisorPid=$recordSupervisorPid; SupervisorStartedAt=$(if ($supervisorProcess) { $supervisorProcess.StartTime.ToUniversalTime().Ticks } else { 0 }); ReleaseId=$releaseId; Data=@{
      ok=$true; tunnelMode=$identity.mode; mcpUrl="http://127.0.0.1:$recordPort/mcp"
    }}
  } catch {
    $errType = if ($_.Exception) { $_.Exception.GetType().Name } else { 'Error' }
    if ($errType -cnotmatch '^[A-Za-z0-9_.]{1,48}\z') { $errType = 'Error' }
    return @{State='Unverified'; Reason="exception:$errType"}
  }
}

function Test-BridgeSameDaemonObservation($Before, $After) {
  if ($Before.State -cne $After.State) { return $false }
  if ($Before.State -eq 'Absent') { return $true }
  return ($Before.State -eq 'Authenticated' -and $Before.StartedAt -and
    $Before.Pid -eq $After.Pid -and $Before.Port -eq $After.Port -and
    $Before.StartedAt -eq $After.StartedAt -and $Before.ReleaseId -ceq $After.ReleaseId -and
    $Before.SupervisorPid -eq $After.SupervisorPid -and
    $Before.SupervisorStartedAt -eq $After.SupervisorStartedAt)
}

function Assert-BridgePayloadUpdateAllowed([ref]$StartupSnapshot) {
  if ($Port -lt 1024 -or $Port -gt 65535) { throw 'Invalid Windows Bridge port.' }
  $observed = Get-BridgeDaemonObservation -DataDir $InstallDir -RequestedPort $Port
  if ($observed.State -eq 'Paused') {
    throw 'BRIDGE_UPGRADE_PAUSED: The existing Bridge is paused (Kill Switch HTTP 423). Resume or stop it through verified operator controls before upgrading.'
  }
  if ($observed.State -eq 'LegacyIdentityUnavailable') {
    throw 'BRIDGE_UPGRADE_RESTART_REQUIRED: The existing listener returned 404 for runtime identity. Its process and installed payload were left untouched by preflight. Stop your existing Bridge through its verified operator controls (pausing alone is not a stop), then rerun this installer. For browser pairing, use a fresh setup command if the previous code expired.'
  }
  if ($observed.State -notin 'Absent','Authenticated') {
    $safeReason = if ($observed.Reason -is [string] -and $observed.Reason -cmatch '^[A-Za-z0-9_.:-]{1,64}\z') { $observed.Reason } else { 'unknown' }
    throw "BRIDGE_UPGRADE_IDENTITY_UNVERIFIED: Could not establish that the Bridge installation is safe to update (Reason=$safeReason). No payload was applied by preflight. Confirm the existing Bridge is fully stopped through its verified operator controls, then rerun the installer."
  }
  try { $startup = Assert-BridgeStartupPreflight }
  catch { throw ('BRIDGE_UPGRADE_IDENTITY_UNVERIFIED: Startup ownership could not be verified. No payload was applied by preflight. ' + $_.Exception.Message) }
  if ($StartupSnapshot) { $StartupSnapshot.Value = $startup }
  if ($observed.State -eq 'Absent' -and $startup.Task -and $startup.Task.State -in 'Running','Queued') {
    throw 'BRIDGE_UPGRADE_TASK_ACTIVE: The exact root scheduled task is active without an authenticated Bridge listener. No payload was applied by preflight. Wait for the task to settle or stop the verified Bridge through its operator controls, then rerun setup.'
  }
  if (-not $NoPersist) {
    Assert-BridgeImmutableStartupTarget $startup (Select-BridgeInstallerStartup $startup)
  }
  # Scheduler and runtime observations are separate. Recheck after the task read, but this is not a scheduler lock.
  $current = Get-BridgeDaemonObservation -DataDir $InstallDir -RequestedPort $Port
  if ($current.State -eq 'Paused') {
    throw 'BRIDGE_UPGRADE_PAUSED: The existing Bridge is paused (Kill Switch HTTP 423). Resume or stop it through verified operator controls before upgrading.'
  }
  if (-not (Test-BridgeSameDaemonObservation $observed $current)) {
    if ($current.State -notin 'Absent','Authenticated') {
      $safeReason = if ($current.Reason -is [string] -and $current.Reason -cmatch '^[A-Za-z0-9_.:-]{1,64}\z') { $current.Reason } else { 'unknown' }
      throw "BRIDGE_UPGRADE_RUNTIME_CHANGED: The Bridge runtime changed during startup inspection (Reason=$safeReason). No payload was applied by this check. Wait for it to settle, then rerun setup."
    }
    throw 'BRIDGE_UPGRADE_RUNTIME_CHANGED: The Bridge runtime changed during startup inspection. No payload was applied by this check. Wait for it to settle, then rerun setup.'
  }
}

if ([string]::IsNullOrWhiteSpace($MyInvocation.MyCommand.Path)) {
  throw 'BRIDGE_DIRECT_IEX_UNSUPPORTED: Install-WindowsBridge.ps1 must run from an extracted ZIP file on disk, not via Invoke-Expression (iex). Use the install-bridge.ps1 bootstrapper.'
}
$scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptRoot
$effectiveMode = if ($Mode -eq 'auto') { 'openai' } else { $Mode }

$wscriptExe = Join-Path $env:SystemRoot 'System32\wscript.exe'

$appDir = Join-Path $InstallDir 'app'
$bridgeDst = Join-Path $appDir 'bridge'
$mcpDst = Join-Path $appDir 'native\desktop-commander'
$cliEntry = Join-Path $bridgeDst 'windows-bridge-cli.mjs'
$launcherDir = Join-Path $InstallDir 'launcher'
$launcherCliEntry = Join-Path $launcherDir 'bridge-launcher.mjs'
$launcherVbs = Join-Path $launcherDir 'Launch-BridgeHidden.vbs'
function Build-BridgeCliArgLine([string]$EntryPath, [bool]$Supervisor = $false) {
  $items = @("`"$EntryPath`"", 'start')
  if ($Supervisor) { $items += '--supervisor' }
  $items += @('--mode', $effectiveMode, '--port', "$Port", '--data-dir', "`"$InstallDir`"")
  if ($PublicUrl) { $items += @('--public-url', "`"$PublicUrl`"") }
  if ($CloudflareToken) { $items += @('--cloudflare-token', "`"$CloudflareToken`"") }
  if ($OpenAIProfile) { $items += @('--openai-profile', "`"$OpenAIProfile`"") }
  if ($WorkspaceOnly) { $items += '--workspace-only' }
  if ($WorkspaceReadOnly) { $items += '--workspace-read-only' }
  foreach ($ws in $Workspace) {
    if ($ws) { $items += @('--workspace', "`"$ws`"") }
  }
  return ($items -join ' ')
}
$argLine = Build-BridgeCliArgLine $cliEntry
$launcherArgLine = Build-BridgeCliArgLine $launcherCliEntry $true
$hiddenLauncher = Join-Path $bridgeDst 'Run-HiddenBridge.vbs'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
  $ownerSid = $identity.User.Value
  $currentUserId = $identity.Name
  $isAdmin = ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} finally { $identity.Dispose() }
if (-not $ownerSid -or -not $currentUserId) { throw 'Cannot verify the Windows account; startup registrations were preserved.' }
$psRunner = (Get-Command pwsh.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $psRunner) { $psRunner = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }

function Get-BridgeStartupActionArguments([string]$NodePath) {
  if (-not $NodePath) { return @{Daemon=$null; Interactive=$null; LauncherDaemon=$null; LauncherInteractive=$null} }
  $escNode = $NodePath.Replace("'", "''")
  $escArgs = $argLine.Replace("'", "''")
  $escLauncherArgs = $launcherArgLine.Replace("'", "''")
  $escDir = $InstallDir.Replace("'", "''")
  $hiddenPsCmd = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command `"& { `$p = Start-Process -FilePath '$escNode' -ArgumentList '$escArgs' -WorkingDirectory '$escDir' -WindowStyle Hidden -PassThru; if (`$p) { `$p.WaitForExit(); exit `$p.ExitCode } }`""
  $launcherHiddenPsCmd = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command `"& { `$p = Start-Process -FilePath '$escNode' -ArgumentList '$escLauncherArgs' -WorkingDirectory '$escDir' -WindowStyle Hidden -PassThru; if (`$p) { `$p.WaitForExit(); exit `$p.ExitCode } }`""
  $daemonArgs = '//B //NoLogo "{0}" "{1}" {2}' -f $hiddenLauncher,$NodePath,$argLine
  $launcherDaemonArgs = '//B //NoLogo "{0}" "{1}" {2}' -f $launcherVbs,$NodePath,$launcherArgLine
  return @{Daemon=$daemonArgs; Interactive=$hiddenPsCmd; LauncherDaemon=$launcherDaemonArgs; LauncherInteractive=$launcherHiddenPsCmd}
}

# 1. Environment auto-check (Node.js >= 22.13.0; prefer zero-UAC portable Node LTS ZIP, fallback to winget)
function Test-NodeBinaryVersion {
  param([string]$ExePath)
  if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath)) { return $false }
  try {
    # Windows PowerShell can terminate the probe early when Select-Object stops reading.
    $lines = @(& $ExePath -p "process.versions.node" 2>$null)
    if ($LASTEXITCODE -ne 0 -or $lines.Count -ne 1) { return $false }
    $verStr = $lines[0]
    $parsed = $null
    return ([version]::TryParse([string]$verStr, [ref]$parsed) -and $parsed -ge [version]'22.13.0')
  } catch { return $false }
}

function Get-BridgeSha256([string]$Path) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally { $stream.Dispose() }
  } finally { $sha.Dispose() }
}

$nodeExe = $null
$pathNode = Get-Command node.exe -ErrorAction SilentlyContinue
if ($pathNode -and (Test-NodeBinaryVersion $pathNode.Source)) {
  $nodeExe = $pathNode.Source
}
if (-not $nodeExe) {
  $portableRoot = Join-Path $InstallDir 'node'
  if (Test-Path -LiteralPath $portableRoot) {
    $cand = Get-ChildItem -LiteralPath $portableRoot -Recurse -Filter 'node.exe' -File -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cand -and (Test-NodeBinaryVersion $cand.FullName)) {
      $nodeExe = $cand.FullName
    }
  }
}
if (-not $nodeExe -and (Test-NodeBinaryVersion "$env:ProgramFiles\nodejs\node.exe")) {
  $nodeExe = "$env:ProgramFiles\nodejs\node.exe"
}
if ($Uninstall -and -not $nodeExe) {
  throw 'Cannot reconstruct the intended Bridge startup action without a local Node.js executable; startup registrations were preserved.'
}
$startupActions = Get-BridgeStartupActionArguments $nodeExe
$daemonArgs = $startupActions.Daemon
$hiddenPsCmd = $startupActions.Interactive
$launcherDaemonArgs = $startupActions.LauncherDaemon
$launcherHiddenPsCmd = $startupActions.LauncherInteractive
$startupSnapshot = $null
if (-not $Uninstall) { Assert-BridgePayloadUpdateAllowed ([ref]$startupSnapshot) }
if ($PreflightOnly) {
  # No downloads, pairing challenges, release changes or startup registration.
  [pscustomobject]@{
    State = 'UpgradeGuardsPassed'
    LocalNodeAvailable = [bool]$nodeExe
    StartupTargetChecked = !$NoPersist
    StartupTask = $(if (!$startupSnapshot) { 'Unknown' }
      elseif (!$startupSnapshot.Task) { 'Absent' }
      else { [string]$startupSnapshot.Task.State })
    StartupShortcutPresent = $(if ($startupSnapshot) { [bool]$startupSnapshot.Shortcut })
    ActivationTested = $false
    SavedWorkspacePolicy = $(if (!$hasSavedScope) { 'NotConfigured' }
      elseif ($savedScope.workspaceReadOnly -eq $true) { 'ReadOnly' }
      else { 'ReadOnlyNotEstablished' })
    TunnelBindingTested = $false
  } | ConvertTo-Json -Compress
  return
}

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

if (-not $nodeExe) {
  Write-Host 'Node.js >= 22.13.0 not detected; downloading portable Node.js LTS (no admin prompt required)...'
  Write-BridgeInstallLog 'Node.js >= 22.13.0 not found locally; attempting portable Node.js LTS download.'
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072
  } catch {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
  }
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 12288
  } catch { }
  $portableStage = Join-Path ([IO.Path]::GetTempPath()) ("ac-node-portable-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
  try {
    New-Item -ItemType Directory -Path $portableStage -Force | Out-Null
    $indexFile = Join-Path $portableStage 'index.json'
    Invoke-BridgeDownload -Uri 'https://nodejs.org/dist/index.json' -OutFile $indexFile -TimeoutSec 20
    $index = [IO.File]::ReadAllText($indexFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
    $lts = $index | Where-Object {
      $_.lts -ne $false -and [int](($_.version -replace '^v(\d+)\..*$', '$1')) -ge 22
    } | Select-Object -First 1
    if (-not $lts) {
      $lts = $index | Where-Object { $_.lts -ne $false } | Select-Object -First 1
    }
    if (-not $lts) { throw 'Could not locate an LTS release in nodejs.org/dist/index.json' }
    $ver = $lts.version
    $archSlug = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
    $zipName = "node-$ver-win-$archSlug.zip"
    $sumsFile = Join-Path $portableStage 'SHASUMS256.txt'
    Invoke-BridgeDownload -Uri "https://nodejs.org/dist/$ver/SHASUMS256.txt" -OutFile $sumsFile -TimeoutSec 20
    $sumsText = [IO.File]::ReadAllText($sumsFile, [Text.Encoding]::UTF8)
    $sumLine = ($sumsText -split "`r?`n") | Where-Object { $_ -match ("(^|\s)" + [Regex]::Escape($zipName) + '$') } | Select-Object -First 1
    if (-not $sumLine) { throw "Checksum missing for $zipName" }
    $expectedHash = ($sumLine.Trim() -split '\s+')[0].ToLowerInvariant()
    $zipFile = Join-Path $portableStage $zipName
    Invoke-BridgeDownload -Uri "https://nodejs.org/dist/$ver/$zipName" -OutFile $zipFile -TimeoutSec 120
    $actualHash = Get-BridgeSha256 $zipFile
    if ($actualHash -cne $expectedHash) {
      throw "SHA-256 verification failed for $zipName"
    }
    Assert-BridgePayloadUpdateAllowed
    $nodeRoot = Join-Path $InstallDir 'node'
    New-Item -ItemType Directory -Path $nodeRoot -Force | Out-Null
    Expand-Archive -LiteralPath $zipFile -DestinationPath $nodeRoot -Force
    $candidateExe = Join-Path $nodeRoot "node-$ver-win-$archSlug\node.exe"
    if (Test-NodeBinaryVersion $candidateExe) {
      $nodeExe = $candidateExe
      Write-Host "Installed portable Node.js $ver ($archSlug) at $nodeExe (SHA-256 verified)."
      Write-BridgeInstallLog "Installed portable Node.js $ver ($archSlug) at $nodeExe (SHA-256 verified)."
    }
  } catch {
    if ($_.Exception.Message -match '^BRIDGE_UPGRADE_') { throw }
    Write-BridgeInstallLog ("Portable Node.js LTS install failed: " + $_.Exception.Message) 'WARN'
    Write-Warning ("Portable Node.js LTS install failed ({0}); falling back to winget..." -f $_.Exception.Message)
  } finally {
    Remove-Item -LiteralPath $portableStage -Recurse -Force -ErrorAction SilentlyContinue
  }
}

if (-not $nodeExe) {
  $wingetCmd = Get-Command winget.exe -ErrorAction SilentlyContinue
  if ($wingetCmd) {
    Assert-BridgePayloadUpdateAllowed
    Write-Host 'Installing OpenJS.NodeJS.LTS via winget...'
    Write-BridgeInstallLog 'Attempting winget install OpenJS.NodeJS.LTS.'
    try {
      & $wingetCmd.Source install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements --silent | Out-Null
      $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
      $pathNode = Get-Command node.exe -ErrorAction SilentlyContinue
      if ($pathNode -and (Test-NodeBinaryVersion $pathNode.Source)) { $nodeExe = $pathNode.Source }
      elseif (Test-NodeBinaryVersion "$env:ProgramFiles\nodejs\node.exe") { $nodeExe = "$env:ProgramFiles\nodejs\node.exe" }
    } catch {
      Write-BridgeInstallLog ("winget Node.js LTS install failed: " + $_.Exception.Message) 'WARN'
    }
  } else {
    Write-BridgeInstallLog 'winget.exe not available for Node.js LTS fallback.' 'WARN'
  }
}
if (-not $nodeExe) {
  Write-BridgeInstallLog 'Node.js >= 22.13.0 missing; throwing fatal error.' 'ERROR'
  throw 'Node.js (>= 22.13.0) is required. Install Node.js LTS or check internet connectivity.'
}
$startupActions = Get-BridgeStartupActionArguments $nodeExe
$daemonArgs = $startupActions.Daemon
$hiddenPsCmd = $startupActions.Interactive
$launcherDaemonArgs = $startupActions.LauncherDaemon
$launcherHiddenPsCmd = $startupActions.LauncherInteractive

if ($Uninstall) {
  $prior = Assert-BridgeStartupPreflight
  if ($prior.Task -and $prior.Task.State -ne 'Disabled') {
    Stop-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction Stop
    $prior = Assert-BridgeStartupPreflight
    if ($prior.Task -and $prior.Task.State -ne 'Disabled') { Unregister-ScheduledTask -TaskName $taskName -TaskPath '\' -Confirm:$false -ErrorAction Stop }
  }
  if (Get-BridgeOwnedStartupShortcut $daemonShortcut $daemonArgs $launcherDaemonArgs) {
    Remove-Item -LiteralPath $daemonShortcut -Force -ErrorAction Stop
  }
  Write-Host "Removed only verified daemon startup registrations. User data in $InstallDir, other shortcuts and standalone processes were left untouched."
  exit 0
}
if (-not $NoPersist) {
  $null = Select-BridgeInstallerStartup (Assert-BridgeStartupPreflight)
}

Assert-BridgePayloadUpdateAllowed

function Move-BridgeFileAtomic {
  param(
    [Parameter(Mandatory = $true)][string]$SourcePath,
    [Parameter(Mandatory = $true)][string]$DestinationPath,
    [int]$MaxRetries = 10
  )
  if (-not ('AgentContinue.NativeFileOps' -as [type])) {
    Add-Type -Namespace 'AgentContinue' -Name 'NativeFileOps' -MemberDefinition @'
      [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
      public static extern bool MoveFileExW(string lpExistingFileName, string lpNewFileName, uint dwFlags);
      [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
      public static extern uint GetLongPathNameW(string lpszShortPath, System.Text.StringBuilder lpszLongPath, uint cchBuffer);
'@
  }
  if (Test-Path -LiteralPath $DestinationPath) {
    $dstItem = Get-Item -LiteralPath $DestinationPath -Force -ErrorAction Stop
    if ($dstItem -isnot [IO.FileInfo] -or ($dstItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Atomic target is not a regular file: $DestinationPath"
    }
  }
  $flags = [uint32](0x1 -bor 0x8)
  for ($attempt = 0; $attempt -le $MaxRetries; $attempt++) {
    if ([AgentContinue.NativeFileOps]::MoveFileExW($SourcePath, $DestinationPath, $flags)) {
      return
    }
    $winErr = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    $retryable = ($winErr -in 5, 32, 33)
    if (-not $retryable -or $attempt -eq $MaxRetries) {
      throw "MoveFileExW failed for $DestinationPath (Win32 error $winErr)."
    }
    Start-Sleep -Milliseconds (20 + ($attempt * 20))
  }
}

function Assert-BridgeNonReparseDirectoryIfExists {
  param(
    [Parameter(Mandatory = $true)][string]$DirPath,
    [Parameter(Mandatory = $true)][string]$ErrorCode
  )
  if (Test-Path -LiteralPath $DirPath) {
    $item = Get-Item -LiteralPath $DirPath -Force -ErrorAction Stop
    if ($item -isnot [IO.DirectoryInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "${ErrorCode}: Directory '$DirPath' is not a regular directory or is a reparse point."
    }
  }
}

function Get-BridgeCanonicalDataDir {
  param([Parameter(Mandatory = $true)][string]$TargetInstallDir)
  if (-not ('AgentContinue.NativeFileOps' -as [type])) {
    Add-Type -Namespace 'AgentContinue' -Name 'NativeFileOps' -MemberDefinition @'
      [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
      public static extern bool MoveFileExW(string lpExistingFileName, string lpNewFileName, uint dwFlags);
      [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
      public static extern uint GetLongPathNameW(string lpszShortPath, System.Text.StringBuilder lpszLongPath, uint cchBuffer);
'@
  }
  $resolved = [IO.Path]::GetFullPath($TargetInstallDir)
  $current = $resolved
  $suffix = [Collections.Generic.List[string]]::new()
  for ($depth = 0; $depth -lt 32; $depth++) {
    if (Test-Path -LiteralPath $current) {
      $sb = New-Object Text.StringBuilder 32768
      $len = [AgentContinue.NativeFileOps]::GetLongPathNameW($current, $sb, [uint32]$sb.Capacity)
      if ($len -gt 0 -and $len -lt $sb.Capacity) {
        $longBase = $sb.ToString()
        $resolved = $longBase
        for ($i = $suffix.Count - 1; $i -ge 0; $i--) {
          $resolved = Join-Path $resolved $suffix[$i]
        }
      }
      break
    }
    $parent = [IO.Path]::GetDirectoryName($current)
    if (-not $parent -or $parent -eq $current) { break }
    $suffix.Add([IO.Path]::GetFileName($current))
    $current = $parent
  }
  $root = [IO.Path]::GetPathRoot($resolved)
  if ($resolved -ine $root) { $resolved = $resolved.TrimEnd([char]'\') }
  return $resolved.ToLowerInvariant()
}

function Get-BridgeInstanceFencePipeName {
  param(
    [Parameter(Mandatory = $true)][string]$TargetInstallDir,
    [string]$Scope = 'install'
  )
  $canonical = Get-BridgeCanonicalDataDir -TargetInstallDir $TargetInstallDir
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $digest = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($canonical))).Replace('-', '').ToLowerInvariant()
  } finally { $sha.Dispose() }
  return "AgentContinueBridge.$Scope.$($digest.Substring(0, 24))"
}

function Enter-BridgeInstallFence {
  param([Parameter(Mandatory = $true)][string]$TargetInstallDir)
  Assert-BridgeNonReparseDirectoryIfExists -DirPath $TargetInstallDir -ErrorCode 'BRIDGE_INSTALL_DIR_INVALID'
  New-Item -ItemType Directory -Path $TargetInstallDir -Force | Out-Null
  $pipeName = Get-BridgeInstanceFencePipeName -TargetInstallDir $TargetInstallDir -Scope 'install'
  $pipeStream = $null
  $lockStream = $null
  try {
    $pipeStream = New-Object IO.Pipes.NamedPipeServerStream(
      $pipeName,
      [IO.Pipes.PipeDirection]::InOut,
      1,
      [IO.Pipes.PipeTransmissionMode]::Byte,
      [IO.Pipes.PipeOptions]::None
    )
  } catch {
    throw 'BRIDGE_UPGRADE_IN_PROGRESS: Another Bridge installer or release switch is already running.'
  }
  $lockPath = Join-Path $TargetInstallDir 'install.lock'
  try {
    if (Test-Path -LiteralPath $lockPath) {
      $lockItem = Get-Item -LiteralPath $lockPath -Force -ErrorAction Stop
      if ($lockItem -isnot [IO.FileInfo] -or ($lockItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'BRIDGE_INSTALL_LOCK_INVALID: install.lock is not a regular file or is a reparse point.'
      }
    }
    $lockStream = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
  } catch {
    if ($pipeStream) { $pipeStream.Dispose() }
    if ($_.Exception.Message -match '^BRIDGE_INSTALL_LOCK_INVALID:') { throw }
    throw 'BRIDGE_UPGRADE_IN_PROGRESS: Another Bridge installer or release switch is already running.'
  }
  return @{ PipeStream = $pipeStream; LockStream = $lockStream; PipeName = $pipeName }
}

function Exit-BridgeInstallFence {
  param($Fence)
  if (-not $Fence) { return }
  if ($Fence.LockStream) { try { $Fence.LockStream.Dispose() } catch { } }
  if ($Fence.PipeStream) { try { $Fence.PipeStream.Dispose() } catch { } }
}

function Write-BridgeFileAtomic {
  param(
    [Parameter(Mandatory = $true)][string]$DestinationPath,
    [Parameter(Mandatory = $true)][byte[]]$Bytes
  )
  $parent = Split-Path -Parent $DestinationPath
  if ($parent) {
    Assert-BridgeNonReparseDirectoryIfExists -DirPath $parent -ErrorCode 'BRIDGE_ATOMIC_PARENT_INVALID'
    if (-not (Test-Path -LiteralPath $parent)) {
      New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
  }
  $tmpPath = "$DestinationPath.tmp.$PID.$([Guid]::NewGuid().ToString('N').Substring(0, 8))"
  try {
    $fs = [IO.File]::Open($tmpPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
      $fs.Write($Bytes, 0, $Bytes.Length)
      $fs.Flush($true)
    } finally {
      $fs.Dispose()
    }
    Move-BridgeFileAtomic -SourcePath $tmpPath -DestinationPath $DestinationPath
  } catch {
    if (Test-Path -LiteralPath $tmpPath) { Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue }
    throw
  }
}

function Read-BridgeReleasePointer {
  param(
    [Parameter(Mandatory = $true)][string]$TargetInstallDir,
    [string]$Filename = 'current-release.json'
  )
  $pointerPath = Join-Path $TargetInstallDir $Filename
  if (-not (Test-Path -LiteralPath $pointerPath)) {
    return @{ Exists = $false; Valid = $false; Pointer = $null; Error = 'not_found' }
  }
  try {
    $item = Get-Item -LiteralPath $pointerPath -Force -ErrorAction Stop
    if ($item -isnot [IO.FileInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -le 0 -or $item.Length -gt 8192) {
      return @{ Exists = $true; Valid = $false; Pointer = $null; Error = 'pointer_invalid_file' }
    }
    $stream = [IO.File]::Open($pointerPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    try {
      $reader = New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8, $true)
      try { $raw = $reader.ReadToEnd() } finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
    $parsed = ConvertFrom-Json -InputObject $raw -ErrorAction Stop
    $verOk = (($parsed.schemaVersion -is [int]) -or ($parsed.schemaVersion -is [long])) -and ($parsed.schemaVersion -eq 1)
    if (-not $parsed -or -not $verOk -or
        [string]$parsed.releaseId -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\z' -or
        [string]$parsed.relativeRoot -cne ('releases/' + $parsed.releaseId) -or
        [string]$parsed.manifestSha256 -cnotmatch '^[a-f0-9]{64}\z' -or
        -not ([string]$parsed.version).Trim()) {
      return @{ Exists = $true; Valid = $false; Pointer = $null; Error = 'pointer_invalid_fields' }
    }
    return @{ Exists = $true; Valid = $true; Pointer = $parsed; Error = $null }
  } catch {
    return @{ Exists = $true; Valid = $false; Pointer = $null; Error = 'pointer_corrupt' }
  }
}

function Test-BridgeImmutableRelease {
  param(
    [Parameter(Mandatory = $true)][string]$TargetInstallDir,
    [Parameter(Mandatory = $true)][string]$ReleaseId,
    [string]$ExpectedManifestSha256 = '',
    [string[]]$RequiredRelativeFiles = @()
  )
  if ($ReleaseId -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\z') {
    return @{ Ok = $false; Error = 'invalid_release_id' }
  }
  $releasesRoot = Join-Path $TargetInstallDir 'releases'
  if (-not (Test-Path -LiteralPath $releasesRoot)) { return @{ Ok = $false; Error = 'releases_root_missing' } }
  $rootItem = Get-Item -LiteralPath $releasesRoot -Force -ErrorAction SilentlyContinue
  if ($rootItem -isnot [IO.DirectoryInfo] -or ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    return @{ Ok = $false; Error = 'releases_root_invalid' }
  }
  $fullRoot = [IO.Path]::GetFullPath($releasesRoot).TrimEnd('\') + '\'
  $releaseDir = [IO.Path]::GetFullPath((Join-Path $releasesRoot $ReleaseId))
  if (-not $releaseDir.StartsWith($fullRoot, [StringComparison]::OrdinalIgnoreCase)) {
    return @{ Ok = $false; Error = 'release_dir_escape' }
  }
  $relItem = Get-Item -LiteralPath $releaseDir -Force -ErrorAction SilentlyContinue
  if ($relItem -isnot [IO.DirectoryInfo] -or ($relItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    return @{ Ok = $false; Error = 'release_dir_missing' }
  }
  $manifestPath = Join-Path $releaseDir 'release-manifest.json'
  if (-not (Test-Path -LiteralPath $manifestPath)) { return @{ Ok = $false; Error = 'manifest_missing' } }
  $mItem = Get-Item -LiteralPath $manifestPath -Force -ErrorAction SilentlyContinue
  if ($mItem -isnot [IO.FileInfo] -or ($mItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $mItem.Length -le 0 -or $mItem.Length -gt 65536) {
    return @{ Ok = $false; Error = 'manifest_invalid_file' }
  }
  try {
    $manifestBytes = [IO.File]::ReadAllBytes($manifestPath)
    if ($manifestBytes.Length -le 0 -or $manifestBytes.Length -gt 65536) {
      return @{ Ok = $false; Error = 'manifest_invalid_file' }
    }
    $shaM = [Security.Cryptography.SHA256]::Create()
    try {
      $actualManifestSha = [BitConverter]::ToString($shaM.ComputeHash($manifestBytes)).Replace('-', '').ToLowerInvariant()
    } finally { $shaM.Dispose() }
    if ($ExpectedManifestSha256 -and ($actualManifestSha -cne $ExpectedManifestSha256.ToLowerInvariant())) {
      return @{ Ok = $false; Error = 'manifest_hash_mismatch' }
    }
    $manifest = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($manifestBytes)) -ErrorAction Stop
  } catch {
    return @{ Ok = $false; Error = 'manifest_corrupt' }
  }
  $mVerOk = (($manifest.schemaVersion -is [int]) -or ($manifest.schemaVersion -is [long])) -and ($manifest.schemaVersion -eq 1)
  if (-not $manifest -or -not $mVerOk -or [string]$manifest.releaseId -cne $ReleaseId -or -not $manifest.files) {
    return @{ Ok = $false; Error = 'manifest_invalid' }
  }
  $fileProps = @($manifest.files.PSObject.Properties)
  if ($fileProps.Count -eq 0) { return @{ Ok = $false; Error = 'manifest_empty' } }
  $checked = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
  foreach ($req in $RequiredRelativeFiles) { [void]$checked.Add($req) }
  foreach ($prop in $fileProps) { [void]$checked.Add($prop.Name) }
  $fullRelPrefix = $releaseDir.TrimEnd('\') + '\'
  foreach ($rel in $checked) {
    if ($rel -match '^/|\\|:|\.\.' ) { return @{ Ok = $false; Error = 'manifest_bad_path' } }
    $hashProp = $manifest.files.PSObject.Properties[$rel]
    $expectedHash = if ($hashProp) { [string]$hashProp.Value } else { '' }
    if (-not $expectedHash -or $expectedHash -cnotmatch '^[a-f0-9]{64}\z') {
      return @{ Ok = $false; Error = 'manifest_missing_hash' }
    }
    $fullFile = [IO.Path]::GetFullPath((Join-Path $releaseDir ($rel -replace '/', '\')))
    if (-not $fullFile.StartsWith($fullRelPrefix, [StringComparison]::OrdinalIgnoreCase)) {
      return @{ Ok = $false; Error = 'release_file_escape' }
    }
    $walkDir = Split-Path -Parent $fullFile
    while ($walkDir -and $walkDir.Length -gt $releaseDir.Length) {
      $dItem = Get-Item -LiteralPath $walkDir -Force -ErrorAction SilentlyContinue
      if ($dItem -isnot [IO.DirectoryInfo] -or ($dItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        return @{ Ok = $false; Error = 'release_subdir_invalid' }
      }
      $walkDir = Split-Path -Parent $walkDir
    }
    $fItem = Get-Item -LiteralPath $fullFile -Force -ErrorAction SilentlyContinue
    if ($fItem -isnot [IO.FileInfo] -or ($fItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      return @{ Ok = $false; Error = 'release_file_missing' }
    }
    if ((Get-BridgeSha256 $fullFile) -cne $expectedHash) {
      return @{ Ok = $false; Error = 'release_file_hash_mismatch' }
    }
  }
  return @{ Ok = $true; ReleaseId = $ReleaseId; ReleaseDir = $releaseDir; Manifest = $manifest; ManifestSha256 = $actualManifestSha }
}

function Test-BridgeReadOnlyManifest($Manifest) {
  # Match the launcher's strict JSON number check, including property casing.
  $property = $Manifest.PSObject.Properties['workspacePolicyVersion']
  if (!$property -or $property.Name -cne 'workspacePolicyVersion') { return $false }
  $value = $property.Value
  return (($value -is [int] -or $value -is [long] -or $value -is [double] -or
      $value -is [decimal]) -and $value -eq 1)
}

function Install-BridgeTrustedShims {
  param(
    [Parameter(Mandatory = $true)][string]$SourceBridgeDir,
    [Parameter(Mandatory = $true)][string]$TargetLauncherDir
  )
  $supervisorShimFiles = @(
    'auto-update.mjs',
    'release-manager.mjs',
    'bridge-events.mjs',
    'mcp-security.mjs',
    'bridge-launcher.mjs'
  )
  $pairs = [Collections.Generic.List[object]]::new()
  $launcherPair = $null
  # Validate and read every trusted dependency before publishing any shim. The
  # launcher is replaced last so it can never activate ahead of its imports.
  foreach ($file in $supervisorShimFiles) {
    $source = Join-Path $SourceBridgeDir $file
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Required trusted supervisor shim missing or invalid: $file" }
    $item = Get-Item -LiteralPath $source -Force -ErrorAction Stop
    if ($item -isnot [IO.FileInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Required trusted supervisor shim missing or invalid: $file"
    }
    $pair = @{ Source = $source; Destination = (Join-Path $TargetLauncherDir $file); Bytes = [IO.File]::ReadAllBytes($source) }
    if ($file -eq 'bridge-launcher.mjs') { $launcherPair = $pair } else { $pairs.Add($pair) }
  }
  $mcpShim = Join-Path $SourceBridgeDir 'mcp-stdio-launcher.mjs'
  if (-not (Test-Path -LiteralPath $mcpShim -PathType Leaf)) { throw 'Required trusted supervisor shim missing or invalid: mcp-stdio-launcher.mjs' }
  $mcpItem = Get-Item -LiteralPath $mcpShim -Force -ErrorAction Stop
  if ($mcpItem -isnot [IO.FileInfo] -or ($mcpItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Required trusted supervisor shim missing or invalid: mcp-stdio-launcher.mjs'
  }
  $pairs.Add(@{ Source = $mcpShim; Destination = (Join-Path $TargetLauncherDir 'windows-full-mcp.mjs'); Bytes = [IO.File]::ReadAllBytes($mcpShim) })
  foreach ($file in @('Run-HiddenBridge.vbs', 'Launch-BridgeTray.ps1')) {
    $source = Join-Path $SourceBridgeDir $file
    if (Test-Path -LiteralPath $source -PathType Leaf) {
      $destinationName = if ($file -eq 'Run-HiddenBridge.vbs') { 'Launch-BridgeHidden.vbs' } else { $file }
      $pairs.Add(@{ Source = $source; Destination = (Join-Path $TargetLauncherDir $destinationName); Bytes = [IO.File]::ReadAllBytes($source) })
    }
  }
  $pairs.Add($launcherPair)
  Assert-BridgeNonReparseDirectoryIfExists -DirPath $TargetLauncherDir -ErrorCode 'BRIDGE_LAUNCHER_DIR_INVALID'
  if (-not (Test-Path -LiteralPath $TargetLauncherDir)) {
    New-Item -ItemType Directory -Path $TargetLauncherDir -Force | Out-Null
  }
  foreach ($pair in $pairs) {
    $sameBytes = $false
    if (Test-Path -LiteralPath $pair.Destination -PathType Leaf) {
      try { $sameBytes = (Get-BridgeSha256 $pair.Destination) -ceq (Get-BridgeSha256 $pair.Source) } catch { $sameBytes = $false }
    }
    if (-not $sameBytes) {
      Write-BridgeFileAtomic -DestinationPath $pair.Destination -Bytes $pair.Bytes
    }
  }
}

function Publish-BridgeImmutableRelease {
  param(
    [Parameter(Mandatory = $true)][string]$TargetInstallDir,
    [Parameter(Mandatory = $true)][string]$SourceBridgeDir,
    [Parameter(Mandatory = $true)][string]$SourceMcpPath,
    [Parameter(Mandatory = $true)][string[]]$BridgeFiles,
    [string]$Version = '6.8.7',
    [string]$ReleaseId = '',
    [string]$BundleSha256 = '',
    [scriptblock]$ObserveDaemon = $null,
    [scriptblock]$PreflightCheck = $null
  )
  $fence = Enter-BridgeInstallFence -TargetInstallDir $TargetInstallDir
  $stagingDir = $null

  try {
    if ($Version -cnotmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$') {
      throw 'BRIDGE_STAGE_INVALID_VERSION: The release version must use MAJOR.MINOR.PATCH without leading zeroes.'
    }
    $releasePolicy = $null
    $releasesRoot = Join-Path $TargetInstallDir 'releases'
    Assert-BridgeNonReparseDirectoryIfExists -DirPath $releasesRoot -ErrorCode 'BRIDGE_RELEASES_ROOT_INVALID'
    New-Item -ItemType Directory -Path $releasesRoot -Force | Out-Null
    $stagingParent = Join-Path $releasesRoot '.staging'
    Assert-BridgeNonReparseDirectoryIfExists -DirPath $stagingParent -ErrorCode 'BRIDGE_STAGING_ROOT_INVALID'
    New-Item -ItemType Directory -Path $stagingParent -Force | Out-Null
    $stagingDir = Join-Path $stagingParent ("stage-$PID-" + [Guid]::NewGuid().ToString('N').Substring(0, 12))
    New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null

    $stageBridge = Join-Path $stagingDir 'bridge'
    $stageMcpDir = Join-Path $stagingDir 'native\desktop-commander'
    New-Item -ItemType Directory -Path $stageBridge -Force | Out-Null
    New-Item -ItemType Directory -Path $stageMcpDir -Force | Out-Null

    $filesMap = [ordered]@{}
    $requiredRel = [Collections.Generic.List[string]]::new()
    $sortedBridgeFiles = [string[]]@($BridgeFiles)
    [Array]::Sort($sortedBridgeFiles, [StringComparer]::Ordinal)
    foreach ($file in $sortedBridgeFiles) {
      $srcPath = Join-Path $SourceBridgeDir $file
      if (-not (Test-Path -LiteralPath $srcPath -PathType Leaf)) {
        throw "Required Windows Bridge runtime file missing from bundle: $srcPath"
      }
      $dstPath = Join-Path $stageBridge $file
      [IO.File]::Copy($srcPath, $dstPath, $true)
      $relKey = "bridge/$file"
      $filesMap[$relKey] = Get-BridgeSha256 $dstPath
      $requiredRel.Add($relKey)
      if ($file -eq 'release-policy.json') {
        try { $releasePolicy = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($dstPath)) -ErrorAction Stop }
        catch { throw 'BRIDGE_STAGE_POLICY_INVALID: release-policy.json could not be parsed.' }
        $policyNames = @($releasePolicy.PSObject.Properties.Name | Sort-Object)
        if (-not $releasePolicy -or $releasePolicy -is [array] -or
            ($policyNames -join ',') -cne 'autoUpdateAllowMajor,requiresInstallerUpgrade,stateSchemaVersion' -or
            -not (($releasePolicy.stateSchemaVersion -is [int]) -or ($releasePolicy.stateSchemaVersion -is [long])) -or
            $releasePolicy.stateSchemaVersion -lt 1 -or
            $releasePolicy.autoUpdateAllowMajor -isnot [bool] -or
            $releasePolicy.requiresInstallerUpgrade -isnot [bool]) {
          throw 'BRIDGE_STAGE_POLICY_INVALID: release-policy.json failed schema validation.'
        }
      }
    }
    if ($null -eq $releasePolicy) { throw 'BRIDGE_STAGE_POLICY_MISSING: release-policy.json is required.' }
    if (-not (Test-Path -LiteralPath $SourceMcpPath -PathType Leaf)) {
      throw "Required Windows MCP runtime missing: $SourceMcpPath"
    }
    $stageMcpPath = Join-Path $stageMcpDir 'windows-full-mcp.mjs'
    [IO.File]::Copy($SourceMcpPath, $stageMcpPath, $true)
    $mcpRel = 'native/desktop-commander/windows-full-mcp.mjs'
    $filesMap[$mcpRel] = Get-BridgeSha256 $stageMcpPath
    $requiredRel.Add($mcpRel)

    # Hashes alone cannot distinguish a consistent bundle from mixed builds.
    $components = @(
      @{ Path = (Join-Path $stageBridge 'streamable-http-server.mjs'); Label = 'const BRIDGE_VERSION' }
      @{ Path = $stageMcpPath; Label = 'export const SERVER_VERSION' }
    )
    foreach ($component in $components) {
      $pattern = '(?m)^' + [regex]::Escape($component.Label) + '\s*=\s*([''"])(\d+\.\d+\.\d+)\1\s*;?[ \t]*\r?$'
      $labels = [regex]::Matches([IO.File]::ReadAllText($component.Path), $pattern)
      if ($labels.Count -ne 1 -or $labels[0].Groups[2].Value -cne $Version) {
        throw "BRIDGE_VERSION_MISMATCH: $($component.Label) must uniquely declare $Version"
      }
    }

    $effectiveReleaseId = $ReleaseId
    if (-not $effectiveReleaseId) {
      $digestHex = ''
      if ($BundleSha256 -and $BundleSha256.Trim().ToLowerInvariant() -cmatch '^[a-f0-9]{64}\z') {
        $digestHex = $BundleSha256.Trim().ToLowerInvariant()
      } else {
        $sortedKeys = [string[]]@($filesMap.Keys)
        [Array]::Sort($sortedKeys, [StringComparer]::Ordinal)
        $canonicalLines = ($sortedKeys | ForEach-Object { "${_}:$($filesMap[$_])" }) -join "`n"
        $sha = [Security.Cryptography.SHA256]::Create()
        try {
          $digestHex = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($canonicalLines))).Replace('-', '').ToLowerInvariant()
        } finally { $sha.Dispose() }
      }
      $cleanVer = ($Version.Trim() -replace '[^A-Za-z0-9._-]', '-')
      if ($cleanVer.Length -gt 32) { $cleanVer = $cleanVer.Substring(0, 32) }
      if (-not $cleanVer) { $cleanVer = '0.0.0' }
      $effectiveReleaseId = "$cleanVer-$($digestHex.Substring(0, 12))"
    }
    if ($effectiveReleaseId -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\z') {
      throw "BRIDGE_STAGE_INVALID_RELEASE_ID: $effectiveReleaseId"
    }

    $policyMarker = '(?m)^export const WORKSPACE_READ_ONLY_V1 = true;\r?$'
    $supportsReadOnly = [IO.File]::ReadAllText($stageMcpPath) -cmatch $policyMarker -and
      [IO.File]::ReadAllText((Join-Path $stageBridge 'windows-bridge-cli.mjs')) -cmatch $policyMarker
    $manifestObj = [ordered]@{
      schemaVersion = 1
      releaseId     = $effectiveReleaseId
      version       = $Version
      capability    = 'immutable-release-v1'
      bundleSha256  = if ($BundleSha256 -and $BundleSha256.Trim().ToLowerInvariant() -cmatch '^[a-f0-9]{64}\z') { $BundleSha256.Trim().ToLowerInvariant() } else { '' }
      stateSchemaVersion = $releasePolicy.stateSchemaVersion
      autoUpdateAllowMajor = $releasePolicy.autoUpdateAllowMajor
      requiresInstallerUpgrade = $releasePolicy.requiresInstallerUpgrade
      releasePolicySha256 = $filesMap['bridge/release-policy.json']
      files         = $filesMap
    }
    if ($supportsReadOnly) { $manifestObj['workspacePolicyVersion'] = 1 }
    $manifestJson = ($manifestObj | ConvertTo-Json -Depth 5) + "`n"
    $manifestBytes = [Text.UTF8Encoding]::new($false).GetBytes($manifestJson)
    $stageManifestPath = Join-Path $stagingDir 'release-manifest.json'
    [IO.File]::WriteAllBytes($stageManifestPath, $manifestBytes)

    $finalDir = Join-Path $releasesRoot $effectiveReleaseId
    $reused = $false
    if (Test-Path -LiteralPath $finalDir) {
      $existingCheck = Test-BridgeImmutableRelease -TargetInstallDir $TargetInstallDir -ReleaseId $effectiveReleaseId -RequiredRelativeFiles $requiredRel.ToArray()
      if (-not $existingCheck.Ok) {
        throw "BRIDGE_RELEASE_INTEGRITY_MISMATCH: Existing release '$effectiveReleaseId' failed verification ($($existingCheck.Error))."
      }
      foreach ($rel in $requiredRel) {
        $existingProp = $existingCheck.Manifest.files.PSObject.Properties[$rel]
        $existingVal = if ($existingProp) { [string]$existingProp.Value } else { '' }
        if ($existingVal -cne [string]$filesMap[$rel]) {
          throw "BRIDGE_RELEASE_INTEGRITY_MISMATCH: Existing release '$effectiveReleaseId' differs on $rel."
        }
      }
      $reused = $true
      $verified = $existingCheck
    } else {
      [IO.Directory]::Move($stagingDir, $finalDir)
      $verified = Test-BridgeImmutableRelease -TargetInstallDir $TargetInstallDir -ReleaseId $effectiveReleaseId -RequiredRelativeFiles $requiredRel.ToArray()
      if (-not $verified.Ok) {
        throw "BRIDGE_RELEASE_VERIFY_FAILED: $($verified.Error)"
      }
    }

    if ($WorkspaceReadOnly -and !(Test-BridgeReadOnlyManifest $verified.Manifest)) {
      throw 'BRIDGE_WORKSPACE_UPGRADE_REQUIRED'
    }
    $targetLauncherDir = Join-Path $TargetInstallDir 'launcher'
    Install-BridgeTrustedShims -SourceBridgeDir (Join-Path $verified.ReleaseDir 'bridge') -TargetLauncherDir $targetLauncherDir

    $priorRead = Read-BridgeReleasePointer -TargetInstallDir $TargetInstallDir -Filename 'current-release.json'
    if ($priorRead.Exists -and -not $priorRead.Valid) {
      throw "BRIDGE_POINTER_CORRUPT: Existing current-release.json is invalid ($($priorRead.Error))."
    }
    $priorPointer = if ($priorRead.Valid) { $priorRead.Pointer } else { $null }
    $priorPrevRead = Read-BridgeReleasePointer -TargetInstallDir $TargetInstallDir -Filename 'previous-release.json'
    $priorPreviousPointer = if ($priorPrevRead.Valid) { $priorPrevRead.Pointer } else { $null }
    $currentPath = Join-Path $TargetInstallDir 'current-release.json'
    $previousPath = Join-Path $TargetInstallDir 'previous-release.json'
    $previousUpdated = [bool]($priorPointer -and ([string]$priorPointer.releaseId -cne $effectiveReleaseId))
    # A second staged upgrade must not displace the still-running fallback.
    if ($previousUpdated -and $ObserveDaemon) {
      $live = & $ObserveDaemon
      if ($live.State -ne 'Absent') {
        if ($live.State -ne 'Authenticated' -or -not $live.ReleaseId -or
            ($live.ReleaseId -cne $priorPointer.releaseId -and
              (-not $priorPreviousPointer -or $live.ReleaseId -cne $priorPreviousPointer.releaseId))) {
          throw 'BRIDGE_ROLLBACK_IDENTITY_UNVERIFIED'
        }
        $previousUpdated = $live.ReleaseId -ceq $priorPointer.releaseId
      }
    }
    $fallback = if ($previousUpdated) { $priorPointer } else { $priorPreviousPointer }
    if ($fallback -and $fallback.releaseId -cne $effectiveReleaseId) {
      $fallbackCheck = Test-BridgeImmutableRelease -TargetInstallDir $TargetInstallDir -ReleaseId $fallback.releaseId -ExpectedManifestSha256 $fallback.manifestSha256
      if (-not $fallbackCheck.Ok) {
        throw "BRIDGE_ROLLBACK_UNVERIFIED: Cannot publish with invalid fallback ($($fallbackCheck.Error))."
      }
    }
    if ($previousUpdated) {
      if ($priorPrevRead.Exists -and -not $priorPrevRead.Valid) {
        throw 'BRIDGE_POINTER_CORRUPT: Existing previous-release.json is invalid; refusing to overwrite.'
      }
      $prevBytes = [Text.UTF8Encoding]::new($false).GetBytes((($priorPointer | ConvertTo-Json -Depth 5) + "`n"))
      Write-BridgeFileAtomic -DestinationPath $previousPath -Bytes $prevBytes
    }

    function Restore-PublishedPointer([string]$Filename, $Expected) {
      try {
        $target = Join-Path $TargetInstallDir $Filename
        if ($Expected) {
          $bytes = [Text.UTF8Encoding]::new($false).GetBytes((($Expected | ConvertTo-Json -Depth 5) + "`n"))
          Write-BridgeFileAtomic -DestinationPath $target -Bytes $bytes
        } else {
          [IO.File]::Delete($target)
        }
        $observed = Read-BridgeReleasePointer -TargetInstallDir $TargetInstallDir -Filename $Filename
        if ($Expected) {
          if ($observed.Valid -and $observed.Pointer.releaseId -ceq $Expected.releaseId -and
              $observed.Pointer.manifestSha256 -ceq $Expected.manifestSha256) { return }
        } elseif (-not $observed.Exists) { return }
      } catch {
        # Keep filesystem paths out of the reported failure.
      }
      throw "BRIDGE_RELEASE_ROLLBACK_FAILED: Could not confirm restoration of $Filename."
    }

    $nextPointer = [ordered]@{
      schemaVersion  = 1
      releaseId      = $effectiveReleaseId
      version        = $Version
      capability     = 'immutable-release-v1'
      bundleSha256   = if ($BundleSha256 -and $BundleSha256.Trim().ToLowerInvariant() -cmatch '^[a-f0-9]{64}\z') { $BundleSha256.Trim().ToLowerInvariant() } else { '' }
      relativeRoot   = "releases/$effectiveReleaseId"
      manifestSha256 = $verified.ManifestSha256
      minNodeMajor   = 22
      activatedAt    = [DateTimeOffset]::UtcNow.ToString('o')
    }
    $nextBytes = [Text.UTF8Encoding]::new($false).GetBytes((($nextPointer | ConvertTo-Json -Depth 5) + "`n"))
    try {
      Write-BridgeFileAtomic -DestinationPath $currentPath -Bytes $nextBytes
    } catch {
      if ($previousUpdated) { Restore-PublishedPointer 'previous-release.json' $priorPreviousPointer }
      throw
    }

    $preflightError = $null
    try {
      $postCheck = Test-BridgeImmutableRelease -TargetInstallDir $TargetInstallDir -ReleaseId $effectiveReleaseId -ExpectedManifestSha256 $verified.ManifestSha256 -RequiredRelativeFiles $requiredRel.ToArray()
      if (-not $postCheck.Ok) {
        throw "post_activation_integrity_failed:$($postCheck.Error)"
      }
      if ($null -ne $PreflightCheck) {
        $cbRes = & $PreflightCheck @{
          InstallDir   = $TargetInstallDir
          ReleaseId    = $effectiveReleaseId
          ReleaseDir   = $verified.ReleaseDir
          Pointer      = $nextPointer
          PriorPointer = $priorPointer
        }
        # A pipeline can emit multiple values. Never treat diagnostic output as success.
        $approved = $cbRes
        if ($cbRes -is [System.Collections.IDictionary]) {
          $approved = $cbRes['ok']
        } elseif ($cbRes -is [pscustomobject] -and $cbRes.PSObject.Properties['ok']) {
          $approved = $cbRes.ok
        }
        if ($approved -isnot [bool] -or !$approved) {
          throw 'preflight_callback_not_confirmed'
        }
      }
    } catch {
      $preflightError = $_.Exception.Message
    }

    if ($preflightError) {
      # Preserve the last usable fallback until current is confirmed restored.
      Restore-PublishedPointer 'current-release.json' $priorPointer
      if ($previousUpdated) {
        Restore-PublishedPointer 'previous-release.json' $priorPreviousPointer
      }
      $rolledTarget = if ($priorPointer) { [string]$priorPointer.releaseId } else { 'none' }
      throw "BRIDGE_RELEASE_PREFLIGHT_FAILED: $preflightError (rolled back current-release.json to $rolledTarget)."
    }

    return @{
      Ok                = $true
      Reused            = $reused
      ReleaseId         = $effectiveReleaseId
      ReleaseDir        = $verified.ReleaseDir
      PreviousReleaseId = if ($previousUpdated) { [string]$priorPointer.releaseId } elseif ($priorPreviousPointer) { [string]$priorPreviousPointer.releaseId } else { $null }
      Pointer           = $nextPointer
    }
  } finally {
    if ($stagingDir -and (Test-Path -LiteralPath $stagingDir)) {
      Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    Exit-BridgeInstallFence $fence
  }
}

function Restore-BridgePreviousRelease {
  param(
    [Parameter(Mandatory = $true)][string]$TargetInstallDir,
    [string[]]$RequiredRelativeFiles = @(),
    [string]$ExpectedCurrent = '',
    [string]$ExpectedPrevious = '',
    [switch]$FailedColdLaunch
  )
  $fence = Enter-BridgeInstallFence -TargetInstallDir $TargetInstallDir
  try {
    $prevRead = Read-BridgeReleasePointer -TargetInstallDir $TargetInstallDir -Filename 'previous-release.json'
    if (-not $prevRead.Exists -or -not $prevRead.Valid) {
      throw "BRIDGE_ROLLBACK_UNAVAILABLE: previous-release.json is missing or invalid ($($prevRead.Error))."
    }
    $targetId = [string]$prevRead.Pointer.releaseId
    $verified = Test-BridgeImmutableRelease -TargetInstallDir $TargetInstallDir -ReleaseId $targetId -ExpectedManifestSha256 ([string]$prevRead.Pointer.manifestSha256) -RequiredRelativeFiles $RequiredRelativeFiles
    if (-not $verified.Ok) {
      throw "BRIDGE_ROLLBACK_UNVERIFIED: Previous release '$targetId' failed integrity verification ($($verified.Error))."
    }
    if ($WorkspaceReadOnly -and !(Test-BridgeReadOnlyManifest $verified.Manifest)) {
      throw 'BRIDGE_ROLLBACK_WORKSPACE_INCOMPATIBLE'
    }
    $curRead = Read-BridgeReleasePointer -TargetInstallDir $TargetInstallDir -Filename 'current-release.json'
    if ($ExpectedCurrent -and (!$curRead.Valid -or $curRead.Pointer.releaseId -cne $ExpectedCurrent -or
        $targetId -cne $ExpectedPrevious -or $targetId -ceq $ExpectedCurrent)) {
      throw 'BRIDGE_ROLLBACK_STALE: Release selection changed before recovery.'
    }
    $displaced = if ($curRead.Valid -and ([string]$curRead.Pointer.releaseId -cne $targetId)) { $curRead.Pointer } else { $null }
    $currentPath = Join-Path $TargetInstallDir 'current-release.json'
    $previousPath = Join-Path $TargetInstallDir 'previous-release.json'
    $restored = [ordered]@{
      schemaVersion  = 1
      releaseId      = $targetId
      version        = [string]$prevRead.Pointer.version
      capability     = [string]$prevRead.Pointer.capability
      bundleSha256   = [string]$prevRead.Pointer.bundleSha256
      relativeRoot   = "releases/$targetId"
      manifestSha256 = $verified.ManifestSha256
      minNodeMajor   = 22
      activatedAt    = [DateTimeOffset]::UtcNow.ToString('o')
    }
    Write-BridgeFileAtomic -DestinationPath $currentPath -Bytes ([Text.UTF8Encoding]::new($false).GetBytes((($restored | ConvertTo-Json -Depth 5) + "`n")))
    # A failed launch is not a usable fallback. Keep the verified previous pointer
    # until the next distinct activation, rather than swapping in the failed build.
    if ($displaced -and -not $FailedColdLaunch) {
      Write-BridgeFileAtomic -DestinationPath $previousPath -Bytes ([Text.UTF8Encoding]::new($false).GetBytes((($displaced | ConvertTo-Json -Depth 5) + "`n")))
    }
    return @{ Ok = $true; ActiveReleaseId = $targetId; DisplacedReleaseId = if ($displaced) { [string]$displaced.releaseId } else { $null } }
  } finally {
    Exit-BridgeInstallFence $fence
  }
}

Write-BridgeInstallLog "Resolved Node.js executable: $nodeExe"

$bridgeFiles = @(
  'auto-update.mjs',
  'bridge-events.mjs',
  'bridge-launcher.mjs',
  'continuity-diagnostics.mjs',
  'extension-pairing.mjs',
  'mcp-security.mjs',
  'mcp-stdio-launcher.mjs',
  'oauth-server.mjs',
  'one-click-engine.mjs',
  'public-endpoint.mjs',
  'release-manager.mjs',
  'release-policy.json',
  'streamable-http-server.mjs',
  'tunnel-supervisor.mjs',
  'upstream-mcp-federation.mjs',
  'worker-relay-client.mjs',
  'windows-bridge-cli.mjs',
  'AgentContinueBridgeTray.ps1',
  'Install-WindowsBridge.ps1',
  'Launch-BridgeTray.ps1',
  'Run-HiddenBridge.vbs'
)
$mcpSrc = Join-Path $repoRoot 'native\desktop-commander\windows-full-mcp.mjs'
if (-not (Test-Path -LiteralPath $mcpSrc)) {
  $mcpSrc = Join-Path $appDir 'native\desktop-commander\windows-full-mcp.mjs'
}
if (-not (Test-Path -LiteralPath $mcpSrc)) {
  throw "Required Windows MCP runtime missing: $mcpSrc"
}

$publishedRelease = Publish-BridgeImmutableRelease -TargetInstallDir $InstallDir -SourceBridgeDir $scriptRoot -SourceMcpPath $mcpSrc -BridgeFiles $bridgeFiles -Version '6.8.7' -ObserveDaemon {
  Get-BridgeDaemonObservation -DataDir $InstallDir -RequestedPort $Port
}
Write-BridgeInstallLog "Published immutable release $($publishedRelease.ReleaseId) (reused=$($publishedRelease.Reused), prev=$($publishedRelease.PreviousReleaseId)) and updated current-release.json atomically."

function Publish-BridgeCompatibilityTree {
  param([string]$TargetInstallDir, [string]$ReleaseRoot, [string[]]$BridgeFiles)
  $destination = Join-Path $TargetInstallDir 'app'
  if (Test-Path -LiteralPath $destination) { return $false }
  $stagingRoot = [IO.Path]::GetFullPath((Join-Path $TargetInstallDir '.staging'))
  Assert-BridgeNonReparseDirectoryIfExists -DirPath $stagingRoot -ErrorCode 'BRIDGE_COMPAT_STAGING_INVALID'
  $stageName = 'compat-' + [Guid]::NewGuid().ToString('N')
  $stage = [IO.Path]::GetFullPath((Join-Path $stagingRoot $stageName))
  $stageBridge = Join-Path $stage 'bridge'
  $mcpRelative = 'native\desktop-commander'
  $stageMcp = Join-Path $stage $mcpRelative
  try {
    New-Item -ItemType Directory -Path $stageBridge,$stageMcp -Force -ErrorAction Stop | Out-Null
    foreach ($file in $BridgeFiles) {
      Copy-Item -LiteralPath (Join-Path (Join-Path $ReleaseRoot 'bridge') $file) -Destination (Join-Path $stageBridge $file) -ErrorAction Stop
    }
    Copy-Item -LiteralPath (Join-Path (Join-Path $ReleaseRoot $mcpRelative) 'windows-full-mcp.mjs') -Destination $stageMcp -ErrorAction Stop
    try { [IO.Directory]::Move($stage, $destination) }
    catch [IO.IOException] {
      if (Test-Path -LiteralPath $destination) { return $false }
      throw
    }
    return $true
  } finally {
    if ([IO.Path]::GetDirectoryName($stage) -ieq $stagingRoot -and
        [IO.Path]::GetFileName($stage) -ceq $stageName) {
      $stageItem = Get-Item -LiteralPath $stage -Force -ErrorAction SilentlyContinue
      if ($stageItem -is [IO.DirectoryInfo] -and -not ($stageItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

# Do not overwrite a compatibility tree that a legacy startup action can open.
$preMirrorObs = Get-BridgeDaemonObservation -DataDir $InstallDir -RequestedPort $Port
$publishedRoot = Join-Path (Join-Path $InstallDir 'releases') $publishedRelease.ReleaseId
if ($preMirrorObs.State -eq 'Absent' -and (Publish-BridgeCompatibilityTree -TargetInstallDir $InstallDir -ReleaseRoot $publishedRoot -BridgeFiles $bridgeFiles)) {
  Write-BridgeInstallLog 'Published a complete compatibility tree for this new installation.'
} else {
  Write-BridgeInstallLog 'Left the existing compatibility tree and any live daemon untouched. The prepared release is selected by the immutable launcher only.'
}

$effectivePair = if ($PairCode) { $PairCode.Trim() } elseif ($env:AC_PAIR) { $env:AC_PAIR.Trim() } else { '' }
if ($effectivePair.Length -ge 16) {
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hashBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($effectivePair))
    $codeHash = ([BitConverter]::ToString($hashBytes) -replace '-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
  $pairingJson = (@{
    codeSha256 = $codeHash
    createdAt  = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  } | ConvertTo-Json -Compress) + "`n"
  $pairingPath = Join-Path $InstallDir 'extension-pairing.json'
  [System.IO.File]::WriteAllText($pairingPath, $pairingJson, [System.Text.UTF8Encoding]::new($false))
  $env:AC_PAIR = $null
  Write-Host 'Wrote one-time browser extension pairing challenge (SHA-256 hash only).'
  Write-BridgeInstallLog 'Wrote extension-pairing.json pairing challenge.'
}
$env:AC_PAIR = $null

function New-BridgeStartupShortcut {
  if (Get-BridgeOwnedStartupShortcut $daemonShortcut $daemonArgs $launcherDaemonArgs) { return }
  if (-not $launcherDaemonArgs -or -not $launcherCliEntry -or -not $launcherVbs -or
      -not (Test-Path -LiteralPath $launcherCliEntry -PathType Leaf) -or
      -not (Test-Path -LiteralPath $launcherVbs -PathType Leaf)) {
    throw 'BRIDGE_IMMUTABLE_LAUNCHER_MISSING: Cannot register startup without the immutable launcher.'
  }
  $wsh = New-Object -ComObject WScript.Shell
  $sc = $wsh.CreateShortcut($daemonShortcut)
  $sc.TargetPath = $wscriptExe
  $sc.Arguments = $launcherDaemonArgs
  $sc.WorkingDirectory = $InstallDir
  $sc.WindowStyle = 7
  $sc.Save()
}

function Invoke-BridgeStartupShortcutFallback {
  try {
    $existingTask = Get-BridgeRootStartupTask
  } catch {
    throw ('Windows Bridge Startup shortcut was not created: ' + $_.Exception.Message)
  }
  if ($existingTask) {
    throw 'Windows Bridge Startup shortcut was not created: the exact root scheduled task still exists.'
  }
  New-BridgeStartupShortcut
  Assert-BridgeStartupShortcutPresent
  Write-Host 'Verified current-user Startup shortcut after scheduled task registration failed.'
  Write-BridgeInstallLog 'Verified the current-user Startup shortcut and exact root task absence after registration failure.' 'WARN'
}

function Register-BridgeTrayShortcut {
  param([int]$LivePort)
  if ($NoTray) { return $null }
  $trayEngine = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $legacyTrayScript = Join-Path $bridgeDst 'AgentContinueBridgeTray.ps1'
  $legacyTrayArgs = '//B //NoLogo "{0}" "{1}" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{2}" -Port {3} -DataDir "{4}"' -f $hiddenLauncher,$trayEngine,$legacyTrayScript,$LivePort,$InstallDir
  $launcherTrayScript = Join-Path $launcherDir 'Launch-BridgeTray.ps1'
  $launcherTrayArgs = '//B //NoLogo "{0}" "{1}" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{2}" -Port {3} -DataDir "{4}"' -f $launcherVbs,$trayEngine,$launcherTrayScript,$LivePort,$InstallDir
  $useLauncherTray = (Test-Path -LiteralPath $launcherTrayScript -PathType Leaf) -and (Test-Path -LiteralPath $launcherVbs -PathType Leaf)
  $preferredTrayArgs = if ($useLauncherTray) { $launcherTrayArgs } else { $legacyTrayArgs }
  $alternateTrayArgs = if ($useLauncherTray) { $legacyTrayArgs } else { $launcherTrayArgs }
  if (-not $NoPersist) {
    try {
      if (-not (Get-BridgeOwnedStartupShortcut $trayShortcut $preferredTrayArgs $alternateTrayArgs)) {
        $wsh = New-Object -ComObject WScript.Shell
        $sc = $wsh.CreateShortcut($trayShortcut)
        $sc.TargetPath = $wscriptExe
        $sc.Arguments = $preferredTrayArgs
        $sc.WorkingDirectory = $InstallDir
        $sc.WindowStyle = 7
        $sc.Save()
        Write-Host "Registered System Tray auto-start: $trayShortcut"
      }
    } catch { Write-Warning ('Tray startup not changed: ' + $_.Exception.Message) }
  }
  return $preferredTrayArgs
}

function Write-BridgeActivationLog([string]$Prepared, [string]$Running) {
  if ($Running -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\z') {
    Write-BridgeInstallLog 'Activation=Unverified; running release identity unavailable.' 'WARN'
  } elseif ($Running -cne $Prepared) {
    Write-BridgeInstallLog 'Activation=Pending; different release still running. Recheck after next daemon start.' 'WARN'
  } else {
    Write-BridgeInstallLog 'Activation=Matched; running release matches prepared release.' 'INFO'
  }
}

function Start-BridgeDaemonWithVerifiedIdentity {
  param([Parameter(Mandatory)][string]$ExpectedReleaseId, [string]$FallbackReleaseId = '')
  if ($ExpectedReleaseId -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\z') { throw 'Invalid prepared Bridge release ID.' }
  if ($Port -lt 1024 -or $Port -gt 65535) { throw 'Invalid Windows Bridge port.' }
  $before = Get-BridgeDaemonObservation -DataDir $InstallDir -RequestedPort $Port
  if ($before.State -eq 'Paused') {
    throw 'BRIDGE_UPGRADE_PAUSED: The existing Bridge is paused (Kill Switch HTTP 423). Resume or stop it through verified operator controls before upgrading.'
  }
  if ($before.State -notin 'Absent','Authenticated') {
    $safeReason = if ($before.Reason -is [string] -and $before.Reason -cmatch '^[A-Za-z0-9_.:-]{1,64}\z') { $before.Reason } else { 'unknown' }
    throw "An existing Windows Bridge listener or runtime could not be identified (Reason=$safeReason); no daemon was launched."
  }
  $startup = Assert-BridgeStartupPreflight
  if ($before.State -eq 'Absent' -and $startup.Task -and $startup.Task.State -in 'Running','Queued') {
    throw 'The existing root scheduled task is already active; no second daemon was launched.'
  }
  $current = Get-BridgeDaemonObservation -DataDir $InstallDir -RequestedPort $Port
  if ($current.State -eq 'Paused') {
    throw 'BRIDGE_UPGRADE_PAUSED: The existing Bridge is paused (Kill Switch HTTP 423). Resume or stop it through verified operator controls before upgrading.'
  }
  if (-not (Test-BridgeSameDaemonObservation $before $current)) {
    if ($current.State -notin 'Absent','Authenticated') {
      $safeReason = if ($current.Reason -is [string] -and $current.Reason -cmatch '^[A-Za-z0-9_.:-]{1,64}\z') { $current.Reason } else { 'unknown' }
      throw "BRIDGE_UPGRADE_RUNTIME_CHANGED: The Windows Bridge runtime changed during startup inspection (Reason=$safeReason); no daemon was launched."
    }
    throw 'The Windows Bridge runtime changed during startup inspection; no daemon was launched.'
  }
  if ($current.State -eq 'Authenticated') {
    return @{Origin='reused'; Port=$current.Port; Data=$current.Data; ReleaseId=$current.ReleaseId}
  }
  # Capture the trusted supervisor; readiness must authenticate its separately reported child.
  if (-not $launcherArgLine -or -not $launcherCliEntry -or -not (Test-Path -LiteralPath $launcherCliEntry -PathType Leaf)) {
    throw 'BRIDGE_IMMUTABLE_LAUNCHER_MISSING: Cannot verify a new Bridge launch without the immutable launcher. No daemon was launched.'
  }
  $launched = Start-Process -FilePath $nodeExe -ArgumentList $launcherArgLine -WorkingDirectory $InstallDir -WindowStyle Hidden -PassThru -ErrorAction Stop
  if (-not $launched -or -not $launched.Id) { throw 'The Windows Bridge supervisor process could not be captured; no launch was verified.' }
  for ($attempt = 0; $attempt -lt 16; $attempt++) {
    if ($launched.HasExited) { break }
    $after = Get-BridgeDaemonObservation -DataDir $InstallDir -RequestedPort $Port -ExpectedSupervisorPid $launched.Id
    if ($after.State -eq 'Authenticated' -and $after.SupervisorPid -eq $launched.Id -and -not $launched.HasExited) {
      if ($after.ReleaseId -cne $ExpectedReleaseId) {
        throw 'BRIDGE_LAUNCHED_RELEASE_UNVERIFIED: The new Bridge did not report the prepared release ID. The process was left untouched; cold start and hosted readiness were not verified.'
      }
      return @{Origin='launched'; Port=$after.Port; Data=$after.Data; ReleaseId=$after.ReleaseId}
    }
    Start-Sleep -Milliseconds 400
  }
  if ($FallbackReleaseId -and $FallbackReleaseId -cne $ExpectedReleaseId -and
      $launched.HasExited -and $null -ne $launched.ExitCode -and $launched.ExitCode -ne 0) {
    $observed = Get-BridgeDaemonObservation -DataDir $InstallDir -RequestedPort $Port
    $startup = Assert-BridgeStartupPreflight
    if ($observed.State -eq 'Absent' -and !($startup.Task -and $startup.Task.State -in 'Running','Queued')) {
      $restored = Restore-BridgePreviousRelease -TargetInstallDir $InstallDir -ExpectedCurrent $ExpectedReleaseId -ExpectedPrevious $FallbackReleaseId -FailedColdLaunch
      # No fallback argument on retry: never oscillate between two failing releases.
      $retry = Start-BridgeDaemonWithVerifiedIdentity -ExpectedReleaseId $restored.ActiveReleaseId
      if ($retry.ReleaseId -cne $FallbackReleaseId) { throw 'BRIDGE_ROLLBACK_RUNTIME_UNVERIFIED' }
      $retry.Origin = 'recovered'
      return $retry
    }
  }
  throw 'The newly launched Windows Bridge daemon did not produce matching authenticated readiness; no launch was verified.'
}

# 2. Register OS-level persistent Windows Scheduled Task (AtLogOn Interactive in non-admin sessions when allowed; silent Startup .lnk fallback)
$taskRegistered = $false
if (-not $NoPersist) {
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -RestartCount 999 `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew

  $startupEvidence = Assert-BridgeStartupPreflight
  $startupChoice = Select-BridgeInstallerStartup $startupEvidence
  Assert-BridgeImmutableStartupTarget $startupEvidence $startupChoice
  if (-not $launcherCliEntry -or -not (Test-Path -LiteralPath $launcherCliEntry -PathType Leaf)) {
    throw 'BRIDGE_IMMUTABLE_LAUNCHER_MISSING: Cannot verify startup without the immutable launcher.'
  }
  if ($startupChoice -eq 'task') {
    $taskRegistered = $true
  } elseif ($startupChoice -eq 'shortcut') {
    Assert-BridgeStartupShortcutPresent -AllowDisabledTask
    Write-BridgeInstallLog 'Reusing the verified current-user Startup shortcut. Any matching disabled task was left untouched.'
  } elseif (-not $isAdmin) {
    $action = New-ScheduledTaskAction -Execute $psRunner -Argument $launcherHiddenPsCmd -WorkingDirectory $InstallDir
    $triggers = @((New-ScheduledTaskTrigger -AtLogOn -User $currentUserId))
    $principal = New-ScheduledTaskPrincipal -UserId $currentUserId -LogonType Interactive -RunLevel Limited
    try {
      Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger $triggers -Settings $settings -Principal $principal -ErrorAction Stop | Out-Null
      $taskRegistered = $true
    } catch {
      Invoke-BridgeStartupShortcutFallback
    }
  } else {
    if (-not $launcherVbs -or -not (Test-Path -LiteralPath $launcherVbs -PathType Leaf)) {
      throw 'BRIDGE_IMMUTABLE_LAUNCHER_MISSING: Cannot register startup without the immutable Windows Script Host launcher.'
    }
    $action = New-ScheduledTaskAction -Execute $wscriptExe -Argument $launcherDaemonArgs -WorkingDirectory $InstallDir
    $triggers = @((New-ScheduledTaskTrigger -AtLogOn -User $currentUserId), (New-ScheduledTaskTrigger -AtStartup))
    try {
      Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger $triggers -Settings $settings -ErrorAction Stop | Out-Null
      $taskRegistered = $true
    } catch {
      Invoke-BridgeStartupShortcutFallback
    }
  }

  if ($taskRegistered) {
    Assert-BridgeStartupTaskPresent -AllowCompanion
    if (Get-BridgeOwnedStartupShortcut $daemonShortcut $daemonArgs $launcherDaemonArgs) {
      Remove-Item -LiteralPath $daemonShortcut -Force -ErrorAction Stop
    }
    Assert-BridgeStartupTaskPresent
    Write-Host "Verified Windows Scheduled Task '$taskName' (mode: $effectiveMode)."
    Write-BridgeInstallLog "Verified Scheduled Task '$taskName' (mode=$effectiveMode)"
  }

  if ($NoStart) { [void](Register-BridgeTrayShortcut -LivePort $Port) }
} else {
  Write-BridgeInstallLog 'Skipped OS persistence registration (-NoPersist).'
}

if (-not $NoStart) {
  $readyInfo = Start-BridgeDaemonWithVerifiedIdentity -ExpectedReleaseId $publishedRelease.ReleaseId -FallbackReleaseId $publishedRelease.PreviousReleaseId
  $actualPort = $readyInfo.Port
  $ready = $readyInfo.Data
  $reusedDaemon = $readyInfo.Origin -eq 'reused'
  $recovered = $readyInfo.Origin -eq 'recovered'
  $daemonSummary = if ($recovered) { 'Prepared release exited unsuccessfully; previous Bridge release restored and verified.' }
    elseif ($reusedDaemon) { 'Existing authenticated Bridge daemon reused; no new daemon was launched.' }
    else { 'New Bridge daemon matched authenticated readiness.' }
  Write-BridgeInstallLog "$daemonSummary Port $actualPort."
  if ($recovered) { Write-BridgeInstallLog 'Activation=RolledBack; previous runtime verified.' 'WARN' }
  else { Write-BridgeActivationLog $publishedRelease.ReleaseId $readyInfo.ReleaseId }
  $trayArgs = Register-BridgeTrayShortcut -LivePort $actualPort

  # 3. Auto-run unified One-Click Setup when not browser Step 1
  if (-not $SkipOneClick -and -not $reusedDaemon -and -not $recovered) {
    try {
      $oneClickEntry = if ($launcherCliEntry -and (Test-Path -LiteralPath $launcherCliEntry -PathType Leaf)) { $launcherCliEntry } else { $cliEntry }
      $ocArgs = @($oneClickEntry, 'one-click', '--port', "$actualPort", '--data-dir', $InstallDir, '--profile', $OpenAIProfile, '--skip-persistence')
      if ($TunnelId) { $ocArgs += @('--tunnel-id', $TunnelId) }
      if ($ApiKey) { $ocArgs += @('--api-key', $ApiKey) }
      Write-Host 'Running integrated One-Click Setup, Official tunnel-client check, 26-tool MCP & Doctor...'
      Write-BridgeInstallLog 'Running standalone one-click self-check...'
      & $nodeExe @ocArgs
    } catch {
      Write-BridgeInstallLog "Standalone one-click warning (daemon stays running): $($_.Exception.Message)" 'WARN'
      Write-Warning "One-click initialization reported: $($_.Exception.Message)"
    }
  }

  # 4. Opt-in browser resource policy (only when explicitly requested; never runs on default/auto-update installs)
  if ($ApplyBrowserLimits -and -not $NoStart -and -not $PreflightOnly -and -not $Uninstall -and -not $WorkspaceReadOnly -and -not $recovered) {
    try {
      $policyReleaseId = if ($publishedRelease) { [string]$publishedRelease.ReleaseId } else { '' }
      $expectedManifestSha = if ($publishedRelease -and $publishedRelease.Pointer) { [string]$publishedRelease.Pointer.manifestSha256 } else { '' }
      if ($policyReleaseId -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\z') {
        Write-BridgeInstallLog 'Skipping opt-in browser-policy: prepared release ID is missing or invalid.' 'WARN'
        Write-Warning 'Opt-in browser-policy skipped: prepared release ID is invalid.'
      } elseif ($expectedManifestSha -cnotmatch '^[a-f0-9]{64}\z') {
        Write-BridgeInstallLog 'Skipping opt-in browser-policy: prepared release manifest hash is missing or invalid.' 'WARN'
        Write-Warning 'Opt-in browser-policy skipped: prepared release manifest hash is invalid.'
      } else {
        $releaseDir = Join-Path (Join-Path $InstallDir 'releases') $policyReleaseId
        $policyReleaseCheck = Test-BridgeImmutableRelease -TargetInstallDir $InstallDir -ReleaseId $policyReleaseId -ExpectedManifestSha256 $expectedManifestSha -RequiredRelativeFiles @('bridge/windows-bridge-cli.mjs')
        $policyCli = Join-Path $releaseDir 'bridge\windows-bridge-cli.mjs'
        if (-not $policyReleaseCheck.Ok -or -not (Test-Path -LiteralPath $policyCli -PathType Leaf)) {
          $reason = if (-not $policyReleaseCheck.Ok) { [string]$policyReleaseCheck.Error } else { 'cli_missing' }
          Write-BridgeInstallLog "Skipping opt-in browser-policy: immutable release verification failed ($reason)." 'WARN'
          Write-Warning "Opt-in browser-policy skipped: release verification failed ($reason)."
        } else {
          if ($reusedDaemon -and ($readyInfo.ReleaseId -cne $policyReleaseId)) {
            $runningLabel = if ($readyInfo.ReleaseId) { [string]$readyInfo.ReleaseId } else { 'unknown' }
            $mismatchMsg = "Running daemon release ('$runningLabel') differs from CLI release ('$policyReleaseId') executing browser-policy."
            Write-BridgeInstallLog $mismatchMsg 'WARN'
            Write-Warning $mismatchMsg
          }
          Write-Host 'Applying opt-in unattended browser resource policy (AI sites excluded)...'
          Write-BridgeInstallLog "Applying opt-in browser-policy (preset=unattended, excludeAiSites=true, cliRelease=$policyReleaseId)..."
          $global:LASTEXITCODE = 0
          & $nodeExe $policyCli 'browser-policy' 'apply' '--preset' 'unattended' '--exclude-ai-sites' '--confirm' '--data-dir' $InstallDir
          if ($LASTEXITCODE -ne 0) {
            $exitMsg = "Opt-in browser-policy exited with code $LASTEXITCODE (daemon stays running)."
            Write-BridgeInstallLog $exitMsg 'WARN'
            Write-Warning $exitMsg
          }
        }
      }
    } catch {
      Write-BridgeInstallLog "Opt-in browser-policy warning (daemon stays running): $($_.Exception.Message)" 'WARN'
      Write-Warning "Opt-in browser-policy reported: $($_.Exception.Message)"
    }
  }

  Write-Host ''
  Write-Host $daemonSummary
  Write-Host "Prepared release:     $($publishedRelease.ReleaseId)"
  if ($readyInfo.ReleaseId) {
    Write-Host "Running release:      $($readyInfo.ReleaseId)"
    if ($recovered) {
      Write-Warning 'Upgrade failed; reverted to the previous release. Hosted connectivity was not tested.'
    } elseif ($readyInfo.ReleaseId -cne $publishedRelease.ReleaseId) {
      Write-Warning 'The existing Bridge is running a different release. Current runtime is unchanged; the prepared release is not yet verified running.'
    }
  } else {
    Write-Warning 'The existing Bridge did not report a release ID. Current runtime is unchanged; the prepared release is not yet verified running.'
  }
  Write-Host "Local Control Panel: http://127.0.0.1:$actualPort/ui"
  if ($ready) {
    Write-Host "Tunnel Mode:         $($ready.tunnelMode)"
    Write-Host "MCP Endpoint URL:    $($ready.mcpUrl)"
  }
  Write-Host "Operator PIN file:   $(Join-Path $InstallDir 'operator-pin.txt')"
  if (-not $NoTray -and $trayArgs) {
    $existingTray = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -match 'Launch-BridgeTray\.ps1|AgentContinueBridgeTray\.ps1' }
    if (-not $existingTray) {
      Start-Process -FilePath $wscriptExe -ArgumentList $trayArgs -WorkingDirectory $InstallDir -WindowStyle Hidden
    }
  }
  if (-not $NoOpenBrowser -and [Environment]::UserInteractive -and $ready) {
    try { Start-Process "http://127.0.0.1:$actualPort/ui" } catch { }
  }
}
