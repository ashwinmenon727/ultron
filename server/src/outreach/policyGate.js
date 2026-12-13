import { OutreachError } from './schemas.js';

export class OutreachPolicyGate {
  constructor({
    prisma,
    settingsStore = null,
    maxDailyApplications = Number(process.env.MAX_DAILY_APPLICATIONS || 5),
    maxDailyEmails = Number(process.env.MAX_DAILY_EMAILS || 15)
  }) {
    this.prisma = prisma;
    this.settingsStore = settingsStore;
    this.maxDailyApplications = maxDailyApplications;
    this.maxDailyEmails = maxDailyEmails;
  }

  async _audit({ actor = 'policy-gate', actionType, entityType, entityId = null, decision, message, metadata = null }) {
    return this.prisma.auditLog.create({
      data: {
        actor,
        actionType,
        entityType,
        entityId,
        decision,
        message,
        metadataJson: metadata ? JSON.stringify(metadata) : null
      }
    });
  }

  async checkSuppression(email) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized || !normalized.includes('@')) {
      return { suppressed: true, reason: 'Invalid target email address.' };
    }
    const domain = normalized.split('@')[1];

    const match = await this.prisma.suppressionEntry.findFirst({
      where: {
        OR: [{ email: normalized }, { domain }]
      }
    });

    if (match) {
      return {
        suppressed: true,
        reason: `Target "${normalized}" is suppressed (${match.reason}: ${match.email || match.domain}).`
      };
    }
    return { suppressed: false, reason: null };
  }

  async countRecentActions(actionType) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    if (actionType === 'JOB_SUBMIT') {
      return this.prisma.application.count({
        where: {
          status: 'SUBMITTED',
          submittedAt: { gte: since }
        }
      });
    }
    return this.prisma.emailMessage.count({
      where: {
        direction: 'OUTBOUND',
        status: 'SENT',
        sentAt: { gte: since }
      }
    });
  }

  async evaluateSubmission(applicationId) {
    const app = await this.prisma.application.findUnique({
      where: { id: applicationId },
      include: {
        jobPosting: { include: { company: true } }
      }
    });
    if (!app) throw new OutreachError(404, 'APPLICATION_NOT_FOUND', 'Application not found.');

    // 1. Duplicate check
    const existingSubmitted = await this.prisma.application.findFirst({
      where: {
        jobPostingId: app.jobPostingId,
        status: 'SUBMITTED',
        id: { not: applicationId }
      }
    });
    if (existingSubmitted) {
      const reason = `Duplicate blocked: job posting "${app.jobPosting.title}" was already submitted.`;
      await this.prisma.application.update({
        where: { id: applicationId },
        data: { status: 'BLOCKED', errorMessage: reason }
      });
      await this._audit({
        actionType: 'JOB_SUBMIT',
        entityType: 'Application',
        entityId: applicationId,
        decision: 'BLOCKED',
        message: reason
      });
      return { decision: 'BLOCKED', reason, approval: null };
    }

    // 2. Daily rate limit
    const sentToday = await this.countRecentActions('JOB_SUBMIT');
    if (sentToday >= this.maxDailyApplications) {
      const reason = `Daily application rate limit reached (${sentToday}/${this.maxDailyApplications}).`;
      await this.prisma.application.update({
        where: { id: applicationId },
        data: { status: 'BLOCKED', errorMessage: reason }
      });
      await this._audit({
        actionType: 'JOB_SUBMIT',
        entityType: 'Application',
        entityId: applicationId,
        decision: 'BLOCKED',
        message: reason
      });
      return { decision: 'BLOCKED', reason, approval: null };
    }

    // 3. Evaluate scoped AuthorizationRules (unless Settings master lock forces approval)
    const forceJobApproval = Boolean(this.settingsStore?.getSettings?.().permissions?.requireJobSubmitApproval);
    const rules = forceJobApproval
      ? []
      : await this.prisma.authorizationRule.findMany({
        where: { actionType: 'JOB_SUBMIT', enabled: true }
      });

    let matchedRule = null;
    for (const rule of rules) {
      const allowedRoles = JSON.parse(rule.allowedRoleTypesJson || '[]');
      const score = app.jobPosting.compatibilityScore ?? 0;
      const companyApproved = !rule.requireApprovedCompany || Boolean(app.jobPosting.company?.approvedForAuto);
      const roleAllowed = allowedRoles.length === 0 || allowedRoles.includes(app.jobPosting.roleType);
      const withinRuleCap = sentToday < rule.maxPerDay;

      if (score >= rule.minScore && companyApproved && roleAllowed && withinRuleCap) {
        matchedRule = rule;
        break;
      }
    }

    const policyReport = {
      duplicateCheck: 'PASS',
      dailyCount: sentToday,
      dailyLimit: this.maxDailyApplications,
      matchedRule: matchedRule ? matchedRule.name : null
    };

    const preview = {
      jobTitle: app.jobPosting.title,
      company: app.jobPosting.company.name,
      url: app.jobPosting.url,
      compatibilityScore: app.jobPosting.compatibilityScore
    };

    if (matchedRule) {
      const approval = await this.prisma.outreachApproval.create({
        data: {
          actionType: 'JOB_SUBMIT',
          applicationId,
          status: 'AUTO_APPROVED',
          reason: `Auto-authorized by rule "${matchedRule.name}" (score ${app.jobPosting.compatibilityScore} >= ${matchedRule.minScore}).`,
          policyReportJson: JSON.stringify(policyReport),
          previewJson: JSON.stringify(preview),
          decidedAt: new Date()
        }
      });
      await this.prisma.application.update({
        where: { id: applicationId },
        data: { status: 'QUEUED' }
      });
      await this._audit({
        actionType: 'JOB_SUBMIT',
        entityType: 'Application',
        entityId: applicationId,
        decision: 'AUTO_APPROVED',
        message: approval.reason,
        metadata: policyReport
      });
      return { decision: 'AUTO_APPROVED', reason: approval.reason, approval };
    }

    const reason = 'Explicit operator approval required before submitting job application.';
    const approval = await this.prisma.outreachApproval.create({
      data: {
        actionType: 'JOB_SUBMIT',
        applicationId,
        status: 'PENDING',
        reason,
        policyReportJson: JSON.stringify(policyReport),
        previewJson: JSON.stringify(preview)
      }
    });
    await this.prisma.application.update({
      where: { id: applicationId },
      data: { status: 'AWAITING_APPROVAL' }
    });
    await this._audit({
      actionType: 'JOB_SUBMIT',
      entityType: 'Application',
      entityId: applicationId,
      decision: 'PENDING_APPROVAL',
      message: reason,
      metadata: policyReport
    });

    return { decision: 'PENDING_APPROVAL', reason, approval };
  }

  async evaluateEmailSend(emailMessageId, { allowFollowUp = false } = {}) {
    const msg = await this.prisma.emailMessage.findUnique({
      where: { id: emailMessageId },
      include: {
        thread: {
          include: {
            contact: { include: { company: true } }
          }
        }
      }
    });
    if (!msg) throw new OutreachError(404, 'EMAIL_NOT_FOUND', 'Email message not found.');

    const normalizedTo = msg.toEmail.trim().toLowerCase();

    // 1. Global suppression list check
    const suppression = await this.checkSuppression(normalizedTo);
    if (suppression.suppressed) {
      await this.prisma.emailMessage.update({
        where: { id: emailMessageId },
        data: { status: 'BLOCKED', errorMessage: suppression.reason }
      });
      await this._audit({
        actionType: 'EMAIL_SEND',
        entityType: 'EmailMessage',
        entityId: emailMessageId,
        decision: 'BLOCKED',
        message: suppression.reason
      });
      return { decision: 'BLOCKED', reason: suppression.reason, approval: null };
    }

    // 2. Duplicate outreach check
    if (!allowFollowUp) {
      const priorSent = await this.prisma.emailMessage.findFirst({
        where: {
          toEmail: normalizedTo,
          direction: 'OUTBOUND',
          status: 'SENT',
          id: { not: emailMessageId }
        }
      });
      if (priorSent) {
        const reason = `Duplicate outreach blocked: an email was already sent to "${normalizedTo}".`;
        await this.prisma.emailMessage.update({
          where: { id: emailMessageId },
          data: { status: 'BLOCKED', errorMessage: reason }
        });
        await this._audit({
          actionType: 'EMAIL_SEND',
          entityType: 'EmailMessage',
          entityId: emailMessageId,
          decision: 'BLOCKED',
          message: reason
        });
        return { decision: 'BLOCKED', reason, approval: null };
      }
    }

    // 3. Compliance footer check (unsubscribe / opt-out notice required)
    if (!/unsubscribe|opt[- ]?out|reply\s+"?stop"?/i.test(msg.bodyText)) {
      const reason = 'CAN-SPAM / GDPR compliance block: email body must contain an unsubscribe or opt-out notice.';
      await this.prisma.emailMessage.update({
        where: { id: emailMessageId },
        data: { status: 'BLOCKED', errorMessage: reason }
      });
      await this._audit({
        actionType: 'EMAIL_SEND',
        entityType: 'EmailMessage',
        entityId: emailMessageId,
        decision: 'BLOCKED',
        message: reason
      });
      return { decision: 'BLOCKED', reason, approval: null };
    }

    // 4. Daily rate limit check
    const sentToday = await this.countRecentActions('EMAIL_SEND');
    if (sentToday >= this.maxDailyEmails) {
      const reason = `Daily email rate limit reached (${sentToday}/${this.maxDailyEmails}).`;
      await this.prisma.emailMessage.update({
        where: { id: emailMessageId },
        data: { status: 'BLOCKED', errorMessage: reason }
      });
      await this._audit({
        actionType: 'EMAIL_SEND',
        entityType: 'EmailMessage',
        entityId: emailMessageId,
        decision: 'BLOCKED',
        message: reason
      });
      return { decision: 'BLOCKED', reason, approval: null };
    }

    // 5. Scoped AuthorizationRule evaluation (unless Settings master lock forces approval)
    const forceEmailApproval = Boolean(this.settingsStore?.getSettings?.().permissions?.requireEmailSendApproval);
    const rules = forceEmailApproval
      ? []
      : await this.prisma.authorizationRule.findMany({
        where: { actionType: 'EMAIL_SEND', enabled: true }
      });
    const contact = msg.thread?.contact;
    let matchedRule = null;
    for (const rule of rules) {
      const companyOk = !rule.requireApprovedCompany || Boolean(contact?.company?.approvedForAuto);
      const contactOk = !rule.requireVerifiedContact || contact?.verificationStatus === 'VERIFIED_PUBLIC';
      const capOk = sentToday < rule.maxPerDay;
      if (companyOk && contactOk && capOk) {
        matchedRule = rule;
        break;
      }
    }

    const policyReport = {
      suppressionCheck: 'PASS',
      duplicateCheck: 'PASS',
      complianceFooterCheck: 'PASS',
      dailyCount: sentToday,
      dailyLimit: this.maxDailyEmails,
      matchedRule: matchedRule ? matchedRule.name : null
    };

    const preview = {
      to: normalizedTo,
      subject: msg.subject,
      bodyPreview: msg.bodyText.slice(0, 400),
      sourceUrl: contact?.sourceUrl || null
    };

    if (matchedRule) {
      const approval = await this.prisma.outreachApproval.create({
        data: {
          actionType: 'EMAIL_SEND',
          emailMessageId,
          status: 'AUTO_APPROVED',
          reason: `Auto-authorized by rule "${matchedRule.name}".`,
          policyReportJson: JSON.stringify(policyReport),
          previewJson: JSON.stringify(preview),
          decidedAt: new Date()
        }
      });
      await this.prisma.emailMessage.update({
        where: { id: emailMessageId },
        data: { status: 'QUEUED' }
      });
      await this._audit({
        actionType: 'EMAIL_SEND',
        entityType: 'EmailMessage',
        entityId: emailMessageId,
        decision: 'AUTO_APPROVED',
        message: approval.reason,
        metadata: policyReport
      });
      return { decision: 'AUTO_APPROVED', reason: approval.reason, approval };
    }

    const reason = 'Explicit operator approval required before sending cold email.';
    const approval = await this.prisma.outreachApproval.create({
      data: {
        actionType: 'EMAIL_SEND',
        emailMessageId,
        status: 'PENDING',
        reason,
        policyReportJson: JSON.stringify(policyReport),
        previewJson: JSON.stringify(preview)
      }
    });
    await this.prisma.emailMessage.update({
      where: { id: emailMessageId },
      data: { status: 'AWAITING_APPROVAL' }
    });
    await this._audit({
      actionType: 'EMAIL_SEND',
      entityType: 'EmailMessage',
      entityId: emailMessageId,
      decision: 'PENDING_APPROVAL',
      message: reason,
      metadata: policyReport
    });

    return { decision: 'PENDING_APPROVAL', reason, approval };
  }

  async decideApproval(approvalId, { decision, note = null }) {
    const approval = await this.prisma.outreachApproval.findUnique({
      where: { id: approvalId }
    });
    if (!approval) return null;
    if (approval.status !== 'PENDING') {
      throw new OutreachError(409, 'APPROVAL_ALREADY_DECIDED', `Approval is already ${approval.status}.`);
    }

    const now = new Date();
    const updated = await this.prisma.outreachApproval.update({
      where: { id: approvalId },
      data: { status: decision, decisionNote: note || null, decidedAt: now }
    });

    if (decision === 'APPROVED') {
      if (approval.applicationId) {
        await this.prisma.application.update({
          where: { id: approval.applicationId },
          data: { status: 'QUEUED' }
        });
      } else if (approval.emailMessageId) {
        await this.prisma.emailMessage.update({
          where: { id: approval.emailMessageId },
          data: { status: 'QUEUED' }
        });
      }
      await this._audit({
        actor: 'operator',
        actionType: approval.actionType,
        entityType: approval.applicationId ? 'Application' : 'EmailMessage',
        entityId: approval.applicationId || approval.emailMessageId,
        decision: 'ALLOWED',
        message: `Operator approved ${approval.actionType}.`
      });
    } else {
      if (approval.applicationId) {
        await this.prisma.application.update({
          where: { id: approval.applicationId },
          data: { status: 'BLOCKED', errorMessage: note || 'Rejected by operator.' }
        });
      } else if (approval.emailMessageId) {
        await this.prisma.emailMessage.update({
          where: { id: approval.emailMessageId },
          data: { status: 'BLOCKED', errorMessage: note || 'Rejected by operator.' }
        });
      }
      await this._audit({
        actor: 'operator',
        actionType: approval.actionType,
        entityType: approval.applicationId ? 'Application' : 'EmailMessage',
        entityId: approval.applicationId || approval.emailMessageId,
        decision: 'REJECTED',
        message: `Operator rejected ${approval.actionType}: ${note || 'No note'}`
      });
    }

    return updated;
  }
}
