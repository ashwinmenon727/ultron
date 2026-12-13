import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Play,
  RefreshCw,
  ShieldAlert,
  Square,
  Terminal,
  XCircle
} from 'lucide-react';

const WORKED_EXAMPLE = 'Find React internships in Bangalore and prepare applications.';

function statusClass(status) {
  switch (status) {
    case 'COMPLETED':
    case 'APPROVED':
      return 'status-ok';
    case 'AWAITING_APPROVAL':
    case 'QUEUED':
    case 'RUNNING':
      return 'status-warn';
    case 'FAILED':
    case 'REJECTED':
    case 'CANCELLED':
      return 'status-err';
    default:
      return 'status-muted';
  }
}

export default function MissionPlanner({ apiBase }) {
  const [instruction, setInstruction] = useState('');
  const [plans, setPlans] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [selectedPlan, setSelectedPlan] = useState(null);
  const [queueStatus, setQueueStatus] = useState(null);
  const [schedules, setSchedules] = useState([]);
  const [schedName, setSchedName] = useState('');
  const [schedInstruction, setSchedInstruction] = useState('');
  const [schedInterval, setSchedInterval] = useState(60);
  const [submitting, setSubmitting] = useState(false);
  const [acting, setActing] = useState(false);
  const [approvalNote, setApprovalNote] = useState('');
  const [error, setError] = useState('');

  async function loadPlans(keepSelection = true) {
    try {
      const [plansRes, queueRes, schedRes] = await Promise.all([
        fetch(`${apiBase}/plans`),
        fetch(`${apiBase}/plans/queue/status`),
        fetch(`${apiBase}/system/schedules`)
      ]);
      if (plansRes.ok) {
        const data = await plansRes.json();
        const list = data.plans || [];
        setPlans(list);
        if (!keepSelection && list.length > 0) {
          setSelectedId(list[0].id);
        } else if (list.length > 0 && !selectedId) {
          setSelectedId(list[0].id);
        }
      }
      if (queueRes.ok) {
        const q = await queueRes.json();
        setQueueStatus(q.queue || null);
      }
      if (schedRes.ok) {
        const s = await schedRes.json();
        setSchedules(s.schedules || []);
      }
    } catch {
      setError('Cannot reach ULTRON planning API.');
    }
  }

  async function loadPlanDetail(planId) {
    if (!planId) return;
    try {
      const res = await fetch(`${apiBase}/plans/${planId}`);
      if (!res.ok) return;
      const data = await res.json();
      setSelectedPlan(data.plan);
    } catch {
      // ignore transient poll errors
    }
  }

  useEffect(() => {
    loadPlans(false);
  }, []);

  useEffect(() => {
    if (selectedId) {
      loadPlanDetail(selectedId);
    }
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId) return undefined;
    const isLive = selectedPlan && ['PENDING', 'RUNNING'].includes(selectedPlan.status);
    if (!isLive) return undefined;

    const timer = setInterval(() => {
      loadPlanDetail(selectedId);
      loadPlans(true);
    }, 2000);
    return () => clearInterval(timer);
  }, [selectedId, selectedPlan?.status]);

  async function handleSubmit(event) {
    event.preventDefault();
    const text = instruction.trim();
    if (!text || submitting) return;

    setSubmitting(true);
    setError('');
    try {
      const res = await fetch(`${apiBase}/plans`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: text, autoRun: true })
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Failed to create task plan.');
        return;
      }
      setInstruction('');
      setSelectedId(data.plan.id);
      setSelectedPlan(data.plan);
      await loadPlans(true);
    } catch {
      setError('Unable to submit mission to ULTRON backend.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCancel(planId) {
    setActing(true);
    setError('');
    try {
      const res = await fetch(`${apiBase}/plans/${planId}/cancel`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Cancellation failed.');
      } else {
        setSelectedPlan(data.plan);
        await loadPlans(true);
      }
    } catch {
      setError('Failed to cancel task plan.');
    } finally {
      setActing(false);
    }
  }

  async function handleApproval(planId, approvalId, decision) {
    setActing(true);
    setError('');
    try {
      const res = await fetch(`${apiBase}/plans/${planId}/approvals/${approvalId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          decision,
          note: approvalNote.trim() || undefined
        })
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Approval decision failed.');
      } else {
        setApprovalNote('');
        setSelectedPlan(data.plan);
        await loadPlans(true);
      }
    } catch {
      setError('Failed to submit approval decision.');
    } finally {
      setActing(false);
    }
  }

  const pendingApproval = selectedPlan?.approvals?.find(a => a.status === 'PENDING') || null;
  const canCancel = selectedPlan && ['PENDING', 'RUNNING', 'AWAITING_APPROVAL'].includes(selectedPlan.status);

  return (
    <div className="mission-layout">
      <section className="panel mission-composer">
        <div className="panel-heading">
          <span>01 / MISSION DIRECTIVE &amp; PLANNER</span>
          <span className="muted-tag">
            QUEUE: {queueStatus ? `${queueStatus.mode}${queueStatus.redisConnected ? ' (REDIS ONLINE)' : ' (DIRECT + FALLBACK)'}` : 'LOADING'}
          </span>
        </div>

        <form className="mission-form" onSubmit={handleSubmit}>
          <Terminal size={17} />
          <input
            value={instruction}
            onChange={e => setInstruction(e.target.value)}
            placeholder="Describe an objective (e.g. Find React internships in Bangalore and prepare applications)..."
            disabled={submitting}
          />
          <button
            type="button"
            className="outline-button compact-btn"
            onClick={() => setInstruction(WORKED_EXAMPLE)}
            disabled={submitting}
          >
            LOAD EXAMPLE
          </button>
          <button
            type="submit"
            className="send-button wide-send"
            disabled={submitting || !instruction.trim()}
          >
            <Play size={14} />
            <span>{submitting ? 'PLANNING...' : 'PLAN & RUN'}</span>
          </button>
        </form>

        {error && (
          <div className="mission-error">
            <AlertTriangle size={14} />
            <span>{error}</span>
          </div>
        )}
      </section>

      <div className="mission-grid">
        <section className="panel mission-list-panel">
          <div className="panel-heading">
            <span>02 / TASK HISTORY ({plans.length})</span>
            <button
              type="button"
              className="text-button inline-refresh"
              onClick={() => {
                loadPlans(true);
                if (selectedId) loadPlanDetail(selectedId);
              }}
            >
              <RefreshCw size={12} /> REFRESH
            </button>
          </div>
          <div className="plan-list">
            {plans.length === 0 ? (
              <div className="empty-state">No task plans recorded yet. Submit a directive above.</div>
            ) : (
              plans.map(plan => (
                <button
                  type="button"
                  key={plan.id}
                  className={`plan-list-item ${selectedId === plan.id ? 'selected' : ''}`}
                  onClick={() => setSelectedId(plan.id)}
                >
                  <div className="plan-item-top">
                    <span className={`pill ${statusClass(plan.status)}`}>{plan.status}</span>
                    <span className="pill status-muted">{plan.executionMode}</span>
                  </div>
                  <strong>{plan.objective}</strong>
                  <small>
                    {plan.intentType} · {plan.steps?.length || 0} steps · {new Date(plan.createdAt).toLocaleTimeString()}
                  </small>
                </button>
              ))
            )}
          </div>
        </section>

        <section className="panel mission-detail-panel">
          <div className="panel-heading">
            <span>03 / EXECUTION MONITOR</span>
            {canCancel && (
              <button
                type="button"
                className="outline-button compact-btn danger-btn"
                onClick={() => handleCancel(selectedPlan.id)}
                disabled={acting}
              >
                <Square size={12} /> CANCEL PLAN
              </button>
            )}
          </div>

          {!selectedPlan ? (
            <div className="empty-state padded">Select a plan to inspect steps, dependencies, approvals, and execution logs.</div>
          ) : (
            <div className="plan-detail-body">
              <div className="plan-summary-box">
                <div className="plan-badges">
                  <span className={`pill ${statusClass(selectedPlan.status)}`}>{selectedPlan.status}</span>
                  <span className="pill status-muted">{selectedPlan.intentType}</span>
                  <span className="pill status-muted">{selectedPlan.complexity}</span>
                  <span className="pill status-muted">MODE: {selectedPlan.executionMode}</span>
                </div>
                <h3>{selectedPlan.objective}</h3>
                <p className="instruction-echo">Directive: {selectedPlan.instruction}</p>
                {selectedPlan.extractedInfo && (
                  <div className="extracted-meta">
                    {selectedPlan.extractedInfo.targetRole && <span>Role: <b>{selectedPlan.extractedInfo.targetRole}</b></span>}
                    {selectedPlan.extractedInfo.location && <span>Location: <b>{selectedPlan.extractedInfo.location}</b></span>}
                    {selectedPlan.extractedInfo.missingInfo?.length > 0 && (
                      <span>Missing profile info: <b>{selectedPlan.extractedInfo.missingInfo.join(', ')}</b></span>
                    )}
                  </div>
                )}
              </div>

              {pendingApproval && (
                <div className="approval-gate-box">
                  <div className="approval-header">
                    <ShieldAlert size={18} />
                    <div>
                      <strong>OPERATOR AUTHORIZATION REQUIRED</strong>
                      <p>{pendingApproval.actionSummary}</p>
                    </div>
                  </div>
                  <pre className="json-preview">
                    {JSON.stringify(pendingApproval.payloadPreview, null, 2)}
                  </pre>
                  <div className="approval-controls">
                    <input
                      value={approvalNote}
                      onChange={e => setApprovalNote(e.target.value)}
                      placeholder="Optional decision note..."
                      disabled={acting}
                    />
                    <button
                      type="button"
                      className="outline-button compact-btn approve-btn"
                      onClick={() => handleApproval(selectedPlan.id, pendingApproval.id, 'APPROVED')}
                      disabled={acting}
                    >
                      <CheckCircle2 size={13} /> APPROVE &amp; RESUME
                    </button>
                    <button
                      type="button"
                      className="outline-button compact-btn danger-btn"
                      onClick={() => handleApproval(selectedPlan.id, pendingApproval.id, 'REJECTED')}
                      disabled={acting}
                    >
                      <XCircle size={13} /> REJECT
                    </button>
                  </div>
                </div>
              )}

              <div className="steps-section">
                <div className="sub-heading">EXECUTION STEPS &amp; DEPENDENCIES</div>
                {selectedPlan.steps.map(step => (
                  <div key={step.id} className="step-card">
                    <div className="step-card-head">
                      <div>
                        <span className="step-key">{step.orderIndex + 1}. {step.stepKey}</span>
                        <strong>{step.title}</strong>
                      </div>
                      <div className="step-pills">
                        <span className="pill status-muted">{step.agentId}</span>
                        <span className="pill status-muted">{step.executionMode}</span>
                        <span className={`pill ${statusClass(step.status)}`}>{step.status}</span>
                      </div>
                    </div>
                    <p className="step-desc">{step.description}</p>
                    <div className="step-meta">
                      <span>Task: {step.taskType}</span>
                      <span>Attempts: {step.attemptCount}/{step.maxAttempts}</span>
                      <span>Depends on: {step.dependsOnKeys?.length ? step.dependsOnKeys.join(', ') : 'none'}</span>
                      {step.requiresApproval && <span className="gate-tag">APPROVAL GATE</span>}
                    </div>
                    {step.result && (
                      <details className="step-details">
                        <summary>View Step Result</summary>
                        <pre className="json-preview">{JSON.stringify(step.result, null, 2)}</pre>
                      </details>
                    )}
                    {step.error && (
                      <div className="step-error-box">
                        <AlertTriangle size={13} />
                        <span>{step.error.errorType}: {step.error.message}</span>
                      </div>
                    )}
                  </div>
                ))}
              </div>

              <div className="history-section">
                <div className="sub-heading">EXECUTION HISTORY</div>
                <div className="history-list">
                  {selectedPlan.history.map(event => (
                    <div key={event.id} className="history-item">
                      <Clock size={12} />
                      <span className="history-type">{event.eventType}</span>
                      <span className="history-msg">{event.message}</span>
                      <small>{new Date(event.createdAt).toLocaleTimeString()}</small>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </section>
      </div>

      <section className="panel outreach-card-body">
        <div className="panel-heading">
          <span><Clock size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />AUTONOMOUS TASK SCHEDULER</span>
          <span className="muted-tag">{schedules.length} SCHEDULED MISSIONS</span>
        </div>
        <form
          className="outreach-form-grid"
          onSubmit={async e => {
            e.preventDefault();
            if (!schedName.trim() || !schedInstruction.trim()) return;
            const res = await fetch(`${apiBase}/system/schedules`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: schedName.trim(),
                instruction: schedInstruction.trim(),
                intervalMinutes: Number(schedInterval) || 60
              })
            });
            if (res.ok) {
              setSchedName('');
              setSchedInstruction('');
              await loadPlans(true);
            }
          }}
        >
          <div className="allowlist-form">
            <input placeholder="Schedule Name" value={schedName} onChange={e => setSchedName(e.target.value)} required />
            <input placeholder="Autonomous mission instruction" value={schedInstruction} onChange={e => setSchedInstruction(e.target.value)} required />
            <input type="number" min={1} max={43200} value={schedInterval} onChange={e => setSchedInterval(e.target.value)} style={{ maxWidth: 110 }} title="Interval in minutes" />
            <button type="submit" className="send-button wide-send">SCHEDULE MISSION</button>
          </div>
        </form>
        <div className="outreach-sublist">
          {schedules.map(sc => (
            <div key={sc.id} className="session-mini-row">
              <div>
                <span className={sc.enabled ? 'pill status-ok' : 'pill status-muted'}>{sc.enabled ? 'ENABLED' : 'PAUSED'}</span>
                <strong>{sc.name}</strong>
                <div className="muted-note">Every {sc.intervalMinutes}m • Runs: {sc.runCount} • Next: {new Date(sc.nextRunAt).toLocaleString()}</div>
              </div>
              <div className="step-pills">
                <button
                  type="button"
                  className="outline-button compact-btn"
                  onClick={async () => {
                    await fetch(`${apiBase}/system/schedules/${sc.id}`, {
                      method: 'PATCH',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ enabled: !sc.enabled })
                    });
                    await loadPlans(true);
                  }}
                >
                  {sc.enabled ? 'Pause' : 'Resume'}
                </button>
                <button
                  type="button"
                  className="outline-button compact-btn danger-btn"
                  onClick={async () => {
                    await fetch(`${apiBase}/system/schedules/${sc.id}`, { method: 'DELETE' });
                    await loadPlans(true);
                  }}
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
