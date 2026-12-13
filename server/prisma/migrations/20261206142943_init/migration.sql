-- CreateTable
CREATE TABLE "TaskPlan" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "instruction" TEXT NOT NULL,
    "objective" TEXT NOT NULL,
    "intentType" TEXT NOT NULL,
    "complexity" TEXT NOT NULL,
    "executionMode" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "extractedInfoJson" TEXT NOT NULL,
    "contextSnapshotJson" TEXT,
    "cancelRequested" BOOLEAN NOT NULL DEFAULT false,
    "errorSummary" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "startedAt" DATETIME,
    "completedAt" DATETIME
);

-- CreateTable
CREATE TABLE "TaskStep" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "planId" TEXT NOT NULL,
    "stepKey" TEXT NOT NULL,
    "orderIndex" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "taskType" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "executionMode" TEXT NOT NULL,
    "requiresApproval" BOOLEAN NOT NULL DEFAULT false,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "inputJson" TEXT NOT NULL,
    "resultJson" TEXT,
    "errorJson" TEXT,
    "queueJobId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "startedAt" DATETIME,
    "completedAt" DATETIME,
    CONSTRAINT "TaskStep_planId_fkey" FOREIGN KEY ("planId") REFERENCES "TaskPlan" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TaskDependency" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "stepId" TEXT NOT NULL,
    "dependsOnStepId" TEXT NOT NULL,
    CONSTRAINT "TaskDependency_stepId_fkey" FOREIGN KEY ("stepId") REFERENCES "TaskStep" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TaskDependency_dependsOnStepId_fkey" FOREIGN KEY ("dependsOnStepId") REFERENCES "TaskStep" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TaskAttempt" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "stepId" TEXT NOT NULL,
    "attemptNumber" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "workerMode" TEXT NOT NULL,
    "errorType" TEXT,
    "errorMessage" TEXT,
    "errorDetailsJson" TEXT,
    "outputJson" TEXT,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME,
    CONSTRAINT "TaskAttempt_stepId_fkey" FOREIGN KEY ("stepId") REFERENCES "TaskStep" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TaskApproval" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "planId" TEXT NOT NULL,
    "stepId" TEXT NOT NULL,
    "actionSummary" TEXT NOT NULL,
    "payloadPreviewJson" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "decisionNote" TEXT,
    "decidedBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" DATETIME,
    CONSTRAINT "TaskApproval_planId_fkey" FOREIGN KEY ("planId") REFERENCES "TaskPlan" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TaskApproval_stepId_fkey" FOREIGN KEY ("stepId") REFERENCES "TaskStep" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TaskHistoryEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "planId" TEXT NOT NULL,
    "stepId" TEXT,
    "eventType" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "metadataJson" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TaskHistoryEvent_planId_fkey" FOREIGN KEY ("planId") REFERENCES "TaskPlan" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TaskHistoryEvent_stepId_fkey" FOREIGN KEY ("stepId") REFERENCES "TaskStep" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "TaskStep_planId_orderIndex_idx" ON "TaskStep"("planId", "orderIndex");

-- CreateIndex
CREATE UNIQUE INDEX "TaskStep_planId_stepKey_key" ON "TaskStep"("planId", "stepKey");

-- CreateIndex
CREATE UNIQUE INDEX "TaskDependency_stepId_dependsOnStepId_key" ON "TaskDependency"("stepId", "dependsOnStepId");

-- CreateIndex
CREATE INDEX "TaskAttempt_stepId_attemptNumber_idx" ON "TaskAttempt"("stepId", "attemptNumber");

-- CreateIndex
CREATE INDEX "TaskApproval_planId_status_idx" ON "TaskApproval"("planId", "status");

-- CreateIndex
CREATE INDEX "TaskHistoryEvent_planId_createdAt_idx" ON "TaskHistoryEvent"("planId", "createdAt");
