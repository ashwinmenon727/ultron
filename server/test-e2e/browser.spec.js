import { test, expect } from '@playwright/test';
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const serverDir = path.resolve(import.meta.dirname, '..');
const clientDistDir = path.resolve(serverDir, '../client/dist');

function startMockWebsite() {
  const srv = http.createServer((req, res) => {
    const urlPath = req.url.split('?')[0];
    if (urlPath === '/robots.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('User-agent: *\nDisallow: /private/\nAllow: /\n');
      return;
    }
    if (urlPath === '/jobs') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Bengaluru Tech Roles</title></head>
        <body>
          <h1>React Internships</h1>
          <p>Open frontend engineering internship in Bangalore using React and Vite.</p>
          <a href="/guide.txt">Download Internship Guide</a>
          <form id="search-form" action="/search" method="GET">
            <input id="query" name="q" type="text" placeholder="Search role" />
            <input id="email" name="email" type="email" placeholder="Candidate email" />
            <button id="submit-btn" type="submit">Submit Application</button>
          </form>
        </body></html>`);
      return;
    }
    if (urlPath === '/guide.txt') {
      const content = 'ULTRON Internship Guide: React + Vite';
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Length': String(Buffer.byteLength(content))
      });
      res.end(content);
      return;
    }
    if (urlPath === '/private/secret') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><h1>Private Area</h1></body></html>');
      return;
    }
    if (urlPath === '/captcha') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><head><title>Security Check</title></head><body><div class="g-recaptcha" data-sitekey="abc"></div><p>Please verify you are human.</p></body></html>');
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  return new Promise(resolve => {
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise(r => srv.close(r))
      });
    });
  });
}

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

test.describe('Phase 6 Autonomous Browser Agent (Playwright Test)', () => {
  let tempDir;
  let mockSite;
  let backendProc;
  const backendPort = '4100';
  const openclawSecret = 'pw-openclaw-hmac-secret-2026';
  const apiBase = `http://127.0.0.1:${backendPort}/api`;

  test.beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-pw-e2e-'));
    const memoryDbPath = path.join(tempDir, 'memory.db');
    const plannerDbPath = path.join(tempDir, 'planner.db');
    const databaseUrl = `file:${plannerDbPath}`;

    execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
      cwd: serverDir,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      shell: true,
      stdio: 'pipe'
    });

    mockSite = await startMockWebsite();

    backendProc = spawn('node', ['src/index.js'], {
      cwd: serverDir,
      env: {
        ...process.env,
        PORT: backendPort,
        CLIENT_ORIGIN: '*',
        OPENCLAW_AGENT_SECRET: openclawSecret,
        BROWSER_AUTH_SECRET: 'pw-browser-aes-secret-2026',
        MEMORY_DB_PATH: memoryDbPath,
        DATABASE_URL: databaseUrl,
        BROWSER_PROFILES_DIR: path.join(tempDir, 'profiles'),
        BROWSER_SCREENSHOTS_DIR: path.join(tempDir, 'screenshots'),
        BROWSER_DOWNLOADS_DIR: path.join(tempDir, 'downloads'),
        BROWSER_ALLOWED_DOMAINS: '127.0.0.1,localhost',
        DISABLE_REDIS: 'true'
      },
      stdio: 'ignore'
    });

    await waitForReady(`${apiBase}/health`);
  });

  test.afterAll(async () => {
    backendProc?.kill();
    if (backendProc) {
      await new Promise(resolve => backendProc.once('exit', resolve));
    }
    await mockSite?.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows WAL lock cleanup
    }
  });

  test('navigates, extracts content, fills form, downloads file, and blocks unapproved sensitive action', async () => {
    // 1. Happy-path research + non-sensitive form fill + small download
    const sessionRes = await fetch(`${apiBase}/browser/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'PW Research Session', headless: true })
    });
    expect(sessionRes.status).toBe(201);
    const { session } = await sessionRes.json();

    const taskRes = await fetch(`${apiBase}/browser/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        instruction: `research ${mockSite.baseUrl}/jobs`,
        useOllama: false,
        autoRun: true
      })
    });
    expect(taskRes.status).toBe(201);
    const { task: createdTask } = await taskRes.json();

    let finalTask;
    for (let i = 0; i < 30; i += 1) {
      const poll = await (await fetch(`${apiBase}/browser/tasks/${createdTask.id}`)).json();
      finalTask = poll.task;
      if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(finalTask.status)) break;
      await new Promise(r => setTimeout(r, 300));
    }

    expect(finalTask.status).toBe('COMPLETED');
    expect(finalTask.completedActions.length).toBe(2);
    expect(finalTask.completedActions[1].result.headings).toContain('React Internships');
    expect(finalTask.latestScreenshotUrl).toMatch(/^\/api\/browser\/screenshots\//);

    // Verify screenshot endpoint serves real PNG bytes
    const imgRes = await fetch(`http://127.0.0.1:${backendPort}${finalTask.latestScreenshotUrl}`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get('content-type')).toContain('image/png');

    // 2. Permission gate blocks an unapproved SUBMIT_FORM action via OpenClaw / direct dispatch
    const { signOpenClawPayload } = await import('../src/browser/security.js');
    const gatedBody = JSON.stringify({
      sessionId: session.id,
      instruction: `research ${mockSite.baseUrl}/jobs and submit application`,
      targetUrl: `${mockSite.baseUrl}/jobs`,
      actions: [
        { actionType: 'NAVIGATE', target: `${mockSite.baseUrl}/jobs`, reason: 'Open job page' },
        { actionType: 'FILL_FORM', target: '#query', reason: 'Fill search keyword', payload: { value: 'React' } },
        { actionType: 'DOWNLOAD_FILE', target: `${mockSite.baseUrl}/guide.txt`, reason: 'Download guide' },
        { actionType: 'SUBMIT_FORM', target: '#search-form', reason: 'Submit form' }
      ]
    });
    const { timestamp, signature } = signOpenClawPayload(gatedBody, String(Date.now()), openclawSecret);
    const gatedRes = await fetch(`${apiBase}/browser/openclaw/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-openclaw-timestamp': timestamp,
        'x-openclaw-signature': signature
      },
      body: gatedBody
    });
    expect(gatedRes.status).toBe(201);
    const { task: gatedTask } = await gatedRes.json();

    let pausedTask;
    for (let i = 0; i < 40; i += 1) {
      const poll = await (await fetch(`${apiBase}/browser/tasks/${gatedTask.id}`)).json();
      pausedTask = poll.task;
      if (pausedTask.status === 'AWAITING_APPROVAL') break;
      await new Promise(r => setTimeout(r, 300));
    }

    expect(pausedTask.status).toBe('AWAITING_APPROVAL');
    expect(pausedTask.completedActions.map(a => a.actionType)).toEqual([
      'NAVIGATE',
      'FILL_FORM',
      'DOWNLOAD_FILE'
    ]);
    const approval = pausedTask.approvals.find(a => a.status === 'PENDING');
    expect(approval).toBeTruthy();
    expect(approval.category).toBe('FORM_SUBMIT');

    // Reject the gated submission -> action must be recorded as BLOCKED
    await fetch(`${apiBase}/browser/tasks/${gatedTask.id}/approvals/${approval.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'REJECTED', note: 'Do not submit without review' })
    });

    let afterReject;
    for (let i = 0; i < 20; i += 1) {
      const poll = await (await fetch(`${apiBase}/browser/tasks/${gatedTask.id}`)).json();
      afterReject = poll.task;
      if (afterReject.status === 'COMPLETED') break;
      await new Promise(r => setTimeout(r, 200));
    }
    expect(afterReject.blockedActions.length).toBe(1);
    expect(afterReject.blockedActions[0].actionType).toBe('SUBMIT_FORM');

    // 3. Respects robots.txt Disallow (/private/secret) and pauses on CAPTCHA (/captcha)
    const robotsBody = JSON.stringify({
      sessionId: session.id,
      instruction: `research ${mockSite.baseUrl}/private/secret`,
      targetUrl: `${mockSite.baseUrl}/private/secret`,
      actions: [
        { actionType: 'NAVIGATE', target: `${mockSite.baseUrl}/private/secret`, reason: 'Check disallowed path' }
      ]
    });
    const rSig = signOpenClawPayload(robotsBody, String(Date.now()), openclawSecret);
    const robotsTaskRes = await (
      await fetch(`${apiBase}/browser/openclaw/dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-openclaw-timestamp': rSig.timestamp,
          'x-openclaw-signature': rSig.signature
        },
        body: robotsBody
      })
    ).json();

    let robotsDone;
    for (let i = 0; i < 20; i += 1) {
      robotsDone = (await (await fetch(`${apiBase}/browser/tasks/${robotsTaskRes.task.id}`)).json()).task;
      if (['COMPLETED', 'FAILED'].includes(robotsDone.status)) break;
      await new Promise(r => setTimeout(r, 200));
    }
    expect(robotsDone.blockedActions.length).toBe(1);
    expect(robotsDone.blockedActions[0].errorMessage).toContain('robots.txt');

    const captchaBody = JSON.stringify({
      sessionId: session.id,
      instruction: `research ${mockSite.baseUrl}/captcha`,
      targetUrl: `${mockSite.baseUrl}/captcha`,
      actions: [
        { actionType: 'NAVIGATE', target: `${mockSite.baseUrl}/captcha`, reason: 'Open captcha page' }
      ]
    });
    const cSig = signOpenClawPayload(captchaBody, String(Date.now()), openclawSecret);
    const capTaskRes = await (
      await fetch(`${apiBase}/browser/openclaw/dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-openclaw-timestamp': cSig.timestamp,
          'x-openclaw-signature': cSig.signature
        },
        body: captchaBody
      })
    ).json();

    let capDone;
    for (let i = 0; i < 30; i += 1) {
      capDone = (await (await fetch(`${apiBase}/browser/tasks/${capTaskRes.task.id}`)).json()).task;
      if (capDone.status === 'PAUSED_CAPTCHA') break;
      await new Promise(r => setTimeout(r, 200));
    }
    expect(capDone.status).toBe('PAUSED_CAPTCHA');

    await fetch(`${apiBase}/browser/sessions/${session.id}`, { method: 'DELETE' });
  });

  test('React Browser Dashboard renders live task progress, screenshots, and completed vs blocked lists', async ({ page }) => {
    const clientServer = await startStaticClientServer();
    try {
      await page.goto(clientServer.url);
      await page.getByLabel('Toggle navigation menu').click();
      await page.getByRole('button', { name: 'Browser Automation' }).click();

      await expect(page.getByText('01 / OPENCLAW AUTONOMOUS BROWSER OPERATOR')).toBeVisible();
      // Uncheck Ollama Plan so E2E UI test is deterministic and fast regardless of GPU load
      const ollamaCheckbox = page.getByLabel('Ollama Plan');
      if (await ollamaCheckbox.isChecked()) {
        await ollamaCheckbox.uncheck();
      }

      const input = page.getByPlaceholder(/Instruct ULTRON/i);
      await input.fill(`research ${mockSite.baseUrl}/jobs`);
      await page.getByRole('button', { name: /RUN TASK/i }).click();

      await expect(page.getByText('COMPLETED ACTIONS (2)')).toBeVisible({ timeout: 20000 });
      await expect(page.locator('.browser-screenshot')).toBeVisible();
      await expect(page.getByText('FAILED & BLOCKED ACTIONS')).toBeVisible();
    } finally {
      await clientServer.close();
    }
  });
});
