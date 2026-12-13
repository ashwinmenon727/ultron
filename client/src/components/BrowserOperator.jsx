import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  Globe,
  Lock,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Square,
  Trash2,
  XCircle
} from 'lucide-react';

function statusBadge(status) {
  if (['COMPLETED', 'ACTIVE', 'APPROVED'].includes(status)) return 'pill status-ok';
  if (['RUNNING', 'AWAITING_APPROVAL', 'PAUSED_CAPTCHA', 'PENDING'].includes(status)) return 'pill status-warn';
  if (['FAILED', 'BLOCKED', 'REJECTED', 'CANCELLED', 'CLOSED'].includes(status)) return 'pill status-err';
  return 'pill status-muted';
}

export default function BrowserOperator({ apiBase }) {
  const apiOrigin = apiBase.replace(/\/api$/, '');
  const [instruction, setInstruction] = useState('');
  const [headless, setHeadless] = useState(true);
  const [useOllama, setUseOllama] = useState(true);
  const [allowDomainInput, setAllowDomainInput] = useState('');
  const [allowlist, setAllowlist] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [selectedTaskId, setSelectedTaskId] = useState(null);
  const [wsLive, setWsLive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function refreshAll() {
    try {
      const res = await fetch(`${apiBase}/browser/status`);
      if (!res.ok) return;
      const data = await res.json();
      setAllowlist(data.allowlist || []);
      setSessions(data.sessions || []);
      const taskList = data.tasks || [];
      setTasks(taskList);
      if (taskList.length > 0 && (!selectedTaskId || !taskList.some(t => t.id === selectedTaskId))) {
        setSelectedTaskId(taskList[0].id);
      }
    } catch {
      setError('Cannot reach ULTRON Browser Operator API.');
    }
  }

  useEffect(() => {
    refreshAll();
    const wsUrl = `${apiOrigin.replace(/^http/i, 'ws')}/ws/browser`;
    const ws = new WebSocket(wsUrl);

    ws.onopen = () => setWsLive(true);
    ws.onclose = () => setWsLive(false);
    ws.onmessage = event => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'task_updated' && msg.task) {
        setTasks(prev => {
          const exists = prev.some(t => t.id === msg.task.id);
          return exists
            ? prev.map(t => (t.id === msg.task.id ? msg.task : t))
            : [msg.task, ...prev];
        });
        setSelectedTaskId(curr => curr || msg.task.id);
      } else if (msg.type === 'session_updated' && msg.session) {
        setSessions(prev => {
          const exists = prev.some(s => s.id === msg.session.id);
          return exists
            ? prev.map(s => (s.id === msg.session.id ? msg.session : s))
            : [msg.session, ...prev];
        });
      }
    };

    return () => ws.close();
  }, [apiBase, apiOrigin]);

  const selectedTask = tasks.find(t => t.id === selectedTaskId) || tasks[0] || null;
  const activeSession =
    sessions.find(s => s.id === selectedTask?.sessionId) ||
    sessions.find(s => s.status === 'ACTIVE') ||
    null;

  async function handleStartTask(event) {
    event.preventDefault();
    const text = instruction.trim();
    if (!text || submitting) return;

    setSubmitting(true);
    setError('');
    try {
      const res = await fetch(`${apiBase}/browser/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: text, headless, useOllama, autoRun: true })
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Failed to launch browser research task.');
        return;
      }
      setInstruction('');
      setSelectedTaskId(data.task.id);
      await refreshAll();
    } catch {
      setError('Failed to connect to browser service.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleAddDomain(event) {
    event.preventDefault();
    const d = allowDomainInput.trim();
    if (!d) return;
    setError('');
    const res = await fetch(`${apiBase}/browser/allowlist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: d })
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data.error || 'Invalid domain.');
      return;
    }
    setAllowDomainInput('');
    await refreshAll();
  }

  async function handleRemoveDomain(domain) {
    await fetch(`${apiBase}/browser/allowlist/${encodeURIComponent(domain)}`, { method: 'DELETE' });
    await refreshAll();
  }

  async function handleApproval(taskId, approvalId, decision) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`${apiBase}/browser/tasks/${taskId}/approvals/${approvalId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision })
      });
      if (!res.ok) {
        const d = await res.json();
        setError(d.error || 'Approval request failed.');
      }
      await refreshAll();
    } finally {
      setBusy(false);
    }
  }

  async function handleTaskControl(taskId, action) {
    setBusy(true);
    try {
      await fetch(`${apiBase}/browser/tasks/${taskId}/${action}`, { method: 'POST' });
      await refreshAll();
    } finally {
      setBusy(false);
    }
  }

  async function handleCloseSession(sessionId) {
    setBusy(true);
    try {
      await fetch(`${apiBase}/browser/sessions/${sessionId}`, { method: 'DELETE' });
      await refreshAll();
    } finally {
      setBusy(false);
    }
  }

  const pendingApproval = selectedTask?.approvals?.find(a => a.status === 'PENDING') || null;
  const activeOrNextAction =
    selectedTask?.actions?.find(a => a.status === 'RUNNING' || a.status === 'AWAITING_APPROVAL') ||
    selectedTask?.pendingActions?.[0] ||
    null;

  const failedAndBlocked = [
    ...(selectedTask?.failedActions || []),
    ...(selectedTask?.blockedActions || [])
  ];

  return (
    <div className="browser-layout">
      <section className="panel">
        <div className="panel-heading">
          <span>01 / OPENCLAW AUTONOMOUS BROWSER OPERATOR (PLAYWRIGHT CHROMIUM)</span>
          <div className="voice-action-buttons">
            <span className={`pill ${wsLive ? 'status-ok' : 'status-err'}`}>
              {wsLive ? 'LIVE STREAM CONNECTED' : 'STREAM OFFLINE'}
            </span>
            <button type="button" className="text-button inline-refresh" onClick={refreshAll}>
              <RefreshCw size={12} /> REFRESH
            </button>
          </div>
        </div>

        <form className="mission-form" onSubmit={handleStartTask}>
          <Globe size={17} />
          <input
            value={instruction}
            onChange={e => setInstruction(e.target.value)}
            placeholder='Instruct ULTRON (e.g. "research https://example.com")...'
            disabled={submitting}
          />
          <label className="inline-check">
            <input type="checkbox" checked={!headless} onChange={e => setHeadless(!e.target.checked)} />
            <span>Visible Chromium</span>
          </label>
          <label className="inline-check">
            <input type="checkbox" checked={useOllama} onChange={e => setUseOllama(e.target.checked)} />
            <span>Ollama Plan</span>
          </label>
          <button type="submit" className="send-button wide-send" disabled={submitting || !instruction.trim()}>
            <Play size={14} />
            <span>{submitting ? 'LAUNCHING...' : 'RUN TASK'}</span>
          </button>
        </form>

        {error && (
          <div className="mission-error">
            <AlertTriangle size={14} />
            <span>{error}</span>
          </div>
        )}

        <div className="browser-status-grid">
          <div className="browser-stat-card">
            <small>CURRENT WEBSITE</small>
            <strong>{activeSession?.currentUrl || selectedTask?.targetUrl || 'NONE'}</strong>
            <span>{activeSession?.currentTitle || 'Awaiting navigation'}</span>
          </div>
          <div className="browser-stat-card">
            <small>CURRENT BROWSER TASK</small>
            <strong>{selectedTask?.objective || 'STANDBY'}</strong>
            <span>{selectedTask ? `Status: ${selectedTask.status}` : 'Submit a research instruction'}</span>
          </div>
          <div className="browser-stat-card">
            <small>ACTIVE ISOLATED SESSION</small>
            <strong>{activeSession ? `${activeSession.name} (${activeSession.status})` : 'NO ACTIVE SESSION'}</strong>
            <span>{activeSession ? `Isolated profile · ${activeSession.id.slice(0, 8)}` : 'Dedicated profile created on launch'}</span>
          </div>
          <div className="browser-stat-card">
            <small>EXECUTION STATUS &amp; REASON</small>
            <strong>{activeOrNextAction ? `${activeOrNextAction.actionType}: ${activeOrNextAction.status}` : (selectedTask?.status || 'IDLE')}</strong>
            <span>{activeOrNextAction?.reason || 'No active step'}</span>
          </div>
        </div>
      </section>

      <div className="mission-grid">
        <div className="browser-left-col">
          <section className="panel">
            <div className="panel-heading">
              <span>02 / DOMAIN ALLOWLIST ({allowlist.length})</span>
              <Lock size={13} />
            </div>
            <div className="allowlist-box">
              <form className="allowlist-form" onSubmit={handleAddDomain}>
                <input
                  value={allowDomainInput}
                  onChange={e => setAllowDomainInput(e.target.value)}
                  placeholder="Add allowed host (e.g. example.com)"
                />
                <button type="submit" className="outline-button compact-btn">
                  <Plus size={12} /> ADD
                </button>
              </form>
              <div className="allowlist-chips">
                {allowlist.length === 0 ? (
                  <small className="muted-note">No domains allowlisted (all external domains require approval).</small>
                ) : (
                  allowlist.map(item => (
                    <span key={item.domain} className="domain-chip">
                      {item.domain}
                      <button type="button" onClick={() => handleRemoveDomain(item.domain)} aria-label={`Remove ${item.domain}`}>
                        ×
                      </button>
                    </span>
                  ))
                )}
              </div>
            </div>
          </section>

          <section className="panel">
            <div className="panel-heading">
              <span>03 / SESSIONS &amp; TASK HISTORY</span>
            </div>
            <div className="plan-list">
              {sessions.slice(0, 4).map(s => (
                <div key={s.id} className="session-mini-row">
                  <div>
                    <span className={statusBadge(s.status)}>{s.status}</span>
                    <strong>{s.name}</strong>
                  </div>
                  {s.status === 'ACTIVE' && (
                    <button
                      type="button"
                      className="outline-button compact-btn danger-btn"
                      onClick={() => handleCloseSession(s.id)}
                      disabled={busy}
                    >
                      <Trash2 size={11} /> CLOSE
                    </button>
                  )}
                </div>
              ))}
              {tasks.map(t => (
                <button
                  type="button"
                  key={t.id}
                  className={`plan-list-item ${selectedTask?.id === t.id ? 'selected' : ''}`}
                  onClick={() => setSelectedTaskId(t.id)}
                >
                  <div className="plan-item-top">
                    <span className={statusBadge(t.status)}>{t.status}</span>
                    <span className="pill status-muted">
                      {t.completedActions.length}✓ / {t.failedActions.length + t.blockedActions.length}✕
                    </span>
                  </div>
                  <strong>{t.objective}</strong>
                  <small>{t.targetUrl}</small>
                </button>
              ))}
            </div>
          </section>
        </div>

        <section className="panel">
          <div className="panel-heading">
            <span>04 / LIVE BROWSER MONITOR &amp; ACTION LOGS</span>
            {selectedTask && ['PENDING', 'RUNNING', 'AWAITING_APPROVAL', 'PAUSED_CAPTCHA'].includes(selectedTask.status) && (
              <button
                type="button"
                className="outline-button compact-btn danger-btn"
                onClick={() => handleTaskControl(selectedTask.id, 'cancel')}
                disabled={busy}
              >
                <Square size={12} /> CANCEL TASK
              </button>
            )}
          </div>

          {!selectedTask ? (
            <div className="empty-state padded">Submit a research directive to watch ULTRON operate Chromium live.</div>
          ) : (
            <div className="plan-detail-body">
              {pendingApproval && (
                <div className="approval-gate-box">
                  <div className="approval-header">
                    <ShieldAlert size={18} />
                    <div>
                      <strong>PERMISSION GATE ({pendingApproval.category})</strong>
                      <p>{pendingApproval.reason}</p>
                    </div>
                  </div>
                  <pre className="json-preview">{JSON.stringify(pendingApproval.preview, null, 2)}</pre>
                  <div className="approval-controls">
                    <button
                      type="button"
                      className="outline-button compact-btn approve-btn"
                      disabled={busy}
                      onClick={() => handleApproval(selectedTask.id, pendingApproval.id, 'APPROVED')}
                    >
                      <CheckCircle2 size={13} /> APPROVE ACTION
                    </button>
                    <button
                      type="button"
                      className="outline-button compact-btn danger-btn"
                      disabled={busy}
                      onClick={() => handleApproval(selectedTask.id, pendingApproval.id, 'REJECTED')}
                    >
                      <XCircle size={13} /> BLOCK ACTION
                    </button>
                  </div>
                </div>
              )}

              {selectedTask.status === 'PAUSED_CAPTCHA' && (
                <div className="approval-gate-box">
                  <div className="approval-header">
                    <ShieldAlert size={18} />
                    <div>
                      <strong>CAPTCHA DETECTED — PAUSED FOR OPERATOR</strong>
                      <p>{selectedTask.errorMessage}</p>
                    </div>
                  </div>
                  <div className="approval-controls">
                    <button
                      type="button"
                      className="outline-button compact-btn approve-btn"
                      disabled={busy}
                      onClick={() => handleTaskControl(selectedTask.id, 'resume')}
                    >
                      <Play size={13} /> RESUME AFTER SOLVING
                    </button>
                  </div>
                </div>
              )}

              {selectedTask.latestScreenshotUrl && (
                <div className="screenshot-frame">
                  <div className="sub-heading"><Eye size={12} /> LATEST CAPTURED VIEWPORT</div>
                  <img
                    src={`${apiOrigin}${selectedTask.latestScreenshotUrl}`}
                    alt="Latest browser viewport"
                    className="browser-screenshot"
                  />
                </div>
              )}

              <div className="action-columns">
                <div>
                  <div className="sub-heading">COMPLETED ACTIONS ({selectedTask.completedActions.length})</div>
                  {selectedTask.completedActions.length === 0 ? (
                    <div className="empty-state">No completed actions yet.</div>
                  ) : (
                    selectedTask.completedActions.map(act => (
                      <div key={act.id} className="step-card">
                        <div className="step-card-head">
                          <strong>{act.stepIndex + 1}. {act.actionType}</strong>
                          <span className={statusBadge(act.status)}>{act.status}</span>
                        </div>
                        <p className="step-desc">{act.reason}</p>
                        <small className="step-meta">Target: {act.target}</small>
                        {act.result && (
                          <details className="step-details">
                            <summary>Extracted / Result Data</summary>
                            <pre className="json-preview">{JSON.stringify(act.result, null, 2)}</pre>
                          </details>
                        )}
                      </div>
                    ))
                  )}
                </div>

                <div>
                  <div className="sub-heading">FAILED &amp; BLOCKED ACTIONS ({failedAndBlocked.length})</div>
                  {failedAndBlocked.length === 0 ? (
                    <div className="empty-state">No failed or blocked actions.</div>
                  ) : (
                    failedAndBlocked.map(act => (
                      <div key={act.id} className="step-card">
                        <div className="step-card-head">
                          <strong>{act.stepIndex + 1}. {act.actionType}</strong>
                          <span className={statusBadge(act.status)}>{act.status}</span>
                        </div>
                        <p className="step-desc">{act.reason}</p>
                        <div className="step-error-box">
                          <AlertTriangle size={12} />
                          <span>{act.errorMessage || 'Blocked by policy'}</span>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {selectedTask.summary && (
                <div>
                  <div className="sub-heading">TASK SUMMARY</div>
                  <pre className="json-preview">{JSON.stringify(selectedTask.summary, null, 2)}</pre>
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
