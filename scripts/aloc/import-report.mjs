/**
 * JSON import report for the standalone ALOC JAMB importer.
 *
 * The report is written to disk at the end of every run (including dry runs)
 * so the result of an unattended import can be reviewed later.
 */
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const REPORT_VERSION = 1;

function bucketKey(examType, subject, year) {
  return `${examType ?? ""}|${subject}|${year}`;
}

export function createImportReport({
  mode = "import",
  options = {},
  startedAt = new Date(),
} = {}) {
  const buckets = new Map();
  const incompatible = [];
  const unmappedSubjects = new Set();
  const notes = [];

  function ensureBucket({
    examType = options.exam ?? null,
    subject,
    alocSubject = null,
    year,
    target,
    availableQuestions = null,
  }) {
    const key = bucketKey(examType, subject, year);
    let bucket = buckets.get(key);

    if (!bucket) {
      bucket = {
        examType,
        subject,
        alocSubject,
        year,
        target,
        availableQuestions,
        imported: 0,
        alreadyImported: 0,
        duplicates: 0,
        incompatible: 0,
        shortage: 0,
        requests: 0,
        credits: 0,
        pages: 0,
        status: "pending",
        // Set when a subject/year is skipped, e.g. "year-not-available" or
        // "404-no-questions". Null for buckets that were actually attempted.
        skipReason: null,
      };
      buckets.set(key, bucket);
    }

    return bucket;
  }

  function recordIncompatible(entry) {
    const record = {
      examType: entry.examType ?? options.exam ?? null,
      subject: entry.subject ?? null,
      year: entry.year ?? null,
      alocQuestionId: entry.alocQuestionId ?? null,
      reason: entry.reason ?? "unknown",
      detail: entry.detail ?? "",
      recordedAt: new Date().toISOString(),
    };

    incompatible.push(record);

    const bucket = buckets.get(
      bucketKey(record.examType, record.subject, record.year),
    );
    if (bucket) bucket.incompatible += 1;

    return record;
  }

  function recordUnmappedSubject(subject, alocSubject) {
    unmappedSubjects.add(JSON.stringify({ subject, alocSubject }));
  }

  function addNote(message) {
    notes.push(String(message));
  }

  function toJSON(extra = {}) {
    const bucketList = [...buckets.values()].sort(
      (a, b) => a.subject.localeCompare(b.subject) || a.year - b.year,
    );

    const totals = {
      exam: options.exam ?? null,
      buckets: bucketList.length,
      target: 0,
      imported: 0,
      alreadyImported: 0,
      duplicates: 0,
      incompatible: 0,
      shortage: 0,
      requests: 0,
      credits: 0,
      skipped: 0,
    };

    for (const bucket of bucketList) {
      totals.target += bucket.target;
      totals.imported += bucket.imported;
      totals.alreadyImported += bucket.alreadyImported;
      totals.duplicates += bucket.duplicates;
      totals.incompatible += bucket.incompatible;
      totals.shortage += bucket.shortage;
      totals.requests += bucket.requests;
      totals.credits += bucket.credits;
      if (bucket.status === "skipped") totals.skipped += 1;
    }

    return {
      reportVersion: REPORT_VERSION,
      mode,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      options,
      totals,
      buckets: bucketList,
      skippedBuckets: bucketList
        .filter((bucket) => bucket.status === "skipped")
        .map((bucket) => ({
          examType: bucket.examType,
          subject: bucket.subject,
          year: bucket.year,
          reason: bucket.skipReason ?? "unknown",
        })),
      incompatibleQuestions: incompatible,
      unmappedSubjects: [...unmappedSubjects].map((value) => JSON.parse(value)),
      notes,
      ...extra,
    };
  }

  return {
    ensureBucket,
    recordIncompatible,
    recordUnmappedSubject,
    addNote,
    toJSON,
    getBucket(subject, year, examType = options.exam ?? null) {
      return buckets.get(bucketKey(examType, subject, year)) ?? null;
    },
  };
}

export function formatReportSummary(reportJson) {
  const lines = [];
  const { totals } = reportJson;

  const examLabel = reportJson.totals?.exam ?? reportJson.options?.exam ?? null;

  if (examLabel) lines.push(`Examination: ${examLabel}`);

  lines.push(
    `${reportJson.mode === "dry-run" ? "Dry run estimate" : "Import result"}: ` +
      `${totals.imported} imported, ${totals.duplicates} duplicates ` +
      `(${totals.alreadyImported} already in MongoDB), ` +
      `${totals.incompatible} incompatible, ${totals.shortage} short of target`,
  );

  lines.push(
    `Requests: ${totals.requests} (${totals.credits} L1 credits).`,
  );

  if (totals.incompatible > 0) {
    lines.push(
      `Incompatible questions kept out of MongoDB: ${totals.incompatible} (see incompatibleQuestions).`,
    );
  }

  if (totals.skipped > 0) {
    lines.push(
      `Skipped subject/years: ${totals.skipped} (see skippedBuckets for reasons).`,
    );
  }

  return lines.join("\n");
}

/** Writes the report atomically so an interrupted run never leaves JSON half-written. */
export async function writeReport(reportJson, filePath) {
  const target = filePath;
  const temporary = `${target}.tmp`;

  await mkdir(dirname(target), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(reportJson, null, 2)}\n`, "utf8");
  await rename(temporary, target);

  return target;
}
