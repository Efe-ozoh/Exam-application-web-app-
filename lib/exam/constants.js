export const EXAM_MODE_MOCK = "Mock";
export const EXAM_MODE_PRACTICE = "Practice";
export const DEFAULT_EXAM_MODE = EXAM_MODE_PRACTICE;

export const EXAM_SESSION_STATUS_ACTIVE = "active";
export const EXAM_SESSION_STATUS_SUBMITTED = "submitted";
export const EXAM_SESSION_STATUS_ABANDONED = "abandoned";

export function normalizeExamMode(value) {
  if (typeof value !== "string") return null;

  const normalized = value.trim().toLowerCase();

  if (normalized === "mock" || normalized === "exam") {
    return EXAM_MODE_MOCK;
  }

  if (normalized === "practice" || normalized === "practise") {
    return EXAM_MODE_PRACTICE;
  }

  return null;
}

export function isFormalExamMode(value) {
  return normalizeExamMode(value) === EXAM_MODE_MOCK;
}

/**
 * Builds the exam URL that reopens an in-progress session, so a student who
 * left a paper by accident can return to the same exam instead of being stuck
 * with the AI tutor locked.
 */
export function buildExamResumePath(session) {
  if (!session || typeof session !== "object") return "/exam_option";

  const examType =
    typeof session.examType === "string" ? session.examType.trim() : "";
  const subjects = Array.isArray(session.subjects)
    ? session.subjects.filter((subject) => typeof subject === "string")
    : [];

  const params = new URLSearchParams({
    examType,
    year:
      session.year === null || session.year === undefined || session.year === ""
        ? ""
        : String(session.year),
    subjects: JSON.stringify(subjects),
    examMode: normalizeExamMode(session.mode) ?? EXAM_MODE_MOCK,
  });

  if (!params.get("year")) params.delete("year");

  return `/question?${params.toString()}`;
}
