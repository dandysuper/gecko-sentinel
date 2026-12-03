import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PublicKey } from "@solana/web3.js";
import { startServer, ACTION_VERSION, SOLANA_MAINNET_CAIP2, parseAmountSol } from "../src/server/server.js";
import { MINT } from "./fixtures/data.js";
import { WALLET, setup } from "./fixtures/swap.js";

// TEST FIXTURES: mocked CoinGecko / Jupiter / RPC (see fixtures/swap.ts); nothing here is live data.
const KEY = "CG-SECRET-TEST-KEY";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const J = async (r: Response): Promise<any> => r.json();
let server: Server, base: string, log: string[];
let blockedBase: string, blockedServer: Server;

async function boot(opts: Parameters<typeof setup>[0] = {}, limits = {}) {
  const { deps, log } = setup(opts);
  const s = await startServer({ ...deps, secrets: [KEY], publicBaseUrl: "https://apeguard.test", limits: { analyzePerMin: 1000, preparePerMin: 1000, maxInFlight: 4, cacheTtlMs: 0, maxAmountSol: 1, ...limits } }, 0);
  return { s, base: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, log };
}

beforeAll(async () => {
  ({ s: server, base, log } = await boot());
  ({ s: blockedServer, base: blockedBase } = await boot({ rpcAuth: { mintAuthority: "AuthXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX", freezeAuthority: null } }));
});
afterAll(() => { server.close(); blockedServer.close(); });

describe("static + CORS", () => {
  it("serves the UI, icon and web3 bundle", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain("ApeGuard");
    expect(html).toContain('<section id="wallet"');
    const icon = await fetch(base + "/icon.png");
    expect(icon.headers.get("content-type")).toBe("image/png");
    expect((await icon.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    expect((await fetch(base + "/vendor/web3.js")).status).toBe(200);
    expect((await fetch(base + "/logo.webp")).headers.get("content-type")).toBe("image/webp");
    expect((await fetch(base + "/og.png")).headers.get("content-type")).toBe("image/png");
    expect((await fetch(base + "/favicon.ico")).headers.get("content-type")).toMatch(/icon/);
    const headIcon = await fetch(base + "/icon.png", { method: "HEAD" });
    expect(headIcon.status).toBe(200);
    expect(headIcon.headers.get("content-type")).toBe("image/png");
    expect((await headIcon.text()).length).toBe(0);
    expect((await fetch(base + "/../package.json")).status).toBe(404);
  });
  it("serves CSS as text/css, versions asset URLs, and answers HEAD without JSON", async () => {
    const css = await fetch(base + "/style.css");
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toMatch(/^text\/css/);
    expect(await css.text()).toMatch(/html\s*\{/);
    const page = await fetch(base + "/");
    expect(page.headers.get("content-type")).toMatch(/^text\/html/);
    expect(page.headers.get("cache-control")).toMatch(/no-store/);
    expect(page.headers.get("content-security-policy")).toMatch(/font-src 'self'/);
    const html = await page.text();
    expect(html).toMatch(/style\.css\?v=/);
    expect(html).not.toContain("__ASSET_V__");
    expect(html).not.toContain("__PUBLIC_BASE__");
    expect(html).toMatch(/apple-touch-icon/);
    expect(html).toMatch(/og\.png\?v=/);
    expect(html).toContain("https://apeguard.test/og.png");
    const headCss = await fetch(base + "/style.css", { method: "HEAD" });
    expect(headCss.status).toBe(200);
    expect(headCss.headers.get("content-type")).toMatch(/^text\/css/);
    expect(headCss.headers.get("content-type")).not.toMatch(/json/);
    expect((await headCss.text()).length).toBe(0);
  });
  it("serves the /blink preview with versioned official SDK assets and a page-specific CSP", async () => {
    const page = await fetch(base + "/blink");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toMatch(/^text\/html/);
    expect(page.headers.get("cache-control")).toMatch(/no-store/);
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toMatch(/script-src 'self'/);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).toMatch(/style-src 'self' 'unsafe-inline'/);
    expect(csp).toMatch(/connect-src 'self' https:\/\/api\.mainnet-beta\.solana\.com/);
    expect(csp).toMatch(/font-src 'self'/);
    const html = await page.text();
    expect(html).toContain("Blink preview");
    expect(html).toMatch(/blink\.js\?v=/);
    expect(html).toMatch(/blink\.css\?v=/);
    expect(html).not.toContain("__ASSET_V__");
    expect(html).not.toContain("__PUBLIC_BASE__");
    const home = await (await fetch(base + "/")).text();
    expect(home).toMatch(/href="\/blink"/);
    const js = await fetch(base + "/blink.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toMatch(/^text\/javascript/);
    expect(js.headers.get("cache-control")).toMatch(/immutable/);
    expect((await js.text()).length).toBeGreaterThan(1000);
    const css = await fetch(base + "/blink.css");
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toMatch(/^text\/css/);
    expect(await css.text()).toMatch(/\.blink/);
    for (const path of ["/blink", "/blink.js", "/blink.css"]) {
      const head = await fetch(base + path, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).not.toMatch(/json/);
      expect((await head.text()).length).toBe(0);
    }
    const alias = await fetch(base + "/blink.html");
    expect(alias.status).toBe(200);
    expect(alias.headers.get("content-type")).toMatch(/^text\/html/);
  });

  it("answers OPTIONS preflight with Actions CORS headers", async () => {
    const r = await fetch(base + "/api/actions/swap", { method: "OPTIONS" });
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("access-control-allow-headers")).toMatch(/X-Accept-Action-Version/);
    expect(r.headers.get("access-control-expose-headers")).toMatch(/X-Action-Version/);
    expect(r.headers.get("x-action-version")).toBe(ACTION_VERSION);
    expect(r.headers.get("x-blockchain-ids")).toBe(SOLANA_MAINNET_CAIP2);
  });
  it("actions.json maps Action paths", async () => {
    const j = await J(await fetch(base + "/actions.json"));
    expect(j.rules[0]).toEqual({ pathPattern: "/api/actions/**", apiPath: "/api/actions/**" });
  });
});

describe("/api/analyze", () => {
  it("returns verdict, cited rules, facts and credential-free sources", async () => {
    const r = await fetch(`${base}/api/analyze?mint=${MINT}&amountSol=0.1`);
    expect(r.status).toBe(200);
    const j = await J(r);
    expect(["PASS", "WARN", "BLOCK"]).toContain(j.verdict);
    expect(j.rules.length).toBeGreaterThan(4);
    const ids = new Set(j.facts.map((f: { id: string }) => f.id));
    for (const rule of j.rules) for (const id of rule.factIds) expect(ids.has(id)).toBe(true);
    expect(JSON.stringify(j)).not.toContain(KEY);
    expect(j.attribution).toMatch(/CoinGecko/);
  });
  it("validates input", async () => {
    expect((await fetch(`${base}/api/analyze?mint=nope`)).status).toBe(400);
    expect((await fetch(`${base}/api/analyze?mint=${MINT}&amountSol=5`)).status).toBe(400);
    expect((await fetch(`${base}/api/analyze?mint=${MINT}&amountSol=1e3`)).status).toBe(400);
  });
  it("parseAmountSol bounds", () => {
    expect(parseAmountSol("0.1", 1)).toBe(0.1);
    expect(() => parseAmountSol("0", 1)).toThrow();
    expect(() => parseAmountSol("1.5", 1)).toThrow();
    expect(() => parseAmountSol("0.0000000001", 1)).toThrow();
  });
});

describe("Solana Action", () => {
  it("GET returns a valid ActionGetResponse with absolute icon/hrefs", async () => {
    const r = await fetch(`${base}/api/actions/swap?mint=${MINT}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("x-action-version")).toBe(ACTION_VERSION);
    const j = await J(r);
    expect(j.type).toBe("action");
    expect(j.icon).toBe("https://apeguard.test/icon.png?v=dev");
    expect(j.title).toContain("policy check");
    expect(j.label).toBeTruthy();
    expect(j.links.actions.length).toBeGreaterThanOrEqual(3);
    for (const a of j.links.actions) expect(a.href.startsWith("https://apeguard.test/api/actions/swap?mint=")).toBe(true);
    expect(j.links.actions.at(-1).parameters[0]).toMatchObject({ name: "amountSol", type: "number" });
    expect(j.disabled).toBeUndefined();
  });
  it("GET for a BLOCKed token is disabled with an error message", async () => {
    const j = await J(await fetch(`${blockedBase}/api/actions/swap?mint=${MINT}`));
    expect(j.disabled).toBe(true);
    expect(j.error.message).toMatch(/Blocked by policy/);
  });
  it("POST returns an unsigned transaction only after the PASS gate (fresh evidence each time)", async () => {
    const before = log.filter((x) => x === "quote").length;
    const r = await fetch(`${base}/api/actions/swap?mint=${MINT}&amountSol=0.1`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account: WALLET }) });
    const j = await J(r);
    expect(r.status).toBe(200);
    expect(j.type).toBe("transaction");
    expect(Buffer.from(j.transaction, "base64").length).toBeGreaterThan(100);
    expect(j.message).toMatch(/ApeGuard PASS/);
    expect(log.filter((x) => x === "quote").length).toBe(before + 1);
  });
  it("POST for a BLOCKed token is a 422 with a cited message and no transaction", async () => {
    const r = await fetch(`${blockedBase}/api/actions/swap?mint=${MINT}&amountSol=0.1`, { method: "POST", body: JSON.stringify({ account: WALLET }) });
    expect(r.status).toBe(422);
    const j = await J(r);
    expect(j.transaction).toBeUndefined();
    expect(j.message).toMatch(/ApeGuard refused: .*verdict is BLOCK/);
    expect(j.message).toMatch(/\[F\d+\]/);
  });
  it("POST validates the account", async () => {
    const r = await fetch(`${base}/api/actions/swap?mint=${MINT}&amountSol=0.1`, { method: "POST", body: JSON.stringify({ account: "nope" }) });
    expect(r.status).toBe(400);
  });
  it("POST for a low-SOL wallet is a 422 with a plain funds message and no transaction", async () => {
    const { s, base: b } = await boot({ lamports: 890_000n });
    const r = await fetch(`${b}/api/actions/swap?mint=${MINT}&amountSol=0.1`, { method: "POST", body: JSON.stringify({ account: WALLET }) });
    expect(r.status).toBe(422);
    const j = await J(r);
    expect(j.transaction).toBeUndefined();
    expect(j.message).toMatch(/^Not enough SOL: wallet has 0\.00089 SOL, this swap needs about /);
    expect(j.message).not.toMatch(/Custom":1/);
    expect(j.detail).toMatch(/balance=0\.00089 SOL/);
    s.close();
  });
});

describe("/api/sol-balance", () => {
  it("returns SOL, overhead and a suggested max for a valid account", async () => {
    const j = await J(await fetch(`${base}/api/sol-balance?account=${WALLET}`));
    expect(j.account).toBe(WALLET);
    expect(j.sol).toBe("10");
    expect(Number(j.overheadSol)).toBeGreaterThan(0);
    expect(j.suggestedMaxSol).toBe("1");
    expect(typeof j.wsolAtaExists).toBe("boolean");
    expect((await fetch(`${base}/api/sol-balance?account=nope`)).status).toBe(400);
  });
});

describe("/api/prepare", () => {
  it("prepares for PASS, rejects unknown fields and oversize bodies", async () => {
    const body = JSON.stringify({ mint: MINT, amountSol: "0.1", account: WALLET });
    const ok = await J(await fetch(`${base}/api/prepare`, { method: "POST", body }));
    expect(ok.status).toBe("prepared");
    expect(ok.note).toMatch(/Only your wallet signs/);
    expect((await fetch(`${base}/api/prepare`, { method: "POST", body: JSON.stringify({ mint: MINT, amountSol: "0.1", account: WALLET, evil: 1 }) })).status).toBe(400);
    expect((await fetch(`${base}/api/prepare`, { method: "POST", body: "x".repeat(5000) })).status).toBe(413);
  });
  it("refuses a BLOCKed token with facts", async () => {
    const r = await fetch(`${blockedBase}/api/prepare`, { method: "POST", body: JSON.stringify({ mint: MINT, amountSol: "0.1", account: WALLET }) });
    expect(r.status).toBe(422);
    const j = await J(r);
    expect(j.status).toBe("refused");
    expect(j.unsignedTransaction).toBeUndefined();
    expect(j.factIds.length).toBeGreaterThan(0);
  });
  it("refuses a low-SOL wallet with a plain message and a raw detail, and does not return a transaction", async () => {
    const { s, base: b } = await boot({ lamports: 890_000n });
    const r = await fetch(`${b}/api/prepare`, { method: "POST", body: JSON.stringify({ mint: MINT, amountSol: "0.1", account: WALLET }) });
    expect(r.status).toBe(422);
    const j = await J(r);
    expect(j.unsignedTransaction).toBeUndefined();
    expect(j.message).toMatch(/^Not enough SOL: wallet has 0\.00089 SOL, this swap needs about /);
    expect(j.reasons[0]).toMatch(/^Not enough SOL:/);
    expect(j.detail).toMatch(/balance=0\.00089 SOL/);
    s.close();
  });
});

describe("abuse protection", () => {
  it("rate limits per IP and never echoes secrets in errors", async () => {
    const { s, base: b } = await boot({}, { analyzePerMin: 2 });
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await fetch(`${b}/api/analyze?mint=${PublicKey.unique().toBase58()}`)).status);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(1);
    const limited = await fetch(`${b}/api/analyze?mint=${MINT}`);
    expect(limited.headers.get("retry-after")).toBeTruthy();
    s.close();
  });
  it("upstream failures return a generic 502 without leaking the key", async () => {
    const { deps } = setup();
    const boom = { ...deps, cg: { onchainToken: async () => { throw new Error(`failed with ${KEY}`); } } as never };
    const s = await startServer({ ...boom, secrets: [KEY], limits: { analyzePerMin: 100, preparePerMin: 100, maxInFlight: 4, cacheTtlMs: 0, maxAmountSol: 1 } }, 0);
    const b = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const r = await fetch(`${b}/api/analyze?mint=${PublicKey.unique().toBase58()}`);
    expect([502, 200]).toContain(r.status);
    expect(await r.text()).not.toContain(KEY);
    s.close();
  });
  it("global daily upstream cap returns 503 once exhausted", async () => {
    const { s, base: b } = await boot({}, { dailyUpstreamCap: 2 });
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await fetch(`${b}/api/analyze?mint=${PublicKey.unique().toBase58()}`)).status);
    expect(codes.filter((c) => c === 503).length).toBe(2);
    expect(codes.slice(0, 2).every((c) => c !== 503)).toBe(true);
    s.close();
  });
  it("behind a proxy, spoofed cf-connecting-ip does not dodge the per-IP limit unless Cloudflare is trusted", async () => {
    const { deps } = setup();
    const lim = { analyzePerMin: 2, preparePerMin: 100, maxInFlight: 4, cacheTtlMs: 0, maxAmountSol: 1 };
    const run = async (trustCloudflare: boolean) => {
      const s = await startServer({ ...deps, secrets: [KEY], trustProxy: true, trustCloudflare, limits: lim }, 0);
      const b = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) codes.push((await fetch(`${b}/api/analyze?mint=${MINT}`, { headers: { "x-forwarded-for": "203.0.113.9", "cf-connecting-ip": `198.51.100.${i}` } })).status);
      s.close();
      return codes;
    };
    expect((await run(false)).filter((c) => c === 429).length).toBeGreaterThanOrEqual(1);
    expect((await run(true)).filter((c) => c === 429).length).toBe(0);
  });
  it("edge secret: x-apeguard-client-ip is only trusted with the right secret", async () => {
    const { deps } = setup();
    const lim = { analyzePerMin: 2, preparePerMin: 100, maxInFlight: 4, cacheTtlMs: 0, maxAmountSol: 1 };
    const run = async (secret: string) => {
      const s = await startServer({ ...deps, secrets: [KEY], trustProxy: true, edgeSecret: "s3cret-value", limits: lim }, 0);
      const b = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) codes.push((await fetch(`${b}/api/analyze?mint=${MINT}`, { headers: { "x-apeguard-client-ip": `198.51.100.${i}`, "x-apeguard-edge-secret": secret } })).status);
      s.close();
      return codes;
    };
    expect((await run("wrong")).filter((c) => c === 429).length).toBeGreaterThanOrEqual(1);
    expect((await run("s3cret-value")).filter((c) => c === 429).length).toBe(0);
  });
});
