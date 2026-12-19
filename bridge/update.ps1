# Mothership Bridge safe updater with rollback — overlays a new bridge.zip while
# preserving config.json, data/, the DPAPI hub token, and the scheduled task.
param(
  [Parameter(Mandatory=$true)][string]$ZipPath,
  [string]$InstallDir = (Join-Path $env:USERPROFILE 'mothership-bridge'),
  [string]$TaskName = 'MothershipBridge',
  [string]$StoreName = 'Mothership',
  [switch]$NoTask,
  [switch]$PlanOnly
)
$ErrorActionPreference = 'Stop'
$install = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
$zip = [IO.Path]::GetFullPath($ZipPath)
if (-not (Test-Path -LiteralPath $install -PathType Container)) { throw "Bridge folder not found: $install. Run the normal install first." }
if (-not (Test-Path -LiteralPath $zip -PathType Leaf)) { throw "Bridge ZIP not found: $zip. Download the ZIP again, then retry." }

if ($PlanOnly) {
  Write-Host 'Bridge update plan:' -ForegroundColor Cyan
  Write-Host "  Read package files from: $zip"
  if (-not $NoTask) { Write-Host "  Stop and restart only scheduled task $TaskName." }
  Write-Host "  Overlay bridge application files in: $install"
  Write-Host '  Preserve config.json, data, the current-user DPAPI token, and the task definition.'
  return
}

$task = $null
if (-not $NoTask) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) { throw "The $TaskName task is missing. Run the normal installer instead of the updater." }
  $actionText = (@($task.Actions | ForEach-Object { $_.Execute; $_.Arguments; $_.WorkingDirectory }) -join ' ')
  if ($actionText.IndexOf($install, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
    throw "The $TaskName task points to a different folder. Nothing was updated."
  }
}

$stage = Join-Path $env:TEMP ("ms-update-stage-" + [guid]::NewGuid().ToString('N'))
$backup = Join-Path $env:TEMP ("ms-update-backup-" + [guid]::NewGuid().ToString('N'))
$tempRoot = [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\')
if (-not [IO.Path]::GetFullPath($stage).StartsWith($tempRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Could not place the update staging folder inside the OS temp directory.'
}
if (-not [IO.Path]::GetFullPath($backup).StartsWith($tempRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Could not place the update backup folder inside the OS temp directory.'
}
New-Item -ItemType Directory -Force $stage, $backup | Out-Null
$stopped = $false
$payloadNames = @('bridge.js', 'beam.js', 'recall.mjs', 'package.json', 'package-lock.json', 'install.ps1', 'update.ps1', 'SETUP.md', 'run-hidden.vbs', 'claude-mcp.json', 'config.example.json', 'lib', 'tools', 'scripts', 'hand')
$backedUp = @()
try {
  Expand-Archive -LiteralPath $zip -DestinationPath $stage -Force
  foreach ($required in @('bridge.js', 'package.json', 'install.ps1', 'run-hidden.vbs', 'lib')) {
    if (-not (Test-Path -LiteralPath (Join-Path $stage $required))) { throw "The bridge ZIP is incomplete; '$required' was not found." }
  }
  foreach ($name in $payloadNames) {
    $source = Join-Path $install $name
    if (Test-Path -LiteralPath $source) {
      Copy-Item -LiteralPath $source -Destination $backup -Recurse -Force
      $backedUp += $name
    }
  }
  if (-not $NoTask -and $task -and $task.State -eq 'Running') {
    Stop-ScheduledTask -TaskName $TaskName
    $stopped = $true
    $deadline = (Get-Date).AddSeconds(20)
    do {
      Start-Sleep -Milliseconds 400
      $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    } while ($task -and $task.State -eq 'Running' -and (Get-Date) -lt $deadline)
    if ($task -and $task.State -eq 'Running') { throw 'The bridge did not stop. No bridge files were changed; wait for it to stop, then retry.' }
  }
  Copy-Item -Path (Join-Path $stage '*') -Destination $install -Recurse -Force
  $installer = Join-Path $install 'install.ps1'
  & $installer -Update -TaskName $TaskName -StoreName $StoreName -NoTask:$NoTask
  if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw "Bridge installer exited with code $LASTEXITCODE." }
} catch {
  foreach ($name in $payloadNames) {
    $target = Join-Path $install $name
    if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
  }
  foreach ($name in $backedUp) { Copy-Item -LiteralPath (Join-Path $backup $name) -Destination $install -Recurse -Force }
  if ($stopped) {
    try { Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop; Write-Warning 'Update failed. Previous bridge files were restored and its task was started again.' }
    catch { Write-Warning "Update failed. Previous bridge files were restored, but the task did not restart. Run Start-ScheduledTask -TaskName $TaskName." }
  }
  throw
} finally {
  if (Test-Path -LiteralPath $stage) {
    $resolvedStage = [IO.Path]::GetFullPath($stage)
    if ($resolvedStage.StartsWith($tempRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
      Remove-Item -LiteralPath $stage -Recurse -Force
    }
  }
  if (Test-Path -LiteralPath $backup) {
    $resolvedBackup = [IO.Path]::GetFullPath($backup)
    if ($resolvedBackup.StartsWith($tempRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
      Remove-Item -LiteralPath $backup -Recurse -Force
    }
  }
}
