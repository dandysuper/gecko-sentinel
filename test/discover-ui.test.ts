import { describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import vm from "node:vm";
import { PublicKey } from "@solana/web3.js";
import { MINT } from "./fixtures/data.js";

// Minimal pure-JS DOM harness to exercise public/discover.js without external dependencies.
class FakeNode {
  children: FakeNode[] = [];
  textContent = "";
  constructor(readonly nodeType: number) {}
}

class FakeText extends FakeNode {
  constructor(text: string) {
    super(3);
    this.textContent = text;
  }
}

class FakeElement extends FakeNode {
  className = "";
  id = "";
  type = "";
  title = "";
  href = "";
  target = "";
  rel = "";
  hidden = false;
  disabled = false;
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, ((e?: unknown) => void)[]>();

  constructor(readonly tagName: string) {
    super(1);
  }

  classList = {
    toggle: (cls: string, force?: boolean) => {
      const parts = new Set(this.className.split(/\s+/).filter(Boolean));
      const add = force === undefined ? !parts.has(cls) : force;
      if (add) parts.add(cls);
      else parts.delete(cls);
      this.className = [...parts].join(" ");
    },
    contains: (cls: string) => this.className.split(/\s+/).includes(cls),
  };

  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  append(...nodes: FakeNode[]) {
    for (const n of nodes) this.children.push(n);
  }
  replaceChildren(...nodes: FakeNode[]) {
    this.children = [...nodes];
  }
  addEventListener(type: string, fn: (e?: unknown) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  click() {
    if (this.disabled) return;
    for (const fn of this.listeners.get("click") ?? []) fn();
  }
  allElements(): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      if (n instanceof FakeElement) out.push(n);
      for (const c of n.children) walk(c);
    };
    walk(this);
    return out;
  }
  querySelectorAll(sel: string): FakeElement[] {
    // Supports "button.disc-watch[data-mint]" used by discover.js
    return this.allElements().filter((e) => {
      if (sel === "button.disc-watch[data-mint]") {
        return e.tagName === "button" && e.classList.contains("disc-watch") && Boolean(e.dataset.mint);
      }
      return false;
    });
  }
  fullText(): string {
    const parts: string[] = [];
    const walk = (n: FakeNode) => {
      if (n.textContent) parts.push(n.textContent);
      for (const c of n.children) walk(c);
    };
    walk(this);
    return parts.join(" ").replace(/\s+/g, " ");
  }
}

function sampleResponse(kind: "trending" | "new") {
  return {
    kind,
    screened: true,
    generatedAt: "2026-12-04T12:00:00Z",
    pools: [
      {
        poolName: "WOJAK / SOL",
        poolAddress: "P1",
        dex: "raydium",
        baseToken: { mint: MINT, symbol: "WOJAK", name: "Wojak" },
        priceUsd: 0.002108,
        liquidityUsd: 189262.5,
        volume24hUsd: 150000,
        priceChange24hPct: 14.2,
        poolCreatedAt: "2026-12-03T12:00:00Z",
        poolAgeHours: 24,
        txns24h: { buys: 310, sells: 220 },
        factIds: {
          priceUsd: "F1",
          liquidityUsd: "F2",
          volume24hUsd: "F3",
          priceChange24hPct: "F4",
          poolAgeHours: "F5",
          buys24h: "F6",
          sells24h: "F7",
        },
        trusted: false,
        screen: {
          verdict: "PASS",
          reasons: [{ text: "Mint authority is revoked.", factIds: ["F8"] }],
        },
      },
    ],
    facts: [
      { id: "F1", label: "price USD", value: 0.002108, display: "$0.00211", sourceId: "S1", path: "data[0].attributes.base_token_price_usd", partial: false },
      { id: "F2", label: "liquidity", value: 189262.5, display: "$189.26K", sourceId: "S1", path: "data[0].attributes.reserve_in_usd", partial: false },
      { id: "F3", label: "24h volume", value: 150000, display: "$150.00K", sourceId: "S1", path: "data[0].attributes.volume_usd.h24", partial: false },
      { id: "F4", label: "24h price change", value: 14.2, display: "14.20%", sourceId: "S1", path: "data[0].attributes.price_change_percentage.h24", partial: false },
      { id: "F5", label: "pool age", value: 24, display: "24.0h", sourceId: "S1", path: "data[0].attributes.pool_created_at", partial: false },
      { id: "F6", label: "24h buys", value: 310, display: "310", sourceId: "S1", path: "data[0].attributes.transactions.h24.buys", partial: false },
      { id: "F7", label: "24h sells", value: 220, display: "220", sourceId: "S1", path: "data[0].attributes.transactions.h24.sells", partial: false },
      { id: "F8", label: "Mint authority (Solana RPC)", value: "revoked", display: "revoked", sourceId: "S2", path: "value.data.parsed.info.mintAuthority", partial: false },
    ],
    sources: [
      { id: "S1", kind: "coingecko", label: "CoinGecko trending_pools", endpoint: "/onchain/networks/{network}/trending_pools", url: "https://pro-api.coingecko.com/api/v3/onchain/networks/solana/trending_pools", fetchedAt: "2026-12-04T12:00:00Z" },
    ],
    attribution: "Data: CoinGecko / GeckoTerminal onchain",
  };
}

describe("public/discover.js UI behavior", () => {
  it("lazy-loads via IntersectionObserver, switches tabs, triggers ApeGuard.check, and updates ag-watchlist <= 25 with event", async () => {
    const code = await readFile(resolve(process.cwd(), "public/discover.js"), "utf8");
    const root = new FakeElement("div");
    root.id = "discoverRoot";

    const storage = new Map<string, string>();
    const dispatched: { type: string; detail: unknown }[] = [];
    const winListeners = new Map<string, ((e?: unknown) => void)[]>();
    const checkSpy = vi.fn();
    const fetchSpy = vi.fn(async (url: string) => {
      const kind = url.includes("kind=new") ? "new" : "trending";
      return { ok: true, status: 200, json: async () => sampleResponse(kind) };
    });

    let ioCallback: ((entries: { isIntersecting: boolean }[]) => void) | null = null;
    let ioDisconnected = false;

    class FakeIntersectionObserver {
      constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
        ioCallback = cb;
      }
      observe() {}
      disconnect() {
        ioDisconnected = true;
      }
    }

    class FakeCustomEvent {
      detail: unknown;
      constructor(readonly type: string, init?: { detail?: unknown }) {
        this.detail = init?.detail;
      }
    }

    const document = {
      getElementById: (id: string) => (id === "discoverRoot" ? root : null),
      createElement: (tag: string) => new FakeElement(tag),
      createTextNode: (t: string) => new FakeText(t),
    };

    const windowObj = {
      IntersectionObserver: FakeIntersectionObserver,
      ApeGuard: {
        el: (tag: string, cls?: string, text?: string) => {
          const e = new FakeElement(tag);
          if (cls) e.className = cls;
          if (text !== undefined) e.textContent = text;
          return e;
        },
        check: checkSpy,
      },
      addEventListener: (type: string, fn: (e?: unknown) => void) => {
        const arr = winListeners.get(type) ?? [];
        arr.push(fn);
        winListeners.set(type, arr);
      },
      dispatchEvent: (ev: { type: string; detail: unknown }) => {
        dispatched.push({ type: ev.type, detail: ev.detail });
        for (const fn of winListeners.get(ev.type) ?? []) fn(ev);
      },
    };

    const sandbox = {
      window: windowObj,
      document,
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
      },
      fetch: fetchSpy,
      IntersectionObserver: FakeIntersectionObserver,
      CustomEvent: FakeCustomEvent,
      encodeURIComponent,
      Date,
      Set,
      Array,
      Object,
      JSON,
      String,
      Number,
      Boolean,
      Error,
    };

    vm.runInNewContext(code, sandbox);

    // Lazy load: should NOT have fetched before entering viewport
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(root.fullText()).toContain("Data: CoinGecko / GeckoTerminal onchain");

    // Enter viewport -> triggers initial trending fetch and disconnects observer
    expect(ioCallback).not.toBeNull();
    ioCallback!([{ isIntersecting: true }]);
    await new Promise((r) => setTimeout(r, 10));

    expect(ioDisconnected).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith("/api/discover?kind=trending&screen=1");
    expect(root.fullText()).toContain("WOJAK");
    expect(root.fullText()).toContain("$0.00211");
    expect(root.fullText()).toContain("$189.26K");
    expect(root.fullText()).toContain("+14.20%");
    expect(root.fullText()).toContain("PASS");
    expect(root.fullText()).toContain("Mint authority is revoked.");

    // Click "Full check" -> calls window.ApeGuard.check(MINT)
    const buttons = root.allElements().filter((e) => e.tagName === "button");
    const fullCheckBtn = buttons.find((b) => b.textContent === "Full check")!;
    fullCheckBtn.click();
    expect(checkSpy).toHaveBeenCalledWith(MINT);

    // Click "Watch" -> stores [{mint, symbol}] in localStorage["ag-watchlist"], dispatches event, deduplicates
    const watchBtn = buttons.find((b) => b.classList.contains("disc-watch"))!;
    expect(watchBtn.textContent).toBe("Watch");
    watchBtn.click();
    expect(JSON.parse(storage.get("ag-watchlist")!)).toEqual([{ mint: MINT, symbol: "WOJAK" }]);
    expect(dispatched.some((e) => e.type === "apeguard:watchlist-changed")).toBe(true);
    expect(watchBtn.textContent).toBe("Watching");

    // Clicking Watch again does not duplicate
    const beforeDispatches = dispatched.length;
    watchBtn.click();
    expect(JSON.parse(storage.get("ag-watchlist")!)).toHaveLength(1);
    expect(dispatched.length).toBe(beforeDispatches);

    // Clicking "New pools" tab fetches kind=new
    const newTab = buttons.find((b) => b.textContent === "New pools")!;
    newTab.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchSpy).toHaveBeenCalledWith("/api/discover?kind=new&screen=1");

    // Clicking "Refresh" refetches active tab even when cached in client memory
    const callsBeforeRefresh = fetchSpy.mock.calls.length;
    const refreshBtn = buttons.find((b) => b.textContent === "Refresh")!;
    refreshBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchSpy.mock.calls.length).toBe(callsBeforeRefresh + 1);
    expect(fetchSpy).toHaveBeenLastCalledWith("/api/discover?kind=new&screen=1");

    // Watchlist cap <= 25: prefill 25 other mints, click Watch -> stays at 25 and shows status
    const full25 = Array.from({ length: 25 }, (_, i) => ({ mint: PublicKey.unique().toBase58(), symbol: `T${i}` }));
    storage.set("ag-watchlist", JSON.stringify(full25));
    windowObj.dispatchEvent(new FakeCustomEvent("apeguard:watchlist-changed"));
    const watchBtnAfter = root.allElements().find((e) => e.classList.contains("disc-watch"))!;
    expect(watchBtnAfter.textContent).toBe("Watch");
    watchBtnAfter.click();
    expect(JSON.parse(storage.get("ag-watchlist")!)).toHaveLength(25);
    expect(root.fullText()).toContain("max 25");
  });
});
