import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { BrainCircuit, Download, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';

const PROFILE_KEYS = [
  'profile',
  'skills',
  'education',
  'internships',
  'projects',
  'career_goals',
  'job_preferences'
];

export default function MemoryCore({ apiBase }) {
  const [profile, setProfile] = useState({});
  const [selectedCategory, setSelectedCategory] = useState('profile');
  const [categoryJson, setCategoryJson] = useState('{}');
  const [memories, setMemories] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [newMemContent, setNewMemContent] = useState('');
  const [newMemCategory, setNewMemCategory] = useState('preference');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function refreshAll(q = searchQuery) {
    try {
      const [profRes, memRes, sessRes] = await Promise.all([
        fetch(`${apiBase}/memory/profile`),
        fetch(`${apiBase}/memory/memories${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''}`),
        fetch(`${apiBase}/memory/sessions`)
      ]);

      if (profRes.ok) {
        const data = await profRes.json();
        const profObj = data.profile || {};
        setProfile(profObj);
        const current = profObj[selectedCategory]?.data ?? (selectedCategory === 'skills' ? [] : {});
        setCategoryJson(JSON.stringify(current, null, 2));
      }
      if (memRes.ok) setMemories((await memRes.json()).memories || []);
      if (sessRes.ok) setSessions((await sessRes.json()).sessions || []);
    } catch {
      setError('Cannot reach ULTRON Personal Memory API.');
    }
  }

  useEffect(() => {
    refreshAll('');
  }, [apiBase]);

  function selectCategory(cat) {
    setSelectedCategory(cat);
    const val = profile[cat]?.data ?? (['skills', 'education', 'internships', 'projects'].includes(cat) ? [] : {});
    setCategoryJson(JSON.stringify(val, null, 2));
    setError('');
    setNotice('');
  }

  async function saveCategory(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const parsed = JSON.parse(categoryJson);
      const res = await fetch(`${apiBase}/memory/profile/${selectedCategory}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: parsed })
      });
      const data = await res.json();
      if (!res.ok) setError(data.error || 'Failed to save profile section.');
      else {
        setNotice(`Saved profile section "${selectedCategory}" to local SQLite memory.`);
        await refreshAll();
      }
    } catch (err) {
      setError(`Invalid JSON for "${selectedCategory}": ${err.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function addMemory(e) {
    e.preventDefault();
    if (!newMemContent.trim()) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`${apiBase}/memory/memories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: newMemContent.trim(),
          category: newMemCategory,
          importance: 4
        })
      });
      const data = await res.json();
      if (!res.ok) setError(data.error || 'Failed to add memory.');
      else {
        setNewMemContent('');
        setNotice('Long-term memory stored in SQLite.');
        await refreshAll();
      }
    } finally {
      setBusy(false);
    }
  }

  async function deleteMemory(id) {
    setBusy(true);
    try {
      await fetch(`${apiBase}/memory/memories/${id}`, { method: 'DELETE' });
      await refreshAll();
    } finally {
      setBusy(false);
    }
  }

  async function deleteSession(id) {
    setBusy(true);
    try {
      await fetch(`${apiBase}/memory/sessions/${id}`, { method: 'DELETE' });
      await refreshAll();
    } finally {
      setBusy(false);
    }
  }

  async function downloadBackup() {
    const res = await fetch(`${apiBase}/memory/backup`);
    if (!res.ok) return;
    const backup = await res.json();
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ultron-memory-backup-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <motion.div
      className="outreach-layout"
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2 }}
    >
      <section className="panel outreach-card-body">
        <div className="panel-heading">
          <span>
            <BrainCircuit size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            PERSONAL MEMORY CORE // PERSISTENT SQLITE KNOWLEDGE STORE
          </span>
          <div className="voice-head-badges">
            <span className="pill status-ok">MEMORIES: {memories.length}</span>
            <span className="pill status-muted">SESSIONS: {sessions.length}</span>
            <button type="button" className="outline-button compact-btn" onClick={downloadBackup}>
              <Download size={11} /> EXPORT BACKUP
            </button>
            <button type="button" className="text-button inline-refresh" onClick={() => refreshAll()}>
              <RefreshCw size={11} /> REFRESH
            </button>
          </div>
        </div>

        {error && <div className="mission-error">{error}</div>}
        {notice && <div className="forge-notice">{notice}</div>}

        <div className="outreach-tabs">
          {PROFILE_KEYS.map(cat => (
            <button
              key={cat}
              type="button"
              className={`outreach-tab ${selectedCategory === cat ? 'active' : ''}`}
              onClick={() => selectCategory(cat)}
            >
              {cat.toUpperCase()}
            </button>
          ))}
        </div>

        <form className="outreach-form-grid" onSubmit={saveCategory}>
          <label>
            PROFILE CATEGORY JSON ({selectedCategory.toUpperCase()})
            <textarea
              rows={7}
              className="config-editor"
              value={categoryJson}
              onChange={e => setCategoryJson(e.target.value)}
            />
          </label>
          <div className="outreach-check-row">
            <span className="muted-note">
              Last updated: {profile[selectedCategory]?.updatedAt ? new Date(profile[selectedCategory].updatedAt).toLocaleString() : 'Not set yet'}
            </span>
            <button type="submit" className="send-button wide-send" disabled={busy}>
              SAVE PROFILE SECTION
            </button>
          </div>
        </form>
      </section>

      <div className="action-columns">
        <section className="panel outreach-card-body">
          <div className="panel-heading">
            <span>LONG-TERM MEMORIES</span>
            <span className="muted-tag">PERSISTS ACROSS RESTARTS</span>
          </div>

          <form className="outreach-form-grid" onSubmit={addMemory}>
            <div className="allowlist-form">
              <input
                placeholder="Search memories..."
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
              />
              <button type="button" className="outline-button compact-btn" onClick={() => refreshAll(searchQuery)}>
                <Search size={12} /> SEARCH
              </button>
            </div>
            <textarea
              rows={2}
              className="config-editor"
              placeholder="Store a fact, skill, project note, or preference..."
              value={newMemContent}
              onChange={e => setNewMemContent(e.target.value)}
            />
            <div className="allowlist-form">
              <select value={newMemCategory} onChange={e => setNewMemCategory(e.target.value)}>
                <option value="preference">preference</option>
                <option value="fact">fact</option>
                <option value="goal">goal</option>
                <option value="skill">skill</option>
                <option value="project">project</option>
                <option value="general">general</option>
              </select>
              <button type="submit" className="send-button wide-send" disabled={busy || !newMemContent.trim()}>
                <Plus size={12} /> REMEMBER
              </button>
            </div>
          </form>

          <div className="outreach-sublist">
            {memories.length === 0 ? (
              <div className="muted-note">No long-term memories stored yet.</div>
            ) : (
              memories.map(m => (
                <div key={m.id} className="step-card">
                  <div className="step-card-head">
                    <span className="pill status-muted">{m.category.toUpperCase()}</span>
                    <button type="button" className="outline-button compact-btn danger-btn" onClick={() => deleteMemory(m.id)}>
                      <Trash2 size={11} />
                    </button>
                  </div>
                  <p className="step-desc">{m.content}</p>
                </div>
              ))
            )}
          </div>
        </section>

        <section className="panel outreach-card-body">
          <div className="panel-heading">
            <span>CONVERSATION SESSIONS</span>
            <span className="muted-tag">{sessions.length} SESSIONS</span>
          </div>
          <div className="outreach-sublist" style={{ paddingTop: 12 }}>
            {sessions.length === 0 ? (
              <div className="muted-note">No conversation sessions stored yet.</div>
            ) : (
              sessions.map(s => (
                <div key={s.id} className="session-mini-row">
                  <div>
                    <strong>{s.title || s.id}</strong>
                    <div className="muted-note">
                      ID: {s.id} • Messages: {s.messageCount ?? '-'}
                    </div>
                  </div>
                  <button type="button" className="outline-button compact-btn danger-btn" onClick={() => deleteSession(s.id)}>
                    <Trash2 size={11} />
                  </button>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </motion.div>
  );
}
