# Mothership Agent Setup Prompt

Paste this into Claude Code, Codex, or Antigravity on the machine you want to connect:

```text
Set up my private Mothership hub and bridge from this repository:
1. Ask me for my Cloudflare Account ID, create a Workers KV namespace named HUB_KV, and fill both IDs in worker/wrangler.jsonc.
2. Generate a 32-byte random HUB_TOKEN, set it on the Worker via `npx wrangler@4 secret put HUB_TOKEN`, pack the bridge via `./scripts/pack-bridge.ps1`, and deploy `worker/` with `npx wrangler@4 deploy`.
3. Extract `web/bridge.zip` into `$HOME/mothership-bridge` and run `./install.ps1 -HubUrl <MY_WORKER_URL> -Machine <MY_MACHINE_NAME>` so the token is stored in Windows DPAPI and the MothershipBridge task starts automatically.
4. Run `./install.ps1 -Status` to confirm the bridge is online without printing any secrets.
```
