import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_MEMORY_DB_PATH = path.join(SERVER_ROOT, 'data', 'ultron-memory.db');
const DEFAULT_MODULES_STORE_DIR = path.join(SERVER_ROOT, 'modules-store');
const DEFAULT_MODULES_DATA_DIR = path.join(SERVER_ROOT, 'data', 'modules');
const DEFAULT_BROWSER_PROFILES_DIR = path.join(SERVER_ROOT, 'data', 'browser-profiles');
const DEFAULT_BROWSER_SCREENSHOTS_DIR = path.join(SERVER_ROOT, 'data', 'browser-screenshots');
const DEFAULT_BROWSER_DOWNLOADS_DIR = path.join(SERVER_ROOT, 'data', 'browser-downloads');

const DEFAULT_PORT = 4100;
const DEFAULT_SETTINGS_PATH = path.join(SERVER_ROOT, 'data', 'ultron-settings.json');
const DEFAULT_VAULT_PATH = path.join(SERVER_ROOT, 'data', 'ultron-vault.enc');
const DEFAULT_CLIENT_DIST_DIR = path.resolve(SERVER_ROOT, '..', 'client', 'dist');
const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
const DEFAULT_OLLAMA_MODEL = 'qwen3:4b';
const DEFAULT_OLLAMA_TIMEOUT_MS = 120_000;
const DEFAULT_OLLAMA_STATUS_TIMEOUT_MS = 5_000;
const DEFAULT_VOICE_SERVICE_URL = 'http://127.0.0.1:4200';
const DEFAULT_CLIENT_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4100',
  'http://127.0.0.1:4100'
];

function parsePositiveInt(rawValue, fallback) {
  if (rawValue === undefined || rawValue === '') return fallback;
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

function normalizeBaseUrl(rawUrl) {
  const candidate = (rawUrl || DEFAULT_OLLAMA_BASE_URL).trim();
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return DEFAULT_OLLAMA_BASE_URL;
    }
    return candidate.replace(/\/+$/, '');
  } catch {
    return DEFAULT_OLLAMA_BASE_URL;
  }
}

function parseClientOrigins(rawOrigin) {
  if (!rawOrigin || !rawOrigin.trim()) return DEFAULT_CLIENT_ORIGINS;
  if (rawOrigin.trim() === '*') return '*';
  const origins = rawOrigin
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
  return origins.length > 0 ? origins : DEFAULT_CLIENT_ORIGINS;
}

export const config = {
  port: parsePositiveInt(process.env.PORT, DEFAULT_PORT),
  clientOrigins: parseClientOrigins(process.env.CLIENT_ORIGIN),
  ollamaBaseUrl: normalizeBaseUrl(process.env.OLLAMA_BASE_URL),
  ollamaModel: (process.env.OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL).trim() || DEFAULT_OLLAMA_MODEL,
  ollamaTimeoutMs: parsePositiveInt(process.env.OLLAMA_TIMEOUT_MS, DEFAULT_OLLAMA_TIMEOUT_MS),
  ollamaStatusTimeoutMs: parsePositiveInt(process.env.OLLAMA_STATUS_TIMEOUT_MS, DEFAULT_OLLAMA_STATUS_TIMEOUT_MS),
  voiceServiceUrl: normalizeBaseUrl(process.env.VOICE_SERVICE_URL || DEFAULT_VOICE_SERVICE_URL),
  memoryDbPath: (process.env.MEMORY_DB_PATH || '').trim() || DEFAULT_MEMORY_DB_PATH,
  modulesStoreDir: (process.env.MODULES_STORE_DIR || '').trim() || DEFAULT_MODULES_STORE_DIR,
  modulesDataDir: (process.env.MODULES_DATA_DIR || '').trim() || DEFAULT_MODULES_DATA_DIR,
  browserProfilesDir: (process.env.BROWSER_PROFILES_DIR || '').trim() || DEFAULT_BROWSER_PROFILES_DIR,
  browserScreenshotsDir: (process.env.BROWSER_SCREENSHOTS_DIR || '').trim() || DEFAULT_BROWSER_SCREENSHOTS_DIR,
  browserDownloadsDir: (process.env.BROWSER_DOWNLOADS_DIR || '').trim() || DEFAULT_BROWSER_DOWNLOADS_DIR,
  settingsPath: (process.env.ULTRON_SETTINGS_PATH || '').trim() || DEFAULT_SETTINGS_PATH,
  vaultPath: (process.env.ULTRON_VAULT_PATH || '').trim() || DEFAULT_VAULT_PATH,
  clientDistDir: (process.env.CLIENT_DIST_DIR || '').trim() || DEFAULT_CLIENT_DIST_DIR,
  browserAllowedDomains: (process.env.BROWSER_ALLOWED_DOMAINS || '')
    .split(',')
    .map(d => d.trim())
    .filter(Boolean)
};
