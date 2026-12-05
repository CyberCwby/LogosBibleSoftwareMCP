# Logos Bible Software MCP Server + Socratic Bible Study Agent

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that connects [Claude Code](https://docs.anthropic.com/en/docs/claude-code) to [Logos Bible Software](https://www.logos.com/), plus a custom Socratic Bible study agent that uses these tools for guided theological dialogue.

## What This Does

- **40 MCP tools** that let Claude read Bible text, search Scripture, find curated cross-references, navigate Logos, access your notes/highlights/favorites/clippings, check reading plans and per-book progress, browse your reading history and passage lists, read your Sermon Builder sermons, explore word studies and factbook entries, search your library catalog, find which of your books cover a passage, open commentaries and lexicons, run cross-resource searches, capture Logos panels for vision reading, read panel text (macOS, or experimentally on Windows), report the page and verse each open panel shows (Windows), read the text of your highlights from the Notes panel and find their pages (Windows), normalize references, check what Logos is showing, and diagnose environment issues
- **3 MCP prompts** (`socratic-study`, `word-study`, `passage-overview`) and your **notebooks as MCP resources**, for any prompt- and resource-capable client
- **A Socratic Bible Study agent** that guides you through Scripture using questions (not lectures), welcoming any denominational background, with four questioning layers: Observation, Interpretation, Correlation, and Application
- **A QA Tool Tester agent** that systematically exercises all tools and produces a pass/fail/skip report

## Prerequisites

| Requirement | Details |
|-------------|---------|
| **macOS or Windows** | macOS uses the `open` command and AppleScript; Windows uses the registered `logos4:` protocol handler and `tasklist` |
| **Logos Bible Software** | macOS: `/Applications/Logos.app` (tested with v48); Windows: standard install under `%LOCALAPPDATA%Logos` (tested with v54). Verbum (the Catholic edition) is also supported (tested with v55 on Windows): it registers the same URL protocols and uses the same data layout under its own directory |
| **Node.js** | v20+ (better-sqlite3 12 no longer supports Node 18) |
| **Claude Code** | Anthropic's CLI tool ([install guide](https://docs.anthropic.com/en/docs/claude-code)) |
| **Biblia API Key** | Free key from [bibliaapi.com](https://bibliaapi.com/) |
| **Xcode Command Line Tools** | macOS only: `clang` is required to compile the window-capture helper used by `capture_panel_screenshot` (install: `xcode-select --install`) |
| **macOS permissions** | Screen Recording permission for your terminal app (System Settings → Privacy & Security → Screen Recording) is required for screenshots; Automation/Accessibility permission is prompted on first AppleScript use (detecting whether Logos is running) |

## Setup

### 1. Clone the repo

```bash
git clone https://github.com/robrawks/LogosBibleSoftwareMCP.git
cd LogosBibleSoftwareMCP
```

### 2. Install dependencies and build

```bash
cd logos-mcp-server
npm install
npm run build
cd ..
```

### 3. Get a Biblia API key

1. Go to [bibliaapi.com](https://bibliaapi.com/)
2. Sign up for a free account
3. Copy your API key

### 4. Create `.mcp.json` in the project root

```json
{
  "mcpServers": {
    "logos": {
      "command": "node",
      "args": ["logos-mcp-server/dist/index.js"],
      "env": {
        "BIBLIA_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

### 5. Create `.env` in the project root (optional, for development)

```
BIBLIA_API_KEY=your_api_key_here
```

### 6. Verify it works

```bash
claude
```

Once Claude Code starts, type `/mcp` to check that the "logos" server appears with 40 tools.

## Using with Claude Desktop or Cowork

The same server can be used with Claude Desktop or other MCP clients. Edit `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "logos": {
      "command": "node",
      "args": ["/Users/you/LogosBibleSoftwareMCP/logos-mcp-server/dist/index.js"],
      "env": {
        "BIBLIA_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

Use an **absolute path** in `args` — relative paths only resolve when the client is launched from the repo root, which is not guaranteed for desktop apps. The same absolute-path rule applies to any MCP client (Claude Code's `.mcp.json` works with relative paths only because it is loaded from the project root).

## Available Tools

### Bible Text & Reading
Tools for retrieving, reading, and comparing Bible text

| Tool | What it does |
|------|-------------|
| `get_bible_text` | Retrieves passage text (LEB default; also KJV, ASV, DARBY, YLT, WEB); `bibles` compares 2-5 versions side by side |
| `get_passage_context` | Gets a passage with surrounding verses for context (a whole chapter is returned as-is, and says so) |
| `normalize_reference` | Validates a reference and returns it in canonical, Logos link, Biblia and Logos raw-reference form (offline) |
| `compare_passages` | Compares two Bible references for overlap, subset, or ordering |
| `get_available_bibles` | Lists all Bible versions available for text retrieval |

### Navigation & UI
Tools that open things in the Logos desktop app

| Tool | What it does |
|------|-------------|
| `navigate_passage` | Opens a passage in the Logos UI (in your most-used Bible, or one you name), and confirms it opened |
| `open_word_study` | Opens Bible Word Study on a Greek, Hebrew or English word, and confirms it opened |
| `open_factbook` | Opens a Factbook entry for a person, place, event, or topic; confirms it opened; lists the choices when a name matches several entries |
| `open_resource` | Opens a specific commentary, lexicon, or other resource in Logos at a passage or at a printed page (`page`, e.g. `85` or `xiv`), and confirms it opened |
| `open_guide` | Opens a Passage Guide or Exegetical Guide for a passage, or a Topic Guide for a topic, and confirms it opened |
| `get_logos_state` | Checks whether Logos is running and lists its open window titles (macOS and Windows) |
| `capture_panel_screenshot` | Navigates Logos and captures the window as an image for AI vision (macOS and Windows) |
| `read_panel_text` | macOS only: reads the text of the open resource panel by selecting and copying it |
| `read_resource_at` | macOS only: opens a resource at a passage and returns its text in one step |
| `get_resource_text` | Windows only, experimental: reads the visible text of a resource panel through UI Automation. The panel is chosen through the COM API (the active resource panel, or `resource_id` / `tab_name`), its hidden tab is brought forward if needed (no keystrokes), and the result names the resource and its page/Bible range before and after |
| `get_panel_locations` | Windows only, read-only: lists each open panel with its resource IDs and current page, Bible reference and bibliographic data, through the Logos COM API |
| `read_notes_panel` | Windows only, read-only: reads the entries the Notes panel has rendered (highlight text, notes, course answers), matches them to the notes database and caches the highlight text |
| `refresh_notes_panel_cache` | Windows only: scrolls the Notes panel with the mouse wheel (moves the cursor) to cache highlight text in bulk; needs `confirm: true` |
| `get_highlight_page` | Windows only: opens highlights or notes at their position and reads the printed page through the COM API (moves a resource panel) |

**How opens are confirmed.** `navigate_passage`, `open_resource`, `open_guide`, `open_factbook`, `open_word_study` and `search_all` watch Logos's own history (`history.db`) after sending the link. The reply says the item opened, that Logos was already showing it, that Logos recorded nothing but visited that location within the last day (its tab is most likely still open: Logos records no visit when it switches to an open tab; where the window title names it, the reply says Logos is showing it), or that Logos did not confirm it (usually because Logos is busy). On macOS a link that is not confirmed is sent once more, which fills in a guide that opened as an empty tab on the first try. On a Logos version without `history.db`, they report that the link was sent, as before.

**Opening at a page.** `open_resource` takes `page` (a page label as printed: `85`, `xiv`) instead of `reference`; passing both is an error. The page link was verified on Logos 55 (Windows) only. A new history row confirms that the resource opened, not where, so for a page the reply also says whether Logos's history records that page (`Reference=page.<label>`), and cautions when it records another location, as happens for a resource without page numbers (`get_resource_references` lists `page` for those that have them). Without history the reply says the page is not confirmed. When the desktop app is unavailable the resource opens in the web app without the page, and the reply says so: there is no verified web-app page link.

**Where am I reading?** `get_panel_locations` (Windows) asks the running Logos, through its COM API (`LogosBibleSoftware.Launcher`), what each open panel shows. It changes nothing on screen. For a resource panel it returns the panel's own resource ID (from the file name, e.g. `cpc-heb`), the catalog ID(s) it maps to through `ResourceManager.db` (e.g. `LLS:29.63.4`; a few file names are shared, so all candidates are listed), every reference Logos reports, and the convenience fields `page` (`85`, `xiv`), `pageRef` (`Page.p 85`), `bible` and `biblio`. Use it to cite the page or verse you are reading, or to reopen a book at the same page with `open_resource`. Filters: `kind` (e.g. `Resource`), `active_only`; `format: "json"` for the records. Some resources have no page numbers and report no page. On macOS and Linux it reports that it needs the Windows COM API.

**Highlight text.** Logos stores a highlight's position (resource, offset, length) but never its text. The Notes panel shows the text, so on Windows `read_notes_panel` reads what that panel has rendered (about 100 entries around where it is scrolled) through UI Automation, sending no input, and matches each entry to Logos's notes database: by resource (its abbreviation, or for books without one the abbreviation Logos generates from the title, e.g. `QHA:BSE`), then in the panel's order (newest modified first, ties by newest note ID) by text length, or for notes and course answers by their own text. Pairs that only fit by position are marked uncertain. Every highlight text read goes into a cache (`%LOCALAPPDATA%\logos-mcp\cache\highlight-cache.json`, or `LOGOS_MCP_HIGHLIGHT_CACHE`), the server's own file; `get_highlight_text` answers from it and says how many matching highlights are not cached yet. The panel cuts long highlights at about 900 characters (marked truncated). `refresh_notes_panel_cache` fills the cache in one go by scrolling the panel with real mouse-wheel input, the only input that scrolls it, so it moves the cursor (and puts it back after each step) and needs Logos visible with the Notes tab showing; it takes `confirm: true`, and `x`/`y` if the automatic point misses the list. `get_highlight_page` opens highlights or notes at their exact position (`logosres:<id>;off=<offset>`, verified on Logos 55) and reads the page through the COM API, moving a resource panel for each; resources without page numbers are skipped.

### Search & Discovery
Tools for searching Bible text and library resources

| Tool | What it does |
|------|-------------|
| `search_bible` | Searches Bible text for words, phrases, or topics |
| `get_cross_references` | Curated cross-references from the openbible.info dataset when downloaded (see below); otherwise related passages by key terms |
| `scan_references` | Finds Bible references embedded in arbitrary text |
| `search_all` | Runs a search across ALL resources in your library (not just Bible text) in Logos's Search panel, and confirms it opened |

### Library & Resources
Tools for browsing your owned library catalog

| Tool | What it does |
|------|-------------|
| `get_library_catalog` | Searches your owned resources (commentaries, lexicons, etc.) by type, author, or keyword |
| `get_resource_types` | Shows a summary of resource types and counts in your library |
| `find_passage_resources` | Lists the commentaries, study Bibles and other books you own that cover a passage (filter by kind and commentary purpose) |
| `get_resource_references` | Lists the reference types (bible, page, vnp, headwords…) a resource is indexed by, and its Bible coverage |

**Opening your commentaries on a passage.** Ask "open my exegetical commentaries on John 5:14": the assistant calls `find_passage_resources` (`passage: "John 5:14"`, `kind: "commentary"`, `purpose: "exegetical"`) and then `open_resource` for each book you choose. Results are ordered commentaries first, then by how often you open each book — not by your Passage Guide prioritization list, which Logos keeps on Faithlife's servers rather than on disk.

### Personal Study Data
Tools for accessing your notes, highlights, favorites, reading plans and history

| Tool | What it does |
|------|-------------|
| `get_user_notes` | Reads your study notes and course-activity answers (`kind` filter); `format: "json"` adds each note's kind, its text as Markdown with links kept, and the resource and offset it is anchored to |
| `get_highlight_text` | The text of your highlights, from the cache `read_notes_panel` fills; filter by resource, passage, words or note IDs; reports how many matching highlights are not cached yet |
| `get_user_highlights` | Reads your highlights: style, resource, the passage covered, and date; `group_by` counts them by style or resource |
| `get_clippings` | Reads your saved clippings (excerpt text you clipped from resources) |
| `get_favorites` | Lists your saved favorites/bookmarks |
| `get_reading_progress` | Shows your reading plans: sessions read, next reading, days behind schedule |
| `get_resource_reading_progress` | Shows how far you've read in each book (percent, last read) |
| `get_reading_history` | Lists what you've opened in Logos recently, newest first |
| `get_passage_lists` | Lists your saved passage lists and their passages |
| `get_sermons` | Lists your Sermon Builder sermons, with optional text search |
| `get_sermon` | Returns one sermon as Markdown, outline preserved |

### Study Workflows
Tools for structured study paths

| Tool | What it does |
|------|-------------|
| `get_study_workflows` | Lists available study workflow templates and active instances |

### System & Diagnostics
Tools for troubleshooting and verifying your setup

| Tool | What it does |
|------|-------------|
| `diagnose` | Checks Logos data paths, database availability, and API configuration |

### Structured output

Every tool that reads your Logos data (notes, highlights, clippings, favorites, reading plans and progress, history, passage lists, workflows, library catalog, resource types, passage resources) accepts `format: "json"`. JSON mode returns the underlying records — readable *and* raw Logos references, ISO dates, resource IDs and titles — for building reading plans or feeding other tools, and allows a `limit` of up to 1,000. A `limit` of zero or less means the tool's default, never "no limit". A store your Logos version doesn't have comes back as `null`.

### Curated cross-references

`get_cross_references` prefers the [openbible.info cross-reference dataset](https://www.openbible.info/labs/cross-references/) (about 340,000 community-voted verse links, Creative Commons Attribution licence). It is not in the repository; download and convert it once:

```bash
cd logos-mcp-server
npm run fetch-xrefs   # writes data/cross-references.tsv.gz (git-ignored)
```

With the file present the tool works offline, needs no API key, aggregates every verse of a chapter or range, and lists the targets with the most votes first. Votes measure how many users found a link helpful, not scholarly weight. The dataset covers the 66-book Protestant canon only. Without it, or when `key_terms` is passed, the tool falls back to Biblia keyword search. See `logos-mcp-server/data/README.md` for the file format and attribution.

### Prompts and notebook resources

The server also exposes MCP **prompts**, so the guided workflows run from any prompt-capable client (Claude Desktop, Cursor, LM Studio…), not just the Claude Code agent:

| Prompt | Argument | What it does |
|--------|----------|-------------|
| `socratic-study` | `passage` | Observation → interpretation → correlation → application, one question at a time |
| `word-study` | `word` | Original-language term, semantic range, key passages, word-study fallacies to avoid |
| `passage-overview` | `passage` | Text, context, cross-references, your notes and highlights, and the books you own on it |

Your Logos notebooks are exposed as **resources** at `logos://notebooks/{notebookId}`: listing them shows each notebook with its note count, and reading one returns every note in it (up to 500) as Markdown with its anchored passage. Without Logos data the list is empty and a read explains what to check.

### Web-app fallback

When the Logos desktop app is not running, the UI tools (`navigate_passage`, `open_resource`, `open_guide` for a Bible passage, `open_factbook`, `open_word_study`, `search_all`) open the same target in the Logos web app in your default browser (passages and resources through `ref.ly`, the rest on `app.logos.com`). Set `LOGOS_MODE` in the server `env` to choose:

- `auto` (default): the desktop app when Logos is running, otherwise the web app
- `desktop`: never the web app; the tools reply that Logos is not running
- `web`: always the web app

Web-app opens are not confirmed through Logos's history the way desktop opens are. What each one does (checked in a signed-in browser, December 2026):

| Tool | Web target |
|---|---|
| `open_resource` | Opens the book at the reference in the web app (`ref.ly/logosres/…`) |
| `navigate_passage` | Opens the passage on biblia.com (`ref.ly/…`), not in the web app |
| `search_all` | Opens the web app's search |
| `open_factbook` | Opens the web app's Factbook search for the topic; choose the entry from the results |
| `open_guide`, `open_word_study` | The web app can't open these from a link: it opens Guided study, and the reply says which guide to choose and what to enter |

A Topic Guide has no web equivalent. On Linux, where there is no desktop Logos, these tools work only through the web app.

## Using the Socratic Bible Study Agent

Start Claude Code in the project directory, then:

```
/agent socratic-bible-study
```

The agent will ask what you want to study and guide you through Scripture using the Socratic method. It's tradition-neutral -- it works with any denominational background and presents multiple perspectives where Christians disagree. It guides you through four layers:

1. **Observation** - "What does the text say?"
2. **Interpretation** - "What does the text mean?"
3. **Correlation** - "How does this relate to the rest of Scripture?"
4. **Application** - "What does this mean for us?"

### Example session starters

- "Let's study Romans 8:28-30"
- "I want to do a word study on 'justification'"
- "What does the Bible teach about grace?"
- "Walk me through Psalm 23"

## Project Structure

```
LogosBibleSoftwareMCP/
├── .claude/
│   └── agents/
│       ├── socratic-bible-study.md    # Socratic agent definition
│       └── tool-tester.md            # QA agent for testing the tools
├── .mcp.json                          # MCP server config (you create this)
├── .env                               # API key (you create this)
├── logos-mcp-server/
│   ├── package.json
│   ├── tsconfig.json
│   ├── src/
│   │   ├── index.ts                   # MCP server entry point (40 tools, 3 prompts, notebook resources)
│   │   ├── cli.ts                     # Diagnose CLI entry point
│   │   ├── config.ts                  # Paths, API config, constants
│   │   ├── types.ts                   # Shared TypeScript types
│   │   ├── services/
│   │   │   ├── reference-parser.ts    # Bible reference normalization
│   │   │   ├── logos-books.ts         # Logos book numbers and raw references
│   │   │   ├── biblia-api.ts          # Biblia.com REST API client
│   │   │   ├── logos-urls.ts          # Links the UI tools send to Logos
│   │   │   ├── logos-app.ts           # Launching links; is Logos running
│   │   │   ├── logos-web.ts           # Logos web-app links (LOGOS_MODE fallback)
│   │   │   ├── cross-references.ts    # Curated openbible.info cross-references
│   │   │   ├── ui-automation-reader.ts # Windows UI Automation panel text (get_resource_text)
│   │   │   ├── resource-panel-text.ts # Chooses the panel for get_resource_text through the COM API
│   │   │   ├── panel-locations.ts     # Open panels and their locations via the Logos COM API (Windows)
│   │   │   ├── notes-panel.ts         # Highlight text from the Notes panel, its cache, and highlight pages (Windows)
│   │   │   ├── knowledge-lookup.ts    # Factbook names -> knowledge-base IDs
│   │   │   ├── db.ts                  # Shared read-only SQLite helpers
│   │   │   ├── sqlite-reader.ts       # Read-only Logos SQLite access
│   │   │   ├── study-data.ts          # Reading plans, progress, history, passage lists
│   │   │   ├── catalog-reader.ts      # Library catalog search and passage coverage (catalog.db)
│   │   │   └── screenshot-capture.ts  # macOS window capture
│   │   └── utils/                     # clippings.ts (blob decoding), output.ts (json format), rich-text.ts (note text to Markdown), strip-markup.ts, tool-text.ts
│   ├── scripts/                       # fetch-cross-references.mjs (npm run fetch-xrefs)
│   ├── data/                          # cross-references.tsv.gz once downloaded
│   ├── tests/                         # Vitest suite; helpers/ builds fixture databases and runs the server over stdio
│   └── dist/                          # Built output (after npm run build)
```

Run the tests with `cd logos-mcp-server && npm test`. They use fixture databases, so they don't need Logos or a Biblia API key.

## How It Works

The MCP server integrates with Logos through four channels:

- **Biblia API** - Retrieves Bible text and search results via the free REST API from Faithlife (same company as Logos)
- **URL schemes** - Opens passages, resources, guides and Factbook entries in the Logos app using `logosres:` and `logos4:` links (via `open` on macOS, the registered protocol handler on Windows); see [Logos Link Style](#logos-link-style)
- **SQLite databases** - Reads your personal data (notes, highlights, favorites, workflows, reading plans and progress, history, passage lists), the library catalog and its passage coverage, and Logos's history to confirm opens, directly from the Logos local database files (read-only access, never modifies your data)
- **Screen capture + vision** - Captures Logos windows so AI can read content displayed in the app UI when direct DB text access is unavailable

## Logos Data Path

The server auto-detects your Logos data by scanning for the per-install instance directory:

```
macOS:    ~/Library/Application Support/Logos4/Documents/<instance-id>/
Windows:  %LOCALAPPDATA%\Logos\Documents\<instance-id>\
```

Verbum installs are detected automatically when no Logos directory exists (`%LOCALAPPDATA%\Verbum` on Windows, `~/Library/Application Support/Verbum` on macOS).
### Reading resource text (macOS)

Logos resource files are encrypted and the reader panel exposes no accessibility tree, so text is read through the app itself: `read_panel_text` drag-selects the visible panel, copies it and returns the text plus the citation Logos attaches; `pages` scrolls and reads several screens (overlaps removed). `read_resource_at` does the whole thing in one call: open a resource at a passage, wait, read. Every "opens the Logos UI" tool (navigate_passage, open_resource, open_guide, search_all, open_word_study, open_factbook) can be followed by `read_panel_text` to get what it opened as text. Requires Accessibility permission for the host app and an uncovered Logos window.

**Calibration.** The text area is located by fixed offsets from the panel edges (defaults measured on Logos v48: 165 px from the top for tab bar + toolbar + locator bar, 20 left, 40 right for the scrollbar, 10 bottom). If reads come back empty or start with toolbar labels — a different Logos version, hidden locator bar, larger UI scale — set `LOGOS_PANEL_TEXT_OFFSETS="top,left,right,bottom"` in the server `env` (e.g. `"130,20,40,10"`). `LOGOS_SIDEBAR_WIDTH` (default 60) is the icon sidebar skipped when no panel window can be told apart from the main window. Run with `LOGOS_DEBUG=1` to see the drag rectangle actually used.

### Your own Logos documents

These tools read the documents you create in Logos (read-only): `get_sermons` / `get_sermon` (Sermon Builder sermons, rendered as Markdown with headings, bullets, quoted passages and their references, plus series, preaching occasions and tags), `get_reading_progress` (reading plans with schedule and progress) and `get_passage_lists` (curated reference lists). They live in `Documents/<profile>/Documents/{Sermon,ReadingPlan,PassageList}/`.

### Licensed vs. unlicensed resources

The Logos catalog also lists titles that are only available for purchase or preview. `get_library_catalog` and `get_resource_types` return **licensed resources only** by default (catalog `Availability = 2`, which matches the resource files actually downloaded); pass `licensed_only: false` to include the rest, which are flagged *not licensed*. Both tools also accept `language` (ISO code such as `es`, `en`, `grc`, `he`). `find_passage_resources` always lists licensed resources only, since a title you do not own cannot be opened.

A `type` filter given as a label (`Book`, `Commentary`, `Greek Lexicon`) matches exactly the resources `get_resource_types` counts under that label; a raw dotted type, or part of one (`text.monograph.commentary`), matches every type containing it.

### Default Bible and Spanish references

Bible-text tools default to the Lexham English Bible (LEB). Set `LOGOS_DEFAULT_BIBLE` in the `env` block to change it (e.g. `"LOGOS_DEFAULT_BIBLE": "RVR60"` for Reina-Valera 1960; run `get_available_bibles` for the codes). References are accepted with English or Spanish book names and common abbreviations (`Romans 8:28`, `Romanos 8:28`, `Ro 8:28`, `1 Co 1:4-9`, `1 Sam 3:1`, `II Cor 5:17`, `Sal 23`), accents and periods optional.

Each Logos install uses a randomly named instance directory (e.g. `a3wo155q.w14`); detection prefers the directory containing `LibraryCatalog/catalog.db`, so there is no fixed path to configure. If your Logos data lives at a non-standard path, the `LOGOS_DATA_DIR` and `LOGOS_CATALOG_DIR` environment variables remain available as manual overrides (set them in `.mcp.json`). The library catalog lives under `Data/` (not `Documents/`) — set `LOGOS_CATALOG_DIR` if your catalog path differs:

```json
{
  "mcpServers": {
    "logos": {
      "command": "node",
      "args": ["logos-mcp-server/dist/index.js"],
      "env": {
        "BIBLIA_API_KEY": "your_key",
        "LOGOS_DATA_DIR": "/path/to/your/Logos4/Documents/xxxx.w14",
        "LOGOS_CATALOG_DIR": "/path/to/your/Logos4/Data/xxxx.w14"
      }
    }
  }
}
```

### Focus behavior on Windows

On Windows, Logos/Verbum brings itself to the foreground every time a navigation command is dispatched. By default the server hands focus back to the window you were working in about a second later, so navigation and screenshot tools can run while you keep working (the Logos window still flashes briefly — that activation can't be suppressed). If you prefer the stock behavior where Logos comes to the foreground and stays there, set:

```json
"env": {
  "LOGOS_RESTORE_FOCUS": "false"
}
```

The `diagnose` tool reports which mode is active. This setting has no effect on macOS.

### Windows requirements & limitations

The Windows navigation, screenshot, and window-title support works out of the box for a normal desktop user — Windows 10/11 (which current Logos/Verbum requires anyway), no admin rights, and no permission prompts (Windows has no equivalent of macOS's Screen Recording consent). The helpers target Windows PowerShell 5.1, which ships with every Windows 10/11 install. Known limitations:

- **Managed/corporate machines**: a Group Policy–enforced PowerShell execution policy, or WDAC/AppLocker constrained language mode, blocks the helper scripts (they compile small C# shims via `Add-Type`). Navigation still works — dispatch falls back to `rundll32` without focus restore — but `capture_panel_screenshot` and window titles will fail.
- **Elevation mismatch**: if Logos/Verbum runs "as administrator" while the MCP server does not, Windows UIPI blocks both window capture and focus restore toward the elevated window. Run both at the same elevation (normally, neither elevated).
- **Interactive session required**: running the server from a service, scheduled task, or SSH session that has no access to the interactive desktop cannot see or manipulate windows.
- **Minimized window**: a minimized Logos window cannot be captured; the tool returns an explicit error asking for the window to be restored (un-minimized) first.

## Link formats

The UI tools open things in Logos by handing it the same semicolon-style links Logos itself produces with *Copy location*. These forms were verified on Logos 54 (Windows), Verbum 55 (Windows) and Logos 53 (macOS):

| Tool | Link sent |
|---|---|
| `navigate_passage` | `logosref:Bible.<ref>` (the preferred Bible), or `logosres:<resource>;ref=bible.<ref>` when a Bible is named |
| `open_resource` | `logosres:<resource>;ref=bible.<ref>`, or `logosres:<resource>;ref=Page.p%20<label>` for a page (Windows, Logos 55; unverified on macOS) |
| `open_guide` | `logos4:Guide;t=<title>;ref=<ref or ID>` |
| `open_word_study` | `logos4:Guide;t=Bible%20Word%20Study;lemma=lbs%2F<lang>%2F<word>` |
| `open_factbook` | `logos4:Factbook;ref=<ID>` |
| `search_all` | `logos4:Search;kind=AllSearch;q=<query>;syntax=v2`, or `kind=Bible` / `kind=Books` |

Three details matter if you build links yourself. Spaces must be encoded as `%20`: Logos does not read `+` as a space, so `t=Passage+Guide` fails to load. The slashes in a word-study lemma must be escaped, or the study opens empty. And the older `logos4:///Bible/...` slash-path links bring the app forward without navigating anywhere, which is why the server no longer sends them.

Factbook entries and Topic Guides open by knowledge-base ID (for example `bk.#Moses`). The server looks names up in Logos's own index, `Data/<instance-id>/AutoComplete/AutoComplete.db`, which Logos builds the first time it runs. Logos does not report an ID that does not exist: its Factbook simply keeps showing the previous entry. The server therefore checks an ID against the index and warns when it is not listed, or when the entry Logos reports is not a name of the requested ID.

After opening something, each tool waits up to 8 seconds for the matching row to appear in Logos's history and reports what Logos actually opened. Bible and Books searches reuse whatever resource scope you last chose in that search tab.

### Logos book numbers

Logos numbers Bible books its own way in stored references: Genesis–Malachi are 1–39, the deuterocanon 40–60, and Matthew–Revelation 61–87 (so `bible.66.8.28` is Romans 8:28). Notes and highlights are labeled with that numbering, including the deuterocanonical books (Tobit 40 through the Epistle to the Laodiceans 60), whose order was verified against Verbum 55.

The `passage` filter of `get_user_notes` and `get_user_highlights` matches on those numbers as well, down to chapter and verse: `John` returns what is anchored in John's Gospel and never 1 John, `Romans 8` only what is anchored in that chapter, and `Romans 8:28-30` anything whose anchor overlaps those verses.

## Troubleshooting

**Quick diagnostic check** - Run `cd logos-mcp-server && npm run diagnose` to verify all data paths, databases, and API configuration before launching Claude Code.

**"BIBLIA_API_KEY is not set"** - Get a free key at [bibliaapi.com](https://bibliaapi.com/) and add it to the `env` block in `.mcp.json`. Bible-text tools need it, but Logos-local tools (notes, highlights, clippings, library catalog) work without it.

**Biblia API caching and retries** - Bible text and reference parses never change for a given version and passage, so they are kept on disk (Windows: `%LOCALAPPDATA%\logos-mcp\cache\bible-text`; macOS: `~/Library/Caches/logos-mcp/bible-text`; set `LOGOS_MCP_BIBLE_CACHE` to another directory, or to an empty value to turn it off). Every request is also cached in memory for 5 minutes. Requests time out after 15 seconds and are retried twice with backoff on network errors, timeouts, 429 (honouring `Retry-After` up to 20 seconds) and 5xx; other 4xx answers (such as 404 for a verse past the end of a chapter) are not retried.

**"Database not found"** - Logos isn't installed, or your data is at a non-standard path. Locate your databases (macOS: `find ~/Library/Application\ Support/Logos4 -name "*.db" -maxdepth 5`; Windows PowerShell: `Get-ChildItem $env:LOCALAPPDATA\Logos -Recurse -Filter *.db`) and set `LOGOS_DATA_DIR`.

**Screenshot tool fails** - Check that your terminal app has Screen Recording permission (System Settings → Privacy & Security → Screen Recording) and that Xcode Command Line Tools are installed (`xcode-select --install`).

**Tools don't appear in `/mcp`** - Restart Claude Code. The MCP server is loaded at startup from `.mcp.json`.

**Logos doesn't open passages** - Make sure Logos Bible Software is running before using the navigation tools. The link forms the server sends are listed under [Link formats](#link-formats). If a tool replies that "Logos did not confirm opening it", Logos is probably busy (still starting or indexing): a link can then start a second `Logos.exe` that opens nothing — wait until Logos responds, end the extra process, and try again.

**"Logos's lookup table was not found"** - `open_factbook` and Topic Guides find entries in `AutoComplete.db`, which Logos builds when it first runs. Open Logos once and let it finish starting, or pass a knowledge-base ID such as `bk.#Moses` directly.

**Book content is encrypted in local resource files** - Use `capture_panel_screenshot` to let AI read what is visible in Logos, and use `get_clippings` for text you've explicitly clipped/highlighted.

## Limitations

- **Word study** - `open_word_study` studies the word exactly as given (`lemma=lbs/<el|he|en>/<word>`): Greek and Hebrew must be in their own script, and a transliteration such as `agape` is studied as an English word. Verified on Verbum 55 (Windows). Other forms (`ref=` with `g:agape`, `q=g:agape`, `lemma.lbs/grc/ἀγάπη`, `en:healing`) open the guide empty on Logos 54.
- **Bible and Books search** - `search_all` with `kind: "bible"` or `"books"` reuses the resource scope last chosen in that Logos search tab, so results may be limited to it.
- **Sermon Starter Guide** - opens via link, but without the requested theme: Logos ignores the subject in the link.
- **Windows** - `read_panel_text` and `read_resource_at` are macOS only (they drive the mouse and clipboard through macOS APIs); on Windows, `get_resource_text` reads the visible panel text through UI Automation instead (experimental: ~2000 characters per page, no structure, and `max_pages` > 1 brings Logos to the front and scrolls). Everything else works on Windows, including `get_logos_state` window titles and `capture_panel_screenshot`; `get_panel_locations` is Windows only.

## License

MIT
