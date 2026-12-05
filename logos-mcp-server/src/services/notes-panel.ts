import { execFile } from "child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";
import { promisify } from "util";
import { DB_PATHS, HIGHLIGHT_CACHE_PATH } from "../config.js";
import { plainComparable } from "../utils/rich-text.js";
import { getResourceTitles } from "./catalog-reader.js";
import { hasTable, openDb } from "./db.js";
import { buildPanelResourceIndex } from "./panel-locations.js";
import { decodeHelperLines, encodePowerShellCommand } from "./screenshot-capture.js";
import { getPanelRows, normalizeResourceId, type PanelRow } from "./sqlite-reader.js";

const execFileAsync = promisify(execFile);

// Highlight text from the Logos Notes panel. Logos stores a highlight's
// offset and length but not its text; the Notes panel (a CEF page inside the
// WPF window) shows the text, and Windows UI Automation can read what it has
// rendered. Entries are matched to notestool.db rows (note ID, offset) and
// the text is cached by note ID, so later questions are answered without the
// panel.
//
// Findings this is built on (Logos 55, Windows, 2026-12):
// - The panel lists highlights, notes and course answers newest first by
//   ModifiedDate, ties by newest NoteId. Each entry renders as: reference
//   link (Bible-anchored only), resource-abbreviation link, the text in
//   staticText runs (paragraph nodes between blocks), then a relative date.
// - The list is virtualized (~100 entries rendered). It scrolls only with
//   real mouse-wheel input over the visible list; CEF's UIA bounding rects
//   are stale, so the point comes from the WPF tab control holding the panel.
// - Long highlights are cut at about 900 characters and end with "…"; some
//   entries end with a stray "A" (an icon's label) after closing punctuation.
// - Resources without an abbreviated title show a Logos-generated one: the
//   initials of each colon-separated part of the title, small words skipped
//   ("In Quest of the Historical Adam: A Biblical and Scientific Exploration"
//   → "QHA:BSE").

export const NOTES_PANEL_WINDOWS_ONLY =
  "The Notes panel tools read Logos's Notes panel through Windows UI Automation, which is only available on Windows.";

export const NOTES_PANEL_NOT_FOUND =
  "Could not find the Logos Notes panel. Open the Notes tool in Logos, make its tab the visible one in its pane, and try again.";

const PS_RESULT_HELPERS = `
$ErrorActionPreference = "Stop"
function Write-Result($obj) {
  $json = ConvertTo-Json $obj -Depth 6 -Compress
  [Console]::Out.WriteLine([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json)))
}
function Get-LogosProcesses { @(Get-Process -Name Logos, Verbum -ErrorAction SilentlyContinue) }
function Find-NotesRoot($procs, $tries) {
  # Chromium builds its accessibility tree only after a UIA client asks, so
  # the first lookup can come back empty: retry before giving up.
  $A = [System.Windows.Automation.AutomationElement]
  $Scope = [System.Windows.Automation.TreeScope]
  $nc = New-Object System.Windows.Automation.PropertyCondition($A::NameProperty, 'Notes Tool')
  for ($try = 0; $try -lt $tries; $try++) {
    if ($try -gt 0) { Start-Sleep -Seconds 2 }
    foreach ($p in $procs) {
      $pc = New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $p.Id)
      foreach ($w in $A::RootElement.FindAll($Scope::Children, $pc)) {
        $r = $w.FindFirst($Scope::Descendants, $nc)
        if ($r) { return $r }
      }
    }
  }
  return $null
}
`;

// Reads the rendered Notes panel: one token per staticText, link and
// paragraph node, in document order. Sends no input and changes nothing.
export const PS_READ_NOTES_PANEL_SOURCE = `${PS_RESULT_HELPERS}
try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  $A = [System.Windows.Automation.AutomationElement]
  $Scope = [System.Windows.Automation.TreeScope]
  $procs = Get-LogosProcesses
  if ($procs.Count -eq 0) { Write-Result ([ordered]@{ ok = $false; error = 'LOGOS_NOT_RUNNING' }); exit 0 }
  $root = Find-NotesRoot $procs 5
  if (-not $root) { Write-Result ([ordered]@{ ok = $false; error = 'NOTES_PANEL_NOT_FOUND' }); exit 0 }
  $cache = New-Object System.Windows.Automation.CacheRequest
  [void]$cache.Add($A::NameProperty)
  [void]$cache.Add($A::ClassNameProperty)
  $cond = New-Object System.Windows.Automation.OrCondition(
    (New-Object System.Windows.Automation.PropertyCondition($A::ClassNameProperty, 'CefAccessibilityNode:staticText')),
    (New-Object System.Windows.Automation.PropertyCondition($A::ClassNameProperty, 'CefAccessibilityNode:link')),
    (New-Object System.Windows.Automation.PropertyCondition($A::ClassNameProperty, 'CefAccessibilityNode:paragraph')))
  $cache.Push()
  try { $nodes = $root.FindAll($Scope::Descendants, $cond) } finally { $cache.Pop() }
  $tokens = New-Object System.Collections.ArrayList
  foreach ($el in $nodes) {
    $cls = [string]$el.Cached.ClassName
    $c = 's'
    if ($cls -eq 'CefAccessibilityNode:link') { $c = 'l' } elseif ($cls -eq 'CefAccessibilityNode:paragraph') { $c = 'p' }
    [void]$tokens.Add([ordered]@{ c = $c; n = [string]$el.Cached.Name })
  }
  Write-Result ([ordered]@{ ok = $true; tokens = $tokens.ToArray() })
} catch {
  Write-Result ([ordered]@{ ok = $false; error = [string]$_.Exception.Message })
}
exit 0
`;

/** A UIA node from the Notes panel: s = staticText, l = link, p = paragraph. */
export interface PanelToken {
  c: "s" | "l" | "p";
  n: string;
}

/** One rendered Notes-panel entry, before matching to the database. */
export interface PanelEntry {
  /** Bible reference link, e.g. "Hebrews 1:2b–c" (null for entries not anchored to a Bible text). */
  reference: string | null;
  /** Resource abbreviation link, e.g. "NICNT Heb Cockerill" or "QHA:BSE". */
  resourceAbbr: string;
  /** The text as shown, blocks separated by "\n"; a stray trailing "A" removed. */
  text: string;
  /** Relative date as shown, e.g. "2 wk. ago". */
  dateText: string;
  /** Whether the panel cut the text short (it ends with "…"). */
  truncated: boolean;
}

export const DATE_TEXT =
  /^(\d+ (sec|min|hr|hour|day|wk|week|mo|month|yr|year)s?\.? ago|yesterday|today|just now|[A-Z][a-z]{2,8}\.? \d{1,2}, \d{4}|\d{1,2}\/\d{1,2}\/\d{2,4})$/;

/** Removes the lone "A" (an icon's label) the panel appends after some entries' closing punctuation. */
export function stripTrailingIconLabel(text: string): string {
  return text.replace(/(?<=[.,;:!?”’)\]…])A$/u, "");
}

/**
 * Turns the panel's tokens into entries (a port of the harvest script's
 * parser): links before the body are the reference and resource links, text
 * up to a date-shaped run is the body, paragraph nodes inside the body
 * become line breaks.
 *
 * @param tokens - Tokens in document order.
 * @returns The entries in display order.
 */
export function parsePanelTokens(tokens: PanelToken[]): PanelEntry[] {
  const entries: PanelEntry[] = [];
  let links: string[] = [];
  let body: string[] = [];
  let dup: string | null = null;
  let inBody = false;
  for (const tk of tokens) {
    const name = tk.n ?? "";
    if (tk.c === "p") {
      if (inBody && body.length > 0 && body[body.length - 1] !== "\n") body.push("\n");
      continue;
    }
    if (tk.c === "l" && !inBody) {
      links.push(name);
      dup = name;
      continue;
    }
    if (links.length === 0) continue; // header: "All", "(n results)", sort order
    if (dup !== null && name === dup) {
      dup = null; // a link's own text node
      continue;
    }
    dup = null;
    if (!inBody && name.trim().length === 0) continue;
    if (inBody && DATE_TEXT.test(name)) {
      const text = stripTrailingIconLabel(body.join("").trim());
      entries.push({
        reference: links.length >= 2 ? links[0] : null,
        resourceAbbr: links[links.length - 1],
        text,
        dateText: name,
        truncated: text.endsWith("…"),
      });
      links = [];
      body = [];
      inBody = false;
      continue;
    }
    inBody = true;
    body.push(name);
  }
  return entries;
}

/** The "(2,830 results)" count the panel shows, or null. */
export function panelResultCount(tokens: PanelToken[]): number | null {
  for (const tk of tokens) {
    const m = tk.c === "s" ? /^\(([\d,]+) results?\)$/.exec(tk.n) : null;
    if (m) return Number(m[1].replace(/,/g, ""));
  }
  return null;
}

// ─── Resource abbreviations ────────────────────────────────────────────────

const SMALL_WORDS = new Set(["a", "an", "the", "in", "of", "and", "for", "to", "on", "at", "by", "from", "with", "or", "&", "about", "between"]);

/**
 * The abbreviation Logos shows for a resource that has no abbreviated title:
 * the initials of each colon-separated part of the title, small words
 * skipped, numbers kept whole ("Semeia 14: Apocalypse: The Morphology of a
 * Genre" → "S14:A:MG").
 */
export function generatedAbbreviation(title: string): string {
  const parts: string[] = [];
  for (const part of title.split(":")) {
    let out = "";
    for (const raw of part.replace(/[–-]/g, " ").split(/\s+/)) {
      const w = raw.replace(/^[“”"‘’'(),.;!?]+|[“”"‘’'(),.;!?]+$/g, "");
      if (!w || SMALL_WORDS.has(w.toLowerCase())) continue;
      out += /^\d+$/.test(w) ? w : w[0].toUpperCase();
    }
    if (out) parts.push(out);
  }
  return parts.join(":");
}

/** A catalog record's names, for building the abbreviation map. */
export interface CatalogNames {
  resourceId: string;
  names: string[];
}

/**
 * Abbreviation (as the panel shows it) → normalized resource ID. Each record
 * contributes its abbreviated titles, title and generated abbreviation; only
 * resources in `wanted` count, and a name shared by two of them is left out
 * rather than guessed.
 */
export function buildAbbreviationMap(records: CatalogNames[], wanted: Set<string>): Map<string, string> {
  const seen = new Map<string, Set<string>>();
  for (const r of records) {
    const id = normalizeResourceId(r.resourceId);
    if (!wanted.has(id)) continue;
    for (const name of r.names) {
      const key = name?.trim();
      if (!key) continue;
      const ids = seen.get(key) ?? new Set<string>();
      ids.add(id);
      seen.set(key, ids);
    }
  }
  const map = new Map<string, string>();
  for (const [k, ids] of seen) if (ids.size === 1) map.set(k, [...ids][0]);
  return map;
}

function columnNames(db: ReturnType<typeof openDb>, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
}

// Catalog names for the abbreviation map: AbbreviatedTitle, the user's own
// abbreviation and Logos's alternative abbreviations where this catalog has
// them, the title and its generated abbreviation.
function loadCatalogNames(): CatalogNames[] {
  const db = openDb(DB_PATHS.catalog);
  try {
    const cols = columnNames(db, "Records");
    const userCol = cols.has("UserAbbreviatedTitle") ? ", UserAbbreviatedTitle" : "";
    const rows = db.prepare(`SELECT RecordId, ResourceId, Title, AbbreviatedTitle${userCol} FROM Records`).all() as Array<{
      RecordId: number;
      ResourceId: string;
      Title: string | null;
      AbbreviatedTitle: string | null;
      UserAbbreviatedTitle?: string | null;
    }>;
    const alternatives = new Map<number, string[]>();
    if (hasTable(db, "RecordAlternativeAbbreviatedTitles") && hasTable(db, "AlternativeAbbreviatedTitles")) {
      const alt = db.prepare(`
        SELECT ra.RecordId, a.Name FROM RecordAlternativeAbbreviatedTitles ra
        JOIN AlternativeAbbreviatedTitles a ON a.AlternativeAbbreviatedTitleId = ra.AlternativeAbbreviatedTitleId
      `).all() as Array<{ RecordId: number; Name: string }>;
      for (const a of alt) alternatives.set(a.RecordId, [...(alternatives.get(a.RecordId) ?? []), a.Name]);
    }
    return rows.map((r) => ({
      resourceId: r.ResourceId,
      names: [
        r.AbbreviatedTitle ?? "",
        r.UserAbbreviatedTitle ?? "",
        ...(alternatives.get(r.RecordId) ?? []),
        r.Title ?? "",
        r.Title ? generatedAbbreviation(r.Title) : "",
      ],
    }));
  } finally {
    db.close();
  }
}

// ─── Matching entries to database rows ─────────────────────────────────────

const INF = Number.POSITIVE_INFINITY;
const SKIP_ROW = 0.5;
const SKIP_ENTRY = 1000;

/** Cost of pairing a panel entry with a database row (Infinity when they cannot be the same). */
export function matchCost(entry: PanelEntry, row: PanelRow): number {
  if (row.kind !== "highlight") {
    // A note or answer: the panel shows its own text, possibly cut short.
    const shown = plainComparable(entry.text);
    const stored = plainComparable(row.contentMarkdown ?? "");
    if (shown === stored) return 0;
    const head = shown.replace(/…$/, "").trimEnd();
    return head.length >= 15 && stored.startsWith(head) ? 0.5 : INF;
  }
  if (row.length === null) return INF;
  if (entry.truncated) return row.length >= entry.text.length - 1 ? 3 : INF;
  // The stored length runs a few characters over the visible text (hidden footnote markers).
  const d = row.length - entry.text.length;
  return d >= 0 && d <= Math.max(12, entry.text.length * 0.04) ? d : INF;
}

/**
 * Monotone alignment of entries and rows (both newest first) with the
 * length gap as the cost; returns the matched (entry, row) index pairs.
 */
export function alignEntries(entries: PanelEntry[], rows: PanelRow[]): Array<[number, number]> {
  const n = entries.length;
  const m = rows.length;
  const dp: Float64Array[] = Array.from({ length: n + 1 }, () => new Float64Array(m + 1).fill(INF));
  const bk: Uint8Array[] = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));
  dp[0][0] = 0;
  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= m; j++) {
      let best = dp[i][j];
      let how = bk[i][j];
      if (j > 0 && dp[i][j - 1] + SKIP_ROW < best) {
        best = dp[i][j - 1] + SKIP_ROW;
        how = 1;
      }
      if (i > 0 && dp[i - 1][j] + SKIP_ENTRY < best) {
        best = dp[i - 1][j] + SKIP_ENTRY;
        how = 2;
      }
      if (i > 0 && j > 0) {
        const c = dp[i - 1][j - 1] + matchCost(entries[i - 1], rows[j - 1]);
        if (c < best) {
          best = c;
          how = 3;
        }
      }
      dp[i][j] = best;
      bk[i][j] = how;
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const how = bk[i][j];
    if (how === 3) {
      pairs.push([i - 1, j - 1]);
      i--;
      j--;
    } else if (how === 1) {
      j--;
    } else {
      i--;
    }
  }
  return pairs.reverse();
}

function fitsLoosely(entry: PanelEntry, row: PanelRow): boolean {
  if (row.kind !== "highlight") return matchCost(entry, row) < INF;
  return row.length !== null && entry.text.replace(/…$/, "").length <= row.length + 2;
}

/**
 * Pairs unmatched entries with unmatched rows, in order, inside gaps between
 * two confident matches that hold the same number of each (at most 12), when
 * no entry is longer than its row. Such pairs are uncertain. With
 * `edges: false` (a window of the list, not all of it) the gaps before the
 * first and after the last match are left alone.
 */
export function pairGaps(
  pairs: Array<[number, number]>,
  entries: PanelEntry[],
  rows: PanelRow[],
  edges: boolean
): Array<[number, number]> {
  const bounds: Array<[number, number]> = [[-1, -1], ...pairs, [entries.length, rows.length]];
  const extra: Array<[number, number]> = [];
  for (let b = 0; b + 1 < bounds.length; b++) {
    if (!edges && (b === 0 || b + 1 === bounds.length - 1)) continue;
    const [i0, j0] = bounds[b];
    const [i1, j1] = bounds[b + 1];
    const k = i1 - i0 - 1;
    if (k < 1 || k > 12 || j1 - j0 - 1 !== k) continue;
    const gap: Array<[number, number]> = Array.from({ length: k }, (_, t) => [i0 + 1 + t, j0 + 1 + t]);
    if (gap.every(([i, j]) => fitsLoosely(entries[i], rows[j]))) extra.push(...gap);
  }
  return extra;
}

const UNIT_MS: Record<string, number> = {
  sec: 1_000, min: 60_000, hr: 3_600_000, hour: 3_600_000, day: 86_400_000,
  wk: 7 * 86_400_000, week: 7 * 86_400_000, mo: 30.44 * 86_400_000, month: 30.44 * 86_400_000,
  yr: 365.25 * 86_400_000, year: 365.25 * 86_400_000,
};

/**
 * The span of ages (ms before `now`) a panel date can stand for, generously
 * rounded; null when the text is not a date the panel uses.
 */
export function dateTextAge(dateText: string, now: Date): [number, number] | null {
  const t = dateText.trim();
  const rel = /^(\d+) (sec|min|hr|hour|day|wk|week|mo|month|yr|year)s?\.? ago$/.exec(t);
  if (rel) {
    const u = UNIT_MS[rel[2]];
    const n = Number(rel[1]);
    return [Math.max(0, (n - 1) * u), (n + 1) * u];
  }
  if (t === "just now" || t === "today") return [0, 86_400_000];
  if (t === "yesterday") return [0, 2 * 86_400_000];
  const abs = Date.parse(t);
  if (!Number.isNaN(abs)) {
    const age = now.getTime() - abs;
    return [Math.max(0, age - 86_400_000), age + 2 * 86_400_000];
  }
  return null;
}

/**
 * The rows that fall inside the dates a window of entries shows, with a
 * margin; all rows when any date is unreadable. A window of the panel holds
 * only ~100 entries, so this keeps the alignment to the stretch of the list
 * the window can be.
 */
export function rowsInDateSpan(rows: PanelRow[], entries: PanelEntry[], now: Date): PanelRow[] {
  let lo = INF;
  let hi = 0;
  for (const e of entries) {
    const age = dateTextAge(e.dateText, now);
    if (!age) return rows;
    lo = Math.min(lo, age[0]);
    hi = Math.max(hi, age[1]);
  }
  if (entries.length === 0) return [];
  const margin = 86_400_000;
  const newest = now.getTime() - lo + margin;
  const oldest = now.getTime() - hi - margin;
  return rows.filter((r) => {
    const t = Date.parse(r.modifiedDate);
    return Number.isNaN(t) || (t <= newest && t >= oldest);
  });
}

/** A panel entry matched (or not) to a database row. */
export interface JoinedEntry extends PanelEntry {
  noteId: number | null;
  kind: PanelRow["kind"] | null;
  resourceId: string | null;
  offset: number | null;
  /** Paired by position because the text did not fit the stored length; check before relying on it. */
  uncertain: boolean;
  /** For notes and answers, the full text from the database. */
  contentMarkdown: string | null;
}

/**
 * Identifies resources whose abbreviation is not in the map by aligning
 * their entries against each unclaimed resource; accepted only when one
 * resource matches at least 30% of the entries (and at least 3) and no other
 * matches more than half as many.
 */
export function guessByLengths(
  byAbbr: Map<string, PanelEntry[]>,
  known: Map<string, string>,
  rowsByResource: Map<string, PanelRow[]>
): Map<string, string> {
  const present = new Set(byAbbr.keys());
  const claimed = new Set([...known].filter(([a]) => present.has(a)).map(([, id]) => id));
  const out = new Map<string, string>();
  const unknown = [...byAbbr].filter(([a]) => !known.has(a)).sort((x, y) => y[1].length - x[1].length);
  for (const [abbr, es] of unknown) {
    const scores: Array<[number, string]> = [];
    for (const [id, rows] of rowsByResource) {
      if (claimed.has(id) || rows.length < 0.5 * es.length || rows.length > 3 * es.length + 5) continue;
      scores.push([alignEntries(es, rows).length, id]);
    }
    scores.sort((a, b) => b[0] - a[0]);
    if (scores.length === 0) continue;
    const [best, id] = scores[0];
    const second = scores[1]?.[0] ?? 0;
    if (best >= Math.max(3, 0.3 * es.length) && second <= best / 2) {
      out.set(abbr, id);
      claimed.add(id);
    }
  }
  return out;
}

/**
 * Matches panel entries to database rows, resource by resource.
 *
 * @param entries - Entries in display order.
 * @param rows - Rows newest first (getPanelRows order).
 * @param abbreviations - Abbreviation → normalized resource ID.
 * @param options.window - The entries are a window of the list, not all of it:
 *   rows are limited to the window's date span and edge gaps are not paired.
 * @param options.now - For reading relative dates.
 */
export function joinEntries(
  entries: PanelEntry[],
  rows: PanelRow[],
  abbreviations: Map<string, string>,
  options: { window: boolean; now?: Date } = { window: true }
): JoinedEntry[] {
  const now = options.now ?? new Date();
  const candidateRows = options.window ? rowsInDateSpan(rows, entries, now) : rows;
  const rowsByResource = new Map<string, PanelRow[]>();
  for (const r of candidateRows) {
    const id = normalizeResourceId(r.resourceId);
    rowsByResource.set(id, [...(rowsByResource.get(id) ?? []), r]);
  }
  const byAbbr = new Map<string, PanelEntry[]>();
  for (const e of entries) byAbbr.set(e.resourceAbbr, [...(byAbbr.get(e.resourceAbbr) ?? []), e]);
  const known = new Map(abbreviations);
  for (const [a, id] of guessByLengths(byAbbr, known, rowsByResource)) known.set(a, id);

  const result = new Map<PanelEntry, JoinedEntry>();
  const byResource = new Map<string, PanelEntry[]>();
  for (const e of entries) {
    const id = known.get(e.resourceAbbr);
    if (id) byResource.set(id, [...(byResource.get(id) ?? []), e]);
  }
  for (const [id, es] of byResource) {
    const rs = rowsByResource.get(id) ?? [];
    const pairs = alignEntries(es, rs);
    const uncertain = pairGaps(pairs, es, rs, !options.window);
    const uncertainSet = new Set(uncertain.map(([i]) => i));
    for (const [i, j] of [...pairs, ...uncertain]) {
      const r = rs[j];
      result.set(es[i], {
        ...es[i],
        noteId: r.noteId,
        kind: r.kind,
        resourceId: r.resourceId,
        offset: r.offset,
        uncertain: uncertainSet.has(i),
        contentMarkdown: r.contentMarkdown,
      });
    }
  }
  return entries.map(
    (e) =>
      result.get(e) ?? { ...e, noteId: null, kind: null, resourceId: null, offset: null, uncertain: false, contentMarkdown: null }
  );
}

// ─── Cache ─────────────────────────────────────────────────────────────────

/** A cached highlight text. */
export interface CachedHighlight {
  noteId: number;
  text: string;
  truncated: boolean;
  uncertain: boolean;
  resourceId: string;
  offset: number | null;
  reference: string | null;
  harvestedAt: string;
}

export interface HighlightCache {
  version: 1;
  highlights: Record<string, CachedHighlight>;
}

/** Reads the cache; an empty cache when the file is absent or unreadable. */
export function loadHighlightCache(path: string = HIGHLIGHT_CACHE_PATH): HighlightCache {
  try {
    if (!existsSync(path)) return { version: 1, highlights: {} };
    const data = JSON.parse(readFileSync(path, "utf8")) as Partial<HighlightCache>;
    if (data && data.version === 1 && data.highlights && typeof data.highlights === "object") {
      return { version: 1, highlights: data.highlights };
    }
  } catch {
    // Unreadable: start over rather than fail the tool.
  }
  return { version: 1, highlights: {} };
}

/** Writes the cache atomically (temp file, then rename). */
export function saveHighlightCache(cache: HighlightCache, path: string = HIGHLIGHT_CACHE_PATH): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cache), "utf8");
  renameSync(tmp, path);
}

// A complete, certain reading beats a cut-short or uncertain one; otherwise
// the newer reading wins.
function quality(h: CachedHighlight): number {
  return (h.truncated ? 0 : 2) + (h.uncertain ? 0 : 1);
}

/**
 * Adds matched highlights to the cache (notes and answers are not cached:
 * their text is in the database).
 *
 * @returns How many cache entries were added or improved.
 */
export function mergeIntoCache(cache: HighlightCache, joined: JoinedEntry[], now: Date = new Date()): number {
  let changed = 0;
  for (const e of joined) {
    if (e.noteId === null || e.kind !== "highlight" || !e.resourceId) continue;
    const next: CachedHighlight = {
      noteId: e.noteId,
      text: e.text,
      truncated: e.truncated,
      uncertain: e.uncertain,
      resourceId: e.resourceId,
      offset: e.offset,
      reference: e.reference,
      harvestedAt: now.toISOString(),
    };
    const prev = cache.highlights[String(e.noteId)];
    if (prev && (quality(prev) > quality(next) || (prev.text === next.text && quality(prev) === quality(next)))) continue;
    cache.highlights[String(e.noteId)] = next;
    changed++;
  }
  return changed;
}

// ─── Running the helpers ───────────────────────────────────────────────────

async function runPowerShell(source: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(source)],
    { timeout: timeoutMs, maxBuffer: 50 * 1024 * 1024, windowsHide: true }
  );
  const line = decodeHelperLines(stdout).pop();
  if (!line) throw new Error("The Logos helper returned no output.");
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    throw new Error("The Logos helper returned output that is not JSON.");
  }
  if (typeof data !== "object" || data === null) throw new Error("The Logos helper returned an unexpected result.");
  return data as Record<string, unknown>;
}

function helperError(code: unknown): Error {
  if (code === "NOTES_PANEL_NOT_FOUND") return new Error(NOTES_PANEL_NOT_FOUND);
  if (code === "LOGOS_NOT_RUNNING") return new Error("Logos is not running. Launch Logos first.");
  return new Error(`The Logos helper failed: ${typeof code === "string" ? code : "unknown error"}`);
}

function toTokens(v: unknown): PanelToken[] {
  const list = Array.isArray(v) ? v : v ? [v] : [];
  return list
    .filter((t): t is { c: unknown; n: unknown } => typeof t === "object" && t !== null)
    .map((t) => ({ c: t.c === "l" || t.c === "p" ? t.c : "s", n: typeof t.n === "string" ? t.n : "" }));
}

/** Reads the rendered panel (no input sent). */
export async function readPanelTokens(platform: NodeJS.Platform = process.platform): Promise<PanelToken[]> {
  if (platform !== "win32") throw new Error(NOTES_PANEL_WINDOWS_ONLY);
  const data = await runPowerShell(PS_READ_NOTES_PANEL_SOURCE, 60_000);
  if (data.ok !== true) throw helperError(data.error);
  return toTokens(data.tokens);
}

/** What read_notes_panel returns. */
export interface NotesPanelReading {
  /** The panel's own result count, e.g. 2830. */
  total: number | null;
  entries: Array<JoinedEntry & { resourceTitle: string | null }>;
  /** Highlights added to or improved in the cache. */
  cached: number;
  cacheSize: number;
}

function withTitles(joined: JoinedEntry[]): Array<JoinedEntry & { resourceTitle: string | null }> {
  const titles = getResourceTitles([...new Set(joined.map((e) => e.resourceId).filter((id): id is string => !!id))]);
  return joined.map((e) => ({ ...e, resourceTitle: e.resourceId ? titles.get(e.resourceId) ?? null : null }));
}

function abbreviationsFor(rows: PanelRow[]): Map<string, string> {
  const wanted = new Set(rows.map((r) => normalizeResourceId(r.resourceId)));
  try {
    return buildAbbreviationMap(loadCatalogNames(), wanted);
  } catch {
    return new Map();
  }
}

/** Joins entries to the database and updates the cache. */
export function joinAndCache(
  entries: PanelEntry[],
  total: number | null,
  options: { window: boolean; cachePath?: string; now?: Date }
): NotesPanelReading {
  const rows = getPanelRows();
  const joined = joinEntries(entries, rows, abbreviationsFor(rows), { window: options.window, now: options.now });
  const cache = loadHighlightCache(options.cachePath);
  const cached = mergeIntoCache(cache, joined, options.now);
  if (cached > 0) saveHighlightCache(cache, options.cachePath);
  return { total, entries: withTitles(joined), cached, cacheSize: Object.keys(cache.highlights).length };
}

/**
 * Reads what the Notes panel has rendered, matches it to the database and
 * caches the highlight text. Sends no input to Logos.
 */
export async function readNotesPanel(platform: NodeJS.Platform = process.platform): Promise<NotesPanelReading> {
  const tokens = await readPanelTokens(platform);
  return joinAndCache(parsePanelTokens(tokens), panelResultCount(tokens), { window: true });
}

// ─── Refresh: scroll the panel with the mouse wheel ────────────────────────

/** Embeds a JSON value in a helper script as Base64 (safe characters only). */
export function embedJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

// Scrolls the Notes list with real mouse-wheel input. Moves the cursor over
// the list, sends the wheel notches and puts the cursor back. The point is
// the given x/y or else 60% down the WPF tab control that holds the Notes
// tab (its rect is reliable, unlike CEF's), and only if the Notes tab is the
// selected one and the point is on a Logos window (nothing covering it).
export function psScrollNotesPanelSource(input: { x?: number; y?: number; notches: number; up?: boolean }): string {
  return `${PS_RESULT_HELPERS}
try {
  $in = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${embedJson(input)}')) | ConvertFrom-Json
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  Add-Type @"
using System; using System.Runtime.InteropServices;
public static class NotesWheel {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out P p);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(P p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, UIntPtr e);
  public struct P { public int X; public int Y; }
}
"@
  [void][NotesWheel]::SetProcessDPIAware()
  $procs = Get-LogosProcesses
  if ($procs.Count -eq 0) { Write-Result ([ordered]@{ ok = $false; error = 'LOGOS_NOT_RUNNING' }); exit 0 }
  $x = $null; $y = $null
  if ($null -ne $in.x -and $null -ne $in.y) {
    $x = [int]$in.x; $y = [int]$in.y
  } else {
    $root = Find-NotesRoot $procs 3
    if (-not $root) { Write-Result ([ordered]@{ ok = $false; error = 'NOTES_PANEL_NOT_FOUND' }); exit 0 }
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    $el = $root; $tab = $null
    for ($i = 0; $i -lt 8 -and $el; $i++) {
      $el = $walker.GetParent($el)
      if ($el -and $el.Current.ControlType -eq [System.Windows.Automation.ControlType]::TabItem) { $tab = $el; break }
    }
    if (-not $tab) { Write-Result ([ordered]@{ ok = $false; error = 'NOTES_TAB_NOT_FOUND' }); exit 0 }
    try {
      $sel = $tab.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
      if (-not $sel.Current.IsSelected) { Write-Result ([ordered]@{ ok = $false; error = 'NOTES_TAB_NOT_SELECTED' }); exit 0 }
    } catch {}
    $pane = $walker.GetParent($tab)
    if (-not $pane) { $pane = $tab }
    $r = $pane.Current.BoundingRectangle
    if ($r.Width -le 0 -or $r.Height -le 0) { Write-Result ([ordered]@{ ok = $false; error = 'NOTES_PANE_NOT_VISIBLE' }); exit 0 }
    $x = [int]($r.X + $r.Width / 2); $y = [int]($r.Y + $r.Height * 0.6)
  }
  $pt = New-Object NotesWheel+P; $pt.X = $x; $pt.Y = $y
  $h = [NotesWheel]::WindowFromPoint($pt)
  [uint32]$ownerPid = 0; [void][NotesWheel]::GetWindowThreadProcessId($h, [ref]$ownerPid)
  if (-not ($procs | Where-Object { $_.Id -eq $ownerPid })) { Write-Result ([ordered]@{ ok = $false; error = 'POINT_NOT_ON_LOGOS'; x = $x; y = $y }); exit 0 }
  $old = New-Object NotesWheel+P; [void][NotesWheel]::GetCursorPos([ref]$old)
  try {
    [void][NotesWheel]::SetCursorPos($x, $y); Start-Sleep -Milliseconds 100
    $delta = if ($in.up -eq $true) { 120 } else { -120 }
    for ($i = 0; $i -lt [int]$in.notches; $i++) { [NotesWheel]::mouse_event(0x0800, 0, 0, $delta, [UIntPtr]::Zero); Start-Sleep -Milliseconds 25 }
  } finally {
    [void][NotesWheel]::SetCursorPos($old.X, $old.Y)
  }
  Write-Result ([ordered]@{ ok = $true; x = $x; y = $y })
} catch {
  Write-Result ([ordered]@{ ok = $false; error = [string]$_.Exception.Message })
}
exit 0
`;
}

const SCROLL_ERRORS: Record<string, string> = {
  NOTES_TAB_NOT_FOUND: "Could not find the Notes tab around the Notes panel.",
  NOTES_TAB_NOT_SELECTED: "The Notes tab is not the visible tab in its pane. Click it in Logos and try again.",
  NOTES_PANE_NOT_VISIBLE: "The pane holding the Notes panel is not visible.",
  POINT_NOT_ON_LOGOS:
    "Something covers the Notes list (the point to scroll at is not on a Logos window). Bring Logos to the front with the Notes panel visible, or pass x and y.",
};

/** Key for recognising an entry seen in an earlier step of the same refresh. */
export function entryKey(e: PanelEntry): string {
  return `${e.resourceAbbr}\u0000${e.reference ?? ""}\u0000${e.text}`;
}

/**
 * Adds a step's entries to the ones collected so far, in order, without
 * repeats; returns how many were new.
 */
export function collectNewEntries(collected: PanelEntry[], seen: Set<string>, step: PanelEntry[]): number {
  let added = 0;
  for (const e of step) {
    const k = entryKey(e);
    if (seen.has(k)) continue;
    seen.add(k);
    collected.push(e);
    added++;
  }
  return added;
}

export interface RefreshOptions {
  maxEntries?: number;
  /** Steps without a new entry before stopping. */
  stallSteps?: number;
  notches?: number;
  settleMs?: number;
  x?: number;
  y?: number;
  /** Scroll toward older entries ("down", default) or newer ones ("up"). */
  direction?: "down" | "up";
}

/**
 * Collects a refresh's steps in display order. Scrolling up, each step's new
 * entries sit above the ones already seen, so steps are taken in reverse and
 * the result reversed back.
 */
export function orderedCollector(up: boolean): {
  add(step: PanelEntry[]): number;
  entries(): PanelEntry[];
  count(): number;
} {
  const collected: PanelEntry[] = [];
  const seen = new Set<string>();
  return {
    add: (step) => collectNewEntries(collected, seen, up ? [...step].reverse() : step),
    entries: () => (up ? [...collected].reverse() : [...collected]),
    count: () => collected.length,
  };
}

/**
 * Scrolls the Notes panel from where it is, reading after each step, and
 * caches the highlight text. Moves the mouse cursor; Logos must be visible.
 */
export async function refreshNotesPanelCache(
  options: RefreshOptions = {},
  platform: NodeJS.Platform = process.platform
): Promise<NotesPanelReading & { steps: number; collected: number }> {
  if (platform !== "win32") throw new Error(NOTES_PANEL_WINDOWS_ONLY);
  const maxEntries = options.maxEntries ?? 500;
  const stallSteps = options.stallSteps ?? 6;
  const notches = options.notches ?? 40;
  const settleMs = options.settleMs ?? 900;
  const up = options.direction === "up";
  const collector = orderedCollector(up);
  let total: number | null = null;
  let stall = 0;
  let steps = 0;
  const scroll = psScrollNotesPanelSource({ x: options.x, y: options.y, notches, up });
  while (collector.count() < maxEntries) {
    const tokens = await readPanelTokens(platform);
    total ??= panelResultCount(tokens);
    const added = collector.add(parsePanelTokens(tokens));
    stall = added === 0 ? stall + 1 : 0;
    if (stall >= stallSteps || (total !== null && collector.count() >= total)) break;
    const res = await runPowerShell(scroll, 30_000);
    if (res.ok !== true) {
      const code = typeof res.error === "string" ? res.error : "";
      throw SCROLL_ERRORS[code] ? new Error(SCROLL_ERRORS[code]) : helperError(res.error);
    }
    steps++;
    await new Promise((r) => setTimeout(r, settleMs));
  }
  // Scrolling up, the entries past maxEntries are the oldest (bottom) ones.
  const all = collector.entries();
  const kept = up ? all.slice(Math.max(0, all.length - maxEntries)) : all.slice(0, maxEntries);
  const reading = joinAndCache(kept, total, { window: true });
  return { ...reading, steps, collected: kept.length };
}

// ─── Page of a highlight or note ───────────────────────────────────────────

/** A text position to find the page of. */
export interface PageTarget {
  noteId: number | null;
  resourceId: string;
  offset: number;
  /** The panel ID Logos's COM API reports for this resource (e.g. "cpc-heb"). */
  panelKey: string | null;
}

/** Where Logos went for a target. */
export interface PageResult extends PageTarget {
  page: string | null;
  pageRef: string | null;
  bible: string | null;
  /** Whether the panel's location changed after the link was sent. */
  moved: boolean;
  error: string | null;
}

// Opens logosres:<id>;off=<offset> (verified on Logos 55: opens the resource
// at that character offset), waits for the resource panel's references to
// change and settle, then reads its page and Bible range through COM.
export function psHighlightPagesSource(input: { targets: PageTarget[]; waitMs: number; newPanelWaitMs: number; settleMs: number }): string {
  return `${PS_RESULT_HELPERS}
$BF = [System.Reflection.BindingFlags]
function Get-P($o, $n, $a = $null) { , [System.__ComObject].InvokeMember($n, $BF::GetProperty, $null, $o, $a) }
function Call-M($o, $n, $a = $null) { , [System.__ComObject].InvokeMember($n, $BF::InvokeMethod, $null, $o, $a) }
try {
  $in = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${embedJson(input)}')) | ConvertFrom-Json
  $app = Get-P (New-Object -ComObject LogosBibleSoftware.Launcher) 'Application'
  function Find-Panel([string]$key) {
    $ps = Call-M $app 'GetOpenPanels'
    $n = [int](Get-P $ps 'Count')
    for ($i = 0; $i -lt $n; $i++) {
      $p = Get-P $ps 'Item' @($i)
      if ([string](Get-P $p 'Kind') -ne 'Resource') { continue }
      $rid = $null
      try { $rid = [string](Get-P (Get-P $p 'Details') 'ResourceId') } catch {}
      if ($rid -eq $key) { return , $p }
    }
    return $null
  }
  function Read-Location($p) {
    $loc = [ordered]@{ page = $null; pageRef = $null; bible = $null; refs = '' }
    $saved = New-Object System.Collections.ArrayList
    $rs = Call-M $p 'GetCurrentReferencesAndHeadwords'
    $n = [int](Get-P $rs 'Count')
    for ($j = 0; $j -lt $n; $j++) {
      $ref = $null
      try { $ref = Get-P (Get-P $rs 'Item' @($j)) 'Reference' } catch {}
      if ($null -eq $ref) { continue }
      $alias = [string](Get-P (Get-P $ref 'DataType') 'Alias')
      $s = [string](Call-M $ref 'Save')
      [void]$saved.Add($s)
      if ($alias -eq 'Page' -and -not $loc.page) { $loc.page = ([string](Call-M $ref 'Render' @('Long'))) -replace '^Page\\s+', ''; $loc.pageRef = $s }
      if ($alias -like 'Bible*' -and -not $loc.bible) { $loc.bible = [string](Call-M $ref 'Render' @('Long')) }
    }
    $loc.refs = ($saved.ToArray() -join ';')
    return [pscustomobject]$loc
  }
  $results = New-Object System.Collections.ArrayList
  foreach ($t in @($in.targets)) {
    $rec = [ordered]@{ noteId = $t.noteId; resourceId = $t.resourceId; offset = $t.offset; panelKey = $t.panelKey; page = $null; pageRef = $null; bible = $null; moved = $false; error = $null }
    try {
      $panel = $null
      if ($t.panelKey) { $panel = Find-Panel $t.panelKey }
      $before = $null
      if ($panel) { $before = (Read-Location $panel).refs }
      $url = 'logosres:' + [Uri]::EscapeDataString([string]$t.resourceId) + ';off=' + [string][int64]$t.offset
      Start-Process -FilePath rundll32.exe -ArgumentList 'url.dll,FileProtocolHandler', $url -WindowStyle Hidden
      $limit = if ($panel) { [int]$in.waitMs } else { [int]$in.newPanelWaitMs }
      $sw = [Diagnostics.Stopwatch]::StartNew(); $loc = $null
      while ($sw.ElapsedMilliseconds -lt $limit) {
        Start-Sleep -Milliseconds 300
        if (-not $t.panelKey) { continue }
        $p = Find-Panel $t.panelKey
        if (-not $p) { continue }
        $now = Read-Location $p
        if ($null -eq $before -or $now.refs -ne $before) { $rec.moved = $true; Start-Sleep -Milliseconds ([int]$in.settleMs); $loc = Read-Location $p; break }
        $loc = $now
      }
      if ($loc) { $rec.page = $loc.page; $rec.pageRef = $loc.pageRef; $rec.bible = $loc.bible }
      elseif (-not $t.panelKey) { $rec.error = 'NO_PANEL_KEY' }
      else { $rec.error = 'PANEL_NOT_FOUND' }
    } catch {
      $rec.error = [string]$_.Exception.Message
    }
    [void]$results.Add($rec)
  }
  Write-Result ([ordered]@{ ok = $true; results = $results.ToArray() })
} catch {
  Write-Result ([ordered]@{ ok = $false; error = [string]$_.Exception.Message })
}
exit 0
`;
}

/** Resource ID (normalized) → the panel ID Logos's COM API uses for it, when unambiguous. */
function loadPanelKeys(): Map<string, string> {
  const keys = new Map<string, string>();
  try {
    const db = openDb(DB_PATHS.resourceManager);
    try {
      const rows = db.prepare("SELECT ResourceId, Location FROM Resources").all() as Array<{ ResourceId: string; Location: string }>;
      const byId = new Map<string, Set<string>>();
      for (const [key, ids] of buildPanelResourceIndex(rows)) {
        for (const id of ids) {
          const n = normalizeResourceId(id);
          byId.set(n, (byId.get(n) ?? new Set()).add(key));
        }
      }
      for (const [id, ks] of byId) if (ks.size === 1) keys.set(id, [...ks][0]);
    } finally {
      db.close();
    }
  } catch {
    // ResourceManager.db absent: no panel keys, so no page lookups.
  }
  return keys;
}

/** Normalized resource IDs whose catalog record has page milestones (null when the catalog cannot say). */
export function loadPagedResources(): Set<string> | null {
  try {
    const db = openDb(DB_PATHS.catalog);
    try {
      if (!columnNames(db, "Records").has("MilestoneIndexes")) return null;
      const rows = db.prepare("SELECT ResourceId FROM Records WHERE MilestoneIndexes LIKE '%Reference;page;%'").all() as Array<{ ResourceId: string }>;
      return new Set(rows.map((r) => normalizeResourceId(r.ResourceId)));
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** A target that could not be looked up, and why. */
export interface PageSkip {
  noteId: number | null;
  resourceId: string;
  reason: string;
}

/**
 * Splits targets into ones to look up and ones to skip (no page milestones,
 * no known panel ID), filling in each target's panel key.
 */
export function planPageLookups(
  targets: Array<Omit<PageTarget, "panelKey">>,
  panelKeys: Map<string, string>,
  paged: Set<string> | null
): { lookups: PageTarget[]; skipped: PageSkip[] } {
  const lookups: PageTarget[] = [];
  const skipped: PageSkip[] = [];
  for (const t of targets) {
    const id = normalizeResourceId(t.resourceId);
    if (paged && !paged.has(id)) {
      skipped.push({ noteId: t.noteId, resourceId: t.resourceId, reason: "this resource has no page numbers in Logos" });
      continue;
    }
    const panelKey = panelKeys.get(id) ?? null;
    if (!panelKey) {
      skipped.push({ noteId: t.noteId, resourceId: t.resourceId, reason: "no unambiguous panel ID for this resource in ResourceManager.db" });
      continue;
    }
    lookups.push({ ...t, panelKey });
  }
  return { lookups, skipped };
}

/**
 * Opens each target in Logos at its offset and reads the page there. Moves
 * (or opens) a resource panel per target.
 */
export async function getHighlightPages(
  targets: Array<Omit<PageTarget, "panelKey">>,
  platform: NodeJS.Platform = process.platform
): Promise<{ results: PageResult[]; skipped: PageSkip[] }> {
  if (platform !== "win32") throw new Error("get_highlight_page needs the Logos COM API, which is only available on Windows.");
  const { lookups, skipped } = planPageLookups(targets, loadPanelKeys(), loadPagedResources());
  if (lookups.length === 0) return { results: [], skipped };
  const source = psHighlightPagesSource({ targets: lookups, waitMs: 3000, newPanelWaitMs: 10_000, settleMs: 500 });
  const data = await runPowerShell(source, 30_000 + lookups.length * 12_000);
  if (data.ok !== true) throw new Error(`Could not read pages through the Logos COM API: ${String(data.error ?? "unknown error")}`);
  const list = Array.isArray(data.results) ? data.results : data.results ? [data.results] : [];
  const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
  const results = (list as Array<Record<string, unknown>>).map((r, k): PageResult => ({
    ...lookups[k],
    page: str(r.page),
    pageRef: str(r.pageRef),
    bible: str(r.bible),
    moved: r.moved === true,
    error: str(r.error),
  }));
  return { results, skipped };
}
