import fs from 'node:fs/promises';
import path from 'node:path';
import { BrowserError } from './schemas.js';
import {
  encryptAuthState,
  decryptAuthState,
  evaluateActionPermission,
  normalizeHostForAllowlist,
  redactSensitiveData,
  validateNavigationUrl
} from './security.js';
import {
  AccessRestrictedError,
  CaptchaDetectedError,
  DownloadSizeExceededError,
  RobotsDisallowedError
} from './playwrightEngine.js';

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export class BrowserManager {
  constructor({
    prisma,
    engine,
    controller,
    profilesDir,
    screenshotsDir,
    downloadsDir,
    maxAutoDownloadBytes = Number(process.env.BROWSER_MAX_AUTO_DOWNLOAD_BYTES || 1_048_576),
    defaultAllowedDomains = [],
    retryBaseDelayMs = 200,
    onBroadcast = null,
    recordActivity = null
  }) {
    this.prisma = prisma;
    this.engine = engine;
    this.controller = controller;
    this.profilesDir = path.resolve(profilesDir);
    this.screenshotsDir = path.resolve(screenshotsDir);
    this.downloadsDir = path.resolve(downloadsDir);
    this.maxAutoDownloadBytes = maxAutoDownloadBytes;
    this.defaultAllowedDomains = defaultAllowedDomains;
    this.retryBaseDelayMs = retryBaseDelayMs;
    this.onBroadcast = onBroadcast;
    this.recordActivity = recordActivity;
    this.runningTasks = new Map();
    this.idleWaiters = new Map();
  }

  async init() {
    await this.engine.init();
    for (const domain of this.defaultAllowedDomains) {
      const clean = normalizeHostForAllowlist(domain);
      if (!clean) continue;
      await this.prisma.browserAllowlistDomain.upsert({
        where: { domain: clean },
        update: {},
        create: { domain: clean, addedBy: 'default' }
      });
    }
  }

  _emit(type, payload) {
    this.onBroadcast?.({ type, ...payload, timestamp: new Date().toISOString() });
  }

  async _logEvent({ taskId = null, sessionId = null, eventType, message, metadata = null }) {
    const cleanMsg = String(redactSensitiveData(message));
    const cleanMeta = metadata ? redactSensitiveData(metadata) : null;
    const evt = await this.prisma.browserEvent.create({
      data: {
        taskId,
        sessionId,
        eventType,
        message: cleanMsg,
        metadataJson: cleanMeta ? JSON.stringify(cleanMeta) : null
      }
    });
    this._emit('browser_event', {
      event: {
        id: evt.id,
        taskId,
        sessionId,
        eventType,
        message: cleanMsg,
        metadata: cleanMeta,
        createdAt: evt.createdAt
      }
    });
    return evt;
  }

  _serializeSession(record) {
    if (!record) return null;
    // Never expose encryptedAuthState, authStateIv, or authStateTag in API responses
    return {
      id: record.id,
      name: record.name,
      profileDir: record.profileDir,
      status: record.status,
      headless: record.headless,
      currentUrl: record.currentUrl || null,
      currentTitle: record.currentTitle || null,
      hasSavedAuthState: Boolean(record.encryptedAuthState),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      closedAt: record.closedAt
    };
  }

  _serializeTask(record) {
    if (!record) return null;
    const actions = (record.actions || []).map(a => ({
      id: a.id,
      stepIndex: a.stepIndex,
      actionType: a.actionType,
      target: a.target,
      reason: a.reason,
      payload: redactSensitiveData(safeJsonParse(a.payloadJson, {})),
      status: a.status,
      attempts: a.attempts,
      maxAttempts: a.maxAttempts,
      requiresApproval: a.requiresApproval,
      approvalReason: a.approvalReason || null,
      screenshotUrl: a.screenshotPath ? `/api/browser/screenshots/${a.screenshotPath}` : null,
      result: redactSensitiveData(safeJsonParse(a.resultJson, null)),
      errorMessage: a.errorMessage || null,
      createdAt: a.createdAt,
      completedAt: a.completedAt
    }));

    const completedActions = actions.filter(a => a.status === 'COMPLETED');
    const failedActions = actions.filter(a => a.status === 'FAILED');
    const blockedActions = actions.filter(a => a.status === 'BLOCKED');
    const pendingActions = actions.filter(a =>
      ['PENDING', 'RUNNING', 'AWAITING_APPROVAL'].includes(a.status)
    );

    const latestScreenshot = [...actions]
      .reverse()
      .find(a => a.screenshotUrl)?.screenshotUrl || null;

    return {
      id: record.id,
      sessionId: record.sessionId,
      instruction: redactSensitiveData(record.instruction),
      targetUrl: record.targetUrl,
      objective: redactSensitiveData(record.objective),
      status: record.status,
      session: this._serializeSession(record.session),
      latestScreenshotUrl: latestScreenshot,
      actions,
      completedActions,
      failedActions,
      blockedActions,
      pendingActions,
      approvals: (record.approvals || []).map(ap => ({
        id: ap.id,
        taskId: ap.taskId,
        actionId: ap.actionId,
        category: ap.category,
        reason: ap.reason,
        preview: redactSensitiveData(safeJsonParse(ap.previewJson, {})),
        status: ap.status,
        decisionNote: ap.decisionNote || null,
        createdAt: ap.createdAt,
        decidedAt: ap.decidedAt
      })),
      events: (record.events || []).map(ev => ({
        id: ev.id,
        eventType: ev.eventType,
        message: ev.message,
        metadata: redactSensitiveData(safeJsonParse(ev.metadataJson, null)),
        createdAt: ev.createdAt
      })),
      summary: redactSensitiveData(safeJsonParse(record.summaryJson, null)),
      errorMessage: record.errorMessage || null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      startedAt: record.startedAt,
      completedAt: record.completedAt
    };
  }

  // ---- Allowlist ----

  async getAllowlist() {
    const rows = await this.prisma.browserAllowlistDomain.findMany({
      orderBy: { domain: 'asc' }
    });
    return rows.map(r => ({ domain: r.domain, addedBy: r.addedBy, createdAt: r.createdAt }));
  }

  async addAllowlistDomain(domain, addedBy = 'operator') {
    const clean = normalizeHostForAllowlist(domain);
    const row = await this.prisma.browserAllowlistDomain.upsert({
      where: { domain: clean },
      update: {},
      create: { domain: clean, addedBy }
    });
    await this._logEvent({
      eventType: 'ALLOWLIST_UPDATED',
      message: `Added domain "${clean}" to browser allowlist.`
    });
    return row;
  }

  async removeAllowlistDomain(domain) {
    const clean = normalizeHostForAllowlist(domain);
    const existing = await this.prisma.browserAllowlistDomain.findUnique({ where: { domain: clean } });
    if (!existing) return false;
    await this.prisma.browserAllowlistDomain.delete({ where: { domain: clean } });
    await this._logEvent({
      eventType: 'ALLOWLIST_UPDATED',
      message: `Removed domain "${clean}" from browser allowlist.`
    });
    return true;
  }

  // ---- Browser Sessions ----

  async listSessions() {
    const rows = await this.prisma.browserSession.findMany({
      orderBy: { createdAt: 'desc' },
      take: 25
    });
    return rows.map(r => this._serializeSession(r));
  }

  async createSession({ name = 'ULTRON Isolated Browser', headless = true } = {}) {
    const created = await this.prisma.browserSession.create({
      data: {
        name,
        profileDir: path.join(this.profilesDir, 'pending'),
        status: 'ACTIVE',
        headless: Boolean(headless)
      }
    });

    const profileDir = path.join(this.profilesDir, created.id);
    const updated = await this.prisma.browserSession.update({
      where: { id: created.id },
      data: { profileDir }
    });

    await this.engine.launchSession(updated.id, { headless: Boolean(headless) });
    await this._logEvent({
      sessionId: updated.id,
      eventType: 'SESSION_OPENED',
      message: `Dedicated isolated Chromium session "${updated.name}" launched (headless=${Boolean(headless)}).`
    });
    this._emit('session_updated', { session: this._serializeSession(updated) });
    return this._serializeSession(updated);
  }

  async ensureActiveSession(sessionId = null, headless = true) {
    if (sessionId) {
      const existing = await this.prisma.browserSession.findUnique({ where: { id: sessionId } });
      if (!existing) throw new BrowserError(404, 'SESSION_NOT_FOUND', 'Browser session not found.');
      if (existing.status === 'CLOSED') {
        throw new BrowserError(409, 'SESSION_CLOSED', 'Browser session is already closed.');
      }
      const authState = decryptAuthState(existing);
      await this.engine.launchSession(existing.id, {
        headless: existing.headless,
        initialAuthState: authState
      });
      return this._serializeSession(existing);
    }

    return this.createSession({ name: 'ULTRON Research Session', headless });
  }

  async closeSession(sessionId) {
    const existing = await this.prisma.browserSession.findUnique({ where: { id: sessionId } });
    if (!existing) return null;

    const rawState = await this.engine.closeSession(sessionId);
    const encrypted = rawState ? encryptAuthState(rawState) : {};

    const updated = await this.prisma.browserSession.update({
      where: { id: sessionId },
      data: {
        status: 'CLOSED',
        closedAt: new Date(),
        ...encrypted
      }
    });
    await this._logEvent({
      sessionId,
      eventType: 'SESSION_CLOSED',
      message: `Browser session "${existing.name}" closed and auth state encrypted.`
    });
    this._emit('session_updated', { session: this._serializeSession(updated) });
    return this._serializeSession(updated);
  }

  // ---- Task Lifecycle & Execution ----

  async getTask(taskId) {
    const row = await this.prisma.browserTask.findUnique({
      where: { id: taskId },
      include: {
        session: true,
        actions: { orderBy: { stepIndex: 'asc' } },
        approvals: { orderBy: { createdAt: 'desc' } },
        events: { orderBy: { createdAt: 'asc' } }
      }
    });
    return this._serializeTask(row);
  }

  async listTasks({ limit = 25 } = {}) {
    const rows = await this.prisma.browserTask.findMany({
      take: Math.min(Math.max(1, Number(limit) || 25), 100),
      orderBy: { createdAt: 'desc' },
      include: {
        session: true,
        actions: { orderBy: { stepIndex: 'asc' } },
        approvals: { orderBy: { createdAt: 'desc' } },
        events: { orderBy: { createdAt: 'asc' } }
      }
    });
    return rows.map(r => this._serializeTask(r));
  }

  waitForTaskIdle(taskId, timeoutMs = 60_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for browser task ${taskId}`));
      }, timeoutMs);
      const list = this.idleWaiters.get(taskId) || [];
      list.push(task => {
        clearTimeout(timer);
        resolve(task);
      });
      this.idleWaiters.set(taskId, list);
    });
  }

  _notifyIdle(taskId, task) {
    const waiters = this.idleWaiters.get(taskId);
    if (!waiters) return;
    this.idleWaiters.delete(taskId);
    for (const resolve of waiters) resolve(task);
  }

  async createTask({
    instruction,
    targetUrl,
    sessionId = null,
    headless = true,
    useOllama = true,
    customActions = null,
    autoRun = true
  }) {
    const plan = await this.controller.planBrowserTask({
      instruction,
      targetUrl,
      useOllama,
      customActions
    });

    const session = await this.ensureActiveSession(sessionId, headless);

    const createdId = await this.prisma.$transaction(async tx => {
      const task = await tx.browserTask.create({
        data: {
          sessionId: session.id,
          instruction: String(redactSensitiveData(instruction)),
          targetUrl: plan.targetUrl,
          objective: plan.objective,
          status: 'PENDING',
          planJson: JSON.stringify(redactSensitiveData(plan))
        }
      });

      for (let i = 0; i < plan.actions.length; i += 1) {
        const act = plan.actions[i];
        await tx.browserAction.create({
          data: {
            taskId: task.id,
            sessionId: session.id,
            stepIndex: i,
            actionType: act.actionType,
            target: act.target,
            reason: act.reason,
            payloadJson: JSON.stringify(redactSensitiveData(act.payload || {})),
            status: 'PENDING',
            maxAttempts: act.maxAttempts || 2
          }
        });
      }

      return task.id;
    });

    await this._logEvent({
      taskId: createdId,
      sessionId: session.id,
      eventType: 'TASK_CREATED',
      message: `Planned browser research task (${plan.actions.length} actions): ${plan.objective}`
    });
    this.recordActivity?.('browser', `Browser task planned: ${plan.targetUrl}`);

    const task = await this.getTask(createdId);
    this._emit('task_updated', { task });

    if (autoRun) {
      this._startTaskRunner(createdId);
    }

    return this.getTask(createdId);
  }

  _startTaskRunner(taskId, approvedActionIds = new Set()) {
    if (this.runningTasks.has(taskId)) return this.runningTasks.get(taskId);
    const p = this._runTaskLoop(taskId, approvedActionIds).finally(() => {
      this.runningTasks.delete(taskId);
    });
    this.runningTasks.set(taskId, p);
    return p;
  }

  async _runTaskLoop(taskId, approvedActionIds = new Set()) {
    const startedTask = await this.prisma.browserTask.update({
      where: { id: taskId },
      data: { status: 'RUNNING', startedAt: new Date() }
    });
    const session = await this.ensureActiveSession(startedTask.sessionId);

    while (true) {
      const task = await this.prisma.browserTask.findUnique({
        where: { id: taskId },
        include: {
          session: true,
          actions: { orderBy: { stepIndex: 'asc' } },
          approvals: true
        }
      });

      if (!task || task.status === 'CANCELLED') {
        const current = await this.getTask(taskId);
        this._notifyIdle(taskId, current);
        return current;
      }

      const nextAction = task.actions.find(a => a.status === 'PENDING');
      if (!nextAction) {
        const anyFailed = task.actions.some(a => a.status === 'FAILED');
        const anyBlocked = task.actions.some(a => a.status === 'BLOCKED');
        const finalStatus = anyFailed ? 'FAILED' : 'COMPLETED';

        const extractedContents = task.actions
          .filter(a => a.actionType === 'EXTRACT_CONTENT' && a.resultJson)
          .map(a => redactSensitiveData(safeJsonParse(a.resultJson, null)));

        const downloads = task.actions
          .filter(a => a.actionType === 'DOWNLOAD_FILE' && a.resultJson)
          .map(a => safeJsonParse(a.resultJson, null));

        const summary = {
          objective: task.objective,
          targetUrl: task.targetUrl,
          finalStatus,
          completedCount: task.actions.filter(a => a.status === 'COMPLETED').length,
          failedCount: task.actions.filter(a => a.status === 'FAILED').length,
          blockedCount: task.actions.filter(a => a.status === 'BLOCKED').length,
          anyBlocked,
          extractedContents,
          downloads
        };

        // Persist encrypted auth state snapshot after task finishes
        const rawState = await this.engine.getSessionStateSnapshot(task.sessionId);
        if (rawState) {
          const enc = encryptAuthState(rawState);
          await this.prisma.browserSession.update({
            where: { id: task.sessionId },
            data: enc
          });
        }

        await this.prisma.browserTask.update({
          where: { id: taskId },
          data: {
            status: finalStatus,
            summaryJson: JSON.stringify(summary),
            completedAt: new Date()
          }
        });

        await this._logEvent({
          taskId,
          sessionId: task.sessionId,
          eventType: finalStatus === 'COMPLETED' ? 'TASK_COMPLETED' : 'TASK_FAILED',
          message: `Browser task ${finalStatus.toLowerCase()}: ${summary.completedCount} completed, ${summary.failedCount} failed, ${summary.blockedCount} blocked.`
        });

        const finalized = await this.getTask(taskId);
        this._emit('task_updated', { task: finalized });
        this._notifyIdle(taskId, finalized);
        return finalized;
      }

      const rawPayload = safeJsonParse(nextAction.payloadJson, {});
      const allowlistRows = await this.getAllowlist();
      const allowedDomains = allowlistRows.map(r => r.domain);

      const isPreApproved =
        approvedActionIds.has(nextAction.id) ||
        task.approvals.some(ap => ap.actionId === nextAction.id && ap.status === 'APPROVED');

      if (!isPreApproved) {
        let estimatedBytes = null;
        if (nextAction.actionType === 'DOWNLOAD_FILE') {
          estimatedBytes = await this.engine.probeDownloadSize(nextAction.target);
        }

        const gate = evaluateActionPermission({
          action: {
            actionType: nextAction.actionType,
            target: nextAction.target,
            reason: nextAction.reason,
            payload: rawPayload
          },
          currentUrl: task.session?.currentUrl || task.targetUrl,
          allowedDomains,
          maxAutoDownloadBytes: this.maxAutoDownloadBytes,
          estimatedDownloadBytes: estimatedBytes
        });

        if (gate.requiresApproval) {
          await this.prisma.browserApproval.create({
            data: {
              taskId,
              actionId: nextAction.id,
              category: gate.category,
              reason: gate.reason,
              previewJson: JSON.stringify(
                redactSensitiveData({
                  actionType: nextAction.actionType,
                  target: nextAction.target,
                  reason: nextAction.reason,
                  payload: rawPayload
                })
              ),
              status: 'PENDING'
            }
          });

          await this.prisma.browserAction.update({
            where: { id: nextAction.id },
            data: {
              status: 'AWAITING_APPROVAL',
              requiresApproval: true,
              approvalReason: gate.reason
            }
          });

          await this.prisma.browserTask.update({
            where: { id: taskId },
            data: { status: 'AWAITING_APPROVAL' }
          });

          await this._logEvent({
            taskId,
            sessionId: task.sessionId,
            eventType: 'APPROVAL_REQUESTED',
            message: `Paused before ${nextAction.actionType}: ${gate.reason}`,
            metadata: { actionId: nextAction.id, category: gate.category }
          });

          const paused = await this.getTask(taskId);
          this._emit('task_updated', { task: paused });
          this._notifyIdle(taskId, paused);
          return paused;
        }
      }

      // Execute action with bounded retries for transient errors
      await this.prisma.browserAction.update({
        where: { id: nextAction.id },
        data: { status: 'RUNNING' }
      });
      await this._logEvent({
        taskId,
        sessionId: task.sessionId,
        eventType: 'ACTION_STARTED',
        message: `${nextAction.actionType} -> ${nextAction.target} (${nextAction.reason})`,
        metadata: { actionId: nextAction.id }
      });
      this._emit('task_updated', { task: await this.getTask(taskId) });

      let succeeded = false;
      for (let attempt = 1; attempt <= nextAction.maxAttempts; attempt += 1) {
        await this.prisma.browserAction.update({
          where: { id: nextAction.id },
          data: { attempts: attempt }
        });

        try {
          const result = await this.engine.executeAction({
            sessionId: session.id,
            taskId,
            stepIndex: nextAction.stepIndex,
            action: {
              actionType: nextAction.actionType,
              target: nextAction.target,
              reason: nextAction.reason,
              payload: rawPayload
            },
            maxAutoDownloadBytes: this.maxAutoDownloadBytes,
            approved: isPreApproved
          });

          const cleanResult = redactSensitiveData(result);
          await this.prisma.browserAction.update({
            where: { id: nextAction.id },
            data: {
              status: 'COMPLETED',
              screenshotPath: result.screenshotFilename || null,
              resultJson: JSON.stringify(cleanResult),
              completedAt: new Date()
            }
          });

          if (result.url || result.title) {
            await this.prisma.browserSession.update({
              where: { id: task.sessionId },
              data: {
                currentUrl: result.url || task.session?.currentUrl,
                currentTitle: result.title || task.session?.currentTitle
              }
            });
          }

          await this._logEvent({
            taskId,
            sessionId: task.sessionId,
            eventType: 'ACTION_COMPLETED',
            message: `Completed ${nextAction.actionType} on ${nextAction.target}.`,
            metadata: { actionId: nextAction.id, screenshotFilename: result.screenshotFilename || null }
          });

          succeeded = true;
          break;
        } catch (error) {
          if (error instanceof CaptchaDetectedError) {
            await this.prisma.browserAction.update({
              where: { id: nextAction.id },
              data: {
                status: 'AWAITING_APPROVAL',
                screenshotPath: error.screenshotFilename || null,
                errorMessage: error.message
              }
            });
            await this.prisma.browserTask.update({
              where: { id: taskId },
              data: { status: 'PAUSED_CAPTCHA', errorMessage: error.message }
            });
            await this._logEvent({
              taskId,
              sessionId: task.sessionId,
              eventType: 'CAPTCHA_DETECTED',
              message: error.message,
              metadata: { actionId: nextAction.id, screenshotFilename: error.screenshotFilename }
            });
            const paused = await this.getTask(taskId);
            this._emit('task_updated', { task: paused });
            this._notifyIdle(taskId, paused);
            return paused;
          }

          if (error instanceof DownloadSizeExceededError) {
            await this.prisma.browserApproval.create({
              data: {
                taskId,
                actionId: nextAction.id,
                category: 'LARGE_DOWNLOAD',
                reason: error.message,
                previewJson: JSON.stringify({
                  actionType: 'DOWNLOAD_FILE',
                  target: nextAction.target,
                  bytes: error.bytes,
                  threshold: error.threshold
                }),
                status: 'PENDING'
              }
            });
            await this.prisma.browserAction.update({
              where: { id: nextAction.id },
              data: {
                status: 'AWAITING_APPROVAL',
                requiresApproval: true,
                approvalReason: error.message
              }
            });
            await this.prisma.browserTask.update({
              where: { id: taskId },
              data: { status: 'AWAITING_APPROVAL' }
            });
            await this._logEvent({
              taskId,
              sessionId: task.sessionId,
              eventType: 'APPROVAL_REQUESTED',
              message: error.message
            });
            const paused = await this.getTask(taskId);
            this._emit('task_updated', { task: paused });
            this._notifyIdle(taskId, paused);
            return paused;
          }

          const isPolicyBlock =
            error instanceof RobotsDisallowedError ||
            error instanceof AccessRestrictedError ||
            error?.nonRetryable;

          if (isPolicyBlock) {
            await this.prisma.browserAction.update({
              where: { id: nextAction.id },
              data: {
                status: 'BLOCKED',
                errorMessage: error.message,
                completedAt: new Date()
              }
            });
            await this._logEvent({
              taskId,
              sessionId: task.sessionId,
              eventType: error instanceof RobotsDisallowedError ? 'ROBOTS_DISALLOWED' : 'PERMISSION_BLOCKED',
              message: error.message,
              metadata: { actionId: nextAction.id }
            });
            break;
          }

          if (attempt < nextAction.maxAttempts) {
            await this._logEvent({
              taskId,
              sessionId: task.sessionId,
              eventType: 'ACTION_RETRY',
              message: `Retrying ${nextAction.actionType} (attempt ${attempt}/${nextAction.maxAttempts}): ${error.message}`
            });
            await new Promise(r => setTimeout(r, this.retryBaseDelayMs * Math.pow(2, attempt - 1)));
          } else {
            await this.prisma.browserAction.update({
              where: { id: nextAction.id },
              data: {
                status: 'FAILED',
                errorMessage: redactSensitiveData(error.message),
                completedAt: new Date()
              }
            });
            await this._logEvent({
              taskId,
              sessionId: task.sessionId,
              eventType: 'ACTION_FAILED',
              message: `Action ${nextAction.actionType} failed after ${attempt} attempts: ${error.message}`,
              metadata: { actionId: nextAction.id }
            });
          }
        }
      }

      this._emit('task_updated', { task: await this.getTask(taskId) });
      if (!succeeded && nextAction.actionType === 'NAVIGATE') {
        // Skip remaining actions on the page if navigation itself failed or was blocked
        await this.prisma.browserAction.updateMany({
          where: { taskId, status: 'PENDING' },
          data: { status: 'SKIPPED', errorMessage: 'Skipped because navigation did not succeed.' }
        });
      }
    }
  }

  async decideApproval({ taskId, approvalId, decision, note = null }) {
    const approval = await this.prisma.browserApproval.findFirst({
      where: { id: approvalId, taskId }
    });
    if (!approval) return null;
    if (approval.status !== 'PENDING') {
      throw new BrowserError(409, 'APPROVAL_ALREADY_DECIDED', `Approval is already ${approval.status}.`);
    }

    const now = new Date();
    await this.prisma.browserApproval.update({
      where: { id: approvalId },
      data: { status: decision, decisionNote: note || null, decidedAt: now }
    });

    if (decision === 'APPROVED') {
      // If UNLISTED_DOMAIN was approved, keep approval scoped to this action (without permanently mutating allowlist unless user adds it)
      await this.prisma.browserAction.update({
        where: { id: approval.actionId },
        data: { status: 'PENDING' }
      });
      await this.prisma.browserTask.update({
        where: { id: taskId },
        data: { status: 'RUNNING' }
      });
      await this._logEvent({
        taskId,
        eventType: 'APPROVAL_GRANTED',
        message: `Operator approved action: ${approval.reason}`,
        metadata: { approvalId, category: approval.category }
      });
      this._startTaskRunner(taskId, new Set([approval.actionId]));
      return this.getTask(taskId);
    }

    await this.prisma.browserAction.update({
      where: { id: approval.actionId },
      data: {
        status: 'BLOCKED',
        errorMessage: note || `Blocked by operator rejection: ${approval.reason}`,
        completedAt: now
      }
    });
    await this._logEvent({
      taskId,
      eventType: 'APPROVAL_REJECTED',
      message: `Operator rejected action: ${approval.reason}`,
      metadata: { approvalId, category: approval.category }
    });

    // Resume loop so remaining non-dependent steps (or clean summary) finalize
    this._startTaskRunner(taskId);
    return this.getTask(taskId);
  }

  async resumeAfterCaptcha(taskId) {
    const task = await this.prisma.browserTask.findUnique({
      where: { id: taskId },
      include: { actions: { orderBy: { stepIndex: 'asc' } } }
    });
    if (!task) return null;

    await this.prisma.browserAction.updateMany({
      where: { taskId, status: 'AWAITING_APPROVAL' },
      data: { status: 'PENDING' }
    });
    await this.prisma.browserTask.update({
      where: { id: taskId },
      data: { status: 'RUNNING', errorMessage: null }
    });
    await this._logEvent({
      taskId,
      sessionId: task.sessionId,
      eventType: 'CAPTCHA_RESUMED',
      message: 'Operator resumed task after CAPTCHA pause.'
    });
    this._startTaskRunner(taskId);
    return this.getTask(taskId);
  }

  async cancelTask(taskId) {
    const task = await this.prisma.browserTask.findUnique({ where: { id: taskId } });
    if (!task) return null;

    const now = new Date();
    await this.prisma.browserTask.update({
      where: { id: taskId },
      data: { status: 'CANCELLED', completedAt: now }
    });
    await this.prisma.browserAction.updateMany({
      where: { taskId, status: { in: ['PENDING', 'RUNNING', 'AWAITING_APPROVAL'] } },
      data: { status: 'BLOCKED', errorMessage: 'Cancelled by operator.', completedAt: now }
    });
    await this.prisma.browserApproval.updateMany({
      where: { taskId, status: 'PENDING' },
      data: { status: 'REJECTED', decisionNote: 'Task cancelled', decidedAt: now }
    });
    await this._logEvent({
      taskId,
      sessionId: task.sessionId,
      eventType: 'TASK_CANCELLED',
      message: 'Browser task cancelled by operator.'
    });
    const updated = await this.getTask(taskId);
    this._emit('task_updated', { task: updated });
    this._notifyIdle(taskId, updated);
    return updated;
  }

  async resolveScreenshotFile(filename) {
    if (typeof filename !== 'string' || !/^[a-zA-Z0-9._-]+\.png$/.test(filename)) {
      throw new BrowserError(400, 'INVALID_SCREENSHOT_NAME', 'Invalid screenshot filename.');
    }
    const full = path.resolve(this.screenshotsDir, filename);
    if (!full.startsWith(this.screenshotsDir + path.sep)) {
      throw new BrowserError(403, 'FORBIDDEN_PATH', 'Access denied.');
    }
    await fs.access(full);
    return full;
  }

  /**
   * Executes a direct operator-commanded navigation (e.g. "Open Gmail", "Open GitHub",
   * "Search Google for ..."). Enforces SSRF/protocol validation, robots.txt, and CAPTCHA
   * detection while recording full session, task, screenshot, and audit state in Prisma.
   */
  async openInteractiveUrl({
    targetUrl,
    instruction = '',
    searchQuery = null,
    headless = process.env.ULTRON_HEADLESS_BROWSER === '1'
  }) {
    const validated = validateNavigationUrl(targetUrl);
    const normalizedUrl = validated.toString();

    let sessionRow = await this.prisma.browserSession.findFirst({
      where: { status: 'ACTIVE', headless: Boolean(headless) },
      orderBy: { updatedAt: 'desc' }
    });
    const session = sessionRow
      ? await this.ensureActiveSession(sessionRow.id, Boolean(headless))
      : await this.createSession({ name: 'ULTRON Interactive Browser', headless: Boolean(headless) });

    const objective = instruction || `Open ${normalizedUrl}`;
    const created = await this.prisma.browserTask.create({
      data: {
        sessionId: session.id,
        instruction: String(redactSensitiveData(objective)),
        targetUrl: normalizedUrl,
        objective,
        status: 'RUNNING',
        startedAt: new Date(),
        planJson: JSON.stringify({ objective, targetUrl: normalizedUrl, operatorAuthorized: true })
      }
    });

    const actionRow = await this.prisma.browserAction.create({
      data: {
        taskId: created.id,
        sessionId: session.id,
        stepIndex: 0,
        actionType: 'NAVIGATE',
        target: normalizedUrl,
        reason: searchQuery ? `Open Google search for "${searchQuery}"` : `Operator-authorized navigation to ${normalizedUrl}`,
        payloadJson: JSON.stringify(searchQuery ? { searchQuery } : {}),
        status: 'RUNNING',
        attempts: 1,
        maxAttempts: 1,
        requiresApproval: false
      }
    });

    await this._logEvent({
      taskId: created.id,
      sessionId: session.id,
      eventType: 'OPERATOR_AUTHORIZED',
      message: `Operator-initiated browser navigation to ${normalizedUrl}.`
    });

    try {
      let result = await this.engine.executeAction({
        sessionId: session.id,
        taskId: created.id,
        stepIndex: 0,
        action: {
          actionType: 'NAVIGATE',
          target: normalizedUrl,
          reason: objective,
          payload: {}
        },
        maxAutoDownloadBytes: this.maxAutoDownloadBytes,
        approved: true
      });

      if (searchQuery) {
        const entry = this.engine.contexts.get(session.id);
        const page = entry?.page;
        if (page) {
          const searchInput = page.locator('textarea[name="q"], input[name="q"]').first();
          await searchInput.waitFor({ state: 'visible', timeout: 5000 });
          await searchInput.fill(searchQuery);
          await searchInput.press('Enter');
          await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
          await page.waitForTimeout(800);
          const captcha = await this.engine.executeAction({
            sessionId: session.id,
            taskId: created.id,
            stepIndex: 1,
            action: { actionType: 'SCREENSHOT', target: 'viewport', reason: 'Verify search results', payload: {} },
            maxAutoDownloadBytes: this.maxAutoDownloadBytes,
            approved: true
          }).catch(() => null);
          result = {
            url: page.url(),
            title: await page.title(),
            httpStatus: result.httpStatus,
            screenshotFilename: captcha?.screenshotFilename || result.screenshotFilename
          };
        }
      }

      const rawState = await this.engine.getSessionStateSnapshot(session.id);
      const enc = rawState ? encryptAuthState(rawState) : {};
      await this.prisma.browserSession.update({
        where: { id: session.id },
        data: {
          currentUrl: result.url || normalizedUrl,
          currentTitle: result.title || '',
          ...enc
        }
      });

      await this.prisma.browserAction.update({
        where: { id: actionRow.id },
        data: {
          status: 'COMPLETED',
          screenshotPath: result.screenshotFilename || null,
          resultJson: JSON.stringify(redactSensitiveData(result)),
          completedAt: new Date()
        }
      });

      const summary = {
        objective,
        targetUrl: normalizedUrl,
        finalUrl: result.url || normalizedUrl,
        title: result.title || '',
        finalStatus: 'COMPLETED'
      };
      await this.prisma.browserTask.update({
        where: { id: created.id },
        data: {
          status: 'COMPLETED',
          summaryJson: JSON.stringify(summary),
          completedAt: new Date()
        }
      });

      await this._logEvent({
        taskId: created.id,
        sessionId: session.id,
        eventType: 'TASK_COMPLETED',
        message: `Opened ${result.url || normalizedUrl}${result.title ? ` (${result.title})` : ''}.`
      });
      this.recordActivity?.('browser', `Opened ${result.url || normalizedUrl}`);
      this._emit('task_updated', { task: await this.getTask(created.id) });

      return {
        ok: true,
        verified: true,
        status: 'COMPLETED',
        sessionId: session.id,
        taskId: created.id,
        url: result.url || normalizedUrl,
        title: result.title || '',
        httpStatus: result.httpStatus,
        screenshotUrl: result.screenshotFilename ? `/api/browser/screenshots/${result.screenshotFilename}` : null
      };
    } catch (error) {
      const isCaptcha = error instanceof CaptchaDetectedError;
      const isBlocked = error instanceof RobotsDisallowedError || error instanceof AccessRestrictedError || error?.nonRetryable;
      const taskStatus = isCaptcha ? 'PAUSED_CAPTCHA' : 'FAILED';
      const actionStatus = isCaptcha ? 'AWAITING_APPROVAL' : (isBlocked ? 'BLOCKED' : 'FAILED');

      await this.prisma.browserAction.update({
        where: { id: actionRow.id },
        data: {
          status: actionStatus,
          screenshotPath: error?.screenshotFilename || null,
          errorMessage: redactSensitiveData(error.message),
          completedAt: isCaptcha ? null : new Date()
        }
      });
      await this.prisma.browserTask.update({
        where: { id: created.id },
        data: {
          status: taskStatus,
          errorMessage: redactSensitiveData(error.message),
          completedAt: isCaptcha ? null : new Date()
        }
      });
      await this._logEvent({
        taskId: created.id,
        sessionId: session.id,
        eventType: isCaptcha ? 'CAPTCHA_DETECTED' : 'ACTION_FAILED',
        message: error.message
      });
      this._emit('task_updated', { task: await this.getTask(created.id) });

      return {
        ok: false,
        verified: false,
        status: taskStatus,
        captchaDetected: isCaptcha,
        blocked: isBlocked,
        sessionId: session.id,
        taskId: created.id,
        url: normalizedUrl,
        screenshotUrl: error?.screenshotFilename ? `/api/browser/screenshots/${error.screenshotFilename}` : null,
        error: error.message
      };
    }
  }
}
