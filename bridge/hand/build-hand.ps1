# build-hand.ps1 - compiles hand\hand.cs into hand\bin\hand.exe (slice 2, hand\PROTOCOL.md "Files").
#
# Rebuilds only when sha256(hand.cs) differs from hand\bin\hand.exe.src.sha256
# (-Force rebuilds anyway), writes that stamp after a clean compile, prints what
# it did, and exits non-zero on any compile error. lib/hand.js runs it on the
# first hand.arm when the exe is missing or stale; install.ps1 may run it too.
#
# /noconfig: only the assemblies named below are referenced - csc's default
# response file would pull in System.Windows.Forms (SendKeys), which the hand
# never uses. /target:exe because the hand talks JSON lines over stdio.
# No app.manifest and never requireAdministrator: the exe inherits the
# elevated token of the bridge that spawns it.
[CmdletBinding()]
param([switch]$Force)
$ErrorActionPreference = 'Stop'

$here  = Split-Path -Parent $MyInvocation.MyCommand.Path
$src   = Join-Path $here 'hand.cs'
$bin   = Join-Path $here 'bin'
$exe   = Join-Path $bin 'hand.exe'
$stamp = Join-Path $bin 'hand.exe.src.sha256'
$fw    = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$csc   = Join-Path $fw 'csc.exe'
$gac   = Join-Path $env:WINDIR 'Microsoft.NET\assembly\GAC_MSIL'

if (-not (Test-Path $src)) { Write-Output "build-hand: FAILED - hand.cs missing at $src"; exit 2 }
if (-not (Test-Path $csc)) { Write-Output "build-hand: FAILED - csc.exe missing at $csc (.NET Framework 4.x)"; exit 2 }

$hash = (Get-FileHash -Algorithm SHA256 -Path $src).Hash.ToLowerInvariant()
if (-not $Force -and (Test-Path $exe) -and (Test-Path $stamp)) {
  $old = ((Get-Content -Raw -Path $stamp) -replace '^\uFEFF', '').Trim().Split()[0].ToLowerInvariant()
  if ($old -eq $hash) { Write-Output "build-hand: up to date (hand.cs sha256 $hash) - nothing built"; exit 0 }
  Write-Output "build-hand: hand.cs changed ($old -> $hash) - rebuilding"
} elseif ($Force) {
  Write-Output "build-hand: -Force - rebuilding (hand.cs sha256 $hash)"
} else {
  Write-Output "build-hand: no exe or no stamp - building (hand.cs sha256 $hash)"
}

# The WPF UIA client assemblies live in the GAC, not beside csc.exe.
function Find-Gac([string]$name) {
  $dir = Join-Path $gac $name
  $f = Get-ChildItem -Path $dir -Filter "$name.dll" -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.Directory.Name -like 'v4.0_*' } | Select-Object -First 1
  if (-not $f) { Write-Output "build-hand: FAILED - $name.dll not found under $dir"; exit 2 }
  return $f.FullName
}
$refs = @(
  (Join-Path $fw 'System.dll'),
  (Join-Path $fw 'System.Core.dll'),
  (Join-Path $fw 'System.Drawing.dll'),
  (Find-Gac 'UIAutomationClient'),
  (Find-Gac 'UIAutomationTypes'),
  (Find-Gac 'WindowsBase')
)

New-Item -ItemType Directory -Force -Path $bin | Out-Null
# Compile beside the target first, so a failed build never leaves a half exe
# where lib/hand.js looks for a working one.
$tmp = Join-Path $bin 'hand.new.exe'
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
  Write-Output "build-hand: FAILED - csc exit $code; hand.exe and its stamp left as they were"
  exit 1
}
try {
  Move-Item -Force -Path $tmp -Destination $exe
} catch {
  Remove-Item -Force $tmp -ErrorAction SilentlyContinue
  Write-Output "build-hand: FAILED - could not replace hand.exe (is it running? disarm the hand first): $($_.Exception.Message)"
  exit 1
}
[System.IO.File]::WriteAllText($stamp, $hash + "`n", (New-Object System.Text.UTF8Encoding($false)))
$size = (Get-Item $exe).Length
Write-Output "build-hand: built $exe ($size bytes) from hand.cs sha256 $hash; stamp written"
exit 0
