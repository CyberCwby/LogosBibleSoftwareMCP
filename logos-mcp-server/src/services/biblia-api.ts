import { createHash } from "crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { BIBLIA_API_KEY, BIBLIA_API_BASE, DEFAULT_BIBLE, BIBLE_TEXT_CACHE_DIR } from "../config.js";
import { expandRange, parseReference } from "./reference-parser.js";
import { toBibliaRef } from "./reference-parser.js";
import type { BibleTextResult, BibleSearchResult, BibleSearchHit, ScanResult, CompareResult, BibleInfo } from "../types.js";

// ─── Fetch with caching and retry ───────────────────────────────────────────
//
// Restored from the fork (lost in the robrawks merge) and extended:
// - an in-memory cache (5 minutes, 200 entries) for every request;
// - a disk cache for requests whose answer never changes (Bible text for a
//   version and passage, and reference parses), see BIBLE_TEXT_CACHE_DIR;
// - a per-attempt timeout;
// - retry with exponential backoff on network errors, timeouts, 429 and 5xx,
//   honouring Retry-After (up to MAX_RETRY_AFTER_S); no retry on other 4xx.

const MEMORY_TTL_MS = 5 * 60 * 1000;
const MAX_MEMORY_ENTRIES = 200;
const MAX_RETRIES = 2;
const REQUEST_TIMEOUT_MS = 15_000;
// A server asking for a longer wait than this gets an immediate rate-limit
// error instead of a stalled tool call.
const MAX_RETRY_AFTER_S = 20;

export class BibliaApiError extends Error {
  code: "missing_api_key" | "authentication_failed" | "rate_limited" | "network_error" | "service_unavailable" | "unexpected_response";
  status?: number;
  retryAfterSeconds?: number;

  constructor(
    code: BibliaApiError["code"],
    message: string,
    options: { status?: number; retryAfterSeconds?: number; cause?: unknown } = {}
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "BibliaApiError";
    this.code = code;
    this.status = options.status;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

type MemoryEntry = { expiresAt: number; value: unknown };
const memoryCache = new Map<string, MemoryEntry>();

let sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Replaces the backoff sleep (tests); returns the previous one. */
export function setRetrySleepForTests(fn: (ms: number) => Promise<void>): (ms: number) => Promise<void> {
  const prev = sleep;
  sleep = fn;
  return prev;
}

/** Cache key: path plus sorted parameters (the API key is never part of it). */
export function cacheKeyFor(path: string, params: Record<string, string>): string {
  const normalized = Object.entries(params)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  return `${path}?${normalized}`;
}

/** Requests whose answer never changes, so they may be kept on disk. */
export function isImmutableRequest(path: string): boolean {
  return path.startsWith("/content/") || path === "/parse";
}

function memoryGet(key: string): unknown | undefined {
  const hit = memoryCache.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt <= Date.now()) {
    memoryCache.delete(key);
    return undefined;
  }
  return hit.value;
}

function memorySet(key: string, value: unknown): void {
  while (memoryCache.size >= MAX_MEMORY_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest === undefined) break;
    memoryCache.delete(oldest);
  }
  memoryCache.set(key, { expiresAt: Date.now() + MEMORY_TTL_MS, value });
}

function diskPath(key: string): string {
  return join(BIBLE_TEXT_CACHE_DIR, `${createHash("sha256").update(key).digest("hex")}.json`);
}

function diskGet(key: string): unknown | undefined {
  if (!BIBLE_TEXT_CACHE_DIR) return undefined;
  try {
    const entry = JSON.parse(readFileSync(diskPath(key), "utf8")) as { key?: string; value?: unknown };
    // The key is stored too, so a hash collision can never serve the wrong passage.
    return entry.key === key ? entry.value : undefined;
  } catch {
    return undefined;
  }
}

function diskSet(key: string, value: unknown): void {
  if (!BIBLE_TEXT_CACHE_DIR) return;
  try {
    mkdirSync(BIBLE_TEXT_CACHE_DIR, { recursive: true });
    const file = diskPath(key);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ key, value, savedAt: new Date().toISOString() }), "utf8");
    renameSync(tmp, file);
  } catch {
    // A cache that cannot be written only costs a later network call.
  }
}

/** Seconds from a Retry-After header (delta-seconds or HTTP date). */
export function parseRetryAfterSeconds(header: string | null, now: number = Date.now()): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const at = Date.parse(header);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

function digest(body: string): string {
  // Error bodies can be full HTML blobs — keep the message digestible.
  const s = body.replace(/\s+/g, " ").trim();
  return s.length > 200 ? `${s.slice(0, 200)}…` : s;
}

function isEmptyPayload(value: unknown): boolean {
  return typeof value === "string" && value.trim().length === 0;
}

async function bibliaFetch(path: string, params: Record<string, string>): Promise<unknown> {
  if (!BIBLIA_API_KEY) {
    throw new BibliaApiError("missing_api_key", "BIBLIA_API_KEY is not set. Get a free key at https://bibliaapi.com");
  }

  const key = cacheKeyFor(path, params);
  const remembered = memoryGet(key);
  if (remembered !== undefined) return remembered;
  const immutable = isImmutableRequest(path);
  if (immutable) {
    const stored = diskGet(key);
    if (stored !== undefined) {
      memorySet(key, stored);
      return stored;
    }
  }

  const url = new URL(`${BIBLIA_API_BASE}${path}`);
  url.searchParams.set("key", BIBLIA_API_KEY);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }

  for (let attempt = 0; ; attempt++) {
    const canRetry = attempt < MAX_RETRIES;
    let res: Response;
    try {
      res = await fetch(url.toString(), { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
      if (canRetry) {
        await sleep(250 * 2 ** attempt);
        continue;
      }
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new BibliaApiError(
        "network_error",
        timedOut
          ? `The Biblia API did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds. Try again shortly.`
          : "Could not reach the Biblia API. Check the internet connection and try again.",
        { cause: error }
      );
    }

    if (!res.ok) {
      const detail = digest(await res.text().catch(() => ""));
      const status = res.status;
      if (status === 429) {
        const retryAfter = parseRetryAfterSeconds(res.headers.get("retry-after"));
        if (canRetry && (retryAfter === undefined || retryAfter <= MAX_RETRY_AFTER_S)) {
          await sleep(retryAfter !== undefined ? retryAfter * 1000 : 500 * 2 ** attempt);
          continue;
        }
        throw new BibliaApiError(
          "rate_limited",
          retryAfter !== undefined
            ? `Biblia API error 429: rate limit exceeded. Retry after about ${retryAfter} seconds.`
            : "Biblia API error 429: rate limit exceeded. Wait a moment and try again.",
          { status, retryAfterSeconds: retryAfter }
        );
      }
      if (status >= 500) {
        if (canRetry) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        throw new BibliaApiError("service_unavailable", `Biblia API error ${status}: ${detail || "temporarily unavailable; try again shortly."}`, { status });
      }
      if (status === 401 || status === 403) {
        throw new BibliaApiError(
          "authentication_failed",
          `Biblia API error ${status}: the API key was rejected. Check BIBLIA_API_KEY.${detail ? ` ${detail}` : ""}`,
          { status }
        );
      }
      // Other 4xx (e.g. 404 for a passage past the end of a chapter) is an
      // answer, not a transient failure. The status stays in the message:
      // getPassageWithContext looks for "404".
      throw new BibliaApiError("unexpected_response", `Biblia API error ${status}: ${detail}`, { status });
    }

    const contentType = res.headers.get("content-type") ?? "";
    const payload: unknown = contentType.includes("application/json") ? await res.json() : await res.text();
    if (!isEmptyPayload(payload)) {
      memorySet(key, payload);
      if (immutable) diskSet(key, payload);
    }
    return payload;
  }
}

/**
 * Validates a Bible version code before it goes into a URL path, and
 * uppercases it (Biblia codes are uppercase; callers may use any case).
 * Codes are alphanumeric, e.g. "LEB", "KJV1900", "RVR60".
 */
export function normalizeBibleId(bible: string): string {
  const trimmed = bible.trim();
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(trimmed)) {
    throw new Error(
      `Invalid Bible version "${bible}". Use an alphanumeric version code such as LEB, KJV or RVR60 (see get_available_bibles).`
    );
  }
  return trimmed.toUpperCase();
}

// Marks the error for a passage Biblia answered with an empty body, so
// getPassageWithContext can treat it like a 404 overshoot.
export const EMPTY_PASSAGE_MARKER = "returned no text";

export async function getBibleText(
  passage: string,
  bible: string = DEFAULT_BIBLE
): Promise<BibleTextResult> {
  bible = normalizeBibleId(bible);
  // Biblia only understands English book names; normalise Spanish names and
  // abbreviations through the reference parser, but pass anything it cannot
  // parse straight through so Biblia's own (more permissive) parser gets a go.
  const apiPassage = normalizeForBiblia(passage);
  const text = String(await bibliaFetch(`/content/${bible}.txt`, { passage: apiPassage })).trim();
  // Biblia can answer HTTP 200 with an empty body for a passage it cannot
  // resolve; report that instead of returning an empty "success".
  if (text.length === 0) {
    throw new Error(
      `The Biblia API ${EMPTY_PASSAGE_MARKER} for "${passage}" (${bible}). Check the reference (book, chapter and verse range) and that it exists in this Bible version.`
    );
  }
  return {
    passage,
    text,
    bible,
  };
}

/** English-canonical passage for the Biblia API ("Romanos 8:28" → "Romans 8:28"). */
export function normalizeForBiblia(passage: string): string {
  try {
    return toBibliaRef(passage).replace(/\+/g, " ");
  } catch {
    return passage;
  }
}

// Biblia returns resultCount: -1 when the total is unknown; fall back to the
// number of results actually returned in that case.
export function normalizeResultCount(
  resultCount: number | null | undefined,
  resultsLength: number
): number {
  return resultCount != null && resultCount >= 0 ? resultCount : resultsLength;
}

/**
 * Biblia treats a multi-word query as OR over the individual terms, so
 * "traditions delivered handed down" matches any verse containing "hand" or
 * "reed". Double-quoting the query switches Biblia to phrase matching.
 * Exported for testing.
 */
export function buildSearchQuery(query: string, match: "any" | "phrase" = "any"): string {
  if (match !== "phrase") return query;
  const trimmed = query.trim();
  // Already explicitly quoted by the caller — don't double-wrap.
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length > 1) {
    return trimmed;
  }
  return `"${trimmed}"`;
}

export async function searchBible(
  query: string,
  options: { bible?: string; limit?: number; mode?: string; match?: "any" | "phrase" } = {}
): Promise<BibleSearchResult> {
  const bible = normalizeBibleId(options.bible ?? DEFAULT_BIBLE);
  const data = await bibliaFetch(`/search/${bible}`, {
    query: buildSearchQuery(query, options.match ?? "any"),
    mode: options.mode ?? "verse",
    limit: String(options.limit ?? 20),
  }) as { resultCount: number; results: Array<{ title: string; preview: string }> };

  const results = data.results ?? [];
  return {
    query: buildSearchQuery(query, options.match ?? "any"),
    resultCount: normalizeResultCount(data.resultCount, results.length),
    results: results.map((r): BibleSearchHit => ({
      title: r.title ?? "",
      preview: r.preview ?? "",
    })),
  };
}

// ─── Chapter-end clamping ───────────────────────────────────────────────────

// Highest existing verse per chapter, keyed "Book|chapter". Only written when
// an overshoot is actually detected, so the stored value is the true last verse
// of the chapter. Chapter lengths don't change, so this is safe for the life of
// the process.
const chapterEndCache = new Map<string, number>();

/** Whether Biblia recognises this verse. /parse returns an empty passage for
 *  references past the end of a chapter. Exported for testing. */
export async function verseExists(book: string, chapter: number, verse: number): Promise<boolean> {
  try {
    const data = (await bibliaFetch("/parse", {
      passage: `${book} ${chapter}:${verse}`,
    })) as { passage?: string };
    return Boolean(data.passage);
  } catch {
    return false;
  }
}

/**
 * Highest verse that actually exists in `chapter`, at or below `desiredEnd` and
 * never below `floor`. Walks downward, so the common case (no overshoot) never
 * calls this at all.
 */
export async function resolveChapterEnd(
  book: string,
  chapter: number,
  desiredEnd: number,
  floor: number
): Promise<number> {
  const key = `${book}|${chapter}`;
  const cached = chapterEndCache.get(key);
  if (cached !== undefined) return Math.max(Math.min(cached, desiredEnd), floor);

  for (let v = desiredEnd; v > floor; v--) {
    if (await verseExists(book, chapter, v)) {
      // v exists and v+1 was checked and did not, so v is the chapter's last
      // verse. When the very first verse tried exists, the chapter may run on
      // past it (the 404 had another cause), so nothing is learned.
      if (v < desiredEnd) chapterEndCache.set(key, v);
      return v;
    }
  }
  return floor;
}

/**
 * A passage plus surrounding verses. `expandRange` clamps the lower bound to
 * verse 1 but cannot clamp the upper bound without knowing the chapter length,
 * so an expansion near the end of a chapter asks Biblia for a verse that does
 * not exist and 404s (e.g. 1 Timothy 3:15 +5 -> 3:20, but the chapter ends at
 * 16). Rather than pay a lookup on every call, we let the 404 happen and clamp
 * only on that path.
 */
export async function getPassageWithContext(
  passage: string,
  contextVerses: number,
  bible?: string
): Promise<BibleTextResult> {
  const expanded = expandRange(passage, contextVerses);
  try {
    return await getBibleText(expanded, bible);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("404") && !msg.includes(EMPTY_PASSAGE_MARKER)) throw e;

    const ref = parseReference(passage);
    // Only single-chapter expansions can be clamped this way.
    if (ref.verse === undefined || (ref.endChapter && ref.endChapter !== ref.chapter)) {
      throw e;
    }

    const centreEnd = ref.endVerse ?? ref.verse;
    const end = await resolveChapterEnd(
      ref.book,
      ref.chapter,
      centreEnd + contextVerses,
      centreEnd
    );
    const start = Math.max(1, ref.verse - contextVerses);
    return await getBibleText(`${ref.book} ${ref.chapter}:${start}-${end}`, bible);
  }
}

export async function parsePassage(text: string): Promise<string> {
  const data = await bibliaFetch("/parse", { passage: text }) as { passage: string };
  return data.passage ?? text;
}

// ─── Scan References ────────────────────────────────────────────────────────

export async function scanReferences(
  text: string,
  tagChapters: boolean = true
): Promise<ScanResult[]> {
  const data = await bibliaFetch("/scan", {
    text,
    tagChapters: String(tagChapters),
  }) as { results: Array<{ passage: string; textIndex: number; textLength: number }> };

  return (data.results ?? []).map((r) => ({ passage: r.passage }));
}

// ─── Compare Passages ───────────────────────────────────────────────────────

export async function comparePassages(
  first: string,
  second: string
): Promise<CompareResult> {
  const data = await bibliaFetch("/compare", {
    first,
    second,
  }) as CompareResult;

  return {
    equal: data.equal ?? false,
    intersects: data.intersects ?? false,
    subset: data.subset ?? false,
    superset: data.superset ?? false,
    before: data.before ?? false,
    after: data.after ?? false,
  };
}

// ─── Get Available Bibles ───────────────────────────────────────────────────

export async function getAvailableBibles(
  query?: string
): Promise<BibleInfo[]> {
  const params: Record<string, string> = {};
  if (query) {
    params.query = query;
  }

  const data = await bibliaFetch("/find", params) as { bibles: BibleInfo[] };

  return data.bibles ?? [];
}
