// Reads the text of a chosen Logos resource panel. The Logos COM API says which
// panels are open, which is active, and where each one is (resource ID, page,
// Bible range); the panel's title is also its tab's name, so UI Automation
// reads the document under exactly that tab instead of the first document it
// happens to find.

import { getPanelLocations, type PanelLocation } from "./panel-locations.js";
import { readResourceText, type ResourceTextResult } from "./ui-automation-reader.js";

export interface ResourcePanelChoice {
  panel: PanelLocation;
  /** How the panel was chosen. */
  how: "resource_id" | "tab_name" | "active" | "only";
  /** Other panels that also matched (the first match is used). */
  alsoMatched: number;
}

function normId(id: string): string {
  const s = id.trim().toLowerCase();
  return s.startsWith("lls:") ? s.slice(4) : s;
}

function listPanels(panels: PanelLocation[]): string {
  const names = panels.slice(0, 15).map((p) => p.title);
  return names.join("; ") + (panels.length > 15 ? `; and ${panels.length - 15} more` : "");
}

/**
 * Picks the resource panel to read: by resource ID, else by part of its title,
 * else the active panel, else the only resource panel open. Among several
 * matches the active one wins, otherwise the first in Logos's order.
 *
 * @param panels - Resource panels from getPanelLocations (kind "Resource").
 * @param want - resource_id (catalog "LLS:…" or panel ID such as "cpc-heb") or tab_name.
 * @throws With the open panels listed when nothing fits.
 */
export function chooseResourcePanel(
  panels: PanelLocation[],
  want: { resourceId?: string; tabName?: string } = {}
): ResourcePanelChoice {
  const resources = panels.filter((p) => p.kind.toLowerCase() === "resource");
  if (resources.length === 0) throw new Error("No resource panel is open in Logos. Open one first (e.g. with open_resource).");
  const pick = (matches: PanelLocation[], how: ResourcePanelChoice["how"]): ResourcePanelChoice => {
    const active = matches.find((p) => p.active);
    return { panel: active ?? matches[0], how, alsoMatched: matches.length - 1 };
  };
  if (want.resourceId?.trim()) {
    const id = normId(want.resourceId);
    const matches = resources.filter(
      (p) => (p.panelResourceId && normId(p.panelResourceId) === id) || p.resourceIds.some((r) => normId(r) === id)
    );
    if (matches.length === 0) {
      throw new Error(`No open panel shows resource ${want.resourceId}. Open resource panels: ${listPanels(resources)}`);
    }
    return pick(matches, "resource_id");
  }
  if (want.tabName?.trim()) {
    const needle = want.tabName.trim().toLowerCase();
    const matches = resources.filter((p) => p.title.toLowerCase().includes(needle));
    if (matches.length === 0) {
      throw new Error(`No open resource panel's title contains "${want.tabName}". Open resource panels: ${listPanels(resources)}`);
    }
    return pick(matches, "tab_name");
  }
  const active = resources.find((p) => p.active);
  if (active) return { panel: active, how: "active", alsoMatched: 0 };
  if (resources.length === 1) return { panel: resources[0], how: "only", alsoMatched: 0 };
  throw new Error(
    `The active Logos panel is not a resource panel, and ${resources.length} resource panels are open. ` +
      `Pass resource_id or tab_name to choose one. Open resource panels: ${listPanels(resources)}`
  );
}

/** Where a panel is, in one line: "page 85 · Hebrews 1:1–4". */
export function describeLocation(p: Pick<PanelLocation, "page" | "bible"> | null | undefined): string {
  if (!p) return "unknown";
  const parts = [p.page ? `page ${p.page}` : null, p.bible].filter((s): s is string => Boolean(s));
  return parts.length > 0 ? parts.join(" · ") : "no page or Bible reference";
}

export interface ResourcePanelText extends ResourceTextResult {
  choice: ResourcePanelChoice;
  /** The panel as COM reported it before reading. */
  before: PanelLocation;
  /** The same panel after reading (scrolling moves it); null if it could not be read again. */
  after: PanelLocation | null;
}

/**
 * Reads the text of a chosen resource panel and reports where it was before
 * and after. With activate, a panel whose tab is hidden behind others in its
 * pane is brought forward through UI Automation (no keystrokes).
 *
 * @throws Off Windows, when no panel fits, or when the panel cannot be read.
 */
export async function readResourcePanel(options: {
  resourceId?: string;
  tabName?: string;
  maxPages?: number;
  activate?: boolean;
}): Promise<ResourcePanelText> {
  const panels = await getPanelLocations({ kind: "Resource" });
  const choice = chooseResourcePanel(panels, { resourceId: options.resourceId, tabName: options.tabName });
  const before = choice.panel;
  const result = await readResourceText(undefined, options.maxPages, {
    exactTitle: before.title,
    activate: options.activate ?? true,
  });
  let after: PanelLocation | null = null;
  try {
    after = (await getPanelLocations({ kind: "Resource" })).find((p) => p.panelId === before.panelId) ?? null;
  } catch {
    after = null;
  }
  return { ...result, choice, before, after };
}
