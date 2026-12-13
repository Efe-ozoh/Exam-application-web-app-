#!/usr/bin/env node
/**
 * Standalone ALOC past-question importer for JAMB, WAEC and NECO.
 *
 * Manual tool only: it is never imported by the Next.js app, no route or
 * component calls it, and nothing runs it on startup.
 *
 *   node scripts/aloc/import-jamb.mjs --year 2018
 *   node scripts/aloc/import-exam.mjs --exam waec --year 2018
 *   node scripts/aloc/import-exam.mjs --exam neco --dry-run
 *   node scripts/aloc/import-exam.mjs --exam waec --subject mathematics
 *
 * Reads ALOC_API_KEY and the Mongo connection string (MONGODB_URI, falling back
 * to the app's existing MONGODB_URL) from the environment or .env.local.
 *
 * Behaviour:
 *   - uses ALOC discovery endpoints (0 credits) to learn each exam's real
 *     subjects and years; nothing about WAEC/NECO coverage is assumed
 *   - JAMB keeps its 60 English / 40 other-subject targets
 *   - WAEC and NECO import exactly what ALOC has for the year, with no
 *     invented questions and no fixed target
 *   - cursor pagination, at most 15 questions per request
 *   - idempotent: upserts by ALOC question id; text duplicates within the same
 *     exam/year/subject are skipped
 *   - resumable: per exam state and report files, a cursor checkpointed after
 *     every page
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ALOC_PAGE_SIZE,
  CREDITS_PER_QUESTION_REQUEST,
  createAlocClient,
  redactSecrets,
} from "./aloc-client.mjs";
import {
  DEFAULT_EXAM,
  SUPPORTED_EXAMS,
  resolveExam,
} from "./exams.mjs";
import {
  availableYears,
  collectSubjects,
  selectSubjects,
  yearAvailability,
} from "./discovery.mjs";
import {
  buildJobs,
  ensureQuestionIndexes,
  estimateDryRun,
  loadExistingCounts,
  loadState,
  runImport,
  saveState,
} from "./import-runner.mjs";
import {
  createImportReport,
  formatReportSummary,
  writeReport,
} from "./import-report.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ENGLISH_SUBJECT = "English";
/** JAMB's historical default range. WAEC/NECO use discovered years only. */
const START_YEAR = 2010;
const MONGO_OPTIONS = {
  bufferCommands: false,
  serverSelectionTimeoutMS: 30_000,
};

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
  console.log(`ALOC past-question importer (JAMB, WAEC, NECO)

Usage:
  node scripts/aloc/import-exam.mjs [options]

Options:
  --exam <name>        jamb (default), waec or neco.
  --dry-run            Estimate requests, credits and shortages. Writes no questions.
  --subject <name>     Limit to one subject (name, code or app spelling).
  --year <year>        Limit to one examination year.
  --out <path>         Report file path (default scripts/aloc/reports/import-report-<exam>-<ts>.json).
  --state <path>       Resume state path (default scripts/aloc/.state/import-state-<exam>.json).
  --rpm <number>       Request pacing, requests per minute (default 30).
  -h, --help           Show this help.

Environment:
  ALOC_API_KEY         Required. Sent as the X-API-Key header.
  MONGODB_URI          Preferred Mongo connection string.
  MONGODB_URL          Fallback used by the application (lib/mongoose.jsx).
  ALOC_BASE_URL        Optional API base URL override (default ALOC production).

Examples:
  node scripts/aloc/import-exam.mjs --exam waec --year 2018
  node scripts/aloc/import-exam.mjs --exam neco --dry-run
  node scripts/aloc/import-jamb.mjs --year 2018
`);
}

function parseArgs(argv) {
  const args = {
    exam: DEFAULT_EXAM,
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
      case "--exam":
        args.exam = takeValue();
        break;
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
        `Found ${fileName} but this Node version cannot load it automatically. Run with: node --env-file=${fileName} scripts/aloc/import-exam.mjs`,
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

function readMongoConfig() {
  const uri = process.env.MONGODB_URI?.trim() || "";
  if (uri) return { uri, envName: "MONGODB_URI" };

  const fallback = process.env.MONGODB_URL?.trim() || "";
  if (fallback) return { uri: fallback, envName: "MONGODB_URL" };

  return { uri: "", envName: null };
}

function printTable(buckets) {
  const columns = [
    { key: "examType", label: "Exam", width: 5 },
    { key: "subject", label: "Subject", width: 26 },
    { key: "year", label: "Year", width: 6 },
    { key: "target", label: "Target", width: 7 },
    { key: "availableQuestions", label: "Avail", width: 6 },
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

        if (column.key === "availableQuestions") {
          const value = bucket[column.key];
          return String(value === null || value === undefined ? "-" : value).padEnd(
            column.width,
          );
        }

        const value = bucket[column.key] ?? 0;
        return String(value).padEnd(column.width);
      })
      .join(" ");
    console.log(line);
  }
}

function defaultReportPath(exam) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(
    SCRIPT_DIR,
    "reports",
    `import-report-${exam.key}-${stamp}.json`,
  );
}

function defaultStatePath(exam) {
  return join(SCRIPT_DIR, ".state", `import-state-${exam.key}.json`);
}

export async function runCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);

  if (args.help) {
    printHelp();
    return 0;
  }

  const exam = resolveExam(args.exam);

  const envFiles = loadEnvFiles({
    warn: (message) => console.log(`[${timestamp()}] warn  ${message}`),
  });

  const apiKey = process.env.ALOC_API_KEY?.trim() || "";
  const mongo = readMongoConfig();
  const secrets = [apiKey, mongo.uri].filter(Boolean);
  const log = createLogger(secrets);

  log.info(
    `ALOC ${exam.appExam} importer starting in ${args.dryRun ? "DRY-RUN" : "IMPORT"} mode.`,
  );

  if (envFiles.length > 0) {
    log.info(`Loaded environment from ${envFiles.join(", ")}.`);
  }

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
  log.info(`Discovering ${exam.appExam} subjects via ${client.baseUrl}.`);

  const catalog = collectSubjects(await client.listSubjects(), exam.key);

  if (catalog.length === 0) {
    log.error(`ALOC returned no ${exam.appExam} subjects from /subjects.`);
    return 1;
  }

  const selected = selectSubjects(catalog, args.subject, exam.appExam)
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
    const byYear = yearAvailability(rows, exam.key);

    availability.set(subject.subject, byYear);

    for (const year of availableYears(byYear)) {
      if (latestYear === null || year > latestYear) latestYear = year;
    }

    log.info(
      `${subject.subject} (${subject.alocName}): ${availableYears(byYear).length} ` +
        `${exam.appExam} year(s) available` +
        (subject.mapped ? "" : " [no app subject mapping — flagged for review]"),
    );
  }

  if (latestYear === null) {
    log.error(
      `ALOC reported no ${exam.appExam} questions for the selected subject(s).`,
    );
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
  } else if (exam.fixedTargets) {
    // JAMB keeps its historical range so existing commands behave the same.
    if (latestYear < START_YEAR) {
      log.error(
        `Latest available ${exam.appExam} year (${latestYear}) is before ${START_YEAR}.`,
      );
      return 1;
    }
    years = [];
    for (let year = START_YEAR; year <= latestYear; year += 1) years.push(year);
  } else {
    // WAEC and NECO use only the years discovery reported; no range is
    // assumed and no missing year is invented.
    years = [...new Set(
      [...availability.values()].flatMap((byYear) => availableYears(byYear)),
    )].sort((a, b) => a - b);

    if (years.length === 0) {
      log.error(`No ${exam.appExam} years were reported by discovery.`);
      return 1;
    }
  }

  if (exam.fixedTargets) {
    log.info(
      `Targets: fixed JAMB targets (60 English, 40 other subjects), years ${years[0]}–${years[years.length - 1]}.`,
    );
  } else {
    log.info(
      `Targets: all ${exam.appExam} questions ALOC reports, years ${years[0]}–${years[years.length - 1]}.`,
    );
  }

  const report = createImportReport({
    mode: args.dryRun ? "dry-run" : "import",
    options: {
      dryRun: args.dryRun,
      exam: exam.appExam,
      examKey: exam.key,
      subject: args.subject,
      year: args.year,
      years:
        args.year === null
          ? { from: years[0], to: years[years.length - 1] }
          : null,
      pageSize: ALOC_PAGE_SIZE,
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
          enum: ["A", "B", "C", "D", "E"],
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

    const existing = await loadExistingCounts(Question, exam.appExam);

    const jobs = buildJobs({
      exam,
      subjects: selected,
      availability,
      years,
      existing,
    });

    // ---- Dry run --------------------------------------------------------
    if (args.dryRun) {
      const estimate = estimateDryRun({ jobs, report, exam });
      const discoveryRequests = 1 + selected.length;

      const reportJson = report.toJSON({
        estimate: {
          exam: exam.appExam,
          buckets: jobs.length,
          discoveryRequests,
          questionRequests: estimate.questionRequests,
          totalRequests: discoveryRequests + estimate.questionRequests,
          credits: estimate.credits,
          shortage: estimate.shortage,
          bucketsLimitedByAvailability: estimate.blockedByAvailability,
          bucketsWithUnknownCounts: estimate.unknownCounts,
          assumptions: [
            `Each /questions page requests the maximum ${ALOC_PAGE_SIZE} questions and costs ${CREDITS_PER_QUESTION_REQUEST} L1 credit.`,
            "Discovery (/subjects, /subjects/{subject}/years) costs 0 credits.",
            "Questions with passages, missing options or unrecognised answers still consume a credit and may require extra pages.",
            "No question pages are requested during a dry run; counts come from ALOC's year catalog and your existing documents.",
            "WAEC and NECO have no fixed target: their target is the count discovery reports.",
          ],
        },
      });

      printTable(reportJson.buckets);
      console.log("");
      log.info(
        `Dry run: ${reportJson.estimate.totalRequests} request(s) ` +
          `(${reportJson.estimate.discoveryRequests} discovery + ${reportJson.estimate.questionRequests} questions), ` +
          `≈${reportJson.estimate.credits} credit(s), ${estimate.shortage} question(s) short of target` +
          (estimate.unknownCounts > 0
            ? `, ${estimate.unknownCounts} bucket(s) with no reported count need a real run to size.`
            : "."),
      );

      const reportPath = await writeReport(
        reportJson,
        args.out ?? defaultReportPath(exam),
      );
      log.info(`Report written to ${reportPath}`);
      log.info("No questions were written. Re-run without --dry-run to import.");
      return 0;
    }

    // ---- Import ---------------------------------------------------------
    const statePath = args.state
      ? resolve(process.cwd(), args.state)
      : defaultStatePath(exam);
    const state = loadState(statePath);

    const outcome = await runImport({
      client,
      Question,
      jobs,
      report,
      state,
      statePath,
      saveState,
      log,
      interrupt,
    });

    const reportJson = report.toJSON();
    printTable(reportJson.buckets);
    console.log("");
    console.log(formatReportSummary(reportJson));

    const stats = client.getStats();
    if (stats.creditsRemaining !== null) {
      log.info(`ALOC credits remaining (last reported): ${stats.creditsRemaining}.`);
    }

    const reportPath = await writeReport(
      reportJson,
      args.out ?? defaultReportPath(exam),
    );
    log.info(`Report written to ${reportPath}`);

    if (outcome.interrupted) {
      log.warn("Import interrupted. Re-run the same command to resume.");
      return 130;
    }

    if (outcome.aborted) {
      log.error("Import stopped after an unexpected error. See the report notes.");
      return 1;
    }

    return 0;
  } finally {
    await mongoose.disconnect().catch(() => {});
  }
}

const invokedDirectly =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      const message = redactSecrets(
        error?.message ?? String(error),
        [
          process.env.ALOC_API_KEY,
          process.env.MONGODB_URI,
          process.env.MONGODB_URL,
        ].filter(Boolean),
      );
      console.error(`[${timestamp()}] error ${message}`);
      process.exitCode = 1;
    });
}
