export class TaskScheduler {
  constructor({
    prisma,
    planner,
    executor,
    pollIntervalMs = 15_000,
    recordActivity = null
  }) {
    this.prisma = prisma;
    this.planner = planner;
    this.executor = executor;
    this.pollIntervalMs = pollIntervalMs;
    this.recordActivity = recordActivity;
    this.timer = null;
    this.running = false;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runDueTasks();
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async listSchedules() {
    return this.prisma.scheduledTask.findMany({ orderBy: { createdAt: 'desc' } });
  }

  async createSchedule({ name, instruction, intervalMinutes = 60, enabled = true, startImmediately = false }) {
    const cleanInterval = Math.max(1, Math.min(43_200, Number(intervalMinutes) || 60));
    const nextRunAt = startImmediately
      ? new Date()
      : new Date(Date.now() + cleanInterval * 60_000);

    return this.prisma.scheduledTask.create({
      data: {
        name: String(name).trim(),
        instruction: String(instruction).trim(),
        intervalMinutes: cleanInterval,
        enabled: Boolean(enabled),
        nextRunAt
      }
    });
  }

  async toggleSchedule(id, enabled) {
    const data = { enabled: Boolean(enabled) };
    if (enabled) {
      const row = await this.prisma.scheduledTask.findUnique({ where: { id } });
      if (row && row.nextRunAt <= new Date()) {
        data.nextRunAt = new Date(Date.now() + row.intervalMinutes * 60_000);
      }
    }
    return this.prisma.scheduledTask.update({ where: { id }, data });
  }

  async deleteSchedule(id) {
    return this.prisma.scheduledTask.delete({ where: { id } });
  }

  async runDueTasks() {
    if (this.running) return [];
    this.running = true;
    const executed = [];

    try {
      const now = new Date();
      const due = await this.prisma.scheduledTask.findMany({
        where: { enabled: true, nextRunAt: { lte: now } },
        orderBy: { nextRunAt: 'asc' }
      });

      for (const task of due) {
        const nextRunAt = new Date(Date.now() + task.intervalMinutes * 60_000);
        try {
          const planned = await this.planner.planInstruction(task.instruction);
          const created = await this.executor.createPlan(planned);
          const result = await this.executor.executePlan(created.id);

          await this.prisma.scheduledTask.update({
            where: { id: task.id },
            data: {
              lastRunAt: new Date(),
              nextRunAt,
              lastStatus: result.status,
              lastError: null,
              runCount: { increment: 1 }
            }
          });
          this.recordActivity?.('schedule', `Scheduled mission "${task.name}" ran -> ${result.status}`);
          executed.push({ id: task.id, status: result.status, planId: created.id });
        } catch (error) {
          await this.prisma.scheduledTask.update({
            where: { id: task.id },
            data: {
              lastRunAt: new Date(),
              nextRunAt,
              lastStatus: 'FAILED',
              lastError: error.message
            }
          });
          this.recordActivity?.('schedule', `Scheduled mission "${task.name}" failed: ${error.message}`);
          executed.push({ id: task.id, status: 'FAILED', error: error.message });
        }
      }
    } finally {
      this.running = false;
    }

    return executed;
  }
}
