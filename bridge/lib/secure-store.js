'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

const PROTECT = [
  '$ErrorActionPreference = \'Stop\'',
  '$plain = [Console]::In.ReadToEnd()',
  '$secure = ConvertTo-SecureString -String $plain -AsPlainText -Force',
  'ConvertFrom-SecureString -SecureString $secure',
].join('; ');

const UNPROTECT = [
  '$ErrorActionPreference = \'Stop\'',
  '$cipher = [Console]::In.ReadToEnd().Trim()',
  '$secure = ConvertTo-SecureString -String $cipher',
  '$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)',
  'try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }',
].join('; ');

function createSecureStore({
  platform = process.platform,
  env = process.env,
  fileSystem = fs,
  execFileSync = childProcess.execFileSync,
  homeDir = os.homedir(),
  storeName = 'Mothership',
} = {}) {
  const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
  const tokenPath = path.join(appData, storeName, 'hub-token.dpapi');
  const powershell = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

  function run(script, input) {
    try {
      return execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        input: String(input), encoding: 'utf8', windowsHide: true, timeout: 8000,
        maxBuffer: 32 * 1024,
      }).trim();
    } catch {
      throw new Error('Windows could not read or write the protected Mothership hub token for this account.');
    }
  }

  return {
    tokenPath,
    hasToken() { return fileSystem.existsSync(tokenPath); },
    loadToken() {
      if (platform !== 'win32') throw new Error('Protected bridge-token storage is currently supported on Windows only.');
      if (!fileSystem.existsSync(tokenPath)) return null;
      const cipher = fileSystem.readFileSync(tokenPath, 'utf8');
      const token = run(UNPROTECT, cipher);
      if (!token) throw new Error('The protected Mothership hub token is empty. Reinstall the bridge with a valid token.');
      return token;
    },
    saveToken(token) {
      if (platform !== 'win32') throw new Error('Protected bridge-token storage is currently supported on Windows only.');
      const value = String(token || '');
      if (!value) throw new Error('A hub token is required to protect bridge access.');
      const cipher = run(PROTECT, value);
      fileSystem.mkdirSync(path.dirname(tokenPath), { recursive: true });
      fileSystem.writeFileSync(tokenPath, `${cipher}\n`, { encoding: 'utf8', mode: 0o600 });
      return tokenPath;
    },
  };
}

const store = createSecureStore();

function resolveToken(cfg, opts = {}) {
  if (cfg && typeof cfg.token === 'string' && cfg.token.trim()) return cfg.token.trim();
  const envTok = (opts.env || process.env).MOTHERSHIP_HUB_TOKEN;
  if (typeof envTok === 'string' && envTok.trim()) return envTok.trim();
  const s = opts.store || store;
  try {
    if ((opts.platform || process.platform) === 'win32' && s.hasToken()) {
      return s.loadToken() || '';
    }
  } catch (e) {
    console.error('[bridge] DPAPI hub token read failed:', e.message);
  }
  return '';
}

module.exports = {
  createSecureStore,
  resolveToken,
  hasToken: () => store.hasToken(),
  loadToken: () => store.loadToken(),
  saveToken: (token) => store.saveToken(token),
};
