import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "path";
import { makeFixtureDirs, createDb, useFixtureDirs, cleanupFixtureDirs, type FixtureDirs } from "./helpers/fixtures.js";

const execFileMock = vi.hoisted(() => vi.fn());
const promisifyMock = vi.hoisted(
  () =>
    (fn: (...args: unknown[]) => void) =>
    (...args: unknown[]) =>
      new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        fn(...args, (error: Error | null, stdout: string, stderr: string) => {
          if (error) {
            reject(Object.assign(error, { stdout, stderr }));
            return;
          }
          resolve({ stdout, stderr });
        });
      })
);

vi.mock("child_process", () => ({ execFile: execFileMock }));
vi.mock("util", async () => {
  const actual = await vi.importActual<typeof import("util")>("util");
  return { ...actual, promisify: promisifyMock };
});

type PanelLocations = typeof import("../src/services/panel-locations.js");

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

function respondWith(stdout: string) {
  execFileMock.mockImplementation((...args: unknown[]) => {
    const callback = args[args.length - 1] as (error: Error | null, stdout: string, stderr: string) => void;
    callback(null, stdout, "");
  });
}

// Shaped like the helper's output against Logos 55 (Windows), 2026-12-04.
const HELPER_RESULT = {
  ok: true,
  activePanelId: "p-nac",
  panels: [
    {
      panelId: "p-nac",
      kind: "Resource",
      title: "NAC - The New American Commentary: Hebrews",
      resourceId: "nac35",
      references: [{ dataType: "Page", display: "Page 85", saved: "Page.p 85" }],
      headwords: [],
      error: null,
    },
    { panelId: "p-notes", kind: "NotesTool", title: "Notes", resourceId: null, references: [], headwords: [], error: null },
    {
      panelId: "p-cpc",
      kind: "Resource",
      title: "CPNIVC - Hebrews",
      resourceId: "cpc-heb",
      references: [{ dataType: "Bible", display: "Hebrews 1:1–4", saved: "Bible.Heb1.1-4" }],
      headwords: [],
      error: null,
    },
    {
      panelId: "p-ebc",
      kind: "Resource",
      title: "The Expositor’s Bible Commentary, Volume 13: Hebrews–Revelation (Revised Edition)",
      resourceId: "ebcrev13",
      references: [
        { dataType: "Bible", display: "Hebrews 1:4–2:18", saved: "Bible.Heb1.4-2.18" },
        { dataType: "BibliographicItem", display: "Hebrews", saved: "biblio.at=Hebrews|au=France,%20R.%20T." },
        { dataType: "Page", display: "Page xiv", saved: "Page.p xiv" },
        { dataType: "Page", display: "Page xv", saved: "Page.p xv" },
      ],
      headwords: [],
      error: null,
    },
    {
      panelId: "p-esv",
      kind: "Resource",
      title: "ESV - English Standard Version",
      resourceId: "esv",
      references: [{ dataType: "BibleESV", display: "Philemon 17", saved: "BibleESV.Phm17" }],
      headwords: [],
      error: null,
    },
  ],
};

describe("panel locations", () => {
  let dirs: FixtureDirs;
  let mod: PanelLocations;

  beforeAll(async () => {
    dirs = makeFixtureDirs();
    const res = "C:\\\\Users\\\\u\\\\AppData\\\\Local\\\\Logos\\\\Data\\\\x\\\\ResourceManager\\\\Resources";
    createDb(
      join(dirs.catalogDir, "ResourceManager", "ResourceManager.db"),
      `CREATE TABLE Resources (ResourceDriverId integer not null, ResourceId text not null, Version text not null, Location text not null, DriverMetadataVersion text not null);
       INSERT INTO Resources VALUES
         (1, 'LLS:NAC35', 'v', '${res}\\NAC35.logos4', 'm'),
         (1, 'LLS:29.63.4', 'v', '${res}\\CPC_HEB.logos4', 'm'),
         (1, 'LLS:EBCREV13', 'v', '${res}\\EBCREV13.logos4', 'm'),
         (1, 'LLS:1.0.710', 'v', '${res}\\ESV.logos4', 'm');`
    );
    createDb(
      join(dirs.catalogDir, "LibraryCatalog", "catalog.db"),
      `CREATE TABLE Records (ResourceId TEXT, Title TEXT);
       INSERT INTO Records VALUES ('LLS:NAC35', 'Hebrews'), ('LLS:29.63.4', 'Hebrews (CPNIVC)');`
    );
    useFixtureDirs(dirs);
    mod = await import("../src/services/panel-locations.js");
  });
  afterAll(() => cleanupFixtureDirs(dirs));
  beforeEach(() => {
    execFileMock.mockReset();
  });

  describe("panelResourceKey", () => {
    it("lowercases the file name, drops the extension and turns '_' into '-'", () => {
      expect(mod.panelResourceKey("C:\\Logos\\Data\\x\\ResourceManager\\Resources\\CPC_HEB.logos4")).toBe("cpc-heb");
      expect(mod.panelResourceKey("/Users/u/Library/Application Support/Logos4/Data/x/Resources/NICNT79HEB3.logos4")).toBe("nicnt79heb3");
      expect(mod.panelResourceKey("ESV.lbxlls")).toBe("esv");
      expect(mod.panelResourceKey("")).toBe("");
    });
  });

  describe("buildPanelResourceIndex", () => {
    it("maps panel IDs to catalog IDs, keeping every candidate for an ambiguous file name", () => {
      const index = mod.buildPanelResourceIndex([
        { ResourceId: "LLS:29.63.4", Location: "C:\\R\\CPC_HEB.logos4" },
        { ResourceId: "LLS:NICNT79HEB3", Location: "C:\\R\\NICNT79HEB3.logos4" },
        { ResourceId: "LLS:A", Location: "C:\\R\\dup\\SAME_NAME.logos4" },
        { ResourceId: "LLS:B", Location: "C:\\R\\other\\same-name.lbxlls" },
        { ResourceId: "LLS:A", Location: "C:\\R\\again\\SAME_NAME.logos4" },
        { ResourceId: "", Location: "C:\\R\\EMPTY.logos4" },
      ]);
      expect(index.get("cpc-heb")).toEqual(["LLS:29.63.4"]);
      expect(index.get("nicnt79heb3")).toEqual(["LLS:NICNT79HEB3"]);
      expect(index.get("same-name")).toEqual(["LLS:A", "LLS:B"]);
      expect(index.has("empty")).toBe(false);
    });
  });

  describe("parsePanelLocationsOutput", () => {
    it("decodes the Base64 JSON line, curly quotes and en dashes included", () => {
      const snapshot = mod.parsePanelLocationsOutput(`${b64(JSON.stringify(HELPER_RESULT))}\r\n`);
      expect(snapshot.activePanelId).toBe("p-nac");
      expect(snapshot.panels).toHaveLength(5);
      expect(snapshot.panels[3].title).toBe("The Expositor’s Bible Commentary, Volume 13: Hebrews–Revelation (Revised Edition)");
      expect(snapshot.panels[1]).toEqual({
        panelId: "p-notes", kind: "NotesTool", title: "Notes", resourceId: null, references: [], headwords: [], error: null,
      });
    });

    it("accepts a lone object where an array is expected, and drops malformed entries", () => {
      const out = b64(JSON.stringify({
        ok: true,
        activePanelId: null,
        panels: { panelId: "x", kind: "Resource", title: "T", references: { dataType: "Page", display: "Page 1", saved: "Page.p 1" }, headwords: [{ headword: "" }, "junk"] },
      }));
      const snapshot = mod.parsePanelLocationsOutput(out);
      expect(snapshot.panels[0].references).toEqual([{ dataType: "Page", display: "Page 1", saved: "Page.p 1" }]);
      expect(snapshot.panels[0].headwords).toEqual([]);
      expect(snapshot.panels[0].resourceId).toBeNull();
    });

    it("reports the helper's own error, and empty or garbled output", () => {
      expect(() => mod.parsePanelLocationsOutput(b64(JSON.stringify({ ok: false, error: "Class not registered" }))))
        .toThrow("Could not read Logos panels through the COM API: Class not registered");
      expect(() => mod.parsePanelLocationsOutput("")).toThrow("no output");
      expect(() => mod.parsePanelLocationsOutput(b64("not json"))).toThrow("not JSON");
      expect(() => mod.parsePanelLocationsOutput(b64("[1]"))).toThrow("Could not read Logos panels");
    });
  });

  describe("getPanelLocations", () => {
    it("refuses to run off Windows without starting PowerShell", async () => {
      await expect(mod.getPanelLocations({}, "darwin")).rejects.toThrow(mod.PANEL_LOCATIONS_WINDOWS_ONLY);
      await expect(mod.getPanelLocations({}, "linux")).rejects.toThrow("only available on Windows");
      expect(execFileMock).not.toHaveBeenCalled();
    });

    it("runs the helper as an encoded command and fills in catalog IDs and convenience fields", async () => {
      respondWith(b64(JSON.stringify(HELPER_RESULT)));
      const panels = await mod.getPanelLocations({}, "win32");

      const [file, args] = execFileMock.mock.calls[0] as [string, string[]];
      expect(file).toBe("powershell.exe");
      expect(args).toContain("-EncodedCommand");
      const script = Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");
      expect(script).toContain("LogosBibleSoftware.Launcher");

      expect(panels.map((p) => p.panelId)).toEqual(["p-nac", "p-notes", "p-cpc", "p-ebc", "p-esv"]);
      expect(panels[0]).toMatchObject({
        active: true,
        panelResourceId: "nac35",
        resourceIds: ["LLS:NAC35"],
        resourceTitle: "Hebrews",
        page: "85",
        pageRef: "Page.p 85",
        bible: null,
        biblio: null,
      });
      expect(panels[1]).toMatchObject({ active: false, panelResourceId: null, resourceIds: [], page: null });
      expect(panels[2]).toMatchObject({ resourceIds: ["LLS:29.63.4"], resourceTitle: "Hebrews (CPNIVC)", page: null, bible: "Hebrews 1:1–4" });
      expect(panels[3]).toMatchObject({
        resourceIds: ["LLS:EBCREV13"],
        resourceTitle: null,
        page: "xiv",
        pageRef: "Page.p xiv",
        bible: "Hebrews 1:4–2:18",
        biblio: "biblio.at=Hebrews|au=France,%20R.%20T.",
      });
      expect(panels[4]).toMatchObject({ resourceIds: ["LLS:1.0.710"], bible: "Philemon 17" });
    });

    it("filters by kind (ignoring case) and to the active panel", async () => {
      respondWith(b64(JSON.stringify(HELPER_RESULT)));
      expect((await mod.getPanelLocations({ kind: "notestool" }, "win32")).map((p) => p.panelId)).toEqual(["p-notes"]);
      respondWith(b64(JSON.stringify(HELPER_RESULT)));
      expect((await mod.getPanelLocations({ activeOnly: true }, "win32")).map((p) => p.panelId)).toEqual(["p-nac"]);
    });

    it("passes on a helper failure", async () => {
      execFileMock.mockImplementation((...args: unknown[]) => {
        const callback = args[args.length - 1] as (error: Error | null, stdout: string, stderr: string) => void;
        callback(new Error("powershell.exe not found"), "", "");
      });
      await expect(mod.getPanelLocations({}, "win32")).rejects.toThrow("powershell.exe not found");
    });
  });
});
