import { execFile } from "child_process";
import { randomUUID } from "crypto";
import { writeFile, unlink } from "fs/promises";
import { platform, tmpdir } from "os";
import { join } from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export interface ResourceTextResult {
  tabName: string;
  text: string;
  charCount: number;
  pageCount: number;
  /** The tab was brought forward (UI Automation Select) to read it. */
  activated?: boolean;
  /** Set when more pages were asked for but scrolling was not attempted. */
  scrollRefused?: "NOT_FOREGROUND";
}

/** How `readResourceText` finds the panel when not by partial tab name. */
export interface ReadTargetOptions {
  /** Exact tab title of the panel (the Logos COM panel title). */
  exactTitle?: string;
  /** Select that tab through UI Automation when it is not the visible one. */
  activate?: boolean;
}

const TARGET_ERRORS: Record<string, string> = {
  TAB_NOT_FOUND: "Could not find that panel's tab in the Logos window.",
  TAB_NOT_SELECTED: "That panel's tab is not the visible tab in its pane (pass activate to bring it forward).",
  TAB_NOT_SELECTABLE: "Could not bring that panel's tab forward through UI Automation.",
  TAB_HAS_NO_DOCUMENT: "That panel shows no readable document text (it may still be loading, or be a non-text resource).",
};

// The script takes its inputs as PowerShell parameters (passed safely through
// the execFile argument array) rather than string interpolation, so tab names
// containing quotes or wildcard characters cannot break it.
const AUTOMATION_SCRIPT = `param(
    [string]$TabName = "",
    [string]$ExactTitle = "",
    [int]$Activate = 0,
    [int]$MaxPages = 1
)

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

# The result line is the Base64 of the JSON's UTF-8 bytes: PowerShell writes
# redirected output in the console's legacy code page, which turns curly quotes
# in a tab title into straight ones and so breaks the JSON.
function Write-Json($obj) {
    $json = $obj | ConvertTo-Json -Depth 3 -Compress
    [Console]::Out.WriteLine([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json)))
}

function Get-DocumentText($doc) {
    foreach ($pat in $doc.GetSupportedPatterns()) {
        if ($pat.ProgrammaticName -eq "ValuePatternIdentifiers.Pattern") {
            return $doc.GetCurrentPattern($pat).Current.Value
        }
        if ($pat.ProgrammaticName -eq "TextPatternIdentifiers.Pattern") {
            return $doc.GetCurrentPattern($pat).DocumentRange.GetText(-1)
        }
    }
    return ""
}

try {
    $proc = Get-Process -Name "Logos" -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $proc) {
        Write-Json @{ success = $false; error = "Logos is not running" }
        exit
    }

    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $pidCond = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
        $proc.Id
    )
    $window = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $pidCond)
    if (-not $window) {
        Write-Json @{ success = $false; error = "Logos window not found" }
        exit
    }

    # --- Locate Document elements (CEF: Edit+Document class, WPF: ControlType.Document) ---
    $editCond = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Edit
    )
    $classCond = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ClassNameProperty,
        "Document"
    )
    $cefCond = New-Object System.Windows.Automation.AndCondition($editCond, $classCond)
    $docTypeCond = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Document
    )

    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $wantTab = $TabName.ToLowerInvariant()
    $targetDoc = $null
    $targetTab = ""
    $activated = $false

    # --- Exact panel (chosen through the COM API): its tab carries the panel's title ---
    if ($ExactTitle -ne "") {
        $tabCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::TabItem
        )
        $tabHits = @($window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tabCond) | Where-Object { $_.Current.Name -eq $ExactTitle })
        if ($tabHits.Count -eq 0) {
            Write-Json @{ success = $false; error = "TAB_NOT_FOUND" }
            exit
        }
        $tab = $null
        foreach ($t in $tabHits) {
            try { if ($t.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected) { $tab = $t; break } } catch {}
        }
        if (-not $tab) {
            if ($Activate -ne 1) {
                Write-Json @{ success = $false; error = "TAB_NOT_SELECTED" }
                exit
            }
            # Bring the tab forward in its pane through UI Automation: no
            # keystrokes or clicks, and Logos need not be in the foreground.
            $tab = $tabHits[0]
            try { $tab.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select(); $activated = $true } catch {
                Write-Json @{ success = $false; error = "TAB_NOT_SELECTABLE" }
                exit
            }
        }
        for ($attempt = 0; $attempt -lt 10 -and -not $targetDoc; $attempt++) {
            if ($attempt -gt 0) { Start-Sleep -Milliseconds 500 }
            $docs = @()
            foreach ($d in $tab.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cefCond)) { $docs += $d }
            foreach ($d in $tab.FindAll([System.Windows.Automation.TreeScope]::Descendants, $docTypeCond)) { $docs += $d }
            foreach ($doc in $docs) {
                foreach ($p in $doc.GetSupportedPatterns()) {
                    if ($p.ProgrammaticName -match "Value|Text") { $targetDoc = $doc; break }
                }
                if ($targetDoc) { break }
            }
        }
        $targetTab = $ExactTitle
        if (-not $targetDoc) {
            Write-Json @{ success = $false; error = "TAB_HAS_NO_DOCUMENT"; activated = $activated }
            exit
        }
    }

    # Panels render asynchronously after open_resource, so poll briefly before
    # concluding there is nothing to read.
    for ($attempt = 0; $attempt -lt 6 -and -not $targetDoc; $attempt++) {
        if ($attempt -gt 0) { Start-Sleep -Milliseconds 500 }

        $candidates = @()
        $cefDocs = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cefCond)
        foreach ($d in $cefDocs) { $candidates += $d }
        $wpfDocs = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $docTypeCond)
        foreach ($d in $wpfDocs) { $candidates += $d }

        foreach ($doc in $candidates) {
            $el = $doc
            for ($i = 0; $i -lt 15; $i++) {
                $el = $walker.GetParent($el)
                if (-not $el) { break }
                if ($el.Current.ControlType.ProgrammaticName -eq "ControlType.TabItem") {
                    $tn = $el.Current.Name
                    if ($wantTab -eq "" -or $tn.ToLowerInvariant().Contains($wantTab)) {
                        $hasTextOrValue = $false
                        foreach ($p in $doc.GetSupportedPatterns()) {
                            if ($p.ProgrammaticName -match "Value|Text") { $hasTextOrValue = $true; break }
                        }
                        if ($hasTextOrValue) {
                            $targetDoc = $doc
                            $targetTab = $tn
                        }
                    }
                    break
                }
            }
            if ($targetDoc) { break }
        }
    }

    if (-not $targetDoc) {
        $tabNames = @()
        $tabCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::TabItem
        )
        $tabs = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tabCond)
        foreach ($t in $tabs) {
            if ($t.Current.Name.Length -gt 0) { $tabNames += $t.Current.Name }
        }
        if ($TabName -ne "") {
            Write-Json @{ success = $false; error = "No matching document found for tab filter"; availableTabs = $tabNames }
        } else {
            Write-Json @{ success = $false; error = "No document content found in Logos. Make sure a resource is open."; availableTabs = $tabNames }
        }
        exit
    }

    $text = Get-DocumentText $targetDoc
    if ($text.Length -eq 0) {
        Write-Json @{ success = $false; error = "Document found but no text content available" }
        exit
    }

    $pages = @([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($text)))

    if ($MaxPages -gt 1) {
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W32 {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
        $hwnd = $proc.MainWindowHandle
        [void][W32]::ShowWindow($hwnd, 9)
        Start-Sleep -Milliseconds 300
        [void][W32]::SetForegroundWindow($hwnd)
        Start-Sleep -Milliseconds 200
        # Windows may refuse to bring Logos forward (focus-stealing rules).
        # Page Down would then go to whatever window is in front, so stop
        # with the first page instead of sending keystrokes blind.
        if ([W32]::GetForegroundWindow() -ne $hwnd) {
            Write-Json @{ success = $true; tabName = $targetTab; pages = $pages; activated = $activated; scrollRefused = "NOT_FOREGROUND" }
            exit
        }
        # Focus the document panel itself so PGDN scrolls it, not whichever
        # control happened to hold keyboard focus.
        try { $targetDoc.SetFocus() } catch {}
        Start-Sleep -Milliseconds 300

        $prev = $text
        for ($pg = 1; $pg -lt $MaxPages; $pg++) {
            [System.Windows.Forms.SendKeys]::SendWait("{PGDN}")
            Start-Sleep -Milliseconds 400

            $newText = Get-DocumentText $targetDoc
            if ($newText.TrimStart().Length -eq 0) { break }
            if ($newText -eq $prev) { break }
            $pages += [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($newText))
            $prev = $newText
        }
    }

    Write-Json @{
        success = $true
        tabName = $targetTab
        pages = $pages
        activated = $activated
    }
} catch {
    Write-Json @{ success = $false; error = $_.Exception.Message }
}
`;

/**
 * Merge successive page captures into one text. Consecutive pages usually
 * overlap (PGDN scrolls slightly less than a viewport, and CEF panels
 * re-render shared content), so the shared region is detected and dropped
 * instead of duplicated.
 */
export function mergePages(pages: string[]): { text: string; pageCount: number } {
  const cleaned: string[] = [];
  for (const raw of pages) {
    const page = raw.trim();
    if (!page) continue;
    if (cleaned.length > 0 && cleaned[cleaned.length - 1] === page) continue;
    cleaned.push(page);
  }

  if (cleaned.length === 0) return { text: "", pageCount: 0 };

  let text = cleaned[0];
  for (let i = 1; i < cleaned.length; i += 1) {
    const next = cleaned[i];
    const overlap = findOverlap(text, next);
    text += overlap > 0 ? next.slice(overlap) : `\n\n${next}`;
  }
  return { text, pageCount: cleaned.length };
}

// Length of the longest suffix of `prev` that is also a prefix of `next`.
// Overlaps below the minimum are ignored to avoid false matches on short
// repeated phrases.
const MIN_OVERLAP_CHARS = 40;

function findOverlap(prev: string, next: string): number {
  const max = Math.min(prev.length, next.length);
  for (let length = max; length >= MIN_OVERLAP_CHARS; length -= 1) {
    if (prev.endsWith(next.slice(0, length))) return length;
  }
  return 0;
}

interface AutomationOutput {
  success: boolean;
  tabName?: string;
  pages?: string[];
  error?: string;
  availableTabs?: string[];
  activated?: boolean;
  scrollRefused?: string;
}

/**
 * Extract the result JSON from raw PowerShell stdout, tolerating warnings or
 * other noise printed before it (the result is always the last JSON line).
 * The script prints that line Base64-encoded (see Write-Json); a plain JSON
 * line is accepted too.
 */
export function parseAutomationOutput(rawOutput: string): AutomationOutput {
  const lines = rawOutput.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let line = lines[i].trim();
    if (!line.startsWith("{") && /^[A-Za-z0-9+/]+={0,2}$/.test(line)) {
      line = Buffer.from(line, "base64").toString("utf-8").trim();
    }
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as AutomationOutput;
      // ConvertTo-Json collapses a single-element array property in some
      // PowerShell versions; normalize pages back to an array.
      if (parsed.pages !== undefined && !Array.isArray(parsed.pages)) {
        parsed.pages = [parsed.pages as unknown as string];
      }
      return parsed;
    } catch {
      // Not the result line — keep scanning.
    }
  }
  throw new Error(`No JSON in PowerShell output. Raw: ${rawOutput.substring(0, 500)}`);
}

/**
 * Read text from an open resource panel in Logos Bible Software
 * using Windows UI Automation.
 *
 * @param tabName  - Optional partial tab name to match (e.g., "Guide for the Perplexed")
 * @param maxPages - Number of pages to read (1 = visible only, >1 = scroll)
 */
export async function readResourceText(
  tabName?: string,
  maxPages?: number,
  target: ReadTargetOptions = {},
): Promise<ResourceTextResult> {
  if (platform() !== "win32") {
    throw new Error("Resource text extraction requires Windows");
  }

  const pages = Math.max(1, Math.min(maxPages ?? 1, 50));

  // Unique per invocation (not just per process): concurrent tool calls must
  // not share a script path, or one call's cleanup unlinks the file while the
  // other call's PowerShell may not have read it yet.
  const scriptPath = join(tmpdir(), `logos-uia-${process.pid}-${randomUUID()}.ps1`);
  // The BOM makes Windows PowerShell 5.1 read the file as UTF-8; without it,
  // non-ASCII characters in the script are interpreted as ANSI.
  await writeFile(scriptPath, "\ufeff" + AUTOMATION_SCRIPT, "utf-8");

  const psArgs = [
    "-NoProfile", "-NoLogo", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", scriptPath,
    "-MaxPages", String(pages),
  ];
  // Attach the tab name with the `-Name:value` form (one argv token) so a
  // value beginning with "-" (e.g. "-MaxPages") cannot be misread as a
  // parameter name by PowerShell's binder. When no tab name is given the
  // parameter is omitted and the script's default ("") applies.
  if (tabName !== undefined && tabName !== "") {
    psArgs.push(`-TabName:${tabName}`);
  }
  if (target.exactTitle) {
    psArgs.push(`-ExactTitle:${target.exactTitle}`);
    psArgs.push(`-Activate:${target.activate ? 1 : 0}`);
  }

  let rawOutput = "";
  try {
    try {
      const { stdout } = await execFileAsync(
        "powershell",
        psArgs,
        {
          // Base + per-page budget: each page costs foreground/scroll delays.
          timeout: 30_000 + pages * 2_500,
          maxBuffer: 10 * 1024 * 1024,
          windowsHide: true,
        },
      );
      rawOutput = stdout;
    } catch (e: unknown) {
      if (e && typeof e === "object" && "stdout" in e) {
        rawOutput = (e as { stdout?: string }).stdout ?? "";
      }
      if (!rawOutput) {
        const stderr = e && typeof e === "object" && "stderr" in e ? (e as { stderr?: string }).stderr : "";
        const msg = e instanceof Error ? e.message : String(e);
        throw new Error(`PowerShell execution failed: ${msg}${stderr ? `\n${String(stderr).substring(0, 300)}` : ""}`);
      }
    }

    const result = parseAutomationOutput(rawOutput);

    if (!result.success) {
      const errMsg = (result.error && TARGET_ERRORS[result.error]) ?? result.error ?? "Unknown error reading resource text";
      if (result.availableTabs && result.availableTabs.length > 0) {
        throw new Error(`${errMsg}\nOpen tabs: ${result.availableTabs.join(", ")}`);
      }
      throw new Error(errMsg);
    }

    const decoded = (result.pages ?? []).map((b64) => Buffer.from(b64, "base64").toString("utf-8"));
    const merged = mergePages(decoded);
    if (merged.text.length === 0) {
      throw new Error("Document found but no text content available");
    }

    return {
      tabName: result.tabName ?? "",
      text: merged.text,
      charCount: merged.text.length,
      pageCount: merged.pageCount,
      ...(result.activated ? { activated: true } : {}),
      ...(result.scrollRefused === "NOT_FOREGROUND" ? { scrollRefused: "NOT_FOREGROUND" as const } : {}),
    };
  } finally {
    await unlink(scriptPath).catch(() => {});
  }
}
