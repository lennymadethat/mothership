'use strict';
const os = require('os');
const path = require('path');

const homeDir = process.env.USERPROFILE || os.homedir();
const repoRoot = path.resolve(__dirname, '..', '..');
const vaultRoot = process.env.MOTHERSHIP_VAULT_ROOT || (process.platform === 'win32' ? 'C:\\MothershipVault' : '/var/mothership-vault');
const driveRoot = process.env.MOTHERSHIP_DRIVE_ROOT || path.dirname(vaultRoot);
const envMasterPath = process.env.MOTHERSHIP_ENV_MASTER || path.join(homeDir, '.mothership', '.env');
const AGENT_ROOT = process.env.MOTHERSHIP_AGENT_ROOT || path.join(homeDir, 'mothership-agents');
const AGENT_SLUG_RE = /^[a-z][a-z0-9-]{0,31}$/;

function laneCwd(lane, slug) {
  if (lane === 'carl') return homeDir;
  if (lane === 'agents') {
    if (!slug || !AGENT_SLUG_RE.test(String(slug))) return null;
    return path.join(AGENT_ROOT, slug);
  }
  return null;
}

function vaultPath(...parts) {
  return path.join(vaultRoot, ...parts);
}

module.exports = {
  homeDir, repoRoot, vaultRoot, driveRoot, envMasterPath,
  laneCwd, AGENT_ROOT, AGENT_SLUG_RE, vaultPath,
};
