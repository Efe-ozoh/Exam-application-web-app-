/**
 * Import engine shared by the ALOC CLI and its tests.
 *
 * It is independent of argv, environment variables and Mongoose, so tests can
 * drive a dry run or a real bucket import with a stub ALOC client and a
 * throwaway in-memory question store.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

import {
  ALOC_PAGE_SIZE,
  CREDITS_PER_QUESTION_REQUEST,
} from "./aloc-client.mjs";
import { isDuplicateCandidate } from "./dedupe.mjs";
import { getExamTarget } from "./exams.mjs";
import {
  normalizeAlocQuestion,
  questionFingerprint,
} from "./question-normalizer.mjs";

export const STATE_VERSION = 1;

export function loadState(statePath) {
  if (!existsSync(statePath)) {
    return { version: STATE_VERSION, buckets: {} };
  }

  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    if (
      parsed?.version === STATE_VERSION &&
      parsed.buckets &&
      typeof parsed.buckets === "object"
    ) {
      return parsed;
    }
  } catch {
    // A corrupt state file must never block a run; the database is the
    // source of truth for what has already been imported.
  }

  return { version: STATE_VERSION, buckets: {} };
}

export function saveState(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true });
  const temporary = `${statePath}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(temporary, statePath);
}

/**
 * ALOC answers 404 when a filtered selection has no questions, which happens
 * for sparse subject/year pairs. That is a normal outcome, not a failure.
 */
export function isNoQuestionsError(error) {
  if (!error) return false;
  if (error.status === 404) return true;

  return /No questions found/i.test(String(error?.message ?? ""));
}

/** Existing question counts for one examination, split by import vs manual. */
export async function loadExistingCounts(Question, examName) {
  const importedRows = await Question.aggregate([
    {
      $match: {
        exam: examName,
        alocQuestionId: { $exists: true, $ne: null },
      },
    },
    {
      $group: {
        _id: { subject: "$subject", year: "$year" },
        count: { $sum: 1 },
      },
    },
  ]);

  const manualRows = await Question.aggregate([
    {
      $match: {
        exam: examName,
        $or: [
          { alocQuestionId: { $exists: false } },
          { alocQuestionId: null },
        ],
      },
    },
    {
      $group: {
        _id: { subject: "$subject", year: "$year" },
        count: { $sum: 1 },
      },
    },
  ]);

  const toMap = (rows) => {
    const map = new Map();
    for (const row of rows) {
      const subject = row?._id?.subject;
      const year = Number(row?._id?.year);
      if (typeof subject !== "string" || !Number.isInteger(year)) continue;
      map.set(`${subject}|${year}`, Number(row.count) || 0);
    }
    return map;
  };

  return { imported: toMap(importedRows), manual: toMap(manualRows) };
}

export function ensureQuestionIndexes(log, Question) {
  return Promise.resolve()
    .then(() => Question.createIndexes())
    .then(() => {
      log.info(
        `Question indexes ensured on collection "${Question.collection.name}".`,
      );
      return true;
    })
    .catch((error) => {
      log.warn(
        `Could not create the unique alocQuestionId index: ${error?.message ?? error}. Imports stay guarded by the id lookup, but fix this before large runs.`,
      );
      return false;
    });
}

/**
 * One subject/year bucket per job. Subject and year coverage always come from
 * discovery, never from an assumed range.
 */
export function buildJobs({ exam, subjects, availability, years, existing }) {
  const jobs = [];

  for (const subject of subjects) {
    const byYear = availability.get(subject.subject) ?? new Map();

    for (const year of years) {
      const available = byYear.has(year) ? byYear.get(year) : 0;

      jobs.push({
        exam,
        examKey: exam.key,
        examName: exam.appExam,
        subject: subject.subject,
        alocSubject: subject.alocName,
        year,
        target: getExamTarget({ exam, subject: subject.subject, available }),
        available,
        // The year catalogue is authoritative: an absent year means ALOC has
        // no questions for that subject/exam/year, so no request is spent.
        yearAvailable: byYear.has(year),
        existingImported: existing.imported.get(`${subject.subject}|${year}`) ?? 0,
      });
    }
  }

  return jobs;
}

/**
 * Estimates requests and credits for a dry run. Nothing is requested, so the
 * counts come from ALOC's year catalogue and the existing documents.
 */
export function estimateDryRun({ jobs, report, exam }) {
  let questionRequests = 0;
  let shortage = 0;
  let blockedByAvailability = 0;
  let unknownCounts = 0;

  for (const job of jobs) {
    const unlimited = job.target === null;
    const remaining = unlimited
      ? null
      : Math.max(0, job.target - job.existingImported);
    let requests = 0;
    let bucketShortage = 0;
    let status = "ready";

    if (!job.yearAvailable || job.available === 0) {
      status = unlimited ? "unknown" : remaining === 0 ? "already_satisfied" : "skipped";
      if (unlimited) unknownCounts += 1;
      if (!unlimited && remaining > 0) {
        bucketShortage = remaining;
        blockedByAvailability += 1;
      }
    } else if (unlimited) {
      status = "unknown";
      unknownCounts += 1;
    } else {
      const capacity = Math.min(remaining, job.available);
      requests = capacity > 0 ? Math.ceil(capacity / ALOC_PAGE_SIZE) : 0;

      if (remaining > job.available) {
        bucketShortage = remaining - job.available;
        blockedByAvailability += 1;
      }

      status =
        remaining === 0
          ? "already_satisfied"
          : bucketShortage > 0
            ? "shortage"
            : "ready";
    }

    questionRequests += requests;
    shortage += bucketShortage;

    const bucket = report.ensureBucket({
      examType: exam.appExam,
      subject: job.subject,
      alocSubject: job.alocSubject,
      year: job.year,
      target: job.target ?? 0,
      availableQuestions: job.available,
    });

    bucket.alreadyImported = job.existingImported;
    bucket.requests = requests;
    bucket.credits = requests * CREDITS_PER_QUESTION_REQUEST;
    bucket.shortage = bucketShortage;
    bucket.skipReason = job.available === 0 ? "year-not-available" : null;
    bucket.status = status;
  }

  return {
    questionRequests,
    credits: questionRequests * CREDITS_PER_QUESTION_REQUEST,
    shortage,
    blockedByAvailability,
    unknownCounts,
  };
}

async function importBucket({
  client,
  Question,
  job,
  report,
  state,
  saveState: saveStateFile,
  statePath,
  log,
  interrupt,
}) {
  const { exam, subject, alocSubject, year } = job;
  // `target === null` means ALOC did not report a count: import everything it
  // serves for this year, with no invented target.
  const unlimited = job.target === null;
  const target = unlimited ? Number.MAX_SAFE_INTEGER : job.target;
  const bucket = report.ensureBucket({
    examType: exam.appExam,
    subject,
    alocSubject,
    year,
    target: job.target ?? 0,
    availableQuestions: job.available,
  });

  // State keys include the exam so a shared `--state` file can never let one
  // examination resume another's cursor.
  const bucketKey = `${exam.key}|${subject}|${year}`;
  const bucketState = state.buckets[bucketKey] ?? {};
  const alreadyImported = job.existingImported;
  bucket.alreadyImported = alreadyImported;

  const remaining = unlimited
    ? target
    : Math.max(0, target - alreadyImported);

  // Discovery already listed this subject's years for this exam. Skipping here
  // means a year the subject does not offer costs no request and no credit,
  // even when its discovered count is zero.
  if (job.yearAvailable === false) {
    bucket.status = "skipped";
    bucket.skipReason = "year-not-available";
    bucket.shortage = unlimited ? 0 : Math.max(0, target - alreadyImported);
    log.warn(`${subject} ${year}: year not available on ALOC, skipping`);
    return bucket;
  }

  if (!unlimited && remaining === 0) {
    bucket.status = "already_satisfied";
    log.info(`${subject} ${year}: target already met (${alreadyImported}/${target}).`);
    return bucket;
  }

  const importedIds = new Set(
    await Question.find({
      exam: exam.appExam,
      year,
      subject,
      alocQuestionId: { $exists: true, $ne: null },
    }).distinct("alocQuestionId"),
  );

  // Fingerprints already stored for this exam/year/subject only. A question
  // that also exists under another examination type is not a duplicate.
  const knownTexts = new Set(
    (
      await Question.find({ exam: exam.appExam, year, subject })
        .select({ question: 1, passage: 1 })
        .lean()
    ).map((row) => questionFingerprint(row.question, row.passage, exam.appExam)),
  );

  let cursor = typeof bucketState.cursor === "string" ? bucketState.cursor : null;
  let importedThisRun = 0;
  let hasMore = true;
  let interrupted = false;

  while (hasMore && importedThisRun < remaining) {
    if (interrupt.requested) {
      interrupted = true;
      break;
    }

    const before = client.getStats();
    let page;

    try {
      page = await client.listQuestions({
        subject: alocSubject,
        year,
        examType: exam.alocExamType,
        cursor,
        limit: ALOC_PAGE_SIZE,
      });
    } catch (error) {
      // The request was still made (and billed if ALOC charged it), so the
      // attempt is counted before deciding how to handle the failure.
      const failedStats = client.getStats();
      bucket.requests += failedStats.questionRequests - before.questionRequests;
      bucket.credits += failedStats.creditsUsed - before.creditsUsed;

      if (!isNoQuestionsError(error)) throw error;

      if (importedThisRun > 0) {
        log.warn(
          `${subject} ${year}: no more questions on ALOC after ${importedThisRun} import(s).`,
        );
        hasMore = false;
        break;
      }

      bucket.status = "skipped";
      bucket.skipReason = "404-no-questions";
      bucket.shortage = unlimited ? 0 : Math.max(0, target - alreadyImported);
      log.warn(`${subject} ${year}: no questions on ALOC, skipping`);
      return bucket;
    }

    const after = client.getStats();

    bucket.requests += after.questionRequests - before.questionRequests;
    bucket.credits += after.creditsUsed - before.creditsUsed;
    bucket.pages += 1;

    if (page.questions.length === 0) {
      log.info(`${subject} ${year}: ALOC returned an empty page; stopping.`);
      hasMore = false;
      break;
    }

    const operations = [];
    const batchFingerprints = new Set();
    // Never queue more questions than the bucket still needs, so a full page
    // cannot overshoot the per-subject/year target.
    const capacity = remaining - importedThisRun;
    // Per-page snapshots, so the page log and the bucket totals always agree.
    const pageStart = {
      imported: importedThisRun,
      duplicates: bucket.duplicates,
      incompatible: bucket.incompatible,
    };

    for (const raw of page.questions) {
      if (importedThisRun + operations.length >= remaining) break;

      const normalized = normalizeAlocQuestion(raw, {
        subject,
        year,
        examKey: exam.key,
      });

      if (normalized.status !== "ready") {
        report.recordIncompatible({
          examType: exam.appExam,
          subject,
          year,
          alocQuestionId: normalized.alocQuestionId,
          reason: normalized.reason,
          detail: normalized.detail,
        });
        continue;
      }

      const doc = normalized.doc;
      const fingerprint = questionFingerprint(
        doc.question,
        doc.passage,
        doc.exam,
      );

      // Existing ALOC ids, matching question text and repeats inside the same
      // page are all duplicates: one candidate, one increment.
      const duplicate =
        batchFingerprints.has(fingerprint) ||
        isDuplicateCandidate({
          alocQuestionId: doc.alocQuestionId,
          fingerprint,
          importedIds,
          knownFingerprints: knownTexts,
        });

      if (duplicate) {
        bucket.duplicates += 1;
        continue;
      }

      if (operations.length >= capacity) break;

      batchFingerprints.add(fingerprint);
      operations.push({
        updateOne: {
          filter: { alocQuestionId: doc.alocQuestionId, exam: doc.exam },
          update: { $setOnInsert: doc },
          upsert: true,
        },
      });
    }

    if (operations.length > 0) {
      try {
        const result = await Question.bulkWrite(operations, { ordered: false });
        const inserted = result.upsertedCount ?? 0;
        importedThisRun += inserted;
        bucket.duplicates += result.matchedCount ?? 0;
      } catch (error) {
        const inserted = error?.result?.upsertedCount ?? 0;
        const matched = error?.result?.matchedCount ?? 0;
        const writeErrors = error?.writeErrors ? [...error.writeErrors] : [];
        const duplicateErrors = writeErrors.filter(
          (entry) => (entry?.code ?? entry?.err?.code) === 11000,
        ).length;

        importedThisRun += inserted;
        bucket.duplicates += matched + duplicateErrors;

        if (writeErrors.length > duplicateErrors) {
          report.addNote(
            `${exam.appExam} ${subject} ${year}: ${writeErrors.length - duplicateErrors} write error(s): ${String(
              writeErrors.find(
                (entry) => (entry?.code ?? entry?.err?.code) !== 11000,
              )?.errmsg ?? "unknown",
            ).slice(0, 200)}`,
          );
        }
      }

      for (const operation of operations) {
        importedIds.add(operation.updateOne.update.$setOnInsert.alocQuestionId);
        knownTexts.add(
          questionFingerprint(
            operation.updateOne.update.$setOnInsert.question,
            operation.updateOne.update.$setOnInsert.passage,
            operation.updateOne.update.$setOnInsert.exam,
          ),
        );
      }
    }

    bucket.imported = importedThisRun;
    cursor = page.nextCursor;
    hasMore = page.hasMore;

    state.buckets[bucketKey] = {
      cursor: hasMore ? cursor : null,
      imported: importedThisRun,
      done: !hasMore || importedThisRun >= remaining,
      updatedAt: new Date().toISOString(),
    };
    saveStateFile(statePath, state);

    const pageNew = importedThisRun - pageStart.imported;
    const pageDuplicates = bucket.duplicates - pageStart.duplicates;
    const pageIncompatible = bucket.incompatible - pageStart.incompatible;

    log.info(
      `${subject} ${year}: page ${bucket.pages} → ${pageNew} new, ` +
        `${pageDuplicates} duplicate, ${pageIncompatible} incompatible ` +
        `(${alreadyImported + importedThisRun}/${unlimited ? "?" : target}) | ` +
        `${bucket.credits} credit(s), ${after.creditsRemaining ?? "?"} remaining`,
    );

    if (page.questions.length < ALOC_PAGE_SIZE && !page.hasMore) {
      hasMore = false;
    }
  }

  const total = alreadyImported + importedThisRun;

  if (unlimited) {
    // Nothing was invented: the target becomes whatever ALOC actually has.
    bucket.target = total;
  }

  bucket.shortage = unlimited ? 0 : Math.max(0, target - total);
  bucket.status = interrupted
    ? "interrupted"
    : unlimited
      ? total > 0
        ? "complete"
        : "no_data"
      : total >= target
        ? "complete"
        : importedThisRun === 0 && alreadyImported === 0 && job.available === 0
          ? "no_data"
          : "shortage";

  if (bucket.shortage > 0 && !interrupted) {
    log.warn(
      `${subject} ${year}: only ${total}/${target} available (short by ${bucket.shortage}).`,
    );
  }

  return bucket;
}

/**
 * Runs every job in order. A failure that is not "no questions" stops the run
 * after the current job so the caller can report a non-zero exit code.
 */
export async function runImport({
  client,
  Question,
  jobs,
  report,
  state,
  statePath,
  saveState: saveStateFile = saveState,
  log,
  interrupt = { requested: false },
}) {
  let aborted = false;

  for (const job of jobs) {
    if (interrupt.requested) break;

    try {
      await importBucket({
        client,
        Question,
        job,
        report,
        state,
        saveState: saveStateFile,
        statePath,
        log,
        interrupt,
      });
    } catch (error) {
      log.error(
        `${job.exam.appExam} ${job.subject} ${job.year}: import aborted — ${error?.message ?? error}`,
      );
      report.addNote(
        `${job.exam.appExam} ${job.subject} ${job.year}: ${error?.message ?? error}`,
      );

      const failedBucket = report.getBucket(
        job.subject,
        job.year,
        job.exam.appExam,
      );
      if (failedBucket) {
        failedBucket.status = "failed";
        failedBucket.skipReason = "api-error";
        failedBucket.shortage = Math.max(
          0,
          (job.target ?? 0) - failedBucket.alreadyImported,
        );
      }

      aborted = true;
      break;
    }
  }

  return { aborted, interrupted: Boolean(interrupt.requested) };
}
