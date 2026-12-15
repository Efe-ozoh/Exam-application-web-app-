#!/usr/bin/env node
/**
 * Standalone diagnostic for the SdashAPI sandbox (V1 questions endpoint).
 *
 *   node scripts/sdashapi/test-connection.mjs
 *
 * It reads SDASH_API_KEY from .env.local (never printed), sends exactly three
 * GET requests to https://www.sdashapi.com/api/v1/q, and prints what each
 * response contains:
 *   - HTTP status and the API status/message
 *   - number of returned questions
 *   - wallet/credits, when the response includes them
 *   - one sample question with its full JSON and a lookup of the expected fields
 *
 * This is a diagnostic only. It does not paginate, does not connect to MongoDB,
 * and does not import or save any question.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "../..");
const BASE_URL = "https://www.sdashapi.com/api/v1/q";
const REQUEST_TIMEOUT_MS = 30000;

const REQUESTS = [
  {
    label: "WAEC Mathematics 2021",
    query: { subject: "mathematics", type: "wassce", year: "2021", limit: "10" },
  },
  {
    label: "WAEC Economics 2012",
    query: { subject: "economics", type: "wassce", year: "2012", limit: "10" },
  },
  {
    label: "JAMB Mathematics 2024",
    query: { subject: "mathematics", type: "utme", year: "2024", limit: "10" },
  },
];

/**
 * Read one KEY=VALUE from .env.local. Looks in the folder you run from, then
 * in the repository root. Only .env.local is read, as requested.
 */
function readKeyFromEnvLocal(key) {
  const searched = new Set();
  const foundFiles = [];

  for (const dir of [process.cwd(), REPO_ROOT]) {
    const base = resolve(dir);
    if (searched.has(base)) continue;
    searched.add(base);

    const filePath = resolve(base, ".env.local");
    if (!existsSync(filePath)) continue;
    foundFiles.push(filePath);

    let text;
    try {
      text = readFileSync(filePath, "utf8");
    } catch (error) {
      console.error(`Could not read ${filePath}: ${error?.message ?? error}`);
      continue;
    }

    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;

      const withoutExport = line.startsWith("export ")
        ? line.slice("export ".length).trim()
        : line;
      const equals = withoutExport.indexOf("=");
      if (equals < 1) continue;

      const name = withoutExport.slice(0, equals).trim();
      if (name !== key) continue;

      let value = withoutExport.slice(equals + 1).trim();
      if (
        (value.startsWith("\"") && value.endsWith("\"")) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      return { value, filePath };
    }
  }

  return { value: "", filePath: null, searchedFiles: foundFiles };
}

function redact(text, secret) {
  let out = String(text);
  if (secret) out = out.split(secret).join("***");
  return out;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function truncateText(value, max = 400) {
  const text = String(value);
  return text.length > max ? `${text.slice(0, max)}… [${text.length} chars]` : text;
}

/** Find a value without assuming its exact field name. */
function pickField(item, names) {
  if (!isPlainObject(item)) return undefined;
  const keys = Object.keys(item);
  for (const wanted of names) {
    const exact = keys.find((key) => key.toLowerCase() === wanted);
    if (exact !== undefined && item[exact] !== undefined) return item[exact];
  }
  return undefined;
}

function describe(name, value) {
  if (value === undefined) return `${name}: (field not returned)`;
  if (value === null) return `${name}: null`;
  if (typeof value === "string") {
    return value.trim() === "" ? `${name}: "" (empty)` : `${name}: ${truncateText(value)}`;
  }
  if (typeof value === "object") {
    return `${name}: ${truncateText(JSON.stringify(value), 1200)}`;
  }
  return `${name}: ${String(value)}`;
}

function printWalletAndCredits(payload) {
  const wallet = pickField(payload, ["wallet"]);
  const credits = pickField(payload, ["credits"]);

  if (wallet !== undefined) {
    console.log(`wallet: ${truncateText(JSON.stringify(wallet), 1200)}`);
  } else {
    console.log("wallet: (not returned)");
  }

  if (credits !== undefined) {
    console.log(`credits: ${truncateText(JSON.stringify(credits), 1200)}`);
  } else {
    console.log("credits: (not returned)");
  }

  // Some responses may name these fields differently; show any other
  // top-level key that looks like a balance so nothing is missed.
  const extra = Object.keys(payload).filter((key) =>
    /balance|credit|wallet|quota|remaining/i.test(key) &&
    key.toLowerCase() !== "wallet" &&
    key.toLowerCase() !== "credits",
  );
  for (const key of extra) {
    console.log(`${key}: ${truncateText(JSON.stringify(payload[key]), 1200)}`);
  }
}

function printSampleQuestion(item, apiKey) {
  if (!isPlainObject(item)) {
    console.log("  sample question: (none returned, or item is not an object)");
    return;
  }

  console.log("  -- sample question, all fields returned by the API --");
  const json = JSON.stringify(item, null, 2);
  // Show the complete structure, but keep very long strings readable.
  const shown = json.replace(
    /("(?:[^"\\]|\\.){1200,}")/g,
    (match) => `${match.slice(0, 1200)}… [long string]`,
  );
  console.log(redact(shown, apiKey));

  console.log("  -- expected fields, looked up without assuming names --");
  const option = pickField(item, ["option", "options", "choices"]);
  console.log(`  ${describe("question ID", pickField(item, ["id", "question_id", "qid"]))}`);
  console.log(`  ${describe("question text", pickField(item, ["question", "question_text", "text", "stem"]))}`);
  console.log(`  ${describe("options", option)}`);
  console.log(`  ${describe("correct answer", pickField(item, ["answer", "correct_answer", "correct", "correct_option"]))}`);
  console.log(`  ${describe("subject", pickField(item, ["subject", "subject_slug"]))}`);
  console.log(`  ${describe("year", pickField(item, ["examyear", "year", "exam_year"]))}`);
  console.log(`  ${describe("explanation/solution", pickField(item, ["explanation", "solution", "answer_explanation"]))}`);
  console.log(`  ${describe("passage", pickField(item, ["passage", "passage_group", "passageGroup"]))}`);
  console.log(`  ${describe("image", pickField(item, ["image", "image_url", "question_image"]))}`);
}

async function runOne(request, apiKey) {
  const url = new URL(BASE_URL);
  for (const [key, value] of Object.entries(request.query)) {
    url.searchParams.set(key, value);
  }

  console.log(`\n=== ${request.label} ===`);
  console.log(`GET ${url.pathname}${url.search}`);

  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        AccessToken: apiKey,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    console.log(`Request failed: ${redact(error?.message ?? String(error), apiKey)}`);
    return { ok: false };
  }

  console.log(`HTTP status: ${response.status} ${response.statusText}`.trim());

  const rawText = await response.text();
  if (!rawText.trim()) {
    console.log("Response body: (empty)");
    return { ok: false };
  }

  let payload;
  try {
    payload = JSON.parse(rawText);
  } catch {
    console.log("Response is not JSON. First 500 characters:");
    console.log(redact(rawText.slice(0, 500), apiKey));
    return { ok: false };
  }

  if (!isPlainObject(payload)) {
    console.log("Unexpected JSON shape (not an object):");
    console.log(redact(truncateText(JSON.stringify(payload), 1000), apiKey));
    return { ok: false };
  }

  console.log(`Top-level keys: ${Object.keys(payload).join(", ") || "(none)"}`);
  console.log(`API status: ${pickField(payload, ["status"]) ?? "(not returned)"}`);
  const message = pickField(payload, ["message", "error", "msg"]);
  console.log(`API message: ${message === undefined ? "(not returned)" : truncateText(message)}`);

  const data = pickField(payload, ["data", "questions", "results"]);
  const items = Array.isArray(data)
    ? data
    : isPlainObject(data) && Array.isArray(data.questions)
      ? data.questions
      : null;

  if (items) {
    console.log(`Returned question count: ${items.length}`);
  } else {
    console.log("Returned question count: could not find a question list in the response");
    if (data !== undefined) {
      console.log(`data field type: ${Array.isArray(data) ? "array" : typeof data}`);
    }
  }

  const pagination = pickField(payload, ["pagination"]);
  if (pagination !== undefined) {
    console.log(`pagination: ${truncateText(JSON.stringify(pagination), 800)}`);
  }

  printWalletAndCredits(payload);

  if (items && items.length > 0) {
    printSampleQuestion(items[0], apiKey);
  }

  const ok = response.ok && Array.isArray(items) && items.length > 0;
  return { ok };
}

async function main() {
  const apiKeyName = "SDASH_API_KEY";
  const { value: apiKey, filePath, searchedFiles } = readKeyFromEnvLocal(apiKeyName);

  if (!apiKey) {
    console.error(`${apiKeyName} is not set in .env.local.`);
    if (searchedFiles?.length) {
      console.error(`Checked: ${searchedFiles.join(", ")} (no ${apiKeyName} line found).`);
    } else {
      console.error("No .env.local file found. Create one in the project root with:");
      console.error(`${apiKeyName}=your_access_token_here`);
    }
    return 1;
  }

  console.log(`Loaded ${apiKeyName} from ${filePath} (value hidden).`);
  console.log(`Endpoint: ${BASE_URL}`);
  console.log(`Requests to send: ${REQUESTS.length} (no pagination, no database, no import).`);

  let failures = 0;
  for (const request of REQUESTS) {
    const result = await runOne(request, apiKey);
    if (!result.ok) failures += 1;
  }

  console.log(`\nDone. ${REQUESTS.length - failures} of ${REQUESTS.length} requests returned usable questions.`);
  return failures === 0 ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  });
