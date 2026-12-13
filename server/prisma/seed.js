import { createPrismaClient } from '../src/planning/prisma.js';

export async function seedOutreachDatabase(prisma) {
  // Default disabled authorization rule (human approval required by default)
  await prisma.authorizationRule.upsert({
    where: { name: 'auto-apply-approved-internships' },
    update: {},
    create: {
      name: 'auto-apply-approved-internships',
      actionType: 'JOB_SUBMIT',
      enabled: false,
      minScore: 85,
      requireApprovedCompany: true,
      requireVerifiedContact: true,
      maxPerDay: 5,
      allowedRoleTypesJson: JSON.stringify(['INTERNSHIP'])
    }
  });

  await prisma.authorizationRule.upsert({
    where: { name: 'auto-send-approved-outreach' },
    update: {},
    create: {
      name: 'auto-send-approved-outreach',
      actionType: 'EMAIL_SEND',
      enabled: false,
      minScore: 85,
      requireApprovedCompany: true,
      requireVerifiedContact: true,
      maxPerDay: 10,
      allowedRoleTypesJson: JSON.stringify(['INTERNSHIP', 'FULL_TIME'])
    }
  });

  // Example default suppression entry for role-based do-not-reply addresses
  await prisma.suppressionEntry.upsert({
    where: { email: 'noreply@example.com' },
    update: {},
    create: {
      email: 'noreply@example.com',
      reason: 'OPT_OUT',
      source: 'seed-default'
    }
  });
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const prisma = createPrismaClient();
  try {
    await seedOutreachDatabase(prisma);
    console.log('Seeded Phase 7 outreach rules and defaults.');
  } finally {
    await prisma.$disconnect();
  }
}
