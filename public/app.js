/* ApeGuard web UI: vanilla JS, no bundler. All server text is inserted with textContent (never innerHTML). */
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const state = { wallet: null, analysis: null, mint: "", amount: 0.1, timer: null, solInfo: null };
  /** Cross-module events for feature scripts (chat.js, watchlist.js, discover.js, portfolio.js): apeguard:verdict|wallet|scan */
  const emit = (name, detail) => { try { window.dispatchEvent(new CustomEvent("apeguard:" + name, { detail })); } catch (_) {} };

  /* ---------- wallet (wallet-standard discovery + Phantom fallback) ---------- */
  const standardWallets = [];
  const register = (...ws) => { for (const w of ws) if (w.features && w.features["standard:connect"] && !standardWallets.includes(w)) standardWallets.push(w); };
  window.addEventListener("wallet-standard:register-wallet", (e) => { try { e.detail({ register }); } catch (_) {} });
  try { window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: Object.freeze({ register }) })); } catch (_) {}

  const b58 = (bytes) => new solanaWeb3.PublicKey(bytes).toBase58();
  const solanaWallets = () => standardWallets.filter((w) => w.chains.some((c) => c.startsWith("solana:")) && w.features["solana:signAndSendTransaction"]);

  async function connect() {
    const std = solanaWallets().find((w) => /phantom/i.test(w.name)) || solanaWallets()[0];
    if (std) {
      const { accounts } = await std.features["standard:connect"].connect();
      const account = accounts[0];
      state.wallet = { kind: "standard", wallet: std, account, address: account.address || b58(account.publicKey), name: std.name };
    } else if (window.phantom && window.phantom.solana) {
      const r = await window.phantom.solana.connect();
      state.wallet = { kind: "phantom", provider: window.phantom.solana, address: r.publicKey.toString(), name: "Phantom" };
    } else {
      throw new Error("No Solana wallet found. Install Phantom (or any wallet-standard wallet) and reload.");
    }
    $("scanOwner").value = state.wallet.address;
    renderWallet();
    emit("wallet", { address: state.wallet.address });
  }

  async function signAndSend(txB64) {
    const bytes = Uint8Array.from(atob(txB64), (c) => c.charCodeAt(0));
    const tx = solanaWeb3.VersionedTransaction.deserialize(bytes);
    // Client-side sanity check before the wallet prompt: the fee payer must be the connected wallet.
    if (tx.message.staticAccountKeys[0].toBase58() !== state.wallet.address) throw new Error("Transaction fee payer is not your wallet, refusing to sign.");
    if (state.wallet.kind === "standard") {
      const f = state.wallet.wallet.features["solana:signAndSendTransaction"];
      const [out] = await f.signAndSendTransaction({ account: state.wallet.account, transaction: bytes, chain: "solana:mainnet" });
      return b58(out.signature);
    }
    const r = await state.wallet.provider.signAndSendTransaction(tx);
    return r.signature;
  }

  function renderWallet() {
    $("walletAddr").textContent = state.wallet ? `${state.wallet.name}: ${state.wallet.address.slice(0, 4)}…${state.wallet.address.slice(-4)}` : "";
    $("connectBtn").textContent = state.wallet ? "Connected" : "Connect wallet";
    $("connectBtn").title = state.wallet ? "Wallet connected" : "";
    refreshWalletSol();
    updatePrepare();
  }

  async function refreshWalletSol() {
    const box = $("walletSol");
    if (!state.wallet) {
      state.solInfo = null;
      if (box) { box.hidden = true; box.replaceChildren(); }
      return;
    }
    try {
      const q = new URLSearchParams({ account: state.wallet.address });
      const mint = (state.analysis && state.analysis.mint) || state.mint;
      if (mint) q.set("mint", mint);
      const r = await fetch("/api/sol-balance?" + q);
      const j = await r.json();
      if (!r.ok) throw new Error(j.message || "balance failed");
      state.solInfo = j;
      renderWalletSol();
    } catch (_) {
      state.solInfo = null;
      if (box) { box.hidden = true; box.replaceChildren(); }
    }
  }

  function renderWalletSol() {
    const box = $("walletSol");
    if (!box) return;
    const j = state.solInfo;
    if (!state.wallet || !j) { box.hidden = true; box.replaceChildren(); return; }
    box.hidden = false;
    box.replaceChildren();
    box.appendChild(document.createTextNode("Wallet: " + j.sol + " SOL"));
    const max = Number(j.suggestedMaxSol);
    const amt = Number($("amount").value) || state.amount;
    if (!(max > 0)) {
      box.appendChild(document.createTextNode(" · not enough for a swap — top up"));
    } else {
      box.appendChild(document.createTextNode(" · max about " + j.suggestedMaxSol + " SOL"));
      if (amt > max + 1e-12) {
        const use = el("button", "link-btn max-btn", "Use max");
        use.type = "button";
        use.addEventListener("click", () => {
          $("amount").value = j.suggestedMaxSol;
          state.amount = Number(j.suggestedMaxSol);
          renderWalletSol();
        });
        box.appendChild(document.createTextNode(" "));
        box.appendChild(use);
      }
    }
    updatePrepare();
  }

  /* ---------- status ---------- */
  const status = (msg, err) => { const s = $("status"); s.hidden = !msg; s.textContent = msg || ""; s.className = "status" + (err ? " err" : ""); };

  /* ---------- rendering ---------- */
  const RULE_NAMES = { mint_authority: "Mint authority", freeze_authority: "Freeze authority", top10_holders: "Top-10 holders", min_liquidity: "Liquidity", min_gt_score: "GeckoTerminal score", pool_age: "Pool age", price_deviation: "Price deviation", holder_trend: "Holder trend", honeypot: "Honeypot check" };
  const ruleName = (r) => RULE_NAMES[r] || (r.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()));
  const factById = () => Object.fromEntries(state.analysis.facts.map((f) => [f.id, f]));
  const srcById = () => Object.fromEntries(state.analysis.sources.map((s) => [s.id, s]));

  function chips(parent, ids, withValue) {
    const facts = factById();
    for (const id of ids) {
      const f = facts[id];
      const c = el("button", "chip");
      c.type = "button";
      c.appendChild(el("b", "", id));
      if (withValue && f) c.appendChild(el("span", "", `${f.label}: ${String(f.display).slice(0, 28)}`));
      c.title = f ? `${f.label}: ${f.display}` : id;
      c.addEventListener("click", () => {
        document.querySelectorAll("tr.hl").forEach((r) => r.classList.remove("hl"));
        const row = document.getElementById("fact-" + id);
        if (row) { row.classList.add("hl"); row.scrollIntoView({ behavior: "smooth", block: "center" }); }
      });
      parent.appendChild(c);
    }
  }

  /** Text with [F#] markers -> text nodes + clickable chips. */
  function withChips(parent, text) {
    const re = /\[(F\d+(?:,\s*F\d+)*)\]/g; let last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      chips(parent, m[1].split(/,\s*/));
      last = m.index + m[0].length;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  function render(a) {
    state.analysis = a;
    $("result").hidden = false;
    const card = $("verdictCard");
    card.className = "card vc " + a.verdict;
    document.documentElement.dataset.verdict = a.verdict;
    $("badge").textContent = a.verdict;
    $("tokenName").textContent = a.name ? `${a.name} (${a.symbol})` : "Token";
    $("tokenMint").textContent = a.mint;
    let tNote = $("trustedNote");
    if (!tNote) {
      tNote = el("div", "trusted-note");
      tNote.id = "trustedNote";
      $("tokenMint").after(tNote);
    }
    tNote.hidden = !a.trusted;
    if (a.trusted) {
      tNote.replaceChildren(el("span", "tagpill trusted", "Trusted asset"), el("span", "small muted", " " + (a.trustedNote || "well-known asset, policy not applied to issuer-controlled authorities")));
    }
    const n = (s) => a.rules.filter((r) => r.status === s).length;
    $("vline").textContent = a.verdict === "PASS"
      ? `Every policy rule that could be checked passed (${n("pass")} pass${n("info") ? `, ${n("info")} info` : ""}${n("pending") ? `, ${n("pending")} pending the swap quote` : ""}).`
      : a.verdict === "WARN" ? `No blocking rule failed, but ${n("warn")} rule(s) raised a warning.`
      : `Blocked: ${n("block")} rule(s) failed${n("missing") ? ` and ${n("missing")} could not be checked (missing data blocks by default)` : ""}. ApeGuard will not build a swap.`;

    const vs = $("vstats"); vs.replaceChildren();
    for (const st of ["pass", "warn", "block", "missing", "pending", "info"]) {
      if (!n(st)) continue;
      const s = el("span", "vstat " + st); s.appendChild(el("i")); s.appendChild(document.createTextNode(`${n(st)} ${st}`)); vs.appendChild(s);
    }
    const ul = $("rules"); ul.replaceChildren();
    a.rules.forEach((r, k) => {
      const li = el("li", r.status); li.style.setProperty("--k", String(k));
      const h = el("div", "rhead");
      h.appendChild(el("span", "rname", ruleName(r.rule)));
      h.appendChild(el("span", "pill-s", r.status.toUpperCase()));
      li.appendChild(h);
      li.appendChild(el("div", "rtext", r.text));
      if (r.factIds.length) { const cw = el("div", "chips"); chips(cw, r.factIds, true); li.appendChild(cw); }
      ul.appendChild(li);
    });

    $("narrativeWrap").hidden = !a.narrative;
    if (a.narrative) { const nEl = $("narrative"); nEl.replaceChildren(); withChips(nEl, a.narrative); }

    const tb = $("facts").querySelector("tbody"); tb.replaceChildren();
    const srcs = srcById();
    for (const f of a.facts) {
      const tr = el("tr"); tr.id = "fact-" + f.id;
      tr.appendChild(el("td", "mono", f.id));
      tr.appendChild(el("td", "", f.label));
      const v = el("td", "", f.display); if (f.partial) v.appendChild(el("span", "partial", "PARTIAL")); tr.appendChild(v);
      const s = srcs[f.sourceId]; const sd = el("td");
      if (s) {
        if (/^https?:/.test(s.url)) { const l = el("a", "", s.endpoint); l.href = s.url; l.target = "_blank"; l.rel = "noopener"; sd.appendChild(l); } else sd.appendChild(el("span", "", s.endpoint));
        if (f.path) sd.appendChild(el("div", "path", f.path));
      }
      tr.appendChild(sd); tb.appendChild(tr);
    }

    const sl = $("sources"); sl.replaceChildren();
    for (const s of a.sources) {
      const li = el("li"); li.appendChild(el("b", "", s.id + " "));
      li.appendChild(document.createTextNode(`(${s.kind}) ${s.label}: `));
      if (/^https?:/.test(s.url)) { const l = el("a", "", s.url); l.href = s.url; l.target = "_blank"; l.rel = "noopener"; li.appendChild(l); } else li.appendChild(document.createTextNode(s.url));
      li.appendChild(document.createTextNode(` · fetched ${s.fetchedAt}`)); sl.appendChild(li);
    }
    $("gapsWrap").hidden = !a.dataGaps.length;
    const gl = $("gaps"); gl.replaceChildren(); for (const g of a.dataGaps) gl.appendChild(el("li", "", g.slice(0, 220)));
    $("memo").textContent = a.memo;
    const blink = `${location.origin}/api/actions/swap?mint=${a.mint}&amountSol=${state.amount}`;
    $("blinkUrl").value = blink;
    $("previewBlink").href = "/blink?mint=" + encodeURIComponent(state.mint) + "&amountSol=" + encodeURIComponent(String(state.amount));
    $("inspectBtn").href = "https://dial.to/?action=" + encodeURIComponent("solana-action:" + blink);
    $("prepared").hidden = true;
    updatePrepare();
    requestAnimationFrame(() => $("result").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" }));
  }

  function updatePrepare() {
    const a = state.analysis; const b = $("prepareBtn");
    if (!a) return;
    const ok = a.verdict === "PASS";
    b.disabled = !(ok && state.wallet);
    let hint = !ok ? "Swap building is disabled: the policy did not return PASS." : !state.wallet ? "Connect a wallet to prepare the swap." : "Builds an unsigned transaction, verifies and simulates it. You sign in your wallet.";
    if (ok && state.wallet && state.solInfo) {
      const max = Number(state.solInfo.suggestedMaxSol);
      const amt = state.amount;
      if (!(max > 0) || amt > max + 1e-12) {
        hint = `Wallet has ${state.solInfo.sol} SOL; this swap needs about ${amt} SOL plus fees and account rent. Lower the amount or top up.`;
      }
    }
    $("prepareHint").textContent = hint;
  }

  /* ---------- actions ---------- */
  async function analyze(mint, amount, llm) {
    status("Agent is gathering evidence (CoinGecko onchain, Solana RPC, Jupiter quote)… this takes ~10–20 s.");
    $("go").disabled = true;
    delete document.documentElement.dataset.verdict;
    try {
      const r = await fetch(`/api/analyze?mint=${encodeURIComponent(mint)}&amountSol=${encodeURIComponent(amount)}${llm ? "&llm=1" : ""}`);
      const j = await r.json();
      if (!r.ok) throw new Error(j.message || `HTTP ${r.status}`);
      status("");
      render(j);
      emit("verdict", j);
      if (state.wallet) refreshWalletSol();
    } catch (e) { status(String(e.message || e), true); }
    finally { $("go").disabled = false; }
  }

  async function prepare() {
    const box = $("prepared"); box.hidden = false; box.className = "prepared"; box.replaceChildren(el("div", "", "Re-checking the policy with fresh data, building and simulating the swap…"));
    $("prepareBtn").disabled = true;
    try {
      const r = await fetch("/api/prepare", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mint: state.analysis.mint, amountSol: String(state.amount), account: state.wallet.address }) });
      const j = await r.json();
      box.replaceChildren();
      if (!r.ok || j.status !== "prepared") {
        box.className = "prepared refused";
        box.appendChild(el("b", "", "Refused — no transaction was built."));
        const ul = el("ul"); for (const x of (j.reasons || [j.message || "Unknown error"])) ul.appendChild(el("li", "", x)); box.appendChild(ul);
        if (j.detail) {
          const d = el("details", "raw");
          d.appendChild(el("summary", "", "Technical detail"));
          d.appendChild(el("pre", "mono small", j.detail));
          box.appendChild(d);
        }
        if (j.factIds && j.factIds.length) { const p = el("div", "small muted", "Evidence: "); chips(p, j.factIds); box.appendChild(p); }
        return;
      }
      const sim = j.simulation;
      box.appendChild(el("div", "", `Policy PASS and simulation OK. Minimum output ${sim.minOutRaw}, simulated credit ${sim.simulatedOutputDeltaRaw} (raw token units), ${sim.unitsConsumed || "?"} compute units.`));
      box.appendChild(el("div", "mono muted", `approval ${j.approvalHash}`));
      const exp = el("div", "small muted"); box.appendChild(exp);
      const sign = el("button", "btn", "Sign & send in wallet"); box.appendChild(sign);
      const out = el("div", "small"); box.appendChild(out);
      box.appendChild(el("div", "small muted", "Only your wallet signs and sends. ApeGuard has no key and no send path."));
      const tick = () => { const s = Math.max(0, Math.round((Date.parse(j.expiresAt) - Date.now()) / 1000)); exp.textContent = s ? `Approval expires in ${s}s` : "Approval expired — press Prepare again."; sign.disabled = !s; if (!s) clearInterval(state.timer); };
      clearInterval(state.timer); tick(); state.timer = setInterval(tick, 1000);
      sign.addEventListener("click", async () => {
        sign.disabled = true;
        try { const sig = await signAndSend(j.unsignedTransaction); out.textContent = "Submitted: "; const l = el("a", "", sig); l.href = "https://solscan.io/tx/" + sig; l.target = "_blank"; l.rel = "noopener"; out.appendChild(l); }
        catch (e) { out.textContent = "Wallet: " + (e.message || e); sign.disabled = false; }
      });
    } catch (e) { box.className = "prepared refused"; box.replaceChildren(el("div", "", String(e.message || e))); }
    finally { updatePrepare(); }
  }

  function rawDetail(result) {
    const details = el("details", "raw");
    // Never dump the unsigned transaction or the full evidence ledger into the page.
    const view = { status: result.status, approvalHash: result.approvalHash, expiresAt: result.expiresAt, quote: result.quote, detail: result.detail, reasons: result.reasons };
    details.append(el("summary", "", "Technical detail"), el("pre", "mono small", JSON.stringify(view, (k, v) => (v === undefined || v === null ? undefined : v), 2)));
    return details;
  }
  const fmtUsd = (v) => v === null || v === undefined ? "unknown" : v >= 1 ? "$" + v.toLocaleString(undefined, { maximumFractionDigits: 2 }) : "$" + Number(v.toPrecision(3));
  const fmtPct = (v) => (Math.round(Number(v) * 100) / 100).toString() + "%";

  function exitControls(card, token, owner) {
    const controls = el("div", "wallet-controls");
    const fraction = el("select");
    fraction.setAttribute("aria-label", "Amount to sell");
    for (const [value, label] of [["1", "100%"], ["0.5", "50%"], ["custom", "Custom amount"]]) {
      const option = el("option", "", label);
      option.value = value;
      fraction.append(option);
    }
    const amount = el("input");
    amount.inputMode = "decimal";
    amount.placeholder = "Token amount";
    amount.setAttribute("aria-label", "Custom token amount");
    amount.hidden = true;
    const prepare = el("button", "btn", "Swap to SOL");
    const box = el("div", "wallet-exit");
    controls.append(fraction, amount, prepare);
    card.append(controls, box);
    let revision = 0;
    function invalidate() {
      revision++;
      amount.hidden = fraction.value !== "custom";
      prepare.disabled = false;
      box.replaceChildren();
    }
    fraction.onchange = amount.oninput = invalidate;
    async function build(acceptHighImpact = false) {
      const current = ++revision;
      prepare.disabled = true;
      box.replaceChildren(el("p", "muted", "Preparing exit…"));
      try {
        const sale = fraction.value === "custom" ? { amount: amount.value.trim() } : { fraction: fraction.value };
        const r = await fetch("/api/swap/exit", { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ mint: token.mint, account: owner, ...sale, acceptHighImpact }) });
        const j = await r.json();
        if (current !== revision || !box.isConnected) return;
        box.replaceChildren();
        for (const warning of j.warnings || []) box.append(el("p", "tagpill warn", warning));
        if (!r.ok) {
          box.append(el("p", "", j.message || "Exit unavailable"), rawDetail(j));
          if (j.message === "Confirm high price impact before preparing this exit") {
            const confirm = el("button", "btn", "Accept high impact and prepare");
            confirm.onclick = () => build(true);
            box.append(confirm);
          }
          return;
        }
        const q = j.quote;
        box.append(el("p", "", `Sell ${q.inUi} ${token.symbol || ""} for about ${q.outSol} SOL · minimum ${q.minOutSol} SOL · price impact ${fmtPct(q.priceImpactPct)} · route ${(q.routeLabels || []).join(", ") || "Jupiter"}`), rawDetail(j));
        const expiry = el("p", "small muted");
        const sign = el("button", "btn", "Sign & send in wallet");
        const who = el("p", "small muted", "Simulated OK, unsigned. Connect this wallet (" + owner.slice(0, 4) + "…" + owner.slice(-4) + ") to sign; ApeGuard never signs or sends.");
        box.append(expiry, sign, who);
        let submitted = false;
        function tick() {
          const remaining = Math.max(0, Math.ceil((Date.parse(j.expiresAt) - Date.now()) / 1000));
          sign.hidden = state.wallet?.address !== owner;
          who.hidden = !sign.hidden;
          sign.disabled = submitted || !remaining;
          expiry.textContent = remaining ? `Approval expires in ${remaining}s` : "Approval expired. Prepare the exit again.";
          if (!remaining || !sign.isConnected) clearInterval(timer);
        }
        const timer = setInterval(tick, 500);
        tick();
        sign.onclick = async () => {
          if (submitted || state.wallet?.address !== owner || Date.now() >= Date.parse(j.expiresAt)) return;
          submitted = true;
          tick();
          try { box.append(el("p", "mono", "Submitted: " + await signAndSend(j.unsignedTransaction))); }
          catch (e) { box.append(el("p", "", e.message)); submitted = false; tick(); }
        };
      } catch (e) {
        if (current === revision) box.textContent = e.message;
      } finally { if (current === revision) prepare.disabled = false; }
    }
    prepare.onclick = () => build();
  }

  function holdingCard(token, owner) {
    const card = el("article", "card wallet-token");
    const heading = el("div", "card-h");
    const link = el("a", "", [token.symbol, token.name].filter(Boolean).join(" · ") || token.mint);
    link.href = "#check";
    link.title = "Check " + token.mint;
    link.addEventListener("click", (e) => { e.preventDefault(); $("mint").value = token.mint; $("form").requestSubmit(); window.scrollTo({ top: 0, behavior: "smooth" }); });
    heading.append(link, el("span", "tagpill " + (token.verdict || "").toLowerCase(), token.verdict || "Skipped · " + token.skipped));
    card.append(heading, el("p", "mono muted", token.mint), el("p", "", `Amount ${token.amount} · Value ${fmtUsd(token.valueUsd)}${token.priceUsd !== null && token.priceUsd !== undefined ? " · price " + fmtUsd(token.priceUsd) : ""}`));
    for (const reason of token.reasons) {
      const row = el("p", "small", reason.text + " ");
      for (const id of reason.factIds) {
        const fact = token.facts.find(f => f.id === id);
        const chip = el("span", "chip", "[" + id + "]");
        if (fact) chip.title = fact.label + " · " + fact.display;
        row.append(chip);
      }
      card.append(row);
    }
    if (!token.trusted && ["WARN", "BLOCK"].includes(token.verdict)) exitControls(card, token, owner);
    return card;
  }

  let scanRevision = 0;
  $("scanForm").onsubmit = async e => {
    e.preventDefault();
    const current = ++scanRevision;
    $("scanResults").replaceChildren();
    $("scanStatus").textContent = "Scanning wallet: reading token accounts, prices, and checking up to 10 tokens (~20–40 s)…";
    const btn = $("scanForm").querySelector("button"); btn.disabled = true;
    try {
      const r = await fetch("/api/wallet/scan?" + new URLSearchParams({ owner: $("scanOwner").value.trim() }));
      const scan = await r.json();
      if (current !== scanRevision) return;
      if (!r.ok) throw Error(scan.message);
      emit("scan", scan);
      const checked = scan.tokens.filter((t) => t.verdict);
      const skipped = scan.tokens.filter((t) => !t.verdict);
      const count = (v) => checked.filter((t) => t.verdict === v).length;
      const trustedCount = count("TRUSTED");
      $("scanStatus").textContent = `${scan.owner.slice(0, 4)}…${scan.owner.slice(-4)} · ${scan.solBalance} SOL · ${scan.tokens.length} tokens · checked ${checked.length} (PASS ${count("PASS")} · WARN ${count("WARN")} · BLOCK ${count("BLOCK")}${trustedCount ? ` · TRUSTED ${trustedCount}` : ""}) · not checked ${skipped.length}`;
      const grid = el("div", "wallet-grid");
      for (const t of checked) grid.append(holdingCard(t, scan.owner));
      $("scanResults").append(grid);
      if (skipped.length) {
        const d = el("details", "card wallet-skipped");
        d.append(el("summary", "", `Not checked: ${skipped.length} tokens (dust under $1, or over the per-scan cap)`));
        const table = el("table"); const head = el("tr");
        for (const h of ["Token", "Amount", "Value", "Why"]) head.append(el("th", "", h));
        table.append(head);
        for (const t of skipped) {
          const tr = el("tr");
          tr.append(el("td", "", t.symbol || t.mint.slice(0, 6) + "…"), el("td", "mono", t.amount), el("td", "", fmtUsd(t.valueUsd)), el("td", "muted", t.skipped === "dust" ? "dust" : "cap"));
          table.append(tr);
        }
        const wrap = el("div", "tablewrap"); wrap.append(table); d.append(wrap);
        $("scanResults").append(d);
      }
      if (scan.marketLookupsSkipped) $("scanResults").append(el("p", "small muted", `${scan.marketLookupsSkipped} more token accounts were not priced (lookup cap for very large wallets).`));
    } catch (e) { if (current === scanRevision) $("scanStatus").textContent = e.message; }
    finally { if (current === scanRevision) btn.disabled = false; }
  };

  /* ---------- public bridge for feature scripts (no globals besides window.ApeGuard) ---------- */
  window.ApeGuard = Object.freeze({
    el,
    /** Connected wallet address or null. */
    wallet: () => (state.wallet ? state.wallet.address : null),
    connect: () => connect(),
    /** Sign & send an unsigned base64 tx in the connected wallet (fee payer must match). */
    signAndSend: (b64) => signAndSend(b64),
    /** Run the main "Check" flow for a mint (scrolls to the result). */
    check: (mint) => { $("mint").value = mint; $("form").requestSubmit(); window.scrollTo({ top: 0, behavior: "smooth" }); },
    /** Fill and submit the wallet scan form. */
    scan: (owner) => { $("scanOwner").value = owner; $("scanForm").requestSubmit(); },
    /** The current analysis on the main verdict card (or null). */
    analysis: () => state.analysis,
  });

  /* ---------- wiring ---------- */
  $("form").addEventListener("submit", (e) => { e.preventDefault(); state.mint = $("mint").value.trim(); state.amount = Number($("amount").value) || 0.1; analyze(state.mint, state.amount, $("llm").checked); });
  $("amount").addEventListener("input", () => { state.amount = Number($("amount").value) || 0.1; renderWalletSol(); });
  $("connectBtn").addEventListener("click", () => connect().catch((e) => status(String(e.message || e), true)));
  $("prepareBtn").addEventListener("click", prepare);
  $("copyBlink").addEventListener("click", () => navigator.clipboard && navigator.clipboard.writeText($("blinkUrl").value));
  document.querySelectorAll(".examples a").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); $("mint").value = a.dataset.mint; $("form").requestSubmit(); }));
  $("themeBtn").addEventListener("click", () => {
    const t = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem("ag-theme", t); } catch (_) {}
  });
  const io = "IntersectionObserver" in window ? new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } }), { threshold: 0.15 }) : null;
  document.querySelectorAll(".rv").forEach((n) => (io ? io.observe(n) : n.classList.add("in")));
  const q = new URLSearchParams(location.search); if (q.get("mint")) { $("mint").value = q.get("mint"); if (q.get("amountSol")) $("amount").value = q.get("amountSol"); $("form").requestSubmit(); }
})();
