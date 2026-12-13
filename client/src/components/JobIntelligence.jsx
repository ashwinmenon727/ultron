import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  AlertTriangle,
  BriefcaseBusiness,
  CalendarClock,
  CheckCircle2,
  Compass,
  FileText,
  Layers,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  XCircle
} from 'lucide-react';

function badgeClass(status) {
  if (['SHORTLISTED', 'SUBMITTED', 'APPROVED', 'AUTO_APPROVED', 'ALLOWED', 'EXECUTED'].includes(status)) {
    return 'pill status-ok';
  }
  if (['AWAITING_APPROVAL', 'QUEUED', 'PENDING', 'SCORED', 'DRAFT'].includes(status)) {
    return 'pill status-warn';
  }
  if (['BLOCKED', 'REJECTED', 'FAILED'].includes(status)) {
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
  { id: 'discovery', label: 'Job Discovery', icon: Compass },
  { id: 'recommended', label: 'Recommended Jobs', icon: Sparkles },
  { id: 'applications', label: 'Application Tracker', icon: Send },
  { id: 'resumes', label: 'Resume Manager', icon: Layers },
  { id: 'letters', label: 'Cover Letter Generator', icon: FileText }
];

export default function JobIntelligence({ apiBase }) {
  const [subtab, setSubtab] = useState('discovery');
  const [overview, setOverview] = useState(null);
  const [companies, setCompanies] = useState([]);
  const [jobs, setJobs] = useState([]);
  const [resumes, setResumes] = useState([]);
  const [coverLetters, setCoverLetters] = useState([]);
  const [applications, setApplications] = useState([]);
  const [approvals, setApprovals] = useState([]);
  const [deadlines, setDeadlines] = useState([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  // Discovery state
  const [objective, setObjective] = useState('Find React and Node.js internships in Lisbon');
  const [location, setLocation] = useState('Lisbon');
  const [stackInput, setStackInput] = useState('React, Node.js, JavaScript, SQL');
  const [careerUrlInput, setCareerUrlInput] = useState('');
  const [useArbeitnow, setUseArbeitnow] = useState(false);
  const [useOllama, setUseOllama] = useState(false);

  // Resume creation state
  const [resName, setResName] = useState('');
  const [resRole, setResRole] = useState('Full-Stack Software Engineering Intern');
  const [resSkills, setResSkills] = useState('React, Node.js, JavaScript, SQL, Express');
  const [resSummary, setResSummary] = useState('');
  const [resDefault, setResDefault] = useState(false);

  // Cover letter generator state
  const [letterJobId, setLetterJobId] = useState('');
  const [letterResumeId, setLetterResumeId] = useState('');
  const [letterUseOllama, setLetterUseOllama] = useState(false);

  async function refreshAll() {
    try {
      const [ovR, coR, jbR, rsR, clR, apR, avR, dlR] = await Promise.all([
        fetch(`${apiBase}/outreach/overview`),
        fetch(`${apiBase}/outreach/companies`),
        fetch(`${apiBase}/outreach/jobs`),
        fetch(`${apiBase}/outreach/resumes`),
        fetch(`${apiBase}/outreach/cover-letters`),
        fetch(`${apiBase}/outreach/applications`),
        fetch(`${apiBase}/outreach/approvals`),
        fetch(`${apiBase}/outreach/applications/deadlines`)
      ]);

      if (ovR.ok) setOverview(await ovR.json());
      if (coR.ok) setCompanies((await coR.json()).companies || []);
      if (jbR.ok) {
        const list = (await jbR.json()).jobs || [];
        setJobs(list);
        if (list.length > 0 && !letterJobId) setLetterJobId(list[0].id);
      }
      if (rsR.ok) {
        const rList = (await rsR.json()).resumes || [];
        setResumes(rList);
        if (rList.length > 0 && !letterResumeId) setLetterResumeId(rList[0].id);
      }
      if (clR.ok) setCoverLetters((await clR.json()).coverLetters || []);
      if (apR.ok) setApplications((await apR.json()).applications || []);
      if (avR.ok) {
        const all = (await avR.json()).approvals || [];
        setApprovals(all.filter(a => a.actionType === 'JOB_SUBMIT'));
      }
      if (dlR.ok) setDeadlines((await dlR.json()).deadlines || []);
    } catch {
      setError('Cannot reach ULTRON Outreach API.');
    }
  }

  useEffect(() => {
    refreshAll();
  }, [apiBase]);

  async function runDiscovery(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const careerUrls = careerUrlInput
        .split(/[\n,]/)
        .map(s => s.trim())
        .filter(Boolean);
      const stackKeywords = stackInput
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      const portals = useArbeitnow ? ['arbeitnow'] : [];

      const res = await fetch(`${apiBase}/outreach/jobs/discover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          objective,
          location,
          roleTypes: ['INTERNSHIP', 'FULL_TIME'],
          stackKeywords,
          careerUrls,
          portals,
          useOllama
        })
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message || 'Discovery failed.');
      } else {
        setNotice(`Discovered & scored ${data.discovered?.length || 0} posting(s). Skipped: ${data.skipped?.length || 0}.`);
        setSubtab('recommended');
        await refreshAll();
      }
    } catch {
      setError('Discovery request failed.');
    } finally {
      setBusy(false);
    }
  }

  async function toggleCompanyApproval(company) {
    setBusy(true);
    try {
      await fetch(`${apiBase}/outreach/companies/${company.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approvedForAuto: !company.approvedForAuto })
      });
      await refreshAll();
    } finally {
      setBusy(false);
    }
  }

  async function generateLetterForJob(jobPostingId, resumeVersionId = null, ollamaFlag = false) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${apiBase}/outreach/cover-letters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobPostingId, resumeVersionId: resumeVersionId || undefined, useOllama: ollamaFlag })
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message || 'Cover letter generation failed.');
      } else {
        setNotice('Generated grounded cover letter. Inspect missing fact warnings before submitting.');
        setSubtab('letters');
        await refreshAll();
      }
    } catch {
      setError('Cover letter generation request failed.');
    } finally {
      setBusy(false);
    }
  }

  async function prepareApplication(job) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const latestLetter = job.coverLetters?.[0]?.id;
      const res = await fetch(`${apiBase}/outreach/applications`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobPostingId: job.id,
          resumeVersionId: job.recommendedResumeId || resumes[0]?.id,
          coverLetterId: latestLetter || undefined,
          prefillViaPlaywright: true,
          headless: true,
          submitImmediately: true
        })
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message || 'Application preparation failed.');
      } else {
        setNotice(`Application gate status: ${data.gateResult?.decision || 'PREPARED'} (${data.gateResult?.reason || ''})`);
        setSubtab('applications');
        await refreshAll();
      }
    } catch {
      setError('Application request failed.');
    } finally {
      setBusy(false);
    }
  }

  async function decideApproval(approvalId, decision) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${apiBase}/outreach/approvals/${approvalId}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, executeNow: true, headless: true })
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message || 'Approval decision failed.');
      } else {
        setNotice(`Approval ${decision}: ${data.executionResult ? 'Submission executed cleanly.' : 'Recorded.'}`);
        await refreshAll();
      }
    } catch {
      setError('Approval request failed.');
    } finally {
      setBusy(false);
    }
  }

  async function createResume(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${apiBase}/outreach/resumes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: resName,
          targetRole: resRole,
          skills: resSkills.split(',').map(s => s.trim()).filter(Boolean),
          summary: resSummary,
          isDefault: resDefault
        })
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message || 'Failed to save resume version.');
      } else {
        setResName('');
        setResSummary('');
        setNotice('Saved resume version.');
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
            <BriefcaseBusiness size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            PHASE 7 // JOB INTELLIGENCE & APPLICATION AUTOMATION
          </span>
          <div className="voice-head-badges">
            <span className="pill status-muted">QUEUE: {overview?.queues?.mode || '...'}</span>
            <span className="pill status-warn">PENDING APPROVALS: {overview?.counts?.pendingApprovals ?? 0}</span>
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
        {subtab === 'discovery' && (
          <motion.section
            key="discovery"
            className="panel outreach-card-body"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
          >
            <div className="panel-heading">
              <span>JOB DISCOVERY PIPELINE // ROBOTS.TXT ENFORCED</span>
              <span className="muted-tag">{companies.length} TRACKED COMPANIES</span>
            </div>

            <form className="outreach-form-grid" onSubmit={runDiscovery}>
              <label>
                OBJECTIVE
                <input value={objective} onChange={e => setObjective(e.target.value)} required />
              </label>
              <label>
                TARGET LOCATION
                <input value={location} onChange={e => setLocation(e.target.value)} />
              </label>
              <label>
                STACK KEYWORDS (COMMA SEPARATED)
                <input value={stackInput} onChange={e => setStackInput(e.target.value)} />
              </label>
              <label>
                CAREER PAGE URLS (ONE PER LINE OR COMMA SEPARATED)
                <textarea
                  rows={3}
                  className="config-editor"
                  placeholder="https://example.com/careers/intern-role"
                  value={careerUrlInput}
                  onChange={e => setCareerUrlInput(e.target.value)}
                />
              </label>

              <div className="outreach-check-row">
                <label className="inline-check">
                  <input type="checkbox" checked={useArbeitnow} onChange={e => setUseArbeitnow(e.target.checked)} />
                  <span>Query Arbeitnow Public API</span>
                </label>
                <label className="inline-check">
                  <input type="checkbox" checked={useOllama} onChange={e => setUseOllama(e.target.checked)} />
                  <span>Use Qwen3 4B Requirement Extraction</span>
                </label>
                <button type="submit" className="send-button wide-send" disabled={busy}>
                  <Compass size={13} /> {busy ? 'DISCOVERING...' : 'RUN DISCOVERY & SCORE'}
                </button>
              </div>
            </form>

            <div className="outreach-sublist">
              <div className="sub-heading">DISCOVERED & TRACKED COMPANIES</div>
              {companies.length === 0 ? (
                <div className="empty-state">No companies discovered yet.</div>
              ) : (
                <div className="outreach-grid-cards">
                  {companies.map(c => (
                    <div key={c.id} className="step-card">
                      <div className="step-card-head">
                        <strong>{c.name}</strong>
                        <span className={c.approvedForAuto ? 'pill status-ok' : 'pill status-muted'}>
                          {c.approvedForAuto ? 'AUTO-APPROVED COMPANY' : 'MANUAL APPROVAL'}
                        </span>
                      </div>
                      <small className="muted-note">
                        {c.domain || c.careerUrl || 'No URL'} • {c.location || 'Location unspecified'}
                      </small>
                      <div className="step-pills">
                        <span className="pill status-muted">JOBS: {c._count?.jobPostings ?? 0}</span>
                        <span className="pill status-muted">CONTACTS: {c._count?.contacts ?? 0}</span>
                        <button
                          type="button"
                          className="outline-button compact-btn"
                          onClick={() => toggleCompanyApproval(c)}
                          disabled={busy}
                        >
                          <ShieldCheck size={12} /> {c.approvedForAuto ? 'Revoke Auto-Approve' : 'Approve Company'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </motion.section>
        )}

        {subtab === 'recommended' && (
          <motion.section
            key="recommended"
            className="panel outreach-card-body"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
          >
            <div className="panel-heading">
              <span>RECOMMENDED JOBS // COMPATIBILITY RANKING (0-100)</span>
              <span className="muted-tag">{jobs.length} POSTINGS</span>
            </div>

            <div className="outreach-sublist">
              {jobs.length === 0 ? (
                <div className="empty-state">No job postings found yet. Run Job Discovery or seed sample data.</div>
              ) : (
                jobs.map(job => {
                  const breakdown = parseJsonSafe(job.scoreBreakdownJson, {});
                  const score = job.compatibilityScore ?? 0;
                  return (
                    <div key={job.id} className="step-card">
                      <div className="step-card-head">
                        <div>
                          <strong style={{ fontSize: 14 }}>{job.title}</strong>
                          <div className="muted-note">
                            {job.company?.name} • {job.location || 'Unspecified'} • {job.roleType}
                          </div>
                        </div>
                        <div className="step-pills">
                          <span className={score >= 70 ? 'pill status-ok' : 'pill status-warn'}>
                            MATCH: {score}/100
                          </span>
                          <span className={badgeClass(job.status)}>{job.status}</span>
                        </div>
                      </div>

                      <div className="score-bar-wrap">
                        <div className="score-bar-fill" style={{ width: `${Math.min(100, Math.max(0, score))}%` }} />
                      </div>

                      <div className="step-meta">
                        <span>Skills: {breakdown.skillsScore ?? '-'}/45</span>
                        <span>Role: {breakdown.roleScore ?? '-'}/20</span>
                        <span>Location: {breakdown.locationScore ?? '-'}/20</span>
                        <span>Projects: {breakdown.projectScore ?? '-'}/15</span>
                      </div>

                      <div className="step-pills">
                        {(breakdown.matchedSkills || []).map(s => (
                          <span key={s} className="pill status-ok">+{s}</span>
                        ))}
                        {(breakdown.missingSkills || []).map(s => (
                          <span key={s} className="pill status-err">MISSING: {s}</span>
                        ))}
                      </div>

                      <div className="step-pills" style={{ marginTop: 4 }}>
                        <button
                          type="button"
                          className="outline-button compact-btn"
                          onClick={() => generateLetterForJob(job.id, job.recommendedResumeId, false)}
                          disabled={busy}
                        >
                          <FileText size={12} /> Generate Cover Letter
                        </button>
                        <button
                          type="button"
                          className="send-button wide-send"
                          style={{ height: 30 }}
                          onClick={() => prepareApplication(job)}
                          disabled={busy}
                        >
                          <Send size={12} /> Prepare & Queue Application
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </motion.section>
        )}

        {subtab === 'applications' && (
          <motion.section
            key="applications"
            className="panel outreach-card-body"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
          >
            <div className="panel-heading">
              <span>APPLICATION TRACKER & APPROVAL GATE</span>
              <span className="muted-tag">{applications.length} APPLICATIONS</span>
            </div>

            {approvals.filter(a => a.status === 'PENDING').length > 0 && (
              <div className="outreach-sublist">
                <div className="sub-heading">PENDING HUMAN APPROVALS (JOB_SUBMIT)</div>
                {approvals
                  .filter(a => a.status === 'PENDING')
                  .map(app => {
                    const preview = parseJsonSafe(app.previewJson, {});
                    return (
                      <div key={app.id} className="approval-gate-box">
                        <div className="approval-header">
                          <AlertTriangle size={16} />
                          <div>
                            <strong>APPROVAL REQUIRED: {preview.jobTitle || app.application?.jobPosting?.title}</strong>
                            <p>
                              Company: {preview.company || app.application?.jobPosting?.company?.name} •{' '}
                              Target URL: {preview.url}
                            </p>
                          </div>
                        </div>
                        <div className="approval-controls">
                          <button
                            type="button"
                            className="outline-button compact-btn approve-btn"
                            onClick={() => decideApproval(app.id, 'APPROVED')}
                            disabled={busy}
                          >
                            <CheckCircle2 size={13} /> Approve & Submit Now
                          </button>
                          <button
                            type="button"
                            className="outline-button compact-btn danger-btn"
                            onClick={() => decideApproval(app.id, 'REJECTED')}
                            disabled={busy}
                          >
                            <XCircle size={13} /> Reject
                          </button>
                        </div>
                      </div>
                    );
                  })}
              </div>
            )}

            <div className="outreach-sublist">
              <div className="sub-heading">ALL APPLICATIONS</div>
              {applications.length === 0 ? (
                <div className="empty-state">No applications prepared yet.</div>
              ) : (
                applications.map(a => {
                  const proof = parseJsonSafe(a.submissionProofJson, null);
                  return (
                    <div key={a.id} className="step-card">
                      <div className="step-card-head">
                        <div>
                          <strong>{a.jobPosting?.title}</strong>
                          <div className="muted-note">
                            {a.jobPosting?.company?.name} • Resume: {a.resumeVersion?.name || 'Default Profile'}
                          </div>
                        </div>
                        <span className={badgeClass(a.status)}>{a.status}</span>
                      </div>
                      {a.errorMessage && (
                        <div className="step-error-box">
                          <AlertTriangle size={12} /> <span>{a.errorMessage}</span>
                        </div>
                      )}
                      <div className="step-meta">
                        {a.submittedAt && <span>Submitted: {new Date(a.submittedAt).toLocaleString()}</span>}
                        {a.followUpDate && (
                          <span>
                            <CalendarClock size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                            Follow-up: {new Date(a.followUpDate).toLocaleDateString()}
                          </span>
                        )}
                      </div>
                      {proof && (
                        <div className="muted-note">
                          Proof URL: {proof.finalUrl || proof.url}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {deadlines.length > 0 && (
              <div className="outreach-sublist">
                <div className="sub-heading">UPCOMING DEADLINES & FOLLOW-UPS</div>
                {deadlines.map(d => (
                  <div key={d.id} className="history-item">
                    <span className="history-type">{d.followUpDue ? 'FOLLOW-UP DUE' : 'SCHEDULED'}</span>
                    <span className="history-msg">{d.jobTitle} @ {d.company}</span>
                    <small>{d.followUpDate ? new Date(d.followUpDate).toLocaleDateString() : 'N/A'}</small>
                  </div>
                ))}
              </div>
            )}
          </motion.section>
        )}

        {subtab === 'resumes' && (
          <motion.section
            key="resumes"
            className="panel outreach-card-body"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
          >
            <div className="panel-heading">
              <span>RESUME VERSION MANAGER</span>
              <span className="muted-tag">{resumes.length} VERSIONS</span>
            </div>

            <form className="outreach-form-grid" onSubmit={createResume}>
              <label>
                RESUME VERSION NAME
                <input
                  placeholder="e.g. Full-Stack Lisbon Intern CV v2"
                  value={resName}
                  onChange={e => setResName(e.target.value)}
                  required
                />
              </label>
              <label>
                TARGET ROLE
                <input value={resRole} onChange={e => setResRole(e.target.value)} required />
              </label>
              <label>
                VERIFIED SKILLS (COMMA SEPARATED)
                <input value={resSkills} onChange={e => setResSkills(e.target.value)} />
              </label>
              <label>
                TRUTHFUL SUMMARY
                <textarea
                  rows={3}
                  className="config-editor"
                  placeholder="Summary grounded strictly in your real experience..."
                  value={resSummary}
                  onChange={e => setResSummary(e.target.value)}
                  required
                />
              </label>
              <div className="outreach-check-row">
                <label className="inline-check">
                  <input type="checkbox" checked={resDefault} onChange={e => setResDefault(e.target.checked)} />
                  <span>Set as Default Resume</span>
                </label>
                <button type="submit" className="send-button wide-send" disabled={busy}>
                  SAVE RESUME VERSION
                </button>
              </div>
            </form>

            <div className="outreach-sublist">
              {resumes.map(r => {
                const skills = parseJsonSafe(r.skillsJson, []);
                return (
                  <div key={r.id} className="step-card">
                    <div className="step-card-head">
                      <strong>{r.name}</strong>
                      {r.isDefault && <span className="pill status-ok">DEFAULT</span>}
                    </div>
                    <div className="muted-note">{r.targetRole}</div>
                    <p className="step-desc">{r.summary}</p>
                    <div className="step-pills">
                      {skills.map(s => (
                        <span key={s} className="pill status-muted">{s}</span>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </motion.section>
        )}

        {subtab === 'letters' && (
          <motion.section
            key="letters"
            className="panel outreach-card-body"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
          >
            <div className="panel-heading">
              <span>GROUNDED COVER LETTER GENERATOR // ZERO FABRICATION</span>
              <span className="muted-tag">{coverLetters.length} LETTERS</span>
            </div>

            <div className="outreach-form-grid">
              <label>
                TARGET JOB POSTING
                <select value={letterJobId} onChange={e => setLetterJobId(e.target.value)}>
                  {jobs.map(j => (
                    <option key={j.id} value={j.id}>{j.title} — {j.company?.name}</option>
                  ))}
                </select>
              </label>
              <label>
                RESUME VERSION
                <select value={letterResumeId} onChange={e => setLetterResumeId(e.target.value)}>
                  <option value="">Use Default / Stored Profile</option>
                  {resumes.map(r => (
                    <option key={r.id} value={r.id}>{r.name}</option>
                  ))}
                </select>
              </label>
              <div className="outreach-check-row">
                <label className="inline-check">
                  <input type="checkbox" checked={letterUseOllama} onChange={e => setLetterUseOllama(e.target.checked)} />
                  <span>Generate with Qwen3 4B (verified by Grounding Guard)</span>
                </label>
                <button
                  type="button"
                  className="send-button wide-send"
                  disabled={busy || !letterJobId}
                  onClick={() => generateLetterForJob(letterJobId, letterResumeId, letterUseOllama)}
                >
                  <FileText size={13} /> GENERATE COVER LETTER
                </button>
              </div>
            </div>

            <div className="outreach-sublist">
              {coverLetters.map(cl => {
                const missing = parseJsonSafe(cl.missingFactsJson, []);
                const facts = parseJsonSafe(cl.groundedFactsJson, {});
                return (
                  <div key={cl.id} className="step-card">
                    <div className="step-card-head">
                      <strong>{cl.jobPosting?.title} @ {cl.jobPosting?.company?.name}</strong>
                      <span className={missing.length > 0 ? 'pill status-warn' : 'pill status-ok'}>
                        {missing.length > 0 ? `MISSING FACTS: ${missing.length}` : 'FULLY GROUNDED'}
                      </span>
                    </div>
                    {missing.length > 0 && (
                      <div className="step-pills">
                        {missing.map(m => (
                          <span key={m} className="pill status-warn">FLAGGED MISSING: {m}</span>
                        ))}
                      </div>
                    )}
                    <pre className="json-preview">{cl.content}</pre>
                    <details className="step-details">
                      <summary>Grounded Profile Provenance ({(facts.verifiedSkills || []).length} skills)</summary>
                      <pre className="json-preview">{JSON.stringify(facts, null, 2)}</pre>
                    </details>
                  </div>
                );
              })}
            </div>
          </motion.section>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
