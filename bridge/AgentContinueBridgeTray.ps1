param(
  [int]$Port = 39140,
  [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'AgentContinueBridge'),
  [int]$PollTimeoutSec = 6,
  [int]$OfflineFailureThreshold = 3
)

$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$script:trayLogPath = Join-Path $DataDir 'tray.log'
$script:lastTrayStateKey = ''
$script:consecutivePollFailures = 0
$script:offlineThreshold = [Math]::Max(1, $OfflineFailureThreshold)
$script:pollTimeoutSec = [Math]::Max(1, $PollTimeoutSec)
$script:lastGetError = ''

function Write-TrayLog {
  param(
    [string]$Message,
    [string]$Level = 'INFO'
  )
  try {
    if (-not (Test-Path -LiteralPath $DataDir)) {
      New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
    }
    if (Test-Path -LiteralPath $script:trayLogPath) {
      $info = Get-Item -LiteralPath $script:trayLogPath -ErrorAction SilentlyContinue
      if ($info -and $info.Length -gt 65536) {
        $tail = @(Get-Content -LiteralPath $script:trayLogPath -Tail 150 -ErrorAction SilentlyContinue)
        [System.IO.File]::WriteAllText($script:trayLogPath, ($tail -join [Environment]::NewLine) + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
      }
    }
    $cleanMsg = ($Message -replace '(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}', '$1 [REDACTED]' -replace '(?i)(X-Bridge-Local-Token\s*[:=]\s*)[^\s,;]+', '$1[REDACTED]' -replace '[\r\n]+', ' ').Trim()
    $line = "$([DateTimeOffset]::Now.ToString('yyyy-MM-ddTHH:mm:ss.fffK')) [$Level] $cleanMsg"
    [System.IO.File]::AppendAllText($script:trayLogPath, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  } catch { }
}
Write-TrayLog "Tray started (Port=$Port, PID=$PID)"

function Get-LocalToken {
  $tokenFile = Join-Path $DataDir 'local-control-token.txt'
  if (Test-Path -LiteralPath $tokenFile) {
    return (Get-Content -LiteralPath $tokenFile -Raw).Trim()
  }
  return ''
}

function Get-LiveBridgePort {
  $pfPath = Join-Path $DataDir 'bridge-port.json'
  if (Test-Path -LiteralPath $pfPath) {
    try {
      $item = Get-Item -LiteralPath $pfPath -Force -ErrorAction SilentlyContinue
      if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $Port }
      $pf = Get-Content -LiteralPath $pfPath -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json -ErrorAction SilentlyContinue
      if ($pf -and $pf.port -ge 1024 -and $pf.port -le 65535 -and $pf.pid) {
        $alive = Get-Process -Id ([int]$pf.pid) -ErrorAction SilentlyContinue
        if ($alive) { return [int]$pf.port }
      }
    } catch { }
  }
  return $Port
}

function Invoke-BridgeApi {
  param(
    [string]$Method,
    [string]$Path,
    [int]$TimeoutSec = $script:pollTimeoutSec,
    [object]$Body = $null
  )
  $token = Get-LocalToken
  if (-not $token) {
    if ($Method -eq 'GET') {
      $script:lastGetError = 'local-control-token missing'
    } else {
      Write-TrayLog "API $Method $Path skipped: local-control-token missing" 'WARN'
    }
    return $null
  }
  $livePort = Get-LiveBridgePort
  $uri = "http://127.0.0.1:$livePort$Path"
  $resp = $null
  $respStream = $null
  $reader = $null
  try {
    $req = [System.Net.HttpWebRequest]::Create($uri)
    $req.Method = $Method
    $req.KeepAlive = $false
    $req.Timeout = $TimeoutSec * 1000
    $req.ReadWriteTimeout = $TimeoutSec * 1000
    $req.Headers['X-Bridge-Local-Token'] = $token
    if ($null -ne $Body -and $Method -ne 'GET' -and $Method -ne 'HEAD') {
      $jsonBody = if ($Body -is [string]) { $Body } else { $Body | ConvertTo-Json -Compress -Depth 8 }
      $bytes = [System.Text.Encoding]::UTF8.GetBytes($jsonBody)
      $req.ContentType = 'application/json'
      $req.ContentLength = $bytes.Length
      $reqStream = $req.GetRequestStream()
      try {
        $reqStream.Write($bytes, 0, $bytes.Length)
      } finally {
        $reqStream.Close()
        $reqStream.Dispose()
      }
    }
    $resp = $req.GetResponse()
    $respStream = $resp.GetResponseStream()
    $reader = New-Object System.IO.StreamReader($respStream, [System.Text.Encoding]::UTF8)
    $raw = $reader.ReadToEnd()
    if ($Method -eq 'GET') {
      $script:lastGetError = ''
    }
    if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
    return ($raw | ConvertFrom-Json)
  } catch {
    if ($Method -ne 'GET') {
      Write-TrayLog "API $Method $Path failed: $($_.Exception.Message)" 'WARN'
    } else {
      $errMsg = [string]$_.Exception.Message
      if ($errMsg.Length -gt 140) { $errMsg = $errMsg.Substring(0, 140) }
      $script:lastGetError = $errMsg
    }
    return $null
  } finally {
    if ($null -ne $reader) { try { $reader.Close(); $reader.Dispose() } catch { } }
    if ($null -ne $respStream) { try { $respStream.Close(); $respStream.Dispose() } catch { } }
    if ($null -ne $resp) { try { $resp.Close(); $resp.Dispose() } catch { } }
  }
}

function New-StatusIcon {
  param([System.Drawing.Color]$Color)
  $bmp = New-Object System.Drawing.Bitmap 32, 32
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)
  $brush = New-Object System.Drawing.SolidBrush $Color
  $g.FillEllipse($brush, 3, 3, 26, 26)
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), 2
  $g.DrawEllipse($pen, 4, 4, 24, 24)
  $g.Dispose()
  $brush.Dispose()
  $pen.Dispose()
  return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}

$iconGreen = New-StatusIcon ([System.Drawing.Color]::FromArgb(16, 185, 129))
$iconAmber = New-StatusIcon ([System.Drawing.Color]::FromArgb(245, 158, 11))
$iconRed   = New-StatusIcon ([System.Drawing.Color]::FromArgb(239, 68, 68))

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $iconRed
$tray.Text = 'Agent Continue Bridge: Connecting...'
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$statusItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Status: Checking...'
$statusItem.Enabled = $false
$openUiItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Open Local Control Panel (/ui)'
$copyUrlItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Copy ChatGPT Custom MCP URL'
$copyPinItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Copy OAuth 2.1 Operator PIN'
$copyPromptItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Copy Dot Self-Check Prompt'
$pauseItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Pause Remote Access (Kill Switch)'
$openDirItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Open Audit & Config Folder'
$exitItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Exit Tray'

[void]$menu.Items.Add($statusItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($openUiItem)
[void]$menu.Items.Add($copyUrlItem)
[void]$menu.Items.Add($copyPinItem)
[void]$menu.Items.Add($copyPromptItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($pauseItem)
[void]$menu.Items.Add($openDirItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($exitItem)
$tray.ContextMenuStrip = $menu

$script:lastStatus = $null

function Update-TrayState {
  $st = Invoke-BridgeApi -Method 'GET' -Path '/api/status' -TimeoutSec $script:pollTimeoutSec
  if ($null -eq $st) {
    $script:consecutivePollFailures++
    if ($script:consecutivePollFailures -lt $script:offlineThreshold) {
      return
    }
    $script:lastStatus = $null
    $tray.Icon = $iconRed
    $tray.Text = 'Agent Continue Bridge: Offline'
    $statusItem.Text = 'Status: Offline (daemon not reachable)'
    $pauseItem.Enabled = $false
    if ($script:lastTrayStateKey -ne 'offline') {
      $script:lastTrayStateKey = 'offline'
      $errDetail = if ($script:lastGetError) { ", error=$($script:lastGetError)" } else { '' }
      Write-TrayLog "State transitioned to offline (Port=$(Get-LiveBridgePort), failures=$($script:consecutivePollFailures)$errDetail)" 'WARN'
    }
    return
  }
  $script:consecutivePollFailures = 0
  $script:lastGetError = ''
  $script:lastStatus = $st
  $pauseItem.Enabled = $true
  $l3Ready = $false
  if ($st.layers -and $st.layers.L3_transport -and $st.layers.L3_transport.anyChannelReady -eq $true) {
    $l3Ready = $true
  } elseif ($st.tunnelHealth -and $st.tunnelHealth.ready -eq $true) {
    $l3Ready = $true
  } elseif ($st.publicEndpoint -and $st.publicEndpoint.state -eq 'running') {
    $l3Ready = $true
  } elseif ($st.tunnelMode -eq 'local') {
    $l3Ready = $true
  }
  $toolCount = if ($st.capabilities -and $null -ne $st.capabilities.activeTools) { $st.capabilities.activeTools } else { 26 }
  if ($st.security.paused -eq $true) {
    $tray.Icon = $iconAmber
    $tray.Text = 'Agent Continue Bridge: Paused'
    $statusItem.Text = "Status: Paused (Kill Switch) | $($st.tunnelMode)"
    $pauseItem.Text = 'Resume Remote Access'
    $nextKey = "paused:$($st.tunnelMode)"
    if ($script:lastTrayStateKey -ne $nextKey) {
      $script:lastTrayStateKey = $nextKey
      Write-TrayLog "State transitioned to paused (mode=$($st.tunnelMode))" 'WARN'
    }
  } elseif (-not $l3Ready) {
    $tray.Icon = $iconAmber
    $tray.Text = "Agent Continue Bridge: Degraded / Tunnel Down ($($st.tunnelMode))"
    $statusItem.Text = "Status: Degraded / Tunnel Down · $toolCount Tools | $($st.tunnelMode)"
    $pauseItem.Text = 'Pause Remote Access (Kill Switch)'
    $nextKey = "degraded:$($st.tunnelMode)"
    if ($script:lastTrayStateKey -ne $nextKey) {
      $script:lastTrayStateKey = $nextKey
      Write-TrayLog "State transitioned to degraded (mode=$($st.tunnelMode))" 'WARN'
    }
  } else {
    $tray.Icon = $iconGreen
    $tray.Text = "Agent Continue Bridge: Online ($($st.tunnelMode))"
    $statusItem.Text = "Status: Online · $toolCount Tools | $($st.tunnelMode)"
    $pauseItem.Text = 'Pause Remote Access (Kill Switch)'
    $nextKey = "online:$($st.tunnelMode):$toolCount"
    if ($script:lastTrayStateKey -ne $nextKey) {
      $script:lastTrayStateKey = $nextKey
      Write-TrayLog "State transitioned to online (mode=$($st.tunnelMode), tools=$toolCount)"
    }
  }
}

$openUiItem.Add_Click({ Start-Process "http://127.0.0.1:$(Get-LiveBridgePort)/ui" })
$tray.Add_DoubleClick({ Start-Process "http://127.0.0.1:$(Get-LiveBridgePort)/ui" })
$copyUrlItem.Add_Click({
  if ($script:lastStatus -and $script:lastStatus.mcpUrl) {
    [System.Windows.Forms.Clipboard]::SetText([string]$script:lastStatus.mcpUrl)
    $tray.ShowBalloonTip(2500, 'Agent Continue Bridge', "Copied MCP URL: $($script:lastStatus.mcpUrl)", [System.Windows.Forms.ToolTipIcon]::Info)
  }
})
$copyPinItem.Add_Click({
  if ($script:lastStatus -and $script:lastStatus.operatorPin) {
    [System.Windows.Forms.Clipboard]::SetText([string]$script:lastStatus.operatorPin)
    $tray.ShowBalloonTip(2500, 'Agent Continue Bridge', 'Copied OAuth 2.1 Operator PIN to clipboard.', [System.Windows.Forms.ToolTipIcon]::Info)
  }
})
$copyPromptItem.Add_Click({
  if ($script:lastStatus -and $script:lastStatus.dotPrompt) {
    [System.Windows.Forms.Clipboard]::SetText([string]$script:lastStatus.dotPrompt)
    $tray.ShowBalloonTip(2500, 'Agent Continue Bridge', 'Copied Dot self-check & SSH prompt to clipboard.', [System.Windows.Forms.ToolTipIcon]::Info)
  }
})
$pauseItem.Add_Click({
  if ($script:lastStatus -and $script:lastStatus.security.paused -eq $true) {
    Write-TrayLog 'User clicked Resume Remote Access in tray.'
    [void](Invoke-BridgeApi -Method 'POST' -Path '/api/resume')
  } else {
    Write-TrayLog 'User clicked Pause Remote Access (Kill Switch) in tray.' 'WARN'
    [void](Invoke-BridgeApi -Method 'POST' -Path '/api/pause')
  }
  Update-TrayState
})
$openDirItem.Add_Click({ Start-Process explorer.exe -ArgumentList $DataDir })
$exitItem.Add_Click({
  Write-TrayLog 'Tray exited by user.'
  $tray.Visible = $false
  $tray.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.Add_Tick({ Update-TrayState })
$timer.Start()
Update-TrayState

[System.Windows.Forms.Application]::Run()
