/**
 * Free ALOC discovery helpers (0 credits).
 *
 * `/subjects` lists the subject catalogue, and `/subjects/{subject}/years`
 * lists the years a subject has questions for. Both endpoints report per-exam
 * data, but the shape differs between releases and between examinations, so
 * every reader here is defensive:
 *
 *   { name, displayName?, code?, examTypes?: ["jamb", ...], questionCount? }
 *   { year, examTypes?: [...], questionCount?, breakdown?: { jamb: 58, ... } }
 */

import { canonicalSubject } from "./question-normalizer.mjs";

export function wordKey(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function examTypesOf(row) {
  return Array.isArray(row?.examTypes)
    ? row.examTypes.map((value) => String(value).toLowerCase())
    : [];
}

function countOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : null;
}

/**
 * Builds the importer's subject catalogue for one examination type.
 *
 * A subject is included when its `examTypes` lists the exam. If ALOC returns
 * no `examTypes` at all, every subject is kept and the per-subject years
 * endpoint decides what actually exists. WAEC and NECO are never assumed to
 * share JAMB's subject list, year range or counts.
 */
export function collectSubjects(rawSubjects, examKey) {
  const rows = Array.isArray(rawSubjects) ? rawSubjects : [];
  const hasExamTypes = rows.some((row) => examTypesOf(row).length > 0);
  const subjects = [];

  for (const item of rows) {
    const alocName = typeof item?.name === "string" ? item.name.trim() : "";
    if (!alocName) continue;

    const examTypes = examTypesOf(item);

    if (hasExamTypes && !examTypes.includes(examKey)) continue;

    const canonical = canonicalSubject(alocName);

    subjects.push({
      alocName,
      displayName:
        typeof item.displayName === "string" && item.displayName.trim()
          ? item.displayName.trim()
          : alocName,
      code: typeof item.code === "string" ? item.code.trim() : "",
      subject: canonical.subject,
      mapped: canonical.mapped,
      examTypes,
      // Catalogue-wide count, when ALOC provides one. Year-level counts come
      // from `/subjects/{subject}/years`.
      questionCount: countOrNull(item.questionCount),
    });
  }

  return subjects;
}

/**
 * Reads the question count for one examination type from a year row.
 * Returns `null` when the row lists the exam but no usable count, so callers
 * can distinguish "no questions" from "count not reported".
 */
export function yearQuestionCount(row, examKey) {
  const examTypes = examTypesOf(row);
  const breakdown = row?.breakdown;

  if (breakdown && typeof breakdown === "object") {
    const fromBreakdown = countOrNull(breakdown[examKey]);
    if (fromBreakdown !== null) return fromBreakdown;
  }

  // The row names the exams it covers: a missing exam means "no questions
  // here", which is different from a count that was simply not reported.
  if (examTypes.length > 0) {
    if (!examTypes.includes(examKey)) return 0;
    return countOrNull(row?.questionCount);
  }

  // No exam metadata at all. JAMB keeps its old behaviour (such a row is not
  // a JAMB row), while WAEC/NECO treat the count as unreported so a year is
  // probed instead of being assumed to share JAMB's coverage.
  if (examKey === "jamb") return 0;

  return null;
}

/**
 * Maps year -> available count (or null when the count is not reported).
 * A year that the catalogue lists but with zero questions is kept with 0 so
 * the report can explain the skip.
 */
export function yearAvailability(rows, examKey) {
  const byYear = new Map();

  for (const row of Array.isArray(rows) ? rows : []) {
    const year = Number(row?.year);
    if (!Number.isInteger(year)) continue;

    const count = yearQuestionCount(row, examKey);

    // Zero means this examination has no questions for that year, so the year
    // is not offered at all and must not cost a request.
    if (count === 0) continue;

    if (count === null) {
      // Listed for this exam, count not reported: keep it, target unknown.
      if (!byYear.has(year)) byYear.set(year, null);
      continue;
    }

    const previous = byYear.get(year);
    if (previous === undefined || previous === null || count > previous) {
      byYear.set(year, count);
    }
  }

  return byYear;
}

/** Years with at least one question, or with an unreported count. */
export function availableYears(byYear) {
  return [...byYear.entries()]
    .filter(([, count]) => count === null || count > 0)
    .map(([year]) => year)
    .sort((a, b) => a - b);
}

export function selectSubjects(subjects, query, examKey = "") {
  if (!query) return subjects;

  const wanted = wordKey(query);
  const matches = subjects.filter((subject) =>
    [subject.alocName, subject.displayName, subject.code, subject.subject].some(
      (candidate) => candidate && wordKey(candidate) === wanted,
    ),
  );

  if (matches.length === 0) {
    const available = subjects
      .map((subject) => `${subject.alocName} (${subject.subject})`)
      .join(", ");
    throw new Error(
      `No ${examKey || "exam"} subject matches "${query}". Available: ${available || "none"}.`,
    );
  }

  return matches;
}
