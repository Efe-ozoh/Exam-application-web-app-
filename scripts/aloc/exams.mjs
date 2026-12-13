/**
 * Examination registry for the standalone ALOC importer.
 *
 * ALOC serves JAMB, WAEC and NECO from the same `/questions` endpoint and
 * selects the paper with the `examType` query parameter. The app stores the
 * examination in the existing `exam` field of the Question schema
 * ("JAMB" | "WAEC" | "NECO"), so no schema change is needed.
 *
 * JAMB keeps the app's fixed 60/40 paper targets. WAEC and NECO have no such
 * target in this app: their target is whatever ALOC's free discovery
 * endpoints report as available, and nothing is invented to fill a gap.
 */

export const EXAMS = {
  jamb: {
    key: "jamb",
    alocExamType: "jamb",
    appExam: "JAMB",
    fixedTargets: true,
  },
  waec: {
    key: "waec",
    alocExamType: "waec",
    appExam: "WAEC",
    fixedTargets: false,
  },
  neco: {
    key: "neco",
    alocExamType: "neco",
    appExam: "NECO",
    fixedTargets: false,
  },
};

export const SUPPORTED_EXAMS = Object.keys(EXAMS);
export const DEFAULT_EXAM = "jamb";

/** Common spellings accepted on the command line. */
const EXAM_ALIASES = {
  jamb: "jamb",
  utme: "jamb",
  waec: "waec",
  wassce: "waec",
  neco: "neco",
  ssceneco: "neco",
};

/** App paper targets for JAMB, which keeps the existing 60/40 behaviour. */
export const JAMB_ENGLISH_TARGET = 60;
export const JAMB_OTHER_SUBJECT_TARGET = 40;

export function resolveExam(value = DEFAULT_EXAM) {
  const raw = String(value ?? "").trim().toLowerCase();
  const key = EXAM_ALIASES[raw];

  if (!key) {
    throw new Error(
      `Unsupported exam "${value ?? ""}". Use one of: ${SUPPORTED_EXAMS.join(", ")}.`,
    );
  }

  return EXAMS[key];
}

/**
 * ALOC question ids are only assumed unique inside one examination type, so a
 * non-JAMB question is stored with an `<exam>:<id>` prefix. JAMB keeps the bare
 * id so every question imported before this change (and its unique index)
 * stays exactly as it is.
 */
export function buildAlocQuestionId({ examKey, alocQuestionId }) {
  const id = typeof alocQuestionId === "string" ? alocQuestionId.trim() : "";

  if (!id) return "";

  return examKey === "jamb" ? id : `${examKey}:${id}`;
}

/**
 * The number of questions to aim for in one subject/year bucket.
 * Returns `null` when the count is unknown, which means "import everything
 * ALOC has" for WAEC and NECO.
 */
export function getExamTarget({ exam, subject, available }) {
  if (exam.fixedTargets) {
    return subject === "English"
      ? JAMB_ENGLISH_TARGET
      : JAMB_OTHER_SUBJECT_TARGET;
  }

  if (available === null || available === undefined) return null;

  const count = Number(available);
  return Number.isFinite(count) ? Math.max(0, Math.round(count)) : null;
}
