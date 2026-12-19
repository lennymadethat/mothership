# build-operator-launch.ps1 - compiles hand\operator-launch.cs into
# hand\bin\operator-launch.exe (slice 4.0 de-elevation launch probe; tech-design
# D1 / §2.2). Sibling of build-hand.ps1, same shape and failure handling.
#
# Rebuilds only when sha256(operator-launch.cs) differs from
# <bin>\operator-launch.exe.src.sha256 (-Force rebuilds anyway), writes that stamp
# after a clean compile, prints what it did, and exits non-zero on any compile
# error. lib/operator/launch.js runs it build-if-stale on op.probe; the bridge
# compiles it on its own box on first use, exactly like hand.exe.
#
# /noconfig so csc's default response file cannot pull in extra assemblies, and
# /target:exe with NO app.manifest and never requireAdministrator: the exe
# inherits the elevated token of the bridge that spawns it (it is the High parent
# that then creates the Medium child). References System.dll ONLY - this probe
# does no screen work, so no GAC / UIAutomation reference is needed.
#
# -OutDir lets a dry compile target a scratch bin (e.g. the scratchpad) without
# touching the repo's hand\bin; it defaults to the sibling bin\ used live.
[CmdletBinding()]
param([switch]$Force, [string]$OutDir)
$ErrorActionPreference = 'Stop'

$here  = Split-Path -Parent $MyInvocation.MyCommand.Path
$src   = Join-Path $here 'operator-launch.cs'
if ([string]::IsNullOrEmpty($OutDir)) { $bin = Join-Path $here 'bin' } else { $bin = $OutDir }
$exe   = Join-Path $bin 'operator-launch.exe'
$stamp = Join-Path $bin 'operator-launch.exe.src.sha256'
$fw    = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$csc   = Join-Path $fw 'csc.exe'

if (-not (Test-Path $src)) { Write-Output "build-operator-launch: FAILED - operator-launch.cs missing at $src"; exit 2 }
if (-not (Test-Path $csc)) { Write-Output "build-operator-launch: FAILED - csc.exe missing at $csc (.NET Framework 4.x)"; exit 2 }

$hash = (Get-FileHash -Algorithm SHA256 -Path $src).Hash.ToLowerInvariant()
if (-not $Force -and (Test-Path $exe) -and (Test-Path $stamp)) {
  $old = ((Get-Content -Raw -Path $stamp) -replace '^﻿', '').Trim().Split()[0].ToLowerInvariant()
  if ($old -eq $hash) { Write-Output "build-operator-launch: up to date (operator-launch.cs sha256 $hash) - nothing built"; exit 0 }
  Write-Output "build-operator-launch: operator-launch.cs changed ($old -> $hash) - rebuilding"
} elseif ($Force) {
  Write-Output "build-operator-launch: -Force - rebuilding (operator-launch.cs sha256 $hash)"
} else {
  Write-Output "build-operator-launch: no exe or no stamp - building (operator-launch.cs sha256 $hash)"
}

$refs = @(
  (Join-Path $fw 'System.dll')
)

New-Item -ItemType Directory -Force -Path $bin | Out-Null
# Compile beside the target first, so a failed build never leaves a half exe
# where launch.js looks for a working one.
$tmp = Join-Path $bin 'operator-launch.new.exe'
if (Test-Path $tmp) { Remove-Item -Force $tmp }
$cscArgs = @('/nologo', '/noconfig', '/codepage:65001', '/target:exe', '/platform:x64', '/optimize+', '/warn:4', "/out:$tmp")
foreach ($r in $refs) { $cscArgs += "/reference:$r" }
$cscArgs += $src

# 'Continue' here: under 'Stop', PowerShell 5.1 turns a native stderr line
# into a terminating error before csc's own exit code can be read.
$ErrorActionPreference = 'Continue'
$out = & $csc @cscArgs 2>&1
$code = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($out) { $out | ForEach-Object { Write-Output "  $_" } }
if ($code -ne 0 -or -not (Test-Path $tmp)) {
  if (Test-Path $tmp) { Remove-Item -Force $tmp }
  Write-Output "build-operator-launch: FAILED - csc exit $code; operator-launch.exe and its stamp left as they were"
  exit 1
}
try {
  Move-Item -Force -Path $tmp -Destination $exe
} catch {
  Remove-Item -Force $tmp -ErrorAction SilentlyContinue
  Write-Output "build-operator-launch: FAILED - could not replace operator-launch.exe (is it running?): $($_.Exception.Message)"
  exit 1
}
[System.IO.File]::WriteAllText($stamp, $hash + "`n", (New-Object System.Text.UTF8Encoding($false)))
$size = (Get-Item $exe).Length
Write-Output "build-operator-launch: built $exe ($size bytes) from operator-launch.cs sha256 $hash; stamp written"
exit 0
