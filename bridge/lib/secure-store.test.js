'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSecureStore, resolveToken } = require('./secure-store');

function withTempStore(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-secure-store-'));
  try { return fn(root); }
  finally {
    const tempRoot = path.resolve(os.tmpdir());
    const target = path.resolve(root);
    assert.ok(target.startsWith(`${tempRoot}${path.sep}`), 'test cleanup remains inside the OS temp folder');
    fs.rmSync(target, { recursive: true, force: true });
  }
}

test('protected hub token is encrypted before local write and decrypted only for the bridge', () => withTempStore((root) => {
  const tokenPath = path.join(root, 'Mothership', 'hub-token.dpapi');
  const secureStore = createSecureStore({
    platform: 'win32',
    env: { APPDATA: root, SystemRoot: 'C:\\Windows' },
    execFileSync: (_exe, args, options) => {
      assert.equal(args[0], '-NoLogo');
      assert.equal(options.windowsHide, true);
      if (args.at(-1).includes('ConvertFrom-SecureString')) {
        assert.equal(options.input, 'synthetic-hub-token');
        return 'dpapi-encrypted-test-payload';
      }
      assert.equal(options.input.trim(), 'dpapi-encrypted-test-payload');
      return 'synthetic-hub-token';
    },
  });

  secureStore.saveToken('synthetic-hub-token');
  assert.equal(secureStore.hasToken(), true);
  assert.equal(fs.readFileSync(tokenPath, 'utf8').trim(), 'dpapi-encrypted-test-payload');
  assert.equal(fs.readFileSync(tokenPath, 'utf8').includes('synthetic-hub-token'), false);
  assert.equal(secureStore.loadToken(), 'synthetic-hub-token');
  assert.equal(resolveToken({}, { platform: 'win32', store: secureStore, env: {} }), 'synthetic-hub-token');
  assert.equal(resolveToken({ token: 'legacy-cfg-token' }, { platform: 'win32', store: secureStore, env: {} }), 'legacy-cfg-token');
}));

test('missing protected token is reported without reading any legacy config', () => withTempStore((root) => {
  const secureStore = createSecureStore({ platform: 'win32', env: { APPDATA: root }, execFileSync: () => { throw new Error('must not run'); } });
  assert.equal(secureStore.hasToken(), false);
  assert.equal(secureStore.loadToken(), null);
  assert.equal(resolveToken({}, { platform: 'win32', store: secureStore, env: {} }), '');
}));

test('non-Windows installs fail closed instead of writing a plaintext token', () => withTempStore((root) => {
  const secureStore = createSecureStore({ platform: 'linux', env: { APPDATA: root }, execFileSync: () => { throw new Error('must not run'); } });
  assert.throws(() => secureStore.saveToken('synthetic-hub-token'), /supported on Windows only/);
  assert.equal(fs.existsSync(path.join(root, 'Mothership', 'hub-token.dpapi')), false);
}));

if (process.platform === 'win32') {
  test('real Windows PowerShell DPAPI encrypt + decrypt round-trip succeeds without mocks', () => withTempStore((root) => {
    const realStore = createSecureStore({ env: { ...process.env, APPDATA: root } });
    realStore.saveToken('real-dpapi-roundtrip-token-98765');
    assert.equal(realStore.loadToken(), 'real-dpapi-roundtrip-token-98765');
  }));
}
