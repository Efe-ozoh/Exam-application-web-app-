/**
 * Regression test for the English 2022 run that reported:
 *
 *   page log:  0 new, 0 duplicate, 0 skipped (58/60)
 *   summary:   58 previously imported, 58 seen-but-skipped
 *
 * Two defects were fixed: the page log printed the incompatible count under a
 * "skipped" label (and printed cumulative rather than per-page counts), and
 * ALOC ids already in MongoDB were counted in a separate `skippedSeen` counter
 * on top of `alreadyImported` and the duplicate counter.
 *
 * These tests mirror the classification performed in `importBucket` and check
 * that every candidate lands in exactly one counter and that per-page counters
 * sum to the final report totals.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { isDuplicateCandidate } from "../scripts/aloc/dedupe.mjs";
import {
  createImportReport,
  formatReportSummary,
} from "../scripts/aloc/import-report.mjs";

const SUBJECT = "English";
const YEAR = 2022;

function existingQuestions(count) {
  return Array.from({ length: count }, (_, index) => ({
    alocQuestionId: `english-2022-${index}`,
    fingerprint: `english question ${index}`,
  }));
}

/** Mirrors the per-candidate accounting in `importBucket`. */
function runBucket({ existing, pages, target }) {
  const report = createImportReport({ mode: "import" });
  const bucket = report.ensureBucket({ subject: SUBJECT, year: YEAR, target });
  bucket.alreadyImported = existing.length;

  const importedIds = new Set(existing.map((item) => item.alocQuestionId));
  const knownFingerprints = new Set(existing.map((item) => item.fingerprint));
  const pageCounters = [];

  for (const page of pages) {
    const start = {
      imported: bucket.imported,
      duplicates: bucket.duplicates,
      incompatible: bucket.incompatible,
    };

    for (const candidate of page) {
      if (candidate.incompatible) {
        report.recordIncompatible({
          subject: SUBJECT,
          year: YEAR,
          alocQuestionId: candidate.alocQuestionId,
          reason: candidate.reason,
        });
        continue;
      }

      const duplicate = isDuplicateCandidate({
        alocQuestionId: candidate.alocQuestionId,
        fingerprint: candidate.fingerprint,
        importedIds,
        knownFingerprints,
      });

      if (duplicate) {
        bucket.duplicates += 1;
        continue;
      }

      importedIds.add(candidate.alocQuestionId);
      knownFingerprints.add(candidate.fingerprint);
      bucket.imported += 1;
    }

    pageCounters.push({
      new: bucket.imported - start.imported,
      duplicates: bucket.duplicates - start.duplicates,
      incompatible: bucket.incompatible - start.incompatible,
    });
  }

  return { report, bucket, pageCounters };
}

test("58 existing English 2022 questions are duplicates, not a separate skip counter", () => {
  const existing = existingQuestions(58);
  const fresh = [
    { alocQuestionId: "english-2022-new-1", fingerprint: "new question 1" },
    { alocQuestionId: "english-2022-new-2", fingerprint: "new question 2" },
  ];

  const { report, bucket, pageCounters } = runBucket({
    existing,
    pages: [existing.slice(0, 30), existing.slice(30), fresh],
    target: 60,
  });

  assert.equal(bucket.duplicates, 58);
  assert.equal(bucket.imported, 2);
  assert.equal(bucket.incompatible, 0);
  assert.equal("skippedSeen" in bucket, false);

  // Every candidate is counted exactly once.
  const pageSums = pageCounters.reduce(
    (sum, page) => ({
      new: sum.new + page.new,
      duplicates: sum.duplicates + page.duplicates,
      incompatible: sum.incompatible + page.incompatible,
    }),
    { new: 0, duplicates: 0, incompatible: 0 },
  );

  assert.deepEqual(pageSums, {
    new: bucket.imported,
    duplicates: bucket.duplicates,
    incompatible: bucket.incompatible,
  });
  assert.deepEqual(
    pageCounters.map((page) => page.new),
    [0, 0, 2],
  );
  assert.deepEqual(
    pageCounters.map((page) => page.duplicates),
    [30, 28, 0],
  );

  const json = report.toJSON();
  assert.equal(json.totals.duplicates, 58);
  assert.equal(json.totals.imported, 2);
  assert.equal(json.totals.alreadyImported, 58);
  assert.equal("skippedSeen" in json.totals, false);

  const summary = formatReportSummary(json);
  assert.match(summary, /2 imported/);
  assert.match(summary, /58 duplicates/);
  assert.doesNotMatch(summary, /seen-but-skipped/);
});

test("a question that matches both an existing id and existing text counts once", () => {
  const existing = existingQuestions(1);

  const { bucket } = runBucket({
    existing,
    pages: [[{ ...existing[0] }]],
    target: 60,
  });

  assert.equal(bucket.duplicates, 1);
  assert.equal(bucket.imported, 0);
});

test("repeats inside one page and incompatible questions are counted separately", () => {
  const candidate = {
    alocQuestionId: "english-2022-new-1",
    fingerprint: "new question 1",
  };

  const { bucket, pageCounters } = runBucket({
    existing: [],
    pages: [
      [
        candidate,
        { ...candidate },
        {
          alocQuestionId: "english-2022-broken",
          fingerprint: "broken question",
          incompatible: true,
          reason: "missing_answer",
        },
      ],
    ],
    target: 60,
  });

  assert.equal(bucket.imported, 1);
  assert.equal(bucket.duplicates, 1);
  assert.equal(bucket.incompatible, 1);
  assert.deepEqual(pageCounters, [{ new: 1, duplicates: 1, incompatible: 1 }]);
});

test("a repeated existing id in two pages is never counted twice in totals", () => {
  const existing = existingQuestions(2);

  const { report, bucket } = runBucket({
    existing,
    pages: [[existing[0], existing[1]], [existing[0], existing[1]]],
    target: 60,
  });

  assert.equal(bucket.duplicates, 4);
  assert.equal(bucket.imported, 0);

  const json = report.toJSON();
  const summed = json.buckets.reduce(
    (total, item) => total + item.imported + item.duplicates + item.incompatible,
    0,
  );

  assert.equal(summed, 4);
  assert.equal(json.totals.duplicates, 4);
});
