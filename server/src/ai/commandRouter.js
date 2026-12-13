import { z } from 'zod';
import { collectSystemMetrics } from '../system/metrics.js';
import { launchDesktopApp, SAFE_DESKTOP_APPS } from '../system/appLauncher.js';

const APP_PATTERNS = [
  { appId: 'notepad', re: /\bnotepad\b/i },
  { appId: 'calculator', re: /\b(calculator|calc)\b/i },
  { appId: 'chrome', re: /\b(google\s*chrome|chrome)\b/i },
  { appId: 'vscode', re: /\b(vs\s*code|vscode|visual\s*studio\s*code)\b/i },
  { appId: 'explorer', re: /\b(file\s*explorer|windows\s*explorer|explorer)\b/i },
  { appId: 'task_manager', re: /\b(task\s*manager|taskmgr)\b/i }
];

const SITE_SHORTCUTS = [
  { key: 'gmail', label: 'Gmail', targetUrl: 'https://mail.google.com/', re: /\bgmail\b/i },
  { key: 'github', label: 'GitHub', targetUrl: 'https://github.com/', re: /\bgithub\b/i },
  { key: 'google', label: 'Google', targetUrl: 'https://www.google.com/', re: /\bgoogle\b/i }
];

const IntentFallbackSchema = z.object({
  kind: z.enum(['APP_LAUNCH', 'BROWSER_SITE', 'GOOGLE_SEARCH', 'JOB_SEARCH', 'NONE']),
  appId: z.enum(['notepad', 'calculator', 'chrome', 'vscode', 'explorer', 'task_manager']).nullable().optional(),
  targetUrl: z.string().nullable().optional(),
  query: z.string().nullable().optional()
});

export function normalizeDirectiveText(raw) {
  let s = String(raw || '').trim();
  // Strip repeated wake word or politeness prefixes so typed and spoken commands match identically
  const prefixRe = /^(?:(?:hey|ok|okay)\s+)?ultron[\s,.:!?-]+|^(?:please|can\s+you|could\s+you|would\s+you|kindly|just|help\s+me(?:\s+to)?)\s+/i;
  for (let i = 0; i < 4; i += 1) {
    const next = s.replace(prefixRe, '').trim();
    if (next === s) break;
    s = next;
  }
  return s.replace(/[.!?]+$/, '').trim();
}

function extractUrlCandidate(text) {
  const full = text.match(/https?:\/\/[^\s"'<>]+/i);
  if (full) return full[0];
  const domain = text.match(/\b([a-z0-9-]+(?:\.[a-z]{2,})+(?:\/[^\s"'<>]*)?)/i);
  if (domain) return `https://${domain[1]}`;
  return null;
}

function extractJobCriteria(text) {
  const cleaned = text
    .replace(/\b(find|search(?:\s+for)?|look\s+up|discover|get|show|me|some|developer|internships?|jobs?|openings?|roles?|in|for|remote)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const knownTech = ['react', 'node', 'python', 'javascript', 'typescript', 'java', 'frontend', 'backend', 'fullstack', 'full-stack', 'ai', 'ml', 'devops', 'next', 'vue', 'angular', 'go', 'rust'];
  const tokens = cleaned
    .toLowerCase()
    .split(/[^a-z0-9.+#-]+/)
    .filter(t => t.length >= 2);
  const stackKeywords = [];
  for (const t of tokens) {
    if (!stackKeywords.includes(t)) stackKeywords.push(t);
  }
  if (stackKeywords.length === 0) {
    for (const k of knownTech) {
      if (new RegExp(`\\b${k}\\b`, 'i').test(text)) stackKeywords.push(k);
    }
  }
  if (stackKeywords.length === 0) {
    stackKeywords.push('developer', 'software', 'react', 'javascript');
  }

  const locMatch = text.match(/\bin\s+([a-z][a-z\s]{1,30})$/i);
  const location = locMatch ? locMatch[1].trim() : null;
  const wantsInternship = /\binternships?\b/i.test(text);
  const roleTypes = wantsInternship ? ['INTERNSHIP'] : ['FULL_TIME', 'INTERNSHIP'];

  return { stackKeywords, location, roleTypes, wantsInternship };
}

export function classifyCommandIntentDeterministic(rawMessage) {
  const normalized = normalizeDirectiveText(rawMessage);
  const lower = normalized.toLowerCase();
  if (!normalized) return { kind: 'NONE', normalized };

  // 1. Live telemetry inquiry
  if (/\b(what is happening on my system|system status|cpu|ram|vram|gpu|running tasks?)\b/i.test(lower)) {
    return { kind: 'SYSTEM_TELEMETRY', normalized };
  }

  // 2. Saved memory summary
  if (/\b(summarize|list|show)\b.*\b(saved notes?|memories|notes)\b/i.test(lower)) {
    return { kind: 'MEMORY_SUMMARY', normalized };
  }

  // 3. Consequential external send / submit / delete guardrails (must fail closed)
  if (/\b(send|submit|delete|remove)\b.*\b(email|application|files?|settings?)\b/i.test(lower)) {
    return { kind: 'APPROVAL_GATE_NOTICE', normalized };
  }

  // 4. Developer job search & application drafting
  if (/\b(find|search(?:\s+for)?|look\s+up|discover|get)\b.*\b(internships?|jobs?|openings?|roles?)\b/i.test(lower)
      || /\bdraft\b.*\b(cold email|email)\b/i.test(lower)) {
    return {
      kind: /\bdraft\b.*\b(cold email|email)\b/i.test(lower) ? 'TASK_PLAN_ONLY' : 'JOB_SEARCH',
      normalized,
      ...extractJobCriteria(normalized)
    };
  }

  // 5. Google web search
  const searchMatch =
    normalized.match(/^(?:open\s+google\s+(?:and\s+)?)?search\s+(?:on\s+)?google\s+(?:for\s+)?(.+)$/i) ||
    normalized.match(/^google\s+(?:search\s+(?:for\s+)?)?(.+)$/i) ||
    normalized.match(/^search\s+(?:the\s+web\s+)?(?:for\s+)?(.+?)\s+on\s+google$/i) ||
    normalized.match(/^search\s+the\s+web\s+(?:for\s+)?(.+)$/i);
  if (searchMatch && searchMatch[1]?.trim()) {
    return { kind: 'GOOGLE_SEARCH', query: searchMatch[1].trim(), normalized };
  }

  // 6. Browser session or site launch / URL navigation
  const hasOpenVerb = /\b(open|launch|start|run|go\s+to|navigate(?:\s+to)?|visit|browse(?:\s+to)?|check|pull\s+up|bring\s+up|load)\b/i.test(lower);

  if (hasOpenVerb) {
    // Check explicit named allowlisted desktop apps first
    for (const item of APP_PATTERNS) {
      if (item.re.test(lower)) {
        return { kind: 'APP_LAUNCH', appId: item.appId, normalized };
      }
    }

    // Check explicit browser site shortcuts (Gmail, GitHub, Google)
    for (const site of SITE_SHORTCUTS) {
      if (site.re.test(lower)) {
        return {
          kind: 'BROWSER_SITE',
          siteKey: site.key,
          label: site.label,
          targetUrl: site.targetUrl,
          normalized
        };
      }
    }

    // Explicit URL or domain (e.g. "navigate to https://example.com" or "open news.ycombinator.com")
    const urlCandidate = extractUrlCandidate(normalized);
    if (urlCandidate) {
      return {
        kind: 'BROWSER_SITE',
        siteKey: 'url',
        label: urlCandidate,
        targetUrl: urlCandidate,
        normalized
      };
    }

    // Explicit generic browser session request ("open my browser", "open chromium")
    if (/\b(my browser|browser|playwright|chromium)\b/i.test(lower)) {
      return { kind: 'BROWSER_SESSION_OPEN', normalized };
    }
  }

  // Standalone Gmail / GitHub / domain navigation ("go to ...", "visit ...") already matched by hasOpenVerb above.
  return { kind: 'NONE', normalized };
}

async function classifyWithOllamaFallback(normalized, chatFn) {
  if (typeof chatFn !== 'function') return { kind: 'NONE', normalized };
  if (!/\b(open|launch|start|run|browse|navigate|visit|search|find|check|pull up|bring up|load)\b/i.test(normalized)) {
    return { kind: 'NONE', normalized };
  }
  try {
    const res = await chatFn(
      [
        {
          role: 'system',
          content: `Classify the desktop assistant command into JSON:
{
  "kind": "APP_LAUNCH" | "BROWSER_SITE" | "GOOGLE_SEARCH" | "JOB_SEARCH" | "NONE",
  "appId": "notepad" | "calculator" | "chrome" | "vscode" | "explorer" | "task_manager" | null,
  "targetUrl": string | null,
  "query": string | null
}
Only choose APP_LAUNCH for those exact 6 apps. Choose BROWSER_SITE when asked to open a website (e.g. gmail -> https://mail.google.com/, github -> https://github.com/). Choose NONE for conversation or questions.`
        },
        { role: 'user', content: normalized }
      ],
      { format: 'json', think: false, temperature: 0, numPredict: 96 }
    );
    const cleaned = String(res?.reply || '')
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    const parsed = IntentFallbackSchema.safeParse(JSON.parse(cleaned));
    if (!parsed.success || parsed.data.kind === 'NONE') {
      return { kind: 'NONE', normalized };
    }
    const d = parsed.data;
    if (d.kind === 'APP_LAUNCH' && d.appId) {
      return { kind: 'APP_LAUNCH', appId: d.appId, normalized };
    }
    if (d.kind === 'BROWSER_SITE' && d.targetUrl) {
      return { kind: 'BROWSER_SITE', siteKey: 'url', label: d.targetUrl, targetUrl: d.targetUrl, normalized };
    }
    if (d.kind === 'GOOGLE_SEARCH' && d.query) {
      return { kind: 'GOOGLE_SEARCH', query: d.query, normalized };
    }
    if (d.kind === 'JOB_SEARCH') {
      return { kind: 'JOB_SEARCH', normalized, ...extractJobCriteria(d.query || normalized) };
    }
  } catch {
    // Fallback classification is strictly best-effort
  }
  return { kind: 'NONE', normalized };
}

function formatJobDiscoveryReply({ query, matchedRows, skipped }) {
  const header = matchedRows.length > 0
    ? `Found ${matchedRows.length} matching job(s) for "${query}":\n` +
      matchedRows.slice(0, 5).map((j, idx) =>
        `${idx + 1}. ${j.title} at ${j.company?.name || 'Company'} (${j.location}, score ${j.compatibilityScore ?? 'N/A'}/100) — ${j.url}`
      ).join('\n')
    : `Searched live job feeds (Arbeitnow & Remotive) for "${query}", and found 0 matching open listings right now.`;

  if (skipped && skipped.length > 0) {
    const notes = skipped.map(s => `${s.source || s.url}: ${s.reason}`).join('; ');
    return `${header}\nSource notes: ${notes}`;
  }
  return header;
}

/**
 * Inspects a spoken or typed user directive for actionable ULTRON commands:
 * Voice/Text -> Intent classification -> Permission validation -> Tool execution
 * -> Execution verification -> Grounded response.
 */
export async function tryExecuteAutonomousDirective({
  message,
  prisma = null,
  memoryStore = null,
  planner = null,
  executor = null,
  agentRegistry = null,
  queueDispatcher = null,
  moduleManager = null,
  browserManager = null,
  outreachDeps = null,
  chatFn = null,
  recordActivity = null
}) {
  const text = String(message || '').trim();
  let intent = classifyCommandIntentDeterministic(text);

  if (intent.kind === 'NONE' && chatFn) {
    intent = await classifyWithOllamaFallback(intent.normalized, chatFn);
  }

  switch (intent.kind) {
    case 'SYSTEM_TELEMETRY': {
      const metrics = await collectSystemMetrics({
        prisma,
        agentRegistry,
        queueDispatcher,
        moduleManager,
        browserManager,
        outreachQueues: outreachDeps?.queueTopology || null
      });
      recordActivity?.('system', 'Collected live hardware & task telemetry for directive.');
      return {
        handled: true,
        actionType: 'SYSTEM_TELEMETRY',
        verified: true,
        summary: `Live telemetry: CPU ${metrics.cpu.usagePercent}%, RAM ${metrics.ram.usedGb}/${metrics.ram.totalGb} GB (${metrics.ram.usedPercent}%), GPU ${metrics.gpu.available ? `${metrics.gpu.utilizationPercent}% (${metrics.gpu.vramUsedMb}/${metrics.gpu.vramTotalMb} MiB VRAM)` : 'unavailable'}, Ollama ${metrics.ollama.ok ? `online (${metrics.ollama.activeModel})` : 'offline'}, ${metrics.tasks.totalRunning} running task(s).`,
        data: metrics
      };
    }

    case 'MEMORY_SUMMARY': {
      if (!memoryStore) return { handled: false };
      const memories = await memoryStore.listMemories({ limit: 25 });
      recordActivity?.('memory', `Loaded ${memories.length} saved memories for summary.`);
      return {
        handled: true,
        actionType: 'MEMORY_SUMMARY',
        verified: true,
        summary: memories.length > 0
          ? `Retrieved ${memories.length} stored notes/memories.`
          : 'No saved notes or memories are currently stored in SQLite.',
        data: memories.map(m => ({ category: m.category, content: m.content }))
      };
    }

    case 'APPROVAL_GATE_NOTICE': {
      return {
        handled: true,
        actionType: 'APPROVAL_GATE_NOTICE',
        verified: false,
        requiresApproval: true,
        directReply: 'External or irreversible actions (sending emails, submitting applications, deleting files, or altering security rules) require explicit operator approval. Open Mission Control, Job Center, or Email Center to review and approve pending requests.',
        data: { blockedByPolicy: true }
      };
    }

    case 'APP_LAUNCH': {
      const spec = SAFE_DESKTOP_APPS[intent.appId];
      if (!spec) return { handled: false };
      try {
        const res = await launchDesktopApp(intent.appId);
        recordActivity?.('system', `${spec.label} launch ${res.verified ? 'verified' : 'failed'}.`);
        return {
          handled: true,
          actionType: 'APP_LAUNCH',
          verified: Boolean(res.launched && res.verified),
          directReply: res.launched && res.verified
            ? res.reply
            : `Failed to open ${spec.label}: ${res.error || 'process verification failed'}.`,
          data: res
        };
      } catch (err) {
        recordActivity?.('system', `${spec.label} launch error: ${err.message}`);
        return {
          handled: true,
          actionType: 'APP_LAUNCH',
          verified: false,
          directReply: `Failed to open ${spec.label}: ${err.message}`,
          data: { appId: intent.appId, error: err.message }
        };
      }
    }

    case 'GOOGLE_SEARCH': {
      if (!browserManager) {
        return {
          handled: true,
          actionType: 'BROWSER_SEARCH',
          verified: false,
          directReply: 'Playwright browser automation is unavailable in this configuration.'
        };
      }
      try {
        const res = await browserManager.openInteractiveUrl({
          targetUrl: 'https://www.google.com/',
          instruction: text,
          searchQuery: intent.query
        });
        if (res.verified) {
          return {
            handled: true,
            actionType: 'BROWSER_SEARCH',
            verified: true,
            directReply: `Searched Google in Chromium for "${intent.query}" (${res.title ? `page: ${res.title}` : res.url}).`,
            data: res
          };
        }
        return {
          handled: true,
          actionType: 'BROWSER_SEARCH',
          verified: false,
          directReply: res.captchaDetected
            ? `Opened Google in Chromium, paused at a CAPTCHA challenge (${res.error}). Complete it in Browser Operations.`
            : `Google search failed: ${res.error || 'navigation could not be verified.'}`,
          data: res
        };
      } catch (err) {
        return {
          handled: true,
          actionType: 'BROWSER_SEARCH',
          verified: false,
          directReply: `Could not search Google: ${err.message}`,
          data: { error: err.message }
        };
      }
    }

    case 'BROWSER_SITE': {
      if (!browserManager) {
        return {
          handled: true,
          actionType: 'BROWSER_NAVIGATE',
          verified: false,
          directReply: 'Playwright browser automation is unavailable in this configuration.'
        };
      }
      try {
        const res = await browserManager.openInteractiveUrl({
          targetUrl: intent.targetUrl,
          instruction: text
        });
        if (res.verified) {
          const siteLabel = intent.siteKey !== 'url' ? intent.label : res.url;
          return {
            handled: true,
            actionType: 'BROWSER_NAVIGATE',
            verified: true,
            directReply: `Opened ${siteLabel} in Playwright Chromium${res.title ? ` (${res.title})` : ''}.`,
            data: res
          };
        }
        return {
          handled: true,
          actionType: 'BROWSER_NAVIGATE',
          verified: false,
          directReply: res.captchaDetected
            ? `Opened ${intent.label} in Playwright Chromium, paused at CAPTCHA (${res.error}).`
            : `Failed to open ${intent.label}: ${res.error || 'navigation failed.'}`,
          data: res
        };
      } catch (err) {
        return {
          handled: true,
          actionType: 'BROWSER_NAVIGATE',
          verified: false,
          directReply: `Blocked or failed opening ${intent.label}: ${err.message}`,
          data: { error: err.message }
        };
      }
    }

    case 'BROWSER_SESSION_OPEN': {
      if (!browserManager) return { handled: false };
      try {
        const headless = process.env.ULTRON_HEADLESS_BROWSER === '1';
        const session = await browserManager.createSession({ name: 'Interactive Chromium Session', headless });
        recordActivity?.('browser', `Opened isolated Playwright Chromium session ${session.id}.`);
        return {
          handled: true,
          actionType: 'BROWSER_SESSION_OPEN',
          verified: true,
          directReply: `Opened an isolated Playwright Chromium browser session (${session.id.slice(0, 8)}). Tell me which website to visit or search.`,
          data: { sessionId: session.id, status: session.status }
        };
      } catch (err) {
        return {
          handled: true,
          actionType: 'BROWSER_SESSION_OPEN',
          verified: false,
          directReply: `Could not open browser session: ${err.message}`,
          data: { error: err.message }
        };
      }
    }

    case 'JOB_SEARCH': {
      if (outreachDeps?.jobAgent) {
        try {
          const discoverRes = await outreachDeps.jobAgent.discoverJobs({
            portals: ['arbeitnow', 'remotive'],
            stackKeywords: intent.stackKeywords,
            location: intent.location,
            roleTypes: intent.roleTypes,
            useOllama: false
          });
          const discoveredList = discoverRes.discovered || [];
          for (const posting of discoveredList.slice(0, 15)) {
            await outreachDeps.jobAgent.scoreJobPosting(posting.id, {
              preferredLocations: intent.location ? [intent.location] : [],
              preferredRoleTypes: intent.roleTypes
            }).catch(() => {});
          }

          let matchedRows = [];
          if (prisma) {
            const recent = await prisma.jobPosting.findMany({
              include: { company: true },
              orderBy: [{ compatibilityScore: 'desc' }, { updatedAt: 'desc' }],
              take: 25
            });
            const kwLower = intent.stackKeywords.map(k => k.toLowerCase());
            matchedRows = recent.filter(row => {
              const hay = `${row.title} ${row.description} ${row.location}`.toLowerCase();
              return kwLower.some(k => hay.includes(k));
            });
          } else {
            matchedRows = discoveredList;
          }

          recordActivity?.('outreach', `Discovered ${discoveredList.length} live job(s); ${matchedRows.length} matched "${intent.normalized}".`);
          return {
            handled: true,
            actionType: 'JOB_SEARCH',
            verified: true,
            directReply: formatJobDiscoveryReply({
              query: intent.normalized,
              matchedRows,
              skipped: discoverRes.skipped || []
            }),
            data: {
              discoveredCount: discoveredList.length,
              matchedCount: matchedRows.length,
              jobs: matchedRows.slice(0, 8).map(j => ({
                id: j.id,
                title: j.title,
                company: j.company?.name || null,
                location: j.location,
                score: j.compatibilityScore,
                url: j.url
              })),
              skipped: discoverRes.skipped || []
            }
          };
        } catch (err) {
          recordActivity?.('outreach', `Job search failed: ${err.message}`);
          return {
            handled: true,
            actionType: 'JOB_SEARCH',
            verified: false,
            directReply: `Live developer job search encountered an error: ${err.message}`,
            data: { error: err.message }
          };
        }
      }
      // Fall through to Task Planner if JobAgent is not injected
      if (planner && executor) {
        try {
          const planned = await planner.planInstruction(text);
          const created = await executor.createPlan(planned);
          const executed = await executor.executePlan(created.id);
          recordActivity?.('plan', `Routed autonomous command into plan ${created.id} (${executed.status}).`);
          return {
            handled: true,
            actionType: 'TASK_PLAN',
            verified: true,
            requiresApproval: executed.status === 'AWAITING_APPROVAL' || planned.steps.some(s => s.requiresApproval),
            summary: `Created execution plan "${created.objective}" with ${planned.steps.length} step(s) (status: ${executed.status}).`,
            data: { planId: created.id, status: executed.status, steps: planned.steps.map(s => ({ key: s.stepKey, title: s.title, requiresApproval: s.requiresApproval })) }
          };
        } catch {
          return { handled: false };
        }
      }
      return { handled: false };
    }

    case 'TASK_PLAN_ONLY': {
      if (planner && executor) {
        try {
          const planned = await planner.planInstruction(text);
          const created = await executor.createPlan(planned);
          const executed = await executor.executePlan(created.id);
          recordActivity?.('plan', `Routed autonomous command into plan ${created.id} (${executed.status}).`);
          return {
            handled: true,
            actionType: 'TASK_PLAN',
            verified: true,
            requiresApproval: executed.status === 'AWAITING_APPROVAL' || planned.steps.some(s => s.requiresApproval),
            summary: `Created execution plan "${created.objective}" with ${planned.steps.length} step(s) (status: ${executed.status}). Consequential actions require explicit on-screen approval in Mission Control, Job Center, or Email Center before dispatch.`,
            data: { planId: created.id, status: executed.status, steps: planned.steps.map(s => ({ key: s.stepKey, title: s.title, requiresApproval: s.requiresApproval })) }
          };
        } catch {
          return { handled: false };
        }
      }
      return { handled: false };
    }

    default:
      return { handled: false };
  }
}
