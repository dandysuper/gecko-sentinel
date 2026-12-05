import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { startServer } from "../src/server/server.js";
import { setup } from "./fixtures/swap.js";

const ROOT = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");

/** Extract every CoinGecko endpoint path registered via `this.client.get(...)` in endpoints.ts. */
function extractCoinGeckoEndpoints(src: string): string[] {
  const calls = [...src.matchAll(/this\.client\.get\(([\s\S]*?)\);/g)];
  const out: string[] = [];
  for (const [, args] of calls) {
    const quoted = [...(args ?? "").matchAll(/"(\/[^"]+)"/g)].map((m) => m[1]!);
    if (quoted.length) {
      const canonical = quoted[quoted.length - 1]!
        .replace(/\{network(?:_id)?\}/g, "solana")
        .replace(/\{token_address\}/g, "{address}");
      out.push(canonical);
    }
  }
  return [...new Set(out)];
}

describe("site HTML, CSP, navigation & attribution", () => {
  const html = read("public/index.html");

  it("has a 4-item primary nav (Check, Agent, Wallet, Discover), mobile menu button, and all section/sub-section anchors", () => {
    const primaryNav = [
      ["check", "Check"],
      ["agent", "Agent"],
      ["wallet", "Wallet"],
      ["discover", "Discover"],
    ] as const;

    for (const id of ["check", "agent", "wallet", "discover", "about"]) {
      expect(html, `missing <section id="${id}">`).toMatch(new RegExp(`<section[^>]*\\bid="${id}"`));
    }

    // Legacy / deep-link anchors preserved inside Wallet and collapsed About
    expect(html, 'missing id="watchlist" wrapper').toMatch(/<div[^>]*\bid="watchlist"/);
    for (const id of ["how", "blink", "data"]) {
      expect(html, `missing <details id="${id}"> inside #about`).toMatch(new RegExp(`<details[^>]*\\bid="${id}"`));
    }

    const navMatch = html.match(/<nav\b[^>]*id="navLinks"[^>]*>([\s\S]*?)<\/nav>/);
    expect(navMatch, 'missing <nav id="navLinks">').not.toBeNull();
    const navLinks = [...(navMatch?.[1] ?? "").matchAll(/<a\s+href="#([^"]+)">([^<]+)<\/a>/g)].map((m) => [m[1], m[2]]);
    expect(navLinks).toHaveLength(4);
    expect(navLinks).toEqual(primaryNav.map(([id, label]) => [id, label]));

    expect(html).toContain('id="navMenuBtn"');
    expect(html).toContain('aria-controls="navLinks"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('src="/nav.js?v=__ASSET_V__"');

    // Hero no longer repeats navigation via floating link row
    expect(html).not.toContain('class="hero-links');
  });

  it("folds Watchlist into #wallet with CSP-safe segmented tabs and preserves all mount roots & How it works pillars", () => {
    for (const rootId of ["agentRoot", "portfolioSummary", "discoverRoot", "watchlistRoot", "verdictExtras"]) {
      expect(html, `missing #${rootId}`).toContain(`id="${rootId}"`);
    }

    const walletSec = html.match(/<section[^>]*id="wallet"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "";
    expect(walletSec).toContain('id="watchlist"');
    expect(walletSec).toContain('id="watchlistRoot"');
    expect(walletSec).toContain('role="tablist"');
    const holdingsBtn = walletSec.match(/<button\b[^>]*id="walletTabHoldings"[^>]*>/)?.[0] ?? "";
    const watchlistBtn = walletSec.match(/<button\b[^>]*id="walletTabWatchlist"[^>]*>/)?.[0] ?? "";
    expect(holdingsBtn).toContain('role="tab"');
    expect(holdingsBtn).toContain('aria-selected="true"');
    expect(holdingsBtn).toContain('data-wallet-tab="holdings"');
    expect(watchlistBtn).toContain('role="tab"');
    expect(watchlistBtn).toContain('aria-selected="false"');
    expect(watchlistBtn).toContain('data-wallet-tab="watchlist"');

    const aboutSec = html.match(/<section[^>]*id="about"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "";
    expect(aboutSec).toContain('id="how"');
    expect(aboutSec).toContain('id="blink"');
    expect(aboutSec).toContain('id="data"');

    const how = html.match(/<details[^>]*id="how"[^>]*>([\s\S]*?)<\/details>/)?.[1] ?? "";
    expect(how).toContain("<h3>Agent</h3>");
    expect(how).toContain("<h3>Policy</h3>");
    expect(how).toContain("<h3>Wallet</h3>");

    const blink = html.match(/<details[^>]*id="blink"[^>]*>([\s\S]*?)<\/details>/)?.[1] ?? "";
    for (const id of ["blinkUrl", "copyBlink", "previewBlink", "inspectBtn"]) {
      expect(blink, `missing #${id} in #blink`).toContain(`id="${id}"`);
    }
  });

  it("satisfies strict CSP (no inline scripts, styles, style attributes, or on* handlers)", () => {
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scriptTags.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scriptTags) {
      expect(attrs, "script tag must load external src").toMatch(/\bsrc="\/[^"]+"/);
      expect(body?.trim() ?? "", "script tag must have empty body").toBe("");
    }
    expect(html).not.toMatch(/<style\b/i);
    expect(html).not.toMatch(/\bstyle\s*=/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it("keeps CoinGecko & GeckoTerminal attribution intact in footer and #data without redundant inline verdict attribution", () => {
    const footer = html.match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/)?.[1] ?? "";
    expect(footer).toContain("Market data by CoinGecko API &amp; GeckoTerminal.");
    const dataSec = html.match(/<details[^>]*id="data"[^>]*>([\s\S]*?)<\/details>/)?.[1] ?? "";
    expect(dataSec).toContain("CoinGecko API");
    expect(dataSec).toContain("GeckoTerminal");
    expect(html).not.toContain('class="attr-inline"');
  });
});

describe("v5 design touches (touches.css)", () => {
  it("is linked last, served with a versioned URL, honors reduced motion and avoids inline styles", async () => {
    const html = read("public/index.html");
    const links = [...html.matchAll(/<link rel="stylesheet" href="(\/[a-z]+\.css)/g)].map((m) => m[1]);
    expect(links.at(-1)).toBe("/touches.css");
    const css = read("public/touches.css");
    expect(css).toContain("prefers-reduced-motion");
    expect(css).not.toMatch(/@import|url\(\s*["']?https?:/);
    expect(html).toMatch(/class="legend[^"]*"[^>]*aria-label/);

    const { deps } = setup();
    const server = await startServer({ ...deps, publicBaseUrl: "https://apeguard.test" }, 0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const res = await fetch(base + "/touches.css");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/css/);
      const og = await fetch(base + "/og.png");
      expect(og.status).toBe(200);
    } finally {
      server.close();
    }
  });
});

describe("nav.js static delivery, CSP safety & behavior", () => {
  it("uses IntersectionObserver, adheres to strict CSP, and is served on GET/HEAD /nav.js", async () => {
    const navJs = read("public/nav.js");
    expect(navJs).toContain("IntersectionObserver");
    expect(navJs).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|setAttribute\(\s*["']style["']|\.style\./);

    const { deps } = setup();
    const server = await startServer({ ...deps, publicBaseUrl: "https://apeguard.test" }, 0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const res = await fetch(base + "/nav.js");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/javascript/);
      expect(await res.text()).toContain("IntersectionObserver");

      const head = await fetch(base + "/nav.js", { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toMatch(/^text\/javascript/);
      expect((await head.text()).length).toBe(0);

      const page = await fetch(base + "/");
      expect(page.headers.get("content-security-policy")).toMatch(/script-src 'self'/);
      expect(await page.text()).toMatch(/\/nav\.js\?v=/);
    } finally {
      server.close();
    }
  });

  it("handles mobile dropdown, Wallet tabs + #watchlist hash, and About <details> hash anchors", () => {
    const navJs = read("public/nav.js");

    type Listener = (ev: Record<string, unknown>) => void;
    class NodeStub {
      tagName: string;
      id = "";
      hidden = false;
      open = false;
      textContent = "";
      focused = false;
      scrolled = false;
      order = 0;
      classes = new Set<string>();
      attrs = new Map<string, string>();
      children: NodeStub[] = [];
      listeners = new Map<string, Listener[]>();
      classList = {
        toggle: (cls: string, force?: boolean) => {
          const next = force === undefined ? !this.classes.has(cls) : Boolean(force);
          if (next) this.classes.add(cls);
          else this.classes.delete(cls);
          return next;
        },
        contains: (cls: string) => this.classes.has(cls),
      };
      constructor(tag: string, id = "", attrs: Record<string, string> = {}) {
        this.tagName = tag.toUpperCase();
        this.id = id;
        for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
      }
      setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
      getAttribute(k: string) { return this.attrs.get(k) ?? null; }
      removeAttribute(k: string) { this.attrs.delete(k); }
      addEventListener(type: string, fn: Listener) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      dispatch(type: string, ev: Record<string, unknown> = {}) {
        const event = { target: this, stopPropagation() {}, preventDefault() {}, ...ev };
        for (const fn of this.listeners.get(type) ?? []) fn(event);
      }
      contains(target: unknown): boolean {
        if (target === this) return true;
        return this.children.some((c) => c.contains(target));
      }
      focus() { this.focused = true; }
      scrollIntoView() { this.scrolled = true; }
      compareDocumentPosition(other: NodeStub) { return this.order < other.order ? 4 : 2; }
      querySelectorAll(sel: string) {
        if (sel === 'a[href^="#"]') return this.children.filter((c) => c.tagName === "A");
        return [];
      }
    }

    function bootNav(opts: { hash?: string; storage?: Record<string, string> } = {}) {
      const store = new Map<string, string>(Object.entries(opts.storage ?? {}));
      const nav = new NodeStub("header", "nav");
      const menuBtn = new NodeStub("button", "navMenuBtn", { "aria-expanded": "false" });
      const navLinks = new NodeStub("nav", "navLinks");
      const aAgent = new NodeStub("a", "", { href: "#agent" });
      const aCheck = new NodeStub("a", "", { href: "#check" });
      const aWallet = new NodeStub("a", "", { href: "#wallet" });
      const aDiscover = new NodeStub("a", "", { href: "#discover" });
      navLinks.children.push(aCheck, aAgent, aWallet, aDiscover);
      nav.children.push(menuBtn, navLinks);

      // DOM order: check -> agent -> wallet -> discover
      const secCheck = new NodeStub("section", "check"); secCheck.order = 1;
      const secAgent = new NodeStub("section", "agent"); secAgent.order = 2;
      const secWallet = new NodeStub("section", "wallet"); secWallet.order = 3;
      const secDiscover = new NodeStub("section", "discover"); secDiscover.order = 4;

      const tabHoldings = new NodeStub("button", "walletTabHoldings", { "data-wallet-tab": "holdings", "aria-selected": "true" });
      tabHoldings.classes.add("active");
      const tabWatchlist = new NodeStub("button", "walletTabWatchlist", { "data-wallet-tab": "watchlist", "aria-selected": "false" });
      const countBadge = new NodeStub("span", "watchlistTabCount");
      countBadge.hidden = true;
      const holdingsPanel = new NodeStub("div", "walletHoldings");
      const watchlistPanel = new NodeStub("div", "watchlist");
      watchlistPanel.hidden = true;
      const scanForm = new NodeStub("form", "scanForm");

      const detHow = new NodeStub("details", "how");
      const detBlink = new NodeStub("details", "blink");
      const detData = new NodeStub("details", "data");
      const outside = new NodeStub("div", "outside");

      const byId = new Map<string, NodeStub>(
        [nav, menuBtn, navLinks, secCheck, secAgent, secWallet, secDiscover, tabHoldings, tabWatchlist, countBadge, holdingsPanel, watchlistPanel, scanForm, detHow, detBlink, detData].map((n) => [n.id, n]),
      );

      const docListeners = new Map<string, Listener[]>();
      const winListeners = new Map<string, Listener[]>();
      const locationObj = { hash: opts.hash ?? "" };

      const doc = {
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelectorAll: (sel: string) => (sel === "[data-wallet-tab]" ? [tabHoldings, tabWatchlist] : []),
        addEventListener: (type: string, fn: Listener) => {
          const list = docListeners.get(type) ?? [];
          list.push(fn);
          docListeners.set(type, list);
        },
        dispatch: (type: string, ev: Record<string, unknown> = {}) => {
          for (const fn of docListeners.get(type) ?? []) fn(ev);
        },
      };

      const win = {
        addEventListener: (type: string, fn: Listener) => {
          const list = winListeners.get(type) ?? [];
          list.push(fn);
          winListeners.set(type, list);
        },
        dispatch: (type: string, ev: Record<string, unknown> = {}) => {
          for (const fn of winListeners.get(type) ?? []) fn(ev);
        },
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        innerHeight: 800,
      };

      const localStorage = {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => { store.set(k, String(v)); },
      };

      vm.runInNewContext(navJs, { document: doc, window: win, location: locationObj, localStorage });
      return { nav, menuBtn, aAgent, aCheck, aWallet, tabHoldings, tabWatchlist, countBadge, holdingsPanel, watchlistPanel, detHow, detBlink, detData, outside, doc, win, locationObj, store };
    }

    // 1. Default load: DOM-first section (#check) active, Holdings tab active, mobile menu closes on click/Escape/outside click
    const h1 = bootNav({ storage: { "ag-watchlist": JSON.stringify([{ mint: "m1" }, { mint: "m2" }]) } });
    expect(h1.aCheck.classList.contains("active")).toBe(true);
    expect(h1.holdingsPanel.hidden).toBe(false);
    expect(h1.watchlistPanel.hidden).toBe(true);
    expect(h1.countBadge.hidden).toBe(false);
    expect(h1.countBadge.textContent).toBe("2");

    h1.menuBtn.dispatch("click");
    expect(h1.nav.classList.contains("open")).toBe(true);
    expect(h1.menuBtn.getAttribute("aria-expanded")).toBe("true");
    h1.doc.dispatch("keydown", { key: "Escape" });
    expect(h1.nav.classList.contains("open")).toBe(false);
    expect(h1.menuBtn.focused).toBe(true);

    h1.menuBtn.dispatch("click");
    h1.doc.dispatch("click", { target: h1.outside });
    expect(h1.nav.classList.contains("open")).toBe(false);

    h1.menuBtn.dispatch("click");
    h1.aAgent.dispatch("click");
    expect(h1.nav.classList.contains("open")).toBe(false);
    expect(h1.aAgent.classList.contains("active")).toBe(true);

    // Switch to Watchlist tab & persist; scan event switches back to Holdings
    h1.tabWatchlist.dispatch("click");
    expect(h1.tabWatchlist.getAttribute("aria-selected")).toBe("true");
    expect(h1.tabHoldings.getAttribute("aria-selected")).toBe("false");
    expect(h1.watchlistPanel.hidden).toBe(false);
    expect(h1.holdingsPanel.hidden).toBe(true);
    expect(h1.store.get("ag-wallet-tab")).toBe("watchlist");

    h1.win.dispatch("apeguard:scan");
    expect(h1.holdingsPanel.hidden).toBe(false);
    expect(h1.watchlistPanel.hidden).toBe(true);

    // Hashchange to #blink opens the collapsed <details id="blink">
    h1.locationObj.hash = "#blink";
    h1.win.dispatch("hashchange");
    expect(h1.detBlink.open).toBe(true);

    // 2. Loading with #watchlist hash overrides saved "holdings" tab and highlights Wallet
    const h2 = bootNav({ hash: "#watchlist", storage: { "ag-wallet-tab": "holdings" } });
    expect(h2.watchlistPanel.hidden).toBe(false);
    expect(h2.holdingsPanel.hidden).toBe(true);
    expect(h2.tabWatchlist.getAttribute("aria-selected")).toBe("true");
    expect(h2.aWallet.classList.contains("active")).toBe(true);

    // 3. Loading with #data hash opens <details id="data">
    const h3 = bootNav({ hash: "#data" });
    expect(h3.detData.open).toBe(true);
    expect(h3.detHow.open).toBe(false);
  });
});

describe("README & .env.example completeness", () => {
  const readme = read("README.md");
  const endpointsSrc = read("src/coingecko/endpoints.ts");
  const indexHtml = read("public/index.html");
  const envExample = read(".env.example");

  it("README mentions every CoinGecko endpoint path defined in src/coingecko/endpoints.ts", () => {
    const endpoints = extractCoinGeckoEndpoints(endpointsSrc);
    expect(endpoints.length).toBeGreaterThanOrEqual(17);
    for (const path of endpoints) {
      expect(readme, `README.md missing CoinGecko endpoint ${path}`).toContain(path);
      expect(indexHtml, `public/index.html #data missing CoinGecko endpoint ${path}`).toContain(path);
    }
  });

  it("README covers live URL, agent chat tools, Solana RPC methods, and API routes", () => {
    expect(readme).toContain("https://apeguard.jebus.bond");
    for (const tool of [
      "check_token",
      "explain_verdict",
      "scan_wallet",
      "market_data",
      "trending_pools",
      "new_pools",
      "ohlcv",
      "compare_tokens",
      "prepare_buy",
      "prepare_exit",
    ]) {
      expect(readme, `README.md missing agent tool ${tool}`).toContain(tool);
    }
    for (const rpc of [
      "getAccountInfo",
      "getMultipleAccounts",
      "getTokenAccountsByOwner",
      "getBalance",
      "getTokenAccountBalance",
      "getAddressLookupTable",
      "simulateTransaction",
    ]) {
      expect(readme, `README.md missing Solana RPC method ${rpc}`).toContain(rpc);
    }
    for (const route of [
      "/api/analyze",
      "/api/prepare",
      "/api/wallet/scan",
      "/api/swap/exit",
      "/api/agent/chat",
      "/api/discover",
      "/api/actions/swap",
      "/api/actions/exit",
      "/actions.json",
      "/report",
    ]) {
      expect(readme, `README.md missing route ${route}`).toContain(route);
    }
  });

  it(".env.example documents required config vars with placeholders only", () => {
    for (const key of [
      "COINGECKO_PRO_API_KEY",
      "SOLANA_RPC_URL",
      "LLM_API_KEY",
      "AGENT_MAX_STEPS",
      "WALLET_SCAN_MAX",
      "DAILY_UPSTREAM_CAP",
      "PUBLIC_BASE_URL",
      "ASSET_VERSION",
      "TRUST_PROXY",
      "EDGE_SECRET",
    ]) {
      expect(envExample, `.env.example missing ${key}`).toContain(key);
    }
    // Sanity check: no real CoinGecko / OpenAI / Telegram secrets leaked into .env.example.
    expect(envExample).not.toMatch(/CG-[A-Za-z0-9]{20,}/);
    expect(envExample).not.toMatch(/\bsk-[A-Za-z0-9]{20,}/);
    expect(envExample).not.toMatch(/\d{8,}:[A-Za-z0-9_-]{20,}/);
  });
});
