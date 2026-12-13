#!/usr/bin/env node
/**
 * Backwards-compatible JAMB entry point.
 *
 * The importer now lives in import-exam.mjs so JAMB, WAEC and NECO share one
 * code path. This wrapper keeps the original command working unchanged and
 * defaults to JAMB:
 *
 *   node scripts/aloc/import-jamb.mjs --year 2018
 *
 * Passing --exam explicitly still wins, because it is read after the default.
 */
import { runCli } from "./import-exam.mjs";

const argv = ["--exam", "jamb", ...process.argv.slice(2)];

runCli(argv)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`[${new Date().toISOString()}] error ${error?.message ?? error}`);
    process.exitCode = 1;
  });
