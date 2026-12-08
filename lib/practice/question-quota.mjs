/**
 * Every practice/mock paper presents a fixed number of questions per subject:
 * 60 for English and 40 for every other subject. The question bank does not
 * always match those numbers for a given year, so the API trims a year with
 * too many questions and backfills a year with too few from the same subject's
 * other years.
 *
 * Kept dependency-free so the selection rules can be unit tested directly.
 */
export const ENGLISH_QUESTION_COUNT = 60;
export const SUBJECT_QUESTION_COUNT = 40;

export function getQuestionQuota(subject) {
  const key = typeof subject === "string" ? subject.trim().toLowerCase() : "";
  return key === "english" ? ENGLISH_QUESTION_COUNT : SUBJECT_QUESTION_COUNT;
}

function questionKey(question) {
  const id = question?._id ?? question?.id;
  return id === undefined || id === null ? "" : String(id);
}

/**
 * Orders questions from other years so that years closest to the requested
 * one are used first. Ties prefer the more recent year, which keeps the
 * selection deterministic across reloads and resumed mock sessions.
 */
export function orderQuestionsFromOtherYears(questions, requestedYear) {
  const targetYear = Number(requestedYear);

  return [...(Array.isArray(questions) ? questions : [])].sort((a, b) => {
    const yearA = Number(a?.year);
    const yearB = Number(b?.year);
    const distanceA = Number.isFinite(yearA)
      ? Math.abs(yearA - targetYear)
      : Number.POSITIVE_INFINITY;
    const distanceB = Number.isFinite(yearB)
      ? Math.abs(yearB - targetYear)
      : Number.POSITIVE_INFINITY;

    if (distanceA !== distanceB) return distanceA - distanceB;
    if (yearA !== yearB) return yearB - yearA;
    return 0;
  });
}

/**
 * Selects exactly the subject's quota from the requested year when possible.
 * Any shortfall is filled from `otherYears` (same exam and subject), never
 * repeating a question already selected for this subject.
 */
export function selectQuotaQuestions({
  subject,
  year,
  sameYear = [],
  otherYears = [],
}) {
  const quota = getQuestionQuota(subject);
  const picked = sameYear.slice(0, quota);

  if (picked.length >= quota) return picked;

  const selectedIds = new Set(picked.map(questionKey).filter(Boolean));
  const needed = quota - picked.length;
  const backfill = orderQuestionsFromOtherYears(otherYears, year)
    .filter((question) => {
      const key = questionKey(question);
      return !key || !selectedIds.has(key);
    })
    .slice(0, needed);

  return [...picked, ...backfill];
}
