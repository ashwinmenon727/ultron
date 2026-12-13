import { OutreachError } from './schemas.js';

/**
 * Minimal-scope Gmail REST API v1 client (gmail.send + gmail.readonly).
 * Requires GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, and GMAIL_SENDER_EMAIL.
 */
export class GmailRestClient {
  constructor({
    clientId = process.env.GMAIL_CLIENT_ID || '',
    clientSecret = process.env.GMAIL_CLIENT_SECRET || '',
    refreshToken = process.env.GMAIL_REFRESH_TOKEN || '',
    senderEmail = process.env.GMAIL_SENDER_EMAIL || '',
    fetchImpl = globalThis.fetch
  } = {}) {
    this.clientId = clientId.trim();
    this.clientSecret = clientSecret.trim();
    this.refreshToken = refreshToken.trim();
    this.senderEmail = senderEmail.trim();
    this.fetchImpl = fetchImpl;
  }

  isConfigured() {
    return Boolean(this.clientId && this.clientSecret && this.refreshToken && this.senderEmail);
  }

  async _getAccessToken() {
    if (!this.isConfigured()) {
      throw new OutreachError(
        503,
        'GMAIL_NOT_CONFIGURED',
        'Gmail OAuth credentials (GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, GMAIL_SENDER_EMAIL) are not configured.'
      );
    }

    const body = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: this.refreshToken,
      grant_type: 'refresh_token'
    });

    const res = await this.fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(10000)
    });

    if (!res.ok) {
      throw new OutreachError(502, 'GMAIL_AUTH_FAILED', `Failed to refresh Gmail OAuth token (HTTP ${res.status}).`);
    }

    const data = await res.json();
    if (!data.access_token) {
      throw new OutreachError(502, 'GMAIL_AUTH_FAILED', 'Gmail OAuth response missing access_token.');
    }
    return data.access_token;
  }

  buildRawMimeMessage({ to, subject, bodyText, listUnsubscribeHeader = null }) {
    const headers = [
      `From: ${this.senderEmail}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset="UTF-8"'
    ];
    if (listUnsubscribeHeader) {
      headers.push(`List-Unsubscribe: ${listUnsubscribeHeader}`);
    }
    const raw = `${headers.join('\r\n')}\r\n\r\n${bodyText}`;
    return Buffer.from(raw, 'utf8').toString('base64url');
  }

  async sendMessage({ to, subject, bodyText, threadId = null, listUnsubscribeHeader = null }) {
    const token = await this._getAccessToken();
    const raw = this.buildRawMimeMessage({ to, subject, bodyText, listUnsubscribeHeader });

    const payload = { raw };
    if (threadId) payload.threadId = threadId;

    const res = await this.fetchImpl('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new OutreachError(502, 'GMAIL_SEND_FAILED', `Gmail send failed (HTTP ${res.status}): ${errText.slice(0, 200)}`);
    }

    const data = await res.json();
    return {
      gmailMessageId: data.id,
      gmailThreadId: data.threadId,
      fromEmail: this.senderEmail
    };
  }

  async getThread(gmailThreadId) {
    const token = await this._getAccessToken();
    const res = await this.fetchImpl(
      `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(gmailThreadId)}?format=full`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15000)
      }
    );
    if (!res.ok) {
      throw new OutreachError(502, 'GMAIL_THREAD_FAILED', `Gmail thread fetch failed (HTTP ${res.status}).`);
    }
    return res.json();
  }
}
