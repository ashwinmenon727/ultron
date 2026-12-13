import crypto from 'node:crypto';
import { BrowserError } from './schemas.js';

const SENSITIVE_KEY_RE = /(password|passcode|passwd|secret|token|cookie|auth|api[-_]?key|credit[-_]?card|card[-_]?number|cvv|cvc|ssn|pin)/i;
const PERSONAL_DATA_RE = /(email|phone|mobile|address|ssn|passport|license|birth|dob|salary|card|cvv|password|billing|bank|payment)/i;
const CONSEQUENTIAL_CLICK_RE = /\b(submit|pay|purchase|checkout|buy|order|delete|remove account|confirm|apply|send|transfer)\b/i;

const EPHEMERAL_AUTH_KEY = crypto.randomBytes(32);
const EPHEMERAL_HMAC_SECRET = crypto.randomBytes(32).toString('hex');

function getAesKey() {
  const raw = process.env.BROWSER_AUTH_SECRET;
  if (raw && raw.trim().length >= 8) {
    return crypto.createHash('sha256').update(raw.trim()).digest();
  }
  return EPHEMERAL_AUTH_KEY;
}

export function getOpenClawSecret() {
  const raw = process.env.OPENCLAW_AGENT_SECRET;
  if (raw && raw.trim().length >= 8) {
    return raw.trim();
  }
  return EPHEMERAL_HMAC_SECRET;
}

/**
 * Redacts credentials, tokens, cookies, and payment fields before logging,
 * persisting previews/results, sending to dashboard, or prompting models.
 */
export function redactSensitiveData(value, depth = 0) {
  if (depth > 8) return '[REDACTED_DEPTH]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value
      .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]')
      .replace(/(password|token|secret|api_key)=([^&\s]+)/gi, '$1=[REDACTED]');
  }
  if (Array.isArray(value)) {
    return value.map(item => redactSensitiveData(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactSensitiveData(val, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function encryptAuthState(storageState) {
  const plaintext = JSON.stringify(storageState || {});
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getAesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    encryptedAuthState: encrypted.toString('base64'),
    authStateIv: iv.toString('base64'),
    authStateTag: tag.toString('base64')
  };
}

export function decryptAuthState({ encryptedAuthState, authStateIv, authStateTag }) {
  if (!encryptedAuthState || !authStateIv || !authStateTag) return null;
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    getAesKey(),
    Buffer.from(authStateIv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(authStateTag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedAuthState, 'base64')),
    decipher.final()
  ]);
  return JSON.parse(decrypted.toString('utf8'));
}

export function signOpenClawPayload(bodyString, timestamp = String(Date.now()), secret = getOpenClawSecret()) {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(`${timestamp}.${bodyString}`);
  return {
    timestamp,
    signature: `sha256=${hmac.digest('hex')}`
  };
}

export function verifyOpenClawSignature({
  rawBody,
  signatureHeader,
  timestampHeader,
  secret = getOpenClawSecret(),
  maxSkewMs = 60_000
}) {
  if (!signatureHeader || !timestampHeader) {
    throw new BrowserError(401, 'MISSING_OPENCLAW_AUTH', 'Missing OpenClaw HMAC signature or timestamp headers.');
  }

  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > maxSkewMs) {
    throw new BrowserError(401, 'EXPIRED_OPENCLAW_TIMESTAMP', 'OpenClaw request timestamp is expired or invalid.');
  }

  const expected = signOpenClawPayload(rawBody, String(timestampHeader), secret).signature;
  const sigBuf = Buffer.from(String(signatureHeader), 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');

  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new BrowserError(401, 'INVALID_OPENCLAW_SIGNATURE', 'OpenClaw HMAC signature verification failed.');
  }
  return true;
}

export function validateNavigationUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BrowserError(400, 'INVALID_URL', `Invalid URL "${rawUrl}".`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BrowserError(
      403,
      'FORBIDDEN_PROTOCOL',
      `Protocol "${parsed.protocol}" is blocked; only http and https are allowed.`
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (host.startsWith('169.254.') || host === '0.0.0.0' || host === 'metadata.google.internal') {
    throw new BrowserError(
      403,
      'FORBIDDEN_SSRF_TARGET',
      `Navigation to restricted metadata/unspecified address "${host}" is blocked.`
    );
  }
  return parsed;
}

export function normalizeHostForAllowlist(urlOrHost) {
  try {
    if (urlOrHost.includes('://')) {
      return new URL(urlOrHost).hostname.toLowerCase();
    }
  } catch {
    // treat as host
  }
  return String(urlOrHost || '').trim().toLowerCase().split(':')[0];
}

export function isDomainAllowed(urlString, allowedDomains = []) {
  const host = normalizeHostForAllowlist(urlString);
  return allowedDomains.some(entry => {
    const allowed = normalizeHostForAllowlist(entry);
    return host === allowed || host.endsWith(`.${allowed}`);
  });
}

export function evaluateActionPermission({
  action,
  currentUrl,
  allowedDomains = [],
  maxAutoDownloadBytes = Number(process.env.BROWSER_MAX_AUTO_DOWNLOAD_BYTES || 1_048_576),
  estimatedDownloadBytes = null
}) {
  const targetUrl =
    action.actionType === 'NAVIGATE' || action.actionType === 'DOWNLOAD_FILE'
      ? action.target
      : currentUrl;

  if (targetUrl) {
    validateNavigationUrl(targetUrl);
    if (!isDomainAllowed(targetUrl, allowedDomains)) {
      const host = normalizeHostForAllowlist(targetUrl);
      return {
        requiresApproval: true,
        category: 'UNLISTED_DOMAIN',
        reason: `Domain "${host}" is not on the user's allowlist.`
      };
    }
  }

  if (action.actionType === 'SUBMIT_FORM') {
    return {
      requiresApproval: true,
      category: 'FORM_SUBMIT',
      reason: `Submitting form "${action.target}" requires explicit operator approval.`
    };
  }

  if (action.actionType === 'FILL_FORM') {
    const serialized = `${action.target} ${JSON.stringify(action.payload || {})}`;
    if (PERSONAL_DATA_RE.test(serialized)) {
      return {
        requiresApproval: true,
        category: 'PERSONAL_DATA',
        reason: `Filling form "${action.target}" involves personal, credential, or payment data.`
      };
    }
  }

  if (action.actionType === 'CLICK') {
    const label = `${action.target} ${action.reason} ${JSON.stringify(action.payload || {})}`;
    if (CONSEQUENTIAL_CLICK_RE.test(label)) {
      return {
        requiresApproval: true,
        category: 'ACCOUNT_CHANGE',
        reason: `Clicking "${action.target}" may trigger a consequential submission, payment, or account change.`
      };
    }
  }

  if (action.actionType === 'DOWNLOAD_FILE') {
    const declaredSize = Number(estimatedDownloadBytes ?? action.payload?.expectedBytes ?? 0);
    if (declaredSize > maxAutoDownloadBytes) {
      return {
        requiresApproval: true,
        category: 'LARGE_DOWNLOAD',
        reason: `File download (${declaredSize} bytes) exceeds auto-download threshold (${maxAutoDownloadBytes} bytes).`
      };
    }
  }

  return { requiresApproval: false, category: null, reason: null };
}

const robotsCache = new Map();

function matchesRobotsPattern(targetPath, pattern) {
  if (!pattern) return false;
  const endAnchored = pattern.endsWith('$');
  const body = endAnchored ? pattern.slice(0, -1) : pattern;
  const regexStr = '^' + body.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + (endAnchored ? '$' : '');
  try {
    return new RegExp(regexStr).test(targetPath);
  } catch {
    return targetPath.startsWith(pattern);
  }
}

export function parseRobotsRules(robotsText, targetPath) {
  const lines = String(robotsText || '').split(/\r?\n/);
  let currentGroupMatches = false;
  let sawDirectiveInGroup = false;
  const rules = [];

  for (const rawLine of lines) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;

    const directive = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();

    if (directive === 'user-agent') {
      const ua = value.toLowerCase();
      const matched = ua === '*' || ua.includes('ultron');
      if (sawDirectiveInGroup) {
        currentGroupMatches = matched;
        sawDirectiveInGroup = false;
      } else {
        currentGroupMatches = currentGroupMatches || matched;
      }
    } else if (directive === 'disallow' || directive === 'allow') {
      sawDirectiveInGroup = true;
      if (!currentGroupMatches || value === '') continue;
      rules.push({ directive, pathPrefix: value });
    }
  }

  let bestMatch = null;
  for (const rule of rules) {
    if (matchesRobotsPattern(targetPath, rule.pathPrefix)) {
      if (
        !bestMatch ||
        rule.pathPrefix.length > bestMatch.pathPrefix.length ||
        (rule.pathPrefix.length === bestMatch.pathPrefix.length && rule.directive === 'allow')
      ) {
        bestMatch = rule;
      }
    }
  }

  if (bestMatch && bestMatch.directive === 'disallow') {
    return {
      allowed: false,
      reason: `Disallowed by site robots.txt rule: Disallow ${bestMatch.pathPrefix}`
    };
  }
  return { allowed: true, reason: null };
}

export async function checkRobotsTxt(urlString, { fetchImpl = globalThis.fetch } = {}) {
  const parsed = validateNavigationUrl(urlString);
  const origin = parsed.origin;
  const targetPath = `${parsed.pathname}${parsed.search}`;

  let robotsText = robotsCache.get(origin);
  if (robotsText === undefined) {
    try {
      const res = await fetchImpl(`${origin}/robots.txt`, {
        signal: AbortSignal.timeout(3000)
      });
      robotsText = res.ok ? await res.text() : '';
    } catch {
      robotsText = '';
    }
    robotsCache.set(origin, robotsText);
  }

  return parseRobotsRules(robotsText, targetPath);
}

export function clearRobotsCache() {
  robotsCache.clear();
}

export async function detectCaptchaOnPage(page) {
  try {
    const detected = await page.evaluate(() => {
      const selectors = [
        'iframe[src*="recaptcha"]',
        'iframe[src*="hcaptcha"]',
        'iframe[src*="challenges.cloudflare.com"]',
        '.g-recaptcha',
        '.h-captcha',
        '.cf-turnstile',
        '[data-sitekey]',
        'altcha-widget'
      ];
      for (const sel of selectors) {
        if (document.querySelector(sel)) {
          return { detected: true, kind: 'WIDGET', detail: `Matched selector: ${sel}` };
        }
      }
      const bodyText = (document.body?.innerText || '').toLowerCase();
      const cues = [
        'verify you are human',
        'i am not a robot',
        "i'm not a robot",
        'complete the security check',
        'attention required! | cloudflare'
      ];
      for (const cue of cues) {
        if (bodyText.includes(cue)) {
          return { detected: true, kind: 'CHALLENGE_TEXT', detail: `Matched cue: "${cue}"` };
        }
      }
      return { detected: false };
    });
    return detected;
  } catch {
    return { detected: false };
  }
}
