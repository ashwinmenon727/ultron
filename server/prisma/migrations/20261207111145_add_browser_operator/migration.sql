-- CreateTable
CREATE TABLE "BrowserAllowlistDomain" (
    "domain" TEXT NOT NULL PRIMARY KEY,
    "addedBy" TEXT NOT NULL DEFAULT 'operator',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "BrowserSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "profileDir" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "headless" BOOLEAN NOT NULL DEFAULT true,
    "currentUrl" TEXT,
    "currentTitle" TEXT,
    "encryptedAuthState" TEXT,
    "authStateIv" TEXT,
    "authStateTag" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "closedAt" DATETIME
);

-- CreateTable
CREATE TABLE "BrowserTask" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionId" TEXT NOT NULL,
    "instruction" TEXT NOT NULL,
    "targetUrl" TEXT NOT NULL,
    "objective" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "planJson" TEXT NOT NULL,
    "summaryJson" TEXT,
    "errorMessage" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "startedAt" DATETIME,
    "completedAt" DATETIME,
    CONSTRAINT "BrowserTask_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "BrowserSession" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "BrowserAction" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "taskId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "stepIndex" INTEGER NOT NULL,
    "actionType" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "payloadJson" TEXT NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "requiresApproval" BOOLEAN NOT NULL DEFAULT false,
    "approvalReason" TEXT,
    "screenshotPath" TEXT,
    "resultJson" TEXT,
    "errorMessage" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "completedAt" DATETIME,
    CONSTRAINT "BrowserAction_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "BrowserTask" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "BrowserAction_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "BrowserSession" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "BrowserApproval" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "taskId" TEXT NOT NULL,
    "actionId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "previewJson" TEXT NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "decisionNote" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" DATETIME,
    CONSTRAINT "BrowserApproval_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "BrowserTask" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "BrowserApproval_actionId_fkey" FOREIGN KEY ("actionId") REFERENCES "BrowserAction" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "BrowserEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "taskId" TEXT,
    "sessionId" TEXT,
    "eventType" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "metadataJson" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BrowserEvent_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "BrowserTask" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "BrowserEvent_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "BrowserSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "BrowserTask_sessionId_createdAt_idx" ON "BrowserTask"("sessionId", "createdAt");

-- CreateIndex
CREATE INDEX "BrowserAction_taskId_stepIndex_idx" ON "BrowserAction"("taskId", "stepIndex");

-- CreateIndex
CREATE INDEX "BrowserApproval_taskId_status_idx" ON "BrowserApproval"("taskId", "status");

-- CreateIndex
CREATE INDEX "BrowserEvent_taskId_createdAt_idx" ON "BrowserEvent"("taskId", "createdAt");

-- CreateIndex
CREATE INDEX "BrowserEvent_sessionId_createdAt_idx" ON "BrowserEvent"("sessionId", "createdAt");
