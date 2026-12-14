#!/usr/bin/env node
/**
 * Free ALOC coverage report (0 credits).
 *
 * Calls only the discovery endpoints and prints, per examination type, the
 * subjects ALOC offers, the years each subject has, and the reported question
 * counts. Use it before an import to see real WAEC/NECO coverage instead of
 * assuming JAMB's.
 *
 *   node scripts/aloc/discover-coverage.mjs
 *   node scripts/aloc/discover-coverage.mjs --exam waec
 *   node scripts/aloc/discover-coverage.mjs --exam neco --subject mathematics
 */
import {
  createAlocClient,
  redactSecrets,
} from "./aloc-client.mjs";
import { loadEnvFiles } from "./env.mjs";
import { SUPPORTED_EXAMS, resolveExam } from "./exams.mjs";
import {
  availableYears,
  collectSubjects,
  selectSubjects,
  yearAvailability,
} from "./discovery.mjs";

function parseArgs(argv) {
  const args = { exams: SUPPORTED_EXAMS, subject: null, json: false };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === "--json") {
      args.json = true;
      continue;
    }

    if (token === "--exam") {
      const value = argv[index + 1];
      if (!value) throw new Error("--exam requires a value.");
      args.exams = [resolveExam(value).key];
      index += 1;
      continue;
    }

    if (token === "--subject") {
      const value = argv[index + 1];
      if (!value) throw new Error("--subject requires a value.");
      args.subject = value;
      index += 1;
      continue;
    }

    if (token === "-h" || token === "--help") {
      args.help = true;
      continue;
    }

    throw new Error(`Unknown option: ${token}`);
  }

  return args;
}

export async function discoverCoverage({ apiKey, exams, subject, client }) {
  const results = [];

  for (const examKey of exams) {
    const exam = resolveExam(examKey);
    const catalog = collectSubjects(await client.listSubjects(), exam.key);
    const selected = selectSubjects(catalog, subject, exam.appExam);
    const subjects = [];

    for (const item of selected) {
      const rows = await client.listSubjectYears(item.alocName);
      const byYear = yearAvailability(rows, exam.key);
      const years = availableYears(byYear).map((year) => ({
        year,
        questions: byYear.get(year),
      }));

      subjects.push({
        alocName: item.alocName,
        subject: item.subject,
        mapped: item.mapped,
        years,
        totalQuestions: years.reduce(
          (sum, entry) => sum + (entry.questions ?? 0),
          0,
        ),
      });
    }

    results.push({
      exam: exam.appExam,
      examKey: exam.key,
      subjectCount: subjects.length,
      subjects,
    });
  }

  return results;
}

function printCoverage(results) {
  for (const result of results) {
    console.log(`\n${result.exam}: ${result.subjectCount} subject(s) discovered`);

    for (const subject of result.subjects) {
      const years = subject.years
        .map((entry) => `${entry.year}:${entry.questions ?? "?"}`)
        .join(", ");
      console.log(
        `  ${subject.subject.padEnd(26)} ${years || "no years reported"}`,
      );
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    console.log(
      "Usage: node scripts/aloc/discover-coverage.mjs [--exam jamb|waec|neco] [--subject name] [--json]",
    );
    return 0;
  }

  const envFiles = loadEnvFiles({ warn: (message) => console.error(message) });
  const apiKey = process.env.ALOC_API_KEY?.trim() || "";

  if (!apiKey) {
    console.error(
      "ALOC_API_KEY is not set. Add it to .env.local (never commit it) or export it in your shell.",
    );
    return 1;
  }

  if (envFiles.length > 0 && !args.json) {
    console.log(`Loaded environment from ${envFiles.join(", ")}.`);
  }

  const client = createAlocClient({
    apiKey,
    baseUrl: process.env.ALOC_BASE_URL?.trim() || undefined,
  });

  const results = await discoverCoverage({
    apiKey,
    exams: args.exams,
    subject: args.subject,
    client,
  });

  if (args.json) {
    console.log(JSON.stringify({ coverage: results }, null, 2));
  } else {
    printCoverage(results);
    console.log(
      `\nDiscovery requests: ${client.getStats().discoveryRequests} (0 credits).`,
    );
  }

  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(
      redactSecrets(error?.message ?? String(error), [
        process.env.ALOC_API_KEY,
      ]),
    );
    process.exitCode = 1;
  });
