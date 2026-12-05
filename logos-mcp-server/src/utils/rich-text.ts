import { decodeEntities } from "./strip-markup.js";

/**
 * Logos note rich text (ContentRichText, a XAML-like fragment) to Markdown,
 * keeping the words exactly: paragraphs become lines, list items "- " lines,
 * UriLink/Hyperlink elements Markdown links, LineBreak a line break. Styling
 * (fonts, bold, colour) is dropped.
 *
 * A small tokenizer reads the fragment instead of an XML parser: the input is
 * Logos's own local data, but DOCTYPE and ENTITY declarations are refused
 * outright rather than interpreted, and only the five XML entities and
 * numeric character references are decoded.
 */

interface Tag {
  kind: "open" | "close" | "self";
  name: string;
  attrs: Record<string, string>;
}

type Token = Tag | { kind: "text"; text: string };

const TAG = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;
const ATTR = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function tokenize(rich: string): Token[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(rich)) {
    throw new Error("Refusing rich text with a DOCTYPE or ENTITY declaration.");
  }
  const tokens: Token[] = [];
  let i = 0;
  while (i < rich.length) {
    const lt = rich.indexOf("<", i);
    if (lt === -1) {
      tokens.push({ kind: "text", text: decodeEntities(rich.slice(i)) });
      break;
    }
    if (lt > i) tokens.push({ kind: "text", text: decodeEntities(rich.slice(i, lt)) });
    if (rich.startsWith("<!--", lt)) {
      const end = rich.indexOf("-->", lt + 4);
      i = end === -1 ? rich.length : end + 3;
      continue;
    }
    if (rich.startsWith("<?", lt)) {
      const end = rich.indexOf("?>", lt + 2);
      i = end === -1 ? rich.length : end + 2;
      continue;
    }
    TAG.lastIndex = lt;
    const m = TAG.exec(rich);
    if (!m) {
      // A stray "<" in text: keep it as text.
      tokens.push({ kind: "text", text: "<" });
      i = lt + 1;
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of m[3].matchAll(ATTR)) attrs[a[1]] = decodeEntities(a[2] ?? a[3] ?? "");
    const name = m[2].includes(":") ? m[2].slice(m[2].indexOf(":") + 1) : m[2];
    tokens.push({ kind: m[1] ? "close" : m[4] ? "self" : "open", name, attrs });
    i = TAG.lastIndex;
  }
  return tokens;
}

const BLOCKS = new Set(["Paragraph", "ListItem", "List", "Section", "Table", "TableRowGroup", "TableRow", "TableCell", "BlockUIContainer"]);

/**
 * Converts Logos rich text to Markdown.
 *
 * @param rich - ContentRichText from notestool.db.
 * @returns Markdown, or an empty string for empty input.
 * @throws For input with a DOCTYPE or ENTITY declaration.
 */
export function richTextToMarkdown(rich: string | null | undefined): string {
  if (!rich) return "";
  const lines: string[] = [];
  let line = "";
  let started = false; // whether the current line has a list prefix to keep
  const listStack: number[] = []; // nesting depth of ListItems
  const links: Array<{ uri: string | null; start: number }> = [];

  const flush = () => {
    if (started || line.trim().length > 0) lines.push(line.replace(/\s+$/, ""));
    line = "";
    started = false;
  };
  const indent = () => "  ".repeat(Math.max(0, listStack.length - 1));

  for (const t of tokenize(rich)) {
    if (t.kind === "text") {
      // Whitespace between XAML elements is formatting, not content.
      if (t.text.trim().length > 0) line += t.text.replace(/[\r\n]+/g, " ");
      continue;
    }
    const { name } = t;
    if (name === "Run") {
      if (t.kind !== "close" && t.attrs.Text !== undefined) line += t.attrs.Text;
      continue;
    }
    if (name === "LineBreak") {
      if (t.kind !== "close") {
        lines.push(line.replace(/\s+$/, ""));
        line = listStack.length > 0 ? `${indent()}  ` : "";
        started = listStack.length > 0;
      }
      continue;
    }
    if (name === "UriLink" || name === "Hyperlink") {
      if (t.kind === "open") {
        links.push({ uri: t.attrs.Uri ?? t.attrs.NavigateUri ?? null, start: line.length });
      } else if (t.kind === "close") {
        const link = links.pop();
        if (link?.uri) {
          const inner = line.slice(link.start);
          line = `${line.slice(0, link.start)}[${inner}](${link.uri.replace(/ /g, "%20")})`;
        }
      }
      continue;
    }
    if (name === "ListItem") {
      if (t.kind === "open") {
        flush();
        listStack.push(1);
        line = `${indent()}- `;
        started = true;
      } else if (t.kind === "close") {
        flush();
        listStack.pop();
      }
      continue;
    }
    if (name === "Paragraph") {
      if (t.kind === "open") {
        // The first paragraph of a list item continues the "- " line.
        if (!(started && line.trim() === "-")) {
          flush();
          if (listStack.length > 0) {
            line = `${indent()}  `;
            started = true;
          }
        }
      } else {
        flush();
      }
      continue;
    }
    if (BLOCKS.has(name)) {
      flush();
      continue;
    }
    // Other inline elements (Bold, Italic, Span, Underline...): content only.
  }
  flush();
  return lines.join("\n").trim();
}

/** Comparison form of note text: Markdown links reduced to their text, list markers dropped, NFC, whitespace collapsed. */
export function plainComparable(s: string): string {
  return s
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*- /gm, "")
    .normalize("NFC")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
}
