import { chatWithOllama } from '../../ai/ollamaClient.js';
import {
  ResearchOutputSchema,
  DocumentPrepOutputSchema,
  parseAndValidateModelJson
} from '../schemas.js';
import { PermanentTaskError, PlanCancelledError } from '../errors.js';

function checkCancelled(signal) {
  if (signal?.aborted) {
    throw new PlanCancelledError('Execution aborted by cancellation signal.');
  }
}

async function readApplicantContext(memoryStore) {
  if (!memoryStore) {
    return { profile: {}, memories: [] };
  }
  const profile = await memoryStore.getProfile();
  const populated = {};
  for (const [k, v] of Object.entries(profile)) {
    if (v) populated[k] = v.data;
  }
  const memories = await memoryStore.listMemories({ limit: 10 });
  return {
    profile: populated,
    memories: memories.map(m => ({ category: m.category, content: m.content }))
  };
}

export function createBuiltinAgents({ chatFn = chatWithOllama } = {}) {
  return [
    {
      id: 'profile-agent',
      name: 'Profile & Memory Agent',
      description: 'Reads verified applicant profile fields, skills, projects, and stored memories.',
      supportedTaskTypes: ['PROFILE_LOOKUP'],
      defaultExecutionMode: 'DIRECT',
      requiresApprovalByDefault: false,
      async execute({ step, memoryStore, signal }) {
        checkCancelled(signal);
        const applicant = await readApplicantContext(memoryStore);
        const requiredFields = Array.isArray(step.input?.requiredFields)
          ? step.input.requiredFields
          : ['profile', 'skills', 'projects', 'education'];

        const missingFields = requiredFields.filter(field => !applicant.profile[field]);
        return {
          status: 'COMPLETED',
          applicantProfile: applicant.profile,
          storedMemories: applicant.memories,
          missingFields,
          note: missingFields.length > 0
            ? `Some profile sections are not yet populated in local memory: ${missingFields.join(', ')}.`
            : 'All requested applicant profile sections were loaded from local persistent memory.'
        };
      }
    },

    {
      id: 'research-agent',
      name: 'Research Intelligence Agent',
      description: 'Analyzes role/location criteria and produces structured search leads and target channels via Qwen3.',
      supportedTaskTypes: ['RESEARCH'],
      defaultExecutionMode: 'QUEUED',
      requiresApprovalByDefault: false,
      async execute({ step, plan, dependencyResults, memoryStore, signal }) {
        checkCancelled(signal);
        const applicant = await readApplicantContext(memoryStore);

        const messages = [
          {
            role: 'system',
            content: `You are ULTRON's Research Agent. Return ONLY a JSON object with keys:
- summary (string): concise synthesis of the research plan and findings
- searchQueries (array of strings): specific job/research search queries tailored to the role and location
- targetChannels (array of strings): concrete platforms, job boards, or company categories to check
- opportunities (array of objects with { title, focus, matchNotes }): 2-4 structured role archetypes/target tracks matching the criteria
- limitations (string): concise note on any unverified external site constraints or missing applicant details`
          },
          {
            role: 'user',
            content: JSON.stringify({
              objective: plan.objective,
              stepTitle: step.title,
              stepDescription: step.description,
              input: step.input,
              applicantContext: applicant,
              priorStepResults: dependencyResults
            })
          }
        ];

        const response = await chatFn(messages, {
          format: 'json',
          think: false,
          temperature: 0.3
        });
        checkCancelled(signal);

        const validated = parseAndValidateModelJson(
          response.reply,
          ResearchOutputSchema,
          'Research agent output'
        );
        return validated;
      }
    },

    {
      id: 'analysis-agent',
      name: 'Analysis & Synthesis Agent',
      description: 'Evaluates prior findings, compares requirements, and produces structured recommendations.',
      supportedTaskTypes: ['ANALYSIS'],
      defaultExecutionMode: 'DIRECT',
      requiresApprovalByDefault: false,
      async execute({ step, plan, dependencyResults, signal }) {
        checkCancelled(signal);
        const summary = {
          objective: plan.objective,
          step: step.title,
          evaluatedDependencies: Object.keys(dependencyResults),
          findings: dependencyResults
        };
        return {
          summary: `Analyzed ${Object.keys(dependencyResults).length} prerequisite step result(s) for "${step.title}".`,
          details: summary
        };
      }
    },

    {
      id: 'document-agent',
      name: 'Document Preparation Agent',
      description: 'Drafts tailored cover letters, resume adjustments, and outreach messages grounded in stored profile data.',
      supportedTaskTypes: ['DOCUMENT_PREP'],
      defaultExecutionMode: 'QUEUED',
      requiresApprovalByDefault: false,
      async execute({ step, plan, dependencyResults, memoryStore, signal }) {
        checkCancelled(signal);
        const applicant = await readApplicantContext(memoryStore);

        const messages = [
          {
            role: 'system',
            content: `You are ULTRON's Document Preparation Agent. Return ONLY a JSON object with keys:
- summary (string): overview of documents prepared
- coverLetterDraft (string): tailored cover letter draft grounded ONLY in the provided applicant profile/memories (use explicit placeholders like [Your Name] only for missing fields, never invent fake credentials)
- resumeTailoringTips (array of strings): concrete resume bullet/highlight recommendations
- outreachEmailDraft (string): concise professional outreach email draft
- missingApplicantDetails (array of strings): profile details that were missing and should be reviewed by the user`
          },
          {
            role: 'user',
            content: JSON.stringify({
              objective: plan.objective,
              stepTitle: step.title,
              stepDescription: step.description,
              input: step.input,
              applicantProfile: applicant.profile,
              applicantMemories: applicant.memories,
              researchContext: dependencyResults
            })
          }
        ];

        const response = await chatFn(messages, {
          format: 'json',
          think: false,
          temperature: 0.4
        });
        checkCancelled(signal);

        const validated = parseAndValidateModelJson(
          response.reply,
          DocumentPrepOutputSchema,
          'Document preparation agent output'
        );
        return validated;
      }
    },

    {
      id: 'submission-agent',
      name: 'Controlled Submission Agent',
      description: 'Executes consequential submission/outreach actions strictly after explicit user approval.',
      supportedTaskTypes: ['SUBMISSION'],
      defaultExecutionMode: 'QUEUED',
      requiresApprovalByDefault: true,
      async execute({ step, dependencyResults, approval, signal }) {
        checkCancelled(signal);
        if (!approval || approval.status !== 'APPROVED') {
          throw new PermanentTaskError(
            'Submission step cannot execute without an approved authorization record.'
          );
        }

        return {
          status: 'AUTHORIZED_SUBMISSION_STAGED',
          approvedBy: approval.decidedBy || 'operator',
          approvedAt: approval.decidedAt,
          actionSummary: approval.actionSummary,
          preparedArtifacts: Object.keys(dependencyResults),
          note: 'Submission authorized by operator. No external browser/email connector is active in this build, so the final submission package has been staged and logged for manual or Phase 4/5 connector dispatch.'
        };
      }
    },

    {
      id: 'assistant-agent',
      name: 'Direct Assistant Agent',
      description: 'Handles lightweight synchronous queries, status checks, and simple direct tasks without queue overhead.',
      supportedTaskTypes: ['CONVERSATION', 'SYSTEM_CHECK', 'CUSTOM'],
      defaultExecutionMode: 'DIRECT',
      requiresApprovalByDefault: false,
      async execute({ step, plan, memoryStore, signal }) {
        checkCancelled(signal);
        if (step.taskType === 'SYSTEM_CHECK') {
          return {
            ok: true,
            mode: 'DIRECT',
            checkedAt: new Date().toISOString(),
            note: 'Synchronous system check completed without queue infrastructure.'
          };
        }

        const applicant = await readApplicantContext(memoryStore);
        const response = await chatFn([
          {
            role: 'system',
            content: 'You are ULTRON. Answer the user request concisely and honestly using only provided context.'
          },
          {
            role: 'user',
            content: JSON.stringify({
              instruction: plan.instruction,
              stepDescription: step.description,
              applicantContext: applicant
            })
          }
        ], {
          think: false,
          temperature: 0.4
        });
        checkCancelled(signal);

        return {
          reply: response.reply,
          mode: 'DIRECT'
        };
      }
    }
  ];
}
