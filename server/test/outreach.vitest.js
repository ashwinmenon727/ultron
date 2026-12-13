import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createPrismaClient } from '../src/planning/prisma.js';
import { SqliteMemoryStore } from '../src/memory/sqliteStore.js';
import { OutreachPolicyGate } from '../src/outreach/policyGate.js';
import { OutreachQueueTopology } from '../src/outreach/queues.js';
import { JobAgent } from '../src/outreach/jobAgent.js';
import { EmailAgent } from '../src/outreach/emailAgent.js';
import { extractPublicContactsFromHtml } from '../src/outreach/grounding.js';
import { createApp } from '../src/app.js';

const SERVER_ROOT = path.resolve(import.meta.dirname, '..');

function setupTempEnv() {
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'ultron-phase7-vitest-'));
  const plannerDbPath = path.join(dir, 'planner.db');
  const memoryDbPath = path.join(dir, 'memory.db');
  const databaseUrl = `file:${plannerDbPath}`;

  execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    shell: true,
    stdio: 'pipe'
  });

  return { dir, databaseUrl, memoryDbPath };
}

async function seedCandidateMemory(memoryStore) {
  await memoryStore.setProfileCategory('profile', {
    name: 'Ashwin Menon',
    email: 'ashwin.verified@example.org',
    location: 'Lisbon, Portugal'
  });
  await memoryStore.setProfileCategory('skills', ['React', 'Node.js', 'JavaScript', 'SQL']);
  await memoryStore.setProfileCategory('projects', [
    { name: 'ULTRON OS', stack: ['React', 'Node.js', 'SQLite'], summary: 'Local autonomous AI agent.' }
  ]);
  await memoryStore.setProfileCategory('education', [
    { degree: 'B.Tech Computer Science', school: 'NIT', status: 'Student' }
  ]);
  await memoryStore.setProfileCategory('job_preferences', {
    locations: ['Lisbon', 'Remote'],
    roleTypes: ['INTERNSHIP']
  });
}

describe('Phase 7 Job Application & Cold Email Automation', () => {
  let ctx;
  let prisma;
  let memoryStore;
  let policyGate;
  let queueTopology;
  let mockWebsite;

  beforeEach(async () => {
    ctx = setupTempEnv();
    prisma = createPrismaClient(ctx.databaseUrl);
    memoryStore = new SqliteMemoryStore({ dbPath: ctx.memoryDbPath });
    await memoryStore.init();
    policyGate = new OutreachPolicyGate({
      prisma,
      maxDailyApplications: 2,
      maxDailyEmails: 2
    });
    queueTopology = new OutreachQueueTopology({ disableRedis: true });
    await queueTopology.init();

    const srv = http.createServer((req, res) => {
      const p = req.url.split('?')[0];
      if (p === '/robots.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('User-agent: *\nDisallow: /private/\nAllow: /\n');
        return;
      }
      if (p === '/careers/react-intern') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<!doctype html><html><head><title>Tagus Labs - React & Node.js Internship</title></head>
          <body>
            <h1>React & Node.js Internship (Lisbon)</h1>
            <p>Build React and Node.js dashboards with JavaScript and SQL in Lisbon.</p>
            <p>Contact hiring team at talent@taguslabs.example or noreply@taguslabs.example.</p>
          </body></html>`);
        return;
      }
      if (p === '/private/secret-role') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><h1>Secret Role</h1></body></html>');
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise(resolve => {
      srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address();
        mockWebsite = {
          baseUrl: `http://127.0.0.1:${port}`,
          close: () => new Promise(r => srv.close(r))
        };
        resolve();
      });
    });
  });

  afterEach(async () => {
    await mockWebsite?.close();
    await queueTopology?.close();
    await prisma?.$disconnect();
    await memoryStore?.close();
    fsSync.rmSync(ctx.dir, { recursive: true, force: true });
  });

  it('discovers jobs respecting robots.txt, scores against stored profile & resumes (0-100)', async () => {
    await seedCandidateMemory(memoryStore);
    const resumeA = await prisma.resumeVersion.create({
      data: {
        name: 'Frontend Focus',
        targetRole: 'Frontend Intern',
        skillsJson: JSON.stringify(['React']),
        summary: 'React UI engineer'
      }
    });
    const resumeB = await prisma.resumeVersion.create({
      data: {
        name: 'Full-Stack Lisbon CV',
        targetRole: 'Full-Stack Intern',
        skillsJson: JSON.stringify(['React', 'Node.js', 'JavaScript', 'SQL', 'Express']),
        summary: 'Built ULTRON full-stack dashboards',
        isDefault: true
      }
    });

    const jobAgent = new JobAgent({ prisma, memoryStore, policyGate });
    const discovery = await jobAgent.discoverJobs({
      objective: 'Find React and Node.js internships in Lisbon',
      location: 'Lisbon',
      stackKeywords: ['React', 'Node.js'],
      careerUrls: [`${mockWebsite.baseUrl}/careers/react-intern`, `${mockWebsite.baseUrl}/private/secret-role`]
    });

    expect(discovery.discovered.length).toBe(1);
    expect(discovery.skipped.length).toBe(1);
    expect(discovery.skipped[0].reason).toContain('robots.txt');

    const scored = await jobAgent.scoreJobPosting(discovery.discovered[0].id, {
      preferredLocations: ['Lisbon'],
      preferredRoleTypes: ['INTERNSHIP']
    });

    expect(scored.compatibilityScore).toBeGreaterThanOrEqual(85);
    expect(scored.recommendedResumeId).toBe(resumeB.id);
    expect(scored.recommendedResumeId).not.toBe(resumeA.id);
    expect(scored.status).toBe('SHORTLISTED');
  });

  it('enforces strict grounding (rejects fabricated skills & emails) and flags missing profile facts', async () => {
    // Partially empty profile -> must flag missing facts rather than inventing them
    await memoryStore.setProfileCategory('profile', { name: 'Ashwin Menon' });
    await memoryStore.setProfileCategory('skills', ['React']);

    const jobAgent = new JobAgent({
      prisma,
      memoryStore,
      policyGate,
      chatFn: async () => ({
        reply: 'I have 5 years of production Rust and Kubernetes experience. Contact me at fake.person@invented.com.'
      })
    });

    const company = await prisma.company.create({ data: { name: 'Lisbon Web Co', domain: 'lisbonweb.example' } });
    const job = await prisma.jobPosting.create({
      data: {
        companyId: company.id,
        title: 'React Intern',
        url: `${mockWebsite.baseUrl}/careers/react-intern`,
        location: 'Lisbon',
        roleType: 'INTERNSHIP',
        source: 'test',
        description: 'React internship',
        requirementsJson: JSON.stringify({ requiredSkills: ['React'], roleType: 'INTERNSHIP', location: 'Lisbon' })
      }
    });

    // Ungrounded LLM output with Rust, Kubernetes, and fake email must be rejected (422)
    await expect(
      jobAgent.generateCoverLetter({ jobPostingId: job.id, useOllama: true })
    ).rejects.toMatchObject({ statusCode: 422, code: 'GROUNDING_VIOLATION' });

    // Deterministic grounded letter succeeds and explicitly flags missing email/experience/education
    const groundedLetter = await jobAgent.generateCoverLetter({ jobPostingId: job.id, useOllama: false });
    const missing = JSON.parse(groundedLetter.missingFactsJson);
    expect(missing.some(m => m.includes('email'))).toBe(true);
    expect(missing.some(m => m.includes('education'))).toBe(true);
  });

  it('extracts public contacts skipping noreply traps, blocks duplicate contacts and duplicate submissions', async () => {
    await seedCandidateMemory(memoryStore);
    const extracted = extractPublicContactsFromHtml(
      'Reach talent@taguslabs.example or noreply@taguslabs.example',
      `${mockWebsite.baseUrl}/careers/react-intern`
    );
    expect(extracted.map(e => e.email)).toEqual(['talent@taguslabs.example']);

    const company = await prisma.company.create({ data: { name: 'Tagus Labs', domain: 'taguslabs.example' } });
    const gmailClient = {
      senderEmail: 'ashwin.verified@example.org',
      isConfigured: () => true,
      sendMessage: async () => ({ gmailMessageId: 'gm-1', gmailThreadId: 'gt-1', fromEmail: 'ashwin.verified@example.org' }),
      getThread: async () => ({ messages: [] })
    };
    const emailAgent = new EmailAgent({ prisma, memoryStore, policyGate, gmailClient, queueTopology });

    const contactRes = await emailAgent.discoverPublicContacts({
      companyId: company.id,
      urls: [`${mockWebsite.baseUrl}/careers/react-intern`]
    });
    expect(contactRes.added.length).toBe(1);

    // Duplicate contact rejected with 409
    await expect(
      emailAgent.createContact({
        companyId: company.id,
        email: 'talent@taguslabs.example',
        sourceUrl: `${mockWebsite.baseUrl}/careers/react-intern`,
        sourceType: 'MANUAL_VERIFIED',
        verificationStatus: 'VERIFIED_PUBLIC'
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'DUPLICATE_CONTACT' });

    // Duplicate job submission check
    const jobAgent = new JobAgent({ prisma, memoryStore, policyGate });
    const job = await prisma.jobPosting.create({
      data: {
        companyId: company.id,
        title: 'React Intern',
        url: `${mockWebsite.baseUrl}/careers/react-intern`,
        location: 'Lisbon',
        roleType: 'INTERNSHIP',
        source: 'test',
        description: 'React & Node.js internship',
        requirementsJson: JSON.stringify({ requiredSkills: ['React'], roleType: 'INTERNSHIP', location: 'Lisbon' }),
        compatibilityScore: 90
      }
    });

    const first = await jobAgent.prepareAndQueueApplication({ jobPostingId: job.id, prefillViaPlaywright: false });
    expect(first.gateResult.decision).toBe('PENDING_APPROVAL');
    const approval = await policyGate.decideApproval(first.gateResult.approval.id, { decision: 'APPROVED' });
    expect(approval.status).toBe('APPROVED');
    await jobAgent.executeApprovedSubmission(first.application.id);

    const second = await jobAgent.prepareAndQueueApplication({ jobPostingId: job.id, prefillViaPlaywright: false });
    expect(second.gateResult.decision).toBe('BLOCKED');
    expect(second.gateResult.reason).toContain('Duplicate blocked');
  });

  it('enforces suppression list (email, domain, unsubscribe reply) and daily rate limits', async () => {
    await seedCandidateMemory(memoryStore);
    const company = await prisma.company.create({ data: { name: 'Fintech Lisbon', domain: 'fintech.example' } });
    const c1 = await prisma.contact.create({
      data: {
        companyId: company.id,
        email: 'alice@fintech.example',
        normalizedEmail: 'alice@fintech.example',
        domain: 'fintech.example',
        sourceUrl: 'https://fintech.example/team',
        sourceType: 'TEAM_PAGE',
        verificationStatus: 'VERIFIED_PUBLIC'
      }
    });
    const c2 = await prisma.contact.create({
      data: {
        companyId: company.id,
        email: 'bob@fintech.example',
        normalizedEmail: 'bob@fintech.example',
        domain: 'fintech.example',
        sourceUrl: 'https://fintech.example/team',
        sourceType: 'TEAM_PAGE',
        verificationStatus: 'VERIFIED_PUBLIC'
      }
    });

    const gmailClient = {
      senderEmail: 'ashwin.verified@example.org',
      isConfigured: () => true,
      sendMessage: async () => ({
        gmailMessageId: 'gm-send-1',
        gmailThreadId: 'gt-thread-1',
        fromEmail: 'ashwin.verified@example.org'
      }),
      getThread: async () => ({
        messages: [
          {
            id: 'gm-reply-unsub',
            snippet: 'Please unsubscribe me from future outreach.',
            payload: { headers: [{ name: 'From', value: 'alice@fintech.example' }] }
          }
        ]
      })
    };

    const emailAgent = new EmailAgent({ prisma, memoryStore, policyGate, gmailClient, queueTopology });
    const m1 = await emailAgent.draftColdEmail({ contactId: c1.id, useOllama: false });
    expect(m1.bodyText).toContain('unsubscribe');

    const gate1 = await emailAgent.requestSend(m1.id);
    expect(gate1.gateResult.decision).toBe('PENDING_APPROVAL');
    await policyGate.decideApproval(gate1.gateResult.approval.id, { decision: 'APPROVED' });
    const sent = await emailAgent.executeApprovedSend(m1.id);
    expect(sent.status).toBe('SENT');

    // Poll replies detects unsubscribe phrase -> marks thread UNSUBSCRIBED and adds SuppressionEntry
    const replies = await emailAgent.pollReplies();
    expect(replies.length).toBe(1);
    expect(replies[0].unsubscribed).toBe(true);

    const m1Again = await emailAgent.draftColdEmail({ contactId: c1.id, useOllama: false });
    const blockedRes = await emailAgent.requestSend(m1Again.id, { allowFollowUp: true });
    expect(blockedRes.gateResult.decision).toBe('BLOCKED');
    expect(blockedRes.gateResult.reason).toContain('suppressed');

    // Domain suppression blocks bob@fintech.example too
    await emailAgent.addSuppression({ domain: 'fintech.example', reason: 'OPT_OUT' });
    const m2 = await emailAgent.draftColdEmail({ contactId: c2.id, useOllama: false });
    const blockedDomain = await emailAgent.requestSend(m2.id);
    expect(blockedDomain.gateResult.decision).toBe('BLOCKED');
    expect(blockedDomain.gateResult.reason).toContain('fintech.example');
  });

  it('supports narrow AuthorizationRule auto-approval and enforces daily rate limits', async () => {
    await seedCandidateMemory(memoryStore);
    const company = await prisma.company.create({
      data: { name: 'Approved Lisbon Co', domain: 'approved.example', approvedForAuto: true }
    });

    await prisma.authorizationRule.create({
      data: {
        name: 'Auto-Submit Top Lisbon Internships',
        actionType: 'JOB_SUBMIT',
        enabled: true,
        minScore: 80,
        requireApprovedCompany: true,
        requireVerifiedContact: false,
        maxPerDay: 2,
        allowedRoleTypesJson: JSON.stringify(['INTERNSHIP'])
      }
    });

    const jobAgent = new JobAgent({ prisma, memoryStore, policyGate });
    const apps = [];
    for (let i = 1; i <= 3; i += 1) {
      const job = await prisma.jobPosting.create({
        data: {
          companyId: company.id,
          title: `React Intern #${i}`,
          url: `${mockWebsite.baseUrl}/careers/react-intern?i=${i}`,
          location: 'Lisbon',
          source: 'test',
          roleType: 'INTERNSHIP',
          description: 'React internship',
          requirementsJson: JSON.stringify({ requiredSkills: ['React'], roleType: 'INTERNSHIP', location: 'Lisbon' }),
          compatibilityScore: 90
        }
      });
      const res = await jobAgent.prepareAndQueueApplication({ jobPostingId: job.id, prefillViaPlaywright: false });
      apps.push(res);
      if (i <= 2) {
        expect(res.gateResult.decision).toBe('AUTO_APPROVED');
        await jobAgent.executeApprovedSubmission(res.application.id);
      } else {
        // Daily limit is 2 -> 3rd application must be BLOCKED!
        expect(res.gateResult.decision).toBe('BLOCKED');
        expect(res.gateResult.reason).toContain('Daily application rate limit');
      }
    }

    // Smoke-check REST router overview endpoint
    const app = createApp({
      memoryStore,
      outreachDeps: {
        prisma,
        jobAgent,
        emailAgent: new EmailAgent({
          prisma,
          memoryStore,
          policyGate,
          gmailClient: { isConfigured: () => false },
          queueTopology
        }),
        policyGate,
        queueTopology,
        gmailClient: { isConfigured: () => false }
      }
    });
    const server = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const { port } = server.address();
      const ov = await (await fetch(`http://127.0.0.1:${port}/api/outreach/overview`)).json();
      expect(ov.counts.applications).toBe(3);
      expect(ov.queues.mode).toBe('LOCAL_FALLBACK');
    } finally {
      await new Promise(r => server.close(r));
    }
  });
});
