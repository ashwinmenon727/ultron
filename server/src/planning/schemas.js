import { z } from 'zod';
import { PlanValidationError } from './errors.js';

export const TASK_TYPES = [
  'PROFILE_LOOKUP',
  'RESEARCH',
  'ANALYSIS',
  'DOCUMENT_PREP',
  'SUBMISSION',
  'CONVERSATION',
  'SYSTEM_CHECK',
  'CUSTOM'
];

export const INTENT_TYPES = [
  'RESEARCH',
  'DOCUMENT_PREP',
  'JOB_APPLICATION',
  'CONVERSATION',
  'ANALYSIS',
  'SYSTEM',
  'MIXED'
];

export const EXECUTION_MODES = ['DIRECT', 'QUEUED'];

export const IntentSchema = z.object({
  objective: z.string().trim().min(3).max(500),
  intentType: z.enum(INTENT_TYPES),
  complexity: z.enum(['SIMPLE', 'COMPLEX']),
  recommendedExecutionMode: z.enum(EXECUTION_MODES),
  extractedInfo: z.object({
    targetRole: z.string().trim().nullable().default(null),
    location: z.string().trim().nullable().default(null),
    preferences: z.array(z.string().trim()).default([]),
    keywords: z.array(z.string().trim()).default([]),
    missingInfo: z.array(z.string().trim()).default([])
  }).default({}),
  requiresApprovalGate: z.boolean()
});

export const PlannedStepSchema = z.object({
  stepKey: z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  title: z.string().trim().min(2).max(120),
  description: z.string().trim().min(2).max(600),
  taskType: z.enum(TASK_TYPES),
  agentId: z.string().trim().min(1).max(64),
  executionMode: z.enum(EXECUTION_MODES),
  requiresApproval: z.boolean().default(false),
  dependsOn: z.array(z.string().trim().min(1)).default([]),
  maxAttempts: z.number().int().min(1).max(5).default(3),
  input: z.record(z.unknown()).default({})
});

export const GeneratedPlanSchema = z.object({
  objective: z.string().trim().min(3).max(500),
  steps: z.array(PlannedStepSchema).min(1).max(12)
});

export const ResearchOutputSchema = z.object({
  summary: z.string().min(1),
  searchQueries: z.array(z.string()).default([]),
  targetChannels: z.array(z.string()).default([]),
  opportunities: z.array(z.object({
    title: z.string(),
    focus: z.string(),
    matchNotes: z.string()
  })).default([]),
  limitations: z.string().default('')
});

export const DocumentPrepOutputSchema = z.object({
  summary: z.string().min(1),
  coverLetterDraft: z.string().min(1),
  resumeTailoringTips: z.array(z.string()).default([]),
  outreachEmailDraft: z.string().default(''),
  missingApplicantDetails: z.array(z.string()).default([])
});

export const CreatePlanRequestSchema = z.object({
  instruction: z.string().trim().min(2, 'Instruction must be at least 2 characters.').max(4000, 'Instruction exceeds 4000 characters.'),
  autoRun: z.boolean().optional().default(true)
});

export const ApprovalDecisionSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  note: z.string().trim().max(500).optional(),
  decidedBy: z.string().trim().max(100).optional()
});

export const AgentDefinitionSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(400),
  supportedTaskTypes: z.array(z.enum(TASK_TYPES)).min(1),
  defaultExecutionMode: z.enum(EXECUTION_MODES),
  requiresApprovalByDefault: z.boolean().default(false),
  execute: z.function()
});

export function parseAndValidateModelJson(rawText, schema, label = 'Model output') {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new PlanValidationError(`${label} was empty.`);
  }

  // Strip optional markdown code fences if a model wraps JSON despite format:'json'
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (error) {
    throw new PlanValidationError(`${label} is not valid JSON.`, {
      parseError: error.message
    });
  }

  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new PlanValidationError(`${label} failed schema validation.`, {
      issues: result.error.issues.map(issue => ({
        path: issue.path.join('.'),
        message: issue.message
      }))
    });
  }

  return result.data;
}
