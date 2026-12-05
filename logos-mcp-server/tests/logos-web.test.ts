import { describe, it, expect } from "vitest";
import {
  webPassageTarget,
  webResourceTarget,
  webWordStudyTarget,
  webFactbookTarget,
  webGuideTarget,
  webSearchTarget,
} from "../src/services/logos-web.js";

// URL forms checked by hand in a signed-in browser, 2026-12-05 (see logos-web.ts).
describe("Logos web-app links", () => {
  it("opens passages through ref.ly in Logos link form", () => {
    expect(webPassageTarget("Romans 8:28-30").url).toBe("https://ref.ly/Ro8.28-8.30");
  });

  it("opens resources in the web app with the LLS: ID, numeric IDs included", () => {
    expect(webResourceTarget("LLS:NAC35").url).toBe("https://app.logos.com/books/LLS%3ANAC35");
    expect(webResourceTarget("29.63.4").url).toBe("https://app.logos.com/books/LLS%3A29.63.4");
    expect(webResourceTarget("lls:nicot24goldingay").url).toBe("https://app.logos.com/books/LLS%3ANICOT24GOLDINGAY");
    expect(webResourceTarget("LLS:LEB").note).toContain("library");
  });

  it("opens a resource at a printed page", () => {
    expect(webResourceTarget("LLS:NAC35", { page: "81" }).url).toBe("https://app.logos.com/books/LLS%3ANAC35/references/page.81");
    expect(webResourceTarget("LLS:NAC35", { page: "xiv" }).url).toBe("https://app.logos.com/books/LLS%3ANAC35/references/page.xiv");
  });

  it("does not claim to open a resource at a passage, and says where to go", () => {
    const target = webResourceTarget("LLS:NICOT24GOLDINGAY", { reference: "Jeremiah 1:1" });
    expect(target.url).toBe("https://app.logos.com/books/LLS%3ANICOT24GOLDINGAY");
    expect(target.note).toContain("go to Jeremiah 1:1");
    expect(() => webResourceTarget("LLS:LEB", { reference: "not a passage" })).toThrow();
  });

  it("sends Factbook through search, where it lists results", () => {
    expect(webFactbookTarget("Moses & Aaron").url).toBe("https://app.logos.com/search?q=Moses%20%26%20Aaron&kind=factbook");
    expect(webFactbookTarget("Moses").note).toContain("Factbook");
  });

  it("opens the guide list for guides and word studies, with what to choose", () => {
    const study = webWordStudyTarget("χάρις");
    expect(study.url).toBe("https://app.logos.com/guides");
    expect(study.note).toContain("Bible Word Study");
    expect(study.note).toContain("χάρις");
    const guide = webGuideTarget("Passage Guide", "John 3:16");
    expect(guide.url).toBe("https://app.logos.com/guides");
    expect(guide.note).toContain("Passage Guide");
    expect(guide.note).toContain("John 3:16");
  });

  it("runs searches", () => {
    expect(webSearchTarget("faith").url).toBe("https://app.logos.com/search?q=faith");
  });

  it("throws for a guide reference that is not a passage", () => {
    expect(() => webGuideTarget("Topic Guide", "Sabbath")).toThrow();
  });
});
