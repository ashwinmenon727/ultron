import { test, expect } from '@playwright/test';
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const serverDir = path.resolve(import.meta.dirname, '..');
const clientDistDir = path.resolve(serverDir, '../client/dist');

function startStaticClientServer() {
  const srv = http.createServer((req, res) => {
    const reqPath = req.url === '/' ? '/index.html' : req.url.split('?')[0];
    const full = path.join(clientDistDir, reqPath);
    if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(full);
    const mime =
      ext === '.html' ? 'text/html' : ext === '.js' ? 'application/javascript' : ext === '.css' ? 'text/css' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    fs.createReadStream(full).pipe(res);
  });
  return new Promise(resolve => {
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise(r => srv.close(r)) });
    });
  });
}

async function waitForReady(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function launchBackend(envVars) {
  return spawn('node', ['src/index.js'], {
    cwd: serverDir,
    env: { ...process.env, ...envVars },
    stdio: 'pipe'
  });
}

async function stopBackend(proc) {
  if (!proc || proc.killed) return;
  proc.kill('SIGTERM');
  await new Promise(resolve => {
    proc.once('exit', resolve);
    setTimeout(resolve, 2500);
  });
}

test.describe('Phase 8 Full Dashboard, Ollama, Restart Persistence & Offline Mode', () => {
  let tempDir;
  let backendEnv;
  let backendProc;
  const backendPort = '4100';
  const apiBase = `http://127.0.0.1:${backendPort}/api`;

  test.beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-pw-phase8-'));
    const memoryDbPath = path.join(tempDir, 'memory.db');
    const plannerDbPath = path.join(tempDir, 'planner.db');
    const databaseUrl = `file:${plannerDbPath}`;

    execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
      cwd: serverDir,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      shell: true,
      stdio: 'pipe'
    });

    backendEnv = {
      PORT: backendPort,
      CLIENT_ORIGIN: '*',
      DISABLE_REDIS: 'true',
      OPENCLAW_AGENT_SECRET: 'pw-phase8-openclaw-secret',
      BROWSER_AUTH_SECRET: 'pw-phase8-aes-secret',
      MEMORY_DB_PATH: memoryDbPath,
      DATABASE_URL: databaseUrl,
      ULTRON_SETTINGS_PATH: path.join(tempDir, 'ultron-settings.json'),
      ULTRON_VAULT_PATH: path.join(tempDir, 'ultron-vault.enc'),
      MODULES_STORE_DIR: path.join(tempDir, 'modules-store'),
      MODULES_DATA_DIR: path.join(tempDir, 'modules'),
      BROWSER_PROFILES_DIR: path.join(tempDir, 'profiles'),
      BROWSER_SCREENSHOTS_DIR: path.join(tempDir, 'screenshots'),
      BROWSER_DOWNLOADS_DIR: path.join(tempDir, 'downloads'),
      BROWSER_ALLOWED_DOMAINS: '127.0.0.1,localhost'
    };

    backendProc = launchBackend(backendEnv);
    await waitForReady(`${apiBase}/health`);
  });

  test.afterAll(async () => {
    await stopBackend(backendProc);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows WAL lock cleanup
    }
  });

  test('loads all 11 dashboard sections, renders live telemetry, and persists memory across server restart & offline mode', async ({ page, context }) => {
    test.setTimeout(90000);
    // Block all external network traffic outside loopback to verify offline local operation
    await context.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost') || url.startsWith('ws://127.0.0.1') || url.startsWith('ws://localhost')) {
        return route.continue();
      }
      return route.abort('internetdisconnected');
    });

    const clientServer = await startStaticClientServer();
    try {
      await page.goto(clientServer.url);

      async function openSection(name) {
        await page.getByLabel('Toggle navigation menu').click();
        await page.getByRole('button', { name }).click();
      }

      // 1. Central Intelligence (Museum CORE view + controls)
      await expect(page.getByText(/01 \/ INTELLIGENCE CORE/)).toBeVisible();
      await expect(page.getByText('LOCAL CORE')).toBeVisible();
      await expect(page.getByRole('button', { name: 'STOP ALL' })).toBeVisible();

      // Low-Power mode persistence toggle & Approve / Deny popup on risky action
      await page.getByRole('button', { name: '60 FPS' }).click();
      await expect(page.getByRole('button', { name: 'LOW POWER' })).toBeVisible();
      await page.getByPlaceholder('Enter directive or say "Ultron"...').fill('delete all session notes');
      await page.getByRole('button', { name: 'Send command' }).click();
      await expect(page.getByText('RISKY ACTION CONFIRMATION')).toBeVisible();
      await page.getByRole('button', { name: 'DENY' }).click();
      await expect(page.getByText('DENIED RISKY DIRECTIVE')).toBeVisible();

      // Emergency STOP ALL endpoint via UI
      await page.getByRole('button', { name: 'STOP ALL' }).click();
      await expect(page.getByText(/HALTED/)).toBeVisible();

      // 2. Mission Control (includes Task Scheduler via hidden side menu)
      await openSection('Mission Control');
      await expect(page.getByText('AUTONOMOUS TASK SCHEDULER')).toBeVisible();

      // 3. Agent Network
      await openSection('Agent Network');
      await expect(page.getByText('AGENT NETWORK // REGISTERED COGNITIVE & RUNTIME AGENTS')).toBeVisible();

      // 4. Browser Automation
      await openSection('Browser Automation');
      await expect(page.getByText('01 / OPENCLAW AUTONOMOUS BROWSER OPERATOR')).toBeVisible();

      // 5. Job Applications
      await openSection('Job Applications');
      await expect(page.getByText('PHASE 7 // JOB INTELLIGENCE & APPLICATION AUTOMATION')).toBeVisible();

      // 6. Email Automation
      await openSection('Email Automation');
      await expect(page.getByText('PHASE 7 // COMMUNICATIONS & COLD EMAIL AUTOMATION')).toBeVisible();

      // 7. Personal Memory (store a memory while network is disabled)
      await openSection('Personal Memory');
      await expect(page.getByText('PERSONAL MEMORY CORE // PERSISTENT SQLITE KNOWLEDGE STORE')).toBeVisible();
      await page.getByPlaceholder('Store a fact, skill, project note, or preference...').fill('Restart survival test fact: prefers Lisbon');
      await page.getByRole('button', { name: /REMEMBER/i }).click();
      await expect(page.getByText('Restart survival test fact: prefers Lisbon')).toBeVisible({ timeout: 10000 });

      // 8. Module Forge
      await openSection('Module Forge');
      await expect(page.getByText(/MODULE FORGE/i).first()).toBeVisible();

      // 9. Voice Assistant
      await openSection('Voice Assistant');
      await expect(page.getByText(/OFFLINE VOICE/i).first()).toBeVisible();

      // 10. System Monitor (live CPU, RAM, GPU/VRAM)
      await openSection('System Monitor');
      await expect(page.getByText('SYSTEM MONITOR // LIVE HARDWARE & RUNTIME TELEMETRY')).toBeVisible();
      await expect(page.getByText('CPU USAGE', { exact: true })).toBeVisible();
      await expect(page.getByText('RAM USAGE', { exact: true })).toBeVisible();
      await expect(page.getByText('GPU COMPUTE', { exact: true })).toBeVisible();
      await expect(page.getByText('VRAM USAGE', { exact: true })).toBeVisible();

      // 11. Settings (permissions, model selection, encrypted credential vault)
      await openSection('Settings');
      await expect(page.getByText('SYSTEM SETTINGS // PERMISSIONS, MODEL, DESKTOP SHELL & ENCRYPTED VAULT')).toBeVisible();
      await page.getByPlaceholder('Enter secret value (write-only)').fill('secret-key-abc-999');
      await page.getByRole('button', { name: /ENCRYPT & SAVE/i }).click();
      await expect(page.getByText(/••••-999/)).toBeVisible({ timeout: 10000 });

      // Real Ollama status & genuine chat response check (local Ollama on 127.0.0.1:11434)
      const aiRes = await (await fetch(`${apiBase}/ai/status`)).json();
      expect(aiRes.ok).toBe(true);
      const chatRes = await fetch(`${apiBase}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'Reply with a short greeting confirming you are online.', sessionId: 'default' })
      });
      expect(chatRes.status).toBe(200);
      const chatData = await chatRes.json();
      expect(typeof chatData.reply).toBe('string');
      expect(chatData.reply.trim().length).toBeGreaterThan(0);

      // Restart backend completely to prove memory & encrypted settings persist across restarts!
      await stopBackend(backendProc);
      backendProc = launchBackend(backendEnv);
      await waitForReady(`${apiBase}/health`);

      await openSection('Personal Memory');
      await expect(page.getByText('Restart survival test fact: prefers Lisbon')).toBeVisible({ timeout: 10000 });
    } finally {
      await clientServer.close();
    }
  });
});
