#!/usr/bin/env node

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { existsSync } from "fs";
import Database from "better-sqlite3";
import {
  SERVER_NAME,
  SERVER_VERSION,
  LOGOS_DATA_DIR,
  LOGOS_CATALOG_DIR,
  DB_PATHS,
  BIBLIA_API_KEY,
  OPTIONAL_DB_NAMES,
  RESTORE_FOCUS,
  DEFAULT_BIBLE,
  LOGOS_MODE,
} from "./config.js";
import {
  DISPATCHED_NOTE,
  uiFollowUpHint,
  logosStateText,
  formatKnowledgeChoices,
  windowTitlesAvailable,
  windowTitleShows,
  openConfirmationText,
  pageOpenNote,
} from "./utils/tool-text.js";
import { resolveLimit, sanitizeLimit, toJsonText } from "./utils/output.js";

// Service imports
import { getBibleText, searchBible, scanReferences, comparePassages, getAvailableBibles, getPassageWithContext } from "./services/biblia-api.js";
import { launchLogosUrl, isLogosRunning, openUrl } from "./services/logos-app.js";
import {
  buildPassageUrl,
  buildResourceUrl,
  buildGuideUrl,
  buildFactbookUrl,
  buildWordStudyUrl,
  buildSearchUrl,
  lemmaLanguage,
  SEARCH_HISTORY_KIND,
  type SearchKind,
} from "./services/logos-urls.js";
import { resolveKnowledgeId, resolveGuideTarget, lookupKnowledgeLabels } from "./services/knowledge-lookup.js";
import { expandRange, parseReference, formatReference, toLogosUrlRef, toBibliaRef } from "./services/reference-parser.js";
import { logosRawToHuman, logosBookNumber, toGenericPoint } from "./services/logos-books.js";
import {
  webPassageTarget,
  webResourceTarget,
  webWordStudyTarget,
  webFactbookTarget,
  webGuideTarget,
  webSearchTarget,
  type WebTarget,
} from "./services/logos-web.js";
import { findCrossReferences, isCrossReferenceDataAvailable } from "./services/cross-references.js";
import { readResourcePanel, describeLocation } from "./services/resource-panel-text.js";
import { getPanelLocations, PANEL_LOCATIONS_WINDOWS_ONLY, type PanelLocation } from "./services/panel-locations.js";
import {
  readNotesPanel,
  refreshNotesPanelCache,
  getHighlightPages,
  loadHighlightCache,
  NOTES_PANEL_WINDOWS_ONLY,
  type NotesPanelReading,
} from "./services/notes-panel.js";
import {
  getUserHighlights,
  getClippings,
  getFavorites,
  getWorkflowTemplates,
  getWorkflowInstances,
  getReadingProgress,
  getUserNotes,
  listNotebooks,
  getHighlightIndex,
  getPanelRows,
} from "./services/sqlite-reader.js";
import { searchCatalog, getResourceTypeSummary, typeLabel, getPreferredBibleResourceId, findPassageResources, getResourceReferenceInfo, getResourceTitles } from "./services/catalog-reader.js";
import { captureLogosPanel, getLogosWindowTitles } from "./services/screenshot-capture.js";
import { getReadingPlans, getResourceReadingProgress, getReadingHistory, getPassageLists, snapshotHistory, confirmWithResend } from "./services/study-data.js";
import { readPanelText, readPanelTextUnlocked, type PanelSelector } from "./services/panel-text.js";
import { withUiLock } from "./utils/ui-lock.js";
import { getSermons, getSermon } from "./services/documents-reader.js";
import type { CaptureToolType, GuideTarget, GuideTargetResolution, HistoryTarget, HistoryConfirmation, ParsedReference, PassageResource, ReadingPlan, ReadingProgress } from "./types.js";

function text(s: string) {
  return { content: [{ type: "text" as const, text: s }] };
}

function err(s: string) {
  return { content: [{ type: "text" as const, text: s }], isError: true as const };
}

function image(base64: string, description: string) {
  return {
    content: [
      { type: "image" as const, data: base64, mimeType: "image/png" },
      { type: "text" as const, text: description },
    ],
  };
}

function json(data: unknown) {
  return text(toJsonText(data));
}

const formatParam = z.enum(["text", "json"]).optional()
  .describe('Output format: "text" (default) for reading, or "json" for structured data — raw and readable references, ISO dates, resource IDs and titles — to process further');

const LOGOS_NOT_RUNNING =
  "Logos is not running. Ask the user to launch Logos first, or use get_bible_text / search_bible, which work without the app.";

// Canonical lowercase form of a Bible reference ("Ro 8:28" -> "romans 8:28",
// "Genesis 1:1-3" -> "genesis 1:1-3"). Returns null when the input isn't a
// parseable reference — callers fall back to plain string comparison then.
function canonicalReference(input: string): string | null {
  try {
    const ref = parseReference(input);
    let result = `${ref.book} ${ref.chapter}`;
    if (ref.verse !== undefined) {
      result += `:${ref.verse}`;
    }
    if (ref.endChapter !== undefined) {
      if (ref.endVerse !== undefined) {
        result += ref.endChapter === ref.chapter ? `-${ref.endVerse}` : `-${ref.endChapter}:${ref.endVerse}`;
      } else {
        result += `-${ref.endChapter}`;
      }
    }
    return result.toLowerCase();
  } catch {
    return null;
  }
}

function formatReadingPlan(p: ReadingPlan): string {
  const book = p.resourceTitle ?? p.resourceId;
  const header = `- **${p.title}**${book ? ` — ${book}` : ""}`;
  if (p.sessionsRead === null) {
    return `${header}\n  progress unknown (ReadSessions = "${p.unparsedReadSessions}")`;
  }
  if (p.completed) {
    return `${header}\n  all ${p.sessionsWithReadings} sessions read`;
  }
  if (p.sessionsWithReadings === 0) {
    return `${header}\n  no sessions stored for this plan`;
  }
  const parts = [`${p.sessionsRead} of ${p.sessionsWithReadings} sessions read`];
  if (p.nextReading) {
    const readings = p.nextReading.readings.map((r) => r.reference).join(", ");
    parts.push(`next: ${readings}${p.nextReading.date ? ` (${p.nextReading.date})` : ""}`);
  }
  if (p.daysBehind !== null) parts.push(`${p.daysBehind} days behind`);
  return `${header}\n  ${parts.join(" · ")}`;
}

function formatReadingLists(progress: ReadingProgress): string {
  const sections: string[] = [
    `## Reading Lists\n\n**Overall**: ${progress.completedItems}/${progress.totalItems} items (${progress.percentComplete}%)`,
  ];
  if (progress.statuses.length > 0) {
    sections.push(progress.statuses.map((s) => `- **${s.title}** by ${s.author} — ${s.statusLabel}`).join("\n"));
  }
  if (progress.items.length > 0) {
    const MAX_ITEMS = 20;
    const itemLines = progress.items.slice(0, MAX_ITEMS).map((i) => `- ${i.isRead ? "[read]" : "[unread]"} ${i.readingListPath}`);
    const extra = progress.items.length > MAX_ITEMS ? `\n+${progress.items.length - MAX_ITEMS} more` : "";
    sections.push(`### Items\n\n${itemLines.join("\n")}${extra}`);
  }
  return sections.join("\n\n");
}

// Logos does not report a Factbook ID that does not exist: the panel keeps
// showing the previous entry, while history still records a row for the
// request under the previous entry's name. So a confirmed open is only
// trusted when the name Logos reports is one it lists for the requested ID.
function factbookCaution(kbId: string, confirmation: HistoryConfirmation): string {
  if (confirmation.status !== "confirmed") return "";
  // Logos records a Factbook visit with the entry's name in the title
  // ("Factbook | Abraham") and an empty subtitle.
  const shownName = (confirmation.visit.subtitle ?? confirmation.visit.title.replace(/^Factbook\s*\|\s*/i, "")).trim();
  if (!shownName) return "";
  let labels: string[];
  try {
    labels = lookupKnowledgeLabels(kbId);
  } catch {
    return "";
  }
  if (labels.length === 0) return "";
  const shown = shownName.toLowerCase();
  return labels.some((l) => l.trim().toLowerCase() === shown)
    ? ""
    : ` Caution: Logos's Factbook reports "${shownName}", which is not a name Logos lists for \`${kbId}\`, so the entry may not have opened. Check the panel.`;
}

// Whether an open that Logos does not confirm is sent once more. macOS only:
// there a guide can open as an empty tab on the first try and fill in on the
// second. On Windows a link sent to a busy Logos can start a second Logos
// process that opens nothing, so repeating it could add to the problem.
const RESEND_UNCONFIRMED = process.platform === "darwin";

// Open a link and wait for Logos to record the visit, as one serialised UI
// operation: a second open running alongside could otherwise be mistaken for
// this one in the history check.
function openAndConfirm(
  target: HistoryTarget,
  build: () => string
): Promise<{ success: true; confirmation: HistoryConfirmation } | { success: false; error: string }> {
  return withUiLock(async () => {
    const before = snapshotHistory(target);
    const result = await launchLogosUrl(build);
    if (!result.success) return { success: false as const, error: result.error ?? "unknown error" };
    const resend = RESEND_UNCONFIRMED ? async () => (await launchLogosUrl(build)).success : null;
    let confirmation = await confirmWithResend(target, before, resend);
    // No new history row, only an earlier visit: that is a likelihood, not a
    // sighting. Where window titles can be read, one that names the visit
    // settles it.
    if (confirmation.status === "seen_before" && windowTitlesAvailable()) {
      const titles = await getLogosWindowTitles();
      if (windowTitleShows(titles, confirmation.visit)) {
        confirmation = { status: "already_open", visit: confirmation.visit };
      }
    }
    return { success: true as const, confirmation };
  });
}

// The reply for a UI tool that will not use the desktop app, or null when it
// should. With LOGOS_MODE=web, or LOGOS_MODE=auto (default) while Logos is not
// running, the target opens in the Logos web app in the default browser;
// LOGOS_MODE=desktop keeps the "not running" reply. A null web target means
// the action has no web equivalent.
async function desktopUnavailable(what: string, webTarget: () => WebTarget | null) {
  if (LOGOS_MODE !== "web" && (await isLogosRunning())) return null;
  if (LOGOS_MODE === "desktop") return text(LOGOS_NOT_RUNNING);
  let target: WebTarget | null;
  try {
    target = webTarget();
  } catch (e) {
    return err(`Failed to open ${what}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!target) return text(LOGOS_NOT_RUNNING);
  const opened = await openUrl(target.url);
  if (!opened.success) return err(`Failed to open the Logos web app: ${opened.error ?? "unknown error"}`);
  const why = LOGOS_MODE === "web" ? "LOGOS_MODE=web" : "the Logos desktop app is not running";
  const note = target.note ? ` ${target.note}` : "";
  return text(`Opened ${what} in the Logos web app in the default browser (${why}). Web-app opens are not confirmed the way desktop opens are.${note}`);
}

// A Logos raw Bible reference ("bible.66.8.28-66.8.30") for a parsed
// reference, in the numbering Logos uses when no edition is named.
function logosMilestone(ref: ParsedReference): string | null {
  const book = logosBookNumber(ref.book);
  if (book === null) return null;
  const point = (p: { book: number; chapter?: number; verse?: number }) =>
    [p.book, p.chapter, p.verse].filter((n) => n !== undefined).join(".");
  const start = toGenericPoint({ book, chapter: ref.chapter, verse: ref.verse });
  let result = `bible.${point(start)}`;
  if (ref.endChapter !== undefined && (ref.endChapter !== ref.chapter || ref.endVerse !== undefined)) {
    result += `-${point(toGenericPoint({ book, chapter: ref.endChapter, verse: ref.endVerse }))}`;
  }
  return result;
}

// One read_notes_panel entry as text: the text (a note's or answer's full
// text from the database), then where it is and any caution.
function formatPanelEntry(e: NotesPanelReading["entries"][number]): string {
  const label = e.kind === "note" ? "My note: " : e.kind === "answer" ? "My answer: " : "";
  const body = e.kind === "note" || e.kind === "answer" ? e.contentMarkdown ?? e.text : e.text;
  const where = [e.resourceTitle ?? e.resourceAbbr, e.reference, e.dateText].filter(Boolean).join(" · ");
  const flags = [
    e.noteId === null ? "not matched to the database" : `note ${e.noteId}${e.offset !== null ? `, offset ${e.offset}` : ""}`,
    e.truncated ? "cut short by the panel" : null,
    e.uncertain ? "matched by position; check it in Logos" : null,
  ].filter(Boolean);
  return `- ${label}${body.replace(/\n/g, "\n  ")}\n  (${where}; ${flags.join("; ")})`;
}

function promptMessage(body: string) {
  return { messages: [{ role: "user" as const, content: { type: "text" as const, text: body } }] };
}

async function main() {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  // ── 1. navigate_passage ──────────────────────────────────────────────────
  server.tool(
    "navigate_passage",
    "SIDE EFFECT ONLY — opens the Logos UI on screen; returns no data. Open a Bible passage in the Logos Bible Software UI, in bible_resource_id if given, otherwise in the user's preferred Bible. Provide a reference like 'Genesis 1:1' or 'Romans 8:28-30'. Use to show the user a passage in Logos, or to position the app before capture_panel_screenshot. Waits several seconds for Logos to confirm the passage opened and reports what it opened.",
    {
      reference: z.string().describe("Bible reference (e.g., 'Genesis 1:1', 'Romans 8:28-30')"),
      bible_resource_id: z.string().optional()
        .describe("Resource ID of the Bible to open it in, e.g. 'LLS:LEB' (find IDs with get_library_catalog type 'Bible'). Default: the user's preferred Bible"),
    },
    async ({ reference, bible_resource_id }) => {
      const web = await desktopUnavailable(`Bible passage ${reference}`, () =>
        bible_resource_id ? webResourceTarget(bible_resource_id, reference) : webPassageTarget(reference));
      if (web) return web;
      // With no Bible named, the link opens the user's preferred Bible; the
      // history check then accepts whichever resource landed on the reference.
      const target: HistoryTarget = { kind: "resource", resourceId: bible_resource_id, reference };
      const opened = await openAndConfirm(target, () => buildPassageUrl(reference, bible_resource_id));
      if (!opened.success) return err(`Failed to open passage: ${opened.error}`);
      const what = bible_resource_id
        ? `Bible passage ${reference} in \`${bible_resource_id}\``
        : `Bible passage ${reference} in the preferred Bible`;
      return text(openConfirmationText(opened.confirmation, what, "bible"));
    }
  );

  // ── 2. get_bible_text ────────────────────────────────────────────────────
  server.tool(
    "get_bible_text",
    `Retrieve the text of a Bible passage. Default version: ${DEFAULT_BIBLE} (set LOGOS_DEFAULT_BIBLE to change). Provide a reference like 'Genesis 1:1-5', 'Romans 8:28-30' or 'Romanos 8:28-30' (English and Spanish book names accepted). Returns the passage text with its version; pass bibles to compare 2-5 translations side by side. Useful for reading Scripture directly when the Logos app isn't running or when plain text is enough.`,
    {
      passage: z.string().describe("Bible reference (e.g., 'Genesis 1:1-5', 'John 3:16')"),
      bible: z.string().optional()
        .describe(`Bible version code, case-insensitive (default ${DEFAULT_BIBLE}; also RVR60, RVA, LEB, KJV, ASV and more). Served by the free Biblia web API (requires network + BIBLIA_API_KEY), NOT the user's Logos library. Call get_available_bibles for the full list.`),
      bibles: z.array(z.string()).min(2).max(5).optional()
        .describe('Compare 2-5 versions side by side (e.g. ["LEB", "KJV"]). Overrides bible.'),
    },
    async ({ passage, bible, bibles }) => {
      try {
        if (bibles && bibles.length > 0) {
          const results = await Promise.all(bibles.map((version) => getBibleText(passage, version)));
          const sections = results.map((r) => `## ${r.bible}\n\n${r.text}`);
          return text(`**${passage}** in ${results.length} versions:\n\n${sections.join("\n\n")}`);
        }
        const result = await getBibleText(passage, bible);
        return text(`**${result.passage}** (${result.bible})\n\n${result.text}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const note = msg.includes("BIBLIA_API_KEY")
          ? "\n\nNote: only the Biblia-backed Bible-text tools need this key — the Logos library, notes, highlights, navigation, and screenshot tools all still work."
          : "";
        return err(`${msg}${note}`);
      }
    }
  );

  // ── 3. get_passage_context ───────────────────────────────────────────────
  server.tool(
    "get_passage_context",
    "Get a Bible passage along with surrounding verses for context. Useful when examining a verse that might be taken out of context. Returns the passage text with its version.",
    {
      passage: z.string().describe("Bible reference to center on"),
      context_verses: z.number().optional().describe("Verses before/after to include (default: 5)"),
      bible: z.string().optional()
        .describe(`Bible version code, case-insensitive (default ${DEFAULT_BIBLE}; also RVR60, RVA, LEB, KJV, ASV and more). Served by the free Biblia web API (requires network + BIBLIA_API_KEY), NOT the user's Logos library. Call get_available_bibles for the full list.`),
    },
    async ({ passage, context_verses, bible }) => {
      try {
        // Context is added around verses only; say so for a whole chapter
        // rather than labelling the unchanged chapter "context around ...".
        let chapterOnly = false;
        try {
          chapterOnly = parseReference(passage).verse === undefined;
        } catch {
          // Unparseable: getPassageWithContext reports it below.
        }
        if (chapterOnly) {
          const result = await getBibleText(passage, bible);
          return text(`**${result.passage}** (${result.bible}) — ${passage} is a whole chapter, returned as-is (no verse context added)\n\n${result.text}`);
        }
        const result = await getPassageWithContext(passage, Math.max(0, Math.floor(context_verses ?? 5)), bible);
        return text(`**${result.passage}** (${result.bible}) — context around ${passage}\n\n${result.text}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const note = msg.includes("BIBLIA_API_KEY")
          ? "\n\nNote: only the Biblia-backed Bible-text tools need this key — the Logos library, notes, highlights, navigation, and screenshot tools all still work."
          : "";
        return err(`${msg}${note}`);
      }
    }
  );

  // ── 4. search_bible ──────────────────────────────────────────────────────
  server.tool(
    "search_bible",
    "Search the Bible for a word, phrase, or topic. Returns matching verses with previews. Useful for topical studies and finding related passages. NOTE: multiple words are matched as OR by default — 'traditions delivered handed down' returns any verse containing any of those terms. Pass match='phrase' to find the words together as a phrase.",
    {
      query: z.string().describe("Search terms (e.g., 'justification by faith')"),
      match: z.enum(["any", "phrase"]).optional()
        .describe("'any' (default) matches verses containing ANY of the words; 'phrase' matches the words together as a contiguous phrase."),
      limit: z.number().optional().describe("Max results (default: 20)"),
      bible: z.string().optional()
        .describe(`Bible version code, case-insensitive (default ${DEFAULT_BIBLE}; also RVR60, RVA, LEB, KJV, ASV and more). Served by the free Biblia web API (requires network + BIBLIA_API_KEY), NOT the user's Logos library. Call get_available_bibles for the full list.`),
    },
    async ({ query, match, limit, bible }) => {
      try {
        const result = await searchBible(query, { limit: sanitizeLimit(limit, 20), bible, match });
        if (result.resultCount === 0) {
          const hint = (match ?? "any") === "phrase"
            ? " Try match='any' to match the words separately."
            : "";
          return text(`No results for ${result.query}.${hint}`);
        }
        const lines = result.results.map((r) => `**${r.title}**: ${r.preview}`);
        return text(`Found ${result.resultCount} results for ${result.query}:\n\n${lines.join("\n\n")}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const note = msg.includes("BIBLIA_API_KEY")
          ? "\n\nNote: only the Biblia-backed Bible-text tools need this key — the Logos library, notes, highlights, navigation, and screenshot tools all still work."
          : "";
        return err(`${msg}${note}`);
      }
    }
  );

  // ── 5. get_cross_references ──────────────────────────────────────────────
  server.tool(
    "get_cross_references",
    "Find cross-references for a Bible passage. Uses the curated openbible.info cross-reference dataset (community-voted verse links, most votes first) when it has been downloaded with `npm run fetch-xrefs`; works offline and needs no API key. Otherwise, or when key_terms is given, falls back to Biblia full-text search for verses with overlapping key vocabulary — keyword similarity, not true parallels.",
    {
      passage: z.string().describe("Bible reference (e.g., 'Romans 8:28'); a chapter or verse range aggregates every verse in it"),
      key_terms: z.string().optional().describe("Search these terms via the Biblia API instead of using the curated dataset"),
      limit: z.number().optional().describe("Max cross-references to return (default: 15)"),
    },
    async ({ passage, key_terms, limit }) => {
      const max = sanitizeLimit(limit, 15);
      try {
        if (!key_terms && isCrossReferenceDataAvailable()) {
          const refs = findCrossReferences(passage, { limit: max });
          if (refs.length === 0) return text(`No curated cross-references found for ${passage}.`);
          const lines = refs.map((r) => `- **${r.reference}** (${r.votes} votes)`);
          return text(`Cross-references for **${passage}** (openbible.info, most votes first):\n\n${lines.join("\n")}\n\nUse get_bible_text to read any of these.`);
        }
        let searchQuery: string;
        if (key_terms) {
          searchQuery = key_terms;
        } else {
          const passageResult = await getBibleText(passage);
          const stopWords = new Set([
            "the","a","an","and","or","but","in","on","at","to","for","of","with",
            "by","from","is","are","was","were","be","been","have","has","had","do",
            "does","did","will","would","could","should","may","might","shall","that",
            "this","these","those","it","its","he","she","they","them","his","her",
            "their","not","no","nor","as","if","then","than","so","all","who","which",
            "what","when","where","how","i","me","my","we","us","you","your","him",
            "up","out","into","upon",
          ]);
          const words = passageResult.text
            .replace(/[^\w\s]/g, "")
            .split(/\s+/)
            .filter((w) => w.length > 3 && !stopWords.has(w.toLowerCase()))
            .slice(0, 5);
          searchQuery = words.join(" ");
        }
        const results = await searchBible(searchQuery, { limit: max });
        // Exclude the source verse itself. Compare canonical parsed forms so
        // abbreviations/formatting differences ("Ro 8:28" vs "Romans 8:28")
        // still match; fall back to the old string comparison when either
        // side fails to parse.
        const canonicalPassage = canonicalReference(passage);
        const filtered = results.results.filter((r) => {
          const canonicalTitle = canonicalReference(r.title);
          if (canonicalTitle !== null && canonicalPassage !== null) {
            return canonicalTitle !== canonicalPassage;
          }
          return r.title.toLowerCase() !== passage.toLowerCase();
        });
        if (filtered.length === 0) return text(`No cross-references found for ${passage}.`);
        const lines = filtered.map((r) => `**${r.title}**: ${r.preview}`);
        const hint = key_terms ? "" : "\n\n(Keyword-based results. Run `npm run fetch-xrefs` in logos-mcp-server/ to enable curated cross-references.)";
        return text(`Cross-references for **${passage}**:\n\n${lines.join("\n\n")}${hint}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const note = msg.includes("BIBLIA_API_KEY")
          ? "\n\nNote: only the Biblia-backed Bible-text tools need this key — the Logos library, notes, highlights, navigation, and screenshot tools all still work."
          : "";
        return err(`${msg}${note}`);
      }
    }
  );

  // ── 6. get_user_notes ────────────────────────────────────────────────────
  server.tool(
    "get_user_notes",
    "Read the user's study notes from Logos Bible Software. Can filter by notebook title, full-text query, Bible passage anchor, or kind (notes, or answers typed into course activities). Returns note content, dates, anchors, and tags; format 'json' adds each note's kind, its text as Markdown with links kept (contentMarkdown), and the resource and offset it is anchored to. For the text of highlights, use get_highlight_text.",
    {
      notebook_title: z.string().optional().describe("Filter by notebook title (partial match)"),
      query: z.string().optional().describe("Only notes whose text contains this (case-insensitive)"),
      passage: z.string().optional().describe("Only notes anchored within this book, chapter or verse range, e.g. 'John', 'Romans 8' or 'Romans 8:28-30'"),
      kind: z.enum(["note", "answer"]).optional().describe("Only notes ('note') or only course-activity answers ('answer'). Default: both"),
      limit: z.number().optional().describe("Max notes to return (default: 20; up to 1000 with format 'json')"),
      format: formatParam,
    },
    async ({ notebook_title, query, passage, kind, limit, format }) => {
      const notes = getUserNotes({ notebookTitle: notebook_title, query, passage, kinds: kind ? [kind] : undefined, limit: resolveLimit(limit, 20, format) });
      if (format === "json") return json(notes);
      if (notes.length === 0) {
        if (notebook_title) {
          return text(`No notes matched notebook '${notebook_title}'. Try get_user_notes without filters to see all notebooks, or check the spelling.`);
        }
        if (query) {
          return text(`No notes matched query "${query}". Try removing the filter or broadening the search.`);
        }
        if (passage) {
          return text(`No notes matched passage '${passage}'. Try a different passage, or call get_user_notes without the passage filter to see all notes.`);
        }
        return text("No notes matched this query.");
      }
      const lines = notes.map((n) => {
        const header = n.notebookTitle ? `[${n.notebookTitle}]` : "[No notebook]";
        const date = n.modifiedDate ?? n.createdDate;
        const anchor = n.anchorReference ? ` — anchored to ${n.anchorReference}` : "";
        const tags = n.tags.length > 0 ? ` [tags: ${n.tags.join(", ")}]` : "";
        const answer = n.kind === "answer" ? " [course answer]" : "";
        return `${header}${answer}${anchor}${tags} (${date})\n${n.content}`;
      });
      return text(`Found ${notes.length} notes:\n\n${lines.join("\n\n---\n\n")}`);
    }
  );

  // ── 7. get_user_highlights ───────────────────────────────────────────────
  server.tool(
    "get_user_highlights",
    "Read the user's highlights and visual markup from Logos Bible Software. Shows which passages have been highlighted and with what styles. Returns each highlight's style, the resource title it lives in, the Bible passage it covers, and its date.",
    {
      resource_id: z.string().optional().describe("Filter by resource ID"),
      style_name: z.string().optional().describe("Filter by highlight style name"),
      passage: z
        .string()
        .optional()
        .describe("Only highlights anchored within this book, chapter or verse range, e.g. 'Job', 'Ephesians 1' or 'Ephesians 1:3-14'"),
      limit: z.number().optional().describe("Max highlights to return (default: 50; up to 1000 with format 'json')"),
      group_by: z.enum(["style", "resource"]).optional()
        .describe("Return counts grouped by highlight style or by resource instead of individual highlights (the other filters still apply; limit does not)"),
      format: formatParam,
    },
    async ({ resource_id, style_name, passage, limit, group_by, format }) => {
      if (group_by) {
        const all = getUserHighlights({ resourceId: resource_id, styleName: style_name, passage });
        const groups = new Map<string, { count: number; lastDate: string | null }>();
        for (const h of all) {
          const key = group_by === "style" ? h.styleName : h.resourceTitle ?? h.resourceId;
          const g = groups.get(key) ?? { count: 0, lastDate: null };
          g.count += 1;
          if (h.syncDate && (!g.lastDate || h.syncDate > g.lastDate)) g.lastDate = h.syncDate;
          groups.set(key, g);
        }
        const summary = [...groups.entries()]
          .map(([key, g]) => ({ key, count: g.count, lastDate: g.lastDate }))
          .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
        if (format === "json") return json(summary);
        if (summary.length === 0) return text("No highlights matched this query.");
        const lines = summary.map((s) => `- **${s.key}**: ${s.count}${s.lastDate ? ` (last: ${s.lastDate.slice(0, 10)})` : ""}`);
        return text(`${all.length} highlights across ${summary.length} ${group_by === "style" ? "styles" : "resources"}:\n\n${lines.join("\n")}`);
      }
      const highlights = getUserHighlights({
        resourceId: resource_id,
        styleName: style_name,
        passage,
        limit: resolveLimit(limit, 50, format),
      });
      if (format === "json") return json(highlights);
      if (highlights.length === 0) {
        const filter = passage
          ? `passage '${passage}'`
          : resource_id
            ? `resource '${resource_id}'`
            : style_name
              ? `style '${style_name}'`
              : null;
        return text(filter
          ? `No highlights matched ${filter}. Try removing the filters to see all highlights.`
          : "No highlights matched this query.");
      }
      const lines = highlights.map((h) => {
        const title = h.resourceTitle ?? h.resourceId;
        const ref = h.reference ? ` — ${h.reference}` : "";
        const date = h.syncDate ? ` (${h.syncDate.slice(0, 10)})` : "";
        return `- **${h.styleName}** — ${title}${ref}${date}`;
      });
      return text(`Found ${highlights.length} highlights:\n\n${lines.join("\n")}`);
    }
  );

  // ── 8. get_clippings ─────────────────────────────────────────────────────
  server.tool(
    "get_clippings",
    "Read the user's saved clippings from Logos (excerpt text from resources the user clipped). Returns clipping titles, excerpt content, source resource, collection, tags, and notes.",
    {
      resource_id: z.string().optional().describe("Filter by resource ID"),
      tag: z.string().optional().describe("Filter by clipping tag text (partial match)"),
      limit: z.number().optional().describe("Max clippings to return (default: 20; up to 1000 with format 'json')"),
      format: formatParam,
    },
    async ({ resource_id, tag, limit, format }) => {
      const clippings = getClippings({
        resourceId: resource_id,
        tag,
        limit: resolveLimit(limit, 20, format),
      });
      if (format === "json") return json(clippings);

      if (clippings.length === 0) {
        const filter = resource_id ? `resource '${resource_id}'` : tag ? `tag '${tag}'` : null;
        return text(filter
          ? `No clippings matched ${filter}. Try removing the filters to see all clippings.`
          : "No clippings matched this query.");
      }

      const lines = clippings.map((c) => {
        const heading = c.title ? `**${c.title}**` : `**${c.resourceId}**`;
        const content = c.content ?? "(no content)";
        const source = `Source: ${c.resourceId}${c.collectionTitle ? ` | Collection: ${c.collectionTitle}` : ""}`;
        const tags = c.tags ? `Tags: ${c.tags}` : null;
        const notes = c.notes ? `Notes: ${c.notes}` : null;
        return [heading, content, source, tags, notes].filter(Boolean).join("\n");
      });

      return text(`Found ${clippings.length} clippings:\n\n${lines.join("\n\n---\n\n")}`);
    }
  );

  // ── 9. get_favorites ─────────────────────────────────────────────────────
  server.tool(
    "get_favorites",
    "List the user's saved favorites/bookmarks in Logos Bible Software. Returns each favorite's title and the command it runs.",
    {
      limit: z.number().optional().describe("Max favorites to return (default: 30; up to 1000 with format 'json')"),
      format: formatParam,
    },
    async ({ limit, format }) => {
      const favorites = getFavorites(resolveLimit(limit, 30, format));
      if (format === "json") return json(favorites);
      if (favorites.length === 0) return text("No favorites found — the Logos favorites database appears empty.");
      const lines = favorites.map((f) => `- **${f.title}** → ${f.appCommand}`);
      return text(`Found ${favorites.length} favorites:\n\n${lines.join("\n")}`);
    }
  );

  // ── 10. get_reading_progress ─────────────────────────────────────────────
  server.tool(
    "get_reading_progress",
    "Show the user's Logos reading plans: for each plan its book, how many sessions are read, the next reading with its scheduled date, and how many days behind schedule it is. Also shows lists from Logos's older reading-list store when it has any. Use format 'json' for structured data (e.g. to build a new plan from where the user is).",
    { format: formatParam },
    async ({ format }) => {
      const plans = getReadingPlans();
      let lists: ReadingProgress | null;
      try {
        lists = getReadingProgress();
      } catch {
        lists = null; // ReadingLists.db absent
      }
      if (format === "json") return json({ readingPlans: plans, readingLists: lists });
      if (plans === null && lists === null) {
        return err("No reading plan store found (neither ReadingPlan.db nor ReadingLists.db). Run diagnose to check the Logos data paths.");
      }

      const sections: string[] = [];
      if (plans !== null) {
        sections.push(plans.length > 0
          ? `## Reading Plans\n\n${plans.map(formatReadingPlan).join("\n\n")}`
          : "## Reading Plans\n\nNo reading plans found.");
      }
      // Logos 54 keeps an empty older store; show it only when it is the only
      // store or actually holds lists.
      if (lists !== null && (plans === null || lists.statuses.length > 0 || lists.items.length > 0)) {
        sections.push(formatReadingLists(lists));
      }
      return text(sections.join("\n\n"));
    }
  );

  // ── 11. open_word_study ──────────────────────────────────────────────────
  server.tool(
    "open_word_study",
    "SIDE EFFECT ONLY — opens the Logos UI on screen; returns no data. Open Bible Word Study in Logos for a Greek, Hebrew, or English word. The study runs on the word given: pass Greek or Hebrew in its own script (e.g. 'ἀγάπη', 'חֶסֶד') for an original-language study; a transliteration such as 'agape' is studied as an English word. Waits several seconds for Logos to confirm and reports what it opened.",
    { word: z.string().describe("The word to study, in its own script (e.g., 'ἀγάπη', 'חֶסֶד', 'justification')") },
    async ({ word }) => {
      const web = await desktopUnavailable(`Bible Word Study on "${word}"`, () => webWordStudyTarget(word));
      if (web) return web;
      // Logos records the study under "lemma.lbs.<lang>.<word>".
      const lemma = `lemma.lbs.${lemmaLanguage(word)}.${word.trim()}`;
      const target: HistoryTarget = { kind: "guide", guideTitle: "Bible Word Study", lemma };
      const opened = await openAndConfirm(target, () => buildWordStudyUrl(word));
      if (!opened.success) return err(`Failed to open word study: ${opened.error}`);
      return text(openConfirmationText(opened.confirmation, `Bible Word Study on "${word}"`, "wordstudy"));
    }
  );

  // ── 12. open_factbook ────────────────────────────────────────────────────
  server.tool(
    "open_factbook",
    "SIDE EFFECT ONLY — opens the Logos UI on screen; returns no data. Open the Logos Factbook for a person, place, event, or topic (e.g., 'Moses', 'Jerusalem', 'Passover'). The name is looked up in Logos's own index; when it matches several entries (e.g. Moses the person and Moses the topic) nothing opens and the reply lists them — call again with kb_id. Waits several seconds for Logos to confirm the entry opened and reports what it opened.",
    {
      topic: z.string().optional().describe("Name to look up (e.g., 'Moses', 'Jerusalem', 'Passover')"),
      kb_id: z.string().optional()
        .describe("Knowledge-base ID to open directly (e.g., 'bk.#Moses'), as listed when a topic name is ambiguous. Takes precedence over topic"),
    },
    async ({ topic, kb_id }) => {
      const input = kb_id ?? topic;
      if (!input) return err("Provide a topic name or a kb_id.");
      const web = await desktopUnavailable(`the Factbook for "${input}"`, () => webFactbookTarget(topic ?? input));
      if (web) return web;

      const resolution = resolveKnowledgeId(input);
      if (resolution.status === "unavailable") return err(resolution.message);
      if (resolution.status === "not_found") {
        return text(`No Factbook entry named "${input}". Check the spelling or try a broader name; a knowledge-base ID such as "bk.#Moses" can also be passed as kb_id.`);
      }
      if (resolution.status === "ambiguous") {
        return text(`"${input}" matches ${resolution.matches.length} Factbook entries, so nothing was opened. Call open_factbook again with kb_id set to the one you mean:\n\n${formatKnowledgeChoices(resolution.matches)}`);
      }
      const { entry } = resolution;
      // An ID missing from the index almost certainly does not exist. Logos
      // still records a history row for it while showing the previous entry,
      // so the history check cannot be trusted here: send it and say so.
      if (resolution.indexed === false) {
        const sent = await withUiLock(() => launchLogosUrl(() => buildFactbookUrl(entry.id)));
        if (!sent.success) return err(`Failed to open Factbook: ${sent.error}`);
        return text(`Sent Factbook ID \`${entry.id}\` to Logos, but that ID is not in Logos's index, so it probably does not exist. Logos does not report a missing entry: its Factbook keeps showing the previous one. Look the name up with the topic parameter instead.`);
      }
      const opened = await openAndConfirm({ kind: "factbook", kbId: entry.id }, () => buildFactbookUrl(entry.id));
      if (!opened.success) return err(`Failed to open Factbook: ${opened.error}`);
      const what = `Factbook entry ${entry.label} (\`${entry.id}\`)`;
      return text(openConfirmationText(opened.confirmation, what, "factbook") + factbookCaution(entry.id, opened.confirmation));
    }
  );

  // ── 13. get_study_workflows ──────────────────────────────────────────────
  server.tool(
    "get_study_workflows",
    "List available study workflow templates and active workflow instances from Logos Bible Software. Workflows provide structured, step-by-step study approaches like 'Inductive Bible Study', 'Lectio Divina', etc. Returns template titles and instance progress.",
    {
      include_instances: z.boolean().optional().describe("Also show active workflow instances (default: true)"),
      instance_limit: z.number().optional().describe("Max active instances to return (default: 10; up to 1000 with format 'json')"),
      format: formatParam,
    },
    async ({ include_instances, instance_limit, format }) => {
      const templates = getWorkflowTemplates();
      if (format === "json") {
        const instances = include_instances !== false ? getWorkflowInstances(resolveLimit(instance_limit, 10, format)) : [];
        return json({ templates, instances });
      }
      const sections: string[] = [];
      if (templates.length > 0) {
        const tLines = templates.map((t) => `- **${t.title}** (${t.externalId})`);
        sections.push(`## Workflow Templates\n\n${tLines.join("\n")}`);
      } else {
        sections.push("No workflow templates found.");
      }
      if (include_instances !== false) {
        const instances = getWorkflowInstances(sanitizeLimit(instance_limit, 10));
        if (instances.length > 0) {
          // The instance key is a raw Logos anchor ("bible.70.1.4-70.1.14").
          // Decode it to a canonical reference. Titles usually carry the
          // passage too, but they are free text and may not; the key always
          // has it. Non-bible keys (topic studies, e.g. "bk.%goodnessOfGod")
          // do not decode and stay raw.
          const iLines = instances.map((i) => {
            const status = i.completedDate ? "Completed" : `Step: ${i.currentStep ?? "unknown"}`;
            const subject = logosRawToHuman(i.key) ?? i.key;
            return `- **${i.title}** — ${subject} · ${status}, ${i.completedSteps.length} steps done`;
          });
          sections.push(`## Active Instances\n\n${iLines.join("\n")}`);
        }
      }
      return text(sections.join("\n\n"));
    }
  );

  // ── 14. get_library_catalog ──────────────────────────────────────────────
  server.tool(
    "get_library_catalog",
    "Search the user's Logos library catalog by type, author, keyword or language. By default returns only LICENSED resources (the catalog also lists titles merely available for purchase; pass licensed_only=false to include them — they are flagged 'not licensed'). Returns title, author, resource ID, type, languages and license status. Useful for finding resources to open with open_resource.",
    {
      type: z.string().optional().describe("Filter by resource type — a human label from get_resource_types (e.g., 'commentary'), matching exactly the resources counted under it, or a raw dotted type or part of one (e.g., 'text.monograph.commentary.bible')"),
      query: z.string().optional().describe("Search titles, descriptions, and subjects"),
      author: z.string().optional().describe("Filter by author name"),
      language: z.string().optional().describe("ISO language code, e.g. 'es' (Spanish), 'en', 'grc' (Greek), 'he' (Hebrew)"),
      licensed_only: z.boolean().optional().describe("Only resources the user actually owns (default: true). Set false to also see catalog entries not licensed."),
      limit: z.number().optional().describe("Max results to return (default: 25; up to 1000 with format 'json')"),
      format: formatParam,
    },
    async ({ type, query, author, language, licensed_only, limit, format }) => {
      try {
        const resources = searchCatalog({ type, query, author, language, licensedOnly: licensed_only ?? true, limit: resolveLimit(limit, 25, format) });
        if (format === "json") return json(resources.map((r) => ({ ...r, typeLabel: typeLabel(r.type) })));
        if (resources.length === 0) {
          if (type) {
            return text(`No resources matched type '${type}'. The type filter accepts either a human label from get_resource_types (e.g. 'Commentary') or a raw dotted type (e.g. 'text.monograph.commentary.bible'). Call get_resource_types to see valid labels, or remove the filter.`);
          }
          return text("No matches for this query.");
        }
        const lines = resources.map((r) => {
          const authorStr = r.authors ? ` — ${r.authors}` : "";
          const label = typeLabel(r.type);
          const lang = r.languages ? ` | Lang: ${r.languages}` : "";
          const lic = r.licensed ? "" : " | not licensed (not owned)";
          const pub = [r.publishers, r.publicationDate].filter(Boolean).join(", ");
          const pubStr = pub ? ` | ${pub}` : "";
          return `- **${r.title}**${authorStr}\n  ID: \`${r.resourceId}\` | Type: ${label}${lang}${pubStr}${lic}`;
        });
        const scope = licensed_only === false ? "catalog entries (licensed and not)" : "licensed resources";
        return text(`Found ${resources.length} ${scope}:\n\n${lines.join("\n\n")}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return err(`Library catalog error: ${msg}`);
      }
    }
  );

  // ── 15. open_resource ─────────────────────────────────────────────────────
  server.tool(
    "open_resource",
    "SIDE EFFECT ONLY — opens the Logos UI on screen; returns no data. Open a specific resource (commentary, lexicon, etc.) in Logos, optionally at a Bible passage (reference) or at a printed page (page, e.g. '85' or 'xiv') for a resource that has page numbers (get_resource_references lists 'page'). Use to show the user a resource, or to position Logos before capture_panel_screenshot. Waits several seconds for Logos to confirm the resource opened and reports what it opened; for a page it says whether Logos's history records that page. Page links are verified on Windows only.",
    {
      resource_id: z.string().describe("Resource ID from the library catalog (e.g., 'LLS:CLVNCOMM')"),
      reference: z.string().optional().describe("Bible reference to navigate to within the resource (e.g., 'Romans 12:1')"),
      page: z.string().optional().describe("Page label to open at, as printed in the book (e.g., '85', 'xiv'); get_panel_locations reports a panel's current page. Not together with reference"),
    },
    async ({ resource_id, reference, page }) => {
      if (reference && page !== undefined) {
        return err("Give either reference (a Bible passage) or page, not both.");
      }
      if (page !== undefined && !page.trim()) return err("page is empty. Pass a page label such as '85' or 'xiv'.");
      const label = page?.trim();
      const at = reference ? ` at ${reference}` : label ? ` at page ${label}` : "";
      const web = await desktopUnavailable(`resource \`${resource_id}\`${reference ? ` at ${reference}` : ""}`, () => {
        const target = webResourceTarget(resource_id, reference);
        if (!label) return target;
        // No verified web-app page link exists, so open the resource without it.
        const skipped = `Page ${label} could not be applied (the web app has no verified page link), so the resource opens at its default position.`;
        return { ...target, note: target.note ? `${skipped} ${target.note}` : skipped };
      });
      if (web) return web;
      const target: HistoryTarget = { kind: "resource", resourceId: resource_id, reference, page: label };
      const opened = await openAndConfirm(target, () => buildResourceUrl(resource_id, reference, label));
      if (!opened.success) return err(`Failed to open resource: ${opened.error}`);
      const what = `resource \`${resource_id}\`${at}`;
      const pageNote = label ? pageOpenNote(opened.confirmation, label) : "";
      return text(openConfirmationText(opened.confirmation, what, "resource") + pageNote);
    }
  );

  // ── 16. open_guide ────────────────────────────────────────────────────────
  server.tool(
    "open_guide",
    "SIDE EFFECT ONLY — opens the Logos UI on screen; returns no data. Open a guide in Logos: a Passage Guide or Exegetical Guide for a Bible passage, or a Topic Guide for a topic. A topic name is looked up in Logos's own index; when it matches several entries nothing opens and the reply lists their IDs — call again with one as reference. Waits several seconds for Logos to confirm the guide opened and reports what it opened.",
    {
      guide_type: z.string()
        .describe("Guide title as shown in Logos: 'Passage Guide', 'Exegetical Guide' or 'Topic Guide' (verified); 'Sermon Starter Guide' opens without its theme (Logos ignores the subject in the link)"),
      reference: z.string()
        .describe("Bible reference for Passage/Exegetical guides (e.g., 'Romans 12:1'); for Topic Guide a topic name (e.g., 'Sabbath') or knowledge-base ID (e.g., 'bk.%Sabbath')"),
    },
    async ({ guide_type, reference }) => {
      const web = await desktopUnavailable(`${guide_type} for ${reference}`, () => {
        try {
          return webGuideTarget(guide_type, reference);
        } catch {
          return null; // a topic, not a Bible reference: no web equivalent
        }
      });
      if (web) return web;

      const resolution: GuideTargetResolution = resolveGuideTarget(guide_type, reference);
      if (resolution.status === "unavailable") return err(resolution.message);
      if (resolution.status === "invalid") return err(`Failed to open guide: ${resolution.message}`);
      if (resolution.status === "not_found") {
        return text(`No ${guide_type} subject named "${reference}". Check the spelling, or pass a knowledge-base ID such as "bk.%Sabbath" as reference.`);
      }
      if (resolution.status === "ambiguous") {
        return text(`"${reference}" matches ${resolution.matches.length} entries, so nothing was opened. Call open_guide again with reference set to the ID you mean:\n\n${formatKnowledgeChoices(resolution.matches)}`);
      }

      const target: GuideTarget =
        resolution.status === "bible"
          ? { kind: "bible", reference: resolution.reference }
          : { kind: "kb", id: resolution.entry.id };
      const subject =
        resolution.status === "bible" ? resolution.reference : `${resolution.entry.label} (\`${resolution.entry.id}\`)`;
      const historyTarget: HistoryTarget = { kind: "guide", guideTitle: guide_type, subject: target };
      const opened = await openAndConfirm(historyTarget, () => buildGuideUrl(guide_type, target));
      if (!opened.success) return err(`Failed to open guide: ${opened.error}`);
      return text(openConfirmationText(opened.confirmation, `${guide_type} for ${subject}`, "guide"));
    }
  );

  // ── 17. search_all ────────────────────────────────────────────────────────
  server.tool(
    "search_all",
    "SIDE EFFECT ONLY — opens the Logos UI on screen; returns no data. Run a search in Logos's Search panel: across everything (default), in Bible text only, or in library books only. Use for broad research. Waits several seconds for Logos to confirm the search opened and reports what it opened.",
    {
      query: z.string().describe("Search query (e.g., 'justification by faith', 'baptism')"),
      kind: z.enum(["all", "bible", "books"]).optional()
        .describe("Search scope: 'all' = everything (default), 'bible' = Bible text, 'books' = library resources."),
    },
    async ({ query, kind }) => {
      const web = await desktopUnavailable(`a search for "${query}"`, () => webSearchTarget(query));
      if (web) return web;
      const searchKind: SearchKind = kind ?? "all";
      const target: HistoryTarget = { kind: "search", query, searchKind: SEARCH_HISTORY_KIND[searchKind] };
      const opened = await openAndConfirm(target, () => buildSearchUrl(query, searchKind));
      if (!opened.success) return err(`Failed to open search: ${opened.error}`);
      const scope =
        searchKind === "all" ? "across all resources" : searchKind === "bible" ? "in Bible text" : "in library books";
      // Bible and Books searches reuse the resource scope last chosen in that tab.
      const scopeNote =
        searchKind === "all"
          ? ""
          : " Logos reuses the resource scope last chosen in that search tab, so results may be limited to it.";
      return text(openConfirmationText(opened.confirmation, `search for "${query}" ${scope}`, "searchall") + scopeNote);
    }
  );

  // ── 25. read_panel_text ───────────────────────────────────────────────────
  server.tool(
    "read_panel_text",
    "Read the TEXT of the resource panel currently open in Logos (commentary, lexicon, book, Bible). Works by drag-selecting the visible text, copying it and returning the clipboard, plus the citation Logos attaches (title, editor, publisher, year, pages). Returns real text, not an image — prefer this over capture_panel_screenshot when you need to quote or analyze content. Typical flow: open_resource (or navigate_passage) → read_panel_text. Use `pages` to scroll and read several screens in one call. macOS only; moves the mouse and takes focus for a few seconds; the Logos window must not be covered by other windows.",
    {
      pages: z.number().int().min(1).max(20).optional().describe("How many screens to read, pressing Page Down between them (default: 1)"),
      wait_ms: z.number().int().min(0).max(15000).optional().describe("Milliseconds to wait before reading, e.g. after open_resource (default: 0)"),
      panel: z.union([z.enum(["left", "right", "largest"]), z.number().int().min(1)]).optional().describe("Which panel to read when several are open side by side: 'left', 'right', 'largest' (default) or a 1-based index from the left"),
    },
    async ({ pages, wait_ms, panel }) => {
      if (!(await isLogosRunning())) return err("Logos is not running. Launch Logos first.");
      try {
        if (wait_ms) await new Promise((r) => setTimeout(r, wait_ms));
        const result = await readPanelText(pages ?? 1, panel ?? "largest");
        const cite = Object.entries(result.citation).map(([k, v]) => `${k}: ${v}`).join(" · ");
        const short = result.pages < result.requestedPages ? ` (requested ${result.requestedPages}; the rest came back empty)` : "";
        const header = `Read ${result.pages} screen(s)${short} from Logos window "${result.window}"${cite ? `\nCitation — ${cite}` : ""}\n\n`;
        return text(header + result.text);
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // ── 26. get_sermons ───────────────────────────────────────────────────────
  server.tool(
    "get_sermons",
    "List the user's own sermons from the Logos Sermon Builder (title, series, preaching occasions with date/venue, tags, audience). Optional full-text search across titles and sermon bodies. Use to find what the user has already preached on a passage or theme, then get_sermon for the full text.",
    {
      query: z.string().optional().describe("Text to find in title, series, description or sermon body (e.g. 'Samuel', 'gracia')"),
      series: z.string().optional().describe("Filter by series name (partial match)"),
      limit: z.number().optional().describe("Max sermons to return (default: 30)"),
    },
    async ({ query, series, limit }) => {
      try {
        const sermons = getSermons({ query, series, limit: sanitizeLimit(limit, 30) });
        if (sermons.length === 0) return text(query || series ? "No sermons matched the filters." : "No sermons found in the Logos Sermon Builder database.");
        const lines = sermons.map((s) => {
          const occ = s.occasions.map((o) => [o.date, o.venue, o.service].filter(Boolean).join(" · ")).filter(Boolean);
          const meta = [
            s.series ? `Series: ${s.series}${s.seriesNumber ? ` #${s.seriesNumber}` : ""}` : null,
            occ.length ? `Preached: ${occ.join(" | ")}` : null,
            s.tags.length ? `Tags: ${s.tags.join(", ")}` : null,
            s.audience.length ? `Audience: ${s.audience.join(", ")}` : null,
            `Blocks: ${s.blockCount} · Modified: ${s.modifiedDate.slice(0, 10)}`,
          ].filter(Boolean);
          return `- **${s.title}** (id ${s.id})\n  ${meta.join("\n  ")}`;
        });
        return text(`Found ${sermons.length} sermons:\n\n${lines.join("\n\n")}`);
      } catch (e) {
        return err(`Sermon database error: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  );

  // ── 27. get_sermon ────────────────────────────────────────────────────────
  server.tool(
    "get_sermon",
    "Read one of the user's sermons from the Logos Sermon Builder as Markdown, preserving the outline (headings, bullets, quoted passages with references, illustrations). Select by id (from get_sermons) or by title.",
    {
      id: z.number().int().optional().describe("Sermon id from get_sermons"),
      title: z.string().optional().describe("Sermon title (exact, or partial match as fallback)"),
    },
    async ({ id, title }) => {
      if (id === undefined && !title) return err("Provide either id or title.");
      try {
        const sermon = getSermon({ id, title });
        if (!sermon) return text(`No sermon found for ${id !== undefined ? `id ${id}` : `title "${title}"`}.`);
        const occ = sermon.occasions.map((o) => [o.date, o.venue, o.service].filter(Boolean).join(" · ")).filter(Boolean);
        const header = [
          `# ${sermon.title}`,
          sermon.series ? `Series: ${sermon.series}` : null,
          occ.length ? `Preached: ${occ.join(" | ")}` : null,
          sermon.description ? `Description: ${sermon.description}` : null,
          `Modified: ${sermon.modifiedDate.slice(0, 10)} · ${sermon.blocks.length} blocks`,
        ].filter(Boolean).join("\n");
        return text(`${header}\n\n---\n\n${sermon.markdown}`);
      } catch (e) {
        return err(`Sermon database error: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  );

  // ── 30. read_resource_at ──────────────────────────────────────────────────
  server.tool(
    "read_resource_at",
    "ONE-STEP READ: open a Logos resource (commentary, lexicon, book) at a Bible passage and return its TEXT. Combines open_resource + read_panel_text: dispatches the logosres: link, waits for Logos to render, then drag-selects and copies the panel screen by screen (overlaps removed) and returns the text with the citation Logos attaches. Get resource_id from get_library_catalog. Spanish or English references accepted ('1 Corintios 1:4', 'Romans 8'). macOS only; takes over mouse/keyboard for a few seconds and the Logos window must be visible.",
    {
      resource_id: z.string().describe("Logos resource ID (e.g. 'LLS:CMNTRBBLCDVNTST6')"),
      reference: z.string().optional().describe("Bible reference to open at, e.g. '1 Corintios 1:4-9'"),
      pages: z.number().int().min(1).max(20).optional().describe("Screens to read (default: 3)"),
      panel: z.union([z.enum(["left", "right", "largest"]), z.number().int().min(1)]).optional().describe("Panel to read if several are open (default: 'largest'). Logos opens the resource in its active panel."),
      wait_ms: z.number().int().min(500).max(15000).optional().describe("Wait after opening before reading (default: 2500)"),
    },
    async ({ resource_id, reference, pages, panel, wait_ms }) => {
      if (!(await isLogosRunning())) return err("Logos is not running. Launch Logos first.");
      try {
        // One lock for the whole open → wait → read sequence so no other UI
        // tool can change the panel in between.
        const result = await withUiLock(async () => {
          const opened = await launchLogosUrl(() => buildResourceUrl(resource_id, reference));
          if (!opened.success) throw new Error(`Failed to open resource: ${opened.error ?? "unknown error"}`);
          await new Promise((r) => setTimeout(r, wait_ms ?? 2500));
          return readPanelTextUnlocked(pages ?? 3, (panel as PanelSelector | undefined) ?? "largest");
        });
        const cite = Object.entries(result.citation).map(([k, v]) => `${k}: ${v}`).join(" · ");
        const short = result.pages < result.requestedPages ? ` (requested ${result.requestedPages}; the rest came back empty — end of the article or the panel lost focus)` : "";
        const header = `${resource_id}${reference ? ` @ ${reference}` : ""} — ${result.pages} screen(s)${short}${cite ? `\nCitation — ${cite}` : ""}\n\n`;
        return text(header + result.text);
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // ── 18. get_logos_state ───────────────────────────────────────────────────
  server.tool(
    "get_logos_state",
    "Check what Logos Bible Software is currently showing: whether the app is running and the titles of its open windows (macOS and Windows). Returns text. Use after navigate/open tools to confirm navigation happened, or before them to check Logos is ready. Cheap and fast — prefer this over capture_panel_screenshot when window titles are enough.",
    {},
    async () => {
      const running = await isLogosRunning();
      if (!running) return text("Logos is not running.");
      // Window titles need the macOS or Windows helper; don't try elsewhere.
      const titles = windowTitlesAvailable() ? await getLogosWindowTitles() : [];
      return text(logosStateText(titles));
    }
  );

  // ── 19. scan_references ───────────────────────────────────────────────────
  server.tool(
    "scan_references",
    "Find Bible references in arbitrary text (e.g., extract all references from a paragraph). Returns the list of references found. Useful for turning free-form text into structured Bible references.",
    {
      text: z.string().describe("Text to scan for Bible references"),
      tag_chapters: z.boolean().optional().describe("Tag chapter-level references too (default: true)"),
    },
    async ({ text: inputText, tag_chapters }) => {
      try {
        const results = await scanReferences(inputText, tag_chapters ?? true);
        if (results.length === 0) return text("No Bible references found in the text.");
        const lines = results.map((r) => `- **${r.passage}**`);
        return text(`Found ${results.length} Bible references:\n\n${lines.join("\n")}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const note = msg.includes("BIBLIA_API_KEY")
          ? "\n\nNote: only the Biblia-backed Bible-text tools need this key — the Logos library, notes, highlights, navigation, and screenshot tools all still work."
          : "";
        return err(`${msg}${note}`);
      }
    }
  );

  // ── 20. compare_passages ──────────────────────────────────────────────────
  server.tool(
    "compare_passages",
    "Compare two Bible references for overlap, subset, ordering. Returns the relationships detected (equal, intersects, subset, superset, before, after). Useful for checking whether one passage contains another.",
    {
      first: z.string().describe("First Bible reference (e.g., 'Romans 8:28-30')"),
      second: z.string().describe("Second Bible reference (e.g., 'Romans 8:29')"),
    },
    async ({ first, second }) => {
      try {
        const result = await comparePassages(first, second);
        const relations: string[] = [];
        if (result.equal) relations.push("equal");
        if (result.intersects) relations.push("intersects");
        if (result.subset) relations.push("first is subset of second");
        if (result.superset) relations.push("first is superset of second");
        if (result.before) relations.push("first comes before second");
        if (result.after) relations.push("first comes after second");
        return text(`**${first}** vs **${second}**:\n${relations.join(", ") || "no relationship detected"}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const note = msg.includes("BIBLIA_API_KEY")
          ? "\n\nNote: only the Biblia-backed Bible-text tools need this key — the Logos library, notes, highlights, navigation, and screenshot tools all still work."
          : "";
        return err(`${msg}${note}`);
      }
    }
  );

  // ── 21. get_available_bibles ──────────────────────────────────────────────
  server.tool(
    "get_available_bibles",
    "List all Bible versions available for text retrieval via the Biblia API. Returns each version's code, title, and languages. Useful for picking a bible value for get_bible_text.",
    {
      query: z.string().optional().describe("Optional search query to filter Bible versions"),
    },
    async ({ query }) => {
      try {
        const bibles = await getAvailableBibles(query);
        if (bibles.length === 0) return text("No Bible versions found.");
        const lines = bibles.map((b) => {
          const langs = b.languages?.length ? ` [${b.languages.join(", ")}]` : "";
          return `- **${b.title}** (\`${b.bible}\`)${langs}`;
        });
        return text(`Found ${bibles.length} Bible versions:\n\n${lines.join("\n")}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const note = msg.includes("BIBLIA_API_KEY")
          ? "\n\nNote: only the Biblia-backed Bible-text tools need this key — the Logos library, notes, highlights, navigation, and screenshot tools all still work."
          : "";
        return err(`${msg}${note}`);
      }
    }
  );

  // ── 22. get_resource_types ────────────────────────────────────────────────
  server.tool(
    "get_resource_types",
    "Get a summary of resource types and counts in the user's Logos library (licensed resources only by default). Returns each type's label and count. Useful for choosing a type filter for get_library_catalog.",
    {
      language: z.string().optional().describe("Restrict counts to one ISO language code, e.g. 'es'"),
      licensed_only: z.boolean().optional().describe("Count only owned resources (default: true)"),
      format: formatParam,
    },
    async ({ language, licensed_only, format }) => {
      try {
        const summary = getResourceTypeSummary({ language, licensedOnly: licensed_only ?? true });
        if (format === "json") return json(summary);
        if (summary.length === 0) return text("No resources found in library catalog.");
        const total = summary.reduce((sum, s) => sum + s.count, 0);
        const lines = summary.map((s) => `- **${s.label}**: ${s.count}`);
        return text(`Library contains ${total} resources across ${summary.length} types:\n\n${lines.join("\n")}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return err(`Library catalog error: ${msg}`);
      }
    }
  );

  // ── 23. capture_panel_screenshot ──────────────────────────────────────────
  server.tool(
    "capture_panel_screenshot",
    "macOS and Windows. Navigate Logos to a passage/resource and capture a screenshot of the window. Returns the screenshot as an image for the LLM to read with vision. Useful for reading Bible text, commentaries, and other content that is only available in the Logos UI.",
    {
      panel_type: z.enum(["bible", "factbook", "wordstudy", "guide", "search", "searchall", "resource"])
        .describe("Type of Logos panel to capture"),
      reference: z.string().optional()
        .describe("Bible reference, topic, word, or search query depending on panel_type (for a guide: a Bible reference, or a topic name for Topic Guide)"),
      guide_type: z.string().optional()
        .describe("Guide template name (required when panel_type is 'guide', e.g., 'Exegetical Guide')"),
      resource_id: z.string().optional()
        .describe("Resource ID from the library catalog (required when panel_type is 'resource')"),
      wait_ms: z.number().optional()
        .describe("Milliseconds to wait for content to render (default: 4000, max: 15000)"),
      max_width: z.number().int().optional()
        .describe("Max image width in px before base64 encoding (default 1400). Lower = fewer tokens."),
    },
    async ({ panel_type, reference, guide_type, resource_id, wait_ms, max_width }) => {
      const result = await captureLogosPanel(panel_type as CaptureToolType, {
        reference,
        guideType: guide_type,
        resourceId: resource_id,
        waitMs: wait_ms,
        maxWidth: max_width,
      });

      if (!result.success || !result.imageBase64) {
        return err(result.error ?? "Screenshot capture failed");
      }

      const desc = result.description ?? `Logos ${panel_type} screenshot`;
      const boundsInfo = result.bounds
        ? ` (${result.bounds.width}x${result.bounds.height})`
        : "";
      return image(result.imageBase64, `${desc}${boundsInfo}`);
    }
  );

  // ── 24. diagnose ──────────────────────────────────────────────────────────
  server.tool(
    "diagnose",
    "Check the server's own environment: Logos data paths, database availability, and Biblia API configuration. Returns a diagnostic report. Use when other tools fail with missing-database or missing-key errors to pinpoint the setup problem.",
    {},
    async () => {
      const lines: string[] = [];
      lines.push("## Logos MCP Environment Diagnostics\n");

      lines.push(`**LOGOS_DATA_DIR**: \`${LOGOS_DATA_DIR}\``);
      lines.push(`  ${existsSync(LOGOS_DATA_DIR) ? "OK" : "MISSING"}\n`);

      lines.push(`**LOGOS_CATALOG_DIR**: \`${LOGOS_CATALOG_DIR}\``);
      lines.push(`  ${existsSync(LOGOS_CATALOG_DIR) ? "OK" : "MISSING"}\n`);

      lines.push("### Databases\n");
      for (const [name, path] of Object.entries(DB_PATHS)) {
        const found = existsSync(path);
        const icon = found ? "OK" : OPTIONAL_DB_NAMES.has(name) ? "not present (optional: not on every Logos version)" : "MISSING";
        lines.push(`- **${name}**: ${icon}  \`${path}\``);
      }

      // existsSync alone can't catch an unloadable SQLite driver (e.g. a
      // better-sqlite3 ABI mismatch after a Node upgrade) — actually open one.
      lines.push("");
      lines.push("### SQLite engine\n");
      const openable = Object.values(DB_PATHS).find((p) => existsSync(p));
      if (openable) {
        try {
          const db = new Database(openable, { readonly: true, fileMustExist: true });
          db.prepare("SELECT 1").get();
          db.close();
          lines.push("Opened a database successfully: OK");
        } catch (e) {
          const msg = e instanceof Error ? e.message.split("\n")[0] : String(e);
          lines.push(`Cannot open databases: ${msg}`);
          lines.push("(If this mentions ABI/NODE_MODULE_VERSION, run: npm rebuild better-sqlite3)");
        }
      } else {
        lines.push("Skipped (no database files found).");
      }

      lines.push("");
      lines.push(`### API Configuration\n`);
      lines.push(`**BIBLIA_API_KEY**: ${BIBLIA_API_KEY ? "set" : "NOT SET"}`);

      if (process.platform === "win32") {
        lines.push("");
        lines.push(`### Behavior\n`);
        lines.push(
          `**LOGOS_RESTORE_FOCUS**: ${RESTORE_FOCUS ? "enabled" : "disabled"} — ${
            RESTORE_FOCUS
              ? "focus returns to the user's window after each dispatch"
              : "Logos stays in the foreground after each dispatch"
          }`
        );
      }

      return text(lines.join("\n"));
    }
  );

  // ── 25. get_resource_reading_progress ─────────────────────────────────────
  server.tool(
    "get_resource_reading_progress",
    "List how far the user has read in each Logos book — percent read and when they last read in it — from Logos's own reading tracker. Use to see which books the user is working through or has nearly finished. Filter by resource type; sort by most recent or by percent read.",
    {
      sort: z.enum(["recent", "percent"]).optional()
        .describe("Order: 'recent' (most recently read first) or 'percent' (most read first) (default: recent)"),
      type: z.string().optional()
        .describe("Filter by resource type — a human label (e.g., 'commentary') or a raw dotted type, as in get_library_catalog"),
      limit: z.number().optional().describe("Max books to return (default: 20; up to 1000 with format 'json')"),
      format: formatParam,
    },
    async ({ sort, type, limit, format }) => {
      const entries = getResourceReadingProgress({ sort, type, limit: resolveLimit(limit, 20, format) });
      if (format === "json") return json(entries);
      if (entries === null) {
        return text("Per-book reading progress is not available on this Logos version (readingprogressmanager.db not found).");
      }
      if (entries.length === 0) {
        return text(type
          ? `No reading progress for resources of type '${type}'. Remove the type filter to see all books.`
          : "No reading progress recorded yet.");
      }
      const lines = entries.map((e) => {
        const last = e.lastReadDate ? ` (last read ${e.lastReadDate.slice(0, 10)})` : "";
        return `- **${e.title ?? e.resourceId}** — ${e.percentRead}% read${last}`;
      });
      return text(`Found ${entries.length} books with reading progress:\n\n${lines.join("\n")}`);
    }
  );

  // ── 26. get_reading_history ───────────────────────────────────────────────
  server.tool(
    "get_reading_history",
    "Read the user's Logos browsing history — the books, Bible passages, guides and searches they opened, newest first, with when and where. This is the user's own usage history; use it to see what they have been studying recently or to pick up where they left off.",
    {
      since: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z?)?$/, "Use an ISO date such as 2026-10-01 or a UTC time such as 2026-10-01T09:00:00Z").optional()
        .describe("Only visits on or after this ISO date/time, UTC (e.g., '2026-10-01')"),
      resource_id: z.string().optional().describe("Only visits to this resource (e.g., 'LLS:LEB')"),
      limit: z.number().optional().describe("Max visits to return (default: 20; up to 1000 with format 'json')"),
      format: formatParam,
    },
    async ({ since, resource_id, limit, format }) => {
      const visits = getReadingHistory({ since, resourceId: resource_id, limit: resolveLimit(limit, 20, format) });
      if (format === "json") return json(visits);
      if (visits === null) {
        return text("Reading history is not available on this Logos version (history.db not found).");
      }
      if (visits.length === 0) {
        return text(since || resource_id
          ? "No history matched those filters. Try removing since or resource_id."
          : "No history recorded yet.");
      }
      const lines = visits.map((v) => {
        const when = v.lastVisited.replace("T", " ").slice(0, 16);
        const where = v.subtitle ? ` — ${v.subtitle}` : "";
        return `- ${when} — **${v.title}**${where}`;
      });
      return text(`Found ${visits.length} visits (newest first, times UTC):\n\n${lines.join("\n")}`);
    }
  );

  // ── 27. get_passage_lists ─────────────────────────────────────────────────
  server.tool(
    "get_passage_lists",
    "List the user's saved passage lists from Logos — named lists of Bible references (e.g. key passages on a topic). Returns each list's title, date and passages. Use to reuse passages the user has already collected.",
    { format: formatParam },
    async ({ format }) => {
      const lists = getPassageLists();
      if (format === "json") return json(lists);
      if (lists === null) {
        return text("Passage lists are not available on this Logos version (PassageList.db not found).");
      }
      if (lists.length === 0) return text("No passage lists found.");
      const blocks = lists.map((l) => {
        const date = l.modifiedDate ? ` (modified ${l.modifiedDate.slice(0, 10)})` : "";
        const passages = l.passages.length > 0
          ? l.passages.map((p) => `- ${p.reference}`).join("\n")
          : "- (no passages)";
        return `**${l.title ?? "(untitled list)"}**${date}\n${passages}`;
      });
      return text(`Found ${lists.length} passage lists:\n\n${blocks.join("\n\n")}`);
    }
  );

  // ── 28. find_passage_resources ────────────────────────────────────────────
  server.tool(
    "find_passage_resources",
    "Find which resources in the user's Logos library cover a Bible passage — commentaries, study Bibles, cross-reference works, Bibles, harmonies — from the library catalog's coverage data. Returns each resource's title, author, series, kind, commentary purpose and resource ID; commentaries first, then the ones the user opens most. Use with open_resource to open the chosen books at the passage.",
    {
      passage: z.string().describe("Bible reference (e.g., 'John 5:14', 'Romans 8')"),
      kind: z.enum(["commentary", "study bible", "cross-references", "bible", "harmony"]).optional()
        .describe("Only resources of this kind (default: all kinds)"),
      purpose: z.enum(["exegetical", "expositional", "application", "devotional", "concise"]).optional()
        .describe("Only commentaries written for this purpose (default: any)"),
      limit: z.number().optional().describe("Max resources to return (default: 25; up to 1000 with format 'json')"),
      format: formatParam,
    },
    async ({ passage, kind, purpose, limit, format }) => {
      let resources: PassageResource[];
      try {
        resources = findPassageResources({ passage, kind, purpose, limit: resolveLimit(limit, 25, format) });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return err(msg.startsWith("Database not found") ? `Library catalog error: ${msg}` : msg);
      }
      if (format === "json") return json(resources);
      if (resources.length === 0) {
        const filters = [kind, purpose].filter(Boolean).join(", ");
        return text(filters
          ? `No ${filters} resources in the user's library cover ${passage}. Try removing the kind/purpose filter.`
          : `No resources in the user's library cover ${passage}.`);
      }
      const lines = resources.map((r) => {
        const name = r.abbreviatedTitle ? `**${r.abbreviatedTitle}** — ${r.title}` : `**${r.title}**`;
        const by = r.authors ? ` — ${r.authors}` : "";
        const series = r.series ? ` (${r.series})` : "";
        const details = [r.kind, r.purpose, r.era, r.communityRating !== null ? `rated ${r.communityRating}` : null]
          .filter(Boolean)
          .join(" · ");
        return `- ${name}${by}${series}\n  ${details} | ID: \`${r.resourceId}\``;
      });
      return text(`Found ${resources.length} resources covering ${passage}:\n\n${lines.join("\n\n")}\n\nOpen one at the passage with open_resource (resource_id, reference).`);
    }
  );

  // ── 29. get_resource_references ───────────────────────────────────────────
  server.tool(
    "get_resource_references",
    "List the reference (milestone) types a Logos resource is indexed by — e.g. bible, page, vnp, headword indexes — and its Bible coverage, from the library catalog. Returns text. Use to learn how a resource is organised before opening or reading it.",
    {
      resource_id: z.string().describe("Resource ID (e.g., 'LLS:NICOT24GOLDINGAY')"),
    },
    async ({ resource_id }) => {
      try {
        const info = getResourceReferenceInfo(resource_id);
        if (!info) return err(`Resource not found in the library catalog: ${resource_id}`);
        const sections: string[] = [
          `**${info.title}** (\`${info.resourceId}\`)\nType: ${typeLabel(info.type)}${info.licensed ? "" : " | not licensed (not owned)"}`,
        ];
        const refTypes = info.milestones.filter((m) => m.category === "Reference");
        const headwords = info.milestones.filter((m) => m.category === "Headword");
        if (refTypes.length > 0) {
          sections.push("## Reference Types\n" + refTypes.map((m) => {
            let desc = `- **${m.type}** (priority: ${m.priority})`;
            if (m.type.startsWith("bible")) desc += " — Bible verses";
            else if (m.type === "page") desc += " — page numbers";
            else if (m.type === "vnp") desc += " — volume/number/page";
            else if (m.type === "vp") desc += " — volume/page";
            else if (m.type === "dayofyear") desc += " — day of year";
            else if (m.type === "biblio") desc += " — bibliographic references";
            else if (m.type.startsWith("au+")) desc += " — author-work references";
            return desc;
          }).join("\n"));
        }
        if (headwords.length > 0) {
          sections.push("## Headword Indexes\n" + headwords.map((m) => `- **${m.type}** (priority: ${m.priority})`).join("\n"));
        }
        if (info.milestones.length === 0) sections.push("This resource has no indexed reference types.");
        if (info.referenceSupersets) {
          const coverage = info.referenceSupersets
            .split(/\s+/)
            .filter(Boolean)
            .map((r) => logosRawToHuman(r) ?? r);
          sections.push(`## Bible Coverage\n${coverage.join("; ")}`);
        }
        sections.push(refTypes.some((m) => m.type === "page")
          ? "open_resource opens this resource at a Bible reference (reference) or at a printed page (page, e.g. '85' or 'xiv'); read_resource_at and the passage tools take a Bible reference. This server has no verified link format for the other reference types."
          : "open_resource, read_resource_at and the passage tools take a Bible reference; open_resource also takes a page for resources indexed by page, which this one is not. This server has no verified link format for the other reference types.");
        return text(sections.join("\n\n"));
      } catch (e) {
        return err(`Library catalog error: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  );

  // ── 30. get_resource_text ─────────────────────────────────────────────────
  server.tool(
    "get_resource_text",
    "[EXPERIMENTAL] Read the visible text of a resource panel open in Logos. The panel is chosen through the Logos COM API: the active resource panel by default, or the one showing resource_id, or the one whose title contains tab_name; its text is read through Windows UI Automation, and the result says which resource was read and its page/Bible range before and after. If that panel's tab is hidden behind another in its pane it is brought forward (UI Automation, no keystrokes) unless activate is false. Windows only (on macOS use read_panel_text or read_resource_at). Captures only rendered text (~2000 characters per page) without structure; max_pages > 1 brings Logos to the foreground and scrolls with Page Down, and stops after the first page instead if Windows will not bring Logos forward. Typical flow: open_resource, then this tool.",
    {
      resource_id: z.string().optional().describe("Read the panel showing this resource: catalog ID (e.g. 'LLS:29.63.4', prefix optional) or panel resource ID (e.g. 'cpc-heb', from get_panel_locations)"),
      tab_name: z.string().optional().describe("Read the resource panel whose title contains this (case-insensitive). Default: the active resource panel"),
      max_pages: z.number().int().min(1).max(50).optional().describe("Pages to read (default: 1 = visible text only)"),
      activate: z.boolean().optional().describe("Bring the panel's tab forward if another tab hides it (default: true)"),
    },
    async ({ resource_id, tab_name, max_pages, activate }) => {
      if (process.platform !== "win32") {
        return err("get_resource_text is Windows-only. On macOS use read_panel_text or read_resource_at.");
      }
      if (!(await isLogosRunning())) return err("Logos is not running. Launch Logos first.");
      try {
        // Scrolling sends keystrokes, so it must not overlap another UI tool.
        const result = await withUiLock(() =>
          readResourcePanel({ resourceId: resource_id, tabName: tab_name, maxPages: max_pages, activate })
        );
        const ids = [result.before.resourceIds[0], result.before.panelResourceId].filter(Boolean).join(", ");
        const how = {
          resource_id: "matched resource_id",
          tab_name: "matched tab_name",
          active: "the active panel",
          only: "the only resource panel open",
        }[result.choice.how];
        const lines = [
          `**${result.before.title}**${ids ? ` (${ids})` : ""} — ${how}${result.choice.alsoMatched > 0 ? `; ${result.choice.alsoMatched} other panel(s) also matched` : ""}`,
          `Location: ${describeLocation(result.before)}` +
            (result.after && describeLocation(result.after) !== describeLocation(result.before) ? ` → after reading: ${describeLocation(result.after)}` : ""),
          `${result.charCount} chars, ${result.pageCount} page${result.pageCount === 1 ? "" : "s"}` +
            (result.activated ? "; its tab was brought forward to read it" : ""),
        ];
        if (result.scrollRefused === "NOT_FOREGROUND") {
          lines.push("Only the first page was read: Windows would not bring Logos to the front, so Page Down was not sent. Bring Logos to the front and try again for more pages.");
        }
        return text(`${lines.join("\n")}\n\n${result.text}`);
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // ── 31. normalize_reference ───────────────────────────────────────────────
  server.tool(
    "normalize_reference",
    "Validate and normalize a Bible reference (English or Spanish book names and common abbreviations) and return it in the forms the other tools and Logos use: canonical, Logos link form, Biblia form and Logos raw reference. Works offline. Returns text.",
    {
      reference: z.string().describe("Bible reference in any common form (e.g., '1 Cor 13:4-7', 'Jn 3:16', 'Song of Songs 2')"),
    },
    async ({ reference }) => {
      try {
        const parsed = parseReference(reference);
        const canonical = formatReference(parsed);
        const raw = logosMilestone(parsed);
        const bookNumber = logosBookNumber(parsed.book);
        const lines = [
          `**${canonical}**`,
          "",
          `- Canonical: \`${canonical}\``,
          `- Logos link form: \`${toLogosUrlRef(reference)}\``,
          `- Biblia form: \`${toBibliaRef(reference).replace(/\+/g, " ")}\``,
          raw ? `- Logos raw reference: \`${raw}\`` : null,
          `- Book: ${parsed.book}${bookNumber !== null ? ` (Logos book ${bookNumber})` : ""}, chapter ${parsed.chapter}` +
            (parsed.verse !== undefined ? `, verse ${parsed.verse}` : ""),
        ].filter((l): l is string => l !== null);
        return text(lines.join("\n"));
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // ── 32. get_panel_locations ───────────────────────────────────────────────
  server.tool(
    "get_panel_locations",
    "Report where each open Logos panel is: its kind and title, whether it is the active panel, and for a resource panel its resource IDs (the panel's own ID such as 'cpc-heb' and the catalog ID such as 'LLS:29.63.4'), its current page ('85', 'xiv'), Bible reference and bibliographic data. Use to cite the page or verse of what the user is reading, to find a panel's resource ID, or to get a page to pass to open_resource. Read-only: changes nothing on screen. Windows only (uses the Logos COM API); Logos must be running.",
    {
      kind: z.string().optional().describe("Only panels of this kind, e.g. 'Resource' or 'NotesTool' (case-insensitive)"),
      active_only: z.boolean().optional().describe("Only the active panel (default: false)"),
      format: formatParam,
    },
    async ({ kind, active_only, format }) => {
      if (process.platform !== "win32") return err(PANEL_LOCATIONS_WINDOWS_ONLY);
      if (!(await isLogosRunning())) return err("Logos is not running. Launch Logos first.");
      let panels: PanelLocation[];
      try {
        panels = await getPanelLocations({ kind, activeOnly: active_only });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
      if (format === "json") return json(panels);
      if (panels.length === 0) {
        return text(kind || active_only ? "No open panels matched those filters." : "Logos reports no open panels.");
      }
      const blocks = panels.map((p) => {
        const lines = [`- ${p.active ? "[active] " : ""}**${p.title || "(untitled)"}** (${p.kind})`];
        if (p.panelResourceId) {
          const ids = p.resourceIds.length > 0 ? p.resourceIds.map((id) => `\`${id}\``).join(", ") : "catalog ID not found";
          const title = p.resourceTitle && p.resourceTitle !== p.title ? ` — ${p.resourceTitle}` : "";
          lines.push(`  Resource: ${ids} (panel ID \`${p.panelResourceId}\`)${title}`);
        }
        const where = [
          p.page ? `page ${p.page} (\`${p.pageRef}\`)` : null,
          p.bible,
          p.headwords.length > 0 ? `headword ${p.headwords.map((h) => h.headword).join(", ")}` : null,
        ].filter(Boolean);
        if (where.length > 0) lines.push(`  At: ${where.join(" · ")}`);
        const others = p.references.filter((r) => r.saved !== p.pageRef && r.display !== p.bible);
        if (others.length > 0) lines.push(`  Other references: ${others.map((r) => `${r.display} (\`${r.saved}\`)`).join("; ")}`);
        if (p.error) lines.push(`  Could not read everything: ${p.error}`);
        return lines.join("\n");
      });
      return text(`${panels.length} open panel${panels.length === 1 ? "" : "s"}:\n\n${blocks.join("\n")}\n\nReopen a resource at a page with open_resource (resource_id, page).`);
    }
  );

  // ── 33. read_notes_panel ──────────────────────────────────────────────────
  server.tool(
    "read_notes_panel",
    "Read the entries the Logos Notes panel has rendered (about 100 around where it is scrolled): the text of each highlight, note and course answer with its resource, Bible reference and date, matched to Logos's notes database for its note ID and position. Logos stores only a highlight's position, never its text, so this is the way to get highlight text; every highlight text read is saved to a local cache that get_highlight_text answers from. Read-only: sends no input to Logos and changes nothing. Windows only; Logos must be running with the Notes panel open as the visible tab in its pane. Long highlights come through cut at about 900 characters (marked truncated).",
    {
      limit: z.number().optional().describe("Max entries to list (default: 50; up to 1000 with format 'json'). All rendered entries are cached either way"),
      format: formatParam,
    },
    async ({ limit, format }) => {
      if (process.platform !== "win32") return err(NOTES_PANEL_WINDOWS_ONLY);
      if (!(await isLogosRunning())) return err("Logos is not running. Launch Logos first.");
      let reading: NotesPanelReading;
      try {
        reading = await withUiLock(() => readNotesPanel());
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
      const shown = reading.entries.slice(0, resolveLimit(limit, 50, format));
      if (format === "json") return json({ ...reading, entries: shown });
      if (reading.entries.length === 0) return text("The Notes panel is open but shows no entries.");
      const matched = reading.entries.filter((e) => e.noteId !== null).length;
      const header =
        `${reading.entries.length} entries rendered${reading.total !== null ? ` of ${reading.total} in the panel` : ""}; ` +
        `${matched} matched to the database; ${reading.cached} highlight text${reading.cached === 1 ? "" : "s"} newly cached (${reading.cacheSize} in the cache).`;
      return text(`${header}\n\n${shown.map(formatPanelEntry).join("\n\n")}${reading.entries.length > shown.length ? `\n\n+${reading.entries.length - shown.length} more (raise limit to see them)` : ""}`);
    }
  );

  // ── 34. get_highlight_text ────────────────────────────────────────────────
  server.tool(
    "get_highlight_text",
    "Get the text of the user's Logos highlights from the local cache that read_notes_panel and refresh_notes_panel_cache fill (Logos itself stores only a highlight's position). Filter by resource, passage, words in the text, or note IDs. Also reports how many matching highlights are not cached yet. Works offline from the cache; reads Logos's notes database read-only.",
    {
      resource_id: z.string().optional().describe("Only highlights in this resource (catalog ID, e.g. 'LLS:29.63.4'; the 'LLS:' prefix is optional)"),
      passage: z.string().optional().describe("Only highlights anchored within this book, chapter or verse range, e.g. 'Hebrews 1'"),
      query: z.string().optional().describe("Only highlights whose text contains this (case-insensitive)"),
      note_ids: z.array(z.number().int()).optional().describe("Only these note IDs"),
      limit: z.number().optional().describe("Max highlights to return (default: 50; up to 1000 with format 'json')"),
      format: formatParam,
    },
    async ({ resource_id, passage, query, note_ids, limit, format }) => {
      let index: ReturnType<typeof getHighlightIndex>;
      try {
        index = getHighlightIndex({ resourceId: resource_id, passage });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
      const wantedIds = note_ids && note_ids.length > 0 ? new Set(note_ids) : null;
      const scoped = wantedIds ? index.filter((h) => wantedIds.has(h.noteId)) : index;
      const cache = loadHighlightCache();
      const needle = query?.trim().toLowerCase();
      const withText = scoped
        .map((h) => ({ ...h, cached: cache.highlights[String(h.noteId)] ?? null }))
        .filter((h) => h.cached !== null);
      const notCached = scoped.length - withText.length;
      const matching = needle ? withText.filter((h) => h.cached!.text.toLowerCase().includes(needle)) : withText;
      const titles = getResourceTitles([...new Set(matching.map((h) => h.resourceId))]);
      const results = matching.slice(0, resolveLimit(limit, 50, format)).map((h) => ({
        noteId: h.noteId,
        resourceId: h.resourceId,
        resourceTitle: titles.get(h.resourceId) ?? null,
        offset: h.offset,
        reference: h.reference ?? h.cached!.reference,
        modifiedDate: h.modifiedDate,
        text: h.cached!.text,
        truncated: h.cached!.truncated,
        uncertain: h.cached!.uncertain,
        harvestedAt: h.cached!.harvestedAt,
      }));
      const fill = notCached > 0
        ? needle
          ? `${notCached} highlight${notCached === 1 ? " is" : "s are"} not cached yet, so ${notCached === 1 ? "its" : "their"} text could not be searched: scroll`
          : `${notCached} matching highlight${notCached === 1 ? " is" : "s are"} not cached yet: scroll the Logos Notes panel to them and call read_notes_panel, or run refresh_notes_panel_cache.`
        : null;
      if (format === "json") return json({ highlights: results, matched: matching.length, notCached });
      if (results.length === 0) {
        return text([needle && withText.length > 0 ? `No cached highlight text contains "${query}".` : "No cached highlight text matches.", fill].filter(Boolean).join(" "));
      }
      const blocks = results.map((h) => {
        const where = [h.resourceTitle ?? h.resourceId, h.reference, h.modifiedDate?.slice(0, 10)].filter(Boolean).join(" · ");
        const flags = [
          h.truncated ? "cut short by the Notes panel; the full text is in Logos" : null,
          h.uncertain ? "matched by position; check it in Logos" : null,
        ].filter(Boolean);
        return `- ${h.text.replace(/\n/g, "\n  ")}\n  (${where}; note ${h.noteId}${h.offset !== null ? `, offset ${h.offset}` : ""}${flags.length > 0 ? `; ${flags.join("; ")}` : ""})`;
      });
      const more = matching.length > results.length ? `\n\n+${matching.length - results.length} more (raise limit to see them)` : "";
      return text(`${matching.length} highlight${matching.length === 1 ? "" : "s"} with cached text:\n\n${blocks.join("\n\n")}${more}${fill ? `\n\n${fill}` : ""}`);
    }
  );

  // ── 35. refresh_notes_panel_cache ─────────────────────────────────────────
  server.tool(
    "refresh_notes_panel_cache",
    "Fill the highlight-text cache by scrolling the Logos Notes panel from where it is, reading it after each step. This MOVES THE USER'S MOUSE CURSOR: it sends real mouse-wheel input over the Notes list (Logos only scrolls that list for real input) and puts the cursor back after each step. Logos must be visible on screen with the Notes panel as the visible tab in its pane and nothing covering it, and the user should not use the mouse while it runs. Only call it when the user has asked for it; pass confirm: true. Windows only. For a single read with no input, use read_notes_panel.",
    {
      confirm: z.literal(true).describe("Must be true: confirms the user agreed to have the cursor moved"),
      max_entries: z.number().int().min(1).max(5000).optional().describe("Stop after this many entries (default: 500)"),
      direction: z.enum(["down", "up"]).optional().describe("Scroll toward older entries ('down', default) or newer ones ('up', e.g. when the panel is scrolled to the bottom)"),
      x: z.number().int().optional().describe("Screen x (physical pixels) of a point inside the Notes list, if the automatic point misses it"),
      y: z.number().int().optional().describe("Screen y (physical pixels) of that point"),
      format: formatParam,
    },
    async ({ max_entries, direction, x, y, format }) => {
      if (process.platform !== "win32") return err(NOTES_PANEL_WINDOWS_ONLY);
      if (!(await isLogosRunning())) return err("Logos is not running. Launch Logos first.");
      if ((x === undefined) !== (y === undefined)) return err("Give both x and y, or neither.");
      let reading: Awaited<ReturnType<typeof refreshNotesPanelCache>>;
      try {
        reading = await withUiLock(() => refreshNotesPanelCache({ maxEntries: max_entries, direction, x, y }));
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
      const matched = reading.entries.filter((e) => e.noteId !== null).length;
      const summary = {
        steps: reading.steps,
        entriesRead: reading.collected,
        panelTotal: reading.total,
        matched,
        newlyCached: reading.cached,
        cacheSize: reading.cacheSize,
      };
      if (format === "json") return json(summary);
      return text(
        `Scrolled ${reading.steps} step${reading.steps === 1 ? "" : "s"} and read ${reading.collected} entries` +
          `${reading.total !== null ? ` (the panel lists ${reading.total})` : ""}; ${matched} matched to the database; ` +
          `${reading.cached} highlight text${reading.cached === 1 ? "" : "s"} newly cached (${reading.cacheSize} in the cache). ` +
          `Ask get_highlight_text for them.`
      );
    }
  );

  // ── 36. get_highlight_page ────────────────────────────────────────────────
  server.tool(
    "get_highlight_page",
    "Find the printed page (and Bible range) of highlights or notes: opens each in Logos at its exact text position and reads the page Logos reports. This MOVES (or opens) a resource panel in Logos for each one. Give note IDs (from get_highlight_text, read_notes_panel or get_user_notes) or a resource ID with an offset. Resources without page numbers in Logos are skipped. Windows only (Logos COM API); Logos must be running.",
    {
      note_ids: z.array(z.number().int()).max(50).optional().describe("Note IDs of highlights or notes (up to 50)"),
      resource_id: z.string().optional().describe("Catalog resource ID, with offset, instead of note IDs"),
      offset: z.number().int().min(0).optional().describe("Character offset in that resource"),
      format: formatParam,
    },
    async ({ note_ids, resource_id, offset, format }) => {
      if (process.platform !== "win32") return err("get_highlight_page needs the Logos COM API, which is only available on Windows.");
      if (!(await isLogosRunning())) return err("Logos is not running. Launch Logos first.");
      let targets: Array<{ noteId: number | null; resourceId: string; offset: number }>;
      if (note_ids && note_ids.length > 0) {
        const rows = new Map(getPanelRows().map((r) => [r.noteId, r]));
        const missing = note_ids.filter((id) => !rows.get(id) || rows.get(id)!.offset === null);
        if (missing.length > 0) return err(`No live highlight or note with a text position for note ID${missing.length === 1 ? "" : "s"} ${missing.join(", ")}.`);
        targets = note_ids.map((id) => ({ noteId: id, resourceId: rows.get(id)!.resourceId, offset: rows.get(id)!.offset! }));
      } else if (resource_id && offset !== undefined) {
        targets = [{ noteId: null, resourceId: resource_id, offset }];
      } else {
        return err("Give note_ids, or resource_id with offset.");
      }
      let found: Awaited<ReturnType<typeof getHighlightPages>>;
      try {
        found = await withUiLock(() => getHighlightPages(targets));
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
      if (format === "json") return json(found);
      const lines = found.results.map((r) => {
        const who = r.noteId !== null ? `note ${r.noteId}` : `${r.resourceId} @ ${r.offset}`;
        if (r.error || !r.page) {
          return `- ${who}: no page read${r.error ? ` (${r.error})` : ""}${r.bible ? `; Bible range ${r.bible}` : ""}`;
        }
        return `- ${who}: page ${r.page} (\`${r.pageRef}\`)${r.bible ? ` · ${r.bible}` : ""}${r.moved ? "" : " (the panel was already there)"}`;
      });
      const skipped = found.skipped.map((s) => `- ${s.noteId !== null ? `note ${s.noteId}` : s.resourceId}: skipped, ${s.reason}`);
      return text([...lines, ...skipped].join("\n") || "Nothing to look up.");
    }
  );

  // ── Prompts ───────────────────────────────────────────────────────────────
  // Guided study workflows as MCP prompts, so any prompt-capable client can
  // run them.
  server.registerPrompt("socratic-study", {
    description: "Guided Socratic Bible study of a passage: observation, interpretation, correlation, application",
    argsSchema: { passage: z.string().describe("The passage to study (e.g., 'Romans 8:28-30')") },
  }, ({ passage }) => promptMessage(
    `Guide me through a Socratic study of ${passage}. ` +
    `Use the Logos tools to ground the discussion: retrieve the text with get_bible_text, ` +
    `pull cross-references with get_cross_references, and check my own notes and highlights ` +
    `on this passage with get_user_notes and get_user_highlights (passage filter).\n\n` +
    `Lead with questions rather than lectures, one layer at a time:\n` +
    `1. Observation — what does the text say? (words, structure, repetition, context)\n` +
    `2. Interpretation — what does the text mean? (authorial intent, original audience)\n` +
    `3. Correlation — how does this relate to the rest of Scripture? (use cross-references)\n` +
    `4. Application — what does this mean for us today?\n\n` +
    `Stay tradition-neutral: where Christians disagree, present the major views fairly. ` +
    `Ask one question at a time and wait for my answer before moving on.`
  ));

  server.registerPrompt("word-study", {
    description: "Structured word study using Logos tools: usage survey, semantic range, key passages",
    argsSchema: { word: z.string().describe("The word to study (e.g., 'ἀγάπη', 'חֶסֶד', 'justification')") },
  }, ({ word }) => promptMessage(
    `Help me do a word study on "${word}". ` +
    `Open Bible Word Study in Logos with open_word_study (pass a Greek or Hebrew lemma in its own script ` +
    `for an original-language study), survey usage with search_bible, and read key passages with ` +
    `get_bible_text (compare translations with the bibles parameter where renderings differ).\n\n` +
    `Cover: (1) the original-language term(s) behind the word and their semantic range, ` +
    `(2) representative passages across different authors and genres, ` +
    `(3) how context shifts the meaning, and (4) common word-study fallacies to avoid ` +
    `(root fallacy, illegitimate totality transfer). Summarize with the passages that best ` +
    `illustrate each distinct sense, and say which lexicon or tool each claim rests on.`
  ));

  server.registerPrompt("passage-overview", {
    description: "Quick orientation to a passage: text, context, cross-references, and your own study data",
    argsSchema: { passage: z.string().describe("The passage to survey (e.g., 'Psalm 23')") },
  }, ({ passage }) => promptMessage(
    `Give me an overview of ${passage}. ` +
    `Retrieve the text with get_bible_text and the surrounding context with get_passage_context. ` +
    `List the strongest cross-references via get_cross_references. ` +
    `Check whether I have notes or highlights on it with get_user_notes and get_user_highlights, ` +
    `and list the commentaries and study Bibles I own that cover it with find_passage_resources.\n\n` +
    `Structure the overview as: literary context, structure of the passage, key observations, ` +
    `main interpretive questions, and suggested next steps for deeper study in Logos.`
  ));

  // ── Resources ─────────────────────────────────────────────────────────────
  // Notebooks as browsable MCP resources, so a client can pull a whole
  // notebook into context instead of paging through get_user_notes.
  server.registerResource(
    "notebooks",
    new ResourceTemplate("logos://notebooks/{notebookId}", {
      list: async () => {
        try {
          return {
            resources: listNotebooks().map((nb) => ({
              uri: `logos://notebooks/${encodeURIComponent(nb.externalId)}`,
              name: nb.title,
              description: `${nb.noteCount} note${nb.noteCount === 1 ? "" : "s"}`,
              mimeType: "text/markdown",
            })),
          };
        } catch {
          // No notes database on this machine: an empty list, not a failure.
          return { resources: [] };
        }
      },
    }),
    {
      title: "Logos Notebooks",
      description: "The user's Logos notebooks; each resource holds every note in the notebook as markdown",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      // A read on a machine without Logos data (or with a stale URI) returns
      // readable guidance instead of a JSON-RPC internal error.
      try {
        const notebookId = decodeURIComponent(String(variables.notebookId));
        const notes = getUserNotes({ notebookExternalId: notebookId, limit: 500 });
        const title = listNotebooks().find((nb) => nb.externalId === notebookId)?.title ?? notebookId;
        const body = notes.length === 0
          ? "_No notes in this notebook._"
          : notes.map((n) => {
              const anchor = n.anchorReference ? ` — ${n.anchorReference}` : "";
              return `## Note${anchor} (${n.modifiedDate ?? n.createdDate})\n\n${n.content}`;
            }).join("\n\n");
        return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: `# ${title}\n\n${body}` }] };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        // Log the failure only, never note content.
        console.error(JSON.stringify({ level: "error", resource: "notebooks", message }));
        return {
          contents: [{
            uri: uri.href,
            mimeType: "text/markdown",
            text: `# Notebook unavailable\n\nCould not read this notebook: ${message}\n\n` +
              "Check that Logos is installed on this machine, and set LOGOS_DATA_DIR if its data lives in a non-default location. Run diagnose to check the paths.",
          }],
        };
      }
    }
  );

  // ── Start server ─────────────────────────────────────────────────────────
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
