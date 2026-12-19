# Zips bridge/ → web/bridge.zip so machines can self-install AND self-update
# from the hub URL. Also writes web/bridge-version.json so the PWA can compare
# the hub's packed version against each machine's live bridge.
#
# v1.9.0 fix: the old pack copied lib\* WITHOUT -Recurse, so lib\runners\ (the
# whole provider registry) and every .mjs (recall, unstuck tools) were MISSING
# from the zip — a self-installed bridge crashed on require('./lib/runners').
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$bridge = Join-Path $root 'bridge'
$out = Join-Path $root 'web\bridge.zip'
$stage = Join-Path $env:TEMP "ms-bridge-stage"
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force $stage | Out-Null

Copy-Item "$bridge\*.js" $stage -ErrorAction SilentlyContinue
Copy-Item "$bridge\*.mjs" $stage -ErrorAction SilentlyContinue
Copy-Item "$bridge\package.json" $stage
Copy-Item "$bridge\config.example.json" $stage
Copy-Item "$bridge\install.ps1" $stage
Copy-Item "$bridge\update.ps1" $stage -ErrorAction SilentlyContinue
Copy-Item "$bridge\SETUP.md" $stage -ErrorAction SilentlyContinue
Copy-Item "$bridge\run-hidden.vbs" $stage
Copy-Item "$bridge\claude-mcp.json" $stage -ErrorAction SilentlyContinue
Copy-Item "$bridge\lib" $stage -Recurse
Copy-Item "$bridge\tools" $stage -Recurse -ErrorAction SilentlyContinue
Copy-Item "$bridge\scripts" $stage -Recurse -ErrorAction SilentlyContinue
# GUI hand (slice 2): the source, its build script, the policy, the contract and
# the policy test. Never hand\bin - hand.exe is compiled on each machine by
# hand\build-hand.ps1 (install.ps1, or lib/hand.js on the first arm).
New-Item -ItemType Directory -Force "$stage\hand" | Out-Null
foreach ($f in @('hand.cs', 'build-hand.ps1', 'operator-launch.cs', 'build-operator-launch.ps1', 'policy.json', 'PROTOCOL.md', 'policy.test.js')) {
  $src = Join-Path $bridge "hand\$f"
  if (Test-Path $src) { Copy-Item $src "$stage\hand\" }
  else { Write-Warning "pack: bridge\hand\$f missing - a bridge updated from this zip cannot build the hand" }
}
# Never ship machine-local state even if present
Remove-Item "$stage\config.json" -Force -ErrorAction SilentlyContinue
Remove-Item "$stage\data" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item "$stage\hand\bin" -Recurse -Force -ErrorAction SilentlyContinue

if (Test-Path $out) { Remove-Item $out -Force }
Compress-Archive -Path "$stage\*" -DestinationPath $out -Force
Remove-Item $stage -Recurse -Force

# Version marker for the PWA's "Update bridge" button
$ver = (Get-Content (Join-Path $bridge 'package.json') -Raw | ConvertFrom-Json).version
$verJson = @{ version = $ver; packedAt = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress
Set-Content -Path (Join-Path $root 'web\bridge-version.json') -Value $verJson -Encoding Ascii
Write-Host "packed v$ver → $out"
