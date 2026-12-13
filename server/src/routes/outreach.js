import { Router } from 'express';
import {
  AuthorizationRuleSchema,
  CreateApplicationSchema,
  CreateContactSchema,
  CreateResumeSchema,
  DiscoverContactsSchema,
  DraftEmailSchema,
  GenerateCoverLetterSchema,
  JobDiscoveryRequestSchema,
  OutreachApprovalDecisionSchema,
  OutreachError,
  SuppressionCreateSchema
} from '../outreach/schemas.js';

function handleRouteError(res, error, next) {
  if (error instanceof OutreachError) {
    return res.status(error.statusCode).json({
      error: error.code,
      message: error.message,
      details: error.details
    });
  }
  return next(error);
}

function parseZodOr400(schema, body, res) {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: 'Request payload validation failed.',
      details: parsed.error.flatten()
    });
    return null;
  }
  return parsed.data;
}

export function createOutreachRouter({
  prisma,
  jobAgent,
  emailAgent,
  policyGate,
  queueTopology = null,
  gmailClient = null,
  recordActivity = null
}) {
  const router = Router();

  const logActivity = (type, message) => {
    if (typeof recordActivity === 'function') {
      recordActivity(type, message);
    }
  };

  // OVERVIEW & QUEUE STATUS
  router.get('/overview', async (_req, res, next) => {
    try {
      const [
        companiesCount,
        jobsCount,
        shortlistedCount,
        applicationsCount,
        pendingApprovals,
        contactsCount,
        threadsCount,
        suppressionCount
      ] = await Promise.all([
        prisma.company.count(),
        prisma.jobPosting.count(),
        prisma.jobPosting.count({ where: { status: 'SHORTLISTED' } }),
        prisma.application.count(),
        prisma.outreachApproval.count({ where: { status: 'PENDING' } }),
        prisma.contact.count(),
        prisma.emailThread.count(),
        prisma.suppressionEntry.count()
      ]);

      res.json({
        counts: {
          companies: companiesCount,
          jobs: jobsCount,
          shortlisted: shortlistedCount,
          applications: applicationsCount,
          pendingApprovals,
          contacts: contactsCount,
          threads: threadsCount,
          suppression: suppressionCount
        },
        gmailConfigured: gmailClient ? gmailClient.isConfigured() : false,
        queues: queueTopology ? queueTopology.getTopologyStatus() : { mode: 'DISABLED', redisConnected: false, queues: [] }
      });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.get('/queues/status', (_req, res) => {
    res.json(
      queueTopology
        ? queueTopology.getTopologyStatus()
        : { mode: 'DISABLED', redisConnected: false, queues: [] }
    );
  });

  // COMPANIES
  router.get('/companies', async (_req, res, next) => {
    try {
      const companies = await prisma.company.findMany({
        orderBy: { updatedAt: 'desc' },
        include: {
          _count: { select: { jobPostings: true, contacts: true } }
        }
      });
      res.json({ companies });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.patch('/companies/:id', async (req, res, next) => {
    try {
      const company = await prisma.company.findUnique({ where: { id: req.params.id } });
      if (!company) return res.status(404).json({ error: 'COMPANY_NOT_FOUND', message: 'Company not found.' });

      const data = {};
      if (typeof req.body?.approvedForAuto === 'boolean') data.approvedForAuto = req.body.approvedForAuto;
      if (typeof req.body?.researchSummary === 'string') data.researchSummary = req.body.researchSummary;
      if (typeof req.body?.location === 'string') data.location = req.body.location;

      const updated = await prisma.company.update({ where: { id: req.params.id }, data });
      res.json({ company: updated });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  // JOBS: DISCOVERY, LISTING, SCORING
  router.post('/jobs/discover', async (req, res, next) => {
    const input = parseZodOr400(JobDiscoveryRequestSchema, req.body || {}, res);
    if (!input) return;
    try {
      const result = await jobAgent.discoverJobs(input);
      // Automatically score newly discovered jobs
      const scored = [];
      for (const job of result.discovered) {
        const updated = await jobAgent.scoreJobPosting(job.id, {
          preferredLocations: input.location ? [input.location] : [],
          preferredRoleTypes: input.roleTypes
        });
        scored.push(updated);
      }
      logActivity('outreach', `Discovered ${result.discovered.length} job posting(s) for "${input.objective}".`);
      res.status(201).json({
        objective: result.objective,
        discovered: scored,
        skipped: result.skipped
      });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.get('/jobs', async (req, res, next) => {
    try {
      const minScore = req.query.minScore ? Number(req.query.minScore) : null;
      const where = minScore !== null && !Number.isNaN(minScore)
        ? { compatibilityScore: { gte: minScore } }
        : {};
      const jobs = await prisma.jobPosting.findMany({
        where,
        orderBy: [{ compatibilityScore: 'desc' }, { updatedAt: 'desc' }],
        include: {
          company: true,
          coverLetters: { orderBy: { createdAt: 'desc' }, take: 1 },
          applications: { orderBy: { createdAt: 'desc' }, take: 1 }
        }
      });
      res.json({ jobs });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.post('/jobs/:id/score', async (req, res, next) => {
    try {
      const job = await jobAgent.scoreJobPosting(req.params.id, {
        resumeVersionId: req.body?.resumeVersionId || null,
        preferredLocations: Array.isArray(req.body?.preferredLocations) ? req.body.preferredLocations : [],
        preferredRoleTypes: Array.isArray(req.body?.preferredRoleTypes) ? req.body.preferredRoleTypes : ['INTERNSHIP']
      });
      res.json({ job });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.post('/jobs/score-all', async (req, res, next) => {
    try {
      const jobs = await prisma.jobPosting.findMany();
      const updated = [];
      for (const j of jobs) {
        updated.push(await jobAgent.scoreJobPosting(j.id, req.body || {}));
      }
      res.json({ count: updated.length, jobs: updated });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  // RESUMES
  router.get('/resumes', async (_req, res, next) => {
    try {
      const resumes = await prisma.resumeVersion.findMany({ orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }] });
      res.json({ resumes });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.post('/resumes', async (req, res, next) => {
    const input = parseZodOr400(CreateResumeSchema, req.body || {}, res);
    if (!input) return;
    try {
      if (input.isDefault) {
        await prisma.resumeVersion.updateMany({ data: { isDefault: false } });
      }
      const resume = await prisma.resumeVersion.create({
        data: {
          name: input.name,
          targetRole: input.targetRole,
          skillsJson: JSON.stringify(input.skills),
          experienceJson: JSON.stringify(input.experience),
          projectsJson: JSON.stringify(input.projects),
          educationJson: JSON.stringify(input.education),
          summary: input.summary,
          filePath: input.filePath || null,
          isDefault: input.isDefault
        }
      });
      res.status(201).json({ resume });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  // COVER LETTERS
  router.get('/cover-letters', async (_req, res, next) => {
    try {
      const coverLetters = await prisma.coverLetter.findMany({
        orderBy: { createdAt: 'desc' },
        include: { jobPosting: { include: { company: true } } }
      });
      res.json({ coverLetters });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.post('/cover-letters', async (req, res, next) => {
    const input = parseZodOr400(GenerateCoverLetterSchema, req.body || {}, res);
    if (!input) return;
    try {
      const coverLetter = await jobAgent.generateCoverLetter(input);
      res.status(201).json({ coverLetter });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  // APPLICATIONS & DEADLINES
  router.get('/applications', async (_req, res, next) => {
    try {
      const applications = await prisma.application.findMany({
        orderBy: { updatedAt: 'desc' },
        include: {
          jobPosting: { include: { company: true } },
          resumeVersion: true,
          coverLetter: true,
          approvals: { orderBy: { createdAt: 'desc' } }
        }
      });
      res.json({ applications });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.get('/applications/deadlines', async (_req, res, next) => {
    try {
      const now = new Date();
      const applications = await prisma.application.findMany({
        where: {
          OR: [{ deadlineAt: { not: null } }, { followUpDate: { not: null } }]
        },
        include: { jobPosting: { include: { company: true } } },
        orderBy: { followUpDate: 'asc' }
      });
      const upcoming = applications.map(app => ({
        id: app.id,
        jobTitle: app.jobPosting.title,
        company: app.jobPosting.company.name,
        status: app.status,
        deadlineAt: app.deadlineAt,
        followUpDate: app.followUpDate,
        followUpDue: app.followUpDate ? app.followUpDate <= now : false
      }));
      res.json({ deadlines: upcoming });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.post('/applications', async (req, res, next) => {
    const input = parseZodOr400(CreateApplicationSchema, req.body || {}, res);
    if (!input) return;
    try {
      const result = await jobAgent.prepareAndQueueApplication(input);
      let queuedJob = null;
      if (result.gateResult?.decision === 'AUTO_APPROVED' && queueTopology) {
        queuedJob = await queueTopology.enqueue('outreach-submission', {
          applicationId: result.application.id,
          headless: input.headless
        });
      }
      logActivity(
        'outreach',
        `Prepared application for job ${input.jobPostingId} -> policy decision: ${result.gateResult?.decision || 'DRAFT'}`
      );
      res.status(201).json({ ...result, queuedJob });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  // CONTACTS
  router.get('/contacts', async (_req, res, next) => {
    try {
      const contacts = await prisma.contact.findMany({
        orderBy: { createdAt: 'desc' },
        include: { company: true }
      });
      res.json({ contacts });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.post('/contacts/discover', async (req, res, next) => {
    const input = parseZodOr400(DiscoverContactsSchema, req.body || {}, res);
    if (!input) return;
    try {
      const result = await emailAgent.discoverPublicContacts(input);
      res.status(201).json(result);
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.post('/contacts', async (req, res, next) => {
    const input = parseZodOr400(CreateContactSchema, req.body || {}, res);
    if (!input) return;
    try {
      const contact = await emailAgent.createContact(input);
      res.status(201).json({ contact });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  // EMAIL THREADS & DRAFTS & SENDING
  router.get('/threads', async (_req, res, next) => {
    try {
      const threads = await prisma.emailThread.findMany({
        orderBy: { updatedAt: 'desc' },
        include: {
          contact: true,
          company: true,
          messages: {
            orderBy: { createdAt: 'asc' },
            include: { approvals: { orderBy: { createdAt: 'desc' } } }
          }
        }
      });
      res.json({ threads });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.post('/emails/draft', async (req, res, next) => {
    const input = parseZodOr400(DraftEmailSchema, req.body || {}, res);
    if (!input) return;
    try {
      const message = await emailAgent.draftColdEmail(input);
      res.status(201).json({ message });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.post('/emails/:id/send', async (req, res, next) => {
    try {
      const allowFollowUp = Boolean(req.body?.allowFollowUp);
      const result = await emailAgent.requestSend(req.params.id, { allowFollowUp });
      let queuedJob = null;
      if (result.gateResult?.decision === 'AUTO_APPROVED' && queueTopology) {
        queuedJob = await queueTopology.enqueue('outreach-sending', {
          emailMessageId: req.params.id
        });
      }
      logActivity(
        'outreach',
        `Requested cold email send ${req.params.id} -> policy decision: ${result.gateResult?.decision}`
      );
      res.json({ ...result, queuedJob });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.post('/emails/poll-replies', async (_req, res, next) => {
    try {
      const updates = await emailAgent.pollReplies();
      res.json({ updates });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  // APPROVALS (HUMAN-IN-THE-LOOP GATE)
  router.get('/approvals', async (req, res, next) => {
    try {
      const status = req.query.status ? String(req.query.status).toUpperCase() : null;
      const where = status ? { status } : {};
      const approvals = await prisma.outreachApproval.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        include: {
          application: { include: { jobPosting: { include: { company: true } } } },
          emailMessage: { include: { thread: { include: { contact: true, company: true } } } }
        }
      });
      res.json({ approvals });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.post('/approvals/:id/decision', async (req, res, next) => {
    const input = parseZodOr400(OutreachApprovalDecisionSchema, req.body || {}, res);
    if (!input) return;
    try {
      const approval = await policyGate.decideApproval(req.params.id, input);
      if (!approval) {
        return res.status(404).json({ error: 'APPROVAL_NOT_FOUND', message: 'Approval record not found.' });
      }

      let executionResult = null;
      let queuedJob = null;

      if (approval.status === 'APPROVED') {
        const executeNow = Boolean(req.body?.executeNow);
        if (approval.actionType === 'JOB_SUBMIT' && approval.applicationId) {
          if (executeNow) {
            executionResult = await jobAgent.executeApprovedSubmission(approval.applicationId, {
              headless: req.body?.headless !== false
            });
          } else if (queueTopology) {
            queuedJob = await queueTopology.enqueue('outreach-submission', {
              applicationId: approval.applicationId,
              headless: req.body?.headless !== false
            });
          }
        } else if (approval.actionType === 'EMAIL_SEND' && approval.emailMessageId) {
          if (executeNow) {
            executionResult = await emailAgent.executeApprovedSend(approval.emailMessageId);
          } else if (queueTopology) {
            queuedJob = await queueTopology.enqueue('outreach-sending', {
              emailMessageId: approval.emailMessageId
            });
          }
        }
      }

      logActivity('outreach', `Approval ${req.params.id} (${approval.actionType}) marked ${approval.status}.`);
      res.json({ approval, executionResult, queuedJob });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  // AUTHORIZATION RULES
  router.get('/rules', async (_req, res, next) => {
    try {
      const rules = await prisma.authorizationRule.findMany({ orderBy: { createdAt: 'desc' } });
      res.json({ rules });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.post('/rules', async (req, res, next) => {
    const input = parseZodOr400(AuthorizationRuleSchema, req.body || {}, res);
    if (!input) return;
    try {
      const rule = await prisma.authorizationRule.create({
        data: {
          name: input.name,
          actionType: input.actionType,
          enabled: input.enabled,
          minScore: input.minScore,
          requireApprovedCompany: input.requireApprovedCompany,
          requireVerifiedContact: input.requireVerifiedContact,
          maxPerDay: input.maxPerDay,
          allowedRoleTypesJson: JSON.stringify(input.allowedRoleTypes)
        }
      });
      res.status(201).json({ rule });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.patch('/rules/:id', async (req, res, next) => {
    try {
      const existing = await prisma.authorizationRule.findUnique({ where: { id: req.params.id } });
      if (!existing) return res.status(404).json({ error: 'RULE_NOT_FOUND', message: 'Rule not found.' });
      const data = {};
      if (typeof req.body?.enabled === 'boolean') data.enabled = req.body.enabled;
      if (typeof req.body?.minScore === 'number') data.minScore = req.body.minScore;
      if (typeof req.body?.maxPerDay === 'number') data.maxPerDay = req.body.maxPerDay;
      if (typeof req.body?.requireApprovedCompany === 'boolean') data.requireApprovedCompany = req.body.requireApprovedCompany;
      if (typeof req.body?.requireVerifiedContact === 'boolean') data.requireVerifiedContact = req.body.requireVerifiedContact;

      const rule = await prisma.authorizationRule.update({ where: { id: req.params.id }, data });
      res.json({ rule });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  // SUPPRESSION LIST & UNSUBSCRIBE
  router.get('/suppression', async (_req, res, next) => {
    try {
      const entries = await prisma.suppressionEntry.findMany({ orderBy: { createdAt: 'desc' } });
      res.json({ entries });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.post('/suppression', async (req, res, next) => {
    const input = parseZodOr400(SuppressionCreateSchema, req.body || {}, res);
    if (!input) return;
    try {
      const entry = await emailAgent.addSuppression({
        email: input.email || null,
        domain: input.domain || null,
        reason: input.reason,
        source: 'operator'
      });
      res.status(201).json({ entry });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.delete('/suppression/:id', async (req, res, next) => {
    try {
      await prisma.suppressionEntry.delete({ where: { id: req.params.id } });
      res.json({ deleted: true });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  router.post('/unsubscribe', async (req, res, next) => {
    try {
      const token = req.body?.token ? String(req.body.token) : null;
      const email = req.body?.email ? String(req.body.email).trim().toLowerCase() : null;
      let targetEmail = email;

      if (token) {
        const msg = await prisma.emailMessage.findFirst({ where: { unsubscribeToken: token } });
        if (msg) {
          targetEmail = msg.toEmail.toLowerCase();
          await prisma.emailThread.update({
            where: { id: msg.threadId },
            data: { status: 'UNSUBSCRIBED' }
          });
        }
      }

      if (!targetEmail) {
        return res.status(400).json({ error: 'MISSING_TARGET', message: 'Provide token or email to unsubscribe.' });
      }

      const entry = await prisma.suppressionEntry.upsert({
        where: { email: targetEmail },
        update: { reason: 'UNSUBSCRIBE' },
        create: { email: targetEmail, reason: 'UNSUBSCRIBE', source: 'unsubscribe-endpoint' }
      });

      res.json({ unsubscribed: true, entry });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  // AUDIT LOGS
  router.get('/audit', async (req, res, next) => {
    try {
      const limit = Math.min(200, Math.max(1, Number(req.query.limit || 60)));
      const logs = await prisma.auditLog.findMany({
        orderBy: { createdAt: 'desc' },
        take: limit
      });
      res.json({ logs });
    } catch (error) {
      handleRouteError(res, error, next);
    }
  });

  return router;
}
