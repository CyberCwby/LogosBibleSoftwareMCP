import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { join } from "path";
import { writeFileSync } from "fs";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { makeFixtureDirs, createDb, useFixtureDirs, cleanupFixtureDirs, type FixtureDirs } from "./helpers/fixtures.js";
import { NOTES_SCHEMA_LOGOS54, CATALOG_SCHEMA } from "./helpers/schemas.js";
import { startServer, callTool } from "./helpers/server.js";

type Reader = typeof import("../src/services/sqlite-reader.js");
type Panel = typeof import("../src/services/notes-panel.js");

const tr = (rid: string, offset: number, length: number) =>
  `[{"textRange":{"resourceId":"${rid}","offset":${offset},"length":${length}}}]`;

// Two highlights with the same ModifiedDate (the panel puts the newer NoteId
// first), a note with a link, a course answer, a deleted highlight, and a
// note without a text anchor.
const ROWS = `
  INSERT INTO NoteStyles (NoteStyleId, Name) VALUES (1, 'none'), (2, 'custom:YellowHighlighter');
  INSERT INTO Notes (NoteId, ExternalId, CreatedDate, ModifiedDate, Kind, ContentRichText, NoteStyleId, AnchorsJson, TagsJson, NotebookExternalId, IsDeleted) VALUES
    (10, 'h10', '2026-11-20T00:00:00Z', '2026-11-20T00:00:00Z', 1, NULL, 2, '${tr("LLS:QSTHSTRCLXPLRTN", 5000, 42)}', NULL, '', 0),
    (11, 'h11', '2026-11-20T00:00:00Z', '2026-11-20T00:00:00Z', 1, NULL, 2, '${tr("LLS:QSTHSTRCLXPLRTN", 9000, 61)}', NULL, '', 0),
    (12, 'n12', '2026-11-21T00:00:00Z', '2026-11-21T00:00:00Z', 0, '<Paragraph><UriLink Uri="logosres:wstmnstrdcxpndd;ref=Page.p_148;off=3452"><Run Text="history of salvation"/></UriLink></Paragraph>', 1, '${tr("LLS:QSTHSTRCLXPLRTN", 7000, 16)}', '[]', '', 0),
    (13, 'a13', '2026-11-19T00:00:00Z', '2026-11-19T00:00:00Z', 3, '<Paragraph><Run Text="Peace of Rome" /></Paragraph>', 1, '${tr("LLS:EXPLRCHHST", 22080, 1)}', '[]', '', 0),
    (14, 'h14', '2026-11-22T00:00:00Z', '2026-11-22T00:00:00Z', 1, NULL, 2, '${tr("LLS:QSTHSTRCLXPLRTN", 100, 10)}', NULL, '', 1),
    (15, 'n15', '2026-11-18T00:00:00Z', '2026-11-18T00:00:00Z', 0, '<Paragraph><Run Text="Unanchored"/></Paragraph>', 1, '[]', '[]', '', 0);
  INSERT INTO NoteAnchorFacetReferences (NoteId, AnchorIndex, DataTypeId, BibleBook, SortKey, Reference) VALUES
    (11, 0, 1, 1, x'00', 'bible.1.2.7');
`;

const CATALOG_ROWS = `
  INSERT INTO Records (ResourceId, Type, Title, AbbreviatedTitle) VALUES
    ('LLS:QSTHSTRCLXPLRTN', 'text.monograph', 'In Quest of the Historical Adam: A Biblical and Scientific Exploration', ''),
    ('LLS:EXPLRCHHST', 'text.monograph', 'Exploring Church History', '');
`;

function makeDirs(): FixtureDirs {
  const dirs = makeFixtureDirs();
  createDb(join(dirs.dataDir, "NotesToolManager", "notestool.db"), NOTES_SCHEMA_LOGOS54 + ROWS);
  createDb(join(dirs.catalogDir, "LibraryCatalog", "catalog.db"), CATALOG_SCHEMA + CATALOG_ROWS);
  return dirs;
}

describe("notes database readers for the Notes panel", () => {
  let dirs: FixtureDirs;
  let reader: Reader;
  let panel: Panel;

  beforeAll(async () => {
    dirs = makeDirs();
    useFixtureDirs(dirs);
    reader = await import("../src/services/sqlite-reader.js");
    panel = await import("../src/services/notes-panel.js");
  });
  afterAll(() => cleanupFixtureDirs(dirs));

  it("getUserNotes adds kind, Markdown with links, and the text anchor, keeping content as before", () => {
    const note = reader.getUserNotes().find((n) => n.noteId === 12)!;
    expect(note.kind).toBe("note");
    expect(note.content).toBe("history of salvation");
    expect(note.contentMarkdown).toBe("[history of salvation](logosres:wstmnstrdcxpndd;ref=Page.p_148;off=3452)");
    expect(note.anchorResourceId).toBe("LLS:QSTHSTRCLXPLRTN");
    expect(note.anchorOffset).toBe(7000);
    expect(reader.getUserNotes().find((n) => n.noteId === 15)?.anchorOffset).toBeNull();
  });

  it("getUserNotes returns course answers by default and filters by kind", () => {
    expect(reader.getUserNotes().map((n) => n.noteId).sort()).toEqual([12, 13, 15]);
    expect(reader.getUserNotes({ kinds: ["answer"] }).map((n) => [n.noteId, n.kind])).toEqual([[13, "answer"]]);
    expect(reader.getUserNotes({ kinds: ["note"] }).map((n) => n.noteId).sort()).toEqual([12, 15]);
  });

  it("getPanelRows lists live anchored rows newest first, ties by newest NoteId", () => {
    expect(reader.getPanelRows().map((r) => [r.noteId, r.kind])).toEqual([
      [12, "note"], [11, "highlight"], [10, "highlight"], [13, "answer"],
    ]);
  });

  it("getHighlightIndex filters by resource (prefix and case free) and passage", () => {
    expect(reader.getHighlightIndex({ resourceId: "qsthstrclxplrtn" }).map((h) => h.noteId)).toEqual([11, 10]);
    expect(reader.getHighlightIndex({ passage: "Genesis 2" }).map((h) => h.noteId)).toEqual([11]);
    expect(reader.getHighlightIndex({ resourceId: "LLS:EXPLRCHHST" })).toEqual([]);
  });

  it("joinAndCache matches a window through the generated abbreviation and caches only highlights", () => {
    const cachePath = join(dirs.root, "cache.json");
    const now = new Date("2026-12-05T00:00:00Z");
    const entries = [
      { reference: null, resourceAbbr: "QHA:BSE", text: "history of salvation", dateText: "2 wk. ago", truncated: false },
      { reference: "Genesis 2:7", resourceAbbr: "QHA:BSE", text: "y".repeat(60), dateText: "2 wk. ago", truncated: false },
      { reference: null, resourceAbbr: "QHA:BSE", text: "x".repeat(40), dateText: "2 wk. ago", truncated: false },
      { reference: null, resourceAbbr: "Exploring Church History", text: "Peace of Rome", dateText: "2 wk. ago", truncated: false },
    ];
    const reading = panel.joinAndCache(entries, 4, { window: true, cachePath, now });
    expect(reading.entries.map((e) => [e.noteId, e.kind])).toEqual([[12, "note"], [11, "highlight"], [10, "highlight"], [13, "answer"]]);
    expect(reading.entries[1].resourceTitle).toBe("In Quest of the Historical Adam: A Biblical and Scientific Exploration");
    expect(reading.cached).toBe(2);
    expect(Object.keys(panel.loadHighlightCache(cachePath).highlights).sort()).toEqual(["10", "11"]);
  });
});

describe("get_highlight_text through the server", () => {
  let dirs: FixtureDirs;
  let client: Client;

  beforeAll(async () => {
    dirs = makeDirs();
    const cachePath = join(dirs.root, "highlight-cache.json");
    writeFileSync(cachePath, JSON.stringify({
      version: 1,
      highlights: {
        "11": { noteId: 11, text: "The LORD God formed the man of dust.", truncated: false, uncertain: false, resourceId: "LLS:QSTHSTRCLXPLRTN", offset: 9000, reference: "Genesis 2:7", harvestedAt: "2026-12-05T00:00:00Z" },
        "14": { noteId: 14, text: "Deleted since.", truncated: false, uncertain: false, resourceId: "LLS:QSTHSTRCLXPLRTN", offset: 100, reference: null, harvestedAt: "2026-12-05T00:00:00Z" },
      },
    }));
    client = await startServer(dirs, { LOGOS_MCP_HIGHLIGHT_CACHE: cachePath });
  }, 30_000);
  afterAll(async () => {
    await client.close();
    cleanupFixtureDirs(dirs);
  });

  it("answers from the cache, says what is not cached, and drops deleted highlights", async () => {
    const { text, isError } = await callTool(client, "get_highlight_text", { resource_id: "LLS:QSTHSTRCLXPLRTN" });
    expect(isError).toBe(false);
    expect(text).toContain("The LORD God formed the man of dust.");
    expect(text).toContain("In Quest of the Historical Adam");
    expect(text).toContain("1 matching highlight is not cached yet");
    expect(text).not.toContain("Deleted since.");
  });

  it("with a query, says uncached highlights could not be searched rather than that they match", async () => {
    const { text } = await callTool(client, "get_highlight_text", { resource_id: "LLS:QSTHSTRCLXPLRTN", query: "dust" });
    expect(text).toContain("1 highlight is not cached yet, so its text could not be searched");
    expect(text).not.toContain("matching highlight is not cached");
  });

  it("filters by query and returns JSON", async () => {
    const { text } = await callTool(client, "get_highlight_text", { query: "dust", format: "json" });
    const data = JSON.parse(text);
    expect(data.highlights.map((h: { noteId: number }) => h.noteId)).toEqual([11]);
    expect(data.notCached).toBe(1);
  });
});
