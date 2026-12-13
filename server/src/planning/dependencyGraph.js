import { PlanValidationError } from './errors.js';

/**
 * Validates step dependencies as a DAG and returns steps sorted in
 * valid topological execution order.
 */
export function validateDependencyDag(steps) {
  const stepByKey = new Map();
  for (const step of steps) {
    if (stepByKey.has(step.stepKey)) {
      throw new PlanValidationError(`Duplicate stepKey "${step.stepKey}" in plan.`);
    }
    stepByKey.set(step.stepKey, step);
  }

  const inDegree = new Map();
  const dependents = new Map();

  for (const step of steps) {
    inDegree.set(step.stepKey, 0);
    dependents.set(step.stepKey, []);
  }

  for (const step of steps) {
    const seenDeps = new Set();
    for (const depKey of step.dependsOn || []) {
      if (depKey === step.stepKey) {
        throw new PlanValidationError(`Step "${step.stepKey}" cannot depend on itself.`);
      }
      if (!stepByKey.has(depKey)) {
        throw new PlanValidationError(`Step "${step.stepKey}" depends on unknown step "${depKey}".`);
      }
      if (seenDeps.has(depKey)) continue;
      seenDeps.add(depKey);

      inDegree.set(step.stepKey, inDegree.get(step.stepKey) + 1);
      dependents.get(depKey).push(step.stepKey);
    }
  }

  const queue = [];
  for (const step of steps) {
    if (inDegree.get(step.stepKey) === 0) {
      queue.push(step.stepKey);
    }
  }

  const ordered = [];
  while (queue.length > 0) {
    const currentKey = queue.shift();
    ordered.push(stepByKey.get(currentKey));

    for (const nextKey of dependents.get(currentKey)) {
      const remaining = inDegree.get(nextKey) - 1;
      inDegree.set(nextKey, remaining);
      if (remaining === 0) {
        queue.push(nextKey);
      }
    }
  }

  if (ordered.length !== steps.length) {
    throw new PlanValidationError('Plan dependency graph contains a cycle.');
  }

  return ordered;
}

export function getReadySteps(steps) {
  const statusById = new Map(steps.map(step => [step.id, step.status]));
  return steps.filter(step => {
    if (step.status !== 'PENDING') return false;
    const deps = step.dependencies || [];
    return deps.every(dep => statusById.get(dep.dependsOnStepId) === 'COMPLETED');
  });
}

export function getBlockedByFailedOrCancelledSteps(steps) {
  const statusById = new Map(steps.map(step => [step.id, step.status]));
  return steps.filter(step => {
    if (step.status !== 'PENDING') return false;
    const deps = step.dependencies || [];
    return deps.some(dep => {
      const s = statusById.get(dep.dependsOnStepId);
      return s === 'FAILED' || s === 'CANCELLED' || s === 'SKIPPED';
    });
  });
}
