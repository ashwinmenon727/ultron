const KNOWN_TECH_LEXICON = [
  'react', 'node.js', 'nodejs', 'javascript', 'typescript', 'python', 'java', 'go', 'golang',
  'rust', 'c++', 'c#', 'kubernetes', 'docker', 'aws', 'gcp', 'azure', 'terraform',
  'postgresql', 'postgres', 'mysql', 'mongodb', 'redis', 'sqlite', 'prisma', 'graphql',
  'django', 'flask', 'fastapi', 'spring', 'angular', 'vue', 'next.js', 'nextjs',
  'express', 'playwright', 'vitest', 'pytorch', 'tensorflow'
];

const EMAIL_EXTRACT_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const ROLE_TRAP_PREFIXES = ['noreply', 'no-reply', 'donotreply', 'do-not-reply', 'mailer-daemon', 'postmaster', 'bounce'];

function flattenStrings(val, out = []) {
  if (!val) return out;
  if (typeof val === 'string') {
    out.push(val);
    return out;
  }
  if (Array.isArray(val)) {
    for (const item of val) flattenStrings(item, out);
    return out;
  }
  if (typeof val === 'object') {
    for (const v of Object.values(val)) flattenStrings(v, out);
  }
  return out;
}

export async function loadGroundedProfile(memoryStore, resumeVersion = null) {
  const rawProfile = memoryStore ? await memoryStore.getProfile() : {};
  const identity = rawProfile.profile?.data || {};
  const skillsSection = rawProfile.skills?.data || null;
  const education = rawProfile.education?.data || [];
  const internships = rawProfile.internships?.data || [];
  const projects = rawProfile.projects?.data || [];
  const careerGoals = rawProfile.career_goals?.data || null;
  const jobPreferences = rawProfile.job_preferences?.data || null;

  const resumeSkills = resumeVersion ? JSON.parse(resumeVersion.skillsJson || '[]') : [];
  const resumeProjects = resumeVersion ? JSON.parse(resumeVersion.projectsJson || '[]') : [];
  const resumeExperience = resumeVersion ? JSON.parse(resumeVersion.experienceJson || '[]') : [];
  const resumeEducation = resumeVersion ? JSON.parse(resumeVersion.educationJson || '[]') : [];

  const profileSkills = flattenStrings(skillsSection);
  const allSkills = [...new Set([...profileSkills, ...resumeSkills].map(s => String(s).trim()).filter(Boolean))];

  const allProjects = [...(Array.isArray(projects) ? projects : [projects]), ...resumeProjects].filter(Boolean);
  const allExperience = [...(Array.isArray(internships) ? internships : [internships]), ...resumeExperience].filter(Boolean);
  const allEducation = [...(Array.isArray(education) ? education : [education]), ...resumeEducation].filter(Boolean);

  const missingFacts = [];
  if (!identity.name) missingFacts.push('Applicant full name (profile.name)');
  if (!identity.email) missingFacts.push('Applicant contact email (profile.email)');
  if (allSkills.length === 0) missingFacts.push('Technical skills (skills or ResumeVersion)');
  if (allProjects.length === 0 && allExperience.length === 0) {
    missingFacts.push('Verified projects or internship experience');
  }
  if (allEducation.length === 0) missingFacts.push('Education history (education)');

  const groundedFacts = [];
  if (identity.name) groundedFacts.push(`Name: ${identity.name}`);
  if (identity.email) groundedFacts.push(`Email: ${identity.email}`);
  if (identity.location) groundedFacts.push(`Location: ${identity.location}`);
  if (allSkills.length > 0) groundedFacts.push(`Skills: ${allSkills.join(', ')}`);
  for (const proj of allProjects) {
    groundedFacts.push(`Project: ${typeof proj === 'string' ? proj : proj.name || JSON.stringify(proj)}`);
  }
  for (const exp of allExperience) {
    groundedFacts.push(`Experience: ${typeof exp === 'string' ? exp : `${exp.role || ''} at ${exp.company || ''}`.trim()}`);
  }
  for (const edu of allEducation) {
    groundedFacts.push(`Education: ${typeof edu === 'string' ? edu : `${edu.degree || ''} at ${edu.institution || ''}`.trim()}`);
  }

  return {
    identity,
    skills: allSkills,
    projects: allProjects,
    experience: allExperience,
    education: allEducation,
    careerGoals,
    jobPreferences,
    groundedFacts,
    missingFacts
  };
}

/**
 * Deterministic grounding check: verifies that generated text does not claim
 * unstored technical skills (outside job/company context) or invent email addresses.
 */
export function verifyContentGrounded({
  text,
  groundedProfile,
  allowedExternalContext = '',
  allowedEmails = []
}) {
  const content = String(text || '');
  const lowerContent = content.toLowerCase();
  const profileBlob = [
    ...groundedProfile.groundedFacts,
    JSON.stringify(groundedProfile.projects),
    JSON.stringify(groundedProfile.experience),
    JSON.stringify(groundedProfile.education)
  ]
    .join(' ')
    .toLowerCase();
  const externalBlob = String(allowedExternalContext || '').toLowerCase();

  const violations = [];

  // 1. Check email addresses in generated text
  const foundEmails = content.match(EMAIL_EXTRACT_RE) || [];
  const permittedEmailSet = new Set(
    [
      groundedProfile.identity?.email,
      ...allowedEmails
    ]
      .filter(Boolean)
      .map(e => String(e).trim().toLowerCase())
  );

  for (const found of foundEmails) {
    if (!permittedEmailSet.has(found.toLowerCase())) {
      violations.push(`Unverified or invented email address detected: "${found}"`);
    }
  }

  // 2. Check for ungrounded skill claims in first-person statements ("I know/built/experienced with X")
  const firstPersonSentences = content
    .split(/[.!?\n]+/)
    .filter(s => /\b(i|my|i've|i'm|experienced|proficient|skilled|built|worked)\b/i.test(s));

  for (const sentence of firstPersonSentences) {
    const sLower = sentence.toLowerCase();
    for (const tech of KNOWN_TECH_LEXICON) {
      const escaped = tech.replace(/[.+]/g, '\\$&');
      const re = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i');
      if (re.test(sLower) && !profileBlob.includes(tech)) {
        // Allow mentioning the company/job's own requirement if phrased as interest ("interested in learning/contributing to X"), not claiming prior experience
        const isInterestOnly = /\b(excited to learn|eager to|interested in|looking forward to)\b/i.test(sLower);
        if (!isInterestOnly || !externalBlob.includes(tech)) {
          violations.push(`Ungrounded skill claim "${tech}" in sentence: "${sentence.trim()}"`);
        }
      }
    }
  }

  return {
    grounded: violations.length === 0,
    violations,
    groundedFacts: groundedProfile.groundedFacts,
    missingFacts: groundedProfile.missingFacts
  };
}

/**
 * Extracts ONLY publicly listed email addresses from fetched career/team HTML.
 * Never guesses or constructs email addresses; records exact sourceUrl provenance.
 */
export function extractPublicContactsFromHtml(html, sourceUrl) {
  const text = String(html || '');
  const matches = new Set();

  // Extract mailto: links and visible email strings
  const mailtoRe = /mailto:([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/gi;
  let m;
  while ((m = mailtoRe.exec(text)) !== null) {
    matches.add(m[1].trim());
  }

  const plainEmails = text.match(EMAIL_EXTRACT_RE) || [];
  for (const e of plainEmails) {
    matches.add(e.trim());
  }

  const results = [];
  for (const email of matches) {
    const normalizedEmail = email.toLowerCase();
    const localPart = normalizedEmail.split('@')[0];
    if (ROLE_TRAP_PREFIXES.some(prefix => localPart.startsWith(prefix))) {
      continue;
    }
    const domain = normalizedEmail.split('@')[1];
    results.push({
      email,
      normalizedEmail,
      domain,
      sourceUrl,
      sourceType: 'PUBLIC_CAREER_PAGE',
      verificationStatus: 'VERIFIED_PUBLIC'
    });
  }

  return results;
}
