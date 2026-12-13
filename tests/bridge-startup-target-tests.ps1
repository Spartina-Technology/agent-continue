$ErrorActionPreference = 'Stop'
$file = Join-Path $PSScriptRoot '../bridge/Install-WindowsBridge.ps1'
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($file,[ref]$null,[ref]$parseErrors)
if ($parseErrors.Count) { throw 'Installation script failed to parse' }
$guard = $ast.Find({param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -eq 'Assert-BridgeOwnedTask'},$true)
. ([scriptblock]::Create($guard.Extent.Text))
function Resolve-BridgeStartupSid($value) { $value }
$taskName='test'
$ownerSid='owner'
$InstallDir='C:\test'
$daemonArgs='daemon'
$hiddenPsCmd='fixture'
$psRunner='pwsh.exe'
$action=@{Execute=$psRunner;Arguments=$hiddenPsCmd;WorkingDirectory=$InstallDir}
$task=@{TaskName=$taskName;TaskPath='\';State='Ready';Actions=@($action)
    Principal=@{UserId=$ownerSid;LogonType='Interactive';RunLevel='Limited'}
    Triggers=@(@{Enabled=$true;UserId=$ownerSid;CimClass=@{CimClassName='MSFT_TaskLogonTrigger'}})}
Assert-BridgeOwnedTask $task
function Expect-Denied([bool]$different) {
    try { Assert-BridgeOwnedTask $task } catch {
        if (!$_.Exception.Message.StartsWith('The root scheduled task does not match the intended Bridge registration; it was preserved.') -or
            ($_.Exception.Message -match 'BRIDGE_STARTUP_DIRECTORY_MISMATCH') -ne $different -or
            $_.Exception.Message -match 'private-fixture') { throw }
        return
    }
    throw 'Unexpected startup admission'
}
$action.WorkingDirectory='C:\private-fixture'
Expect-Denied $true
$task.Principal.UserId='other'
Expect-Denied $false
$task.Principal.UserId=$ownerSid
$action.WorkingDirectory=$null
Expect-Denied $false
$action.WorkingDirectory=$InstallDir
$task.Triggers[0].Enabled=$false
Expect-Denied $false
$task.Triggers[0].Enabled=$true
$task.Triggers[0].UserId='other'
Expect-Denied $false
$task.Triggers[0].UserId=$ownerSid
$action.Arguments='wrong'
Expect-Denied $false
$action.Arguments=$hiddenPsCmd
Assert-BridgeOwnedTask $task
'PASS: startup target, owner, enabled sign-in trigger and action'
