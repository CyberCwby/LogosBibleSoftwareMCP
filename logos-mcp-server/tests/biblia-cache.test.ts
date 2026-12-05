import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { mkdtempSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

type FetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>;

let cacheDir: string;

async function load(fetchImpl: FetchFn, opts: { disk?: boolean } = {}) {
  vi.stubEnv("BIBLIA_API_KEY", "test-key");
  vi.stubEnv("LOGOS_MCP_BIBLE_CACHE", opts.disk === false ? "" : cacheDir);
  const spy = vi.fn(fetchImpl);
  vi.stubGlobal("fetch", spy);
  vi.resetModules();
  const mod = await import("../src/services/biblia-api.js");
  const sleeps: number[] = [];
  mod.setRetrySleepForTests(async (ms) => {
    sleeps.push(ms);
  });
  return { mod, spy, sleeps };
}

const text = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "text/plain", ...headers } });

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "biblia-cache-"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("Biblia fetch caching", () => {
  it("answers a repeat lookup from memory without a second request", async () => {
    const { mod, spy } = await load(async () => text("In the beginning was the Word"));
    await mod.getBibleText("John 1:1", "LEB");
    const again = await mod.getBibleText("John 1:1", "LEB");
    expect(again.text).toBe("In the beginning was the Word");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("keeps Bible text on disk, so a fresh process skips the network", async () => {
    const first = await load(async () => text("In the beginning was the Word"));
    await first.mod.getBibleText("John 1:1", "LEB");
    expect(readdirSync(cacheDir).filter((f) => f.endsWith(".json"))).toHaveLength(1);

    const second = await load(async () => {
      throw new Error("network must not be used");
    });
    const res = await second.mod.getBibleText("John 1:1", "LEB");
    expect(res.text).toBe("In the beginning was the Word");
    expect(second.spy).not.toHaveBeenCalled();
  });

  it("keys the disk cache by version as well as passage", async () => {
    const first = await load(async (input) =>
      text(String(input).includes("/content/KJV") ? "In the beginning was the Word" : "In the beginning was the Word (LEB)")
    );
    await first.mod.getBibleText("John 1:1", "KJV");
    await first.mod.getBibleText("John 1:1", "LEB");
    expect(first.spy).toHaveBeenCalledTimes(2);
    expect(readdirSync(cacheDir).filter((f) => f.endsWith(".json"))).toHaveLength(2);
  });

  it("does not put search results on disk (they can change)", async () => {
    const { mod } = await load(async () =>
      new Response(JSON.stringify({ resultCount: 1, results: [{ title: "John 1:1", preview: "Word" }] }), {
        headers: { "content-type": "application/json" },
      })
    );
    await mod.searchBible("Word");
    expect(readdirSync(cacheDir)).toHaveLength(0);
  });

  it("never caches an empty body", async () => {
    let calls = 0;
    const { mod } = await load(async () => text(++calls === 1 ? "" : "And God said"));
    await expect(mod.getBibleText("Genesis 1:3", "LEB")).rejects.toThrow(/returned no text/);
    expect((await mod.getBibleText("Genesis 1:3", "LEB")).text).toBe("And God said");
    expect(readdirSync(cacheDir).filter((f) => f.endsWith(".json"))).toHaveLength(1);
  });

  it("never sends or stores the API key in the cache key", async () => {
    const { mod } = await load(async () => text("x"));
    expect(mod.cacheKeyFor("/content/LEB.txt", { passage: "John 1:1" })).toBe("/content/LEB.txt?passage=John 1:1");
    expect(mod.isImmutableRequest("/content/LEB.txt")).toBe(true);
    expect(mod.isImmutableRequest("/parse")).toBe(true);
    expect(mod.isImmutableRequest("/search/LEB")).toBe(false);
  });
});

describe("Biblia fetch retry", () => {
  it("retries a 503 with exponential backoff, then succeeds", async () => {
    let calls = 0;
    const { mod, spy, sleeps } = await load(async () => (++calls < 3 ? text("busy", 503) : text("Jesus wept")));
    expect((await mod.getBibleText("John 11:35", "LEB")).text).toBe("Jesus wept");
    expect(spy).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([500, 1000]);
  });

  it("gives up after the retries with a service_unavailable error", async () => {
    const { mod, spy } = await load(async () => text("down", 502));
    await expect(mod.getBibleText("John 11:35", "LEB")).rejects.toMatchObject({ code: "service_unavailable", status: 502 });
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("honours Retry-After on a 429", async () => {
    let calls = 0;
    const { mod, sleeps } = await load(async () =>
      ++calls === 1 ? text("slow down", 429, { "retry-after": "3" }) : text("Jesus wept")
    );
    expect((await mod.getBibleText("John 11:35", "LEB")).text).toBe("Jesus wept");
    expect(sleeps).toEqual([3000]);
  });

  it("does not stall on a long Retry-After: fails at once with rate_limited", async () => {
    const { mod, spy, sleeps } = await load(async () => text("later", 429, { "retry-after": "120" }));
    await expect(mod.getBibleText("John 11:35", "LEB")).rejects.toMatchObject({ code: "rate_limited", retryAfterSeconds: 120 });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("does not retry a 404, and keeps the status in the message", async () => {
    const { mod, spy } = await load(async () => text("not found", 404));
    await expect(mod.getBibleText("John 22:1", "LEB")).rejects.toThrow(/Biblia API error 404/);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("does not retry a rejected key", async () => {
    const { mod, spy } = await load(async () => text("bad key", 401));
    await expect(mod.getBibleText("John 1:1", "LEB")).rejects.toMatchObject({ code: "authentication_failed" });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("retries network errors and timeouts, then reports them", async () => {
    const { mod, spy, sleeps } = await load(async () => {
      const e = new Error("timed out");
      e.name = "TimeoutError";
      throw e;
    });
    await expect(mod.getBibleText("John 1:1", "LEB")).rejects.toThrow(/did not answer within 15 seconds/);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([250, 500]);
  });

  it("passes a timeout signal to fetch", async () => {
    const { mod, spy } = await load(async () => text("x"), { disk: false });
    await mod.getBibleText("John 1:1", "LEB");
    expect(spy.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("parses Retry-After as seconds or an HTTP date", async () => {
    const { mod } = await load(async () => text("x"));
    expect(mod.parseRetryAfterSeconds("7")).toBe(7);
    const now = Date.parse("2026-12-05T12:00:00Z");
    expect(mod.parseRetryAfterSeconds("Sat, 05 Dec 2026 12:00:10 GMT", now)).toBe(10);
    expect(mod.parseRetryAfterSeconds("soon")).toBeUndefined();
    expect(mod.parseRetryAfterSeconds(null)).toBeUndefined();
  });
});
