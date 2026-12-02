/**
 * First-party Blink preview: official @dialectlabs/blinks renderer, self-hosted.
 * Fetches the Action directly (Dialect proxy/registry are paused) and signs
 * via Phantom or any wallet-standard Solana wallet.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { Blink } from "@dialectlabs/blinks";
import {
  BlinkInstance,
  createSignMessageText,
  setProxyUrl,
  type SignMessageData,
} from "@dialectlabs/blinks-core";
import { BlinkSolanaConfig } from "@dialectlabs/blinks-core/solana";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";

// Do not route Action or icon fetches through proxy.dial.to (currently down).
setProxyUrl("");

const RPC = "https://api.mainnet-beta.solana.com";
const FARTCOIN = "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump";
const MEW = "MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5";
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

type StandardWallet = {
  name: string;
  chains: string[];
  features: Record<string, {
    connect?: () => Promise<{ accounts: StandardAccount[] }>;
    signAndSendTransaction?: (opts: { account: StandardAccount; transaction: Uint8Array; chain: string }) => Promise<{ signature: Uint8Array }[]>;
    signMessage?: (opts: { account: StandardAccount; message: Uint8Array }) => Promise<{ signature: Uint8Array }[]>;
  }>;
};
type StandardAccount = { address?: string; publicKey: Uint8Array };
type Connected =
  | { kind: "standard"; wallet: StandardWallet; account: StandardAccount; address: string; name: string }
  | { kind: "phantom"; provider: PhantomProvider; address: string; name: string };
type PhantomProvider = {
  connect: () => Promise<{ publicKey: { toString(): string } }>;
  signAndSendTransaction: (tx: VersionedTransaction) => Promise<{ signature: string }>;
  signMessage?: (msg: Uint8Array, enc?: string) => Promise<{ signature: Uint8Array }>;
};

declare global {
  interface Window {
    phantom?: { solana?: PhantomProvider };
  }
}

function encodeBs58(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const size = (((bytes.length - zeros) * 138) / 100 + 1) | 0;
  const buf = new Uint8Array(size);
  let length = 0;
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i]!;
    let j = 0;
    for (let k = size - 1; k >= 0 && (carry !== 0 || j < length); k--, j++) {
      carry += 256 * buf[k]!;
      buf[k] = carry % 58;
      carry = (carry / 58) | 0;
    }
    length = j;
  }
  let i = size - length;
  while (i < size && buf[i] === 0) i++;
  let s = "1".repeat(zeros);
  for (; i < size; i++) s += ALPHA[buf[i]!]!;
  return s;
}

function decodeB64(str: string): Uint8Array {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toAddress(account: StandardAccount): string {
  return account.address || new PublicKey(account.publicKey).toBase58();
}

const discovered: StandardWallet[] = [];
function register(...ws: StandardWallet[]) {
  for (const w of ws) {
    if (w.features && w.features["standard:connect"] && !discovered.includes(w)) discovered.push(w);
  }
}
if (typeof window !== "undefined") {
  window.addEventListener("wallet-standard:register-wallet", ((e: CustomEvent<(api: { register: typeof register }) => void>) => {
    try { e.detail({ register }); } catch { /* ignore */ }
  }) as EventListener);
  try {
    window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: Object.freeze({ register }) }));
  } catch { /* ignore */ }
}

function solanaWallets(): StandardWallet[] {
  return discovered.filter((w) =>
    (w.chains ?? []).some((c) => c.startsWith("solana:")) && w.features["solana:signAndSendTransaction"],
  );
}

function readParams(): { mint: string; amountSol: string } {
  const q = new URLSearchParams(window.location.search);
  return { mint: (q.get("mint") ?? "").trim(), amountSol: (q.get("amountSol") ?? "0.1").trim() || "0.1" };
}

function writeParams(mint: string, amountSol: string) {
  const u = new URL(window.location.href);
  if (mint) u.searchParams.set("mint", mint); else u.searchParams.delete("mint");
  if (amountSol && amountSol !== "0.1") u.searchParams.set("amountSol", amountSol); else u.searchParams.delete("amountSol");
  history.replaceState(null, "", u.pathname + u.search + u.hash);
}

function actionUrl(mint: string, amountSol: string): string {
  const u = new URL("/api/actions/swap", window.location.origin);
  u.searchParams.set("mint", mint);
  if (amountSol) u.searchParams.set("amountSol", amountSol);
  return u.toString();
}

function themePreset(): "x-dark" | "x-light" {
  return document.documentElement.getAttribute("data-theme") === "light" ? "x-light" : "x-dark";
}

function App() {
  const initial = readParams();
  const [mint, setMint] = useState(initial.mint);
  const [amountSol, setAmountSol] = useState(initial.amountSol);
  const [active, setActive] = useState(initial.mint ? { mint: initial.mint, amountSol: initial.amountSol } : null);
  const [blink, setBlink] = useState<BlinkInstance | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preset, setPreset] = useState<"x-dark" | "x-light">(themePreset);
  const [wallet, setWallet] = useState<Connected | null>(null);
  const walletRef = useRef<Connected | null>(null);
  walletRef.current = wallet;

  const connectWallet = useCallback(async (): Promise<string | null> => {
    const std = solanaWallets().find((w) => /phantom/i.test(w.name)) ?? solanaWallets()[0];
    if (std) {
      const { accounts } = await std.features["standard:connect"]!.connect!();
      const account = accounts[0];
      if (!account) return null;
      const next: Connected = { kind: "standard", wallet: std, account, address: toAddress(account), name: std.name };
      walletRef.current = next;
      setWallet(next);
      return next.address;
    }
    const phantom = window.phantom?.solana;
    if (phantom) {
      const r = await phantom.connect();
      const next: Connected = { kind: "phantom", provider: phantom, address: r.publicKey.toString(), name: "Phantom" };
      walletRef.current = next;
      setWallet(next);
      return next.address;
    }
    throw new Error("No Solana wallet found. Install Phantom (or any wallet-standard wallet) and reload.");
  }, []);

  const adapter = useMemo(
    () =>
      new BlinkSolanaConfig(RPC, {
        connect: async () => {
          try {
            return await connectWallet();
          } catch (e) {
            console.warn("[ApeGuard blink] connect failed", e);
            return null;
          }
        },
        signTransaction: async (txData: string) => {
          try {
            let w = walletRef.current;
            if (!w) {
              const addr = await connectWallet();
              if (!addr) return { error: "Wallet not connected." };
              w = walletRef.current;
            }
            if (!w) return { error: "Wallet not connected." };
            const bytes = decodeB64(txData);
            const tx = VersionedTransaction.deserialize(bytes);
            if (tx.message.staticAccountKeys[0]!.toBase58() !== w.address) {
              return { error: "Transaction fee payer is not your wallet, refusing to sign." };
            }
            if (w.kind === "standard") {
              const f = w.wallet.features["solana:signAndSendTransaction"]?.signAndSendTransaction;
              if (!f) return { error: "Wallet cannot send transactions." };
              const [out] = await f({ account: w.account, transaction: bytes, chain: "solana:mainnet" });
              if (!out?.signature) return { error: "Signing failed." };
              return { signature: encodeBs58(out.signature) };
            }
            const r = await w.provider.signAndSendTransaction(tx);
            return { signature: r.signature };
          } catch (e) {
            return { error: e instanceof Error ? e.message : "Signing failed." };
          }
        },
        signMessage: async (data: string | SignMessageData) => {
          try {
            let w = walletRef.current;
            if (!w) {
              const addr = await connectWallet();
              if (!addr) return { error: "Wallet not connected." };
              w = walletRef.current;
            }
            if (!w) return { error: "Wallet not connected." };
            const text = typeof data === "string" ? data : createSignMessageText(data);
            const encoded = new TextEncoder().encode(text);
            if (w.kind === "standard") {
              const f = w.wallet.features["solana:signMessage"]?.signMessage;
              if (!f) return { error: "Wallet cannot sign messages." };
              const [out] = await f({ account: w.account, message: encoded });
              if (!out?.signature) return { error: "Signing failed." };
              return { signature: encodeBs58(out.signature) };
            }
            if (!w.provider.signMessage) return { error: "Wallet cannot sign messages." };
            const signed = await w.provider.signMessage(encoded, "utf8");
            return { signature: encodeBs58(signed.signature) };
          } catch (e) {
            return { error: e instanceof Error ? e.message : "Signing failed." };
          }
        },
      }),
    [connectWallet],
  );

  useEffect(() => {
    const mo = new MutationObserver(() => setPreset(themePreset()));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo.disconnect();
  }, []);

  useEffect(() => {
    const btn = document.getElementById("themeBtn");
    if (!btn) return;
    const onClick = () => {
      const next = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
      document.documentElement.setAttribute("data-theme", next);
      try { localStorage.setItem("ag-theme", next); } catch { /* ignore */ }
    };
    btn.addEventListener("click", onClick);
    return () => btn.removeEventListener("click", onClick);
  }, []);

  useEffect(() => {
    const btn = document.getElementById("connectBtn");
    const addr = document.getElementById("walletAddr");
    if (btn) {
      btn.textContent = wallet ? "Connected" : "Connect wallet";
      btn.title = wallet ? "Wallet connected" : "";
    }
    if (addr) addr.textContent = wallet ? `${wallet.name}: ${wallet.address.slice(0, 4)}…${wallet.address.slice(-4)}` : "";
    const onClick = () => { connectWallet().catch((e) => setError(e instanceof Error ? e.message : String(e))); };
    btn?.addEventListener("click", onClick);
    return () => btn?.removeEventListener("click", onClick);
  }, [wallet, connectWallet]);

  useEffect(() => {
    if (!active) {
      setBlink(null);
      setError(null);
      setLoading(false);
      return;
    }
    const url = actionUrl(active.mint, active.amountSol);
    const ac = new AbortController();
    setLoading(true);
    setError(null);
    setBlink(null);
    BlinkInstance.fetch(url)
      .then((b) => {
        if (!ac.signal.aborted) {
          setBlink(b);
          setLoading(false);
        }
      })
      .catch((e) => {
        if (!ac.signal.aborted) {
          setBlink(null);
          setLoading(false);
          setError(e instanceof Error ? e.message : "Failed to load the Action.");
        }
      });
    return () => ac.abort();
  }, [active]);

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const m = mint.trim();
    const a = amountSol.trim() || "0.1";
    if (!m) return;
    writeParams(m, a);
    setActive({ mint: m, amountSol: a });
  }

  function useExample(m: string) {
    setMint(m);
    writeParams(m, amountSol);
    setActive({ mint: m, amountSol });
  }

  const url = active ? actionUrl(active.mint, active.amountSol) : "";

  return (
    <div className="bp">
      <header className="bp-head">
        <div className="eyebrow">Official Dialect renderer</div>
        <h1>Blink preview</h1>
        <p>
          ApeGuard&apos;s Solana Action, rendered with the official <code>@dialectlabs/blinks</code> SDK,
          hosted here because dial.to and other Dialect inspectors are paused. Buy buttons sign with Phantom
          (or any wallet-standard Solana wallet). A BLOCK token stays disabled.
        </p>
      </header>

      <form className="bp-form" onSubmit={onSubmit} autoComplete="off">
        <input
          type="text"
          value={mint}
          onChange={(e) => setMint(e.target.value)}
          spellCheck={false}
          required
          aria-label="Token mint address"
          placeholder="Token mint address, e.g. 9BB6NFEc…pump"
        />
        <span className="amt">
          <input
            type="number"
            step="0.001"
            min="0.001"
            max="1"
            value={amountSol}
            onChange={(e) => setAmountSol(e.target.value)}
            aria-label="SOL to spend"
            inputMode="decimal"
          />
          <em>SOL</em>
        </span>
        <button className="btn" type="submit"><span>Load Blink</span></button>
      </form>
      <div className="bp-examples">
        Try
        {" "}
        <a href={`/blink?mint=${FARTCOIN}`} onClick={(e) => { e.preventDefault(); useExample(FARTCOIN); }}>Fartcoin</a>
        <a href={`/blink?mint=${MEW}`} onClick={(e) => { e.preventDefault(); useExample(MEW); }}>MEW</a>
      </div>

      <div className="bp-stage" id="blink-root">
        {loading && <div className="bp-msg">Loading Action metadata…</div>}
        {error && <div className="bp-msg err">{error}</div>}
        {!loading && !error && !blink && <div className="bp-msg">Pick a token to render its Blink card.</div>}
        {blink && (
          <Blink
            blink={blink}
            adapter={adapter}
            securityLevel="all"
            stylePreset={preset}
            websiteUrl={window.location.origin}
            websiteText="ApeGuard"
          />
        )}
      </div>

      {url && (
        <div className="bp-meta">
          <div>Action URL: <a href={url}>{url}</a></div>
          <div>solana-action: <span className="mono">solana-action:{url}</span></div>
        </div>
      )}
      <p className="bp-note">
        The official SDK normally looks up a security registry at actions-registry.dial.to (currently down).
        This preview disables the Dialect proxy and renders first-party Actions with securityLevel=&quot;all&quot;.
        ApeGuard still never signs on the server; your wallet signs and sends.
      </p>
    </div>
  );
}

const rootEl = document.getElementById("app");
if (rootEl) createRoot(rootEl).render(<App />);
