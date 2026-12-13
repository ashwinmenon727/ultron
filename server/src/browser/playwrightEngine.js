import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { BrowserError } from './schemas.js';
import {
  checkRobotsTxt,
  detectCaptchaOnPage,
  redactSensitiveData,
  validateNavigationUrl
} from './security.js';

export class RobotsDisallowedError extends BrowserError {
  constructor(reason) {
    super(403, 'ROBOTS_DISALLOWED', reason);
    this.nonRetryable = true;
  }
}

export class CaptchaDetectedError extends BrowserError {
  constructor(detail, screenshotFilename = null) {
    super(409, 'CAPTCHA_DETECTED', `CAPTCHA challenge detected (${detail}). Paused for operator.`, {
      detail,
      screenshotFilename
    });
    this.nonRetryable = true;
    this.screenshotFilename = screenshotFilename;
  }
}

export class AccessRestrictedError extends BrowserError {
  constructor(status, url) {
    super(403, 'ACCESS_RESTRICTED', `Site refused access with HTTP ${status} at ${url}.`);
    this.nonRetryable = true;
  }
}

export class DownloadSizeExceededError extends BrowserError {
  constructor(bytes, threshold) {
    super(403, 'DOWNLOAD_SIZE_EXCEEDED', `Download (${bytes} bytes) exceeds threshold (${threshold} bytes) without approval.`);
    this.bytes = bytes;
    this.threshold = threshold;
  }
}

export class PlaywrightBrowserEngine {
  constructor({
    profilesDir,
    screenshotsDir,
    downloadsDir,
    fetchImpl = globalThis.fetch,
    chromiumImpl = chromium
  }) {
    this.profilesDir = path.resolve(profilesDir);
    this.screenshotsDir = path.resolve(screenshotsDir);
    this.downloadsDir = path.resolve(downloadsDir);
    this.fetchImpl = fetchImpl;
    this.chromium = chromiumImpl;
    this.contexts = new Map(); // sessionId -> { context, page, profileDir, downloadDir }
  }

  async init() {
    await fs.mkdir(this.profilesDir, { recursive: true });
    await fs.mkdir(this.screenshotsDir, { recursive: true });
    await fs.mkdir(this.downloadsDir, { recursive: true });
  }

  async launchSession(sessionId, { headless = true, initialAuthState = null } = {}) {
    if (this.contexts.has(sessionId)) {
      return this.contexts.get(sessionId);
    }

    const profileDir = path.join(this.profilesDir, sessionId);
    const downloadDir = path.join(this.downloadsDir, sessionId);
    await fs.mkdir(profileDir, { recursive: true });
    await fs.mkdir(downloadDir, { recursive: true });

    const context = await this.chromium.launchPersistentContext(profileDir, {
      headless: Boolean(headless),
      acceptDownloads: true,
      downloadsPath: downloadDir,
      viewport: { width: 1280, height: 800 },
      args: ['--no-sandbox', '--disable-dev-shm-usage']
    });

    if (initialAuthState && Array.isArray(initialAuthState.cookies) && initialAuthState.cookies.length > 0) {
      await context.addCookies(initialAuthState.cookies);
    }

    const pages = context.pages();
    const page = pages.length > 0 ? pages[0] : await context.newPage();

    const entry = { context, page, profileDir, downloadDir };
    this.contexts.set(sessionId, entry);
    return entry;
  }

  async getSessionStateSnapshot(sessionId) {
    const entry = this.contexts.get(sessionId);
    if (!entry) return null;
    try {
      return await entry.context.storageState();
    } catch {
      return null;
    }
  }

  async closeSession(sessionId) {
    const entry = this.contexts.get(sessionId);
    if (!entry) return null;
    let state = null;
    try {
      state = await entry.context.storageState();
    } catch {
      // ignore if already closed
    }
    try {
      await entry.context.close();
    } finally {
      this.contexts.delete(sessionId);
    }
    return state;
  }

  async closeAll() {
    for (const sessionId of [...this.contexts.keys()]) {
      await this.closeSession(sessionId);
    }
  }

  async captureScreenshot(sessionId, taskId, stepIndex) {
    const entry = this.contexts.get(sessionId);
    if (!entry) return null;
    const filename = `${taskId}-step-${stepIndex}-${Date.now()}.png`;
    const fullPath = path.join(this.screenshotsDir, filename);
    await entry.page.screenshot({ path: fullPath, fullPage: false });
    return filename;
  }

  async probeDownloadSize(url) {
    try {
      const res = await this.fetchImpl(url, {
        method: 'HEAD',
        signal: AbortSignal.timeout(4000)
      });
      const rawLen = res.headers?.get?.('content-length');
      const parsed = rawLen ? Number(rawLen) : null;
      return Number.isFinite(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async executeAction({
    sessionId,
    taskId,
    stepIndex,
    action,
    maxAutoDownloadBytes = 1_048_576,
    approved = false
  }) {
    const entry = this.contexts.get(sessionId);
    if (!entry) {
      throw new BrowserError(409, 'SESSION_NOT_ACTIVE', `Browser session "${sessionId}" is not active.`);
    }

    const { page, downloadDir } = entry;
    let screenshotFilename = null;

    switch (action.actionType) {
      case 'NAVIGATE': {
        validateNavigationUrl(action.target);
        const robots = await checkRobotsTxt(action.target, { fetchImpl: this.fetchImpl });
        if (!robots.allowed) {
          throw new RobotsDisallowedError(robots.reason);
        }

        const response = await page.goto(action.target, {
          waitUntil: 'domcontentloaded',
          timeout: 20000
        });

        const status = response?.status?.() ?? 200;
        if ([401, 403, 451].includes(status)) {
          screenshotFilename = await this.captureScreenshot(sessionId, taskId, stepIndex);
          throw new AccessRestrictedError(status, action.target);
        }

        screenshotFilename = await this.captureScreenshot(sessionId, taskId, stepIndex);
        const captcha = await detectCaptchaOnPage(page);
        if (captcha.detected) {
          throw new CaptchaDetectedError(captcha.detail, screenshotFilename);
        }

        return {
          url: page.url(),
          title: await page.title(),
          httpStatus: status,
          screenshotFilename
        };
      }

      case 'EXTRACT_CONTENT': {
        const selector = action.target || 'body';
        const extracted = await page.evaluate(sel => {
          const root = document.querySelector(sel) || document.body;
          const headings = Array.from(root.querySelectorAll('h1, h2, h3'))
            .slice(0, 15)
            .map(el => el.innerText.trim())
            .filter(Boolean);
          const links = Array.from(root.querySelectorAll('a[href]'))
            .slice(0, 25)
            .map(a => ({
              text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 120),
              href: a.href
            }))
            .filter(l => l.href.startsWith('http'));
          const forms = Array.from(document.querySelectorAll('form')).map(form => ({
            action: form.getAttribute('action') || '',
            method: (form.getAttribute('method') || 'GET').toUpperCase(),
            fields: Array.from(form.querySelectorAll('input, textarea, select')).map(el => ({
              name: el.getAttribute('name') || el.getAttribute('id') || '',
              type: el.getAttribute('type') || el.tagName.toLowerCase()
            }))
          }));

          const text = (root.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 3000);
          return {
            url: window.location.href,
            title: document.title,
            headings,
            textSnippet: text,
            links,
            forms
          };
        }, selector);

        screenshotFilename = await this.captureScreenshot(sessionId, taskId, stepIndex);
        return {
          ...redactSensitiveData(extracted),
          screenshotFilename
        };
      }

      case 'FILL_FORM': {
        const fields = action.payload?.fields;
        if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
          for (const [sel, value] of Object.entries(fields)) {
            await page.fill(sel, String(value ?? ''), { timeout: 10000 });
          }
        } else {
          await page.fill(action.target, String(action.payload?.value ?? ''), { timeout: 10000 });
        }
        screenshotFilename = await this.captureScreenshot(sessionId, taskId, stepIndex);
        return {
          filled: action.target,
          payload: redactSensitiveData(action.payload),
          screenshotFilename
        };
      }

      case 'CLICK': {
        await page.click(action.target, { timeout: 10000 });
        await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
        screenshotFilename = await this.captureScreenshot(sessionId, taskId, stepIndex);
        const captcha = await detectCaptchaOnPage(page);
        if (captcha.detected) {
          throw new CaptchaDetectedError(captcha.detail, screenshotFilename);
        }
        return {
          clicked: action.target,
          url: page.url(),
          title: await page.title(),
          screenshotFilename
        };
      }

      case 'SUBMIT_FORM': {
        const locator = page.locator(action.target).first();
        const tagName = await locator.evaluate(el => el.tagName.toLowerCase());
        if (tagName === 'form') {
          await Promise.all([
            page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {}),
            locator.evaluate(form => {
              if (typeof form.requestSubmit === 'function') form.requestSubmit();
              else form.submit();
            })
          ]);
        } else {
          await Promise.all([
            page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {}),
            locator.click({ timeout: 10000 })
          ]);
        }
        screenshotFilename = await this.captureScreenshot(sessionId, taskId, stepIndex);
        const captcha = await detectCaptchaOnPage(page);
        if (captcha.detected) {
          throw new CaptchaDetectedError(captcha.detail, screenshotFilename);
        }
        return {
          submitted: action.target,
          url: page.url(),
          title: await page.title(),
          screenshotFilename
        };
      }

      case 'DOWNLOAD_FILE': {
        validateNavigationUrl(action.target);
        const robots = await checkRobotsTxt(action.target, { fetchImpl: this.fetchImpl });
        if (!robots.allowed) {
          throw new RobotsDisallowedError(robots.reason);
        }

        const res = await entry.context.request.get(action.target, { timeout: 15000 });
        if (!res.ok()) {
          throw new AccessRestrictedError(res.status(), action.target);
        }
        const buffer = await res.body();
        if (!approved && buffer.length > maxAutoDownloadBytes) {
          throw new DownloadSizeExceededError(buffer.length, maxAutoDownloadBytes);
        }

        const urlPathName = path.basename(new URL(action.target).pathname) || 'download.bin';
        const safeName = urlPathName.replace(/[^a-zA-Z0-9._-]/g, '_');
        const destPath = path.join(downloadDir, `${Date.now()}-${safeName}`);
        await fs.writeFile(destPath, buffer);
        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
        screenshotFilename = await this.captureScreenshot(sessionId, taskId, stepIndex);

        return {
          url: action.target,
          filename: path.basename(destPath),
          bytes: buffer.length,
          sha256,
          screenshotFilename
        };
      }

      case 'SCREENSHOT': {
        screenshotFilename = await this.captureScreenshot(sessionId, taskId, stepIndex);
        return {
          url: page.url(),
          title: await page.title(),
          screenshotFilename
        };
      }

      case 'WAIT': {
        const ms = Math.min(Math.max(100, Number(action.payload?.ms || 500)), 5000);
        await page.waitForTimeout(ms);
        return { waitedMs: ms };
      }

      default:
        throw new BrowserError(400, 'UNSUPPORTED_ACTION', `Unsupported browser action "${action.actionType}".`);
    }
  }
}
