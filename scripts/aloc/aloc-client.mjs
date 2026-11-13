/**
 * ALOC Station API client for the standalone JAMB importer.
 *
 * This module is deliberately independent of the Next.js app: it is only ever
 * imported by scripts/aloc/*.mjs and is executed manually from a terminal.
 *
 * Endpoints used (see https://www.aloc.com.ng/docs):
 *   GET /subjects                  discovery, 0 credits
 *   GET /subjects/{subject}/years  discovery, 0 credits
 *   GET /questions                 L1 raw questions, 1 credit per request
 *
 * The L3 explanation endpoint is never called.
 */

export const ALOC_DEFAULT_BASE_URL = "https://dev.aloc.com.ng/api/v1";

/** ALOC's documented maximum page size for cursor pagination. */
export const ALOC_PAGE_SIZE = 15;

/** L1 is billed per request, not per question. */
export const CREDITS_PER_QUESTION_REQUEST = 1;
export const CREDITS_PER_DISCOVERY_REQUEST = 0;

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_REQUESTS_PER_MINUTE = 30;

export class AlocApiError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "AlocApiError";
    this.status = details.status ?? null;
    this.code = details.code ?? null;
    this.endpoint = details.endpoint ?? null;
    this.retryAfterSeconds = details.retryAfterSeconds ?? null;
  }
}

/** Removes any credential fragment before text reaches the console or report. */
export function redactSecrets(value, secrets = []) {
  let text = typeof value === "string" ? value : String(value ?? "");

  for (const secret of secrets) {
    if (typeof secret === "string" && secret.trim().length >= 6) {
      text = text.split(secret).join("[redacted]");
    }
  }

  return text;
}

function parseNumeric(value) {
  if (value === null || value === undefined) return null;
  const number = Number(String(value).replace(/[,\s]/g, ""));
  return Number.isFinite(number) ? number : null;
}

function parseRetryAfter(value) {
  if (!value) return null;

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;

  const date = Date.parse(value);
  if (Number.isNaN(date)) return null;

  return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

function backoffDelay(attempt) {
  const base = Math.min(30_000, 1_000 * 2 ** attempt);
  return base + Math.floor(Math.random() * 250);
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} options
 * @param {string} options.apiKey ALOC API key (X-API-Key).
 * @param {string} [options.baseUrl]
 * @param {number} [options.requestsPerMinute] Pacing budget, default 30 (free tier).
 * @param {number} [options.maxRetries]
 * @param {object} [options.logger] `{ warn(message) }`
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.sleep]
 */
export function createAlocClient(options = {}) {
  const apiKey = typeof options.apiKey === "string" ? options.apiKey.trim() : "";

  if (!apiKey) {
    throw new Error(
      "An ALOC API key is required. Set ALOC_API_KEY in your environment.",
    );
  }

  const baseUrl = String(options.baseUrl || ALOC_DEFAULT_BASE_URL).replace(
    /\/+$/,
    "",
  );
  const requestsPerMinute =
    Number.isFinite(options.requestsPerMinute) && options.requestsPerMinute > 0
      ? options.requestsPerMinute
      : DEFAULT_REQUESTS_PER_MINUTE;
  const minIntervalMs = Math.ceil(60_000 / requestsPerMinute);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const sleep = typeof options.sleep === "function" ? options.sleep : defaultSleep;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const warn =
    typeof options.logger?.warn === "function"
      ? options.logger.warn
      : () => {};

  if (typeof fetchImpl !== "function") {
    throw new Error(
      "global fetch is unavailable in this Node version. Use Node 18 or newer.",
    );
  }

  const stats = {
    requests: 0,
    questionRequests: 0,
    discoveryRequests: 0,
    creditsUsed: 0,
    creditsRemaining: null,
    retries: 0,
    rateLimitedResponses: 0,
    lastRateLimit: null,
  };

  let lastRequestAt = 0;

  async function pace() {
    const waitMs = lastRequestAt + minIntervalMs - Date.now();
    if (waitMs > 0) await sleep(waitMs);
    lastRequestAt = Date.now();
  }

  function noteResponseHeaders(response) {
    const limit = parseNumeric(response.headers.get("x-ratelimit-limit"));
    const remaining = parseNumeric(
      response.headers.get("x-ratelimit-remaining"),
    );
    const reset = parseNumeric(response.headers.get("x-ratelimit-reset"));
    const creditsRemaining = parseNumeric(
      response.headers.get("x-credits-remaining"),
    );

    if (creditsRemaining !== null) stats.creditsRemaining = creditsRemaining;

    if (limit !== null || remaining !== null) {
      stats.lastRateLimit = { limit, remaining, reset };
    }
  }

  async function request(path, params = {}, kind = "discovery") {
    const url = new URL(`${baseUrl}${path}`);

    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }

    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      await pace();

      let response;

      try {
        response = await fetchImpl(url, {
          method: "GET",
          headers: { "X-API-Key": apiKey, Accept: "application/json" },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        lastError = new AlocApiError(
          `Network error while calling ${path}: ${error?.message ?? error}`,
          { endpoint: path },
        );

        if (attempt >= maxRetries) break;

        const delay = backoffDelay(attempt);
        stats.retries += 1;
        warn(
          `ALOC network error (attempt ${attempt + 1}/${maxRetries + 1}); retrying in ${delay}ms.`,
        );
        await sleep(delay);
        continue;
      }

      stats.requests += 1;
      if (kind === "questions") stats.questionRequests += 1;
      else stats.discoveryRequests += 1;

      noteResponseHeaders(response);

      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }

      if (response.ok) {
        const bodyCreditsUsed = parseNumeric(body?.meta?.creditsUsed);

        if (bodyCreditsUsed !== null) {
          stats.creditsUsed += bodyCreditsUsed;
        } else if (kind === "questions") {
          stats.creditsUsed += CREDITS_PER_QUESTION_REQUEST;
        }

        const bodyCreditsRemaining = parseNumeric(body?.meta?.creditsRemaining);
        if (bodyCreditsRemaining !== null) {
          stats.creditsRemaining = bodyCreditsRemaining;
        }

        return body;
      }

      const retryAfterSeconds = parseRetryAfter(
        response.headers.get("retry-after"),
      );
      const code = body?.error?.code ?? body?.code ?? null;
      const message =
        body?.error?.message ??
        body?.message ??
        response.statusText ??
        "Unknown ALOC error";

      lastError = new AlocApiError(
        `ALOC ${path} failed with ${response.status}: ${message}`,
        {
          status: response.status,
          code,
          endpoint: path,
          retryAfterSeconds,
        },
      );

      // Rate limited: honour Retry-After when present, otherwise back off.
      if (response.status === 429) {
        stats.rateLimitedResponses += 1;

        if (attempt >= maxRetries) break;

        const delay =
          retryAfterSeconds !== null
            ? retryAfterSeconds * 1000
            : backoffDelay(attempt);
        stats.retries += 1;
        warn(
          `ALOC rate limit hit on ${path}; waiting ${Math.round(delay / 1000)}s before retrying.`,
        );
        await sleep(delay);
        continue;
      }

      // Transient server errors are worth retrying; other 4xx are not.
      if (response.status >= 500 && attempt < maxRetries) {
        const delay = backoffDelay(attempt);
        stats.retries += 1;
        warn(
          `ALOC server error ${response.status} on ${path}; retrying in ${delay}ms.`,
        );
        await sleep(delay);
        continue;
      }

      break;
    }

    throw lastError ?? new AlocApiError(`ALOC request to ${path} failed.`);
  }

  return {
    baseUrl,

    /** GET /subjects — 0 credits. Returns the raw subject catalog array. */
    async listSubjects() {
      const body = await request("/subjects", {}, "discovery");
      return Array.isArray(body?.data) ? body.data : [];
    },

    /** GET /subjects/{subject}/years — 0 credits. */
    async listSubjectYears(subject) {
      const body = await request(
        `/subjects/${encodeURIComponent(subject)}/years`,
        {},
        "discovery",
      );
      return Array.isArray(body?.data) ? body.data : [];
    },

    /**
     * GET /questions — 1 credit per request.
     *
     * `limit` is clamped to ALOC's documented maximum of 15.
     */
    async listQuestions({
      subject,
      year,
      examType = "jamb",
      cursor = null,
      limit = ALOC_PAGE_SIZE,
    } = {}) {
      const body = await request(
        "/questions",
        {
          subject,
          examType,
          year,
          cursor,
          limit: Math.min(Math.max(1, Number(limit) || ALOC_PAGE_SIZE), ALOC_PAGE_SIZE),
        },
        "questions",
      );

      const nextCursor = body?.pagination?.nextCursor ?? null;
      const hasMoreFlag = body?.pagination?.hasMore;

      return {
        questions: Array.isArray(body?.data) ? body.data : [],
        nextCursor,
        hasMore:
          Boolean(nextCursor) &&
          (hasMoreFlag === undefined ? true : Boolean(hasMoreFlag)),
        creditsUsed: parseNumeric(body?.meta?.creditsUsed),
      };
    },

    getStats() {
      return {
        ...stats,
        lastRateLimit: stats.lastRateLimit ? { ...stats.lastRateLimit } : null,
      };
    },
  };
}
