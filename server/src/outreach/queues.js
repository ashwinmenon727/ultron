import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';

export const OUTREACH_QUEUE_NAMES = [
  'outreach-discovery',
  'outreach-scoring',
  'outreach-generation',
  'outreach-submission',
  'outreach-sending',
  'outreach-replies'
];

export class OutreachQueueTopology {
  constructor({
    redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379',
    disableRedis = process.env.DISABLE_REDIS === 'true'
  } = {}) {
    this.redisUrl = redisUrl;
    this.disableRedis = disableRedis;
    this.mode = 'LOCAL_FALLBACK';
    this.redisConnected = false;
    this.connection = null;
    this.queues = new Map();
    this.workers = new Map();
    this.handlers = new Map();
    this.initialized = false;
  }

  registerProcessor(queueName, handler) {
    this.handlers.set(queueName, handler);
  }

  async init() {
    if (this.initialized) return;
    this.initialized = true;

    if (this.disableRedis) {
      this.mode = 'LOCAL_FALLBACK';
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
    probe.on('error', () => {});

    try {
      await probe.connect();
      const pong = await probe.ping();
      if (pong !== 'PONG') throw new Error('Unexpected Redis ping');
      await probe.quit();

      this.connection = new Redis(this.redisUrl, { maxRetriesPerRequest: null });
      this.connection.on('error', err => {
        console.error('[ULTRON OUTREACH QUEUE] Redis error:', err.message);
      });

      for (const name of OUTREACH_QUEUE_NAMES) {
        const queue = new Queue(name, { connection: this.connection });
        const worker = new Worker(
          name,
          async job => {
            const fn = this.handlers.get(name);
            if (!fn) return { skipped: true };
            return fn(job.data);
          },
          { connection: this.connection, concurrency: 2 }
        );
        this.queues.set(name, queue);
        this.workers.set(name, worker);
      }

      this.mode = 'BULLMQ';
      this.redisConnected = true;
    } catch {
      try {
        probe.disconnect();
      } catch {
        // ignore
      }
      this.mode = 'LOCAL_FALLBACK';
      this.redisConnected = false;
    }
  }

  async enqueue(queueName, payload, { delayMs = 0, attempts = 3 } = {}) {
    await this.init();

    if (this.mode === 'BULLMQ' && this.queues.has(queueName)) {
      const queue = this.queues.get(queueName);
      const job = await queue.add(queueName, payload, {
        delay: delayMs,
        attempts,
        backoff: { type: 'exponential', delay: 500 },
        removeOnComplete: true,
        removeOnFail: 50
      });
      return { queued: true, mode: 'BULLMQ', jobId: String(job.id) };
    }

    const handler = this.handlers.get(queueName);
    if (handler) {
      const run = () => {
        void Promise.resolve().then(() => handler(payload)).catch(err => {
          console.error(`[ULTRON OUTREACH LOCAL WORKER ${queueName}]`, err.message);
        });
      };
      if (delayMs > 0) {
        const t = setTimeout(run, delayMs);
        t.unref();
      } else {
        queueMicrotask(run);
      }
    }
    return { queued: true, mode: 'LOCAL_FALLBACK', jobId: `local-${queueName}-${Date.now()}` };
  }

  getTopologyStatus() {
    return {
      mode: this.mode,
      redisConnected: this.redisConnected,
      queues: OUTREACH_QUEUE_NAMES
    };
  }

  async close() {
    for (const worker of this.workers.values()) {
      await worker.close();
    }
    for (const queue of this.queues.values()) {
      await queue.close();
    }
    this.workers.clear();
    this.queues.clear();
    if (this.connection) {
      this.connection.disconnect();
      this.connection = null;
    }
  }
}
