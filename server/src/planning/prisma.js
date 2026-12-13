import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_PLANNER_DB_FILE = path.join(SERVER_ROOT, 'data', 'ultron-planner.db');

export function resolvePlannerDatabaseUrl(overrideUrl) {
  const raw = (overrideUrl || process.env.DATABASE_URL || '').trim();
  if (raw) {
    if (raw.startsWith('file:../data/')) {
      return `file:${DEFAULT_PLANNER_DB_FILE}`;
    }
    return raw;
  }
  return `file:${DEFAULT_PLANNER_DB_FILE}`;
}

export function createPrismaClient(databaseUrl) {
  const resolvedUrl = resolvePlannerDatabaseUrl(databaseUrl);
  if (resolvedUrl.startsWith('file:')) {
    const filePath = resolvedUrl.slice(5);
    if (filePath && filePath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
    }
  }

  return new PrismaClient({
    datasources: {
      db: { url: resolvedUrl }
    }
  });
}
