import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { config } from '../ai/config.js';

export const ALLOWED_CREDENTIAL_KEYS = [
  'GMAIL_CLIENT_ID',
  'GMAIL_CLIENT_SECRET',
  'GMAIL_REFRESH_TOKEN',
  'GMAIL_SENDER_EMAIL',
  'OPENCLAW_AGENT_SECRET',
  'CUSTOM_API_KEY'
];

export const SettingsUpdateSchema = z.object({
  ollamaModel: z.string().trim().min(1).max(120).optional(),
  allowMemoryStorage: z.boolean().optional(),
  launchAtStartup: z.boolean().optional(),
  minimizeToTray: z.boolean().optional(),
  desktopNotifications: z.boolean().optional(),
  lowPowerMode: z.boolean().optional(),
  permissions: z.object({
    requireBrowserDomainApproval: z.boolean().optional(),
    requireJobSubmitApproval: z.boolean().optional(),
    requireEmailSendApproval: z.boolean().optional(),
    strictSandbox: z.boolean().optional()
  }).optional()
});

const DEFAULT_SETTINGS = {
  ollamaModel: config.ollamaModel,
  allowMemoryStorage: true,
  launchAtStartup: false,
  minimizeToTray: true,
  desktopNotifications: true,
  lowPowerMode: false,
  permissions: {
    requireBrowserDomainApproval: true,
    requireJobSubmitApproval: true,
    requireEmailSendApproval: true,
    strictSandbox: true
  }
};

function deriveVaultKey() {
  const material = process.env.BROWSER_AUTH_SECRET || `${os.hostname()}:${os.userInfo().username}:ultron-local-vault`;
  return crypto.scryptSync(material, 'ultron-phase8-vault-salt', 32);
}

function encryptVaultJson(obj) {
  const key = deriveVaultKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: ciphertext.toString('base64')
  });
}

function decryptVaultJson(raw) {
  const payload = JSON.parse(raw);
  const key = deriveVaultKey();
  const iv = Buffer.from(payload.iv, 'base64');
  const tag = Buffer.from(payload.tag, 'base64');
  const ciphertext = Buffer.from(payload.data, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(plaintext);
}

function maskValue(value) {
  const str = String(value || '');
  if (!str) return '';
  if (str.length <= 4) return '••••';
  return `••••${str.slice(-4)}`;
}

export class SettingsVaultStore {
  constructor({
    settingsPath = config.settingsPath,
    vaultPath = config.vaultPath,
    gmailClient = null
  } = {}) {
    this.settingsPath = path.resolve(settingsPath);
    this.vaultPath = path.resolve(vaultPath);
    this.gmailClient = gmailClient;
    this.settings = { ...DEFAULT_SETTINGS, permissions: { ...DEFAULT_SETTINGS.permissions } };
    this.credentials = {};
  }

  async init() {
    await fs.mkdir(path.dirname(this.settingsPath), { recursive: true });
    await fs.mkdir(path.dirname(this.vaultPath), { recursive: true });

    try {
      const rawSettings = await fs.readFile(this.settingsPath, 'utf8');
      const parsed = JSON.parse(rawSettings);
      this.settings = {
        ...DEFAULT_SETTINGS,
        ...parsed,
        permissions: { ...DEFAULT_SETTINGS.permissions, ...(parsed.permissions || {}) }
      };
      if (this.settings.ollamaModel) {
        config.ollamaModel = this.settings.ollamaModel;
      }
    } catch {
      await this.saveSettings();
    }

    try {
      const rawVault = await fs.readFile(this.vaultPath, 'utf8');
      this.credentials = decryptVaultJson(rawVault);
      this._applyCredentialsToRuntime();
    } catch {
      this.credentials = {};
    }
  }

  _applyCredentialsToRuntime() {
    for (const [k, entry] of Object.entries(this.credentials)) {
      if (entry?.value) {
        process.env[k] = entry.value;
      }
    }
    if (this.gmailClient) {
      if (this.credentials.GMAIL_CLIENT_ID?.value) this.gmailClient.clientId = this.credentials.GMAIL_CLIENT_ID.value;
      if (this.credentials.GMAIL_CLIENT_SECRET?.value) this.gmailClient.clientSecret = this.credentials.GMAIL_CLIENT_SECRET.value;
      if (this.credentials.GMAIL_REFRESH_TOKEN?.value) this.gmailClient.refreshToken = this.credentials.GMAIL_REFRESH_TOKEN.value;
      if (this.credentials.GMAIL_SENDER_EMAIL?.value) this.gmailClient.senderEmail = this.credentials.GMAIL_SENDER_EMAIL.value;
    }
  }

  async saveSettings() {
    await fs.writeFile(this.settingsPath, JSON.stringify(this.settings, null, 2), 'utf8');
  }

  getSettings() {
    return {
      ...this.settings,
      permissions: { ...this.settings.permissions }
    };
  }

  async updateSettings(patch) {
    const parsed = SettingsUpdateSchema.parse(patch);
    this.settings = {
      ...this.settings,
      ...parsed,
      permissions: {
        ...this.settings.permissions,
        ...(parsed.permissions || {})
      }
    };
    if (parsed.ollamaModel) {
      config.ollamaModel = parsed.ollamaModel;
    }
    await this.saveSettings();
    return this.getSettings();
  }

  listCredentialSummaries() {
    return ALLOWED_CREDENTIAL_KEYS.map(key => {
      const stored = this.credentials[key];
      const fromEnv = !stored?.value && process.env[key];
      if (stored?.value) {
        return {
          key,
          configured: true,
          source: 'encrypted-vault',
          masked: maskValue(stored.value),
          updatedAt: stored.updatedAt
        };
      }
      if (fromEnv) {
        return {
          key,
          configured: true,
          source: 'environment',
          masked: maskValue(process.env[key]),
          updatedAt: null
        };
      }
      return { key, configured: false, source: null, masked: null, updatedAt: null };
    });
  }

  async setCredential(key, value) {
    if (!ALLOWED_CREDENTIAL_KEYS.includes(key)) {
      throw new Error(`Unsupported credential key "${key}".`);
    }
    const clean = String(value || '').trim();
    if (!clean) {
      throw new Error('Credential value must not be empty.');
    }
    this.credentials[key] = {
      value: clean,
      updatedAt: new Date().toISOString()
    };
    await fs.writeFile(this.vaultPath, encryptVaultJson(this.credentials), 'utf8');
    this._applyCredentialsToRuntime();
    return { key, configured: true, masked: maskValue(clean) };
  }

  async deleteCredential(key) {
    if (!ALLOWED_CREDENTIAL_KEYS.includes(key)) {
      throw new Error(`Unsupported credential key "${key}".`);
    }
    delete this.credentials[key];
    await fs.writeFile(this.vaultPath, encryptVaultJson(this.credentials), 'utf8');
    return { key, deleted: true };
  }
}
