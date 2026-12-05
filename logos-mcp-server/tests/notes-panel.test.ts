import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  parsePanelTokens,
  panelResultCount,
  stripTrailingIconLabel,
  generatedAbbreviation,
  buildAbbreviationMap,
  matchCost,
  alignEntries,
  pairGaps,
  joinEntries,
  guessByLengths,
  dateTextAge,
  rowsInDateSpan,
  loadHighlightCache,
  saveHighlightCache,
  mergeIntoCache,
  collectNewEntries,
  orderedCollector,
  psScrollNotesPanelSource,
  planPageLookups,
  embedJson,
  psScrollNotesPanelSource,
  psHighlightPagesSource,
  type PanelToken,
  type PanelEntry,
  type JoinedEntry,
} from "../src/services/notes-panel.js";
import type { PanelRow } from "../src/services/sqlite-reader.js";

const s = (n: string): PanelToken => ({ c: "s", n });
const l = (n: string): PanelToken => ({ c: "l", n });
const p: PanelToken = { c: "p", n: "" };

// Shaped like the live panel: header (the "All" filter is a button, so only
// its text node is read), then per entry the reference link and its text
// node, the resource link and its text node, body runs, the date.
const TOKENS: PanelToken[] = [
  s("All"), s("(2,830 results)"), s("by Date Modified"),
  l("Hebrews 1:2b–c"), s("Hebrews 1:2b–c"), l("NICNT Heb Cockerill"), s("NICNT Heb Cockerill"),
  s("This beginning is rhetorically effective."), s("2 wk. ago"),
  l("QHA:BSE"), s("QHA:BSE"), s(" "),
  p, s("Etymology (determining the meaning)"), p, s("•qal wa-homer, a rabbinical method"), s("3 days ago"),
  l("CIHS:RPTGR"), s("CIHS:RPTGR"), s("“The inner sanctuary … greatest book in Scripture.”A"), s("6 yr. ago"),
  l("ZECNT Heb"), s("ZECNT Heb"), s("A long highlight that the panel cut off…"), s("Jan 5, 2024"),
];

describe("parsePanelTokens", () => {
  const entries = parsePanelTokens(TOKENS);

  it("finds every entry with its reference, resource and date", () => {
    expect(entries.map((e) => [e.reference, e.resourceAbbr, e.dateText])).toEqual([
      ["Hebrews 1:2b–c", "NICNT Heb Cockerill", "2 wk. ago"],
      [null, "QHA:BSE", "3 days ago"],
      [null, "CIHS:RPTGR", "6 yr. ago"],
      [null, "ZECNT Heb", "Jan 5, 2024"],
    ]);
  });

  it("turns paragraph nodes inside the body into line breaks", () => {
    expect(entries[1].text).toBe("Etymology (determining the meaning)\n•qal wa-homer, a rabbinical method");
  });

  it("drops the stray trailing 'A' and marks cut-short text", () => {
    expect(entries[2].text).toBe("“The inner sanctuary … greatest book in Scripture.”");
    expect(entries[2].truncated).toBe(false);
    expect(entries[3].truncated).toBe(true);
  });

  it("reads the panel's result count", () => {
    expect(panelResultCount(TOKENS)).toBe(2830);
    expect(panelResultCount([s("nothing")])).toBeNull();
  });
});

describe("stripTrailingIconLabel", () => {
  it("removes an 'A' only right after closing punctuation", () => {
    expect(stripTrailingIconLabel("matched by its theology.A")).toBe("matched by its theology.");
    expect(stripTrailingIconLabel("Psalm 2 and Yahweh A")).toBe("Psalm 2 and Yahweh A");
    expect(stripTrailingIconLabel("Plan A")).toBe("Plan A");
  });
});

describe("generatedAbbreviation", () => {
  it.each([
    ["In Quest of the Historical Adam: A Biblical and Scientific Exploration", "QHA:BSE"],
    ["Semeia 14: Apocalypse: The Morphology of a Genre", "S14:A:MG"],
    ["A Discourse Analysis of the Letter to the Hebrews: The Relationship between Form and Meaning", "DALH:RFM"],
    ["Demons: What the Bible Really Says about the Powers of Darkness", "D:WBRSPD"],
    ["Conformed to the Image of His Son: Reconsidering Paul’s Theology of Glory in Romans", "CIHS:RPTGR"],
    ["The Canaanites: Their History and Culture from Texts and Artifacts", "C:THCTA"],
    ["Reversing Hermon: Enoch, the Watchers & the Forgotten Mission of Jesus Christ", "RH:EWFMJC"],
  ])("%s → %s", (title, abbr) => {
    expect(generatedAbbreviation(title)).toBe(abbr);
  });
});

describe("buildAbbreviationMap", () => {
  it("maps names of wanted resources and leaves shared names out", () => {
    const map = buildAbbreviationMap(
      [
        { resourceId: "LLS:NICNT79HEB3", names: ["NICNT Heb Cockerill", "The Epistle to the Hebrews"] },
        { resourceId: "LLS:29.63.4", names: ["CPNIVC", "Hebrews"] },
        { resourceId: "LLS:29.63.5", names: ["CPNIVC", "Hebrews"] },
        { resourceId: "LLS:UNOWNED", names: ["Unowned"] },
      ],
      new Set(["nicnt79heb3", "29.63.4", "29.63.5"])
    );
    expect(map.get("NICNT Heb Cockerill")).toBe("nicnt79heb3");
    expect(map.has("CPNIVC")).toBe(false);
    expect(map.has("Unowned")).toBe(false);
  });
});

const entry = (text: string, extra: Partial<PanelEntry> = {}): PanelEntry => ({
  reference: null, resourceAbbr: "BOOK", text, dateText: "2 wk. ago", truncated: text.endsWith("…"), ...extra,
});
let nextId = 1;
const hl = (length: number | null, extra: Partial<PanelRow> = {}): PanelRow => ({
  noteId: nextId++, kind: "highlight", modifiedDate: "2026-11-20T00:00:00Z", createdDate: "2026-11-20T00:00:00Z",
  resourceId: "LLS:BOOK", offset: 1000 + nextId, length, contentMarkdown: null, ...extra,
});

describe("matchCost", () => {
  it("accepts a stored length a few characters over the text", () => {
    expect(matchCost(entry("x".repeat(100)), hl(102))).toBe(2);
    expect(matchCost(entry("x".repeat(100)), hl(99))).toBe(Infinity);
    expect(matchCost(entry("x".repeat(100)), hl(140))).toBe(Infinity);
  });

  it("lets a cut-short highlight match any longer one, weakly", () => {
    expect(matchCost(entry(`${"x".repeat(900)}…`), hl(1800))).toBe(3);
    expect(matchCost(entry(`${"x".repeat(900)}…`), hl(500))).toBe(Infinity);
  });

  it("matches a note on its own text, a prefix allowed", () => {
    const note = hl(9, { kind: "note", contentMarkdown: "[history of salvation](logosres:x;ref=Page.p%20148)" });
    expect(matchCost(entry("history of salvation"), note)).toBe(0);
    const long = hl(9, { kind: "note", contentMarkdown: "Bible was written for us, but not to us. Proper context follows." });
    expect(matchCost(entry("Bible was written for us, but not to us…"), long)).toBe(0.5);
    expect(matchCost(entry("Something else entirely"), long)).toBe(Infinity);
  });
});

describe("alignEntries and pairGaps", () => {
  it("aligns in order and skips rows the window does not show", () => {
    const rows = [hl(50), hl(203), hl(80), hl(401), hl(30)];
    const es = [entry("x".repeat(200)), entry("y".repeat(400))];
    expect(alignEntries(es, rows)).toEqual([[0, 1], [1, 3]]);
  });

  it("pairs an equal gap between two matches as uncertain, but not at a window's edges", () => {
    const rows = [hl(100), hl(500), hl(300)];
    const es = [entry("a".repeat(100)), entry("b".repeat(450)), entry("c".repeat(300))];
    const pairs = alignEntries(es, rows);
    expect(pairs).toEqual([[0, 0], [2, 2]]);
    expect(pairGaps(pairs, es, rows, false)).toEqual([[1, 1]]);
    const edge = alignEntries([entry("q".repeat(700)), es[0]], rows);
    expect(pairGaps(edge, [entry("q".repeat(700)), es[0]], rows, false)).toEqual([]);
  });
});

describe("dateTextAge and rowsInDateSpan", () => {
  const now = new Date("2026-12-05T12:00:00Z");

  it("reads relative and absolute dates", () => {
    const [lo, hi] = dateTextAge("2 wk. ago", now)!;
    expect(lo).toBe(7 * 86_400_000);
    expect(hi).toBe(21 * 86_400_000);
    expect(dateTextAge("yesterday", now)).toEqual([0, 2 * 86_400_000]);
    expect(dateTextAge("Jan 5, 2024", now)).not.toBeNull();
    expect(dateTextAge("whenever", now)).toBeNull();
  });

  it("keeps only rows inside the window's dates, all rows if a date is unreadable", () => {
    const recent = hl(10, { modifiedDate: "2026-11-25T00:00:00Z" });
    const old = hl(10, { modifiedDate: "2019-01-01T00:00:00Z" });
    expect(rowsInDateSpan([recent, old], [entry("x", { dateText: "1 wk. ago" })], now)).toEqual([recent]);
    expect(rowsInDateSpan([recent, old], [entry("x", { dateText: "odd" })], now)).toEqual([recent, old]);
  });
});

describe("joinEntries", () => {
  const now = new Date("2026-12-05T12:00:00Z");

  it("matches a window by abbreviation and identifies an unknown book by lengths", () => {
    const a1 = hl(120, { resourceId: "LLS:ALPHA" });
    const a2 = hl(260, { resourceId: "LLS:ALPHA" });
    const b = [hl(150, { resourceId: "LLS:BETA" }), hl(330, { resourceId: "LLS:BETA" }), hl(510, { resourceId: "LLS:BETA" })];
    const es = [
      entry("a".repeat(118), { resourceAbbr: "Alpha" }),
      entry("b".repeat(148), { resourceAbbr: "B:XYZ" }),
      entry("b".repeat(329), { resourceAbbr: "B:XYZ" }),
      entry("b".repeat(507), { resourceAbbr: "B:XYZ" }),
      entry("a".repeat(259), { resourceAbbr: "Alpha" }),
      entry("orphan", { resourceAbbr: "Nobody" }),
    ];
    const joined = joinEntries(es, [a1, ...b, a2], new Map([["Alpha", "alpha"]]), { window: true, now });
    expect(joined.map((j) => j.noteId)).toEqual([a1.noteId, b[0].noteId, b[1].noteId, b[2].noteId, a2.noteId, null]);
    expect(joined[0].resourceId).toBe("LLS:ALPHA");
    expect(joined.every((j) => !j.uncertain)).toBe(true);
  });

  it("guessByLengths refuses when two books fit equally well", () => {
    const es = [entry("x".repeat(100)), entry("x".repeat(200)), entry("x".repeat(300))];
    const rowsA = [hl(101), hl(201), hl(301)];
    const rowsB = [hl(102), hl(202), hl(302)];
    const guessed = guessByLengths(new Map([["UNK", es]]), new Map(), new Map([["a", rowsA], ["b", rowsB]]));
    expect(guessed.size).toBe(0);
  });
});

describe("highlight cache", () => {
  const dir = mkdtempSync(join(tmpdir(), "logos-cache-"));
  const path = join(dir, "sub", "highlight-cache.json");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const joined = (noteId: number, text: string, extra: Partial<JoinedEntry> = {}): JoinedEntry => ({
    ...entry(text), noteId, kind: "highlight", resourceId: "LLS:BOOK", offset: 5, uncertain: false, contentMarkdown: null, ...extra,
  });

  it("starts empty when the file is missing or unreadable", () => {
    expect(loadHighlightCache(path).highlights).toEqual({});
    writeFileSync(join(dir, "bad.json"), "{not json");
    expect(loadHighlightCache(join(dir, "bad.json")).highlights).toEqual({});
  });

  it("caches highlights only, keeps a complete reading over a cut-short one, and round-trips", () => {
    const cache = loadHighlightCache(path);
    const t0 = new Date("2026-12-05T00:00:00Z");
    expect(mergeIntoCache(cache, [joined(1, "Full text."), joined(2, "Note text", { kind: "note" }), joined(3, "orphan", { noteId: null })], t0)).toBe(1);
    expect(mergeIntoCache(cache, [joined(1, "Full te…", { truncated: true })], t0)).toBe(0);
    expect(mergeIntoCache(cache, [joined(1, "Full text.")], t0)).toBe(0);
    expect(mergeIntoCache(cache, [joined(4, "Cut…", { truncated: true })], t0)).toBe(1);
    expect(mergeIntoCache(cache, [joined(4, "Cut, now whole.")], t0)).toBe(1);
    saveHighlightCache(cache, path);
    expect(existsSync(`${path}.${process.pid}.tmp`)).toBe(false);
    const back = loadHighlightCache(path);
    expect(Object.keys(back.highlights).sort()).toEqual(["1", "4"]);
    expect(back.highlights["4"].text).toBe("Cut, now whole.");
    expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(1);
  });
});

describe("orderedCollector", () => {
  it("keeps display order when scrolling down", () => {
    const c = orderedCollector(false);
    c.add([entry("a"), entry("b"), entry("c")]);
    c.add([entry("c"), entry("d")]);
    expect(c.entries().map((e) => e.text)).toEqual(["a", "b", "c", "d"]);
  });

  it("keeps display order when scrolling up (new entries appear above)", () => {
    const c = orderedCollector(true);
    expect(c.add([entry("d"), entry("e"), entry("f")])).toBe(3);
    expect(c.add([entry("b"), entry("c"), entry("d"), entry("e")])).toBe(2);
    c.add([entry("a"), entry("b")]);
    expect(c.entries().map((e) => e.text)).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(c.count()).toBe(6);
  });
});

describe("psScrollNotesPanelSource", () => {
  it("sends the wheel up only when asked", () => {
    const decode = (src: string) =>
      JSON.parse(Buffer.from(/FromBase64String\('([^']+)'\)/.exec(src)![1], "base64").toString("utf8"));
    expect(decode(psScrollNotesPanelSource({ notches: 40, up: true })).up).toBe(true);
    expect(decode(psScrollNotesPanelSource({ notches: 40 })).up).toBeUndefined();
    expect(psScrollNotesPanelSource({ notches: 40 })).toContain("{ 120 } else { -120 }");
  });
});

describe("collectNewEntries", () => {
  it("adds only entries not seen in earlier steps", () => {
    const collected: PanelEntry[] = [];
    const seen = new Set<string>();
    expect(collectNewEntries(collected, seen, [entry("a"), entry("b")])).toBe(2);
    expect(collectNewEntries(collected, seen, [entry("b"), entry("c")])).toBe(1);
    expect(collected.map((e) => e.text)).toEqual(["a", "b", "c"]);
  });
});

describe("planPageLookups", () => {
  it("skips resources without page numbers or without a panel ID", () => {
    const { lookups, skipped } = planPageLookups(
      [
        { noteId: 1, resourceId: "LLS:NAC35", offset: 10 },
        { noteId: 2, resourceId: "LLS:29.63.4", offset: 20 },
        { noteId: 3, resourceId: "LLS:NOFILE", offset: 30 },
      ],
      new Map([["nac35", "nac35"], ["29.63.4", "cpc-heb"]]),
      new Set(["nac35", "nofile"])
    );
    expect(lookups).toEqual([{ noteId: 1, resourceId: "LLS:NAC35", offset: 10, panelKey: "nac35" }]);
    expect(skipped.map((k) => [k.noteId, k.reason])).toEqual([
      [2, "this resource has no page numbers in Logos"],
      [3, "no unambiguous panel ID for this resource in ResourceManager.db"],
    ]);
  });

  it("tries every resource when the catalog cannot say which have pages", () => {
    const { lookups } = planPageLookups([{ noteId: 1, resourceId: "LLS:X", offset: 1 }], new Map([["x", "x"]]), null);
    expect(lookups).toHaveLength(1);
  });
});

describe("helper scripts", () => {
  it("embed their input as Base64 only, so quotes cannot break out", () => {
    const evil = { targets: [{ noteId: 1, resourceId: "LLS:X'; Remove-Item C:\\ -Recurse; '", offset: 1, panelKey: "x" }], waitMs: 1, newPanelWaitMs: 1, settleMs: 1 };
    const src = psHighlightPagesSource(evil);
    expect(src).not.toContain("Remove-Item");
    expect(src).toContain(embedJson(evil));
    expect(embedJson(evil)).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(psScrollNotesPanelSource({ notches: 40 })).toContain("SetCursorPos($old.X, $old.Y)");
  });
});
