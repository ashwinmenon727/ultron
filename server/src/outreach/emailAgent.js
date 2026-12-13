import { randomUUID } from 'node:crypto';
import { chatWithOllama } from '../ai/ollamaClient.js';
import { checkRobotsTxt } from '../browser/security.js';
import { OutreachError } from './schemas.js';
import {
  extractPublicContactsFromHtml,
  loadGroundedProfile,
  verifyContentGrounded
} from './grounding.js';

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export class EmailAgent {
  constructor({
    prisma,
    memoryStore,
    policyGate,
    gmailClient,
    queueTopology = null,
    chatFn = chatWithOllama,
    fetchImpl = globalThis.fetch
  }) {
    this.prisma = prisma;
    this.memoryStore = memoryStore;
    this.policyGate = policyGate;
    this.gmailClient = gmailClient;
    this.queueTopology = queueTopology;
    this.chatFn = chatFn;
    this.fetchImpl = fetchImpl;
  }

  async discoverPublicContacts({ companyId, urls }) {
    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    if (!company) throw new OutreachError(404, 'COMPANY_NOT_FOUND', 'Company not found.');

    const added = [];
    const duplicates = [];
    const skipped = [];

    for (const url of urls) {
      const robots = await checkRobotsTxt(url, { fetchImpl: this.fetchImpl });
      if (!robots.allowed) {
        skipped.push({ url, reason: robots.reason });
        continue;
      }

      const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) {
        skipped.push({ url, reason: `HTTP ${res.status}` });
        continue;
      }

      const html = await res.text();
      const extracted = extractPublicContactsFromHtml(html, url);
      const plainSummary = stripHtml(html).slice(0, 1200);

      if (plainSummary && !company.researchSummary) {
        await this.prisma.company.update({
          where: { id: company.id },
          data: { researchSummary: plainSummary }
        });
      }

      for (const candidate of extracted) {
        const existing = await this.prisma.contact.findUnique({
          where: { normalizedEmail: candidate.normalizedEmail }
        });
        if (existing) {
          duplicates.push(existing);
          continue;
        }
        const created = await this.prisma.contact.create({
          data: {
            companyId: company.id,
            email: candidate.email,
            normalizedEmail: candidate.normalizedEmail,
            domain: candidate.domain,
            sourceUrl: candidate.sourceUrl,
            sourceType: candidate.sourceType,
            verificationStatus: candidate.verificationStatus
          }
        });
        added.push(created);
      }
    }

    return { companyId, added, duplicates, skipped };
  }

  async createContact({ companyId, name, roleTitle, email, sourceUrl, sourceType, verificationStatus }) {
    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    if (!company) throw new OutreachError(404, 'COMPANY_NOT_FOUND', 'Company not found.');

    const normalizedEmail = email.trim().toLowerCase();
    const existing = await this.prisma.contact.findUnique({ where: { normalizedEmail } });
    if (existing) {
      throw new OutreachError(409, 'DUPLICATE_CONTACT', `Contact "${normalizedEmail}" already exists.`, existing);
    }

    const domain = normalizedEmail.split('@')[1];
    return this.prisma.contact.create({
      data: {
        companyId,
        name: name || null,
        roleTitle: roleTitle || null,
        email: email.trim(),
        normalizedEmail,
        domain,
        sourceUrl,
        sourceType,
        verificationStatus
      }
    });
  }

  async draftColdEmail({ contactId, companyId = null, subject = null, useOllama = true }) {
    const contact = await this.prisma.contact.findUnique({
      where: { id: contactId },
      include: { company: true }
    });
    if (!contact) throw new OutreachError(404, 'CONTACT_NOT_FOUND', 'Contact not found.');

    const company = companyId
      ? await this.prisma.company.findUnique({ where: { id: companyId } })
      : contact.company;

    const groundedProfile = await loadGroundedProfile(this.memoryStore);
    const unsubscribeToken = randomUUID();
    const postalAddress = process.env.OUTREACH_POSTAL_ADDRESS || 'Operator Local Instance — Reply "unsubscribe" to opt out';
    const complianceFooter = `\n\n---\nIf you prefer not to receive future outreach, reply "unsubscribe" (token: ${unsubscribeToken}).\nSender location/notice: ${postalAddress}`;

    const finalSubject = subject || `Internship / Engineering Inquiry — ${groundedProfile.identity.name || 'Candidate'}`;

    let bodyCore;
    if (useOllama) {
      const res = await this.chatFn(
        [
          {
            role: 'system',
            content: `Write a brief, respectful cold email grounded strictly in APPLICANT_PROFILE and COMPANY_RESEARCH.
Never invent skills, companies, metrics, or email addresses. If a detail is missing, write [MISSING: <detail>].`
          },
          {
            role: 'user',
            content: JSON.stringify({
              APPLICANT_PROFILE: {
                identity: groundedProfile.identity,
                skills: groundedProfile.skills,
                projects: groundedProfile.projects,
                experience: groundedProfile.experience
              },
              COMPANY: {
                name: company?.name,
                researchSummary: company?.researchSummary || ''
              },
              CONTACT: {
                name: contact.name,
                roleTitle: contact.roleTitle,
                email: contact.email
              }
            })
          }
        ],
        { think: false, temperature: 0.3 }
      );
      bodyCore = res.reply.trim();
    } else {
      const name = groundedProfile.identity.name || '[MISSING: Applicant Name]';
      const skills = groundedProfile.skills.length > 0 ? groundedProfile.skills.join(', ') : '[MISSING: Technical Skills]';
      const companyRef = company?.researchSummary
        ? `I read about ${company.name} (${company.researchSummary.slice(0, 140)}...) and would love to contribute.`
        : `I am reaching out regarding potential engineering internship opportunities at ${company?.name || 'your team'}.`;

      bodyCore = [
        `Hello ${contact.name || 'Hiring Team'},`,
        '',
        `${companyRef}`,
        `My verified skills include ${skills}.`,
        '',
        'Best regards,',
        name
      ].join('\n');
    }

    const fullBody = `${bodyCore}${complianceFooter}`;
    const grounding = verifyContentGrounded({
      text: fullBody,
      groundedProfile,
      allowedExternalContext: `${company?.name || ''} ${company?.researchSummary || ''}`,
      allowedEmails: [contact.email]
    });

    if (!grounding.grounded) {
      throw new OutreachError(
        422,
        'GROUNDING_VIOLATION',
        `Email draft rejected for ungrounded claims: ${grounding.violations.join('; ')}`,
        grounding
      );
    }

    const thread = await this.prisma.emailThread.create({
      data: {
        contactId: contact.id,
        companyId: company?.id || null,
        subject: finalSubject,
        status: 'OPEN'
      }
    });

    const message = await this.prisma.emailMessage.create({
      data: {
        threadId: thread.id,
        direction: 'OUTBOUND',
        status: 'DRAFT',
        toEmail: contact.normalizedEmail,
        subject: finalSubject,
        bodyText: fullBody,
        groundedFactsJson: JSON.stringify(grounding.groundedFacts),
        missingFactsJson: JSON.stringify(grounding.missingFacts),
        unsubscribeToken
      },
      include: { thread: { include: { contact: true } } }
    });

    return message;
  }

  async requestSend(emailMessageId, { allowFollowUp = false } = {}) {
    const gateResult = await this.policyGate.evaluateEmailSend(emailMessageId, { allowFollowUp });
    const message = await this.prisma.emailMessage.findUnique({
      where: { id: emailMessageId },
      include: { thread: { include: { contact: true } }, approvals: true }
    });
    return { message, gateResult };
  }

  async executeApprovedSend(emailMessageId) {
    const msg = await this.prisma.emailMessage.findUnique({
      where: { id: emailMessageId },
      include: { thread: true }
    });
    if (!msg) throw new OutreachError(404, 'EMAIL_NOT_FOUND', 'Email message not found.');
    if (!['QUEUED', 'APPROVED'].includes(msg.status)) {
      throw new OutreachError(409, 'EMAIL_NOT_AUTHORIZED', `Email status "${msg.status}" is not authorized to send.`);
    }

    // Re-check suppression right before sending
    const suppression = await this.policyGate.checkSuppression(msg.toEmail);
    if (suppression.suppressed) {
      await this.prisma.emailMessage.update({
        where: { id: emailMessageId },
        data: { status: 'BLOCKED', errorMessage: suppression.reason }
      });
      throw new OutreachError(403, 'SUPPRESSED_RECIPIENT', suppression.reason);
    }

    try {
      const sent = await this.gmailClient.sendMessage({
        to: msg.toEmail,
        subject: msg.subject,
        bodyText: msg.bodyText,
        threadId: msg.thread?.gmailThreadId || null,
        listUnsubscribeHeader: `<mailto:${this.gmailClient.senderEmail}?subject=unsubscribe-${msg.unsubscribeToken || 'optout'}>`
      });

      const now = new Date();
      const followUpAt = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000);

      const updated = await this.prisma.emailMessage.update({
        where: { id: emailMessageId },
        data: {
          status: 'SENT',
          gmailMessageId: sent.gmailMessageId,
          fromEmail: sent.fromEmail,
          sentAt: now,
          errorMessage: null
        }
      });

      await this.prisma.emailThread.update({
        where: { id: msg.threadId },
        data: {
          gmailThreadId: sent.gmailThreadId || msg.thread?.gmailThreadId,
          status: 'AWAITING_REPLY',
          followUpAt,
          lastMessageAt: now
        }
      });

      await this.prisma.auditLog.create({
        data: {
          actor: 'email-agent',
          actionType: 'EMAIL_SEND',
          entityType: 'EmailMessage',
          entityId: emailMessageId,
          decision: 'EXECUTED',
          message: `Sent email to ${msg.toEmail} via Gmail API.`,
          metadataJson: JSON.stringify({ gmailMessageId: sent.gmailMessageId })
        }
      });

      if (this.queueTopology) {
        await this.queueTopology.enqueue(
          'outreach-replies',
          { threadId: msg.threadId },
          { delayMs: 5 * 24 * 60 * 60 * 1000 }
        );
      }

      return updated;
    } catch (error) {
      await this.prisma.emailMessage.update({
        where: { id: emailMessageId },
        data: { status: 'FAILED', errorMessage: error.message }
      });
      throw error;
    }
  }

  async addSuppression({ email = null, domain = null, reason = 'MANUAL', source = 'operator' }) {
    const cleanEmail = email ? email.trim().toLowerCase() : null;
    const cleanDomain = domain ? domain.trim().toLowerCase() : null;
    return this.prisma.suppressionEntry.create({
      data: {
        email: cleanEmail,
        domain: cleanDomain,
        reason,
        source
      }
    });
  }

  async pollReplies() {
    const threads = await this.prisma.emailThread.findMany({
      where: {
        gmailThreadId: { not: null },
        status: { in: ['AWAITING_REPLY', 'OPEN', 'FOLLOW_UP_DUE'] }
      },
      include: { contact: true, messages: true }
    });

    const updates = [];
    for (const thread of threads) {
      const remote = await this.gmailClient.getThread(thread.gmailThreadId);
      const remoteMessages = remote.messages || [];

      for (const rMsg of remoteMessages) {
        const alreadySaved = thread.messages.some(m => m.gmailMessageId === rMsg.id);
        if (alreadySaved) continue;

        const headers = rMsg.payload?.headers || [];
        const fromHeader = headers.find(h => h.name.toLowerCase() === 'from')?.value || '';
        const subjectHeader = headers.find(h => h.name.toLowerCase() === 'subject')?.value || thread.subject;
        const snippet = rMsg.snippet || '';

        const isInbound = !this.gmailClient.senderEmail || !fromHeader.toLowerCase().includes(this.gmailClient.senderEmail.toLowerCase());
        if (!isInbound) continue;

        const isUnsubscribe = /\b(unsubscribe|opt[- ]?out|stop emailing|remove me)\b/i.test(snippet);

        const created = await this.prisma.emailMessage.create({
          data: {
            threadId: thread.id,
            gmailMessageId: rMsg.id,
            direction: 'INBOUND',
            status: 'RECEIVED',
            fromEmail: fromHeader,
            toEmail: this.gmailClient.senderEmail || 'operator',
            subject: subjectHeader,
            bodyText: snippet,
            receivedAt: new Date()
          }
        });

        await this.prisma.emailThread.update({
          where: { id: thread.id },
          data: {
            status: isUnsubscribe ? 'UNSUBSCRIBED' : 'REPLIED',
            lastMessageAt: new Date()
          }
        });

        if (isUnsubscribe && thread.contact?.normalizedEmail) {
          await this.prisma.suppressionEntry.upsert({
            where: { email: thread.contact.normalizedEmail },
            update: { reason: 'UNSUBSCRIBE' },
            create: {
              email: thread.contact.normalizedEmail,
              reason: 'UNSUBSCRIBE',
              source: 'reply-monitor'
            }
          });
        }

        updates.push({ threadId: thread.id, messageId: created.id, unsubscribed: isUnsubscribe });
      }
    }

    return updates;
  }
}
