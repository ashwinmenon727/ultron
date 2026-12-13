import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Inbox,
  Mail,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Sliders,
  UserPlus,
  XCircle
} from 'lucide-react';

function badgeClass(status) {
  if (['SENT', 'APPROVED', 'AUTO_APPROVED', 'REPLIED', 'VERIFIED_PUBLIC', 'ALLOWED'].includes(status)) {
    return 'pill status-ok';
  }
  if (['AWAITING_APPROVAL', 'QUEUED', 'PENDING', 'DRAFT', 'OPEN', 'AWAITING_REPLY'].includes(status)) {
    return 'pill status-warn';
  }
  if (['BLOCKED', 'REJECTED', 'FAILED', 'UNSUBSCRIBED', 'UNVERIFIED'].includes(status)) {
    return 'pill status-err';
  }
  return 'pill status-muted';
}

function parseJsonSafe(raw, fallback) {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

const SUBTABS = [
  { id: 'contacts', label: 'Contact Discovery', icon: Search },
  { id: 'composer', label: 'Email Composer', icon: Mail },
  { id: 'queue', label: 'Sending Queue & Rules', icon: Sliders },
  { id: 'replies', label: 'Reply Monitoring', icon: Inbox }
];

export default function CommunicationsCenter({ apiBase }) {
  const [subtab, setSubtab] = useState('contacts');
  const [overview, setOverview] = useState(null);
  const [companies, setCompanies] = useState([]);
  const [contacts, setContacts] = useState([]);
  const [threads, setThreads] = useState([]);
  const [approvals, setApprovals] = useState([]);
  const [rules, setRules] = useState([]);
  const [suppression, setSuppression] = useState([]);
  const [auditLogs, setAuditLogs] = useState([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  // Contact discovery/manual add state
  const [discoverCompanyId, setDiscoverCompanyId] = useState('');
  const [discoverUrls, setDiscoverUrls] = useState('');
  const [manualEmail, setManualEmail] = useState('');
  const [manualName, setManualName] = useState('');
  const [manualRole, setManualRole] = useState('Engineering Manager');
  const [manualSourceUrl, setManualSourceUrl] = useState('');

  // Composer state
  const [composeContactId, setComposeContactId] = useState('');
  const [composeSubject, setComposeSubject] = useState('');
  const [composeUseOllama, setComposeUseOllama] = useState(false);

  // Suppression state
  const [suppressEmail, setSuppressEmail] = useState('');
  const [suppressDomain, setSuppressDomain] = useState('');
  const [suppressReason, setSuppressReason] = useState('MANUAL');

  // Rule creation state
  const [ruleName, setRuleName] = useState('Auto-Approve Verified Cold Emails');
  const [ruleActionType, setRuleActionType] = useState('EMAIL_SEND');
  const [ruleMinScore, setRuleMinScore] = useState(85);
  const [ruleMaxPerDay, setRuleMaxPerDay] = useState(5);

  async function refreshAll() {
    try {
      const [ovR, coR, ctR, thR, avR, rlR, spR, auR] = await Promise.all([
        fetch(`${apiBase}/outreach/overview`),
        fetch(`${apiBase}/outreach/companies`),
        fetch(`${apiBase}/outreach/contacts`),
        fetch(`${apiBase}/outreach/threads`),
        fetch(`${apiBase}/outreach/approvals`),
        fetch(`${apiBase}/outreach/rules`),
        fetch(`${apiBase}/outreach/suppression`),
        fetch(`${apiBase}/outreach/audit`)
      ]);

      if (ovR.ok) setOverview(await ovR.json());
      if (coR.ok) {
        const list = (await coR.json()).companies || [];
        setCompanies(list);
        if (list.length > 0 && !discoverCompanyId) setDiscoverCompanyId(list[0].id);
      }
      if (ctR.ok) {
        const cList = (await ctR.json()).contacts || [];
        setContacts(cList);
        if (cList.length > 0 && !composeContactId) setComposeContactId(cList[0].id);
      }
      if (thR.ok) setThreads((await thR.json()).threads || []);
      if (avR.ok) {
        const all = (await avR.json()).approvals || [];
        setApprovals(all.filter(a => a.actionType === 'EMAIL_SEND'));
      }
      if (rlR.ok) setRules((await rlR.json()).rules || []);
      if (spR.ok) setSuppression((await spR.json()).entries || []);
      if (auR.ok) setAuditLogs((await auR.json()).logs || []);
    } catch {
      setError('Cannot reach ULTRON Outreach API.');
    }
  }

  useEffect(() => {
    refreshAll();
  }, [apiBase]);

  async function runContactDiscovery(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const urls = discoverUrls.split(/[\n,]/).map(s => s.trim()).filter(Boolean);
      const res = await fetch(`${apiBase}/outreach/contacts/discover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId: discoverCompanyId, urls })
      });
      const data = await res.json();
      if (!res.ok) setError(data.message || 'Contact discovery failed.');
      else {
        setNotice(`Added ${data.added?.length || 0} public contact(s); duplicates: ${data.duplicates?.length || 0}.`);
        await refreshAll();
      }
    } finally {
      setBusy(false);
    }
  }

  async function addManualContact(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${apiBase}/outreach/contacts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyId: discoverCompanyId,
          name: manualName,
          roleTitle: manualRole,
          email: manualEmail,
          sourceUrl: manualSourceUrl,
          sourceType: 'MANUAL_VERIFIED',
          verificationStatus: 'VERIFIED_PUBLIC'
        })
      });
      const data = await res.json();
      if (!res.ok) setError(data.message || 'Failed to add contact.');
      else {
        setManualEmail('');
        setManualName('');
        setNotice(`Saved verified contact ${data.contact?.email}.`);
        await refreshAll();
      }
    } finally {
      setBusy(false);
    }
  }

  async function draftColdEmail(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${apiBase}/outreach/emails/draft`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contactId: composeContactId,
          subject: composeSubject || undefined,
          useOllama: composeUseOllama
        })
      });
      const data = await res.json();
      if (!res.ok) setError(data.message || 'Draft rejected.');
      else {
        setNotice('Draft created with compliance footer & grounding verification.');
        await refreshAll();
      }
    } finally {
      setBusy(false);
    }
  }

  async function requestEmailSend(emailMessageId) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${apiBase}/outreach/emails/${emailMessageId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowFollowUp: false })
      });
      const data = await res.json();
      if (!res.ok) setError(data.message || 'Send request failed.');
      else {
        setNotice(`Email gate decision: ${data.gateResult?.decision} (${data.gateResult?.reason})`);
        setSubtab('queue');
        await refreshAll();
      }
    } finally {
      setBusy(false);
    }
  }

  async function decideEmailApproval(approvalId, decision) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${apiBase}/outreach/approvals/${approvalId}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, executeNow: true })
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message || 'Email approval decision failed.');
      } else {
        setNotice(`Approval ${decision}.`);
        await refreshAll();
      }
    } finally {
      setBusy(false);
    }
  }

  async function toggleRule(rule) {
    setBusy(true);
    try {
      await fetch(`${apiBase}/outreach/rules/${rule.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !rule.enabled })
      });
      await refreshAll();
    } finally {
      setBusy(false);
    }
  }

  async function createRule(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await fetch(`${apiBase}/outreach/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: ruleName,
          actionType: ruleActionType,
          enabled: false,
          minScore: Number(ruleMinScore),
          maxPerDay: Number(ruleMaxPerDay),
          requireApprovedCompany: true,
          requireVerifiedContact: true
        })
      });
      if (res.ok) {
        setNotice('Created rule (disabled by default until explicitly enabled).');
        await refreshAll();
      }
    } finally {
      setBusy(false);
    }
  }

  async function addSuppression(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`${apiBase}/outreach/suppression`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: suppressEmail || undefined,
          domain: suppressDomain || undefined,
          reason: suppressReason
        })
      });
      const data = await res.json();
      if (!res.ok) setError(data.message || 'Suppression failed.');
      else {
        setSuppressEmail('');
        setSuppressDomain('');
        setNotice('Added suppression entry.');
        await refreshAll();
      }
    } finally {
      setBusy(false);
    }
  }

  async function removeSuppression(id) {
    setBusy(true);
    try {
      await fetch(`${apiBase}/outreach/suppression/${id}`, { method: 'DELETE' });
      await refreshAll();
    } finally {
      setBusy(false);
    }
  }

  async function pollReplies() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${apiBase}/outreach/emails/poll-replies`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) setError(data.message || 'Polling failed (check Gmail OAuth config).');
      else {
        setNotice(`Polled replies: ${data.updates?.length || 0} new inbound message(s).`);
        await refreshAll();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <motion.div
      className="outreach-layout"
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2 }}
    >
      <section className="panel">
        <div className="panel-heading">
          <span>
            <Mail size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            PHASE 7 // COMMUNICATIONS & COLD EMAIL AUTOMATION
          </span>
          <div className="voice-head-badges">
            <span className={overview?.gmailConfigured ? 'pill status-ok' : 'pill status-warn'}>
              GMAIL OAUTH: {overview?.gmailConfigured ? 'CONFIGURED' : 'NOT CONFIGURED'}
            </span>
            <span className="pill status-muted">SUPPRESSED: {suppression.length}</span>
            <button type="button" className="text-button inline-refresh" onClick={refreshAll}>
              <RefreshCw size={11} /> REFRESH
            </button>
          </div>
        </div>

        <div className="outreach-tabs">
          {SUBTABS.map(tab => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                className={`outreach-tab ${subtab === tab.id ? 'active' : ''}`}
                onClick={() => setSubtab(tab.id)}
              >
                <Icon size={13} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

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
      </section>

      <AnimatePresence mode="wait">
        {subtab === 'contacts' && (
          <motion.section
            key="contacts"
            className="panel outreach-card-body"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
          >
            <div className="panel-heading">
              <span>PUBLIC CONTACT DISCOVERY // SOURCE PROVENANCE REQUIRED</span>
              <span className="muted-tag">{contacts.length} VERIFIED CONTACTS</span>
            </div>

            <div className="action-columns" style={{ padding: 14 }}>
              <form className="outreach-form-grid" onSubmit={runContactDiscovery} style={{ padding: 0 }}>
                <div className="sub-heading">CRAWL PUBLIC TEAM / CAREER PAGES</div>
                <label>
                  COMPANY
                  <select value={discoverCompanyId} onChange={e => setDiscoverCompanyId(e.target.value)} required>
                    {companies.map(c => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                  </select>
                </label>
                <label>
                  PUBLIC PAGE URLS
                  <textarea
                    rows={3}
                    className="config-editor"
                    placeholder="https://company.example/team"
                    value={discoverUrls}
                    onChange={e => setDiscoverUrls(e.target.value)}
                    required
                  />
                </label>
                <button type="submit" className="send-button wide-send" disabled={busy || !discoverCompanyId}>
                  <Search size={13} /> EXTRACT PUBLIC CONTACTS
                </button>
              </form>

              <form className="outreach-form-grid" onSubmit={addManualContact} style={{ padding: 0 }}>
                <div className="sub-heading">ADD VERIFIED PUBLIC CONTACT</div>
                <label>
                  EMAIL ADDRESS
                  <input type="email" value={manualEmail} onChange={e => setManualEmail(e.target.value)} required />
                </label>
                <label>
                  NAME / ROLE
                  <div className="allowlist-form">
                    <input placeholder="Contact Name" value={manualName} onChange={e => setManualName(e.target.value)} />
                    <input placeholder="Role Title" value={manualRole} onChange={e => setManualRole(e.target.value)} />
                  </div>
                </label>
                <label>
                  PROVENANCE SOURCE URL
                  <input
                    type="url"
                    placeholder="https://company.example/careers"
                    value={manualSourceUrl}
                    onChange={e => setManualSourceUrl(e.target.value)}
                    required
                  />
                </label>
                <button type="submit" className="outline-button compact-btn" disabled={busy || !discoverCompanyId}>
                  <UserPlus size={13} /> SAVE VERIFIED CONTACT
                </button>
              </form>
            </div>

            <div className="outreach-sublist">
              {contacts.map(ct => (
                <div key={ct.id} className="step-card">
                  <div className="step-card-head">
                    <div>
                      <strong>{ct.name || ct.email}</strong>
                      <span className="muted-note" style={{ marginLeft: 8 }}>{ct.email}</span>
                    </div>
                    <span className={badgeClass(ct.verificationStatus)}>{ct.verificationStatus}</span>
                  </div>
                  <div className="step-meta">
                    <span>Company: {ct.company?.name}</span>
                    <span>Role: {ct.roleTitle || 'Unspecified'}</span>
                    <span>Source: {ct.sourceType} ({ct.sourceUrl})</span>
                  </div>
                </div>
              ))}
            </div>
          </motion.section>
        )}

        {subtab === 'composer' && (
          <motion.section
            key="composer"
            className="panel outreach-card-body"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
          >
            <div className="panel-heading">
              <span>GROUNDED COLD EMAIL COMPOSER</span>
              <span className="muted-tag">AUTO-INCLUDES CAN-SPAM / UNSUBSCRIBE FOOTER</span>
            </div>

            <form className="outreach-form-grid" onSubmit={draftColdEmail}>
              <label>
                RECIPIENT CONTACT
                <select value={composeContactId} onChange={e => setComposeContactId(e.target.value)} required>
                  {contacts.map(c => (
                    <option key={c.id} value={c.id}>{c.email} — {c.company?.name}</option>
                  ))}
                </select>
              </label>
              <label>
                SUBJECT (OPTIONAL OVERRIDE)
                <input
                  placeholder="Internship / Engineering Inquiry"
                  value={composeSubject}
                  onChange={e => setComposeSubject(e.target.value)}
                />
              </label>
              <div className="outreach-check-row">
                <label className="inline-check">
                  <input type="checkbox" checked={composeUseOllama} onChange={e => setComposeUseOllama(e.target.checked)} />
                  <span>Draft with Qwen3 4B (Grounding Guard Enforced)</span>
                </label>
                <button type="submit" className="send-button wide-send" disabled={busy || !composeContactId}>
                  <Mail size={13} /> GENERATE DRAFT
                </button>
              </div>
            </form>

            <div className="outreach-sublist">
              <div className="sub-heading">RECENT DRAFTS READY FOR POLICY GATE</div>
              {threads.flatMap(t => (t.messages || []).filter(m => m.direction === 'OUTBOUND')).map(msg => {
                const missing = parseJsonSafe(msg.missingFactsJson, []);
                return (
                  <div key={msg.id} className="step-card">
                    <div className="step-card-head">
                      <div>
                        <strong>{msg.subject}</strong>
                        <div className="muted-note">To: {msg.toEmail}</div>
                      </div>
                      <div className="step-pills">
                        {missing.length > 0 && (
                          <span className="pill status-warn">MISSING FACTS: {missing.length}</span>
                        )}
                        <span className={badgeClass(msg.status)}>{msg.status}</span>
                      </div>
                    </div>
                    <pre className="json-preview">{msg.bodyText}</pre>
                    {msg.status === 'DRAFT' && (
                      <div className="step-pills">
                        <button
                          type="button"
                          className="send-button wide-send"
                          style={{ height: 30 }}
                          onClick={() => requestEmailSend(msg.id)}
                          disabled={busy}
                        >
                          <Send size={12} /> Request Send (Policy Gate)
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </motion.section>
        )}

        {subtab === 'queue' && (
          <motion.section
            key="queue"
            className="panel outreach-card-body"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
          >
            <div className="panel-heading">
              <span>SENDING QUEUE, AUTHORIZATION RULES & SUPPRESSION LIST</span>
              <span className="muted-tag">FAIL-CLOSED SAFETY</span>
            </div>

            <div className="outreach-sublist">
              <div className="sub-heading">PENDING HUMAN APPROVALS (EMAIL_SEND)</div>
              {approvals.filter(a => a.status === 'PENDING').length === 0 ? (
                <div className="muted-note">No cold emails currently awaiting operator approval.</div>
              ) : (
                approvals
                  .filter(a => a.status === 'PENDING')
                  .map(app => {
                    const preview = parseJsonSafe(app.previewJson, {});
                    return (
                      <div key={app.id} className="approval-gate-box">
                        <div className="approval-header">
                          <ShieldAlert size={16} />
                          <div>
                            <strong>APPROVAL REQUIRED: {preview.subject}</strong>
                            <p>Recipient: {preview.to} • Provenance: {preview.sourceUrl}</p>
                          </div>
                        </div>
                        <pre className="json-preview">{preview.bodyPreview}</pre>
                        <div className="approval-controls">
                          <button
                            type="button"
                            className="outline-button compact-btn approve-btn"
                            onClick={() => decideEmailApproval(app.id, 'APPROVED')}
                            disabled={busy}
                          >
                            <CheckCircle2 size={13} /> Approve & Send
                          </button>
                          <button
                            type="button"
                            className="outline-button compact-btn danger-btn"
                            onClick={() => decideEmailApproval(app.id, 'REJECTED')}
                            disabled={busy}
                          >
                            <XCircle size={13} /> Reject
                          </button>
                        </div>
                      </div>
                    );
                  })
              )}
            </div>

            <div className="action-columns" style={{ padding: 14 }}>
              <div>
                <div className="sub-heading">AUTHORIZATION RULES</div>
                <form className="outreach-form-grid" onSubmit={createRule} style={{ padding: '0 0 10px' }}>
                  <input value={ruleName} onChange={e => setRuleName(e.target.value)} required />
                  <div className="allowlist-form">
                    <select value={ruleActionType} onChange={e => setRuleActionType(e.target.value)}>
                      <option value="EMAIL_SEND">EMAIL_SEND</option>
                      <option value="JOB_SUBMIT">JOB_SUBMIT</option>
                    </select>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={ruleMinScore}
                      onChange={e => setRuleMinScore(e.target.value)}
                    />
                    <input
                      type="number"
                      min={1}
                      max={50}
                      value={ruleMaxPerDay}
                      onChange={e => setRuleMaxPerDay(e.target.value)}
                    />
                  </div>
                  <button type="submit" className="outline-button compact-btn" disabled={busy}>
                    ADD RULE
                  </button>
                </form>

                {rules.map(r => (
                  <div key={r.id} className="session-mini-row" style={{ marginBottom: 6 }}>
                    <div>
                      <span className={r.enabled ? 'pill status-ok' : 'pill status-muted'}>
                        {r.enabled ? 'ENABLED' : 'DISABLED'}
                      </span>
                      <strong>{r.name}</strong>
                      <div className="muted-note">
                        {r.actionType} • MinScore: {r.minScore} • Max/day: {r.maxPerDay}
                      </div>
                    </div>
                    <button type="button" className="outline-button compact-btn" onClick={() => toggleRule(r)}>
                      {r.enabled ? 'Disable' : 'Enable'}
                    </button>
                  </div>
                ))}
              </div>

              <div>
                <div className="sub-heading">SUPPRESSION LIST (OPT-OUT / BOUNCE)</div>
                <form className="outreach-form-grid" onSubmit={addSuppression} style={{ padding: '0 0 10px' }}>
                  <input
                    type="email"
                    placeholder="Suppress exact email (e.g. hr@example.com)"
                    value={suppressEmail}
                    onChange={e => setSuppressEmail(e.target.value)}
                  />
                  <div className="allowlist-form">
                    <input
                      placeholder="Or domain (e.g. example.com)"
                      value={suppressDomain}
                      onChange={e => setSuppressDomain(e.target.value)}
                    />
                    <select value={suppressReason} onChange={e => setSuppressReason(e.target.value)}>
                      <option value="MANUAL">MANUAL</option>
                      <option value="UNSUBSCRIBE">UNSUBSCRIBE</option>
                      <option value="BOUNCE">BOUNCE</option>
                      <option value="OPT_OUT">OPT_OUT</option>
                    </select>
                  </div>
                  <button type="submit" className="outline-button compact-btn danger-btn" disabled={busy}>
                    <Ban size={12} /> ADD SUPPRESSION
                  </button>
                </form>

                {suppression.map(s => (
                  <div key={s.id} className="session-mini-row" style={{ marginBottom: 6 }}>
                    <div>
                      <span className="pill status-err">{s.reason}</span>
                      <strong>{s.email || s.domain}</strong>
                    </div>
                    <button
                      type="button"
                      className="outline-button compact-btn"
                      onClick={() => removeSuppression(s.id)}
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </motion.section>
        )}

        {subtab === 'replies' && (
          <motion.section
            key="replies"
            className="panel outreach-card-body"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
          >
            <div className="panel-heading">
              <span>REPLY MONITORING & AUDIT LOG</span>
              <button type="button" className="outline-button compact-btn" onClick={pollReplies} disabled={busy}>
                <RefreshCw size={12} /> POLL GMAIL REPLIES
              </button>
            </div>

            <div className="outreach-sublist">
              <div className="sub-heading">EMAIL THREADS</div>
              {threads.length === 0 ? (
                <div className="empty-state">No email threads recorded yet.</div>
              ) : (
                threads.map(th => (
                  <div key={th.id} className="step-card">
                    <div className="step-card-head">
                      <div>
                        <strong>{th.subject}</strong>
                        <div className="muted-note">
                          {th.contact?.email} • {th.company?.name || 'Direct'}
                        </div>
                      </div>
                      <span className={badgeClass(th.status)}>{th.status}</span>
                    </div>
                    {(th.messages || []).map(m => (
                      <div key={m.id} className="history-item">
                        <span className="history-type">{m.direction} [{m.status}]</span>
                        <span className="history-msg">{m.bodyText.slice(0, 140)}...</span>
                      </div>
                    ))}
                  </div>
                ))
              )}

              <div className="sub-heading" style={{ marginTop: 14 }}>RECENT POLICY & OUTREACH AUDIT LOGS</div>
              <div className="history-list">
                {auditLogs.map(log => (
                  <div key={log.id} className="history-item">
                    <span className="history-type">{log.actionType} / {log.decision}</span>
                    <span className="history-msg">{log.message}</span>
                    <small>{new Date(log.createdAt).toLocaleTimeString()}</small>
                  </div>
                ))}
              </div>
            </div>
          </motion.section>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
