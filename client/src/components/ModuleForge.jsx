import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Hammer,
  HeartPulse,
  Lock,
  Power,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  XCircle
} from 'lucide-react';

const FORGE_EXAMPLE = 'Create a module that monitors internship opportunities.';

function badgeClass(status) {
  if (['ACTIVE', 'HEALTHY', 'GRANTED', 'INSTALLED', 'AWAITING_APPROVAL'].includes(status)) {
    return status === 'AWAITING_APPROVAL' ? 'pill status-warn' : 'pill status-ok';
  }
  if (['UNHEALTHY', 'DENIED', 'SANDBOX_FAILED', 'REJECTED'].includes(status)) {
    return 'pill status-err';
  }
  return 'pill status-muted';
}

export default function ModuleForge({ apiBase }) {
  const [modules, setModules] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [proposals, setProposals] = useState([]);
  const [auditLogs, setAuditLogs] = useState([]);
  const [prompt, setPrompt] = useState('');
  const [configDraft, setConfigDraft] = useState('{}');
  const [selectedGrants, setSelectedGrants] = useState({});
  const [forging, setForging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function refreshAll() {
    try {
      const [modsRes, propsRes, auditRes] = await Promise.all([
        fetch(`${apiBase}/forge/modules`),
        fetch(`${apiBase}/forge/proposals`),
        fetch(`${apiBase}/forge/audit?limit=25`)
      ]);
      if (modsRes.ok) {
        const d = await modsRes.json();
        const list = d.modules || [];
        setModules(list);
        if (list.length > 0 && (!selectedId || !list.some(m => m.id === selectedId))) {
          setSelectedId(list[0].id);
        }
      }
      if (propsRes.ok) {
        const p = await propsRes.json();
        const list = p.proposals || [];
        setProposals(list);
        const pending = list.find(item => item.status === 'AWAITING_APPROVAL');
        if (pending) {
          setSelectedGrants(prev => {
            const next = { ...prev };
            if (!next[pending.id]) {
              next[pending.id] = pending.plainPermissions.map(x => x.permission);
            }
            return next;
          });
        }
      }
      if (auditRes.ok) {
        const a = await auditRes.json();
        setAuditLogs(a.logs || []);
      }
    } catch {
      setError('Cannot reach ULTRON Module Forge API.');
    }
  }

  useEffect(() => {
    refreshAll();
  }, []);

  const selectedModule = modules.find(m => m.id === selectedId) || null;
  const activeProposal = proposals.find(p => p.status === 'AWAITING_APPROVAL') || proposals[0] || null;

  useEffect(() => {
    if (selectedModule) {
      setConfigDraft(JSON.stringify(selectedModule.config || {}, null, 2));
    }
  }, [selectedModule?.id, selectedModule?.activeVersion]);

  async function handleForgeSubmit(event) {
    event.preventDefault();
    const text = prompt.trim();
    if (!text || forging) return;
    setForging(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${apiBase}/forge/proposals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: text })
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Module Forge generation failed.');
        return;
      }
      setPrompt('');
      setNotice(`Generated proposal for "${data.proposal.manifest.id}" (${data.proposal.status}).`);
      await refreshAll();
    } catch {
      setError('Failed to reach Module Forge endpoint.');
    } finally {
      setForging(false);
    }
  }

  async function handleProposalDecision(proposalId, decision) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const endpoint = decision === 'APPROVED' ? 'approve' : 'reject';
      const body = decision === 'APPROVED'
        ? { grantedPermissions: selectedGrants[proposalId] || [], activate: true }
        : {};
      const res = await fetch(`${apiBase}/forge/proposals/${proposalId}/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Proposal decision failed.');
        return;
      }
      if (decision === 'APPROVED' && data.module) {
        setSelectedId(data.module.id);
        setNotice(`Installed and activated "${data.module.name}" v${data.module.activeVersion}.`);
      } else {
        setNotice('Proposal rejected; nothing was installed.');
      }
      await refreshAll();
    } catch {
      setError('Failed to process proposal decision.');
    } finally {
      setBusy(false);
    }
  }

  async function runModuleAction(path, method = 'POST', body = undefined) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${apiBase}/forge/${path}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Module operation failed.');
        return;
      }
      setNotice('Module state updated.');
      await refreshAll();
    } catch {
      setError('Module request failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveConfig() {
    if (!selectedModule) return;
    let parsed;
    try {
      parsed = JSON.parse(configDraft);
    } catch {
      setError('Configuration must be valid JSON.');
      return;
    }
    await runModuleAction(`modules/${selectedModule.id}/config`, 'PUT', { config: parsed });
  }

  function toggleProposalPermission(proposalId, permission) {
    setSelectedGrants(prev => {
      const current = new Set(prev[proposalId] || []);
      if (current.has(permission)) current.delete(permission);
      else current.add(permission);
      return { ...prev, [proposalId]: [...current] };
    });
  }

  return (
    <div className="forge-layout">
      <section className="panel">
        <div className="panel-heading">
          <span>01 / MODULE FORGE (OLLAMA + ISOLATED SANDBOX)</span>
          <button type="button" className="text-button inline-refresh" onClick={refreshAll}>
            <RefreshCw size={12} /> REFRESH
          </button>
        </div>

        <form className="mission-form" onSubmit={handleForgeSubmit}>
          <Hammer size={17} />
          <input
            value={prompt}
            onChange={e => setPrompt(e.target.value)}
            placeholder="Describe a new capability (e.g. Create a module that monitors internship opportunities)..."
            disabled={forging}
          />
          <button
            type="button"
            className="outline-button compact-btn"
            onClick={() => setPrompt(FORGE_EXAMPLE)}
            disabled={forging}
          >
            LOAD EXAMPLE
          </button>
          <button
            type="submit"
            className="send-button wide-send"
            disabled={forging || !prompt.trim()}
          >
            <Cpu size={14} />
            <span>{forging ? 'FORGING...' : 'GENERATE MODULE'}</span>
          </button>
        </form>

        {error && (
          <div className="mission-error">
            <AlertTriangle size={14} />
            <span>{error}</span>
          </div>
        )}
        {notice && (
          <div className="forge-notice">
            <CheckCircle2 size={14} />
            <span>{notice}</span>
          </div>
        )}

        {activeProposal && (
          <div className="forge-proposal-box">
            <div className="approval-header">
              <ShieldAlert size={18} />
              <div>
                <strong>
                  FORGE PROPOSAL: {activeProposal.manifest.name} ({activeProposal.manifest.id} v{activeProposal.manifest.version})
                </strong>
                <p>
                  Status: <span className={badgeClass(activeProposal.status)}>{activeProposal.status}</span>{' '}
                  · Sandbox: {activeProposal.sandboxReport?.engine || 'n/a'} (
                  {activeProposal.sandboxReport?.passed ? 'TESTS PASSED' : 'FAILED / SKIPPED'})
                </p>
              </div>
            </div>

            {activeProposal.sandboxReport?.error && (
              <div className="step-error-box">
                <AlertTriangle size={13} />
                <span>{activeProposal.sandboxReport.error}</span>
              </div>
            )}

            <div className="forge-perm-review">
              <div className="sub-heading">REQUESTED PERMISSIONS (PLAIN LANGUAGE — DENY BY DEFAULT)</div>
              {activeProposal.plainPermissions.length === 0 ? (
                <div className="empty-state">No special host permissions requested.</div>
              ) : (
                activeProposal.plainPermissions.map(item => {
                  const checked = (selectedGrants[activeProposal.id] || []).includes(item.permission);
                  return (
                    <label key={item.permission} className="perm-check-row">
                      {activeProposal.status === 'AWAITING_APPROVAL' && (
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleProposalPermission(activeProposal.id, item.permission)}
                        />
                      )}
                      <code>{item.permission}</code>
                      <span>{item.description}</span>
                    </label>
                  );
                })
              )}
            </div>

            {activeProposal.status === 'AWAITING_APPROVAL' && (
              <div className="approval-controls">
                <button
                  type="button"
                  className="outline-button compact-btn approve-btn"
                  disabled={busy}
                  onClick={() => handleProposalDecision(activeProposal.id, 'APPROVED')}
                >
                  <CheckCircle2 size={13} /> APPROVE &amp; INSTALL MODULE
                </button>
                <button
                  type="button"
                  className="outline-button compact-btn danger-btn"
                  disabled={busy}
                  onClick={() => handleProposalDecision(activeProposal.id, 'REJECTED')}
                >
                  <XCircle size={13} /> REJECT
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      <div className="mission-grid">
        <section className="panel">
          <div className="panel-heading">
            <span>02 / INSTALLED MODULES ({modules.length})</span>
            <button
              type="button"
              className="text-button inline-refresh"
              onClick={() => runModuleAction('modules/health')}
              disabled={busy}
            >
              <HeartPulse size={12} /> CHECK ALL
            </button>
          </div>
          <div className="plan-list">
            {modules.map(mod => (
              <button
                type="button"
                key={mod.id}
                className={`plan-list-item ${selectedId === mod.id ? 'selected' : ''}`}
                onClick={() => setSelectedId(mod.id)}
              >
                <div className="plan-item-top">
                  <span className={badgeClass(mod.status)}>{mod.status}</span>
                  <span className="pill status-muted">v{mod.activeVersion}</span>
                  <span className={badgeClass(mod.healthStatus)}>{mod.healthStatus}</span>
                </div>
                <strong>{mod.name}</strong>
                <small>{mod.id} · {mod.sourceType}</small>
              </button>
            ))}
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <span>03 / MODULE INSPECTOR, CONFIG &amp; PERMISSIONS</span>
            {selectedModule && (
              <div className="voice-action-buttons">
                <button
                  type="button"
                  className={`outline-button compact-btn ${selectedModule.enabled ? 'danger-btn' : 'approve-btn'}`}
                  disabled={busy}
                  onClick={() =>
                    runModuleAction(
                      `modules/${selectedModule.id}/${selectedModule.enabled ? 'deactivate' : 'activate'}`
                    )
                  }
                >
                  <Power size={12} /> {selectedModule.enabled ? 'DEACTIVATE' : 'ACTIVATE'}
                </button>
                <button
                  type="button"
                  className="outline-button compact-btn"
                  disabled={busy}
                  onClick={() => runModuleAction(`modules/${selectedModule.id}/health`)}
                >
                  <HeartPulse size={12} /> HEALTH
                </button>
                {selectedModule.previousVersion && (
                  <button
                    type="button"
                    className="outline-button compact-btn"
                    disabled={busy}
                    onClick={() => runModuleAction(`modules/${selectedModule.id}/rollback`)}
                  >
                    <RotateCcw size={12} /> ROLLBACK (v{selectedModule.previousVersion})
                  </button>
                )}
                {selectedModule.sourceType !== 'BUILTIN' && (
                  <button
                    type="button"
                    className="outline-button compact-btn danger-btn"
                    disabled={busy}
                    onClick={() => runModuleAction(`modules/${selectedModule.id}`, 'DELETE')}
                  >
                    <Trash2 size={12} /> REMOVE
                  </button>
                )}
              </div>
            )}
          </div>

          {!selectedModule ? (
            <div className="empty-state padded">Select an installed module to inspect its config, health, and permissions.</div>
          ) : (
            <div className="plan-detail-body">
              <div className="plan-summary-box">
                <div className="plan-badges">
                  <span className={badgeClass(selectedModule.status)}>{selectedModule.status}</span>
                  <span className="pill status-muted">ACTIVE: v{selectedModule.activeVersion}</span>
                  {selectedModule.previousVersion && (
                    <span className="pill status-muted">PREVIOUS: v{selectedModule.previousVersion}</span>
                  )}
                  <span className={badgeClass(selectedModule.healthStatus)}>
                    HEALTH: {selectedModule.healthStatus}
                  </span>
                </div>
                <h3>{selectedModule.name}</h3>
                <p className="instruction-echo">{selectedModule.description}</p>
                {selectedModule.healthMessage && (
                  <p className="instruction-echo">Health detail: {selectedModule.healthMessage}</p>
                )}
              </div>

              <div>
                <div className="sub-heading"><Lock size={12} /> RUNTIME PERMISSIONS (ENFORCED DENY-BY-DEFAULT)</div>
                <div className="perm-list">
                  {selectedModule.permissions.length === 0 ? (
                    <div className="empty-state">This module declares no privileged permissions.</div>
                  ) : (
                    selectedModule.permissions.map(p => (
                      <div key={p.permission} className="perm-row">
                        <div>
                          <code>{p.permission}</code>
                          <small>{p.description}</small>
                        </div>
                        <div className="voice-action-buttons">
                          <span className={badgeClass(p.status)}>{p.status}</span>
                          <button
                            type="button"
                            className="outline-button compact-btn"
                            disabled={busy}
                            onClick={() =>
                              runModuleAction(`modules/${selectedModule.id}/permissions`, 'POST', {
                                permission: p.permission,
                                status: p.status === 'GRANTED' ? 'DENIED' : 'GRANTED'
                              })
                            }
                          >
                            <ShieldCheck size={12} /> {p.status === 'GRANTED' ? 'DENY' : 'GRANT'}
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div>
                <div className="sub-heading">ZOD-VALIDATED CONFIGURATION</div>
                <textarea
                  className="config-editor"
                  rows={5}
                  value={configDraft}
                  onChange={e => setConfigDraft(e.target.value)}
                />
                <div className="approval-controls">
                  <button
                    type="button"
                    className="outline-button compact-btn approve-btn"
                    disabled={busy}
                    onClick={handleSaveConfig}
                  >
                    SAVE &amp; VALIDATE CONFIG
                  </button>
                </div>
              </div>

              <div>
                <div className="sub-heading"><Activity size={12} /> LIFECYCLE &amp; PERMISSION AUDIT LOG</div>
                <div className="history-list">
                  {auditLogs.slice(0, 10).map(log => (
                    <div key={log.id} className="history-item">
                      <span className="history-type">{log.eventType}</span>
                      <span className="history-msg">{log.message}</span>
                      <small>{new Date(log.createdAt).toLocaleTimeString()}</small>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
