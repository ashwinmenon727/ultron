const definitions = [
  { id: 'personal-assistant', name: 'Personal Assistant', description: 'Conversation, planning and personal workflows.', status: 'scaffold', enabled: true, permissions: ['profile:read', 'tasks:write'] }
];

let activeManager = null;

export function bindModuleManager(manager) {
  activeManager = manager;
}

export async function listModules() {
  if (activeManager) {
    return activeManager.listModules();
  }
  return definitions.map(module => ({ ...module }));
}

export async function setModuleEnabled(id, enabled) {
  if (activeManager) {
    try {
      return enabled
        ? await activeManager.activateModule(id)
        : await activeManager.deactivateModule(id);
    } catch (error) {
      if (error?.statusCode === 404) return null;
      return { error: error.message };
    }
  }

  const module = definitions.find(item => item.id === id);
  if (!module) return null;
  if (id !== 'personal-assistant' && enabled) {
    return { error: 'This module is not implemented yet. It cannot be activated in this foundation build.' };
  }
  module.enabled = Boolean(enabled);
  return { ...module };
}
