const SEMVER_PARSE_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function parseSemver(version) {
  const match = String(version || '').trim().match(SEMVER_PARSE_RE);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || null
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new Error(`Invalid semantic version comparison: "${a}" vs "${b}".`);
  }

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (pa.prerelease && pb.prerelease && pa.prerelease !== pb.prerelease) {
    return pa.prerelease > pb.prerelease ? 1 : -1;
  }
  return 0;
}

function matchesSingleComparator(version, comparator) {
  const token = comparator.trim();
  if (!token || token === '*') return true;

  if (token.startsWith('^')) {
    const base = parseSemver(token.slice(1));
    const v = parseSemver(version);
    if (!base || !v) return false;
    if (compareSemver(version, token.slice(1)) < 0) return false;
    if (base.major > 0) return v.major === base.major;
    if (base.minor > 0) return v.major === 0 && v.minor === base.minor;
    return v.major === 0 && v.minor === 0 && v.patch === base.patch;
  }

  if (token.startsWith('~')) {
    const base = parseSemver(token.slice(1));
    const v = parseSemver(version);
    if (!base || !v) return false;
    return compareSemver(version, token.slice(1)) >= 0 && v.major === base.major && v.minor === base.minor;
  }

  const opMatch = token.match(/^(>=|<=|>|<|=)?\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/);
  if (!opMatch) return false;

  const op = opMatch[1] || '=';
  const target = opMatch[2];
  const cmp = compareSemver(version, target);
  switch (op) {
    case '>=': return cmp >= 0;
    case '<=': return cmp <= 0;
    case '>': return cmp > 0;
    case '<': return cmp < 0;
    default: return cmp === 0;
  }
}

export function satisfiesRange(version, range) {
  if (!parseSemver(version)) return false;
  const trimmed = String(range || '').trim();
  if (!trimmed || trimmed === '*') return true;
  const parts = trimmed.split(/\s+/).filter(Boolean);
  return parts.every(part => matchesSingleComparator(version, part));
}
