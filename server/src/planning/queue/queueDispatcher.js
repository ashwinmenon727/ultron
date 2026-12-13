import { Queue, Worker, UnrecoverableError } from 'bullmq';
import Redis from 'ioredis';

const DEFAULT_REDIS_URL = 'redis://127.0.0.1:6379';
const QUEUE_NAME = 'ultron-tasks';

export class QueueDispatcher {
  constructor({ redisUrl = process.env.REDIS_URL || DEFAULT_REDIS_URL, disableRedis = process.env.DISABLE_REDIS === 'true' } = {}) {
    this.redisUrl = redisUrl;
    this.disableRedis = disableRedis;
    this.mode = 'LOCAL_QUEUE_FALLBACK';
    this.redisConnected = false;
    this.connection = null;
    this.queue = null;
    this.worker = null;
    this.stepHandlers = new Map();
    this.activeControllers = new Map();
    this.localTimers = new Map();
    this.initialized = false;
  }

  async init() {
    if (this.initialized) return;
    this.initialized = true;

    if (this.disableRedis) {
      this.mode = 'LOCAL_QUEUE_FALLBACK';
      this.redisConnected = false;
      return;
    }

    const probe = new Redis(this.redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
      connectTimeout: 1000,
      retryStrategy: () => null
    });
    probe.on('error', () => {
      // Suppress unhandled error events when probing optional local Redis
    });

    try {
      await probe.connect();
      const pong = await probe.ping();
      if (pong !== 'PONG') {
        throw new Error('Unexpected Redis ping response');
      }
      await probe.quit();

      this.connection = new Redis(this.redisUrl, {
        maxRetriesPerRequest: null
      });
      this.connection.on('error', err => {
        console.error('[ULTRON QUEUE] Redis connection error:', err.message);
      });

      this.queue = new Queue(QUEUE_NAME, { connection: this.connection });
      this.worker = new Worker(
        QUEUE_NAME,
        async job => {
          const handler = this.stepHandlers.get(job.data.stepId);
          if (!handler) {
            throw new UnrecoverableError(`No active handler registered for step ${job.data.stepId}`);
          }
          const controller = new AbortController();
          this.activeControllers.set(job.data.stepId, controller);
          try {
            return await handler({
              attemptNumber: job.attemptsMade + 1,
              workerMode: 'BULLMQ',
              signal: controller.signal
            });
          } catch (error) {
            if (error?.errorType === 'PERMANENT' || error?.errorType === 'CANCELLED') {
              throw new UnrecoverableError(error.message);
            }
            throw error;
          } finally {
            this.activeControllers.delete(job.data.stepId);
          }
        },
        {
          connection: this.connection,
          concurrency: 2
        }
      );

      this.mode = 'BULLMQ';
      this.redisConnected = true;
    } catch {
      try {
        probe.disconnect();
      } catch {
        // ignore
      }
      this.mode = 'LOCAL_QUEUE_FALLBACK';
      this.redisConnected = false;
      console.warn('[ULTRON QUEUE] Redis unavailable; queued tasks will use local async fallback runner.');
    }
  }

  getStatus() {
    return {
      mode: this.mode,
      redisConnected: this.redisConnected,
      redisUrl: this.disableRedis ? null : this.redisUrl,
      queueName: QUEUE_NAME,
      activeJobs: this.activeControllers.size
    };
  }

  async enqueueStep({
    planId,
    stepId,
    maxAttempts = 3,
    backoffDelayMs = 250,
    runAttempt,
    onTerminalFailure,
    onSuccess
  }) {
    await this.init();

    if (this.mode === 'BULLMQ' && this.queue) {
      this.stepHandlers.set(stepId, async ({ attemptNumber, workerMode, signal }) => {
        try {
          const result = await runAttempt({ attemptNumber, workerMode, signal });
          this.stepHandlers.delete(stepId);
          await onSuccess?.(result);
          return result;
        } catch (error) {
          const isFinal =
            error?.errorType === 'PERMANENT' ||
            error?.errorType === 'CANCELLED' ||
            attemptNumber >= maxAttempts;
          if (isFinal) {
            this.stepHandlers.delete(stepId);
            await onTerminalFailure?.(error);
          }
          throw error;
        }
      });

      const job = await this.queue.add(
        'execute-step',
        { planId, stepId },
        {
          jobId: `${stepId}-${Date.now()}`,
          attempts: maxAttempts,
          backoff: { type: 'exponential', delay: backoffDelayMs },
          removeOnComplete: true,
          removeOnFail: true
        }
      );

      return {
        queueJobId: String(job.id),
        workerMode: 'BULLMQ'
      };
    }

    // Local async queue runner with identical exponential backoff & cancellation semantics
    const localJobId = `local-${stepId}-${Date.now()}`;
    const controller = new AbortController();
    this.activeControllers.set(stepId, controller);

    const runLocalLoop = async () => {
      try {
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          if (controller.signal.aborted) {
            return;
          }
          try {
            const result = await runAttempt({
              attemptNumber: attempt,
              workerMode: 'LOCAL_QUEUE_FALLBACK',
              signal: controller.signal
            });
            await onSuccess?.(result);
            return;
          } catch (error) {
            const nonRetryable =
              error?.errorType === 'PERMANENT' ||
              error?.errorType === 'CANCELLED' ||
              controller.signal.aborted ||
              attempt >= maxAttempts;

            if (nonRetryable) {
              await onTerminalFailure?.(error);
              return;
            }

            const delay = backoffDelayMs * Math.pow(2, attempt - 1);
            await new Promise((resolve, reject) => {
              const timer = setTimeout(() => {
                this.localTimers.delete(stepId);
                resolve();
              }, delay);
              this.localTimers.set(stepId, { timer, reject });
            });
          }
        }
      } catch {
        // Cancelled during backoff sleep
      } finally {
        this.activeControllers.delete(stepId);
        this.localTimers.delete(stepId);
      }
    };

    queueMicrotask(() => {
      void runLocalLoop();
    });

    return {
      queueJobId: localJobId,
      workerMode: 'LOCAL_QUEUE_FALLBACK'
    };
  }

  async cancelStep(stepId) {
    this.stepHandlers.delete(stepId);

    const controller = this.activeControllers.get(stepId);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(stepId);
    }

    const pendingSleep = this.localTimers.get(stepId);
    if (pendingSleep) {
      clearTimeout(pendingSleep.timer);
      pendingSleep.reject(new Error('Cancelled'));
      this.localTimers.delete(stepId);
    }

    if (this.queue) {
      try {
        const jobs = await this.queue.getJobs(['waiting', 'delayed', 'paused']);
        for (const job of jobs) {
          if (job?.data?.stepId === stepId) {
            await job.remove();
          }
        }
      } catch {
        // ignore queue cleanup errors during cancellation
      }
    }
  }

  async close() {
    for (const stepId of [...this.activeControllers.keys()]) {
      await this.cancelStep(stepId);
    }
    if (this.worker) {
      await this.worker.close();
      this.worker = null;
    }
    if (this.queue) {
      await this.queue.close();
      this.queue = null;
    }
    if (this.connection) {
      this.connection.disconnect();
      this.connection = null;
    }
  }
}
