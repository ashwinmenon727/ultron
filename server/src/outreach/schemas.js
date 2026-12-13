import { z } from 'zod';

export class OutreachError extends Error {
  constructor(statusCode, code, message, details = null) {
    super(message);
    this.name = 'OutreachError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const JobDiscoveryRequestSchema = z.object({
  objective: z.string().trim().min(3).max(500),
  location: z.string().trim().max(120).optional(),
  roleTypes: z.array(z.enum(['INTERNSHIP', 'FULL_TIME', 'CONTRACT'])).default(['INTERNSHIP']),
  stackKeywords: z.array(z.string().trim().min(1)).default(['React', 'Node.js']),
  careerUrls: z.array(z.string().trim().url()).default([]),
  portals: z.array(z.enum(['arbeitnow', 'remotive'])).default([]),
  useOllama: z.boolean().optional().default(false)
});

export const JobRequirementsSchema = z.object({
  requiredSkills: z.array(z.string().trim()).default([]),
  preferredSkills: z.array(z.string().trim()).default([]),
  roleType: z.enum(['INTERNSHIP', 'FULL_TIME', 'CONTRACT']).default('INTERNSHIP'),
  location: z.string().trim().default('Remote'),
  workMode: z.enum(['ONSITE', 'HYBRID', 'REMOTE']).default('ONSITE'),
  experienceLevel: z.string().trim().default('entry')
});

export const CreateResumeSchema = z.object({
  name: z.string().trim().min(2).max(100),
  targetRole: z.string().trim().min(2).max(120),
  skills: z.array(z.string().trim()).default([]),
  experience: z.array(z.record(z.unknown())).default([]),
  projects: z.array(z.record(z.unknown())).default([]),
  education: z.array(z.record(z.unknown())).default([]),
  summary: z.string().trim().min(5).max(2000),
  filePath: z.string().trim().optional(),
  isDefault: z.boolean().optional().default(false)
});

export const GenerateCoverLetterSchema = z.object({
  jobPostingId: z.string().trim().min(1),
  resumeVersionId: z.string().trim().optional(),
  useOllama: z.boolean().optional().default(true)
});

export const CreateApplicationSchema = z.object({
  jobPostingId: z.string().trim().min(1),
  resumeVersionId: z.string().trim().optional(),
  coverLetterId: z.string().trim().optional(),
  prefillViaPlaywright: z.boolean().optional().default(true),
  headless: z.boolean().optional().default(true),
  submitImmediately: z.boolean().optional().default(true)
});

export const DiscoverContactsSchema = z.object({
  companyId: z.string().trim().min(1),
  urls: z.array(z.string().trim().url()).min(1).max(10)
});

export const CreateContactSchema = z.object({
  companyId: z.string().trim().min(1),
  name: z.string().trim().max(120).optional(),
  roleTitle: z.string().trim().max(120).optional(),
  email: z.string().trim().email(),
  sourceUrl: z.string().trim().url(),
  sourceType: z.enum(['PUBLIC_CAREER_PAGE', 'TEAM_PAGE', 'GITHUB_PROFILE', 'MANUAL_VERIFIED']).default('MANUAL_VERIFIED'),
  verificationStatus: z.enum(['VERIFIED_PUBLIC', 'UNVERIFIED']).default('VERIFIED_PUBLIC')
});

export const DraftEmailSchema = z.object({
  contactId: z.string().trim().min(1),
  companyId: z.string().trim().optional(),
  subject: z.string().trim().max(200).optional(),
  useOllama: z.boolean().optional().default(true)
});

export const SuppressionCreateSchema = z.object({
  email: z.string().trim().email().optional(),
  domain: z.string().trim().min(2).max(255).optional(),
  reason: z.enum(['UNSUBSCRIBE', 'BOUNCE', 'OPT_OUT', 'MANUAL']).default('MANUAL')
}).refine(d => Boolean(d.email || d.domain), {
  message: 'Either email or domain must be provided for suppression.'
});

export const AuthorizationRuleSchema = z.object({
  name: z.string().trim().min(2).max(100),
  actionType: z.enum(['JOB_SUBMIT', 'EMAIL_SEND']),
  enabled: z.boolean().default(false),
  minScore: z.number().int().min(0).max(100).default(85),
  requireApprovedCompany: z.boolean().default(true),
  requireVerifiedContact: z.boolean().default(true),
  maxPerDay: z.number().int().min(1).max(50).default(5),
  allowedRoleTypes: z.array(z.enum(['INTERNSHIP', 'FULL_TIME', 'CONTRACT'])).default(['INTERNSHIP'])
});

export const OutreachApprovalDecisionSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  note: z.string().trim().max(400).optional()
});
