/* ApeGuard standalone shareable verdict report.
   Strict CSP: no inline styles/scripts; all server text inserted via textContent only. */
(() => {
  const root = document.getElementById("reportRoot");
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  const RULE_NAMES = {
    mint_authority: "Mint authority",
    freeze_authority: "Freeze authority",
    top10_holders: "Top-10 holders",
    min_liquidity: "Liquidity",
    min_gt_score: "GeckoTerminal score",
    pool_age: "Pool age",
    price_deviation: "Price deviation",
    holder_trend: "Holder trend",
    honeypot: "Honeypot check",
  };
  const ruleName = (r) => RULE_NAMES[r] || r.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

  /* Theme toggle */
  const themeBtn = document.getElementById("themeBtn");
  if (themeBtn) {
    themeBtn.addEventListener("click", () => {
      const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem("ag-theme", next); } catch (_) {}
    });
  }

  async function copyText(text, btn, idleLabel) {
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (_) {}
    if (!ok) {
      try {
        const ta = el("textarea", "rp-sr-copy");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        ta.remove();
      } catch (_) {}
    }
    btn.textContent = ok ? "Copied!" : "Copy failed";
    setTimeout(() => { btn.textContent = idleLabel; }, 1800);
  }

  function highlightFact(id) {
    document.querySelectorAll("tr.hl").forEach((r) => r.classList.remove("hl"));
    const row = document.getElementById("fact-" + id);
    if (row) {
      row.classList.add("hl");
      const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      row.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
    }
  }

  function appendFactChips(parent, ids, factMap, withValue) {
    for (const id of ids) {
      const f = factMap[id];
      const chip = el("button", "chip");
      chip.type = "button";
      chip.appendChild(el("b", "", id));
      if (withValue && f) chip.appendChild(el("span", "", f.label + ": " + String(f.display).slice(0, 28)));
      chip.title = f ? f.label + ": " + f.display : id;
      chip.addEventListener("click", () => highlightFact(id));
      parent.appendChild(chip);
    }
  }

  function renderMissingMint() {
    delete document.documentElement.dataset.verdict;
    root.replaceChildren();
    const card = el("section", "card rp-empty");
    card.appendChild(el("h1", "h2", "Verdict report"));
    card.appendChild(el("p", "muted", "Paste a Solana token mint address to open its shareable ApeGuard policy verdict report."));
    const form = el("form", "finder rp-form");
    form.autocomplete = "off";
    const input = el("input", "mono");
    input.placeholder = "Token mint address, e.g. 9BB6NFEc…pump";
    input.setAttribute("aria-label", "Token mint address");
    input.spellcheck = false;
    input.required = true;
    const go = el("button", "btn", "Open report");
    go.type = "submit";
    form.append(input, go);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const m = input.value.trim();
      if (!m) return;
      location.href = "/report?mint=" + encodeURIComponent(m);
    });
    card.appendChild(form);
    root.appendChild(card);
  }

  function renderLoading(mint) {
    delete document.documentElement.dataset.verdict;
    root.replaceChildren();
    const wrap = el("section", "card rp-loading");
    wrap.appendChild(el("span", "eyebrow", "ApeGuard verdict report"));
    wrap.appendChild(el("h1", "h2", "Checking token…"));
    wrap.appendChild(el("p", "mono muted", mint));
    const st = el("div", "status", "Gathering CoinGecko onchain data, GeckoTerminal metrics, and Solana RPC authority checks…");
    st.setAttribute("role", "status");
    wrap.appendChild(st);
    root.appendChild(wrap);
  }

  function renderError(mint, amountSol, msg) {
    delete document.documentElement.dataset.verdict;
    root.replaceChildren();
    const card = el("section", "card rp-error");
    card.appendChild(el("span", "eyebrow", "ApeGuard verdict report"));
    card.appendChild(el("h1", "h2", "Could not load report"));
    if (mint) card.appendChild(el("p", "mono muted", mint));
    const st = el("div", "status err", msg || "Unable to fetch verdict.");
    st.setAttribute("role", "alert");
    card.appendChild(st);
    const bar = el("div", "rp-actions");
    const retry = el("button", "btn", "Check again");
    retry.type = "button";
    retry.addEventListener("click", () => loadReport(mint, amountSol));
    const home = el("a", "btn ghost", "Back to ApeGuard");
    home.href = "/";
    bar.append(retry, home);
    card.appendChild(bar);
    root.appendChild(card);
  }

  function renderReport(data, amountSol) {
    const blinkAmount = amountSol || "0.1";
    const factMap = Object.fromEntries((data.facts || []).map((f) => [f.id, f]));
    const srcMap = Object.fromEntries((data.sources || []).map((s) => [s.id, s]));

    document.documentElement.dataset.verdict = data.verdict;
    document.title = (data.symbol ? data.symbol + " — " : "") + data.verdict + " · ApeGuard verdict report";

    root.replaceChildren();

    /* 1. Verdict summary card */
    const vc = el("section", "card vc " + data.verdict);
    const vmain = el("div", "vmain");

    const vstate = el("div", "vstate");
    vstate.appendChild(el("span", "eyebrow", "Policy verdict"));
    vstate.appendChild(el("div", "badge", data.verdict));
    vmain.appendChild(vstate);

    const vinfo = el("div", "vinfo");
    const titleText = data.name
      ? (data.symbol ? data.name + " (" + data.symbol + ")" : data.name)
      : (data.symbol || "Solana token");
    vinfo.appendChild(el("h1", "tname rp-title", titleText));
    vinfo.appendChild(el("div", "mono muted", data.mint));

    if (data.trusted) {
      const tNote = el("div", "trusted-note");
      tNote.appendChild(el("span", "tagpill trusted", "Trusted asset"));
      tNote.appendChild(el("span", "small muted", data.trustedNote || "well-known asset, policy not applied to issuer-controlled authorities"));
      vinfo.appendChild(tNote);
    }

    const rules = Array.isArray(data.rules) ? data.rules : [];
    const countStatus = (st) => rules.filter((r) => r.status === st).length;
    const summaryText = data.verdict === "PASS"
      ? "Every policy rule that could be checked passed (" + countStatus("pass") + " pass" + (countStatus("info") ? ", " + countStatus("info") + " info" : "") + (countStatus("pending") ? ", " + countStatus("pending") + " pending swap quote" : "") + ")."
      : data.verdict === "WARN"
        ? "No blocking rule failed, but " + countStatus("warn") + " rule(s) raised a warning."
        : "Blocked: " + countStatus("block") + " rule(s) failed" + (countStatus("missing") ? " and " + countStatus("missing") + " could not be checked (missing data blocks by default)" : "") + ". ApeGuard will not build a swap.";
    vinfo.appendChild(el("p", "vline", summaryText));

    const vstats = el("div", "vstats");
    for (const st of ["pass", "warn", "block", "missing", "pending", "info"]) {
      const n = countStatus(st);
      if (!n) continue;
      const chip = el("span", "vstat " + st);
      chip.appendChild(el("i"));
      chip.appendChild(document.createTextNode(n + " " + st));
      vstats.appendChild(chip);
    }
    vinfo.appendChild(vstats);
    vmain.appendChild(vinfo);
    vc.appendChild(vmain);

    /* Action buttons bar */
    const shareUrl = amountSol
      ? location.origin + "/report?mint=" + encodeURIComponent(data.mint) + "&amountSol=" + encodeURIComponent(amountSol)
      : location.origin + "/r/" + encodeURIComponent(data.mint);
    const blinkPreviewHref = "/blink?mint=" + encodeURIComponent(data.mint) + (amountSol ? "&amountSol=" + encodeURIComponent(amountSol) : "");
    const blinkActionUrl = "solana-action:" + location.origin + "/api/actions/swap?mint=" + encodeURIComponent(data.mint) + "&amountSol=" + encodeURIComponent(blinkAmount);

    const actions = el("div", "rp-actions");
    const copyLinkBtn = el("button", "btn", "Copy link");
    copyLinkBtn.type = "button";
    copyLinkBtn.title = shareUrl;
    copyLinkBtn.addEventListener("click", () => copyText(shareUrl, copyLinkBtn, "Copy link"));

    const openBlink = el("a", "btn ghost", "Open Blink preview");
    openBlink.href = blinkPreviewHref;

    const copyBlinkBtn = el("button", "btn ghost", "Copy Blink URL");
    copyBlinkBtn.type = "button";
    copyBlinkBtn.title = blinkActionUrl;
    copyBlinkBtn.addEventListener("click", () => copyText(blinkActionUrl, copyBlinkBtn, "Copy Blink URL"));

    const checkAgainBtn = el("button", "btn ghost", "Check again");
    checkAgainBtn.type = "button";
    checkAgainBtn.addEventListener("click", () => loadReport(data.mint, amountSol));

    actions.append(copyLinkBtn, openBlink, copyBlinkBtn, checkAgainBtn);
    vc.appendChild(actions);

    /* Inline attribution */
    const attrInline = el("div", "attr-inline");
    attrInline.appendChild(document.createTextNode("Market data: "));
    const cgLink = el("a", "", "CoinGecko API");
    cgLink.href = "https://www.coingecko.com/en/api";
    cgLink.target = "_blank";
    cgLink.rel = "noopener";
    attrInline.appendChild(cgLink);
    attrInline.appendChild(document.createTextNode(" & "));
    const gtLink = el("a", "", "GeckoTerminal");
    gtLink.href = "https://www.geckoterminal.com";
    gtLink.target = "_blank";
    gtLink.rel = "noopener";
    attrInline.appendChild(gtLink);
    attrInline.appendChild(document.createTextNode(" · Chain data: Solana RPC · Quotes: "));
    const jupLink = el("a", "", "Jupiter");
    jupLink.href = "https://jup.ag";
    jupLink.target = "_blank";
    jupLink.rel = "noopener";
    attrInline.appendChild(jupLink);
    vc.appendChild(attrInline);

    root.appendChild(vc);

    /* 2. Rules table */
    const rulesCard = el("section", "card");
    const rulesHead = el("div", "card-h");
    rulesHead.appendChild(el("h2", "rp-h", "Policy rules"));
    rulesHead.appendChild(el("span", "tagpill", "deterministic · every check cites its evidence"));
    rulesCard.appendChild(rulesHead);

    const rulesWrap = el("div", "tablewrap");
    const rulesTable = el("table", "rp-rules-table");
    const rThead = el("thead");
    const rHeadRow = el("tr");
    for (const col of ["Rule", "Status", "Detail", "Facts"]) rHeadRow.appendChild(el("th", "", col));
    rThead.appendChild(rHeadRow);
    rulesTable.appendChild(rThead);

    const rTbody = el("tbody");
    for (const r of rules) {
      const tr = el("tr", "rp-rule-row rp-st-" + r.status);
      tr.appendChild(el("td", "rp-rule-name", ruleName(r.rule)));
      const stTd = el("td");
      stTd.appendChild(el("span", "pill-s rp-pill-" + r.status, r.status.toUpperCase()));
      tr.appendChild(stTd);
      tr.appendChild(el("td", "rp-rule-text", r.text));
      const fTd = el("td");
      if (Array.isArray(r.factIds) && r.factIds.length) {
        const chipWrap = el("div", "chips");
        appendFactChips(chipWrap, r.factIds, factMap, false);
        fTd.appendChild(chipWrap);
      } else {
        fTd.appendChild(el("span", "muted small", "—"));
      }
      tr.appendChild(fTd);
      rTbody.appendChild(tr);
    }
    rulesTable.appendChild(rTbody);
    rulesWrap.appendChild(rulesTable);
    rulesCard.appendChild(rulesWrap);
    root.appendChild(rulesCard);

    /* 3. Evidence table (id, label, value, source label + endpoint + fetchedAt) */
    const evCard = el("section", "card");
    const evHead = el("div", "card-h");
    evHead.appendChild(el("h2", "rp-h", "Evidence"));
    evHead.appendChild(el("span", "tagpill", (data.facts || []).length + " cited facts"));
    evCard.appendChild(evHead);

    const evWrap = el("div", "tablewrap");
    const evTable = el("table", "rp-ev-table");
    const eThead = el("thead");
    const eHeadRow = el("tr");
    for (const col of ["ID", "Label", "Value", "Source"]) eHeadRow.appendChild(el("th", "", col));
    eThead.appendChild(eHeadRow);
    evTable.appendChild(eThead);

    const eTbody = el("tbody");
    for (const f of data.facts || []) {
      const tr = el("tr");
      tr.id = "fact-" + f.id;
      tr.appendChild(el("td", "mono", f.id));
      tr.appendChild(el("td", "", f.label));
      const valTd = el("td", "rp-ev-val", f.display);
      if (f.partial) valTd.appendChild(el("span", "partial", "PARTIAL"));
      tr.appendChild(valTd);

      const srcTd = el("td", "rp-ev-src");
      const s = srcMap[f.sourceId];
      if (s) {
        srcTd.appendChild(el("div", "rp-src-label", s.label));
        const epWrap = el("div", "rp-src-ep");
        if (typeof s.url === "string" && /^https?:/.test(s.url)) {
          const link = el("a", "mono", s.endpoint);
          link.href = s.url;
          link.target = "_blank";
          link.rel = "noopener";
          epWrap.appendChild(link);
        } else {
          epWrap.appendChild(el("span", "mono", s.endpoint));
        }
        srcTd.appendChild(epWrap);
        if (f.path) srcTd.appendChild(el("div", "path", f.path));
        if (s.fetchedAt) srcTd.appendChild(el("div", "small muted", "Fetched " + s.fetchedAt));
      } else {
        srcTd.appendChild(el("span", "muted small", f.sourceId || "—"));
      }
      tr.appendChild(srcTd);
      eTbody.appendChild(tr);
    }
    evTable.appendChild(eTbody);
    evWrap.appendChild(evTable);
    evCard.appendChild(evWrap);
    root.appendChild(evCard);

    /* 4. Data gaps (when present) */
    if (Array.isArray(data.dataGaps) && data.dataGaps.length > 0) {
      const gapCard = el("section", "card");
      const gapHead = el("div", "card-h");
      gapHead.appendChild(el("h2", "rp-h", "Data gaps"));
      gapHead.appendChild(el("span", "tagpill warn", "missing data blocks by default"));
      gapCard.appendChild(gapHead);
      const ul = el("ul", "rp-gaps small muted");
      for (const gap of data.dataGaps) ul.appendChild(el("li", "", String(gap).slice(0, 260)));
      gapCard.appendChild(ul);
      root.appendChild(gapCard);
    }

    /* 5. Attribution & disclaimer */
    const footCard = el("section", "card rp-disclaimer");
    const pAttr = el("p", "small");
    pAttr.appendChild(el("b", "", "Attribution: "));
    pAttr.appendChild(document.createTextNode("Market data: "));
    const a1 = el("a", "", "CoinGecko API");
    a1.href = "https://www.coingecko.com/en/api";
    a1.target = "_blank";
    a1.rel = "noopener";
    pAttr.appendChild(a1);
    pAttr.appendChild(document.createTextNode(" & "));
    const a2 = el("a", "", "GeckoTerminal");
    a2.href = "https://www.geckoterminal.com";
    a2.target = "_blank";
    a2.rel = "noopener";
    pAttr.appendChild(a2);
    pAttr.appendChild(document.createTextNode(" (onchain). Mint/freeze authority and account owners: Solana RPC. Swap quotes: "));
    const a3 = el("a", "", "Jupiter");
    a3.href = "https://jup.ag";
    a3.target = "_blank";
    a3.rel = "noopener";
    pAttr.appendChild(a3);
    pAttr.appendChild(document.createTextNode("."));
    footCard.appendChild(pAttr);

    const pDisc = el("p", "small muted");
    pDisc.appendChild(el("b", "", "Disclaimer: "));
    pDisc.appendChild(document.createTextNode("This report is deterministic pre-trade risk information, not financial advice. Market conditions and onchain state can change after the fetch timestamps above. ApeGuard never holds private keys and never signs or sends transactions."));
    footCard.appendChild(pDisc);
    root.appendChild(footCard);
  }

  let activeRun = 0;
  async function loadReport(mint, amountSol) {
    const runId = ++activeRun;
    renderLoading(mint);
    try {
      const q = new URLSearchParams({ mint });
      if (amountSol) q.set("amountSol", amountSol);
      const r = await fetch("/api/analyze?" + q.toString());
      const j = await r.json();
      if (runId !== activeRun) return;
      if (!r.ok) throw new Error(j.message || "HTTP " + r.status);
      renderReport(j, amountSol);
    } catch (e) {
      if (runId !== activeRun) return;
      renderError(mint, amountSol, e && e.message ? String(e.message) : String(e));
    }
  }

  const params = new URLSearchParams(location.search);
  const mint = (params.get("mint") || "").trim();
  const amountSol = (params.get("amountSol") || "").trim();
  if (!mint) renderMissingMint();
  else loadReport(mint, amountSol);
})();
