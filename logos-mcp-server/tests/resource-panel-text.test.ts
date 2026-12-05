import { describe, it, expect } from "vitest";
import { chooseResourcePanel, describeLocation } from "../src/services/resource-panel-text.js";
import type { PanelLocation } from "../src/services/panel-locations.js";

function panel(over: Partial<PanelLocation>): PanelLocation {
  return {
    panelId: over.title ?? "id",
    kind: "Resource",
    title: "Untitled",
    active: false,
    panelResourceId: null,
    resourceIds: [],
    resourceTitle: null,
    references: [],
    headwords: [],
    page: null,
    pageRef: null,
    bible: null,
    biblio: null,
    error: null,
    ...over,
  };
}

const nac = panel({ title: "NAC - The New American Commentary: Hebrews", panelResourceId: "nac35", resourceIds: ["LLS:NAC35"], page: "81" });
const cpc = panel({ title: "CPNIVC - The College Press NIV Commentary: Hebrews", panelResourceId: "cpc-heb", resourceIds: ["LLS:29.63.4"], bible: "Hebrews 1:1–4" });
const esv = panel({ title: "ESV", panelResourceId: "esv", resourceIds: ["LLS:1.0.710"], bible: "John 1:1" });
const notes = panel({ title: "Notes", kind: "NotesTool" });

describe("chooseResourcePanel", () => {
  it("defaults to the active resource panel", () => {
    const active = { ...cpc, active: true };
    expect(chooseResourcePanel([nac, active, esv]).panel.title).toBe(cpc.title);
    expect(chooseResourcePanel([nac, active, esv]).how).toBe("active");
  });

  it("uses the only resource panel when the active panel is something else", () => {
    const choice = chooseResourcePanel([{ ...notes, active: true }, nac]);
    expect(choice.panel.title).toBe(nac.title);
    expect(choice.how).toBe("only");
  });

  it("refuses to guess among several panels when none is active, listing them", () => {
    expect(() => chooseResourcePanel([nac, cpc, esv])).toThrow(/Pass resource_id or tab_name.*NAC - The New American Commentary: Hebrews; CPNIVC/);
  });

  it("matches resource_id against the catalog ID, with or without LLS:, or the panel ID", () => {
    expect(chooseResourcePanel([nac, cpc], { resourceId: "LLS:29.63.4" }).panel).toBe(cpc);
    expect(chooseResourcePanel([nac, cpc], { resourceId: "29.63.4" }).panel).toBe(cpc);
    expect(chooseResourcePanel([nac, cpc], { resourceId: "CPC-HEB" }).panel).toBe(cpc);
    expect(chooseResourcePanel([nac, cpc], { resourceId: "nac35" }).how).toBe("resource_id");
  });

  it("matches tab_name as part of the title, case-insensitively", () => {
    expect(chooseResourcePanel([nac, cpc, esv], { tabName: "college press" }).panel).toBe(cpc);
  });

  it("prefers the active panel among several matches and counts the rest", () => {
    const second = { ...nac, panelId: "other", active: true };
    const choice = chooseResourcePanel([nac, second], { tabName: "hebrews" });
    expect(choice.panel).toBe(second);
    expect(choice.alsoMatched).toBe(1);
  });

  it("says which panels are open when nothing matches", () => {
    expect(() => chooseResourcePanel([nac, esv], { resourceId: "LLS:NOPE" })).toThrow(/No open panel shows resource LLS:NOPE.*ESV/);
    expect(() => chooseResourcePanel([nac, esv], { tabName: "Calvin" })).toThrow(/title contains "Calvin"/);
  });

  it("ignores non-resource panels and fails clearly when there are no resource panels", () => {
    expect(() => chooseResourcePanel([notes])).toThrow(/No resource panel is open/);
    expect(() => chooseResourcePanel([{ ...notes, active: true }, nac], { tabName: "Notes" })).toThrow(/title contains "Notes"/);
  });
});

describe("describeLocation", () => {
  it("joins page and Bible range", () => {
    expect(describeLocation({ page: "81", bible: "Hebrews 1:1–4" })).toBe("page 81 · Hebrews 1:1–4");
    expect(describeLocation({ page: null, bible: "John 1:1" })).toBe("John 1:1");
    expect(describeLocation({ page: null, bible: null })).toBe("no page or Bible reference");
    expect(describeLocation(null)).toBe("unknown");
  });
});
