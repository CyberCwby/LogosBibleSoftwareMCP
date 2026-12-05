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
  it("opens passages through ref.ly in Logos link form, and says they open on biblia.com", () => {
    expect(webPassageTarget("Romans 8:28-30").url).toBe("https://ref.ly/Ro8.28-8.30");
    expect(webPassageTarget("Romans 8:28-30").note).toContain("biblia.com");
  });

  it("opens resources through ref.ly without the LLS: prefix", () => {
    const target = webResourceTarget("LLS:NICOT24GOLDINGAY", "Jeremiah 1:1");
    expect(target.url).toBe("https://ref.ly/logosres/nicot24goldingay;ref=bible.Je1.1");
    expect(target.note).toContain("library");
    expect(webResourceTarget("LLS:LEB").url).toBe("https://ref.ly/logosres/leb");
  });

  it("sends Factbook to the web app's Factbook search (factbook?q= only reaches the Dashboard)", () => {
    expect(webFactbookTarget("Moses & Aaron").url).toBe("https://app.logos.com/search?q=Moses%20%26%20Aaron&kind=factbook");
    expect(webFactbookTarget("Moses").note).toContain("Factbook");
  });

  it("opens Guided study for guides and word studies, which the web app cannot deep-link, and says what to choose", () => {
    const word = webWordStudyTarget("χάρις");
    expect(word.url).toBe("https://app.logos.com/guides");
    expect(word.note).toContain('"Bible Word Study"');
    expect(word.note).toContain("χάρις");
    const guide = webGuideTarget("Passage Guide", "John 3:16");
    expect(guide.url).toBe("https://app.logos.com/guides");
    expect(guide.note).toContain('"Passage Guide"');
    expect(guide.note).toContain("John 3:16");
    expect(guide.note).not.toMatch(/^If /);
  });

  it("searches the web app", () => {
    expect(webSearchTarget("faith").url).toBe("https://app.logos.com/search?q=faith");
  });

  it("throws for a reference that cannot be parsed", () => {
    expect(() => webGuideTarget("Topic Guide", "Sabbath")).toThrow();
  });
});
