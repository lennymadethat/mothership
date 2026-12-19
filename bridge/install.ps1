# Mothership Bridge installer — run from the bridge folder.
#   .\install.ps1 -HubUrl https://mothership-hub.YOUR_SUBDOMAIN.workers.dev -Machine my-desktop
# The hub token is entered with a masked prompt on first install and protected
# with Windows DPAPI for the signed-in user (%APPDATA%\Mothership\hub-token.dpapi).
# Legacy -Token remains accepted for existing automation, and is migrated into
# DPAPI storage rather than written as plaintext in config.json.
param(
  [string]$HubUrl = '',
  [string]$Machine = '',
  [string]$Token = '',
  [string]$TaskName = 'MothershipBridge',
  [string]$StoreName = 'Mothership',
  [switch]$NoTask,
  [switch]$AutoLogon,
  [switch]$Update,
  [switch]$Uninstall,
  [switch]$Status,
  [switch]$PlanOnly,
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $dir
$cfgPath = Join-Path $dir 'config.json'
$secretDir = Join-Path $env:APPDATA $StoreName
$secretPath = Join-Path $secretDir 'hub-token.dpapi'
$manifestPath = Join-Path $dir 'install.manifest.json'

function Test-TaskUsesInstallPath($Task, [string]$Path) {
  if (-not $Task) { return $false }
  $actionText = (@($Task.Actions | ForEach-Object { $_.Execute; $_.Arguments; $_.WorkingDirectory }) -join ' ')
  return $actionText.IndexOf([IO.Path]::GetFullPath($Path).TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase) -ge 0
}

$actions = @(@($Update, $Uninstall, $Status) | Where-Object { $_ }).Count
if ($actions -gt 1) { throw 'Choose only one of -Update, -Uninstall, or -Status.' }
if ($PlanOnly -and -not ($Update -or $Uninstall)) { throw '-PlanOnly is available with -Update or -Uninstall.' }
if ($AutoLogon -and ($Update -or $Uninstall -or $Status -or $PlanOnly)) { throw '-AutoLogon is available only during install.' }

if ($Status) {
  $cfg = if (Test-Path $cfgPath) { Get-Content $cfgPath -Raw | ConvertFrom-Json } else { $null }
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $taskTarget = if ($task) { if (Test-TaskUsesInstallPath $task $dir) { 'this install folder' } else { 'a different install folder' } } else { 'not installed' }
  $hasLegacyToken = [bool]($cfg -and $cfg.PSObject.Properties['token'] -and $cfg.token)
  Write-Host 'Mothership bridge status (no credentials are displayed)' -ForegroundColor Cyan
  Write-Host "  Install folder: $dir"
  Write-Host "  Config: $(if ($cfg) { 'present' } else { 'missing' })"
  Write-Host "  Machine: $(if ($cfg -and $cfg.machine) { $cfg.machine } else { 'not set' })"
  Write-Host "  Hub URL: $(if ($cfg -and $cfg.hubUrl) { $cfg.hubUrl } else { 'not set' })"
  Write-Host "  Protected hub token: $(if (Test-Path $secretPath) { 'present (DPAPI)' } elseif ($hasLegacyToken) { 'legacy config.json (run -Update to protect)' } else { 'missing' })"
  Write-Host "  Scheduled task ($TaskName): $(if ($task) { $task.State } else { 'not installed' }) ($taskTarget)"
  return
}

if ($Uninstall) {
  if (-not (Test-Path $manifestPath)) { throw 'This installation has no safety manifest. Run .\install.ps1 -Update first, then uninstall.' }
  $manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
  if ($manifest.product -ne 'mothership-bridge' -or [IO.Path]::GetFullPath($manifest.installPath).TrimEnd('\') -ine [IO.Path]::GetFullPath($dir).TrimEnd('\')) {
    throw 'The install safety manifest does not match this folder. Nothing was removed.'
  }
  $task = if (-not $NoTask) { Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } else { $null }
  if ($task -and -not (Test-TaskUsesInstallPath $task $dir)) { throw "The $TaskName task points to a different folder. Nothing was removed." }
  if ($PlanOnly) {
    Write-Host 'Uninstall plan:' -ForegroundColor Cyan
    Write-Host "  Stop and remove only the $TaskName scheduled task, if present."
    Write-Host "  Remove this exact install folder and the current-user $StoreName hub-token file."
    Write-Host "  This deletes local Mothership session data under: $dir\data"
    Write-Host '  Provider CLI sign-ins and your project folders are outside this uninstall and remain untouched.'
    Write-Host '  It does not revoke the hub token on the server; rotate HUB_TOKEN on your Worker if retiring a device.'
    return
  }
  Write-Host "This removes the scheduled task ($TaskName), protected hub token, and ALL files in:`n  $dir`nIncluding local Mothership session data. It does not remove provider CLI sign-ins, Node.js, or project folders." -ForegroundColor Yellow
  if ((Read-Host 'Type UNINSTALL MOTHERSHIP to continue') -cne 'UNINSTALL MOTHERSHIP') { throw 'Uninstall cancelled. Nothing was removed.' }
  if (-not $NoTask) {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task -and $task.State -eq 'Running') {
      Stop-ScheduledTask -TaskName $TaskName
      $deadline = (Get-Date).AddSeconds(20)
      do {
        Start-Sleep -Milliseconds 400
        $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
      } while ($task -and $task.State -eq 'Running' -and (Get-Date) -lt $deadline)
      if ($task -and $task.State -eq 'Running') { throw 'The bridge did not stop. The install folder and credentials were preserved; retry after the task exits.' }
    }
    if ($task) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }
  }
  if (Test-Path $secretPath) { Remove-Item -LiteralPath $secretPath -Force }
  if ((Test-Path $secretDir) -and (@(Get-ChildItem -LiteralPath $secretDir -Force).Count -eq 0)) {
    Remove-Item -LiteralPath $secretDir -Force
  }
  Set-Location $env:TEMP
  Remove-Item -LiteralPath $dir -Recurse -Force
  Write-Host 'Mothership bridge was removed. Provider CLI sign-ins and project folders were left alone.' -ForegroundColor Green
  return
}

if ($Update) {
  if (-not (Test-Path $cfgPath)) { throw 'No existing bridge configuration was found. Install first without -Update.' }
  $oldCfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
  if (-not $HubUrl) { $HubUrl = [string]$oldCfg.hubUrl }
  if (-not $Machine) { $Machine = [string]$oldCfg.machine }
  if (-not $NoTask) {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) { throw "The $TaskName task is missing. Repair with a normal install instead of -Update." }
    if (-not (Test-TaskUsesInstallPath $task $dir)) { throw "The $TaskName task points to a different folder. Nothing was updated." }
  }
}
if (-not $HubUrl -or -not $Machine) { throw 'Install needs -HubUrl and -Machine. For updates, use -Update to keep the saved values.' }
if ($HubUrl -notmatch '^https?://') { throw 'HubUrl must be an https:// address (or http://127.0.0.1 for local testing).' }
if ($HubUrl -match '^http://' -and $HubUrl -notmatch '^http://(127\.0\.0\.1|localhost)(:\d+)?(/|$)') {
  throw 'Non-local HubUrl must use https://.'
}
if ($Machine -notmatch '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$') { throw 'Machine must be a short name using letters, numbers, dots, underscores, or hyphens.' }

if (-not $NoTask -and -not $Update) {
  $existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existingTask -and -not (Test-TaskUsesInstallPath $existingTask $dir) -and -not $Force) {
    throw "Scheduled task '$TaskName' already exists and points to a different folder. Pass -Force to replace it or choose a different -TaskName."
  }
}

if ($PlanOnly) {
  Write-Host "Update plan for '$Machine' at $($HubUrl):" -ForegroundColor Cyan
  Write-Host "  Preserve config and DPAPI token; install current bridge files and dependencies in $dir."
  if ($NoTask) { Write-Host '  Do not register or start a scheduled task.' }
  else { Write-Host "  Stop and restart only the existing $TaskName scheduled task." }
  return
}

if ($Update -and -not $NoTask) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task -and $task.State -eq 'Running') {
    Stop-ScheduledTask -TaskName $TaskName
    $deadline = (Get-Date).AddSeconds(20)
    do {
      Start-Sleep -Milliseconds 400
      $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    } while ($task -and $task.State -eq 'Running' -and (Get-Date) -lt $deadline)
    if ($task -and $task.State -eq 'Running') { throw 'The bridge did not stop. Retry -Update after it exits; no files were changed.' }
  }
}

Write-Host "[1/4] npm install..." -ForegroundColor Cyan
npm install --omit=dev --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw "npm install failed" }

Write-Host "[1b/4] building the GUI hand (hand\build-hand.ps1)..." -ForegroundColor Cyan
$handBuild = Join-Path $dir 'hand\build-hand.ps1'
if (Test-Path $handBuild) {
  try {
    & powershell -NoProfile -ExecutionPolicy Bypass -File $handBuild
    if ($LASTEXITCODE -ne 0) { Write-Host "      warning: hand build failed (exit $LASTEXITCODE) - the hand will be built on first arm" -ForegroundColor Yellow }
  } catch { Write-Host "      warning: hand build failed ($($_.Exception.Message)) - the hand will be built on first arm" -ForegroundColor Yellow }
}

Write-Host "[2/4] writing config.json & protecting hub token..." -ForegroundColor Cyan
$existingCfg = [pscustomobject]@{}
if (Test-Path $cfgPath) {
  try { $existingCfg = Get-Content $cfgPath -Raw | ConvertFrom-Json }
  catch { throw 'Could not read config.json. No config or credential was changed.' }
}
$secureToken = $null
if ($Token) {
  $secureToken = ConvertTo-SecureString -String $Token -AsPlainText -Force
} elseif ($existingCfg.PSObject.Properties['token'] -and $existingCfg.token) {
  $secureToken = ConvertTo-SecureString -String ([string]$existingCfg.token) -AsPlainText -Force
  Write-Host '      migrating existing hub token to Windows DPAPI storage' -ForegroundColor DarkGray
} elseif (-not (Test-Path $secretPath)) {
  $secureToken = Read-Host 'Enter the private Mothership hub token' -AsSecureString
  if ($secureToken.Length -eq 0) { throw 'A hub token is required. No configuration was written.' }
}
if ($secureToken) {
  New-Item -ItemType Directory -Force -Path $secretDir | Out-Null
  $protectedToken = ConvertFrom-SecureString -SecureString $secureToken
  [System.IO.File]::WriteAllText($secretPath, $protectedToken, (New-Object System.Text.UTF8Encoding $false))
}

$existingCfg | Add-Member -NotePropertyName hubUrl -NotePropertyValue $HubUrl.TrimEnd('/') -Force
$existingCfg | Add-Member -NotePropertyName machine -NotePropertyValue $Machine.ToLower() -Force
if ($existingCfg.PSObject.Properties['token']) { $existingCfg.PSObject.Properties.Remove('token') }
$cfg = $existingCfg | ConvertTo-Json -Depth 50
[System.IO.File]::WriteAllText($cfgPath, $cfg, (New-Object System.Text.UTF8Encoding $false))
New-Item -ItemType Directory -Force (Join-Path $dir 'data') | Out-Null
$manifest = @{ product = 'mothership-bridge'; installPath = [IO.Path]::GetFullPath($dir); taskName = $TaskName; storeName = $StoreName } | ConvertTo-Json -Compress
[System.IO.File]::WriteAllText($manifestPath, $manifest, (New-Object System.Text.UTF8Encoding $false))

if (-not $NoTask) {
  if (-not $Update) {
    Write-Host "[3/4] registering scheduled task ($TaskName — auto-start at boot AND logon)..." -ForegroundColor Cyan
    $vbs = Join-Path $dir 'run-hidden.vbs'
    try { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop } catch {}
    $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$vbs`"" -WorkingDirectory $dir
    $triggers = @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME))
    $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Principal $principal -Settings $settings | Out-Null
    if ($AutoLogon) {
      Write-Host "[3b/4] enabling auto-logon (Sysinternals Autologon GUI)..." -ForegroundColor Cyan
      $al = Join-Path $dir 'Autologon64.exe'
      if (-not (Test-Path $al)) {
        $zip = Join-Path $env:TEMP 'AutoLogon.zip'
        Invoke-WebRequest -Uri 'https://download.sysinternals.com/files/AutoLogon.zip' -OutFile $zip -UseBasicParsing
        Expand-Archive -Path $zip -DestinationPath (Join-Path $env:TEMP 'autologon') -Force
        $al = Join-Path $env:TEMP 'autologon\Autologon64.exe'
      }
      Write-Host "  In the window: Username/Domain are pre-filled — type your Windows password and click Enable." -ForegroundColor Yellow
      Start-Process -FilePath $al -Verb RunAs
    }
  } else {
    Write-Host '[3/4] preserving the existing scheduled task definition...' -ForegroundColor Cyan
  }
  Write-Host "[4/4] starting bridge now..." -ForegroundColor Cyan
  Start-ScheduledTask -TaskName $TaskName
} else {
  Write-Host "[3/4] skipping scheduled task (-NoTask). Start manually: node bridge.js" -ForegroundColor Yellow
}

Start-Sleep -Seconds 2
$log = Join-Path $dir 'data\bridge.log'
if (Test-Path $log) { Write-Host "--- bridge.log tail ---"; Get-Content $log -Tail 5 }
Write-Host "`nDone. Machine '$Machine' is configured for Mothership." -ForegroundColor Green
