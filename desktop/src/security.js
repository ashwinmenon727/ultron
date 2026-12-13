import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

export const ALLOWED_IPC_SCHEMAS = {
  'ultron:app:get-info': z.undefined().optional(),
  'ultron:app:restart': z.undefined().optional(),
  'ultron:services:status': z.undefined().optional(),
  'ultron:settings:get': z.undefined().optional(),
  'ultron:settings:set': z.object({
    launchAtStartup: z.boolean().optional(),
    launchMinimized: z.boolean().optional(),
    minimizeToTray: z.boolean().optional(),
    desktopNotifications: z.boolean().optional()
  }).strict(),
  'ultron:window:control': z.object({
    action: z.enum(['minimize', 'maximize', 'hide-to-tray', 'show'])
  }).strict(),
  'ultron:notify': z.object({
    title: z.string().trim().min(1).max(100),
    body: z.string().trim().min(1).max(300)
  }).strict(),
  'ultron:updates:check': z.undefined().optional(),
  'ultron:apps:launch': z.object({
    appId: z.enum(['notepad', 'calculator', 'chrome', 'vscode', 'explorer', 'task_manager'])
  }).strict(),
  'ultron:workspace:read-log': z.object({
    filename: z.string().trim().min(1).max(120).regex(/^[a-zA-Z0-9._-]+$/)
  }).strict()
};

export const ALLOWED_IPC_CHANNELS = Object.freeze(Object.keys(ALLOWED_IPC_SCHEMAS));

export function validateIpcRequest(channel, payload) {
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_IPC_SCHEMAS, channel)) {
    const err = new Error(`IPC channel "${channel}" is not on the security allowlist.`);
    err.code = 'IPC_CHANNEL_NOT_ALLOWED';
    throw err;
  }

  const schema = ALLOWED_IPC_SCHEMAS[channel];
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    const err = new Error(`Invalid IPC payload for channel "${channel}": ${parsed.error.issues[0]?.message || 'Validation error'}`);
    err.code = 'IPC_PAYLOAD_INVALID';
    throw err;
  }

  return parsed.data;
}

export function resolveSafePath(designatedRoot, targetRelativePath) {
  const root = path.resolve(designatedRoot);
  const raw = String(targetRelativePath || '');
  if (!raw || raw.includes('\0')) {
    const err = new Error('Invalid relative path.');
    err.code = 'PATH_OUTSIDE_SANDBOX';
    throw err;
  }

  const resolved = path.resolve(root, raw);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    const err = new Error(`Access denied: "${targetRelativePath}" escapes designated directory "${root}".`);
    err.code = 'PATH_OUTSIDE_SANDBOX';
    throw err;
  }

  return resolved;
}

function fallbackKey() {
  const seed = process.env.BROWSER_AUTH_SECRET || `${os.hostname()}:${os.userInfo().username}:ultron-desktop`;
  return crypto.scryptSync(seed, 'ultron-desktop-cipher-v1', 32);
}

export class DesktopCredentialCipher {
  constructor({ safeStorage = null } = {}) {
    this.safeStorage = safeStorage;
  }

  encryptSecret(plaintext) {
    const value = String(plaintext || '');
    if (!value) throw new Error('Secret must not be empty.');

    if (this.safeStorage?.isEncryptionAvailable?.()) {
      const buf = this.safeStorage.encryptString(value);
      return JSON.stringify({ mode: 'dpapi', data: buf.toString('base64') });
    }

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', fallbackKey(), iv);
    const enc = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return JSON.stringify({
      mode: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: enc.toString('base64')
    });
  }

  decryptSecret(serialized) {
    const payload = JSON.parse(serialized);
    if (payload.mode === 'dpapi') {
      if (!this.safeStorage?.isEncryptionAvailable?.()) {
        throw new Error('OS safeStorage is unavailable to decrypt DPAPI secret.');
      }
      return this.safeStorage.decryptString(Buffer.from(payload.data, 'base64'));
    }

    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      fallbackKey(),
      Buffer.from(payload.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(payload.data, 'base64')),
      decipher.final()
    ]).toString('utf8');
  }
}

export async function readDesignatedLog(logsDir, filename) {
  const safePath = resolveSafePath(logsDir, filename);
  return fs.readFile(safePath, 'utf8');
}
