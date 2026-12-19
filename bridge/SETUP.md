# Mothership Bridge Setup, Update & Recovery

Mothership connects your phone or browser to computers you control through a private Cloudflare Worker relay. Each computer runs the **Mothership bridge**, which dials **out** over WebSocket — no inbound ports, no VPN, and no tunnels.

## 1. First Install (Windows)

**Prerequisites:** Windows 10/11, [Node.js 20 or newer](https://nodejs.org/en/download), your deployed private Mothership Worker URL and `HUB_TOKEN`, and at least one supported agent CLI installed on the machine (such as Claude Code, Codex, Grok CLI, Antigravity, or OpenCode).

1. Download and extract `bridge.zip` (from your Hub URL `/bridge.zip` or GitHub Releases) into `%USERPROFILE%\mothership-bridge`.
2. Open PowerShell inside `%USERPROFILE%\mothership-bridge` and run:
   ```powershell
   .\install.ps1 -HubUrl https://<your-mothership-hub> -Machine <short-computer-name>
   ```
3. Enter your `HUB_TOKEN` at the masked prompt. The installer encrypts it with Windows DPAPI for your user account under `%APPDATA%\Mothership\hub-token.dpapi` — never in plaintext `config.json`.
4. The installer installs dependencies, registers the `MothershipBridge` scheduled task (refusing to clobber a different folder's task unless `-Force` is passed), writes `install.manifest.json`, and starts the bridge.
5. Sign into your preferred AI CLIs directly on the machine (`claude`, `codex`, `grok`, `agy`, `opencode`). Mothership never asks for your provider passwords.

## 2. Status, Update & Rollback

- **Check status (prints zero secrets):**
  ```powershell
  .\install.ps1 -Status
  ```
- **Preview an update without changing files:**
  ```powershell
  .\update.ps1 -ZipPath .\bridge.zip -PlanOnly
  ```
- **Apply a downloaded `bridge.zip` safely (with automatic rollback):**
  ```powershell
  .\update.ps1 -ZipPath .\bridge.zip -InstallDir "$env:USERPROFILE\mothership-bridge"
  ```
  `update.ps1` validates the zip, snapshots existing bridge files to a temp backup, stops the scheduled task, overlays the update, and runs `.\install.ps1 -Update`. If anything fails, it automatically restores the previous bridge files and restarts the task while preserving `config.json`, `data/`, and your DPAPI token.

## 3. Clean Uninstall

```powershell
.\install.ps1 -Uninstall -PlanOnly   # preview what will be removed
.\install.ps1 -Uninstall             # prompts for typed confirmation: UNINSTALL MOTHERSHIP
```

Uninstall verifies `install.manifest.json` and the scheduled task's target folder before touching anything. It stops and removes the `MothershipBridge` scheduled task, removes `%APPDATA%\Mothership\hub-token.dpapi`, and deletes the bridge install directory. Your project folders, Node.js, and provider CLI logins remain untouched. To revoke a retired machine's access completely, rotate `HUB_TOKEN` on your Cloudflare Worker (`npx wrangler@4 secret put HUB_TOKEN`).
