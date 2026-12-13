import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  ALLOWED_IPC_CHANNELS,
  DesktopCredentialCipher,
  readDesignatedLog,
  resolveSafePath,
  validateIpcRequest
} from '../src/security.js';

const DESKTOP_ROOT = path.resolve(import.meta.dirname, '..');

describe('Phase 8 Electron Desktop Security & Packaging', () => {
  it('enforces strict IPC channel allowlist and Zod argument validation', () => {
    expect(ALLOWED_IPC_CHANNELS).toContain('ultron:app:get-info');
    expect(ALLOWED_IPC_CHANNELS).toContain('ultron:settings:set');
    expect(ALLOWED_IPC_CHANNELS).toContain('ultron:services:status');
    expect(ALLOWED_IPC_CHANNELS).toContain('ultron:app:restart');
    expect(ALLOWED_IPC_CHANNELS).toContain('ultron:apps:launch');

    // Valid allowlisted channel & payload (including launchMinimized and app launcher)
    const valid = validateIpcRequest('ultron:window:control', { action: 'hide-to-tray' });
    expect(valid.action).toBe('hide-to-tray');
    const validApp = validateIpcRequest('ultron:apps:launch', { appId: 'notepad' });
    expect(validApp.appId).toBe('notepad');
    expect(() => validateIpcRequest('ultron:apps:launch', { appId: 'powershell' })).toThrow(/Invalid IPC payload/i);
    const validSett = validateIpcRequest('ultron:settings:set', { launchAtStartup: true, launchMinimized: true });
    expect(validSett.launchMinimized).toBe(true);

    // Disallowed arbitrary channel must throw
    expect(() => validateIpcRequest('shell:exec', { cmd: 'calc.exe' })).toThrow(/not on the security allowlist/i);

    // Extra unexpected keys or traversal filenames must be rejected by strict Zod schemas
    expect(() =>
      validateIpcRequest('ultron:settings:set', { launchAtStartup: true, extraUnsafeFlag: true })
    ).toThrow(/Invalid IPC payload/i);

    expect(() =>
      validateIpcRequest('ultron:workspace:read-log', { filename: '../secrets.json' })
    ).toThrow(/Invalid IPC payload/i);
  });

  it('restricts filesystem reads to designated directories and prevents traversal', async () => {
    const tempDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'ultron-desk-jail-'));
    try {
      await fs.writeFile(path.join(tempDir, 'server.log'), 'ULTRON boot ok\n', 'utf8');
      const content = await readDesignatedLog(tempDir, 'server.log');
      expect(content).toContain('ULTRON boot ok');

      expect(() => resolveSafePath(tempDir, '../../Windows/System32/drivers/etc/hosts')).toThrow(/escapes designated directory/i);
      expect(() => resolveSafePath(tempDir, '.')).toThrow(/escapes designated directory/i);
    } finally {
      fsSync.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('encrypts local credentials without storing plaintext and decrypts accurately', () => {
    const cipher = new DesktopCredentialCipher({ safeStorage: null });
    const secret = 'ya29.super-secret-oauth-refresh-token-12345';
    const encrypted = cipher.encryptSecret(secret);

    expect(encrypted).not.toContain(secret);
    expect(JSON.parse(encrypted).mode).toBe('aes-256-gcm');
    expect(cipher.decryptSecret(encrypted)).toBe(secret);
  });

  it('enforces contextIsolation, disables nodeIntegration, and loads Electron preload bridge cleanly', () => {
    const electronBin = path.join(DESKTOP_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
    expect(fsSync.existsSync(electronBin)).toBe(true);

    const smokeUserData = fsSync.mkdtempSync(path.join(os.tmpdir(), 'ultron-smoke-userdata-'));
    const electronEnv = {
      ...process.env,
      PORT: '4119',
      ULTRON_DESKTOP_SMOKE: '1',
      ULTRON_USER_DATA_DIR: smokeUserData,
      DISABLE_REDIS: 'true'
    };
    delete electronEnv.ELECTRON_RUN_AS_NODE;

    try {
      const output = execFileSync(electronBin, ['.'], {
        cwd: DESKTOP_ROOT,
        env: electronEnv,
        encoding: 'utf8',
        timeout: 35_000
      });

      const match = output.match(/\[ULTRON DESKTOP SMOKE\]\s+(\{.*\})/);
      expect(match).toBeTruthy();
      const parsed = JSON.parse(match[1]);
      expect(parsed.hasBridge).toBe(true);
      expect(parsed.info.name).toBe('ULTRON');
      expect(parsed.info.encryptionReady).toBe(true);
    } finally {
      fsSync.rmSync(smokeUserData, { recursive: true, force: true });
    }
  }, 45_000);
});
