import { z } from 'zod';

export class BrowserError extends Error {
  constructor(statusCode, code, message, details = null) {
    super(message);
    this.name = 'BrowserError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const BROWSER_ACTION_TYPES = [
  'NAVIGATE',
  'EXTRACT_CONTENT',
  'FILL_FORM',
  'CLICK',
  'SUBMIT_FORM',
  'DOWNLOAD_FILE',
  'SCREENSHOT',
  'WAIT'
];

export const BrowserActionPlanItemSchema = z.object({
  actionType: z.enum(BROWSER_ACTION_TYPES),
  target: z.string().trim().min(1).max(1000),
  reason: z.string().trim().min(2).max(400),
  payload: z.record(z.unknown()).default({}),
  maxAttempts: z.number().int().min(1).max(5).default(2)
});

export const BrowserPlanSchema = z.object({
  objective: z.string().trim().min(3).max(500),
  targetUrl: z.string().trim().url(),
  actions: z.array(BrowserActionPlanItemSchema).min(1).max(15)
});

export const CreateBrowserTaskSchema = z.object({
  instruction: z.string().trim().min(3).max(2000),
  targetUrl: z.string().trim().optional(),
  sessionId: z.string().trim().min(1).optional(),
  headless: z.boolean().optional(),
  useOllama: z.boolean().optional().default(true),
  autoRun: z.boolean().optional().default(true)
});

export const CreateSessionSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  headless: z.boolean().optional().default(true)
});

export const AllowlistDomainSchema = z.object({
  domain: z
    .string()
    .trim()
    .toLowerCase()
    .min(2)
    .max(255)
    .regex(/^[a-z0-9.-]+(?::\d+)?$/, 'Domain must be a valid hostname (no protocol or path).')
});

export const BrowserApprovalDecisionSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  note: z.string().trim().max(400).optional()
});

export const OpenClawDispatchSchema = z.object({
  instruction: z.string().trim().min(3).max(2000),
  targetUrl: z.string().trim().optional(),
  sessionId: z.string().trim().optional(),
  actions: z.array(BrowserActionPlanItemSchema).min(1).max(15).optional()
});
