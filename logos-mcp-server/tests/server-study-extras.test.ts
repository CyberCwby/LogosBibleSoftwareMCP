import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { join } from "path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { makeFixtureDirs, createDb, cleanupFixtureDirs, type FixtureDirs } from "./helpers/fixtures.js";
import { NOTES_SCHEMA_LOGOS54, CATALOG_SCHEMA } from "./helpers/schemas.js";
import { startServer, callTool } from "./helpers/server.js";

// Prompts, notebook resources, normalize_reference, get_resource_references
// and highlight grouping, through the real server over stdio.

const NOTES_ROWS = `
  INSERT INTO Notebooks (ExternalId, Title) VALUES ('nb-1', 'Romans Study'), ('nb-2', 'Empty Notebook');
  INSERT INTO NoteStyles (NoteStyleId, Name) VALUES (1, 'none'), (2, 'custom:YellowHighlighter'), (3, 'custom:Underline');
  INSERT INTO ResourceIds (ResourceIdId, ResourceId) VALUES (1, 'LLS:NIVAC66RO'), (2, 'LLS:LEB');
  INSERT INTO Notes (NoteId, ExternalId, CreatedDate, ModifiedDate, Kind, ContentRichText, NoteStyleId, AnchorsJson, AnchorResourceIdId, TagsJson, NotebookExternalId) VALUES
    (1, 'n1', '2024-01-02T00:00:00Z', '2024-01-02T00:00:00Z', 0, '<Paragraph><Run Text="Called according to his purpose"/></Paragraph>', 1, '[]', NULL, '[]', 'nb-1'),
    (2, 'n2', '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z', 0, '<Paragraph><Run Text="Loose note"/></Paragraph>', 1, '[]', NULL, '[]', ''),
    (3, 'h1', '2023-05-24T01:15:39Z', '2023-05-24T01:15:39Z', 1, NULL, 2, '[]', 1, NULL, ''),
    (4, 'h2', '2023-06-01T00:00:00Z', '2023-06-01T00:00:00Z', 1, NULL, 2, '[]', 2, NULL, ''),
    (5, 'h3', '2023-07-01T00:00:00Z', '2023-07-01T00:00:00Z', 1, NULL, 3, '[]', 2, NULL, '');
  INSERT INTO NoteAnchorFacetReferences (NoteId, AnchorIndex, DataTypeId, BibleBook, SortKey, Reference) VALUES
    (1, 0, 1, 66, x'00', 'bible.66.8.28'),
    (3, 0, 1, 66, x'00', 'bible.66.1.8-66.1.15'),
    (4, 0, 1, 64, x'00', 'bible.64.3.16'),
    (5, 0, 1, 64, x'00', 'bible.64.3.17');
`;

// The fixture catalog schema omits MilestoneIndexes; real catalogs have it.
const CATALOG_ROWS = `
  ALTER TABLE Records ADD COLUMN MilestoneIndexes text;
  INSERT INTO Records (ResourceId, Type, Title, MilestoneIndexes, ReferenceSupersets) VALUES
    ('LLS:NICOT24GOLDINGAY', 'text.monograph.commentary.bible', 'The Book of Jeremiah',
     'Reference;bible;1000' || char(9) || 'Reference;page;900' || char(9) || 'Headword;en;100', 'bible.24.1.1-24.52.34'),
    ('LLS:PLAIN', 'text.monograph', 'A Plain Book', '', '');
`;

describe("study extras with notes and catalog present", () => {
  let dirs: FixtureDirs;
  let client: Client;

  beforeAll(async () => {
    dirs = makeFixtureDirs();
    createDb(join(dirs.dataDir, "NotesToolManager", "notestool.db"), NOTES_SCHEMA_LOGOS54 + NOTES_ROWS);
    createDb(join(dirs.catalogDir, "LibraryCatalog", "catalog.db"), CATALOG_SCHEMA + CATALOG_ROWS);
    client = await startServer(dirs, { LOGOS_MODE: "desktop" });
  }, 30_000);
  afterAll(async () => {
    await client.close();
    cleanupFixtureDirs(dirs);
  });

  it("registers the study prompts", async () => {
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(["passage-overview", "socratic-study", "word-study"]);
    const prompt = await client.getPrompt({ name: "passage-overview", arguments: { passage: "Psalm 23" } });
    const content = prompt.messages[0].content as { type: string; text: string };
    expect(content.text).toContain("overview of Psalm 23");
    expect(content.text).toContain("find_passage_resources");
  });

  it("lists notebooks as resources with note counts", async () => {
    const { resources } = await client.listResources();
    expect(resources).toEqual([
      expect.objectContaining({ uri: "logos://notebooks/nb-2", name: "Empty Notebook", description: "0 notes" }),
      expect.objectContaining({ uri: "logos://notebooks/nb-1", name: "Romans Study", description: "1 note" }),
    ]);
  });

  it("reads a notebook as markdown with its anchors", async () => {
    const { contents } = await client.readResource({ uri: "logos://notebooks/nb-1" });
    const body = (contents[0] as { text: string }).text;
    expect(body).toContain("# Romans Study");
    expect(body).toContain("## Note — Romans 8:28 (2024-01-02T00:00:00Z)");
    expect(body).toContain("Called according to his purpose");
    expect(body).not.toContain("Loose note");
  });

  it("reads an empty notebook", async () => {
    const { contents } = await client.readResource({ uri: "logos://notebooks/nb-2" });
    expect((contents[0] as { text: string }).text).toContain("_No notes in this notebook._");
  });

  it("normalizes a reference into every form", async () => {
    const { text, isError } = await callTool(client, "normalize_reference", { reference: "1 Cor 13:4-7" });
    expect(isError).toBe(false);
    expect(text).toContain("**1 Corinthians 13:4-7**");
    expect(text).toContain("- Logos link form: `1Co13.4-13.7`");
    expect(text).toContain("- Biblia form: `1 Corinthians 13:4-7`");
    // Logos numbers the New Testament from 61: 1 Corinthians is 67.
    expect(text).toContain("- Logos raw reference: `bible.67.13.4-67.13.7`");
  });

  it("maps Catholic chapters to Logos's own books in the raw reference", async () => {
    const { text } = await callTool(client, "normalize_reference", { reference: "Daniel 13:2" });
    expect(text).toContain("- Logos raw reference: `bible.48.1.2`");
  });

  it("reports an unparseable reference as an error", async () => {
    const result = await callTool(client, "normalize_reference", { reference: "Sermon on the Mount" });
    expect(result.isError).toBe(true);
  });

  it("lists a resource's reference types and coverage", async () => {
    const { text, isError } = await callTool(client, "get_resource_references", { resource_id: "LLS:NICOT24GOLDINGAY" });
    expect(isError).toBe(false);
    expect(text).toContain("**The Book of Jeremiah** (`LLS:NICOT24GOLDINGAY`)");
    expect(text).toContain("- **bible** (priority: 1000) — Bible verses");
    expect(text).toContain("- **page** (priority: 900) — page numbers");
    expect(text).toContain("## Headword Indexes\n- **en** (priority: 100)");
    expect(text).toContain("## Bible Coverage\nJeremiah 1:1-52:34");
  });

  it("says when a resource has no reference types", async () => {
    const { text } = await callTool(client, "get_resource_references", { resource_id: "LLS:PLAIN" });
    expect(text).toContain("This resource has no indexed reference types.");
  });

  it("reports an unknown resource as an error", async () => {
    const result = await callTool(client, "get_resource_references", { resource_id: "LLS:NOPE" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Resource not found");
  });

  it("groups highlights by style, keeping the other filters", async () => {
    const { text } = await callTool(client, "get_user_highlights", { group_by: "style" });
    expect(text).toContain("3 highlights across 2 styles:");
    expect(text).toContain("- **custom:YellowHighlighter**: 2 (last: 2023-06-01)\n- **custom:Underline**: 1 (last: 2023-07-01)");
    const filtered = await callTool(client, "get_user_highlights", { group_by: "resource", passage: "John 3" });
    expect(filtered.text).toContain("2 highlights across 1 resources:\n\n- **LLS:LEB**: 2");
  });
});

describe("notebook resources without Logos data", () => {
  let dirs: FixtureDirs;
  let client: Client;

  beforeAll(async () => {
    dirs = makeFixtureDirs();
    client = await startServer(dirs, { LOGOS_MODE: "desktop" });
  }, 30_000);
  afterAll(async () => {
    await client.close();
    cleanupFixtureDirs(dirs);
  });

  it("lists no notebooks", async () => {
    const { resources } = await client.listResources();
    expect(resources).toEqual([]);
  });

  it("returns readable guidance when a notebook cannot be read", async () => {
    const { contents } = await client.readResource({ uri: "logos://notebooks/nb-1" });
    const body = (contents[0] as { text: string }).text;
    expect(body).toContain("# Notebook unavailable");
    expect(body).toContain("LOGOS_DATA_DIR");
  });
});
