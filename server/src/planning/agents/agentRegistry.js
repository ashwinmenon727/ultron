import { AgentDefinitionSchema } from '../schemas.js';
import { PlanValidationError } from '../errors.js';

export class AgentRegistry {
  constructor() {
    this.agents = new Map();
  }

  register(agentDefinition) {
    const parsed = AgentDefinitionSchema.safeParse(agentDefinition);
    if (!parsed.success) {
      throw new PlanValidationError('Invalid agent definition.', {
        issues: parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message }))
      });
    }
    const agent = parsed.data;
    this.agents.set(agent.id, agent);
    return agent;
  }

  get(agentId) {
    return this.agents.get(agentId) || null;
  }

  selectForTask(taskType) {
    for (const agent of this.agents.values()) {
      if (agent.supportedTaskTypes.includes(taskType)) {
        return agent;
      }
    }
    return this.agents.get('assistant-agent') || null;
  }

  list() {
    return Array.from(this.agents.values()).map(agent => ({
      id: agent.id,
      name: agent.name,
      description: agent.description,
      supportedTaskTypes: agent.supportedTaskTypes,
      defaultExecutionMode: agent.defaultExecutionMode,
      requiresApprovalByDefault: agent.requiresApprovalByDefault
    }));
  }
}
