#!/usr/bin/env node
/**
 * Standalone ALOC JAMB past-question importer.
 *
 * Manual tool only: it is never imported by the Next.js app, no route or
 * component calls it, and nothing runs it on startup.
 *
 *   node scripts/aloc/import-jamb.mjs --dry-run
 *   node scripts/aloc/import-jamb.mjs
 *   node scripts/aloc/import-jamb.mjs --subject mathematics --year 2020
 *
 * Reads ALOC_API_KEY and the Mongo connection string (MONGODB_URI, falling back
 * to the app's existing MONGODB_URL) from the environment or .env.local.
 *
 * Behaviour:
 *   - uses only ALOC discovery endpoints + Questions L1 (never explanations)
 *   - 60 English questions per year, 40 for every other JAMB subject
 *   - years 2010 through the latest available year
 *   - cursor pagination, at most 15 questions per request
 *   - idempotent: upserts by ALOC question id and skips existing question text
 *   - resumable: per subject/year cursor is checkpointed after every page
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ALOC_PAGE_SIZE,
  CREDITS_PER_QUESTION_REQUEST,
  createAlocClient,
  redactSecrets,
} from "./aloc-client.mjs";
import { isDuplicateCandidate } from "./dedupe.mjs";
import {
  ALOC_EXAM_TYPE,
  APP_SUBJECTS,
  OPTION_LETTERS,
  TARGET_EXAM,
  canonicalSubject,
  normalizeAlocQuestion,
  questionFingerprint,
} from "./question-normalizer.mjs";
import {
  createImportReport,
  formatReportSummary,
  writeReport,
} from "./import-report.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const START_YEAR = 2010;
const ENGLISH_SUBJECT = "English";
const ENGLISH_TARGET = 60;
const OTHER_SUBJECT_TARGET = 40;
const STATE_VERSION = 1;
const MONGO_OPTIONS = {
  bufferCommands: false,
  serverSelectionTimeoutMS: 30_000,
};

const DEFAULT_STATE_PATH = join(SCRIPT_DIR, ".state", "import-state.json");

function timestamp() {
  return new Date().toISOString().replace("T", " ").replace("Z", "");
}

function createLogger(secrets) {
  const safe = (value) => redactSecrets(value, secrets);

  const write = (level, message) => {
    console.log(`[${timestamp()}] ${level} ${safe(message)}`);
  };

  return {
    info: (message) => write("info ", message),
    warn: (message) => write("warn ", message),
    error: (message) => write("error", message),
  };
}

function printHelp() {
  console.log(`ALOC JAMB past-question importer

Usage:
  node scripts/aloc/import-jamb.mjs [options]

Options:
  --dry-run            Estimate requests, credits and shortages. Writes no questions.
  --subject <name>     Limit to one subject (name, code or app spelling).
  --year <year>        Limit to one examination year.
  --out <path>         Report file path (default scripts/aloc/reports/import-report-<ts>.json).
  --state <path>       Resume state path (default scripts/aloc/.state/import-state.json).
  --rpm <number>       Request pacing, requests per minute (default 30).
  -h, --help           Show this help.

Environment:
  ALOC_API_KEY         Required. Sent as the X-API-Key header.
  MONGODB_URI          Preferred Mongo connection string.
  MONGODB_URL          Fallback used by the application (lib/mongoose.jsx).
  ALOC_BASE_URL        Optional API base URL override (default ALOC production).

Examples:
  node scripts/aloc/import-jamb.mjs --dry-run
  node scripts/aloc/import-jamb.mjs
  node scripts/aloc/import-jamb.mjs --subject mathematics --year 2020
`);
}

function parseArgs(argv) {
  const args = {
    dryRun: false,
    help: false,
    subject: null,
    year: null,
    out: null,
    state: null,
    rpm: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    let name = token;
    let inlineValue = null;

    if (token.startsWith("--")) {
      const equalsAt = token.indexOf("=");
      if (equalsAt !== -1) {
        name = token.slice(0, equalsAt);
        inlineValue = token.slice(equalsAt + 1);
      }
    }

    const takeValue = () => {
      if (inlineValue !== null) return inlineValue;

      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${name} requires a value.`);
      }

      index += 1;
      return next;
    };

    switch (name) {
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      case "--subject":
        args.subject = takeValue();
        break;
      case "--year": {
        const value = Number(takeValue());
        if (!Number.isInteger(value)) {
          throw new Error("--year must be an integer year.");
        }
        args.year = value;
        break;
      }
      case "--out":
        args.out = takeValue();
        break;
      case "--state":
        args.state = takeValue();
        break;
      case "--rpm": {
        const value = Number(takeValue());
        if (!Number.isFinite(value) || value <= 0) {
          throw new Error("--rpm must be a positive number.");
        }
        args.rpm = value;
        break;
      }
      default:
        throw new Error(`Unknown option: ${token}`);
    }
  }

  return args;
}

function loadEnvFiles(log) {
  const loaded = [];

  for (const fileName of [".env.local", ".env"]) {
    const filePath = resolve(process.cwd(), fileName);
    if (!existsSync(filePath)) continue;

    if (typeof process.loadEnvFile !== "function") {
      log.warn(
        `Found ${fileName} but this Node version cannot load it automatically. Run with: node --env-file=${fileName} scripts/aloc/import-jamb.mjs`,
      );
      continue;
    }

    try {
      process.loadEnvFile(filePath);
      loaded.push(fileName);
    } catch (error) {
      log.warn(`Could not read ${fileName}: ${error?.message ?? error}`);
    }
  }

  return loaded;
}

function wordKey(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function readMongoConfig() {
  const uri = process.env.MONGODB_URI?.trim() || "";
  if (uri) return { uri, envName: "MONGODB_URI" };

  const fallback = process.env.MONGODB_URL?.trim() || "";
  if (fallback) return { uri: fallback, envName: "MONGODB_URL" };

  return { uri: "", envName: null };
}

function loadState(statePath) {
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

function saveState(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true });
  const temporary = `${statePath}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(temporary, statePath);
}

/**
 * ALOC answers 404 when a filtered selection has no questions, which happens
 * for sparse subject/year pairs. That is a normal outcome, not a failure.
 */
function isNoQuestionsError(error) {
  if (!error) return false;
  if (error.status === 404) return true;

  return /No questions found/i.test(String(error?.message ?? ""));
}

function jambYearCount(row) {
  const breakdown = row?.breakdown;

  if (breakdown && typeof breakdown === "object") {
    const fromBreakdown = Number(breakdown.jamb);
    if (Number.isFinite(fromBreakdown)) return Math.max(0, fromBreakdown);
  }

  const examTypes = Array.isArray(row?.examTypes)
    ? row.examTypes.map((value) => String(value).toLowerCase())
    : [];

  if (examTypes.includes(ALOC_EXAM_TYPE)) {
    const total = Number(row?.questionCount);
    return Number.isFinite(total) ? Math.max(0, total) : 0;
  }

  return 0;
}

function collectSubjects(rawSubjects) {
  const subjects = [];

  for (const item of rawSubjects) {
    const alocName = typeof item?.name === "string" ? item.name.trim() : "";
    if (!alocName) continue;

    const examTypes = Array.isArray(item.examTypes)
      ? item.examTypes.map((value) => String(value).toLowerCase())
      : [];

    if (!examTypes.includes(ALOC_EXAM_TYPE)) continue;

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
      questionCount:
        Number.isFinite(Number(item.questionCount)) && Number(item.questionCount) >= 0
          ? Number(item.questionCount)
          : null,
    });
  }

  return subjects;
}

function selectSubjects(subjects, query) {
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
      `No JAMB subject matches "${query}". Available: ${available || "none"}.`,
    );
  }

  return matches;
}

/** Warns (without failing) if the mirrored subject list drifted from the app. */
function checkAppSubjectDrift(log) {
  const constantsPath = resolve(
    SCRIPT_DIR,
    "..",
    "..",
    "lib",
    "practice",
    "constants.js",
  );

  if (!existsSync(constantsPath)) return;

  try {
    const source = readFileSync(constantsPath, "utf8");
    const missing = APP_SUBJECTS.filter(
      (subject) => !source.includes(`"${subject}"`) && !source.includes(`'${subject}'`),
    );

    if (missing.length > 0) {
      log.warn(
        `lib/practice/constants.js no longer lists: ${missing.join(", ")}. Update APP_SUBJECTS in scripts/aloc/question-normalizer.mjs.`,
      );
    }
  } catch {
    // Best-effort check only.
  }
}

async function loadExistingCounts(Question) {
  const importedRows = await Question.aggregate([
    {
      $match: {
        exam: TARGET_EXAM,
        alocQuestionId: { $exists: true, $ne: null },
      },
    },
    { $group: { _id: { subject: "$subject", year: "$year" }, count: { $sum: 1 } } },
  ]);

  const manualRows = await Question.aggregate([
    {
      $match: {
        exam: TARGET_EXAM,
        $or: [
          { alocQuestionId: { $exists: false } },
          { alocQuestionId: null },
        ],
      },
    },
    { $group: { _id: { subject: "$subject", year: "$year" }, count: { $sum: 1 } } },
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

function ensureQuestionIndexes(log, Question) {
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

function printTable(buckets) {
  const columns = [
    { key: "subject", label: "Subject", width: 26 },
    { key: "year", label: "Year", width: 6 },
    { key: "target", label: "Target", width: 7 },
    { key: "alreadyImported", label: "Have", width: 6 },
    { key: "imported", label: "New", width: 5 },
    { key: "duplicates", label: "Dup", width: 5 },
    { key: "incompatible", label: "Skip", width: 5 },
    { key: "shortage", label: "Short", width: 6 },
    { key: "requests", label: "Req", width: 5 },
    { key: "credits", label: "Cr", width: 4 },
    { key: "status", label: "Status", width: 20 },
  ];

  const header = columns
    .map((column) => column.label.padEnd(column.width))
    .join(" ");
  console.log(header);
  console.log("-".repeat(header.length));

  for (const bucket of buckets) {
    const line = columns
      .map((column) => {
        if (column.key === "status") {
          const label = bucket.skipReason ?? bucket.status ?? "";
          return String(label).padEnd(column.width);
        }

        const value = bucket[column.key] ?? 0;
        return String(value).padEnd(column.width);
      })
      .join(" ");
    console.log(line);
  }
}

async function importBucket({
  client,
  Question,
  job,
  report,
  state,
  statePath,
  log,
  interrupt,
}) {
  const { subject, alocSubject, year, target } = job;
  const bucket = report.ensureBucket({
    subject,
    alocSubject,
    year,
    target,
    availableQuestions: job.available,
  });

  const bucketKey = `${subject}|${year}`;
  const bucketState = state.buckets[bucketKey] ?? {};
  const alreadyImported = job.existingImported;
  bucket.alreadyImported = alreadyImported;

  const remaining = Math.max(0, target - alreadyImported);

  if (remaining === 0) {
    bucket.status = "already_satisfied";
    log.info(`${subject} ${year}: target already met (${alreadyImported}/${target}).`);
    return bucket;
  }

  // Discovery already listed this subject's JAMB years. Skipping here means a
  // year the subject does not offer costs no request and no credit.
  if (job.yearAvailable === false) {
    bucket.status = "skipped";
    bucket.skipReason = "year-not-available";
    bucket.shortage = Math.max(0, target - alreadyImported);
    log.warn(`${subject} ${year}: year not available on ALOC, skipping`);
    return bucket;
  }

  const importedIds = new Set(
    await Question.find({
      exam: TARGET_EXAM,
      year,
      subject,
      alocQuestionId: { $exists: true, $ne: null },
    }).distinct("alocQuestionId"),
  );

  const knownTexts = new Set(
    (
      await Question.find({ exam: TARGET_EXAM, year, subject })
        .select({ question: 1 })
        .lean()
    ).map((row) => questionFingerprint(row.question, row.passage)),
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
        examType: ALOC_EXAM_TYPE,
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
      bucket.shortage = Math.max(0, target - alreadyImported);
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

      const normalized = normalizeAlocQuestion(raw, { subject, year });

      if (normalized.status !== "ready") {
        report.recordIncompatible({
          subject,
          year,
          alocQuestionId: normalized.alocQuestionId,
          reason: normalized.reason,
          detail: normalized.detail,
        });
        continue;
      }

      const doc = normalized.doc;

      const fingerprint = questionFingerprint(doc.question, doc.passage);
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
          filter: { alocQuestionId: doc.alocQuestionId },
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
            `${subject} ${year}: ${writeErrors.length - duplicateErrors} write error(s): ${String(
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
    saveState(statePath, state);

    const pageNew = importedThisRun - pageStart.imported;
    const pageDuplicates = bucket.duplicates - pageStart.duplicates;
    const pageIncompatible = bucket.incompatible - pageStart.incompatible;

    log.info(
      `${subject} ${year}: page ${bucket.pages} → ${pageNew} new, ` +
        `${pageDuplicates} duplicate, ${pageIncompatible} incompatible ` +
        `(${alreadyImported + importedThisRun}/${target}) | ` +
        `${bucket.credits} credit(s), ${after.creditsRemaining ?? "?"} remaining`,
    );

    if (page.questions.length < ALOC_PAGE_SIZE && !page.hasMore) {
      hasMore = false;
    }
  }

  const total = alreadyImported + importedThisRun;
  bucket.shortage = Math.max(0, target - total);
  bucket.status = interrupted
    ? "interrupted"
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

function defaultReportPath() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(SCRIPT_DIR, "reports", `import-report-${stamp}.json`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return 0;
  }

  const envFiles = loadEnvFiles({
    warn: (message) => console.log(`[${timestamp()}] warn  ${message}`),
  });

  const apiKey = process.env.ALOC_API_KEY?.trim() || "";
  const mongo = readMongoConfig();
  const secrets = [apiKey, mongo.uri].filter(Boolean);
  const log = createLogger(secrets);

  log.info(
    `ALOC JAMB importer starting in ${args.dryRun ? "DRY-RUN" : "IMPORT"} mode.`,
  );

  if (envFiles.length > 0) log.info(`Loaded environment from ${envFiles.join(", ")}.`);

  if (!apiKey) {
    log.error(
      "ALOC_API_KEY is not set. Add it to .env.local (never commit it) or export it in your shell.",
    );
    return 1;
  }

  if (!mongo.uri) {
    log.error(
      "No MongoDB connection string found. Set MONGODB_URI (preferred) or MONGODB_URL.",
    );
    return 1;
  }

  log.info(`Using ${mongo.envName} for MongoDB (value hidden).`);

  checkAppSubjectDrift(log);

  const client = createAlocClient({
    apiKey,
    baseUrl: process.env.ALOC_BASE_URL?.trim() || undefined,
    requestsPerMinute: args.rpm ?? undefined,
    logger: {
      warn: (message) => log.warn(message),
    },
  });

  const interrupt = { requested: false };
  process.on("SIGINT", () => {
    if (interrupt.requested) {
      log.warn("Second interrupt received; exiting immediately.");
      process.exit(130);
    }
    interrupt.requested = true;
    log.warn("Stopping after the current page. Progress is checkpointed.");
  });

  // ---- Discovery (0 credits) -------------------------------------------
  log.info(`Discovering JAMB subjects via ${client.baseUrl}.`);

  const catalog = collectSubjects(await client.listSubjects());

  if (catalog.length === 0) {
    log.error("ALOC returned no JAMB subjects from /subjects.");
    return 1;
  }

  const selected = selectSubjects(catalog, args.subject)
    .map((subject) => ({ ...subject }))
    .sort((a, b) => {
      if (a.subject === ENGLISH_SUBJECT) return -1;
      if (b.subject === ENGLISH_SUBJECT) return 1;
      return a.subject.localeCompare(b.subject);
    });

  const availability = new Map();
  let latestYear = null;

  for (const subject of selected) {
    const rows = await client.listSubjectYears(subject.alocName);
    const byYear = new Map();

    for (const row of rows) {
      const year = Number(row?.year);
      if (!Number.isInteger(year)) continue;

      const count = jambYearCount(row);
      if (count > 0) byYear.set(year, count);
    }

    availability.set(subject.subject, byYear);

    for (const year of byYear.keys()) {
      if (latestYear === null || year > latestYear) latestYear = year;
    }

    log.info(
      `${subject.subject} (${subject.alocName}): ${byYear.size} JAMB year(s) available` +
        (subject.mapped ? "" : " [no app subject mapping — flagged for review]"),
    );
  }

  if (latestYear === null) {
    log.error("ALOC reported no JAMB questions for the selected subject(s).");
    return 1;
  }

  let years;

  if (args.year !== null) {
    if (args.year < START_YEAR) {
      log.warn(
        `--year ${args.year} is before ${START_YEAR}; importing it because you asked explicitly.`,
      );
    }
    years = [args.year];
  } else {
    if (latestYear < START_YEAR) {
      log.error(`Latest available JAMB year (${latestYear}) is before ${START_YEAR}.`);
      return 1;
    }
    years = [];
    for (let year = START_YEAR; year <= latestYear; year += 1) years.push(year);
  }

  log.info(
    `Targets: ${ENGLISH_TARGET} English questions per year, ${OTHER_SUBJECT_TARGET} per other subject, years ${years[0]}–${years[years.length - 1]}.`,
  );

  const report = createImportReport({
    mode: args.dryRun ? "dry-run" : "import",
    options: {
      dryRun: args.dryRun,
      subject: args.subject,
      year: args.year,
      years: args.year === null ? { from: years[0], to: years[years.length - 1] } : null,
      pageSize: ALOC_PAGE_SIZE,
      exam: TARGET_EXAM,
      alocBaseUrl: client.baseUrl,
      requestsPerMinute: args.rpm ?? 30,
      mongoEnv: mongo.envName,
    },
  });

  for (const subject of selected) {
    if (!subject.mapped) {
      report.recordUnmappedSubject(subject.subject, subject.alocName);
    }
  }

  // ---- MongoDB ----------------------------------------------------------
  const { default: mongoose } = await import("mongoose");

  let Question = null;

  try {
    await mongoose.connect(mongo.uri, MONGO_OPTIONS);

    // The model mirrors lib/models/question.schema.jsx (same field names,
    // timestamps and default collection) plus the importer-only ALOC id.
    const questionSchema = new mongoose.Schema(
      {
        exam: { type: String, required: true, uppercase: true },
        year: { type: Number, required: true },
        subject: { type: String, required: true },
        question: { type: String, required: true },
        passage: { type: String, default: null },
        passageGroup: { type: String, default: null },
        options: {
          A: { type: String, required: true },
          B: { type: String, required: true },
          C: { type: String, required: true },
          D: { type: String, required: true },
          E: { type: String },
        },
        answer: {
          type: String,
          enum: OPTION_LETTERS,
          required: true,
        },
        explaination: { type: String, default: null },
        imgUrl: { type: String, default: null },
        alocQuestionId: {
          type: String,
          default: undefined,
          unique: true,
          sparse: true,
        },
      },
      { timestamps: true },
    );

    Question =
      mongoose.models.Question || mongoose.model("Question", questionSchema);

    log.info(`Connected to MongoDB; collection "${Question.collection.name}".`);
  } catch (error) {
    log.error(`MongoDB connection failed: ${error?.message ?? error}`);
    await mongoose.disconnect().catch(() => {});
    return 1;
  }

  try {
    if (!args.dryRun) {
      await ensureQuestionIndexes(log, Question);
    }

    const existing = await loadExistingCounts(Question);

    // ---- Build buckets ------------------------------------------------
    const jobs = [];

    for (const subject of selected) {
      const byYear = availability.get(subject.subject) ?? new Map();
      const target = subject.subject === ENGLISH_SUBJECT ? ENGLISH_TARGET : OTHER_SUBJECT_TARGET;

      for (const year of years) {
        const key = `${subject.subject}|${year}`;
        jobs.push({
          subject: subject.subject,
          alocSubject: subject.alocName,
          year,
          target,
          available: byYear.get(year) ?? 0,
          // The year catalog is authoritative: absent means ALOC has no JAMB
          // questions for that subject/year, so no request should be spent.
          yearAvailable: byYear.has(year),
          existingImported: existing.imported.get(key) ?? 0,
        });
      }
    }

    // ---- Dry run ------------------------------------------------------
    if (args.dryRun) {
      let questionRequests = 0;
      let shortage = 0;
      let blockedByAvailability = 0;

      for (const job of jobs) {
        const remaining = Math.max(0, job.target - job.existingImported);
        const capacity = Math.min(remaining, job.available);
        const requests = capacity > 0 ? Math.ceil(capacity / ALOC_PAGE_SIZE) : 0;

        questionRequests += requests;
        if (remaining > job.available) {
          shortage += remaining - job.available;
          blockedByAvailability += 1;
        }

        const bucket = report.ensureBucket({
          subject: job.subject,
          alocSubject: job.alocSubject,
          year: job.year,
          target: job.target,
          availableQuestions: job.available,
        });

        bucket.alreadyImported = job.existingImported;
        bucket.requests = requests;
        bucket.credits = requests * CREDITS_PER_QUESTION_REQUEST;
        bucket.shortage = Math.max(0, remaining - job.available);
        bucket.skipReason = job.available === 0 ? "year-not-available" : null;
        bucket.status =
          remaining === 0
            ? "already_satisfied"
            : job.available === 0
              ? "skipped"
              : bucket.shortage > 0
                ? "shortage"
                : "ready";
      }

      const discoveryRequests = 1 + selected.length;
      const credits = questionRequests * CREDITS_PER_QUESTION_REQUEST;

      const reportJson = report.toJSON({
        estimate: {
          buckets: jobs.length,
          discoveryRequests,
          questionRequests,
          totalRequests: discoveryRequests + questionRequests,
          credits,
          shortage,
          bucketsLimitedByAvailability: blockedByAvailability,
          assumptions: [
            `Each /questions page requests the maximum ${ALOC_PAGE_SIZE} questions and costs ${CREDITS_PER_QUESTION_REQUEST} L1 credit.`,
            "Discovery (/subjects, /subjects/{subject}/years) costs 0 credits.",
            "Questions with passages, missing options or unrecognised answers still consume a credit and may require extra pages.",
            "No question pages are requested during a dry run; counts come from ALOC's year catalog and your existing documents.",
          ],
        },
      });

      printTable(reportJson.buckets);
      console.log("");
      log.info(
        `Dry run: ${reportJson.estimate.totalRequests} request(s) ` +
          `(${reportJson.estimate.discoveryRequests} discovery + ${reportJson.estimate.questionRequests} questions), ` +
          `≈${reportJson.estimate.credits} credit(s), ${shortage} question(s) short of target.`,
      );

      const reportPath = await writeReport(reportJson, args.out ?? defaultReportPath());
      log.info(`Report written to ${reportPath}`);
      log.info("No questions were written. Re-run without --dry-run to import.");
      return 0;
    }

    // ---- Import -------------------------------------------------------
    const statePath = args.state
      ? resolve(process.cwd(), args.state)
      : DEFAULT_STATE_PATH;
    const state = loadState(statePath);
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
          statePath,
          log,
          interrupt,
        });
      } catch (error) {
        // Anything that is not a "no questions" 404 is a real failure: stop
        // the run and surface it through a non-zero exit code.
        log.error(
          `${job.subject} ${job.year}: import aborted — ${error?.message ?? error}`,
        );
        report.addNote(`${job.subject} ${job.year}: ${error?.message ?? error}`);

        const failedBucket = report.getBucket(job.subject, job.year);
        if (failedBucket) {
          failedBucket.status = "failed";
          failedBucket.skipReason = "api-error";
          failedBucket.shortage = Math.max(
            0,
            job.target - failedBucket.alreadyImported,
          );
        }

        aborted = true;
        break;
      }
    }

    const reportJson = report.toJSON();
    printTable(reportJson.buckets);
    console.log("");
    console.log(formatReportSummary(reportJson));

    const stats = client.getStats();
    if (stats.creditsRemaining !== null) {
      log.info(`ALOC credits remaining (last reported): ${stats.creditsRemaining}.`);
    }

    const reportPath = await writeReport(reportJson, args.out ?? defaultReportPath());
    log.info(`Report written to ${reportPath}`);

    if (interrupt.requested) {
      log.warn("Import interrupted. Re-run the same command to resume.");
      return 130;
    }

    if (aborted) {
      log.error("Import stopped after an unexpected error. See the report notes.");
      return 1;
    }

    return 0;
  } finally {
    await mongoose.disconnect().catch(() => {});
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    const message = redactSecrets(
      error?.message ?? String(error),
      [process.env.ALOC_API_KEY, process.env.MONGODB_URI, process.env.MONGODB_URL].filter(
        Boolean,
      ),
    );
    console.error(`[${timestamp()}] error ${message}`);
    process.exitCode = 1;
  });
