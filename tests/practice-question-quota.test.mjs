/**
 * A practice/mock paper always presents a fixed number of questions per
 * subject: 60 for English and 40 for every other subject. These tests cover
 * the rules used by `GET /api/questions`: trim a year that has too many
 * questions, and complete a year that has too few from the same subject's
 * other years.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  ENGLISH_QUESTION_COUNT,
  SUBJECT_QUESTION_COUNT,
  getQuestionQuota,
  orderQuestionsFromOtherYears,
  selectQuotaQuestions,
} from "../lib/practice/question-quota.mjs";

function questions(count, { year, prefix = "q" }) {
  return Array.from({ length: count }, (_, index) => ({
    _id: `${prefix}-${year}-${index}`,
    year,
    question: `${prefix} ${year} question ${index}`,
  }));
}

test("English keeps a 60-question quota and every other subject keeps 40", () => {
  assert.equal(ENGLISH_QUESTION_COUNT, 60);
  assert.equal(SUBJECT_QUESTION_COUNT, 40);
  assert.equal(getQuestionQuota("English"), 60);
  assert.equal(getQuestionQuota(" english "), 60);
  assert.equal(getQuestionQuota("Mathematics"), 40);
  assert.equal(getQuestionQuota("Literature-in-English"), 40);
});

test("a year with too many English questions is cut to 60", () => {
  const sameYear = questions(75, { year: 2022, prefix: "english" });

  const picked = selectQuotaQuestions({ subject: "English", year: 2022, sameYear });

  assert.equal(picked.length, 60);
  assert.deepEqual(picked, sameYear.slice(0, 60));
});

test("a year without enough questions is completed from other years, nearest first", () => {
  const sameYear = questions(25, { year: 2022, prefix: "maths" });
  const otherYears = [
    ...questions(5, { year: 2019, prefix: "maths" }),
    ...questions(30, { year: 2021, prefix: "maths" }),
    ...questions(10, { year: 2023, prefix: "maths" }),
  ];

  const picked = selectQuotaQuestions({
    subject: "Mathematics",
    year: 2022,
    sameYear,
    otherYears,
  });

  assert.equal(picked.length, 40);
  // The requested year's questions come first...
  assert.deepEqual(picked.slice(0, 25), sameYear);
  // ...then the 10 from 2023 and the 5 from 2021, not the farther 2019 ones.
  assert.deepEqual(
    picked.slice(25).map((question) => question.year),
    [2023, 2023, 2023, 2023, 2023, 2023, 2023, 2023, 2023, 2023, 2021, 2021, 2021, 2021, 2021],
  );
});

test("backfill never repeats a question already selected", () => {
  const sameYear = questions(38, { year: 2024, prefix: "bio" });
  const otherYears = [
    ...sameYear.slice(0, 2),
    ...questions(5, { year: 2020, prefix: "bio" }),
  ];

  const picked = selectQuotaQuestions({
    subject: "Biology",
    year: 2024,
    sameYear,
    otherYears,
  });

  const ids = picked.map((question) => question._id);

  assert.equal(picked.length, 40);
  assert.equal(new Set(ids).size, ids.length);
});

test("a subject with fewer questions in total returns what exists", () => {
  const sameYear = questions(10, { year: 2024, prefix: "crk" });
  const otherYears = questions(12, { year: 2023, prefix: "crk" });

  const picked = selectQuotaQuestions({
    subject: "CRK",
    year: 2024,
    sameYear,
    otherYears,
  });

  assert.equal(picked.length, 22);
});

test("other-year questions are ordered by distance then recency", () => {
  const ordered = orderQuestionsFromOtherYears(
    [
      { _id: "a", year: 2019 },
      { _id: "b", year: 2021 },
      { _id: "c", year: 2023 },
      { _id: "d", year: 2025 },
      { _id: "e", year: 2023 },
    ],
    2024,
  );

  assert.deepEqual(
    ordered.map((question) => question._id),
    ["d", "c", "e", "b", "a"],
  );
});
