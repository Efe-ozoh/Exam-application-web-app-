/**
 * Duplicate detection shared by the ALOC importer and its regression tests.
 *
 * A candidate is a duplicate when ALOC returns a question whose id is already
 * stored (or already queued this run), or when its question text matches a
 * question that is already stored or queued. One candidate must be classified
 * exactly once so the per-page counters and the final totals always agree.
 */
export function isDuplicateCandidate({
  alocQuestionId = null,
  fingerprint = null,
  importedIds = new Set(),
  knownFingerprints = new Set(),
} = {}) {
  if (alocQuestionId && importedIds.has(alocQuestionId)) return true;

  return Boolean(fingerprint && knownFingerprints.has(fingerprint));
}
