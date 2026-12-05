import { describe, it, expect } from "vitest";
import { richTextToMarkdown, plainComparable } from "../src/utils/rich-text.js";

describe("richTextToMarkdown", () => {
  it("returns an empty string for empty input", () => {
    expect(richTextToMarkdown(null)).toBe("");
    expect(richTextToMarkdown("")).toBe("");
  });

  it("joins runs in a paragraph and puts paragraphs on their own lines", () => {
    const rich =
      '<Paragraph FontSize="11"><Run Text="Prophecy " /><Run FontWeight="Bold" Text="after" /><Run Text=" the event" /></Paragraph>' +
      '<Paragraph><Run Text="Second line" /></Paragraph>';
    expect(richTextToMarkdown(rich)).toBe("Prophecy after the event\nSecond line");
  });

  it("keeps a Logos link as a Markdown link, encoding spaces", () => {
    const rich = '<Paragraph><UriLink Uri="logosres:wstmnstrdcxpndd;ref=Page.p 148;off=3452"><Run Text="history of salvation"/></UriLink></Paragraph>';
    expect(richTextToMarkdown(rich)).toBe("[history of salvation](logosres:wstmnstrdcxpndd;ref=Page.p%20148;off=3452)");
  });

  it("writes list items as '- ' lines", () => {
    const rich =
      '<Paragraph><Run FontSize="11" Text="Four Common Hebrew words for God:"/></Paragraph>' +
      '<List Kind="Disc"><ListItem><Paragraph><Run Text="Elohim"/></Paragraph></ListItem>' +
      '<ListItem><Paragraph><Run Text="YHWH"/></Paragraph></ListItem></List>';
    expect(richTextToMarkdown(rich)).toBe("Four Common Hebrew words for God:\n- Elohim\n- YHWH");
  });

  it("indents a second paragraph inside a list item and nested items", () => {
    const rich =
      "<List><ListItem><Paragraph><Run Text=\"one\"/></Paragraph><Paragraph><Run Text=\"more\"/></Paragraph>" +
      "<List><ListItem><Paragraph><Run Text=\"inner\"/></Paragraph></ListItem></List></ListItem></List>";
    expect(richTextToMarkdown(rich)).toBe("- one\n  more\n  - inner");
  });

  it("decodes entities and keeps apostrophes and Greek or Hebrew exactly", () => {
    const rich = `<Paragraph><Run Text="God&apos;s love &amp; ours: ἀγάπη, חֶסֶד" /><Run Text='He"s' /></Paragraph>`;
    expect(richTextToMarkdown(rich)).toBe('God\'s love & ours: ἀγάπη, חֶסֶדHe"s');
  });

  it("turns a LineBreak into a new line", () => {
    expect(richTextToMarkdown('<Paragraph><Run Text="a"/><LineBreak/><Run Text="b"/></Paragraph>')).toBe("a\nb");
  });

  it("keeps the trailing space-less words of an unfinished note", () => {
    const rich = '<Paragraph><Run FontSize="11" Text="Not quite a hapax legomena, but close. With very few usages, it’s hard to "/></Paragraph>';
    expect(richTextToMarkdown(rich)).toBe("Not quite a hapax legomena, but close. With very few usages, it’s hard to");
  });

  it("refuses DOCTYPE and ENTITY declarations", () => {
    expect(() => richTextToMarkdown('<!DOCTYPE x [<!ENTITY a "b">]><Paragraph><Run Text="&a;"/></Paragraph>')).toThrow(/DOCTYPE|ENTITY/);
  });

  it("treats a stray '<' as text", () => {
    expect(richTextToMarkdown("<Paragraph>1 < 2</Paragraph>")).toBe("1 < 2");
  });
});

describe("plainComparable", () => {
  it("drops link targets and list markers and collapses whitespace", () => {
    expect(plainComparable("[history](logosres:x)\n- a  b")).toBe("history a b");
  });

  it("normalizes to NFC", () => {
    expect(plainComparable("é")).toBe("é");
  });
});
