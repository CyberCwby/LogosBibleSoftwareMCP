import { execFile } from "child_process";
import { promisify } from "util";
import { DB_PATHS } from "../config.js";
import { openDb } from "./db.js";
import { getResourceTitles } from "./catalog-reader.js";
import { decodeHelperLines, encodePowerShellCommand } from "./screenshot-capture.js";

const execFileAsync = promisify(execFile);

// Where each open Logos panel is, read through Logos's own COM API (Windows
// only): the ProgID LogosBibleSoftware.Launcher hands out the running app
// (ApiVersion 3). Reading panels does not move focus or change the UI.
//
// PowerShell's normal COM adapter fails on these objects ("Type library is
// not registered", 0x80131165), so every member is reached through
// reflection, and the helpers return with a leading comma so PowerShell does
// not unroll COM collections. The COM objects are never put in string
// interpolation or asked for GetType(), which trips the same failure. The
// script takes no input. It prints one line: the Base64 of the JSON's UTF-8
// bytes, so titles with curly quotes and en dashes survive the console code
// page (see decodeHelperLines).
export const PS_PANEL_LOCATIONS_SOURCE = `
$ErrorActionPreference = "Stop"
$BF = [System.Reflection.BindingFlags]
function Get-P($o, $n, $a = $null) { , [System.__ComObject].InvokeMember($n, $BF::GetProperty, $null, $o, $a) }
function Call-M($o, $n, $a = $null) { , [System.__ComObject].InvokeMember($n, $BF::InvokeMethod, $null, $o, $a) }
function Get-Message($e) {
  $x = $e.Exception
  while ($null -ne $x.InnerException) { $x = $x.InnerException }
  return [string]$x.Message
}
function Write-Result($obj) {
  $json = ConvertTo-Json $obj -Depth 6 -Compress
  [Console]::Out.WriteLine([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json)))
}
try {
  $app = Get-P (New-Object -ComObject LogosBibleSoftware.Launcher) 'Application'
  $activeId = $null
  try {
    $active = Call-M $app 'GetActivePanel'
    if ($null -ne $active) { $activeId = [string](Get-P $active 'PanelId') }
  } catch {}
  $list = New-Object System.Collections.ArrayList
  $panels = Call-M $app 'GetOpenPanels'
  $count = [int](Get-P $panels 'Count')
  for ($i = 0; $i -lt $count; $i++) {
    $entry = [ordered]@{ panelId = $null; kind = $null; title = $null; resourceId = $null; references = @(); headwords = @(); error = $null }
    try {
      $p = Get-P $panels 'Item' @($i)
      $entry.panelId = [string](Get-P $p 'PanelId')
      $entry.kind = [string](Get-P $p 'Kind')
      $entry.title = [string](Get-P $p 'Title')
      if ($entry.kind -eq 'Resource') {
        try {
          $details = Get-P $p 'Details'
          if ($null -ne $details) { $entry.resourceId = [string](Get-P $details 'ResourceId') }
        } catch {}
      }
      $refs = New-Object System.Collections.ArrayList
      $words = New-Object System.Collections.ArrayList
      try {
        $items = Call-M $p 'GetCurrentReferencesAndHeadwords'
        if ($null -ne $items) {
          $n = [int](Get-P $items 'Count')
          for ($j = 0; $j -lt $n; $j++) {
            $item = Get-P $items 'Item' @($j)
            $ref = $null
            try { $ref = Get-P $item 'Reference' } catch {}
            if ($null -ne $ref) {
              $dataType = $null
              try { $dataType = [string](Get-P (Get-P $ref 'DataType') 'Alias') } catch {}
              [void]$refs.Add([ordered]@{
                dataType = $dataType
                display = [string](Call-M $ref 'Render' @('Long'))
                saved = [string](Call-M $ref 'Save')
              })
              continue
            }
            $word = $null
            try { $word = Get-P $item 'Headword' } catch {}
            if ($null -ne $word) {
              $language = $null
              try { $language = [string](Get-P $item 'HeadwordLanguage') } catch {}
              [void]$words.Add([ordered]@{ headword = [string]$word; language = $language })
            }
          }
        }
      } catch {
        if ($entry.kind -eq 'Resource') { $entry.error = 'references: ' + (Get-Message $_) }
      }
      $entry.references = $refs.ToArray()
      $entry.headwords = $words.ToArray()
    } catch {
      $entry.error = Get-Message $_
    }
    [void]$list.Add($entry)
  }
  Write-Result ([ordered]@{ ok = $true; activePanelId = $activeId; panels = $list.ToArray() })
} catch {
  Write-Result ([ordered]@{ ok = $false; error = (Get-Message $_) })
}
exit 0
`;

/** One reference a panel reports for its current position. */
export interface PanelReference {
  /** Logos data type alias, e.g. "Page", "Bible", "BibleESV", "BibliographicItem". */
  dataType: string | null;
  /** Long rendering, e.g. "Page 85", "Hebrews 1:1–4". */
  display: string;
  /** Saved form, e.g. "Page.p 85", "Bible.Heb1.1-4". */
  saved: string;
}

/** A headword a panel reports (lexicons, dictionaries). */
export interface PanelHeadword {
  headword: string;
  language: string | null;
}

/** A panel as the COM helper reports it, before catalog lookups. */
export interface RawPanel {
  panelId: string;
  kind: string;
  title: string;
  /** Panel resource ID, derived from the file name (e.g. "cpc-heb"); null for non-resource panels. */
  resourceId: string | null;
  references: PanelReference[];
  headwords: PanelHeadword[];
  error: string | null;
}

/** What the COM helper reports. */
export interface RawPanelSnapshot {
  activePanelId: string | null;
  panels: RawPanel[];
}

/** One open panel with its location, as get_panel_locations returns it. */
export interface PanelLocation {
  panelId: string;
  kind: string;
  title: string;
  active: boolean;
  /** Resource ID as the panel reports it, e.g. "cpc-heb". */
  panelResourceId: string | null;
  /** Catalog resource IDs for panelResourceId (usually one; several when the file name is ambiguous). */
  resourceIds: string[];
  /** Catalog title of the first resource ID, when known. */
  resourceTitle: string | null;
  references: PanelReference[];
  headwords: PanelHeadword[];
  /** Page label from the first Page reference, e.g. "85" or "xiv". */
  page: string | null;
  /** Saved form of that Page reference, e.g. "Page.p 85". */
  pageRef: string | null;
  /** Display form of the first Bible-family reference, e.g. "Hebrews 1:1–4". */
  bible: string | null;
  /** Saved form of the first BibliographicItem reference. */
  biblio: string | null;
  error: string | null;
}

/** Filters for `getPanelLocations`. */
export interface PanelLocationOptions {
  /** Only panels of this kind, e.g. "Resource" (case-insensitive). */
  kind?: string;
  /** Only the active panel. */
  activeOnly?: boolean;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === null || v === undefined ? [] : [v]);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/**
 * Parses the COM helper's output: one Base64 line of JSON.
 *
 * @param stdout - The helper's standard output.
 * @returns The panels and the active panel's ID.
 * @throws When the output is empty or malformed, or the helper reported an error.
 */
export function parsePanelLocationsOutput(stdout: string): RawPanelSnapshot {
  const line = decodeHelperLines(stdout)[0];
  if (!line) throw new Error("The Logos COM helper returned no output.");
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    throw new Error("The Logos COM helper returned output that is not JSON.");
  }
  if (!isObject(data)) throw new Error("The Logos COM helper returned an unexpected result.");
  if (data.ok !== true) {
    throw new Error(`Could not read Logos panels through the COM API: ${str(data.error) ?? "unknown error"}`);
  }
  const panels: RawPanel[] = list(data.panels).filter(isObject).map((p) => ({
    panelId: str(p.panelId) ?? "",
    kind: str(p.kind) ?? "",
    title: str(p.title) ?? "",
    resourceId: str(p.resourceId),
    references: list(p.references).filter(isObject).map((r) => ({
      dataType: str(r.dataType),
      display: str(r.display) ?? "",
      saved: str(r.saved) ?? "",
    })),
    headwords: list(p.headwords).filter(isObject).flatMap((h) => {
      const headword = str(h.headword);
      return headword ? [{ headword, language: str(h.language) }] : [];
    }),
    error: str(p.error),
  }));
  return { activePanelId: str(data.activePanelId), panels };
}

/**
 * The panel resource ID for a resource file: the file name without its
 * extension, lowercased, with "_" as "-" (".../CPC_HEB.logos4" → "cpc-heb").
 *
 * @param location - The file path from ResourceManager.db (either slash).
 * @returns The key, or an empty string for an empty path.
 */
export function panelResourceKey(location: string): string {
  const base = location.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return (dot > 0 ? base.slice(0, dot) : base).toLowerCase().replace(/_/g, "-");
}

/**
 * Maps panel resource IDs to catalog resource IDs. A few file names are
 * shared by several resources, so each key keeps every catalog ID, in row
 * order, without duplicates.
 *
 * @param rows - ResourceManager.db Resources rows.
 * @returns Panel resource ID → catalog resource IDs.
 */
export function buildPanelResourceIndex(rows: Array<{ ResourceId: string; Location: string }>): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const row of rows) {
    const key = panelResourceKey(row.Location);
    if (!key || !row.ResourceId) continue;
    const ids = index.get(key);
    if (!ids) index.set(key, [row.ResourceId]);
    else if (!ids.includes(row.ResourceId)) ids.push(row.ResourceId);
  }
  return index;
}

// ResourceManager.db read-only; an empty map when it is absent or unreadable,
// so panels still come back, only without catalog IDs.
function loadPanelResourceIndex(): Map<string, string[]> {
  try {
    const db = openDb(DB_PATHS.resourceManager);
    try {
      const rows = db.prepare("SELECT ResourceId, Location FROM Resources").all() as Array<{ ResourceId: string; Location: string }>;
      return buildPanelResourceIndex(rows);
    } finally {
      db.close();
    }
  } catch {
    return new Map();
  }
}

/**
 * Adds catalog IDs, the active flag and the convenience fields to the
 * helper's panels, then applies the filters.
 *
 * @param snapshot - Output of `parsePanelLocationsOutput`.
 * @param index - Output of `buildPanelResourceIndex`.
 * @param titles - Catalog titles by resource ID.
 * @param options - Kind and active-only filters.
 * @returns The panels, in Logos's order.
 */
export function summarizePanels(
  snapshot: RawPanelSnapshot,
  index: Map<string, string[]>,
  titles: Map<string, string | null>,
  options: PanelLocationOptions = {}
): PanelLocation[] {
  const kind = options.kind?.trim().toLowerCase();
  return snapshot.panels
    .map((p): PanelLocation => {
      const resourceIds = p.resourceId ? index.get(p.resourceId.toLowerCase()) ?? [] : [];
      const pageRef = p.references.find((r) => r.dataType === "Page") ?? null;
      const bibleRef = p.references.find((r) => (r.dataType ?? "").startsWith("Bible")) ?? null;
      const biblioRef = p.references.find((r) => r.dataType === "BibliographicItem") ?? null;
      const page = pageRef
        ? (pageRef.saved.match(/^Page\.p\s+(.+)$/i)?.[1] ?? pageRef.display.match(/^Page\s+(.+)$/i)?.[1] ?? null)
        : null;
      return {
        panelId: p.panelId,
        kind: p.kind,
        title: p.title,
        active: snapshot.activePanelId !== null && p.panelId === snapshot.activePanelId,
        panelResourceId: p.resourceId,
        resourceIds,
        resourceTitle: resourceIds.length > 0 ? titles.get(resourceIds[0]) ?? null : null,
        references: p.references,
        headwords: p.headwords,
        page: page?.trim() || null,
        pageRef: pageRef?.saved || null,
        bible: bibleRef?.display || null,
        biblio: biblioRef?.saved || null,
        error: p.error,
      };
    })
    .filter((p) => (kind ? p.kind.toLowerCase() === kind : true))
    .filter((p) => (options.activeOnly ? p.active : true));
}

/** Thrown off Windows, where Logos has no COM API. */
export const PANEL_LOCATIONS_WINDOWS_ONLY =
  "get_panel_locations needs the Logos COM API, which is only available on Windows.";

/**
 * Runs the COM helper and returns each open panel's location. The caller
 * checks that Logos is running first: creating the COM object could
 * otherwise start Logos.
 *
 * @param options - Kind and active-only filters.
 * @param platform - Defaults to the running platform.
 * @returns The panels, in Logos's order.
 * @throws Off Windows, or when the helper fails or reports an error.
 */
export async function getPanelLocations(
  options: PanelLocationOptions = {},
  platform: NodeJS.Platform = process.platform
): Promise<PanelLocation[]> {
  if (platform !== "win32") throw new Error(PANEL_LOCATIONS_WINDOWS_ONLY);
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(PS_PANEL_LOCATIONS_SOURCE)],
    { timeout: 30_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true }
  );
  const snapshot = parsePanelLocationsOutput(stdout);
  const index = loadPanelResourceIndex();
  const firstIds = snapshot.panels
    .map((p) => (p.resourceId ? index.get(p.resourceId.toLowerCase())?.[0] : undefined))
    .filter((id): id is string => id !== undefined);
  return summarizePanels(snapshot, index, getResourceTitles(firstIds), options);
}
