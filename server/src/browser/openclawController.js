import { chatWithOllama } from '../ai/ollamaClient.js';
import { BrowserError, BrowserPlanSchema } from './schemas.js';
import { redactSensitiveData, signOpenClawPayload, validateNavigationUrl } from './security.js';

function extractUrlFromInstruction(instruction, explicitUrl) {
  if (explicitUrl && explicitUrl.trim()) {
    const candidate = explicitUrl.includes('://') ? explicitUrl.trim() : `https://${explicitUrl.trim()}`;
    return validateNavigationUrl(candidate).toString();
  }
  const urlMatch = instruction.match(/https?:\/\/[^\s"'<>]+/i);
  if (urlMatch) {
    return validateNavigationUrl(urlMatch[0]).toString();
  }
  const domainMatch = instruction.match(/\b([a-z0-9-]+(?:\.[a-z]{2,})+)(?:\/[^\s"'<>]*)?/i);
  if (domainMatch) {
    return validateNavigationUrl(`https://${domainMatch[0]}`).toString();
  }
  throw new BrowserError(
    400,
    'TARGET_URL_REQUIRED',
    'Provide a target website URL in the instruction (e.g. "research https://example.com").'
  );
}

/**
 * OpenClaw Agent-Control Layer.
 * Translates natural-language browser directives into Zod-validated Playwright
 * action plans via Ollama (or optional external OpenClaw gateway over signed HMAC).
 */
export class OpenClawAgentController {
  constructor({
    chatFn = chatWithOllama,
    gatewayUrl = process.env.OPENCLAW_GATEWAY_URL || '',
    fetchImpl = globalThis.fetch
  } = {}) {
    this.chatFn = chatFn;
    this.gatewayUrl = gatewayUrl.trim().replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
  }

  async planBrowserTask({ instruction, targetUrl, useOllama = true, customActions = null }) {
    const cleanInstruction = redactSensitiveData(String(instruction || '').trim());
    const resolvedUrl = extractUrlFromInstruction(cleanInstruction, targetUrl);

    if (Array.isArray(customActions) && customActions.length > 0) {
      const parsed = BrowserPlanSchema.safeParse({
        objective: cleanInstruction,
        targetUrl: resolvedUrl,
        actions: customActions
      });
      if (!parsed.success) {
        throw new BrowserError(400, 'INVALID_BROWSER_PLAN', 'Custom browser actions failed Zod validation.', parsed.error.issues);
      }
      return parsed.data;
    }

    // If an external OpenClaw gateway URL is configured, dispatch via signed HMAC request
    if (this.gatewayUrl) {
      const bodyStr = JSON.stringify({ instruction: cleanInstruction, targetUrl: resolvedUrl });
      const { timestamp, signature } = signOpenClawPayload(bodyStr);
      const res = await this.fetchImpl(`${this.gatewayUrl}/agent/browser-plan`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-openclaw-timestamp': timestamp,
          'x-openclaw-signature': signature
        },
        body: bodyStr,
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) {
        throw new BrowserError(502, 'OPENCLAW_GATEWAY_ERROR', `OpenClaw gateway returned HTTP ${res.status}.`);
      }
      const data = await res.json();
      const validated = BrowserPlanSchema.safeParse(data.plan || data);
      if (!validated.success) {
        throw new BrowserError(502, 'INVALID_OPENCLAW_PLAN', 'OpenClaw gateway plan failed Zod validation.');
      }
      return validated.data;
    }

    if (!useOllama) {
      return BrowserPlanSchema.parse({
        objective: cleanInstruction,
        targetUrl: resolvedUrl,
        actions: [
          {
            actionType: 'NAVIGATE',
            target: resolvedUrl,
            reason: `Navigate dedicated Chromium instance to ${resolvedUrl}`,
            payload: {},
            maxAttempts: 2
          },
          {
            actionType: 'EXTRACT_CONTENT',
            target: 'body',
            reason: 'Extract page headings, main text, links, and form metadata',
            payload: {},
            maxAttempts: 2
          }
        ]
      });
    }

    const response = await this.chatFn(
      [
        {
          role: 'system',
          content: `You are ULTRON's OpenClaw Browser Control Agent. Convert the user's web research instruction into a structured JSON browser action plan.
Return ONLY a JSON object matching:
{
  "objective": string,
  "targetUrl": "${resolvedUrl}",
  "actions": [
    {
      "actionType": one of ["NAVIGATE", "EXTRACT_CONTENT", "FILL_FORM", "CLICK", "SUBMIT_FORM", "DOWNLOAD_FILE", "SCREENSHOT", "WAIT"],
      "target": string (URL for NAVIGATE/DOWNLOAD_FILE, CSS selector for FILL_FORM/CLICK/SUBMIT_FORM/EXTRACT_CONTENT, or "viewport" for SCREENSHOT),
      "reason": string (clear explanation of why this step is needed),
      "payload": object (e.g. { "value": "..." } for FILL_FORM),
      "maxAttempts": 2
    }
  ]
}
Rules:
- Always start with NAVIGATE to "${resolvedUrl}", followed by EXTRACT_CONTENT ("body").
- Only include FILL_FORM, CLICK, SUBMIT_FORM, or DOWNLOAD_FILE if explicitly requested.`
        },
        { role: 'user', content: cleanInstruction }
      ],
      { format: 'json', think: false, temperature: 0.1 }
    );

    let rawObj;
    try {
      const cleaned = String(response.reply || '')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      rawObj = JSON.parse(cleaned);
    } catch (error) {
      throw new BrowserError(502, 'INVALID_OPENCLAW_MODEL_JSON', `Model returned invalid JSON: ${error.message}`);
    }

    const validated = BrowserPlanSchema.safeParse(rawObj);
    if (!validated.success) {
      throw new BrowserError(502, 'INVALID_OPENCLAW_PLAN', 'Generated browser plan failed Zod validation.', validated.error.issues);
    }
    return validated.data;
  }
}
