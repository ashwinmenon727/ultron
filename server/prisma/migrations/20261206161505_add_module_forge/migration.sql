-- CreateTable
CREATE TABLE "PlatformModule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "activeVersion" TEXT NOT NULL,
    "previousVersion" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'INACTIVE',
    "sourceType" TEXT NOT NULL DEFAULT 'FORGED',
    "moduleDir" TEXT NOT NULL,
    "configJson" TEXT NOT NULL DEFAULT '{}',
    "healthStatus" TEXT NOT NULL DEFAULT 'UNKNOWN',
    "healthMessage" TEXT,
    "lastHealthCheckAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "ModuleVersion" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "moduleId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "manifestJson" TEXT NOT NULL,
    "sourceCode" TEXT,
    "testCode" TEXT,
    "entryPoint" TEXT NOT NULL,
    "dependenciesJson" TEXT NOT NULL DEFAULT '{}',
    "configSchemaJson" TEXT NOT NULL DEFAULT '{}',
    "healthCheckConfigJson" TEXT NOT NULL DEFAULT '{}',
    "isCurrent" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ModuleVersion_moduleId_fkey" FOREIGN KEY ("moduleId") REFERENCES "PlatformModule" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ModulePermission" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "moduleId" TEXT NOT NULL,
    "permission" TEXT NOT NULL,
    "plainDescription" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DENIED',
    "decidedBy" TEXT NOT NULL DEFAULT 'owner',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "ModulePermission_moduleId_fkey" FOREIGN KEY ("moduleId") REFERENCES "PlatformModule" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ModuleAuditLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "moduleId" TEXT,
    "eventType" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "metadataJson" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ModuleAuditLog_moduleId_fkey" FOREIGN KEY ("moduleId") REFERENCES "PlatformModule" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ForgeProposal" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "prompt" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFTED',
    "manifestJson" TEXT NOT NULL,
    "sourceCode" TEXT NOT NULL,
    "testCode" TEXT NOT NULL,
    "plainPermissionsJson" TEXT NOT NULL,
    "sandboxReportJson" TEXT,
    "dependencyCheckJson" TEXT,
    "installedModuleId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "decidedAt" DATETIME
);

-- CreateIndex
CREATE INDEX "ModuleVersion_moduleId_isCurrent_idx" ON "ModuleVersion"("moduleId", "isCurrent");

-- CreateIndex
CREATE UNIQUE INDEX "ModuleVersion_moduleId_version_key" ON "ModuleVersion"("moduleId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "ModulePermission_moduleId_permission_key" ON "ModulePermission"("moduleId", "permission");

-- CreateIndex
CREATE INDEX "ModuleAuditLog_moduleId_createdAt_idx" ON "ModuleAuditLog"("moduleId", "createdAt");

-- CreateIndex
CREATE INDEX "ModuleAuditLog_eventType_createdAt_idx" ON "ModuleAuditLog"("eventType", "createdAt");
