import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import vm from "node:vm";
import { PublicKey } from "@solana/web3.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startServer } from "../src/server/server.js";
import { MINT } from "./fixtures/data.js";
import { setup } from "./fixtures/swap.js";

/* -------------------- UMD loader for public/watchlist.js -------------------- */

interface WatchlistLast {
  verdict: "PASS" | "WARN" | "BLOCK";
  checkedAt: string;
  topReason: string | null;
  factIds: string[];
}
interface WatchlistPrev {
  verdict: "PASS" | "WARN" | "BLOCK";
  checkedAt: string;
}
interface WatchlistItem {
  mint: string;
  symbol: string | null;
  name: string | null;
  addedAt: string;
  last: WatchlistLast | null;
  prev: WatchlistPrev | null;
}

interface WatchlistModule {
  STORAGE_KEY: string;
  AUTO_KEY: string;
  MAX_ITEMS: number;
  AUTO_INTERVAL_MS: number;
  EXAMPLE_TOKENS: { mint: string; symbol: string }[];
  isBase58Mint(v: unknown): boolean;
  shortMint(v: string): string;
  normalizeVerdict(v: unknown): "PASS" | "WARN" | "BLOCK" | null;
  normalizeFactIds(v: unknown): string[];
  normalizeItem(raw: unknown, nowIso: string): WatchlistItem | null;
  mergeItems(a: WatchlistItem, b: WatchlistItem): WatchlistItem;
  repairWatchlist(raw: unknown, nowIso?: string): { items: WatchlistItem[]; repaired: boolean };
  loadWatchlist(storage: StorageLike, nowIso?: string): WatchlistItem[];
  saveWatchlist(storage: StorageLike, items: WatchlistItem[], nowIso?: string): WatchlistItem[];
  loadAutoRecheck(storage: StorageLike): boolean;
  saveAutoRecheck(storage: StorageLike, enabled: boolean): void;
  extractSummary(analysis: unknown): { verdict: "PASS" | "WARN" | "BLOCK"; topReason: string | null; factIds: string[]; symbol: string | null; name: string | null } | null;
  upsertItem(items: WatchlistItem[], raw: unknown, nowIso?: string): { items: WatchlistItem[]; item: WatchlistItem | null; added: boolean; updated: boolean; full: boolean; invalid: boolean };
  removeItem(items: WatchlistItem[], mint: string): { items: WatchlistItem[]; removed: boolean };
  getVerdictChange(item: WatchlistItem): { from: string; to: string } | null;
  applyAnalysis(items: WatchlistItem[], mint: string, analysis: unknown, nowIso?: string): { items: WatchlistItem[]; item: WatchlistItem | null; change: { from: string; to: string } | null };
  formatChangeAlert(item: WatchlistItem, change: { from: string; to: string }): string;
  formatRelativeTime(iso: string, nowMs?: number): string;
  parseRetryAfter(header: string | null, nowMs?: number): number | null;
  recheckAllSequential(mints: string[], opts: Record<string, unknown>): Promise<{
    checked: number;
    changed: number;
    stopped: string | null;
    retryAfterSec: number | null;
    message: string | null;
    results: { mint: string; result: { ok: boolean; status: number } }[];
  }>;
  mountWatchlist(env: Record<string, unknown>): {
    getState(): { items: WatchlistItem[]; autoEnabled: boolean; statusMsg: string; statusErr: boolean };
    recheckSingle(mint: string): Promise<unknown>;
    recheckAll(opts?: { silentEmpty?: boolean }): Promise<unknown>;
    setAutoEnabled(enabled: boolean): void;
    destroy(): void;
  };
}

interface StorageLike {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}

const WATCHLIST_JS_PATH = resolve(process.cwd(), "public/watchlist.js");
const WATCHLIST_SRC = readFileSync(WATCHLIST_JS_PATH, "utf8");

function loadModule(): WatchlistModule {
  const mod: { exports: unknown } = { exports: {} };
  const ctx = vm.createContext({
    module: mod,
    exports: mod.exports,
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    setInterval: (...args: Parameters<typeof setInterval>) => globalThis.setInterval(...args),
    clearInterval: (...args: Parameters<typeof clearInterval>) => globalThis.clearInterval(...args),
    queueMicrotask: (fn: () => void) => globalThis.queueMicrotask(fn),
    Promise,
    URL,
    URLSearchParams,
    encodeURIComponent,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
  });
  vm.runInContext(WATCHLIST_SRC, ctx, { filename: "public/watchlist.js" });
  return mod.exports as WatchlistModule;
}

const WL = loadModule();

const FARTCOIN = "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump";
const MEW = "MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5";
const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const WOJAK = "8J69rbLTzWWgUJziFY8jeu5tDwEPBwUz4pKBMr5rpump";
const NOW = "2026-12-04T10:00:00.000Z";

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  const writes: [string, string][] = [];
  return {
    map,
    writes,
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    setItem(k: string, v: string) {
      map.set(k, String(v));
      writes.push([k, String(v)]);
    },
  };
}

/* -------------------- minimal fake DOM for UI integration tests -------------------- */

class FakeEl {
  tagName: string;
  id = "";
  className = "";
  textContent = "";
  title = "";
  href = "";
  type = "";
  disabled = false;
  checked = false;
  attrs: Record<string, string> = {};
  children: FakeEl[] = [];
  parentNode: FakeEl | null = null;
  listeners: Record<string, ((e?: unknown) => void)[]> = {};

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get isConnected() {
    return this.parentNode !== null || this.tagName === "BODY";
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = String(v);
    if (k === "id") this.id = String(v);
  }
  getAttribute(k: string) {
    return k in this.attrs ? this.attrs[k]! : null;
  }
  appendChild(child: FakeEl) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child: FakeEl) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  replaceChildren(...nodes: FakeEl[]) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    for (const n of nodes) this.appendChild(n);
  }
  addEventListener(type: string, fn: (e?: unknown) => void) {
    (this.listeners[type] ||= []).push(fn);
  }
  click() {
    if (this.disabled) return;
    for (const fn of [...(this.listeners.click || [])]) fn({ target: this });
  }
  dispatchChange(checked: boolean) {
    this.checked = checked;
    for (const fn of [...(this.listeners.change || [])]) fn({ target: this });
  }
  matches(selector: string): boolean {
    const parts = selector.trim().split(/\s+/);
    const tail = parts[parts.length - 1]!;
    // Supports tag.cls1.cls2[attr] or .cls1.cls2 or tag
    const attrMatch = tail.match(/\[([^\]=]+)\]/);
    const clean = tail.replace(/\[[^\]]+\]/g, "");
    const tokens = clean.split(".");
    const tag = tokens[0];
    const classes = tokens.slice(1).filter(Boolean);
    if (tag && this.tagName !== tag.toUpperCase()) return false;
    const own = new Set(this.className.split(/\s+/).filter(Boolean));
    for (const c of classes) if (!own.has(c)) return false;
    if (attrMatch && !(attrMatch[1]! in this.attrs)) return false;
    return true;
  }
  querySelectorAll(selector: string): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (n: FakeEl) => {
      for (const c of n.children) {
        if (c.matches(selector)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  allText(): string {
    return [this.textContent, ...this.children.map((c) => c.allText())].filter(Boolean).join(" ");
  }
}

function createFakeDom() {
  const body = new FakeEl("body");
  const verdictExtras = new FakeEl("div");
  verdictExtras.id = "verdictExtras";
  const scanResults = new FakeEl("div");
  scanResults.id = "scanResults";
  const watchlistRoot = new FakeEl("div");
  watchlistRoot.id = "watchlistRoot";
  body.appendChild(verdictExtras);
  body.appendChild(scanResults);
  body.appendChild(watchlistRoot);

  const byId: Record<string, FakeEl> = {
    verdictExtras,
    scanResults,
    watchlistRoot,
  };

  const doc = {
    body,
    createElement: (tag: string) => new FakeEl(tag),
    getElementById: (id: string) => byId[id] ?? null,
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
  };

  const winListeners: Record<string, ((e: unknown) => void)[]> = {};
  const win = {
    addEventListener(type: string, fn: (e: unknown) => void) {
      (winListeners[type] ||= []).push(fn);
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      winListeners[type] = (winListeners[type] || []).filter((f) => f !== fn);
    },
    dispatchEvent(ev: { type: string; detail?: unknown }) {
      for (const fn of [...(winListeners[ev.type] || [])]) fn(ev);
      return true;
    },
  };

  return { body, doc, win, verdictExtras, scanResults, watchlistRoot };
}

function makeAnalysis(overrides: Partial<{
  mint: string;
  symbol: string | null;
  name: string | null;
  verdict: "PASS" | "WARN" | "BLOCK";
  trusted: boolean;
  trustedNote: string | null;
  rules: { rule: string; status: string; text: string; factIds: string[] }[];
}> = {}) {
  return {
    mint: overrides.mint ?? WIF,
    symbol: overrides.symbol !== undefined ? overrides.symbol : "WIF",
    name: overrides.name !== undefined ? overrides.name : "dogwifhat",
    verdict: overrides.verdict ?? "PASS",
    trusted: overrides.trusted ?? false,
    trustedNote: overrides.trustedNote ?? null,
    rules: overrides.rules ?? [
      { rule: "mint_authority", status: "pass", text: "Mint authority is revoked.", factIds: ["F10"] },
      { rule: "min_liquidity", status: "pass", text: "Pool liquidity meets your $25,000 minimum.", factIds: ["F4", "F22"] },
    ],
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  const hdrs = new Map<string, string>(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => hdrs.get(k.toLowerCase()) ?? null },
    json: async () => body,
  };
}

/* ==================== PURE LOGIC UNIT TESTS ==================== */

describe("watchlist pure logic: base58 validation & formatting", () => {
  it("validates Solana base58 mint addresses accurately", () => {
    expect(WL.isBase58Mint(FARTCOIN)).toBe(true);
    expect(WL.isBase58Mint(MEW)).toBe(true);
    expect(WL.isBase58Mint(WIF)).toBe(true);
    expect(WL.isBase58Mint(WOJAK)).toBe(true);
    expect(WL.isBase58Mint("11111111111111111111111111111111")).toBe(true);
    expect(WL.isBase58Mint(`  ${WIF}  `)).toBe(true);

    // Invalid addresses
    expect(WL.isBase58Mint("")).toBe(false);
    expect(WL.isBase58Mint("not-a-mint")).toBe(false);
    expect(WL.isBase58Mint("0OIl" + "A".repeat(40))).toBe(false);
    expect(WL.isBase58Mint("2".repeat(32))).toBe(false); // decodes to < 32 bytes
    expect(WL.isBase58Mint("z".repeat(44))).toBe(false); // overflows 32 bytes
    expect(WL.isBase58Mint(null)).toBe(false);
    expect(WL.isBase58Mint(12345)).toBe(false);
  });

  it("formats relative time and Retry-After headers", () => {
    const base = Date.parse("2026-12-04T12:00:00.000Z");
    expect(WL.formatRelativeTime("2026-12-04T11:59:40.000Z", base)).toBe("just now");
    expect(WL.formatRelativeTime("2026-12-04T11:55:00.000Z", base)).toBe("5m ago");
    expect(WL.formatRelativeTime("2026-12-04T09:00:00.000Z", base)).toBe("3h ago");
    expect(WL.formatRelativeTime("2026-12-01T12:00:00.000Z", base)).toBe("3d ago");

    expect(WL.parseRetryAfter("45", base)).toBe(45);
    expect(WL.parseRetryAfter("Thu, 04 Dec 2026 12:01:00 GMT", base)).toBe(60);
    expect(WL.parseRetryAfter("garbage", base)).toBeNull();
    expect(WL.parseRetryAfter(null, base)).toBeNull();
  });
});

describe("watchlist storage validation & repair", () => {
  it("repairs corrupted JSON and non-array payloads into an empty array", () => {
    for (const raw of ["{broken", "{}", '"hello"', "42", "null"]) {
      const store = memoryStorage({ [WL.STORAGE_KEY]: raw });
      const items = WL.loadWatchlist(store, NOW);
      expect(items).toEqual([]);
      expect(store.getItem(WL.STORAGE_KEY)).toBe("[]");
    }
  });

  it("drops invalid entries and repairs partial/malformed fields on load", () => {
    const raw = JSON.stringify([
      null,
      42,
      { mint: "bad-mint", symbol: "BAD" },
      { mint: "22222222222222222222222222222222", symbol: "SHORTBYTES" },
      {
        mint: ` ${WIF} `,
        symbol: "  WIF ",
        addedAt: "not-a-date",
        last: {
          verdict: "warn",
          checkedAt: "invalid-date",
          topReason: "Top-10 holders high",
          factIds: ["F7", "evil", "F7", "F20", "123"],
        },
        prev: { verdict: "MAYBE", checkedAt: NOW },
      },
      {
        mint: MEW,
        last: { verdict: "BOGUS", checkedAt: NOW },
        prev: { verdict: "PASS", checkedAt: NOW },
      },
    ]);

    const store = memoryStorage({ [WL.STORAGE_KEY]: raw });
    const items = WL.loadWatchlist(store, NOW);
    expect(items).toHaveLength(2);

    expect(items[0]).toEqual({
      mint: WIF,
      symbol: "WIF",
      name: null,
      addedAt: NOW,
      last: {
        verdict: "WARN",
        checkedAt: NOW,
        topReason: "Top-10 holders high",
        factIds: ["F7", "F20"],
      },
      prev: null,
    });

    // Invalid last also resets prev to null
    expect(items[1]).toEqual({
      mint: MEW,
      symbol: null,
      name: null,
      addedAt: NOW,
      last: null,
      prev: null,
    });

    // Repaired payload persisted back to storage
    expect(store.writes.length).toBe(1);
    expect(JSON.parse(store.getItem(WL.STORAGE_KEY)!)).toEqual(items);
  });

  it("handles failing storage gracefully without throwing", () => {
    const broken: StorageLike = {
      getItem() { throw new Error("quota"); },
      setItem() { throw new Error("quota"); },
    };
    expect(WL.loadWatchlist(broken, NOW)).toEqual([]);
    expect(WL.loadAutoRecheck(broken)).toBe(false);
    expect(() => WL.saveAutoRecheck(broken, true)).not.toThrow();
  });
});

describe("watchlist dedupe, cap (<= 25), and merge of external items", () => {
  it("deduplicates duplicate mints while preserving richer metadata and newest check", () => {
    const t1 = "2026-12-01T00:00:00.000Z";
    const t2 = "2026-12-02T00:00:00.000Z";
    const t3 = "2026-12-03T00:00:00.000Z";

    // Case 1: existing full entry followed by external minimal push {mint, symbol}
    const r1 = WL.repairWatchlist(
      [
        {
          mint: WIF,
          symbol: null,
          name: "dogwifhat",
          addedAt: t1,
          last: { verdict: "PASS", checkedAt: t2, topReason: "All checked policy rules passed.", factIds: ["F1"] },
          prev: null,
        },
        { mint: WIF, symbol: "WIF" },
      ],
      t3,
    );
    expect(r1.repaired).toBe(true);
    expect(r1.items).toHaveLength(1);
    expect(r1.items[0]).toEqual({
      mint: WIF,
      symbol: "WIF", // filled in from external push!
      name: "dogwifhat",
      addedAt: t1,
      last: { verdict: "PASS", checkedAt: t2, topReason: "All checked policy rules passed.", factIds: ["F1"] },
      prev: null,
    });

    // Case 2: minimal item first, richer checked item second (order-independent preservation)
    const r2 = WL.repairWatchlist(
      [
        { mint: FARTCOIN, symbol: "FART" },
        {
          mint: FARTCOIN,
          symbol: "Fartcoin",
          name: "Fartcoin",
          addedAt: t1,
          last: { verdict: "WARN", checkedAt: t2, topReason: "Top-10 > 35%", factIds: ["F7"] },
          prev: { verdict: "PASS", checkedAt: t1 },
        },
      ],
      t3,
    );
    expect(r2.items).toHaveLength(1);
    expect(r2.items[0]!.name).toBe("Fartcoin");
    expect(r2.items[0]!.addedAt).toBe(t1);
    expect(r2.items[0]!.last?.verdict).toBe("WARN");
    expect(r2.items[0]!.prev?.verdict).toBe("PASS");
  });

  it("enforces the 25-item cap on both repair and upsertItem", () => {
    const mints = Array.from({ length: 30 }, () => PublicKey.unique().toBase58());
    const repaired = WL.repairWatchlist(
      mints.map((mint, i) => ({ mint, symbol: `T${i}` })),
      NOW,
    );
    expect(repaired.repaired).toBe(true);
    expect(repaired.items).toHaveLength(25);
    expect(repaired.items[0]!.mint).toBe(mints[0]);
    expect(repaired.items[24]!.mint).toBe(mints[24]);

    // Adding a 26th distinct mint is refused with full=true
    const extra = WL.upsertItem(repaired.items, { mint: mints[25], symbol: "OVER" }, NOW);
    expect(extra.full).toBe(true);
    expect(extra.added).toBe(false);
    expect(extra.items).toHaveLength(25);

    // Updating an existing mint while at 25 items still succeeds
    const updateExisting = WL.upsertItem(repaired.items, { mint: mints[0], name: "Token Zero" }, NOW);
    expect(updateExisting.full).toBe(false);
    expect(updateExisting.updated).toBe(true);
    expect(updateExisting.items).toHaveLength(25);
    expect(updateExisting.items[0]!.name).toBe("Token Zero");
  });
});

describe("verdict change detection & summary extraction", () => {
  it("tracks prev/last across checks and flags verdict transitions only when verdict changes", () => {
    const t1 = "2026-12-04T10:00:00.000Z";
    const t2 = "2026-12-04T10:10:00.000Z";
    const t3 = "2026-12-04T10:20:00.000Z";
    const t4 = "2026-12-04T10:30:00.000Z";

    let items = WL.upsertItem([], { mint: WIF, symbol: "WIF" }, t1).items;

    // 1st check: PASS -> baseline (no change)
    const c1 = WL.applyAnalysis(items, WIF, makeAnalysis({ mint: WIF, verdict: "PASS" }), t1);
    items = c1.items;
    expect(c1.change).toBeNull();
    expect(c1.item!.last?.verdict).toBe("PASS");
    expect(c1.item!.prev).toBeNull();
    expect(WL.getVerdictChange(c1.item!)).toBeNull();

    // 2nd check: still PASS -> no change
    const c2 = WL.applyAnalysis(items, WIF, makeAnalysis({ mint: WIF, verdict: "PASS" }), t2);
    items = c2.items;
    expect(c2.change).toBeNull();
    expect(c2.item!.prev).toEqual({ verdict: "PASS", checkedAt: t1 });
    expect(WL.getVerdictChange(c2.item!)).toBeNull();

    // 3rd check: PASS -> BLOCK -> change detected!
    const blockAnalysis = makeAnalysis({
      mint: WIF,
      verdict: "BLOCK",
      rules: [
        { rule: "pool_age", status: "warn", text: "Top pool is younger than 24 hours.", factIds: ["F5"] },
        { rule: "mint_authority", status: "block", text: "Mint authority is active: the deployer can still print supply.", factIds: ["F10"] },
      ],
    });
    const c3 = WL.applyAnalysis(items, WIF, blockAnalysis, t3);
    items = c3.items;
    expect(c3.change).toEqual({ from: "PASS", to: "BLOCK" });
    expect(c3.item!.prev).toEqual({ verdict: "PASS", checkedAt: t2 });
    expect(c3.item!.last).toEqual({
      verdict: "BLOCK",
      checkedAt: t3,
      topReason: "Mint authority is active: the deployer can still print supply.",
      factIds: ["F10"],
    });
    expect(WL.formatChangeAlert(c3.item!, c3.change!)).toBe("ApeGuard: WIF PASS → BLOCK");

    // 4th check: BLOCK again -> no change since previous check
    const c4 = WL.applyAnalysis(items, WIF, blockAnalysis, t4);
    expect(c4.change).toBeNull();
    expect(WL.getVerdictChange(c4.item!)).toBeNull();
  });

  it("prioritizes block > missing > warn rules and extracts only real /api/analyze data", () => {
    const missingSummary = WL.extractSummary({
      verdict: "BLOCK",
      symbol: "FOO",
      name: "Foo",
      rules: [
        { rule: "pool_age", status: "warn", text: "Young pool", factIds: ["F2"] },
        { rule: "min_gt_score", status: "missing", text: "GeckoTerminal score is unavailable", factIds: [] },
      ],
    });
    expect(missingSummary?.topReason).toBe("GeckoTerminal score is unavailable");
    expect(missingSummary?.factIds).toEqual([]);

    const trustedSummary = WL.extractSummary({
      verdict: "PASS",
      symbol: "USDC",
      name: "USD Coin",
      trusted: true,
      trustedNote: "well-known asset, policy not applied to issuer-controlled authorities",
      rules: [
        { rule: "mint_authority", status: "info", text: "Mint authority is active (informational)", factIds: ["F9"] },
        { rule: "min_liquidity", status: "pass", text: "Pool liquidity meets minimum.", factIds: ["F4", "F12"] },
      ],
    });
    expect(trustedSummary?.topReason).toBe("well-known asset, policy not applied to issuer-controlled authorities");
    expect(trustedSummary?.factIds).toEqual(["F4", "F12"]);
  });
});

describe("sequential re-check all & 429 rate-limit stop", () => {
  it("runs strictly 1 request at a time with delay and stops immediately on HTTP 429 with retry-after", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const requested: string[] = [];
    const sleeps: number[] = [];

    const fakeFetch = async (url: string) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const mint = new URL(url, "http://localhost").searchParams.get("mint")!;
      requested.push(mint);
      await Promise.resolve();
      inFlight--;
      if (mint === MEW) {
        return jsonResponse({ message: "Too many requests, slow down." }, 429, { "retry-after": "42" });
      }
      return jsonResponse(makeAnalysis({ mint, verdict: "PASS" }), 200);
    };

    const res = await WL.recheckAllSequential([FARTCOIN, MEW, WIF], {
      fetch: fakeFetch,
      delayMs: 250,
      sleep: async (ms: number) => { sleeps.push(ms); },
    });

    expect(maxInFlight).toBe(1);
    expect(requested).toEqual([FARTCOIN, MEW]); // Stopped before WIF!
    expect(sleeps).toEqual([250]); // Delayed between 1st and 2nd, not after 429
    expect(res.checked).toBe(1);
    expect(res.stopped).toBe("rate_limited");
    expect(res.retryAfterSec).toBe(42);
    expect(res.message).toContain("42");
  });
});

/* ==================== UI INTEGRATION TESTS ==================== */

describe("watchlist UI integration", () => {
  let activeDestroy: (() => void) | null = null;
  afterEach(() => {
    if (activeDestroy) {
      activeDestroy();
      activeDestroy = null;
    }
    vi.useRealTimers();
  });

  it("renders empty state with example buttons, verdict extras toggle + Share report link, and updates watchlist", () => {
    const dom = createFakeDom();
    const store = memoryStorage();
    const checkedMints: string[] = [];
    const ctrl = WL.mountWatchlist({
      window: dom.win,
      document: dom.doc,
      localStorage: store,
      fetch: null,
      Notification: null,
      ApeGuard: { check: (m: string) => checkedMints.push(m), analysis: () => null },
      now: () => Date.parse(NOW),
      recheckDelayMs: 0,
    });
    activeDestroy = ctrl.destroy;

    // Empty state explains how to add + has Watch Fartcoin & Watch MEW example buttons
    expect(dom.watchlistRoot.allText()).toContain("No tokens watched yet");
    const exBtns = dom.watchlistRoot.querySelectorAll(".wl-example-btn");
    expect(exBtns.map((b) => b.textContent)).toEqual(["Watch Fartcoin", "Watch MEW"]);
    expect(exBtns[0]!.getAttribute("data-example-mint")).toBe(FARTCOIN);
    expect(exBtns[1]!.getAttribute("data-example-mint")).toBe(MEW);

    // Emit apeguard:verdict -> renders ☆ Watch + Share report into #verdictExtras
    const analysis = makeAnalysis({ mint: WIF, symbol: "WIF", name: "dogwifhat", verdict: "PASS" });
    dom.win.dispatchEvent({ type: "apeguard:verdict", detail: analysis });
    const toggle = dom.verdictExtras.querySelector(".wl-watch-toggle")!;
    const share = dom.verdictExtras.querySelector(".wl-share-link")!;
    expect(toggle.textContent).toBe("☆ Watch");
    expect(share.textContent).toBe("Share report");
    expect(share.href).toBe(`/report?mint=${WIF}`);

    // Click ☆ Watch -> adds to watchlist, toggles to ★ Watching
    toggle.click();
    expect(dom.verdictExtras.querySelector(".wl-watch-toggle")!.textContent).toBe("★ Watching");
    expect(ctrl.getState().items).toHaveLength(1);
    expect(dom.watchlistRoot.allText()).toContain("WIF · dogwifhat");
    expect(dom.watchlistRoot.allText()).toContain("PASS");

    // Full check button invokes ApeGuard.check(mint)
    dom.watchlistRoot.querySelector(".wl-full-btn")!.click();
    expect(checkedMints).toEqual([WIF]);

    // Emitting a new verdict clears #verdictExtras and re-renders for the new mint
    dom.win.dispatchEvent({ type: "apeguard:verdict", detail: makeAnalysis({ mint: WOJAK, symbol: "WOJAK", name: "Wojak", verdict: "WARN" }) });
    expect(dom.verdictExtras.children).toHaveLength(2);
    expect(dom.verdictExtras.querySelector(".wl-watch-toggle")!.textContent).toBe("☆ Watch");
    expect(dom.verdictExtras.querySelector(".wl-share-link")!.href).toBe(`/report?mint=${WOJAK}`);
  });

  it("handles externally pushed {mint, symbol} items via apeguard:watchlist-changed", () => {
    const dom = createFakeDom();
    const store = memoryStorage({
      [WL.STORAGE_KEY]: JSON.stringify([
        {
          mint: WIF,
          symbol: "WIF",
          name: "dogwifhat",
          addedAt: "2026-12-01T00:00:00.000Z",
          last: { verdict: "PASS", checkedAt: "2026-12-02T00:00:00.000Z", topReason: "All checked policy rules passed.", factIds: ["F4"] },
          prev: null,
        },
      ]),
    });

    const ctrl = WL.mountWatchlist({
      window: dom.win,
      document: dom.doc,
      localStorage: store,
      fetch: null,
      Notification: null,
      ApeGuard: null,
      now: () => Date.parse(NOW),
    });
    activeDestroy = ctrl.destroy;

    // External module pushes a new minimal item AND a duplicate of WIF, then dispatches apeguard:watchlist-changed
    const raw = JSON.parse(store.getItem(WL.STORAGE_KEY)!);
    raw.push({ mint: FARTCOIN, symbol: "Fartcoin" });
    raw.push({ mint: WIF, symbol: "WIF" });
    store.setItem(WL.STORAGE_KEY, JSON.stringify(raw));
    dom.win.dispatchEvent({ type: "apeguard:watchlist-changed" });

    const items = ctrl.getState().items;
    expect(items).toHaveLength(2);
    expect(items[0]!.mint).toBe(WIF);
    expect(items[0]!.last?.verdict).toBe("PASS"); // Rich data preserved on merge!
    expect(items[1]!.mint).toBe(FARTCOIN);
    expect(items[1]!.symbol).toBe("Fartcoin");
    expect(items[1]!.addedAt).toBe(NOW);
    expect(dom.watchlistRoot.allText()).toContain("Fartcoin");
  });

  it("enhances wallet scan cards idempotently even when apeguard:scan fires right before cards append", async () => {
    const dom = createFakeDom();
    const store = memoryStorage();
    const ctrl = WL.mountWatchlist({
      window: dom.win,
      document: dom.doc,
      localStorage: store,
      fetch: null,
      Notification: null,
      ApeGuard: null,
      now: () => Date.parse(NOW),
    });
    activeDestroy = ctrl.destroy;

    // Mirror app.js lines 419-427: emit apeguard:scan BEFORE appending article.wallet-token
    dom.win.dispatchEvent({
      type: "apeguard:scan",
      detail: {
        tokens: [{ mint: MEW, symbol: "MEW", name: "cat in a dogs world", verdict: "WARN", reasons: [{ text: "Top-10 > 35%", factIds: ["F7"] }] }],
      },
    });
    const card = dom.doc.createElement("article");
    card.className = "card wallet-token";
    const mono = dom.doc.createElement("p");
    mono.className = "mono muted";
    mono.textContent = MEW;
    card.appendChild(mono);
    dom.scanResults.appendChild(card);

    // Wait one microtask (runs after synchronous scan render)
    await Promise.resolve();
    expect(card.querySelectorAll(".wl-scan-watch")).toHaveLength(1);
    const btn = card.querySelector(".wl-scan-watch")!;
    expect(btn.textContent).toBe("☆ Watch");

    // Re-emitting scan is idempotent (no duplicate Watch buttons)
    dom.win.dispatchEvent({ type: "apeguard:scan", detail: { tokens: [] } });
    await Promise.resolve();
    expect(card.querySelectorAll(".wl-scan-watch")).toHaveLength(1);

    // Clicking the card's Watch button adds MEW and updates button label
    btn.click();
    expect(ctrl.getState().items).toHaveLength(1);
    expect(ctrl.getState().items[0]!.mint).toBe(MEW);
    expect(ctrl.getState().items[0]!.last?.verdict).toBe("WARN");
    expect(btn.textContent).toBe("★ Watching");
  });

  it("alerts with in-page toast on verdict change and only requests/uses Notification when explicitly enabled", async () => {
    const dom = createFakeDom();
    const store = memoryStorage({
      [WL.STORAGE_KEY]: JSON.stringify([
        {
          mint: WIF,
          symbol: "WIF",
          name: "dogwifhat",
          addedAt: "2026-12-04T09:00:00.000Z",
          last: { verdict: "PASS", checkedAt: "2026-12-04T09:50:00.000Z", topReason: "All checked policy rules passed.", factIds: ["F4"] },
          prev: null,
        },
      ]),
    });

    const notifications: { title: string; opts: unknown }[] = [];
    let requestCalls = 0;
    class FakeNotification {
      static permission: "default" | "granted" | "denied" = "default";
      static async requestPermission() {
        requestCalls++;
        FakeNotification.permission = "granted";
        return "granted";
      }
      constructor(title: string, opts: unknown) {
        notifications.push({ title, opts });
      }
    }

    let nextVerdict: "WARN" | "BLOCK" = "WARN";
    const fakeFetch = async () =>
      jsonResponse(
        makeAnalysis({
          mint: WIF,
          symbol: "WIF",
          name: "dogwifhat",
          verdict: nextVerdict,
          rules: [{ rule: "top10_holders", status: nextVerdict === "WARN" ? "warn" : "block", text: "Top-10 share elevated.", factIds: ["F7"] }],
        }),
      );

    const ctrl = WL.mountWatchlist({
      window: dom.win,
      document: dom.doc,
      localStorage: store,
      fetch: fakeFetch,
      Notification: FakeNotification,
      ApeGuard: null,
      now: () => Date.parse(NOW),
      recheckDelayMs: 0,
    });
    activeDestroy = ctrl.destroy;

    // Never auto-requests permission on mount
    expect(requestCalls).toBe(0);

    // Re-check triggers PASS -> WARN: shows in-page toast & change badge, NO browser Notification yet
    await ctrl.recheckSingle(WIF);
    expect(requestCalls).toBe(0);
    expect(notifications).toHaveLength(0);
    const toast1 = dom.body.querySelector(".wl-toast")!;
    expect(toast1).toBeTruthy();
    expect(toast1.allText()).toContain("ApeGuard: WIF PASS → WARN");
    expect(dom.watchlistRoot.querySelector(".wl-change")!.textContent).toBe("PASS → WARN");

    // User clicks "Enable browser alerts" -> requests permission
    const notifBtn = dom.watchlistRoot.querySelector(".wl-notif-btn")!;
    expect(notifBtn.textContent).toBe("Enable browser alerts");
    notifBtn.click();
    await Promise.resolve();
    expect(requestCalls).toBe(1);

    // Next re-check triggers WARN -> BLOCK: fires browser Notification with exact title format!
    nextVerdict = "BLOCK";
    await ctrl.recheckSingle(WIF);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.title).toBe("ApeGuard: WIF WARN → BLOCK");
  });

  it("persists auto re-check toggle in ag-watch-auto and triggers periodic re-checks", async () => {
    vi.useFakeTimers();
    const dom = createFakeDom();
    const store = memoryStorage({
      [WL.STORAGE_KEY]: JSON.stringify([{ mint: WIF, symbol: "WIF" }]),
    });
    let calls = 0;
    const fakeFetch = async () => {
      calls++;
      return jsonResponse(makeAnalysis({ mint: WIF, verdict: "PASS" }));
    };

    const ctrl = WL.mountWatchlist({
      window: dom.win,
      document: dom.doc,
      localStorage: store,
      fetch: fakeFetch,
      Notification: null,
      ApeGuard: null,
      now: () => Date.parse(NOW),
      recheckDelayMs: 0,
      autoIntervalMs: 1000,
    });
    activeDestroy = ctrl.destroy;

    expect(store.getItem(WL.AUTO_KEY)).toBeNull();
    const toggle = dom.watchlistRoot.querySelector(".wl-auto-toggle input")!;
    toggle.dispatchChange(true);
    expect(store.getItem(WL.AUTO_KEY)).toBe("1");

    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(1);

    ctrl.setAutoEnabled(false);
    expect(store.getItem(WL.AUTO_KEY)).toBe("0");
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toBe(1);
  });

  it("obeys strict CSP (no innerHTML, no inline styles, no eval) and renders untrusted text safely via textContent", () => {
    const codeOnly = WATCHLIST_SRC
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "");
    expect(codeOnly).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function/);
    expect(codeOnly).not.toMatch(/\.style\./);
    expect(codeOnly).not.toMatch(/setAttribute\s*\(\s*["']style["']/);

    const dom = createFakeDom();
    const store = memoryStorage();
    const ctrl = WL.mountWatchlist({
      window: dom.win,
      document: dom.doc,
      localStorage: store,
      fetch: null,
      Notification: null,
      ApeGuard: null,
      now: () => Date.parse(NOW),
    });
    activeDestroy = ctrl.destroy;

    const xss = '<img src=x onerror="alert(1)">';
    dom.win.dispatchEvent({
      type: "apeguard:verdict",
      detail: makeAnalysis({
        mint: WIF,
        symbol: xss,
        name: xss,
        verdict: "BLOCK",
        rules: [{ rule: "honeypot", status: "block", text: xss, factIds: ["F1"] }],
      }),
    });
    dom.verdictExtras.querySelector(".wl-watch-toggle")!.click();
    const titleNode = dom.watchlistRoot.querySelector(".wl-title")!;
    expect(titleNode.textContent).toContain(xss);
    expect(dom.watchlistRoot.querySelector("img")).toBeNull();
  });

  it("integrates end-to-end with the local server (/watchlist.js, /watchlist.css, /api/analyze, and 429 retry-after)", async () => {
    const { deps } = setup();
    const s = await startServer(
      {
        ...deps,
        publicBaseUrl: "https://apeguard.test",
        limits: { analyzePerMin: 1, preparePerMin: 10, maxInFlight: 4, cacheTtlMs: 0, maxAmountSol: 1 },
      },
      0,
    );
    const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    try {
      const jsRes = await fetch(base + "/watchlist.js");
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("content-type")).toMatch(/^text\/javascript/);
      expect(await jsRes.text()).toContain("ag-watchlist");

      const cssRes = await fetch(base + "/watchlist.css");
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get("content-type")).toMatch(/^text\/css/);
      expect(await cssRes.text()).toContain(".wl-toolbar");

      const html = await (await fetch(base + "/")).text();
      expect(html).toContain('id="watchlistRoot"');
      expect(html).toContain('id="verdictExtras"');
      expect(html).toContain("/watchlist.js");
      expect(html).toContain("/watchlist.css");

      // Run sequential recheckAll against live local server with analyzePerMin=1:
      // 1st mint succeeds with real fixture analysis, 2nd hits HTTP 429 with Retry-After and stops before 3rd.
      const dom = createFakeDom();
      const store = memoryStorage({
        [WL.STORAGE_KEY]: JSON.stringify([
          { mint: MINT, symbol: "WOJAK" },
          { mint: FARTCOIN, symbol: "Fartcoin" },
          { mint: MEW, symbol: "MEW" },
        ]),
      });
      const ctrl = WL.mountWatchlist({
        window: dom.win,
        document: dom.doc,
        localStorage: store,
        fetch: (path: string) => fetch(base + path),
        Notification: null,
        ApeGuard: null,
        now: () => Date.parse(NOW),
        recheckDelayMs: 0,
      });
      activeDestroy = ctrl.destroy;

      await ctrl.recheckAll();
      const st = ctrl.getState();
      expect(st.items[0]!.last?.verdict).toBe("PASS");
      expect(st.items[1]!.last).toBeNull();
      expect(st.items[2]!.last).toBeNull();
      expect(st.statusErr).toBe(true);
      expect(st.statusMsg).toMatch(/429/);
      expect(st.statusMsg).toMatch(/Retry after \d+s/);
    } finally {
      s.close();
    }
  });

  it("auto-boots cleanly in browser script mode (no module, no leaked globals on window)", () => {
    const dom = createFakeDom();
    const store = memoryStorage();
    const timers: ReturnType<typeof setInterval>[] = [];
    const browserWin: Record<string, unknown> = {
      addEventListener: dom.win.addEventListener.bind(dom.win),
      removeEventListener: dom.win.removeEventListener.bind(dom.win),
      dispatchEvent: dom.win.dispatchEvent.bind(dom.win),
      localStorage: store,
      ApeGuard: { check: () => {}, analysis: () => null },
    };
    const beforeKeys = Object.keys(browserWin).sort();
    const browserDoc = { ...dom.doc, readyState: "complete" };
    const ctx = vm.createContext({
      window: browserWin,
      document: browserDoc,
      setTimeout,
      clearTimeout,
      setInterval: (fn: () => void, ms: number) => {
        const id = setInterval(fn, ms);
        timers.push(id);
        return id;
      },
      clearInterval,
      queueMicrotask,
      Promise,
      Date,
      Math,
      JSON,
      Number,
      String,
      Boolean,
      Array,
      Object,
      RegExp,
      encodeURIComponent,
    });
    try {
      vm.runInContext(WATCHLIST_SRC, ctx, { filename: "public/watchlist.js" });
      expect(Object.keys(browserWin).sort()).toEqual(beforeKeys);
      expect(dom.watchlistRoot.allText()).toContain("No tokens watched yet");
      expect(dom.watchlistRoot.allText()).toContain("Watch Fartcoin");
    } finally {
      for (const id of timers) clearInterval(id);
    }
  });
});
