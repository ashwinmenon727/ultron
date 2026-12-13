import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createPrismaClient } from '../src/planning/prisma.js';
import { SqliteMemoryStore } from '../src/memory/sqliteStore.js';
import {
  redactSensitiveData,
  encryptAuthState,
  decryptAuthState,
  signOpenClawPayload,
  verifyOpenClawSignature,
  evaluateActionPermission,
  parseRobotsRules,
  validateNavigationUrl
} from '../src/browser/security.js';
import { BrowserError } from '../src/browser/schemas.js';
import { OpenClawAgentController } from '../src/browser/openclawController.js';
import { PlaywrightBrowserEngine } from '../src/browser/playwrightEngine.js';
import { BrowserManager } from '../src/browser/browserManager.js';
import { createApp } from '../src/app.js';

const SERVER_ROOT = path.resolve(import.meta.dirname, '..');

function setupTempEnv() {
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'ultron-phase6-vitest-'));
  const plannerDbPath = path.join(dir, 'planner.db');
  const memoryDbPath = path.join(dir, 'memory.db');
  const databaseUrl = `file:${plannerDbPath}`;

  execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    shell: true,
    stdio: 'pipe'
  });

  return {
    dir,
    databaseUrl,
    memoryDbPath,
    profilesDir: path.join(dir, 'profiles'),
    screenshotsDir: path.join(dir, 'screenshots'),
    downloadsDir: path.join(dir, 'downloads')
  };
}

describe('Phase 6 Autonomous Browser Agent (Security, OpenClaw, Manager)', () => {
  let ctx;
  let prisma;
  let memoryStore;

  beforeEach(async () => {
    ctx = setupTempEnv();
    prisma = createPrismaClient(ctx.databaseUrl);
    memoryStore = new SqliteMemoryStore({ dbPath: ctx.memoryDbPath });
    await memoryStore.init();
  });

  afterEach(async () => {
    await prisma?.$disconnect();
    await memoryStore?.close();
    fsSync.rmSync(ctx.dir, { recursive: true, force: true });
  });

  it('redacts credentials, encrypts auth state with AES-256-GCM, and enforces HMAC signatures', () => {
    const redacted = redactSensitiveData({
      username: 'ashwin',
      password: 'super-secret-password',
      apiKey: 'sk-123456',
      nested: { cookie: 'sid=abc', safeNote: 'React internship' }
    });
    expect(redacted.password).toBe('[REDACTED]');
    expect(redacted.apiKey).toBe('[REDACTED]');
    expect(redacted.nested.cookie).toBe('[REDACTED]');
    expect(redacted.nested.safeNote).toBe('React internship');

    const rawAuth = { cookies: [{ name: 'sid', value: 'secret-cookie', domain: 'example.com' }] };
    const encrypted = encryptAuthState(rawAuth);
    expect(encrypted.encryptedAuthState).not.toContain('secret-cookie');
    expect(decryptAuthState(encrypted)).toEqual(rawAuth);

    const payload = JSON.stringify({ instruction: 'research https://example.com' });
    const { timestamp, signature } = signOpenClawPayload(payload);
    expect(verifyOpenClawSignature({ rawBody: payload, signatureHeader: signature, timestampHeader: timestamp })).toBe(true);

    expect(() =>
      verifyOpenClawSignature({
        rawBody: payload,
        signatureHeader: 'sha256=0000',
        timestampHeader: timestamp
      })
    ).toThrow(BrowserError);

    expect(() =>
      verifyOpenClawSignature({
        rawBody: payload,
        signatureHeader: signature,
        timestampHeader: String(Date.now() - 120_000)
      })
    ).toThrow(BrowserError);
  });

  it('enforces robots.txt, URL protocol restrictions, and sensitive action permission gates', () => {
    expect(() => validateNavigationUrl('file:///etc/passwd')).toThrow(BrowserError);
    expect(() => validateNavigationUrl('javascript:alert(1)')).toThrow(BrowserError);

    const robots = `
User-agent: *
Disallow: /private/
Allow: /private/public-info
`;
    expect(parseRobotsRules(robots, '/private/secret').allowed).toBe(false);
    expect(parseRobotsRules(robots, '/private/public-info').allowed).toBe(true);
    expect(parseRobotsRules(robots, '/jobs').allowed).toBe(true);

    // Unlisted domain requires approval
    const unlistedGate = evaluateActionPermission({
      action: { actionType: 'NAVIGATE', target: 'https://unlisted.example.org/jobs', reason: 'Navigate', payload: {} },
      allowedDomains: ['127.0.0.1']
    });
    expect(unlistedGate.requiresApproval).toBe(true);
    expect(unlistedGate.category).toBe('UNLISTED_DOMAIN');

    // Form submit requires approval even on allowlisted domain
    const submitGate = evaluateActionPermission({
      action: { actionType: 'SUBMIT_FORM', target: '#apply-form', reason: 'Submit form', payload: {} },
      currentUrl: 'http://127.0.0.1:4199/jobs',
      allowedDomains: ['127.0.0.1']
    });
    expect(submitGate.requiresApproval).toBe(true);
    expect(submitGate.category).toBe('FORM_SUBMIT');

    // Personal data fill requires approval
    const personalGate = evaluateActionPermission({
      action: {
        actionType: 'FILL_FORM',
        target: '#email-input',
        reason: 'Fill email',
        payload: { value: 'user@example.com' }
      },
      currentUrl: 'http://127.0.0.1:4199/jobs',
      allowedDomains: ['127.0.0.1']
    });
    expect(personalGate.requiresApproval).toBe(true);
    expect(personalGate.category).toBe('PERSONAL_DATA');

    // Large download above threshold requires approval
    const downloadGate = evaluateActionPermission({
      action: { actionType: 'DOWNLOAD_FILE', target: 'http://127.0.0.1:4199/big.zip', reason: 'Download', payload: {} },
      allowedDomains: ['127.0.0.1'],
      maxAutoDownloadBytes: 1024,
      estimatedDownloadBytes: 4096
    });
    expect(downloadGate.requiresApproval).toBe(true);
    expect(downloadGate.category).toBe('LARGE_DOWNLOAD');
  });

  it('validates OpenClaw model plans with Zod and retries transient action failures in BrowserManager', async () => {
    const controller = new OpenClawAgentController({
      chatFn: async () => ({ reply: 'not valid json from model' })
    });

    await expect(
      controller.planBrowserTask({ instruction: 'research https://example.com', useOllama: true })
    ).rejects.toThrow(BrowserError);

    let navAttempts = 0;
    const fakeEngine = {
      async init() {},
      async launchSession() { return {}; },
      async getSessionStateSnapshot() { return { cookies: [{ name: 's', value: 'secret-token', domain: '127.0.0.1' }] }; },
      async closeSession() { return null; },
      async probeDownloadSize() { return 100; },
      async executeAction({ action }) {
        if (action.actionType === 'NAVIGATE') {
          navAttempts += 1;
          if (navAttempts === 1) throw new Error('Transient connection reset');
          return { url: action.target, title: 'Demo Page', screenshotFilename: 'ok.png' };
        }
        return { title: 'Demo Page', headings: ['React Jobs'] };
      }
    };

    const validController = new OpenClawAgentController({
      chatFn: async () => ({
        reply: JSON.stringify({
          objective: 'Research demo jobs',
          targetUrl: 'http://127.0.0.1:4999/jobs',
          actions: [
            { actionType: 'NAVIGATE', target: 'http://127.0.0.1:4999/jobs', reason: 'Open page', maxAttempts: 2 },
            { actionType: 'EXTRACT_CONTENT', target: 'body', reason: 'Extract page content', maxAttempts: 1 }
          ]
        })
      })
    });

    const manager = new BrowserManager({
      prisma,
      engine: fakeEngine,
      controller: validController,
      profilesDir: ctx.profilesDir,
      screenshotsDir: ctx.screenshotsDir,
      downloadsDir: ctx.downloadsDir,
      defaultAllowedDomains: ['127.0.0.1'],
      retryBaseDelayMs: 10
    });
    await manager.init();

    const task = await manager.createTask({ instruction: 'research http://127.0.0.1:4999/jobs' });
    const idlePromise = manager.waitForTaskIdle(task.id, 10000);
    const finished = await idlePromise;

    expect(finished.status).toBe('COMPLETED');
    expect(navAttempts).toBe(2);
    expect(finished.completedActions.length).toBe(2);
    expect(finished.failedActions.length).toBe(0);

    // Ensure session API never exposes encrypted/decrypted auth tokens
    const sessions = await manager.listSessions();
    expect(sessions[0].hasSavedAuthState).toBe(true);
    expect(JSON.stringify(sessions[0])).not.toContain('secret-token');
    expect(sessions[0].encryptedAuthState).toBeUndefined();
  });

  it('rejects unauthenticated OpenClaw dispatch over HTTP with 401 and accepts valid HMAC', async () => {
    const fakeEngine = {
      async init() {},
      async launchSession() { return {}; },
      async getSessionStateSnapshot() { return null; },
      async closeSession() { return null; },
      async probeDownloadSize() { return null; },
      async executeAction({ action }) {
        return { url: action.target, title: 'Example', headings: ['Hello'] };
      }
    };
    const controller = new OpenClawAgentController({ useOllama: false });
    const manager = new BrowserManager({
      prisma,
      engine: fakeEngine,
      controller,
      profilesDir: ctx.profilesDir,
      screenshotsDir: ctx.screenshotsDir,
      downloadsDir: ctx.downloadsDir,
      defaultAllowedDomains: ['127.0.0.1']
    });
    await manager.init();

    const app = createApp({ memoryStore, browserManager: manager });
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const bodyStr = JSON.stringify({
        instruction: 'research http://127.0.0.1:4999',
        actions: [{ actionType: 'NAVIGATE', target: 'http://127.0.0.1:4999', reason: 'Open page' }]
      });

      // Missing signature -> 401
      const unauth = await fetch(`${baseUrl}/api/browser/openclaw/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyStr
      });
      expect(unauth.status).toBe(401);

      // Valid HMAC signature -> 201
      const { timestamp, signature } = signOpenClawPayload(bodyStr);
      const authed = await fetch(`${baseUrl}/api/browser/openclaw/dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-openclaw-timestamp': timestamp,
          'x-openclaw-signature': signature
        },
        body: bodyStr
      });
      expect(authed.status).toBe(201);
      const authedJson = await authed.json();
      await manager.waitForTaskIdle(authedJson.task.id, 5000);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});
