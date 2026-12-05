import { describe, it, expect } from "vitest";
import {
  webPassageTarget,
  webResourceTarget,
  webWordStudyTarget,
  webFactbookTarget,
  webGuideTarget,
  webSearchTarget,
} from "../src/services/logos-web.js";

describe("Logos web-app links", () => {
  it("opens passages through ref.ly in Logos link form", () => {
    expect(webPassageTarget("Romans 8:28-30").url).toBe("https://ref.ly/Ro8.28-8.30");
  });

  it("opens resources through ref.ly without the LLS: prefix", () => {
    const target = webResourceTarget("LLS:NICOT24GOLDINGAY", "Jeremiah 1:1");
    expect(target.url).toBe("https://ref.ly/logosres/nicot24goldingay;ref=bible.Je1.1");
    expect(target.note).toContain("library");
    expect(webResourceTarget("LLS:LEB").url).toBe("https://ref.ly/logosres/leb");
  });

  it("encodes free text and carries a caveat for pages that may not deep-link", () => {
    expect(webWordStudyTarget("χάρις").url).toContain("word=%CF%87%CE%AC%CF%81%CE%B9%CF%82");
    expect(webFactbookTarget("Moses & Aaron").url).toBe("https://app.logos.com/factbook?q=Moses%20%26%20Aaron");
    expect(webFactbookTarget("Moses").note).toContain("Factbook");
    expect(webGuideTarget("Passage Guide", "John 3:16").url).toBe("https://app.logos.com/guides?t=Passage%20Guide&ref=bible.Jn3.16");
    expect(webSearchTarget("faith").url).toBe("https://app.logos.com/search?q=faith");
  });

  it("throws for a reference that cannot be parsed", () => {
    expect(() => webGuideTarget("Topic Guide", "Sabbath")).toThrow();
  });
});
