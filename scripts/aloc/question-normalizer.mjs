/**
 * Maps ALOC L1 questions onto the project's existing Question model
 * (lib/models/question.schema.jsx) without inventing fields.
 *
 * ALOC's documented L1 question shape:
 *   { id, text, options: { a, b, c, d }, correctAnswer, examType, subject,
 *     year, country, hasPassage?, section?, category? }
 *
 * ALOC's documented explanations (L3) are intentionally ignored.
 */

import { DEFAULT_EXAM, EXAMS, buildAlocQuestionId } from "./exams.mjs";

export const TARGET_EXAM = "JAMB";
export const ALOC_EXAM_TYPE = "jamb";
export const OPTION_LETTERS = ["A", "B", "C", "D", "E"];

/** A-D are mandatory in the app schema; E is optional. */
export const REQUIRED_OPTION_LETTERS = ["A", "B", "C", "D"];

/**
 * Mirrors SUPPORTED_SUBJECTS in lib/practice/constants.js. It is duplicated
 * rather than imported because that file is CommonJS-parsed by Node (the
 * package is not "type": "module") and the importer must stay dependency-free.
 * `scripts/aloc/import-jamb.mjs` verifies this list against the real file at
 * startup so drift is reported instead of silently mis-mapping subjects.
 */
export const APP_SUBJECTS = [
  "English",
  "Mathematics",
  "Physics",
  "Chemistry",
  "Biology",
  "Economics",
  "Government",
  "Literature-in-English",
  "CRK",
  "Geography",
  "Agricultural Science",
  "Financial-Accounting",
  "Commerce",
];

const EXTRA_SUBJECT_ALIASES = {
  English: ["english language", "use of english", "english studies"],
  Mathematics: ["maths", "math", "general mathematics"],
  "Literature-in-English": ["literature", "english literature", "literature in english"],
  CRK: [
    "c r k",
    "christian religious knowledge",
    "christian religious studies",
    "christian religious education",
  ],
  "Agricultural Science": ["agric science", "agriculture", "agricultural sciences"],
  "Financial-Accounting": ["financial accounting", "accounting", "financial account"],
};

function keyOf(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const SUBJECT_ALIASES = (() => {
  const map = new Map();

  for (const subject of APP_SUBJECTS) {
    map.set(keyOf(subject), subject);
    map.set(keyOf(subject.replace(/-/g, " ")), subject);

    for (const alias of EXTRA_SUBJECT_ALIASES[subject] ?? []) {
      map.set(keyOf(alias), subject);
    }
  }

  return map;
})();

function toTitleCase(value) {
  return String(value ?? "")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => {
      if (word.length <= 3 && word === word.toUpperCase()) return word;
      return word[0].toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ");
}

/**
 * Resolves an ALOC subject name to the app's canonical subject spelling.
 * Unmapped subjects keep a readable name and are flagged for review.
 */
export function canonicalSubject(rawSubject) {
  const raw = typeof rawSubject === "string" ? rawSubject.trim() : "";

  if (!raw) {
    return { subject: null, alocSubject: null, mapped: false };
  }

  const mapped = SUBJECT_ALIASES.get(keyOf(raw));

  if (mapped) {
    return { subject: mapped, alocSubject: raw, mapped: true };
  }

  return { subject: toTitleCase(raw), alocSubject: raw, mapped: false };
}

export function normalizeQuestionText(value) {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Stable comparison key used to avoid duplicating hand-entered questions.
 * When `exam` is given it is part of the key, so the same text in JAMB and
 * WAEC is two different questions.
 */
export function questionFingerprint(question, passage = null, exam = null) {
  const key = keyOf(`${question ?? ""} ${passage ?? ""}`);
  return exam ? `${keyOf(exam)}|${key}` : key;
}

/**
 * Theory/essay rows cannot be represented by the objective CBT schema, so
 * they are rejected instead of being stored with missing options.
 */
function isNonObjective(raw) {
  const candidates = [raw.type, raw.questionType, raw.question_type];

  for (const value of candidates) {
    if (typeof value !== "string") continue;
    if (/theory|essay|subjective|written|practical/i.test(value)) return true;
  }

  return false;
}

function toText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function incompatible(reason, detail, alocQuestionId = null) {
  return {
    status: "incompatible",
    reason,
    detail,
    alocQuestionId,
  };
}

function extractOptions(raw) {
  const source = raw.options ?? raw.choices ?? null;
  const options = {};

  if (Array.isArray(source)) {
    OPTION_LETTERS.forEach((letter, index) => {
      options[letter] = toText(source[index]);
    });
    return options;
  }

  if (source && typeof source === "object") {
    for (const letter of OPTION_LETTERS) {
      options[letter] = toText(
        source[letter] ?? source[letter.toLowerCase()] ?? source[letter.toUpperCase()],
      );
    }
    return options;
  }

  // Some legacy payloads flatten options onto the question object.
  for (const letter of OPTION_LETTERS) {
    options[letter] = toText(
      raw[`option${letter}`] ??
        raw[`option_${letter.toLowerCase()}`] ??
        raw[`option_${letter}`],
    );
  }

  return options;
}

function extractAnswer(raw, options) {
  const candidate =
    raw.correctAnswer ??
    raw.correct_answer ??
    raw.correctOption ??
    raw.correct_option ??
    raw.answer ??
    null;

  if (typeof candidate === "string") {
    const trimmed = candidate.trim();

    if (!trimmed) return null;

    const upper = trimmed.toUpperCase();
    if (OPTION_LETTERS.includes(upper)) return upper;

    // Answer supplied as the option text rather than a letter.
    for (const letter of OPTION_LETTERS) {
      if (!options[letter]) continue;
      if (keyOf(options[letter]) === keyOf(trimmed)) return letter;
    }

    return null;
  }

  if (typeof candidate === "number" && Number.isInteger(candidate)) {
    if (candidate >= 1 && candidate <= OPTION_LETTERS.length) {
      return OPTION_LETTERS[candidate - 1];
    }
    if (candidate === 0) return OPTION_LETTERS[0];
    return null;
  }

  return null;
}

/**
 * ALOC's OpenAPI schema documents `section` as the passage/context text shared
 * by the questions in a passage group, and `hasPassage` as the comprehension
 * flag. The text is copied verbatim (only line endings and trailing spaces are
 * normalised) — a passage is never generated or reconstructed.
 */
function normalizePassageText(value) {
  if (typeof value !== "string") return null;

  const text = value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return text || null;
}

function extractPassage(raw) {
  // `section` is the documented field; `passage` is accepted defensively for
  // payloads that use the friendlier name.
  const text = normalizePassageText(raw.section ?? raw.passage);

  return { text, flagged: raw.hasPassage === true };
}

/**
 * ALOC's `category` is the passage group identifier (e.g. "passage-a") that
 * links consecutive questions sharing a passage. The original identifier is
 * preserved as-is; only surrounding whitespace is removed.
 */
function extractPassageGroup(raw) {
  const group = typeof raw.category === "string" ? raw.category.trim() : "";

  return group || null;
}

/**
 * ALOC L1 does not document an image field. If a payload does include an
 * absolute image URL it is preserved; otherwise imgUrl stays null.
 */
function extractImageUrl(raw) {
  const candidates = [
    raw.imageUrl,
    raw.imgUrl,
    raw.image,
    raw.diagramUrl,
    raw.diagram,
    raw.figureUrl,
  ];

  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;

    const value = candidate.trim();
    if (/^https?:\/\//i.test(value)) return value;
  }

  return null;
}

/**
 * @param {object} raw ALOC question object.
 * @param {object} context `{ subject, year, alocSubject, examKey }` for the bucket.
 * @returns {{status: "ready", doc: object} | {status: "incompatible", reason: string, detail: string, alocQuestionId: string|null}}
 */
export function normalizeAlocQuestion(raw, context = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return incompatible("invalid_payload", "Question is not an object");
  }

  const examKey = EXAMS[context.examKey] ? context.examKey : DEFAULT_EXAM;
  const exam = EXAMS[examKey];
  const rawAlocQuestionId = toText(raw.id);

  if (!rawAlocQuestionId) {
    return incompatible("missing_id", "ALOC question has no id");
  }

  // `<exam>:<id>` for WAEC/NECO, the bare id for JAMB so existing records and
  // their unique index stay valid.
  const alocQuestionId = buildAlocQuestionId({
    examKey,
    alocQuestionId: rawAlocQuestionId,
  });

  if (isNonObjective(raw)) {
    return incompatible(
      "non_objective",
      "Theory/essay question cannot be stored as an objective CBT question",
      alocQuestionId,
    );
  }

  const passage = extractPassage(raw);

  // A comprehension question whose passage did not arrive cannot be rendered
  // faithfully, so it is kept out of the database for review.
  if (!passage.text && passage.flagged) {
    return incompatible(
      "missing_passage",
      "hasPassage is true but ALOC returned no section text",
      alocQuestionId,
    );
  }

  const questionText = normalizeQuestionText(toText(raw.text) || toText(raw.question));

  if (!questionText) {
    return incompatible("missing_text", "Question has no text", alocQuestionId);
  }

  const options = extractOptions(raw);

  const missingOptions = REQUIRED_OPTION_LETTERS.filter(
    (letter) => !options[letter],
  );

  if (missingOptions.length > 0) {
    return incompatible(
      "incomplete_options",
      `Missing option(s): ${missingOptions.join(", ")}`,
      alocQuestionId,
    );
  }

  const answer = extractAnswer(raw, options);

  if (!answer) {
    const shown =
      raw.correctAnswer ?? raw.correct_answer ?? raw.answer ?? raw.correctOption;
    return incompatible(
      "unsupported_answer",
      `Unrecognised correct answer: ${JSON.stringify(shown ?? null).slice(0, 80)}`,
      alocQuestionId,
    );
  }

  // The answer letter must point at an option the question actually has.
  if (!options[answer]) {
    return incompatible(
      "unsupported_answer",
      `Correct answer "${answer}" has no matching option`,
      alocQuestionId,
    );
  }

  const year = Number(raw.year ?? context.year);

  if (!Number.isInteger(year)) {
    return incompatible(
      "invalid_year",
      `Year is not an integer: ${JSON.stringify(raw.year ?? context.year)}`,
      alocQuestionId,
    );
  }

  // The bucket subject is authoritative, but a conflicting row subject means
  // something is wrong with the feed and the question is kept for review.
  if (typeof raw.subject === "string" && raw.subject.trim() && context.subject) {
    const rowSubject = canonicalSubject(raw.subject);

    if (
      rowSubject.subject &&
      keyOf(rowSubject.subject) !== keyOf(context.subject)
    ) {
      return incompatible(
        "subject_mismatch",
        `Row subject "${raw.subject}" does not match bucket "${context.subject}"`,
        alocQuestionId,
      );
    }
  }

  return {
    status: "ready",
    doc: {
      alocQuestionId,
      exam: exam.appExam,
      year,
      subject: context.subject,
      question: questionText,
      passage: passage.text,
      passageGroup: extractPassageGroup(raw),
      options: {
        A: options.A,
        B: options.B,
        C: options.C,
        D: options.D,
        // Only five-option questions carry an E key.
        ...(options.E ? { E: options.E } : {}),
      },
      answer,
      explaination: null,
      imgUrl: extractImageUrl(raw),
    },
  };
}
