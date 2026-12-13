import { chatWithOllama } from '../ai/ollamaClient.js';
import {
  IntentSchema,
  GeneratedPlanSchema,
  parseAndValidateModelJson
} from './schemas.js';
import { validateDependencyDag } from './dependencyGraph.js';

const CONSEQUENTIAL_RE = /\b(submit|apply|send|email|publish|post|delete|purchase|book)\b/i;

function isSimpleInstruction(intent) {
  return (
    intent.complexity === 'SIMPLE' &&
    !intent.requiresApprovalGate &&
    ['CONVERSATION', 'SYSTEM'].includes(intent.intentType)
  );
}

export function createPlanner({
  chatFn = chatWithOllama,
  agentRegistry,
  memoryStore = null
}) {
  async function loadProfileSummary() {
    if (!memoryStore) return { populatedCategories: [], missingCategories: ['profile', 'skills', 'education', 'projects'] };
    const profile = await memoryStore.getProfile();
    const populatedCategories = [];
    const missingCategories = [];
    for (const [key, val] of Object.entries(profile)) {
      if (val) populatedCategories.push(key);
      else missingCategories.push(key);
    }
    return { populatedCategories, missingCategories, profile };
  }

  async function parseIntentAndClassify(instruction, profileSummary) {
    const messages = [
      {
        role: 'system',
        content: `You are ULTRON's Intent & Classification module. Analyze the user's instruction and return ONLY a valid JSON object matching this exact schema:
{
  "objective": string (clear concise statement of the goal),
  "intentType": one of ["RESEARCH", "DOCUMENT_PREP", "JOB_APPLICATION", "CONVERSATION", "ANALYSIS", "SYSTEM", "MIXED"],
  "complexity": "SIMPLE" (single quick question, status check, or profile lookup) or "COMPLEX" (multi-step research, document prep, or job applications),
  "recommendedExecutionMode": "DIRECT" (for SIMPLE tasks) or "QUEUED" (for COMPLEX/background tasks),
  "extractedInfo": {
    "targetRole": string or null,
    "location": string or null,
    "preferences": array of strings,
    "keywords": array of strings,
    "missingInfo": array of strings (important details needed from user/profile)
  },
  "requiresApprovalGate": boolean (true if the task involves applying, submitting, sending, or any consequential external action)
}`
      },
      {
        role: 'user',
        content: JSON.stringify({
          instruction,
          availableProfileSections: profileSummary.populatedCategories,
          missingProfileSections: profileSummary.missingCategories
        })
      }
    ];

    const response = await chatFn(messages, {
      format: 'json',
      think: false,
      temperature: 0.1
    });

    const intent = parseAndValidateModelJson(
      response.reply,
      IntentSchema,
      'Intent classification output'
    );

    // Enforce safety invariant: consequential instructions always enable approval gate
    if (CONSEQUENTIAL_RE.test(instruction) || intent.intentType === 'JOB_APPLICATION') {
      intent.requiresApprovalGate = true;
      intent.complexity = 'COMPLEX';
      intent.recommendedExecutionMode = 'QUEUED';
    }

    if (isSimpleInstruction(intent)) {
      intent.recommendedExecutionMode = 'DIRECT';
    } else if (intent.complexity === 'COMPLEX') {
      intent.recommendedExecutionMode = 'QUEUED';
    }

    return intent;
  }

  async function generatePlanSteps(instruction, intent, profileSummary) {
    const registeredAgents = agentRegistry.list();

    const messages = [
      {
        role: 'system',
        content: `You are ULTRON's Task Planning Engine. Decompose the objective into an ordered, dependency-aware execution plan.
Return ONLY a valid JSON object matching this schema:
{
  "objective": string,
  "steps": [
    {
      "stepKey": string (alphanumeric/dash/underscore, e.g. "step-1-profile", "step-2-research", "step-3-documents", "step-4-submit"),
      "title": string,
      "description": string,
      "taskType": one of ["PROFILE_LOOKUP", "RESEARCH", "ANALYSIS", "DOCUMENT_PREP", "SUBMISSION", "CONVERSATION", "SYSTEM_CHECK", "CUSTOM"],
      "agentId": one of the registered agent IDs listed below,
      "executionMode": "DIRECT" or "QUEUED",
      "requiresApproval": boolean (MUST be true for SUBMISSION or any consequential external action),
      "dependsOn": array of stepKey strings that MUST complete before this step runs,
      "maxAttempts": integer 1..5 (default 3 for QUEUED, 1 for DIRECT),
      "input": object with relevant parameters (e.g. role, location, preferences)
    }
  ]
}

Registered agents:
${JSON.stringify(registeredAgents, null, 2)}

Planning rules:
- For SIMPLE tasks (quick conversation, system check, or single profile lookup), generate 1 step with executionMode "DIRECT".
- For multi-step research/application workflows (e.g. finding internships and preparing applications):
  1. Start with a PROFILE_LOOKUP step ("DIRECT") if applicant info is needed.
  2. Run RESEARCH ("QUEUED") depending on profile lookup.
  3. Run DOCUMENT_PREP ("QUEUED") depending on research (and profile).
  4. If the request involves applications/submissions/sending, add a final SUBMISSION step ("QUEUED") with requiresApproval: true depending on document prep.`
      },
      {
        role: 'user',
        content: JSON.stringify({
          instruction,
          intent,
          profileSectionsAvailable: profileSummary.populatedCategories,
          missingProfileSections: profileSummary.missingCategories
        })
      }
    ];

    const response = await chatFn(messages, {
      format: 'json',
      think: false,
      temperature: 0.2
    });

    const rawPlan = parseAndValidateModelJson(
      response.reply,
      GeneratedPlanSchema,
      'Execution plan output'
    );

    const normalizedSteps = rawPlan.steps.map(step => {
      const selectedAgent = agentRegistry.get(step.agentId) || agentRegistry.selectForTask(step.taskType);
      const agentId = selectedAgent ? selectedAgent.id : step.agentId;
      const isSubmission = step.taskType === 'SUBMISSION';
      const requiresApproval = isSubmission || step.requiresApproval || Boolean(selectedAgent?.requiresApprovalByDefault);
      const executionMode = intent.complexity === 'SIMPLE'
        ? 'DIRECT'
        : (step.executionMode || selectedAgent?.defaultExecutionMode || 'QUEUED');

      return {
        ...step,
        agentId,
        executionMode,
        requiresApproval
      };
    });

    const orderedSteps = validateDependencyDag(normalizedSteps);

    return {
      objective: rawPlan.objective,
      steps: orderedSteps
    };
  }

  async function planInstruction(instruction) {
    const profileSummary = await loadProfileSummary();
    const intent = await parseIntentAndClassify(instruction, profileSummary);
    const plan = await generatePlanSteps(instruction, intent, profileSummary);

    const planExecutionMode = plan.steps.some(s => s.executionMode === 'QUEUED')
      ? 'QUEUED'
      : 'DIRECT';

    return {
      instruction,
      objective: plan.objective,
      intentType: intent.intentType,
      complexity: intent.complexity,
      executionMode: planExecutionMode,
      extractedInfo: intent.extractedInfo,
      contextSnapshot: {
        populatedProfileCategories: profileSummary.populatedCategories,
        missingProfileCategories: profileSummary.missingCategories
      },
      steps: plan.steps
    };
  }

  return {
    parseIntentAndClassify,
    generatePlanSteps,
    planInstruction
  };
}
