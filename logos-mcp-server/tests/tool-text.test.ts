import { describe, it, expect } from "vitest";
import {
  uiFollowUpHint,
  logosStateText,
  formatKnowledgeChoices,
  windowTitlesAvailable,
  windowTitleShows,
  openConfirmationText,
  pageOpenNote,
} from "../src/utils/tool-text.js";

describe("windowTitlesAvailable", () => {
  it("is true on macOS and Windows", () => {
    expect(windowTitlesAvailable("darwin")).toBe(true);
    expect(windowTitlesAvailable("win32")).toBe(true);
    expect(windowTitlesAvailable("linux")).toBe(false);
  });
});

describe("uiFollowUpHint", () => {
  it("suggests confirming with window titles or a screenshot on macOS and Windows", () => {
    const hint =
      " Call get_logos_state to confirm what Logos is showing, or capture_panel_screenshot (panel_type: 'bible') to see the results.";
    expect(uiFollowUpHint("bible", "darwin")).toBe(hint);
    expect(uiFollowUpHint("bible", "win32")).toBe(hint);
  });

  it("suggests nothing where those tools cannot work", () => {
    expect(uiFollowUpHint("guide", "linux")).toBe("");
  });
});

describe("logosStateText", () => {
  it("lists window titles on macOS and Windows", () => {
    expect(logosStateText(["Logos", "John 5"], "darwin")).toBe("Logos is running. Window titles:\n- Logos\n- John 5");
    expect(logosStateText(["Verbum"], "win32")).toBe("Logos is running. Window titles:\n- Verbum");
    expect(logosStateText([], "darwin")).toBe("Logos is running. Window titles:\n- (no named windows found)");
  });

  it("says titles are unavailable elsewhere instead of implying none are open", () => {
    expect(logosStateText([], "linux")).toBe("Logos is running. Window titles are not available on this platform.");
  });
});

describe("formatKnowledgeChoices", () => {
  it("lists each entry with its ID, kind and description", () => {
    expect(
      formatKnowledgeChoices([
        { id: "bk.#Moses", label: "Moses", kind: "Man", description: "Man, Judge" },
        { id: "bk.to:DBT-5333", label: "Healing", kind: "PreachingTheme", description: null },
        { id: "bk.%X", label: "X", kind: null, description: null },
      ])
    ).toBe(
      "- `bk.#Moses` — Moses (Man): Man, Judge\n- `bk.to:DBT-5333` — Healing (PreachingTheme)\n- `bk.%X` — X"
    );
  });
});

describe("openConfirmationText", () => {
  const visit = {
    id: "h1",
    title: "PNTC Jn",
    subtitle: "John 5:14",
    lastVisited: "2026-10-15T06:58:20Z",
    kind: "Resource",
    resourceId: "LLS:29.48.20",
    rawReference: "bible.64.5.14",
    reference: "John 5:14",
  };
  const guideVisit = { ...visit, title: "Exegetical Guide", kind: "Guides", resourceId: null, rawReference: null, reference: null };

  it("reports what Logos opened", () => {
    expect(openConfirmationText({ status: "confirmed", visit }, "resource `LLS:29.48.20`", "resource", "win32")).toBe(
      "Opened PNTC Jn at John 5:14 in Logos. This only opens the Logos UI on the user's screen — no data is returned to you."
    );
  });

  it("names a guide, Factbook entry or search with its subtitle in brackets", () => {
    expect(openConfirmationText({ status: "confirmed", visit: guideVisit }, "Exegetical Guide for John 5:14", "guide", "win32")).toBe(
      "Opened Exegetical Guide (John 5:14) in Logos. This only opens the Logos UI on the user's screen — no data is returned to you."
    );
    const sermonStarter = { ...guideVisit, title: "Sermon Starter Guide", subtitle: null };
    expect(openConfirmationText({ status: "confirmed", visit: sermonStarter }, "Sermon Starter Guide for Healing", "guide", "win32")).toBe(
      "Opened Sermon Starter Guide in Logos. This only opens the Logos UI on the user's screen — no data is returned to you."
    );
    const factbookVisit = { ...guideVisit, title: "Factbook | Sabbath", subtitle: null, kind: "Factbook" };
    expect(openConfirmationText({ status: "confirmed", visit: factbookVisit }, "Factbook entry Sabbath (`bk.%Sabbath`)", "factbook", "win32")).toBe(
      "Opened Factbook | Sabbath in Logos. This only opens the Logos UI on the user's screen — no data is returned to you."
    );
    const searchVisit = { ...guideVisit, title: "Search", subtitle: "justification by faith | All", kind: "Search" };
    expect(openConfirmationText({ status: "confirmed", visit: searchVisit }, 'search for "justification by faith" across all resources', "searchall", "win32")).toBe(
      "Opened Search (justification by faith | All) in Logos. This only opens the Logos UI on the user's screen — no data is returned to you."
    );
  });

  it("says when Logos was already showing the location", () => {
    expect(openConfirmationText({ status: "already_open", visit }, "resource `LLS:29.48.20`", "resource", "win32")).toBe(
      "Logos is already showing PNTC Jn at John 5:14. This only opens the Logos UI on the user's screen — no data is returned to you."
    );
    expect(openConfirmationText({ status: "already_open", visit: guideVisit }, "Exegetical Guide for John 5:14", "guide", "win32")).toBe(
      "Logos is already showing Exegetical Guide (John 5:14). This only opens the Logos UI on the user's screen — no data is returned to you."
    );
  });

  it("says when Logos recorded nothing but has the location in its history", () => {
    expect(openConfirmationText({ status: "seen_before", visit: guideVisit }, "Exegetical Guide for John 5:14", "guide", "darwin")).toBe(
      "Sent Exegetical Guide for John 5:14 to Logos. Logos recorded no new visit, which is what happens when that tab is still open: its history already has Exegetical Guide (John 5:14) (last visited 2026-10-15 06:58 UTC), so Logos is most likely showing it. Call get_logos_state to confirm what Logos is showing, or capture_panel_screenshot (panel_type: 'guide') to see the results. If it is not, Logos may be busy; try again once it responds. This only opens the Logos UI on the user's screen — no data is returned to you."
    );
  });

  it("says when Logos did not confirm", () => {
    expect(openConfirmationText({ status: "unconfirmed" }, "resource `LLS:X`", "resource", "win32")).toBe(
      "Sent resource `LLS:X` to Logos, but Logos did not confirm opening it — Logos may be busy; try again once it responds."
    );
  });

  it("falls back to the plain dispatch message without a history store", () => {
    expect(openConfirmationText({ status: "unavailable" }, "resource `LLS:X`", "resource", "linux")).toBe(
      "Dispatched to Logos: resource `LLS:X`. This only opens the Logos UI on the user's screen — no data is returned to you."
    );
  });
});

describe("windowTitleShows", () => {
  const visit = {
    id: "h1",
    title: "PNTC Jn",
    subtitle: "John 5:14" as string | null,
    lastVisited: "2026-10-15T06:58:20Z",
    kind: "Resource",
    resourceId: "LLS:29.48.20",
    rawReference: "bible.64.5.14",
    reference: "John 5:14",
  };

  it("needs both the title and the subtitle in one window title", () => {
    expect(windowTitleShows(["PNTC Jn | John 5:14 - Verbum"], visit)).toBe(true);
    expect(windowTitleShows(["pntc jn (john 5:14)"], visit)).toBe(true);
    // The same book at another place is not this visit.
    expect(windowTitleShows(["PNTC Jn | John 6:1 - Verbum"], visit)).toBe(false);
    expect(windowTitleShows(["PNTC Jn", "John 5:14"], visit)).toBe(false);
  });

  it("goes by the title alone when the visit has no subtitle", () => {
    const factbook = { ...visit, title: "Factbook | Moses", subtitle: null };
    expect(windowTitleShows(["Factbook | Moses - Logos"], factbook)).toBe(true);
    expect(windowTitleShows(["Factbook | Aaron - Logos"], factbook)).toBe(false);
  });

  it("is false when there is nothing to go on", () => {
    expect(windowTitleShows([], visit)).toBe(false);
    expect(windowTitleShows(["Logos"], { ...visit, title: " ", subtitle: null })).toBe(false);
  });
});

describe("pageOpenNote", () => {
  // Shapes from history.db after page links on Logos 55 (Windows).
  const pageVisit = {
    id: "p1",
    title: "NAC Heb",
    subtitle: "Page 81",
    lastVisited: "2026-12-05T01:50:18Z",
    kind: "Resource",
    resourceId: "LLS:NAC35",
    rawReference: "page.81",
    reference: null,
  };

  it("adds nothing when the new row records the page and its subtitle says so", () => {
    expect(pageOpenNote({ status: "confirmed", visit: pageVisit }, "81", "win32")).toBe("");
  });

  it("names the page when the row records it under a verse subtitle", () => {
    const visit = { ...pageVisit, title: "NICNT Heb Cockerill", subtitle: "Hebrews 1:1–2a", rawReference: "page.90" };
    expect(pageOpenNote({ status: "confirmed", visit }, "90", "win32")).toBe(" Logos's history records it at page 90.");
  });

  it("matches roman page labels regardless of case", () => {
    const visit = { ...pageVisit, subtitle: "Page xi", rawReference: "page.xi" };
    expect(pageOpenNote({ status: "confirmed", visit }, "XI", "win32")).toBe("");
  });

  it("cautions when the row records another location", () => {
    const visit = { ...pageVisit, title: "CPNIVC - Hebrews", subtitle: "Hebrews 1:1", rawReference: "bible.79.1.1" };
    const note = pageOpenNote({ status: "confirmed", visit }, "12", "win32");
    expect(note).toContain("Caution: Logos's history records `bible.79.1.1`, not page 12");
    expect(note).toContain("get_panel_locations");
    expect(pageOpenNote({ status: "confirmed", visit: { ...visit, rawReference: null } }, "12", "darwin"))
      .toBe(" Caution: Logos's history records no reference, not page 12, so the resource may not be at that page (for example if it has no page numbers).");
  });

  it("says the page is unconfirmed when there is no history to check", () => {
    expect(pageOpenNote({ status: "unavailable" }, "85", "darwin")).toBe(" Whether Logos reached page 85 is not confirmed.");
  });

  it("adds nothing to outcomes that already required the page", () => {
    expect(pageOpenNote({ status: "already_open", visit: pageVisit }, "81", "win32")).toBe("");
    expect(pageOpenNote({ status: "unconfirmed" }, "81", "win32")).toBe("");
  });
});
