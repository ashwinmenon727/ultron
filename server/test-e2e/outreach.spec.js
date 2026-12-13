import { test, expect } from '@playwright/test';
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const serverDir = path.resolve(import.meta.dirname, '..');
const clientDistDir = path.resolve(serverDir, '../client/dist');

function startMockCareerSite() {
  const submissions = [];
  const srv = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    if (parsedUrl.pathname === '/robots.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('User-agent: *\nDisallow: /private/\nAllow: /\n');
      return;
    }
    if (parsedUrl.pathname === '/careers/lisbon-react-intern') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Lisbon React & Node.js Internship — Tagus Cloud</title></head>
        <body>
          <h1>React & Node.js Internship (Lisbon)</h1>
          <p>Tagus Cloud is hiring a React and Node.js intern in Lisbon using JavaScript and SQL.</p>
          <p>Reach hiring at careers@taguscloud.example</p>
          <form id="apply-form" action="/submitted" method="GET">
            <input id="name" name="name" type="text" placeholder="Full Name" required />
            <input id="email" name="email" type="email" placeholder="Email" required />
            <textarea id="coverLetter" name="coverLetter" placeholder="Cover Letter"></textarea>
            <button id="submit-app" type="submit">Submit Application</button>
          </form>
        </body></html>`);
      return;
    }
    if (parsedUrl.pathname === '/submitted') {
      submissions.push({
        name: parsedUrl.searchParams.get('name'),
        email: parsedUrl.searchParams.get('email'),
        coverLetter: parsedUrl.searchParams.get('coverLetter')
      });
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Application Received</title></head>
        <body><h1>Thank you, ${parsedUrl.searchParams.get('name') || 'Candidate'}</h1></body></html>`);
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
        submissions,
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

test.describe('Phase 7 Job Application & Cold Email E2E (Playwright)', () => {
  let tempDir;
  let mockSite;
  let backendProc;
  const backendPort = '4100';
  const apiBase = `http://127.0.0.1:${backendPort}/api`;

  test.beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-pw-phase7-'));
    const memoryDbPath = path.join(tempDir, 'memory.db');
    const plannerDbPath = path.join(tempDir, 'planner.db');
    const databaseUrl = `file:${plannerDbPath}`;

    execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
      cwd: serverDir,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      shell: true,
      stdio: 'pipe'
    });

    mockSite = await startMockCareerSite();

    backendProc = spawn('node', ['src/index.js'], {
      cwd: serverDir,
      env: {
        ...process.env,
        PORT: backendPort,
        CLIENT_ORIGIN: '*',
        DISABLE_REDIS: 'true',
        OPENCLAW_AGENT_SECRET: 'pw-phase7-openclaw-secret',
        BROWSER_AUTH_SECRET: 'pw-phase7-aes-secret',
        MEMORY_DB_PATH: memoryDbPath,
        DATABASE_URL: databaseUrl,
        BROWSER_PROFILES_DIR: path.join(tempDir, 'profiles'),
        BROWSER_SCREENSHOTS_DIR: path.join(tempDir, 'screenshots'),
        BROWSER_DOWNLOADS_DIR: path.join(tempDir, 'downloads'),
        BROWSER_ALLOWED_DOMAINS: '127.0.0.1,localhost'
      },
      stdio: 'pipe'
    });

    await waitForReady(`${apiBase}/health`);

    // Seed verified personal profile in SQLite memory for grounding
    await fetch(`${apiBase}/memory/profile/profile`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: { name: 'Ashwin Menon', email: 'ashwin.lisbon@example.org', location: 'Lisbon' }
      })
    });
    await fetch(`${apiBase}/memory/profile/skills`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: ['React', 'Node.js', 'JavaScript', 'SQL'] })
    });
    await fetch(`${apiBase}/memory/profile/projects`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: [{ name: 'ULTRON', stack: ['React', 'Node.js'] }] })
    });
    await fetch(`${apiBase}/memory/profile/education`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: [{ degree: 'B.Tech CS', school: 'NIT' }] })
    });
  });

  test.afterAll(async () => {
    if (backendProc && !backendProc.killed) {
      backendProc.kill('SIGTERM');
      await new Promise(resolve => {
        backendProc.once('exit', resolve);
        setTimeout(resolve, 2000);
      });
    }
    await mockSite?.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows WAL lock cleanup
    }
  });

  test('executes discovery, grounded cover letter, human approval gate, and Playwright application submission via UI', async ({ page }) => {
    const clientServer = await startStaticClientServer();
    try {
      await page.goto(clientServer.url);
      await page.getByLabel('Toggle navigation menu').click();
      await page.getByRole('button', { name: 'Job Applications' }).click();

      await expect(page.getByText('PHASE 7 // JOB INTELLIGENCE & APPLICATION AUTOMATION')).toBeVisible();

      // 1. Discover job on mocked career page via UI
      await page.getByPlaceholder('https://example.com/careers/intern-role').fill(
        `${mockSite.baseUrl}/careers/lisbon-react-intern`
      );
      await page.getByRole('button', { name: /RUN DISCOVERY & SCORE/i }).click();

      // Should move to Recommended Jobs and display compatibility score
      await expect(page.getByText(/MATCH: \d+\/100/i)).toBeVisible({ timeout: 15000 });

      // 2. Generate grounded cover letter
      await page.getByRole('button', { name: /Generate Cover Letter/i }).first().click();
      await expect(page.getByText(/FULLY GROUNDED/i)).toBeVisible({ timeout: 15000 });

      // 3. Prepare & Queue Application -> triggers Human Approval Gate
      await page.getByRole('button', { name: 'Recommended Jobs' }).click();
      await page.getByRole('button', { name: /Prepare & Queue Application/i }).first().click();

      await expect(page.getByText(/PENDING HUMAN APPROVALS/i)).toBeVisible({ timeout: 15000 });
      await expect(page.getByText(/APPROVAL REQUIRED:/i)).toBeVisible();

      // No form submission should have happened before operator approval!
      expect(mockSite.submissions.length).toBe(0);

      // 4. Operator clicks Approve & Submit Now -> Playwright fills and submits real mock career form
      await page.getByRole('button', { name: /Approve & Submit Now/i }).click();

      await expect(page.getByText('SUBMITTED').first()).toBeVisible({ timeout: 20000 });
      expect(mockSite.submissions.length).toBe(1);
      expect(mockSite.submissions[0].name).toBe('Ashwin Menon');
      expect(mockSite.submissions[0].email).toBe('ashwin.lisbon@example.org');
      expect(mockSite.submissions[0].coverLetter).toContain('Ashwin Menon');

      // 5. Verify Email Automation tab opens cleanly
      await page.getByLabel('Toggle navigation menu').click();
      await page.getByRole('button', { name: 'Email Automation' }).click();
      await expect(page.getByText('PHASE 7 // COMMUNICATIONS & COLD EMAIL AUTOMATION')).toBeVisible();
    } finally {
      await clientServer.close();
    }
  });
});
