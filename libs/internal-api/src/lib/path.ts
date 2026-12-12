const normalizeSeparators = (value: string): string => {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized || (value.startsWith('/') ? '/' : value);
};

/** Compare filesystem paths without changing the casing of stored/displayed paths. */
export const pathEqualsIgnoreCase = (left: string, right: string): boolean =>
  normalizeSeparators(left).localeCompare(normalizeSeparators(right), undefined, { sensitivity: 'accent' }) === 0;

/** True when candidate is the same path as root or one of its descendants. */
export const isPathEqualOrDescendant = (candidate: string, root: string): boolean => {
  const normalizedCandidate = normalizeSeparators(candidate);
  const normalizedRoot = normalizeSeparators(root);
  if (pathEqualsIgnoreCase(normalizedCandidate, normalizedRoot)) return true;
  if (!normalizedRoot) return false;
  const prefix = normalizedRoot.endsWith('/') ? normalizedRoot : normalizedRoot + '/';
  return normalizedCandidate.slice(0, prefix.length)
    .localeCompare(prefix, undefined, { sensitivity: 'accent' }) === 0;
};
