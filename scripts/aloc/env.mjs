import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "../..");

/**
 * Minimal .env reader for Node versions without process.loadEnvFile.
 * Never overwrites a variable that is already set.
 */
function parseEnvFile(filePath) {
  const text = readFileSync(filePath, "utf8");

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const withoutExport = line.startsWith("export ")
      ? line.slice("export ".length).trim()
      : line;
    const equals = withoutExport.indexOf("=");
    if (equals < 1) continue;

    const key = withoutExport.slice(0, equals).trim();
    let value = withoutExport.slice(equals + 1).trim();

    if (
      (value.startsWith("\"") && value.endsWith("\"")) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

/**
 * Load .env.local then .env so a key set in a file is visible to the script.
 * Looks in the folder you run from, then in the repository root, so the
 * command works from any folder. Already exported shell values win.
 */
export function loadEnvFiles(log = {}) {
  const warn = typeof log.warn === "function" ? log.warn : () => {};
  const loaded = [];
  const searched = new Set();

  for (const dir of [process.cwd(), REPO_ROOT]) {
    const base = resolve(dir);
    if (searched.has(base)) continue;
    searched.add(base);

    for (const fileName of [".env.local", ".env"]) {
      const filePath = resolve(base, fileName);
      if (!existsSync(filePath)) continue;

      try {
        if (typeof process.loadEnvFile === "function") {
          process.loadEnvFile(filePath);
        } else {
          parseEnvFile(filePath);
        }

        const label = base === process.cwd() ? fileName : filePath;
        if (!loaded.includes(label)) loaded.push(label);
      } catch (error) {
        warn(`Could not read ${fileName}: ${error?.message ?? error}`);
      }
    }
  }

  return loaded;
}
