/**
 * Tests for the multi-examination ALOC importer (JAMB, WAEC, NECO).
 *
 * No network and no real MongoDB: the ALOC client is either a stub or the real
 * client with a fake `fetchImpl`, and questions live in a throwaway in-memory
 * store that implements only the query shapes the importer uses.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createAlocClient } from "../scripts/aloc/aloc-client.mjs";
import {
  collectSubjects,
  availableYears,
  yearAvailability,
} from "../scripts/aloc/discovery.mjs";
import {
  buildAlocQuestionId,
  getExamTarget,
  resolveExam,
} from "../scripts/aloc/exams.mjs";
import {
  buildJobs,
  estimateDryRun,
  runImport,
} from "../scripts/aloc/import-runner.mjs";
import { createImportReport, formatReportSummary } from "../scripts/aloc/import-report.mjs";
import {
  normalizeAlocQuestion,
  questionFingerprint,
} from "../scripts/aloc/question-normalizer.mjs";

/* ------------------------------------------------------------------ helpers */

function matches(doc, query) {
  return Object.entries(query).every(([key, expected]) => {
    const actual = doc[key];

    if (expected && typeof expected === "object" && !Array.isArray(expected)) {
      if ("$exists" in expected) {
        const exists = actual !== undefined && actual !== null;
        if (Boolean(expected.$exists) !== exists) return false;
      }
      if ("$ne" in expected && actual === expected.$ne) return false;
      return true;
    }

    return actual === expected;
  });
}

/** Minimal in-memory stand-in for the Mongoose Question model. */
function createMemoryQuestionStore(initial = []) {
  const docs = initial.map((doc) => ({ ...doc }));
  let sequence = docs.length;

  function find(query) {
    const rows = () => docs.filter((doc) => matches(doc, query));
    const chain = {
      select() {
        return chain;
      },
      lean() {
        return Promise.resolve(rows().map((doc) => ({ ...doc })));
      },
      distinct(field) {
        return Promise.resolve([
          ...new Set(rows().map((doc) => doc[field]).filter((v) => v !== undefined)),
        ]);
      },
      then(resolve, reject) {
        return Promise.resolve(rows().map((doc) => ({ ...doc }))).then(
          resolve,
          reject,
        );
      },
    };

    return chain;
  }

  return {
    docs,
    find,
    collection: { name: "questions" },
    async createIndexes() {
      return "ok";
    },
    async bulkWrite(operations) {
      let upsertedCount = 0;
      let matchedCount = 0;

      for (const operation of operations) {
        const { filter, update } = operation.updateOne;
        const index = docs.findIndex((doc) => matches(doc, filter));

        if (index >= 0) {
          matchedCount += 1;
          continue;
        }

        sequence += 1;
        docs.push({ _id: `mem-${sequence}`, ...update.$setOnInsert });
        upsertedCount += 1;
      }

      return { upsertedCount, matchedCount };
    },
  };
}

function rawQuestion({
  id,
  subject = "Mathematics",
  year = 2018,
  text = "What is 1 + 1?",
  options = { a: "1", b: "2", c: "3", d: "4" },
  answer = "B",
  ...extra
}) {
  return { id, subject, year, text, options, correctAnswer: answer, ...extra };
}

function stubClient(handler) {
  const stats = {
    questionRequests: 0,
    discoveryRequests: 0,
    creditsUsed: 0,
    creditsRemaining: 120,
  };
  const calls = [];

  return {
    calls,
    getStats: () => ({ ...stats }),
    async listQuestions(params) {
      calls.push({ ...params });
      // Counted before the handler runs, like the real client counts a request
      // that came back as an error.
      stats.questionRequests += 1;
      const result = await handler(params);
      stats.creditsUsed += 1;
      return result;
    },
  };
}

const silentLog = { info() {}, warn() {}, error() {} };

function makeJobs({ examKey, subjects, availability, years, existing }) {
  return buildJobs({
    exam: resolveExam(examKey),
    subjects: subjects.map((subject) => ({ subject, alocName: subject })),
    availability,
    years,
    existing: existing ?? { imported: new Map(), manual: new Map() },
  });
}

function makeReport(examKey) {
  return createImportReport({
    mode: "import",
    options: { exam: resolveExam(examKey).appExam },
  });
}

async function importJobs({ jobs, store, client, report, state, interrupt }) {
  const usedReport = report ?? makeReport(jobs[0]?.exam.key ?? "jamb");
  const usedState = state ?? { version: 1, buckets: {} };

  const outcome = await runImport({
    client,
    Question: store,
    jobs,
    report: usedReport,
    state: usedState,
    statePath: "/tmp/aloc-test-state.json",
    saveState: () => {},
    log: silentLog,
    interrupt,
  });

  return { report: usedReport, state: usedState, outcome };
}

/* -------------------------------------------------------------------- tests */

test("JAMB stays the default exam with its bare ALOC id and 60/40 targets", () => {
  const exam = resolveExam();

  assert.equal(exam.key, "jamb");
  assert.equal(exam.appExam, "JAMB");
  assert.equal(resolveExam("UTME").key, "jamb");
  assert.equal(
    buildAlocQuestionId({ examKey: "jamb", alocQuestionId: "abc" }),
    "abc",
  );
  assert.equal(
    buildAlocQuestionId({ examKey: "neco", alocQuestionId: "abc" }),
    "neco:abc",
  );

  const normalized = normalizeAlocQuestion(rawQuestion({ id: "abc" }));

  assert.equal(normalized.status, "ready");
  assert.equal(normalized.doc.exam, "JAMB");
  assert.equal(normalized.doc.alocQuestionId, "abc");

  assert.equal(getExamTarget({ exam, subject: "English", available: 75 }), 60);
  assert.equal(getExamTarget({ exam, subject: "Physics", available: 75 }), 40);

  const waec = resolveExam("waec");
  assert.equal(getExamTarget({ exam: waec, subject: "English", available: 22 }), 22);
  assert.equal(getExamTarget({ exam: waec, subject: "English", available: null }), null);
});

test("a WAEC paper imports with exam WAEC and prefixed ALOC ids", async () => {
  const store = createMemoryQuestionStore();
  const client = stubClient(async () => ({
    questions: [
      rawQuestion({ id: "waec-1", text: "WAEC question one" }),
      rawQuestion({ id: "waec-2", text: "WAEC question two" }),
    ],
    nextCursor: null,
    hasMore: false,
  }));

  const jobs = makeJobs({
    examKey: "waec",
    subjects: ["Mathematics"],
    availability: new Map([["Mathematics", new Map([[2018, 2]])]]),
    years: [2018],
  });

  assert.equal(jobs[0].target, 2);
  assert.equal(jobs[0].yearAvailable, true);

  const { report, outcome } = await importJobs({ jobs, store, client });

  assert.equal(outcome.aborted, false);
  assert.equal(store.docs.length, 2);
  assert.deepEqual(
    store.docs.map((doc) => doc.exam),
    ["WAEC", "WAEC"],
  );
  assert.deepEqual(
    store.docs.map((doc) => doc.alocQuestionId),
    ["waec:waec-1", "waec:waec-2"],
  );
  assert.equal(client.calls[0].examType, "waec");

  const json = report.toJSON();
  assert.equal(json.totals.exam, "WAEC");
  assert.equal(json.buckets[0].examType, "WAEC");
  assert.equal(json.buckets[0].imported, 2);
  assert.equal(json.buckets[0].requests, 1);
  assert.equal(json.buckets[0].credits, 1);
  assert.match(formatReportSummary(json), /Examination: WAEC/);
});

test("a NECO paper reuses the JAMB text but is stored as a separate record", async () => {
  const shared = rawQuestion({ id: "shared-1", text: "Shared question text" });
  const jambDoc = {
    _id: "existing-jamb",
    alocQuestionId: "shared-1",
    exam: "JAMB",
    year: 2018,
    subject: "Mathematics",
    question: "Shared question text",
    passage: null,
    options: { A: "1", B: "2", C: "3", D: "4" },
    answer: "B",
  };

  const store = createMemoryQuestionStore([jambDoc]);
  const client = stubClient(async () => ({
    questions: [shared],
    nextCursor: null,
    hasMore: false,
  }));

  const jobs = makeJobs({
    examKey: "neco",
    subjects: ["Mathematics"],
    availability: new Map([["Mathematics", new Map([[2018, 1]])]]),
    years: [2018],
  });

  const first = await importJobs({ jobs, store, client });

  assert.equal(store.docs.length, 2);
  const necoDoc = store.docs.find((doc) => doc.exam === "NECO");
  assert.equal(necoDoc.alocQuestionId, "neco:shared-1");
  assert.equal(first.report.toJSON().totals.imported, 1);

  // Re-running the same NECO import must not overwrite or duplicate anything.
  const second = await importJobs({
    jobs,
    store,
    client: stubClient(async () => ({
      questions: [shared],
      nextCursor: null,
      hasMore: false,
    })),
  });

  assert.equal(store.docs.length, 2);
  assert.equal(second.report.toJSON().totals.duplicates, 1);
  assert.equal(store.docs.find((doc) => doc.exam === "JAMB").answer, "B");
});

test("five-option, passage and image questions keep every field", () => {
  const normalized = normalizeAlocQuestion(
    rawQuestion({
      id: "passage-5",
      subject: "Literature-in-English",
      year: 2019,
      text: "Which line shows the theme?",
      options: { a: "Line 1", b: "Line 2", c: "Line 3", d: "Line 4", e: "Line 5" },
      answer: "E",
      section: "Read the poem below and answer the question.",
      category: "passage-a",
      imageUrl: "https://cdn.example.com/poem.png",
    }),
    { subject: "Literature-in-English", year: 2019, examKey: "waec" },
  );

  assert.equal(normalized.status, "ready");
  assert.equal(normalized.doc.answer, "E");
  assert.equal(normalized.doc.options.E, "Line 5");
  assert.equal(normalized.doc.passage, "Read the poem below and answer the question.");
  assert.equal(normalized.doc.passageGroup, "passage-a");
  assert.equal(normalized.doc.imgUrl, "https://cdn.example.com/poem.png");
  assert.equal(normalized.doc.exam, "WAEC");
  assert.equal(normalized.doc.year, 2019);
  assert.equal(normalized.doc.subject, "Literature-in-English");
  assert.equal(normalized.doc.alocQuestionId, "waec:passage-5");
});

test("malformed and theory questions are rejected, not stored", () => {
  const missingOptions = normalizeAlocQuestion(
    rawQuestion({ id: "bad-1", options: { a: "1", b: "2" } }),
    { subject: "Mathematics", year: 2018, examKey: "jamb" },
  );
  assert.equal(missingOptions.status, "incompatible");
  assert.equal(missingOptions.reason, "incomplete_options");

  const theory = normalizeAlocQuestion(
    { ...rawQuestion({ id: "bad-2" }), type: "theory" },
    { subject: "Mathematics", year: 2018, examKey: "waec" },
  );
  assert.equal(theory.status, "incompatible");
  assert.equal(theory.reason, "non_objective");
  assert.equal(theory.alocQuestionId, "waec:bad-2");

  assert.notEqual(
    questionFingerprint("Same text", null, "JAMB"),
    questionFingerprint("Same text", null, "WAEC"),
  );
});

test("an interrupted bucket resumes from the saved cursor", async () => {
  const store = createMemoryQuestionStore();
  const interrupt = { requested: false };
  let firstPageServed = false;

  const firstRunClient = stubClient(async ({ cursor }) => {
    if (cursor) throw new Error("first run must start without a cursor");
    firstPageServed = true;
    // Stop the run after this page, as Ctrl+C would.
    interrupt.requested = true;
    return {
      questions: [rawQuestion({ id: "resume-1", text: "Resume one" })],
      nextCursor: "cursor-2",
      hasMore: true,
    };
  });

  const jobs = makeJobs({
    examKey: "waec",
    subjects: ["Mathematics"],
    availability: new Map([["Mathematics", new Map([[2018, 2]])]]),
    years: [2018],
  });

  const state = { version: 1, buckets: {} };
  const first = await importJobs({
    jobs,
    store,
    client: firstRunClient,
    state,
    interrupt,
  });

  assert.equal(firstPageServed, true);
  assert.equal(first.outcome.interrupted, true);
  assert.equal(state.buckets["waec|Mathematics|2018"].cursor, "cursor-2");
  assert.equal(store.docs.length, 1);

  const secondRunClient = stubClient(async ({ cursor }) => {
    assert.equal(cursor, "cursor-2");
    return {
      questions: [rawQuestion({ id: "resume-2", text: "Resume two" })],
      nextCursor: null,
      hasMore: false,
    };
  });

  const second = await importJobs({
    jobs,
    store,
    client: secondRunClient,
    state,
  });

  assert.equal(second.outcome.interrupted, false);
  assert.equal(secondRunClient.calls[0].cursor, "cursor-2");
  assert.equal(store.docs.length, 2);
  assert.deepEqual(
    store.docs.map((doc) => doc.alocQuestionId).sort(),
    ["waec:resume-1", "waec:resume-2"],
  );
});

test("dry runs estimate requests and credits from discovery counts only", () => {
  const jambJobs = makeJobs({
    examKey: "jamb",
    subjects: ["Mathematics"],
    availability: new Map([["Mathematics", new Map([[2018, 75]])]]),
    years: [2018],
  });
  const jambReport = makeReport("jamb");
  const jambEstimate = estimateDryRun({
    jobs: jambJobs,
    report: jambReport,
    exam: resolveExam("jamb"),
  });

  // JAMB keeps its 40-question target: 40 questions = 3 pages of 15.
  assert.equal(jambEstimate.questionRequests, 3);
  assert.equal(jambEstimate.credits, 3);
  assert.equal(jambEstimate.shortage, 0);

  const waecJobs = makeJobs({
    examKey: "waec",
    subjects: ["Mathematics"],
    availability: new Map([["Mathematics", new Map([[2018, 22]])]]),
    years: [2018],
  });
  const waecReport = makeReport("waec");
  const waecEstimate = estimateDryRun({
    jobs: waecJobs,
    report: waecReport,
    exam: resolveExam("waec"),
  });

  // WAEC has no fixed target: 22 available = 2 pages.
  assert.equal(waecEstimate.questionRequests, 2);
  assert.equal(waecEstimate.credits, 2);

  const json = waecReport.toJSON();
  assert.equal(json.buckets[0].target, 22);
  assert.equal(json.buckets[0].status, "ready");
  assert.equal(json.buckets[0].requests, 2);
  assert.equal(json.totals.requests, 2);
  assert.equal(json.totals.credits, 2);
});

test("unavailable years and 404s are skipped without spending requests", async () => {
  const store = createMemoryQuestionStore();
  let calls = 0;
  const client = stubClient(async () => {
    calls += 1;
    return { questions: [], nextCursor: null, hasMore: false };
  });

  const unavailable = makeJobs({
    examKey: "neco",
    subjects: ["Physics"],
    availability: new Map([["Physics", new Map([[2018, 10]])]]),
    years: [2019],
  });

  const skipped = await importJobs({ jobs: unavailable, store, client });
  assert.equal(calls, 0);
  assert.equal(skipped.report.toJSON().buckets[0].skipReason, "year-not-available");

  const emptyYear = makeJobs({
    examKey: "neco",
    subjects: ["Physics"],
    availability: new Map([["Physics", new Map([[2018, 10]])]]),
    years: [2018],
    existing: { imported: new Map([["Physics|2018", 10]]), manual: new Map() },
  });

  const satisfied = await importJobs({
    jobs: emptyYear,
    store,
    client,
    report: makeReport("neco"),
  });
  assert.equal(calls, 0);
  assert.equal(satisfied.report.toJSON().buckets[0].status, "already_satisfied");

  const notFoundClient = stubClient(async () => {
    throw Object.assign(new Error("No questions found"), { status: 404 });
  });
  const notFound = await importJobs({
    jobs: makeJobs({
      examKey: "waec",
      subjects: ["Geography"],
      availability: new Map([["Geography", new Map([[2020, 5]])]]),
      years: [2020],
    }),
    store,
    client: notFoundClient,
  });
  assert.equal(notFound.report.toJSON().buckets[0].skipReason, "404-no-questions");
  assert.equal(notFound.report.toJSON().buckets[0].requests, 1);
});

test("a failing ALOC API retries, then reports no credits used", async () => {
  let attempts = 0;
  const client = createAlocClient({
    apiKey: "test-key-not-real",
    fetchImpl: async () => {
      attempts += 1;
      return new Response(
        JSON.stringify({ error: { message: "upstream failed" } }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    },
    sleep: async () => {},
    maxRetries: 2,
    requestsPerMinute: 100_000,
  });

  await assert.rejects(
    () => client.listQuestions({ subject: "Mathematics", year: 2018, examType: "neco" }),
    /500/,
  );

  assert.equal(attempts, 3);
  assert.equal(client.getStats().creditsUsed, 0);
  assert.equal(client.getStats().retries, 2);
});

test("discovery keeps WAEC/NECO coverage separate from JAMB", () => {
  const catalog = collectSubjects(
    [
      {
        name: "Mathematics",
        examTypes: ["jamb", "waec", "neco"],
        questionCount: 900,
      },
      { name: "Physics", examTypes: ["jamb"], questionCount: 400 },
    ],
    "waec",
  );

  assert.deepEqual(
    catalog.map((subject) => subject.alocName),
    ["Mathematics"],
  );

  const rows = [
    { year: 2018, examTypes: ["jamb", "waec"], breakdown: { jamb: 75, waec: 22 } },
    { year: 2019, examTypes: ["waec"], questionCount: 10 },
    { year: 2020, examTypes: ["jamb"], breakdown: { jamb: 5 } },
    { year: 2021, examTypes: ["waec"] },
  ];

  const waecYears = yearAvailability(rows, "waec");
  assert.equal(waecYears.get(2018), 22);
  assert.equal(waecYears.get(2019), 10);
  assert.equal(waecYears.has(2020), false);
  // Listed for WAEC but the count was not reported.
  assert.equal(waecYears.get(2021), null);

  assert.deepEqual(availableYears(waecYears), [2018, 2019, 2021]);

  const jobs = makeJobs({
    examKey: "waec",
    subjects: ["Mathematics"],
    availability: new Map([["Mathematics", waecYears]]),
    years: [2018, 2019, 2020],
  });

  assert.deepEqual(
    jobs.map((job) => [job.year, job.yearAvailable, job.target]),
    [
      [2018, true, 22],
      [2019, true, 10],
      [2020, false, 0],
    ],
  );
});
