import { chatWithOllama } from '../ai/ollamaClient.js';
import { checkRobotsTxt, normalizeHostForAllowlist } from '../browser/security.js';
import {
  JobRequirementsSchema,
  OutreachError
} from './schemas.js';
import {
  loadGroundedProfile,
  verifyContentGrounded
} from './grounding.js';

const TECH_KEYWORDS = [
  'React', 'Node.js', 'JavaScript', 'TypeScript', 'Python', 'SQL',
  'PostgreSQL', 'MongoDB', 'Docker', 'Express', 'Next.js', 'GraphQL', 'REST'
];

function extractTitleFromHtml(html) {
  const m = String(html || '').match(/<title[^>]*>([^<]+)<\/title>/i);
  return m ? m[1].trim() : 'Career Page';
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractRequirementsDeterministic(description, fallback = {}) {
  const lower = String(description || '').toLowerCase();
  const requiredSkills = TECH_KEYWORDS.filter(tech => lower.includes(tech.toLowerCase()));
  const roleType = /\bintern(ship)?\b/i.test(description)
    ? 'INTERNSHIP'
    : /\bcontract\b/i.test(description)
      ? 'CONTRACT'
      : fallback.roleType || 'FULL_TIME';
  const workMode = /\bremote\b/i.test(description)
    ? 'REMOTE'
    : /\bhybrid\b/i.test(description)
      ? 'HYBRID'
      : 'ONSITE';

  return {
    requiredSkills: requiredSkills.length > 0 ? requiredSkills : (fallback.stackKeywords || []),
    preferredSkills: [],
    roleType,
    location: fallback.location || (workMode === 'REMOTE' ? 'Remote' : 'Unspecified'),
    workMode,
    experienceLevel: roleType === 'INTERNSHIP' ? 'intern' : 'junior'
  };
}

export function computeCompatibilityScore({
  jobRequirements,
  jobLocation,
  jobRoleType,
  groundedProfile,
  preferredLocations = [],
  preferredRoleTypes = ['INTERNSHIP']
}) {
  const reqSkills = (jobRequirements.requiredSkills || []).map(s => s.trim()).filter(Boolean);
  const prefSkills = (jobRequirements.preferredSkills || []).map(s => s.trim()).filter(Boolean);
  const userSkillsLower = new Set(groundedProfile.skills.map(s => s.toLowerCase()));

  const matchedSkills = [];
  const missingSkills = [];
  for (const skill of reqSkills) {
    if (userSkillsLower.has(skill.toLowerCase())) matchedSkills.push(skill);
    else missingSkills.push(skill);
  }
  for (const skill of prefSkills) {
    if (userSkillsLower.has(skill.toLowerCase()) && !matchedSkills.includes(skill)) {
      matchedSkills.push(skill);
    }
  }

  const skillsRatio = reqSkills.length > 0 ? matchedSkills.filter(s => reqSkills.includes(s)).length / reqSkills.length : 0.5;
  const skillsScore = Math.round(Math.min(1, skillsRatio) * 45);

  const roleMatches = preferredRoleTypes.includes(jobRoleType);
  const roleScore = roleMatches ? 20 : 5;

  const targetLocations = [
    ...preferredLocations,
    ...(groundedProfile.jobPreferences?.locations || []),
    groundedProfile.identity?.location
  ]
    .filter(Boolean)
    .map(l => String(l).toLowerCase());

  const locLower = String(jobLocation || '').toLowerCase();
  const locationMatches =
    targetLocations.length === 0 ||
    locLower.includes('remote') ||
    targetLocations.some(loc => locLower.includes(loc) || loc.includes(locLower));
  const locationScore = locationMatches ? 20 : 4;

  const projectText = [
    ...groundedProfile.projects.map(p => JSON.stringify(p)),
    ...groundedProfile.experience.map(e => JSON.stringify(e))
  ]
    .join(' ')
    .toLowerCase();

  const projectHits = reqSkills.filter(s => projectText.includes(s.toLowerCase())).length;
  const projectScore = reqSkills.length > 0
    ? Math.round(Math.min(1, projectHits / Math.max(1, Math.min(reqSkills.length, 3))) * 15)
    : (groundedProfile.projects.length > 0 ? 10 : 0);

  const totalScore = Math.min(100, skillsScore + roleScore + locationScore + projectScore);

  return {
    totalScore,
    matchedSkills,
    missingSkills,
    missingProfileFacts: groundedProfile.missingFacts,
    criteria: [
      { name: 'Skills Match', score: skillsScore, maxScore: 45, detail: `Matched ${matchedSkills.length} of ${reqSkills.length} required skills` },
      { name: 'Role Type Fit', score: roleScore, maxScore: 20, detail: `Posting is ${jobRoleType}` },
      { name: 'Location Fit', score: locationScore, maxScore: 20, detail: `Location: ${jobLocation}` },
      { name: 'Project & Experience Relevance', score: projectScore, maxScore: 15, detail: `${projectHits} stack overlap(s) in verified projects/internships` }
    ]
  };
}

export class JobAgent {
  constructor({
    prisma,
    memoryStore,
    policyGate,
    browserEngine = null,
    chatFn = chatWithOllama,
    fetchImpl = globalThis.fetch
  }) {
    this.prisma = prisma;
    this.memoryStore = memoryStore;
    this.policyGate = policyGate;
    this.browserEngine = browserEngine;
    this.chatFn = chatFn;
    this.fetchImpl = fetchImpl;
  }

  async _parseRequirementsWithOllama(description, fallback) {
    const response = await this.chatFn(
      [
        {
          role: 'system',
          content: `Extract structured job requirements as JSON:
{
  "requiredSkills": string[],
  "preferredSkills": string[],
  "roleType": "INTERNSHIP" | "FULL_TIME" | "CONTRACT",
  "location": string,
  "workMode": "ONSITE" | "HYBRID" | "REMOTE",
  "experienceLevel": string
}`
        },
        { role: 'user', content: String(description).slice(0, 3000) }
      ],
      { format: 'json', think: false, temperature: 0.1 }
    );
    const cleaned = String(response.reply || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
    const parsed = JobRequirementsSchema.safeParse(JSON.parse(cleaned));
    return parsed.success ? parsed.data : extractRequirementsDeterministic(description, fallback);
  }

  async _upsertDiscoveredPosting({
    companyName,
    domain,
    careerUrl,
    title,
    url,
    source,
    location,
    roleType,
    description,
    requirements
  }) {
    const cleanDomain = domain ? normalizeHostForAllowlist(domain) : null;
    let company = cleanDomain
      ? await this.prisma.company.findUnique({ where: { domain: cleanDomain } })
      : await this.prisma.company.findFirst({ where: { name: companyName } });

    if (!company) {
      company = await this.prisma.company.create({
        data: {
          name: companyName,
          domain: cleanDomain,
          careerUrl: careerUrl || url,
          location,
          source
        }
      });
    }

    const position = await this.prisma.position.create({
      data: {
        companyId: company.id,
        title,
        roleType,
        stackTagsJson: JSON.stringify(requirements.requiredSkills || []),
        location,
        workMode: requirements.workMode || 'ONSITE'
      }
    });

    const posting = await this.prisma.jobPosting.upsert({
      where: { url },
      update: {
        title,
        location,
        roleType,
        description,
        requirementsJson: JSON.stringify(requirements)
      },
      create: {
        companyId: company.id,
        positionId: position.id,
        title,
        url,
        source,
        location,
        roleType,
        description,
        requirementsJson: JSON.stringify(requirements),
        status: 'DISCOVERED'
      },
      include: { company: true }
    });

    return posting;
  }

  async discoverJobs({
    objective,
    location = '',
    roleTypes = ['INTERNSHIP'],
    stackKeywords = ['React', 'Node.js'],
    careerUrls = [],
    portals = [],
    useOllama = false
  }) {
    const discovered = [];
    const skipped = [];

    // 1. Official public JSON portals (optional, opt-in)
    if (portals.includes('arbeitnow')) {
      try {
        const res = await this.fetchImpl('https://www.arbeitnow.com/api/job-board-api', {
          signal: AbortSignal.timeout(8000)
        });
        if (res.ok) {
          const data = await res.json();
          for (const item of (data.data || []).slice(0, 40)) {
            const textBlob = `${item.title} ${item.description} ${(item.tags || []).join(' ')}`.toLowerCase();
            const hasStack = stackKeywords.some(k => textBlob.includes(k.toLowerCase()));
            const locOk = !location || (item.location || '').toLowerCase().includes(location.toLowerCase()) || item.remote;
            if (!hasStack || !locOk) continue;

            const plainDesc = stripHtml(item.description);
            const reqs = extractRequirementsDeterministic(plainDesc, { location: item.location, stackKeywords });
            if (!roleTypes.includes(reqs.roleType)) continue;

            const posting = await this._upsertDiscoveredPosting({
              companyName: item.company_name || 'Unknown Company',
              domain: new URL(item.url).hostname,
              careerUrl: item.url,
              title: item.title,
              url: item.url,
              source: 'arbeitnow-api',
              location: item.location || 'Remote',
              roleType: reqs.roleType,
              description: plainDesc.slice(0, 3000),
              requirements: reqs
            });
            discovered.push(posting);
          }
        }
      } catch (err) {
        skipped.push({ source: 'arbeitnow', reason: err.message });
      }
    }

    if (portals.includes('remotive')) {
      try {
        const res = await this.fetchImpl('https://remotive.com/api/remote-jobs?limit=40', {
          signal: AbortSignal.timeout(8000)
        });
        if (res.ok) {
          const data = await res.json();
          for (const item of (data.jobs || []).slice(0, 40)) {
            const textBlob = `${item.title} ${item.description} ${(item.tags || []).join(' ')}`.toLowerCase();
            const hasStack = stackKeywords.some(k => textBlob.includes(k.toLowerCase()));
            const candLoc = item.candidate_required_location || 'Remote';
            const locOk = !location || candLoc.toLowerCase().includes(location.toLowerCase()) || candLoc.toLowerCase().includes('worldwide');
            if (!hasStack || !locOk) continue;

            const plainDesc = stripHtml(item.description);
            const reqs = extractRequirementsDeterministic(plainDesc, { location: candLoc, stackKeywords });
            if (!roleTypes.includes(reqs.roleType)) continue;

            const posting = await this._upsertDiscoveredPosting({
              companyName: item.company_name || 'Unknown Company',
              domain: new URL(item.url).hostname,
              careerUrl: item.url,
              title: item.title,
              url: item.url,
              source: 'remotive-api',
              location: candLoc,
              roleType: reqs.roleType,
              description: plainDesc.slice(0, 3000),
              requirements: reqs
            });
            discovered.push(posting);
          }
        }
      } catch (err) {
        skipped.push({ source: 'remotive', reason: err.message });
      }
    }

    // 2. Public company career pages (robots.txt enforced!)
    for (const rawUrl of careerUrls) {
      const robots = await checkRobotsTxt(rawUrl, { fetchImpl: this.fetchImpl });
      if (!robots.allowed) {
        skipped.push({ url: rawUrl, reason: robots.reason });
        await this.prisma.auditLog.create({
          data: {
            actor: 'job-agent',
            actionType: 'JOB_DISCOVER',
            entityType: 'CareerPage',
            decision: 'BLOCKED',
            message: `Skipped ${rawUrl}: ${robots.reason}`
          }
        });
        continue;
      }

      const res = await this.fetchImpl(rawUrl, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) {
        skipped.push({ url: rawUrl, reason: `HTTP ${res.status}` });
        continue;
      }

      const html = await res.text();
      const plainText = stripHtml(html);
      const parsedUrl = new URL(rawUrl);
      const pageTitle = extractTitleFromHtml(html);

      // Extract individual job blocks if <article data-job> or fall back to page posting
      const jobBlockRe = /<article[^>]*data-job[^>]*>([\s\S]*?)<\/article>/gi;
      const blocks = [];
      let m;
      while ((m = jobBlockRe.exec(html)) !== null) {
        blocks.push(m[1]);
      }

      const candidates = blocks.length > 0 ? blocks : [html];
      for (let i = 0; i < candidates.length; i += 1) {
        const blockHtml = candidates[i];
        const desc = stripHtml(blockHtml);
        const titleMatch = blockHtml.match(/<h[1-3][^>]*>([^<]+)<\/h[1-3]>/i);
        const linkMatch = blockHtml.match(/href=["']([^"']+)["']/i);
        const itemTitle = titleMatch ? titleMatch[1].trim() : pageTitle;
        const itemUrl = linkMatch
          ? new URL(linkMatch[1], rawUrl).toString()
          : (blocks.length > 1 ? `${rawUrl}#job-${i + 1}` : rawUrl);

        const reqs = useOllama
          ? await this._parseRequirementsWithOllama(desc, { location, stackKeywords }).catch(() =>
            extractRequirementsDeterministic(desc, { location, stackKeywords })
          )
          : extractRequirementsDeterministic(desc, { location, stackKeywords });

        const textLower = `${itemTitle} ${desc}`.toLowerCase();
        const matchesStack = stackKeywords.length === 0 || stackKeywords.some(k => textLower.includes(k.toLowerCase()));
        const matchesRole = roleTypes.length === 0 || roleTypes.includes(reqs.roleType);
        if (!matchesStack || !matchesRole) continue;

        const posting = await this._upsertDiscoveredPosting({
          companyName: parsedUrl.hostname,
          domain: parsedUrl.hostname,
          careerUrl: rawUrl,
          title: itemTitle,
          url: itemUrl,
          source: 'company-career-page',
          location: location || reqs.location,
          roleType: reqs.roleType,
          description: desc.slice(0, 3000),
          requirements: reqs
        });
        discovered.push(posting);
      }
    }

    return { objective, discovered, skipped };
  }

  async scoreJobPosting(jobPostingId, { resumeVersionId = null, preferredLocations = [], preferredRoleTypes = ['INTERNSHIP'] } = {}) {
    const job = await this.prisma.jobPosting.findUnique({
      where: { id: jobPostingId },
      include: { company: true }
    });
    if (!job) throw new OutreachError(404, 'JOB_NOT_FOUND', 'Job posting not found.');

    const resumes = await this.prisma.resumeVersion.findMany({ orderBy: { isDefault: 'desc' } });
    const requirements = JSON.parse(job.requirementsJson || '{}');

    let bestResume = resumeVersionId ? resumes.find(r => r.id === resumeVersionId) : null;
    let bestScore = null;

    if (bestResume || resumes.length === 0) {
      const groundedProfile = await loadGroundedProfile(this.memoryStore, bestResume);
      bestScore = computeCompatibilityScore({
        jobRequirements: requirements,
        jobLocation: job.location,
        jobRoleType: job.roleType,
        groundedProfile,
        preferredLocations,
        preferredRoleTypes
      });
    } else {
      for (const resume of resumes) {
        const groundedProfile = await loadGroundedProfile(this.memoryStore, resume);
        const scored = computeCompatibilityScore({
          jobRequirements: requirements,
          jobLocation: job.location,
          jobRoleType: job.roleType,
          groundedProfile,
          preferredLocations,
          preferredRoleTypes
        });
        if (!bestScore || scored.totalScore > bestScore.totalScore) {
          bestScore = scored;
          bestResume = resume;
        }
      }
    }

    const updated = await this.prisma.jobPosting.update({
      where: { id: jobPostingId },
      data: {
        compatibilityScore: bestScore.totalScore,
        scoreBreakdownJson: JSON.stringify(bestScore),
        recommendedResumeId: bestResume?.id || null,
        status: bestScore.totalScore >= 70 ? 'SHORTLISTED' : 'SCORED'
      },
      include: { company: true }
    });

    return updated;
  }

  async generateCoverLetter({ jobPostingId, resumeVersionId = null, useOllama = true }) {
    const job = await this.prisma.jobPosting.findUnique({
      where: { id: jobPostingId },
      include: { company: true }
    });
    if (!job) throw new OutreachError(404, 'JOB_NOT_FOUND', 'Job posting not found.');

    const targetResumeId = resumeVersionId || job.recommendedResumeId;
    const resume = targetResumeId
      ? await this.prisma.resumeVersion.findUnique({ where: { id: targetResumeId } })
      : null;

    const groundedProfile = await loadGroundedProfile(this.memoryStore, resume);

    let content;
    if (useOllama) {
      const res = await this.chatFn(
        [
          {
            role: 'system',
            content: `Write a concise, professional cover letter tailored to the job posting.
STRICT GROUNDING RULES:
- Use ONLY the facts in APPLICANT_PROFILE. Never invent skills, degrees, companies, metrics, or contact info.
- If a fact like name or email is missing, write [MISSING: Applicant Name] rather than inventing one.`
          },
          {
            role: 'user',
            content: JSON.stringify({
              APPLICANT_PROFILE: {
                identity: groundedProfile.identity,
                skills: groundedProfile.skills,
                projects: groundedProfile.projects,
                experience: groundedProfile.experience,
                education: groundedProfile.education,
                missingFacts: groundedProfile.missingFacts
              },
              TARGET_JOB: {
                title: job.title,
                company: job.company.name,
                location: job.location,
                description: job.description.slice(0, 1200)
              }
            })
          }
        ],
        { think: false, temperature: 0.3 }
      );
      content = res.reply.trim();
    } else {
      const name = groundedProfile.identity.name || '[MISSING: Applicant Name]';
      const skillsList = groundedProfile.skills.length > 0
        ? groundedProfile.skills.join(', ')
        : '[MISSING: Technical Skills]';
      const projectLine = groundedProfile.projects.length > 0
        ? `Relevant project experience includes ${groundedProfile.projects.map(p => (typeof p === 'string' ? p : p.name || 'project')).join(', ')}.`
        : '[MISSING: Verified project experience]';

      content = [
        `Dear ${job.company.name} Hiring Team,`,
        '',
        `I am writing to apply for the ${job.title} position (${job.location}). My verified technical background includes ${skillsList}. ${projectLine}`,
        '',
        groundedProfile.missingFacts.length > 0
          ? `Note for applicant review — missing profile facts: ${groundedProfile.missingFacts.join('; ')}.`
          : 'All claims above reflect my stored profile and resume.',
        '',
        `Sincerely,`,
        name
      ].join('\n');
    }

    const grounding = verifyContentGrounded({
      text: content,
      groundedProfile,
      allowedExternalContext: `${job.title} ${job.company.name} ${job.description}`
    });

    if (!grounding.grounded) {
      throw new OutreachError(
        422,
        'GROUNDING_VIOLATION',
        `Cover letter rejected for ungrounded claims: ${grounding.violations.join('; ')}`,
        grounding
      );
    }

    return this.prisma.coverLetter.create({
      data: {
        jobPostingId,
        resumeVersionId: resume?.id || null,
        content,
        groundedFactsJson: JSON.stringify(grounding.groundedFacts),
        missingFactsJson: JSON.stringify(grounding.missingFacts),
        status: 'DRAFT'
      }
    });
  }

  async prepareAndQueueApplication({
    jobPostingId,
    resumeVersionId = null,
    coverLetterId = null,
    prefillViaPlaywright = true,
    headless = true,
    submitImmediately = true
  }) {
    const job = await this.prisma.jobPosting.findUnique({
      where: { id: jobPostingId },
      include: { company: true }
    });
    if (!job) throw new OutreachError(404, 'JOB_NOT_FOUND', 'Job posting not found.');

    const resumeId = resumeVersionId || job.recommendedResumeId;
    const resume = resumeId
      ? await this.prisma.resumeVersion.findUnique({ where: { id: resumeId } })
      : null;
    const coverLetter = coverLetterId
      ? await this.prisma.coverLetter.findUnique({ where: { id: coverLetterId } })
      : null;

    const groundedProfile = await loadGroundedProfile(this.memoryStore, resume);
    const prefillData = {
      name: groundedProfile.identity.name || null,
      email: groundedProfile.identity.email || null,
      coverLetter: coverLetter?.content || null,
      missingFields: groundedProfile.missingFacts
    };

    if (prefillViaPlaywright && this.browserEngine) {
      const robots = await checkRobotsTxt(job.url, { fetchImpl: this.fetchImpl });
      if (!robots.allowed) {
        throw new OutreachError(403, 'ROBOTS_DISALLOWED', robots.reason);
      }
      const sessionId = `job-prefill-${job.id.slice(0, 8)}`;
      const entry = await this.browserEngine.launchSession(sessionId, { headless });
      try {
        await entry.page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
        if (prefillData.name) {
          const nameInput = entry.page.locator('input[name*="name" i], input#name').first();
          if (await nameInput.count()) await nameInput.fill(prefillData.name);
        }
        if (prefillData.email) {
          const emailInput = entry.page.locator('input[type="email"], input[name*="email" i]').first();
          if (await emailInput.count()) await emailInput.fill(prefillData.email);
        }
        if (prefillData.coverLetter) {
          const letterBox = entry.page.locator('textarea[name*="cover" i], textarea#coverLetter, textarea').first();
          if (await letterBox.count()) await letterBox.fill(prefillData.coverLetter);
        }
        prefillData.prefilledAtUrl = entry.page.url();
      } finally {
        await this.browserEngine.closeSession(sessionId);
      }
    }

    const app = await this.prisma.application.create({
      data: {
        jobPostingId,
        resumeVersionId: resume?.id || null,
        coverLetterId: coverLetter?.id || null,
        status: 'DRAFT',
        deadlineAt: job.deadlineAt,
        formPrefillJson: JSON.stringify(prefillData)
      }
    });

    if (!submitImmediately) {
      return { application: app, gateResult: null };
    }

    const gateResult = await this.policyGate.evaluateSubmission(app.id);
    const refreshed = await this.prisma.application.findUnique({
      where: { id: app.id },
      include: { jobPosting: { include: { company: true } }, approvals: true }
    });
    return { application: refreshed, gateResult };
  }

  async executeApprovedSubmission(applicationId, { headless = true } = {}) {
    const app = await this.prisma.application.findUnique({
      where: { id: applicationId },
      include: { jobPosting: { include: { company: true } }, coverLetter: true, resumeVersion: true }
    });
    if (!app) throw new OutreachError(404, 'APPLICATION_NOT_FOUND', 'Application not found.');
    if (!['QUEUED', 'APPROVED'].includes(app.status)) {
      throw new OutreachError(409, 'APPLICATION_NOT_AUTHORIZED', `Application status "${app.status}" is not authorized for submission.`);
    }

    const prefill = JSON.parse(app.formPrefillJson || '{}');
    let proof = { url: app.jobPosting.url, submittedVia: 'playwright' };

    if (this.browserEngine) {
      const robots = await checkRobotsTxt(app.jobPosting.url, { fetchImpl: this.fetchImpl });
      if (!robots.allowed) {
        await this.prisma.application.update({
          where: { id: applicationId },
          data: { status: 'BLOCKED', errorMessage: robots.reason }
        });
        throw new OutreachError(403, 'ROBOTS_DISALLOWED', robots.reason);
      }

      const sessionId = `job-submit-${app.id.slice(0, 8)}`;
      const entry = await this.browserEngine.launchSession(sessionId, { headless });
      try {
        await entry.page.goto(app.jobPosting.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
        if (prefill.name) {
          const nameInput = entry.page.locator('input[name*="name" i], input#name').first();
          if (await nameInput.count()) await nameInput.fill(prefill.name);
        }
        if (prefill.email) {
          const emailInput = entry.page.locator('input[type="email"], input[name*="email" i]').first();
          if (await emailInput.count()) await emailInput.fill(prefill.email);
        }
        if (prefill.coverLetter) {
          const letterBox = entry.page.locator('textarea[name*="cover" i], textarea#coverLetter, textarea').first();
          if (await letterBox.count()) await letterBox.fill(prefill.coverLetter);
        }

        const submitBtn = entry.page.locator('button[type="submit"], input[type="submit"]').first();
        if (await submitBtn.count()) {
          await Promise.all([
            entry.page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {}),
            submitBtn.click()
          ]);
        }

        const screenshotFilename = await this.browserEngine.captureScreenshot(sessionId, app.id, 0);
        proof = {
          finalUrl: entry.page.url(),
          title: await entry.page.title(),
          screenshotUrl: screenshotFilename ? `/api/browser/screenshots/${screenshotFilename}` : null
        };
      } finally {
        await this.browserEngine.closeSession(sessionId);
      }
    }

    const now = new Date();
    const followUpDate = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const updated = await this.prisma.application.update({
      where: { id: applicationId },
      data: {
        status: 'SUBMITTED',
        submittedAt: now,
        followUpDate,
        submissionProofJson: JSON.stringify(proof)
      },
      include: { jobPosting: { include: { company: true } }, approvals: true }
    });

    await this.prisma.jobPosting.update({
      where: { id: app.jobPostingId },
      data: { status: 'APPLIED' }
    });

    await this.prisma.auditLog.create({
      data: {
        actor: 'job-agent',
        actionType: 'JOB_SUBMIT',
        entityType: 'Application',
        entityId: applicationId,
        decision: 'EXECUTED',
        message: `Submitted application for "${app.jobPosting.title}" at ${app.jobPosting.company.name}.`,
        metadataJson: JSON.stringify(proof)
      }
    });

    return updated;
  }
}
