/* ApeGuard portfolio UI (feature module). Uses window.ApeGuard + apeguard:* events from app.js.
   Strict CSP: no inline styles/scripts; all server text inserted with textContent only. */
(() => {
  const AG = window.ApeGuard;
  const el = (AG && AG.el) || ((tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  });

  const BUCKETS = [
    { key: "TRUSTED", label: "Trusted", cls: "trusted" },
    { key: "PASS", label: "Pass", cls: "pass" },
    { key: "WARN", label: "Warn", cls: "warn" },
    { key: "BLOCK", label: "Block", cls: "block" },
    { key: "unchecked", label: "Unchecked", cls: "unchecked" },
  ];

  function fmtUsd(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return "unknown";
    const abs = Math.abs(v);
    if (abs === 0) return "$0";
    if (abs >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
    if (abs >= 1e6) return "$" + (v / 1e6).toFixed(2) + "M";
    if (abs >= 1e3) return "$" + (v / 1e3).toFixed(2) + "K";
    if (abs >= 1) return "$" + v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return "$" + Number(v.toPrecision(3));
  }

  function fmtPct(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return "n/a";
    return Number(v).toFixed(1) + "%";
  }

  function shortMint(mint) {
    return mint && mint.length > 12 ? mint.slice(0, 4) + "…" + mint.slice(-4) : (mint || "");
  }

  function buildFactIndex(scan) {
    const map = Object.create(null);
    const facts = scan && scan.evidence && Array.isArray(scan.evidence.facts) ? scan.evidence.facts : [];
    for (const f of facts) {
      if (f && typeof f.id === "string") map[f.id] = f;
    }
    return map;
  }

  function renderFactChips(parent, ids, factIndex, limit = 6) {
    if (!Array.isArray(ids) || !ids.length) return;
    const wrap = el("div", "pf-chips");
    const shown = ids.slice(0, limit);
    for (const id of shown) {
      const f = factIndex[id];
      const chip = el("span", "chip pf-chip");
      chip.appendChild(el("b", "", "[" + id + "]"));
      if (f) chip.title = f.label + ": " + f.display + (f.path ? " (" + f.path + ")" : "");
      wrap.appendChild(chip);
    }
    if (ids.length > limit) {
      wrap.appendChild(el("span", "small muted", "+" + (ids.length - limit) + " more"));
    }
    parent.appendChild(wrap);
  }

  function findHoldingCard(mint) {
    const cards = document.querySelectorAll("#scanResults .wallet-token");
    for (const card of cards) {
      const mono = card.querySelector(".mono.muted");
      if (mono && mono.textContent && mono.textContent.trim() === mint) return card;
    }
    return null;
  }

  function scrollToHolding(mint) {
    const card = findHoldingCard(mint);
    if (!card) return;
    const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    card.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
    card.classList.remove("pf-flash");
    void card.offsetWidth;
    card.classList.add("pf-flash");
    const swapBtn = card.querySelector(".wallet-controls button");
    if (swapBtn && typeof swapBtn.focus === "function") {
      try { swapBtn.focus({ preventScroll: true }); } catch (_) {}
    }
    setTimeout(() => card.classList.remove("pf-flash"), 1600);
  }

  function clearSummary() {
    const root = document.getElementById("portfolioSummary");
    if (root) root.replaceChildren();
  }

  function renderSummary(scan) {
    const root = document.getElementById("portfolioSummary");
    if (!root) return;
    root.replaceChildren();
    if (!scan || !scan.summary) return;

    const s = scan.summary;
    const factIndex = buildFactIndex(scan);
    const card = el("section", "card pf-card");
    card.setAttribute("aria-label", "Portfolio risk summary");

    /* Header */
    const header = el("div", "card-h");
    header.appendChild(el("h3", "", "Portfolio risk summary"));

    const blockCount = s.buckets && s.buckets.BLOCK ? s.buckets.BLOCK.count : 0;
    const warnCount = s.buckets && s.buckets.WARN ? s.buckets.WARN.count : 0;
    const riskCount = blockCount + warnCount;
    let pillCls = "tagpill";
    let pillText = "No priced tokens";
    if (s.valueAtRiskUsd > 0 || blockCount > 0) {
      pillCls = blockCount > 0 ? "tagpill block" : "tagpill warn";
      pillText = s.valueAtRiskPct !== null
        ? fmtPct(s.valueAtRiskPct) + " at risk"
        : riskCount + " risky token" + (riskCount === 1 ? "" : "s");
    } else if (warnCount > 0) {
      pillCls = "tagpill warn";
      pillText = warnCount + " warning" + (warnCount === 1 ? "" : "s");
    } else if (s.counts && s.counts.checked > 0) {
      pillCls = "tagpill pass";
      pillText = "No BLOCK/WARN tokens";
    } else if (s.counts && s.counts.total === 0) {
      pillCls = "tagpill";
      pillText = "No SPL tokens";
    }
    header.appendChild(el("span", pillCls, pillText));
    card.appendChild(header);

    /* Key metrics strip */
    const metrics = el("div", "pf-metrics");

    // 1) Value at risk (headline)
    const riskTone = (s.buckets && s.buckets.BLOCK && s.buckets.BLOCK.valueUsd > 0)
      ? "block"
      : s.valueAtRiskUsd > 0
        ? "warn"
        : (s.counts && s.counts.checked > 0 && riskCount === 0)
          ? "pass"
          : "neutral";
    const riskBox = el("div", "pf-metric pf-metric-risk " + riskTone);
    riskBox.appendChild(el("span", "eyebrow", "Value at risk (WARN + BLOCK)"));
    const riskNumRow = el("div", "pf-big-row");
    riskNumRow.appendChild(el("div", "pf-big", fmtUsd(s.valueAtRiskUsd)));
    if (s.valueAtRiskPct !== null) {
      riskNumRow.appendChild(el("span", "pf-pct", fmtPct(s.valueAtRiskPct) + " of known"));
    }
    riskBox.appendChild(riskNumRow);
    const riskSub = riskCount > 0
      ? blockCount + " BLOCK · " + warnCount + " WARN"
      : "0 BLOCK/WARN tokens";
    riskBox.appendChild(el("div", "small muted", riskSub));
    renderFactChips(riskBox, s.valueAtRiskFactIds, factIndex, 5);
    metrics.appendChild(riskBox);

    // 2) Total known USD value
    const knownBox = el("div", "pf-metric");
    knownBox.appendChild(el("span", "eyebrow", "Known token value"));
    knownBox.appendChild(el("div", "pf-val", fmtUsd(s.totalKnownUsd)));
    const pricedMeta = (s.counts ? s.counts.priced : 0) + " priced · " + (s.counts ? s.counts.unpriced : 0) + " unpriced";
    knownBox.appendChild(el("div", "small muted", pricedMeta));
    renderFactChips(knownBox, s.factIds, factIndex, 5);
    metrics.appendChild(knownBox);

    // 3) SOL balance + token counts
    const solBox = el("div", "pf-metric");
    solBox.appendChild(el("span", "eyebrow", "SOL balance"));
    solBox.appendChild(el("div", "pf-val", s.solBalance + " SOL"));
    const countBits = [
      (s.counts ? s.counts.total : 0) + " SPL tokens",
      (s.counts ? s.counts.checked : 0) + " checked",
    ];
    if (s.counts && s.counts.unchecked > 0) {
      const skipBits = [];
      if (s.counts.dust > 0) skipBits.push(s.counts.dust + " dust");
      if (s.counts.overCap > 0) skipBits.push(s.counts.overCap + " over cap");
      countBits.push(s.counts.unchecked + " unchecked" + (skipBits.length ? " (" + skipBits.join(", ") + ")" : ""));
    }
    solBox.appendChild(el("div", "small muted", countBits.join(" · ")));
    if (s.solBalanceFactId) renderFactChips(solBox, [s.solBalanceFactId], factIndex, 1);
    metrics.appendChild(solBox);

    card.appendChild(metrics);

    /* Plain summary sentences */
    if (Array.isArray(s.lines) && s.lines.length) {
      const linesWrap = el("div", "pf-lines");
      for (const line of s.lines) linesWrap.appendChild(el("p", "", line));
      card.appendChild(linesWrap);
    }

    /* Stacked bar showing value share by bucket */
    const barSection = el("div", "pf-bar-wrap");
    const barHead = el("div", "pf-bar-head");
    barHead.appendChild(el("span", "eyebrow", "Known value by verdict bucket"));
    if (s.totalKnownUsd > 0) {
      barHead.appendChild(el("span", "small muted", fmtUsd(s.totalKnownUsd) + " total priced"));
    }
    barSection.appendChild(barHead);

    if (s.totalKnownUsd > 0) {
      const bar = el("div", "pf-bar");
      bar.setAttribute("role", "img");
      const ariaParts = [];
      for (const spec of BUCKETS) {
        const b = s.buckets && s.buckets[spec.key];
        if (!b || !(b.valueUsd > 0)) continue;
        const pctWidth = (b.valueUsd / s.totalKnownUsd) * 100;
        const seg = el("span", "pf-seg pf-seg-" + spec.cls);
        // CSSOM property assignment is allowed under CSP style-src 'self' (unlike HTML style attributes).
        seg.style.width = pctWidth.toFixed(4) + "%";
        const tip = spec.label + ": " + fmtUsd(b.valueUsd) + " (" + fmtPct(b.sharePct) + ") · " + b.count + " token" + (b.count === 1 ? "" : "s");
        seg.title = tip;
        ariaParts.push(tip);
        bar.appendChild(seg);
      }
      bar.setAttribute("aria-label", ariaParts.join("; "));
      barSection.appendChild(bar);
    } else {
      barSection.appendChild(el("p", "small muted pf-bar-empty", "No priced SPL tokens to chart by USD share."));
    }

    const legend = el("ul", "pf-legend");
    for (const spec of BUCKETS) {
      const b = (s.buckets && s.buckets[spec.key]) || { count: 0, valueUsd: 0, sharePct: null, factIds: [] };
      const li = el("li", "pf-leg-item pf-leg-" + spec.cls + (b.count === 0 ? " is-zero" : ""));
      const top = el("div", "pf-leg-top");
      top.appendChild(el("i", "pf-dot"));
      top.appendChild(el("span", "pf-leg-name", spec.label));
      top.appendChild(el("span", "pf-leg-cnt", String(b.count)));
      li.appendChild(top);
      const valText = fmtUsd(b.valueUsd) + (b.sharePct !== null ? " · " + fmtPct(b.sharePct) : "");
      li.appendChild(el("div", "pf-leg-val small muted", valText));
      legend.appendChild(li);
    }
    barSection.appendChild(legend);
    card.appendChild(barSection);

    /* Top risky holdings with "Swap to SOL" jump hint */
    if (Array.isArray(s.topRisky) && s.topRisky.length > 0) {
      const riskyWrap = el("div", "pf-risky");
      const rHead = el("div", "pf-risky-head");
      rHead.appendChild(el("span", "eyebrow", "Top risky holdings"));
      rHead.appendChild(el("span", "small muted", "Jump to a holding to prepare a simulated exit swap"));
      riskyWrap.appendChild(rHead);

      const list = el("ul", "pf-risky-list");
      for (const item of s.topRisky) {
        const li = el("li", "pf-risky-row");
        const left = el("div", "pf-risky-info");
        left.appendChild(el("span", "tagpill " + item.verdict.toLowerCase(), item.verdict));
        const label = [item.symbol, item.name].filter(Boolean).join(" · ") || shortMint(item.mint);
        const nameWrap = el("div", "pf-risky-names");
        nameWrap.appendChild(el("span", "pf-risky-sym", label));
        nameWrap.appendChild(el("span", "mono muted", shortMint(item.mint)));
        left.appendChild(nameWrap);
        li.appendChild(left);

        const right = el("div", "pf-risky-right");
        const valWrap = el("div", "pf-risky-val");
        valWrap.appendChild(el("span", "pf-risky-usd", fmtUsd(item.valueUsd)));
        renderFactChips(valWrap, item.factIds, factIndex, 2);
        right.appendChild(valWrap);

        const jump = el("button", "btn ghost pf-jump", "Swap to SOL ↓");
        jump.type = "button";
        jump.title = "Scroll to " + (item.symbol || item.mint) + " exit controls";
        jump.addEventListener("click", () => scrollToHolding(item.mint));
        right.appendChild(jump);

        li.appendChild(right);
        list.appendChild(li);
      }
      riskyWrap.appendChild(list);
      card.appendChild(riskyWrap);
    }

    /* Attribution */
    const attr = el("div", "pf-attr small muted");
    attr.appendChild(document.createTextNode("Market data: "));
    const cg = el("a", "", "CoinGecko API");
    cg.href = "https://www.coingecko.com/en/api";
    cg.target = "_blank";
    cg.rel = "noopener";
    attr.appendChild(cg);
    attr.appendChild(document.createTextNode(" & "));
    const gt = el("a", "", "GeckoTerminal");
    gt.href = "https://www.geckoterminal.com";
    gt.target = "_blank";
    gt.rel = "noopener";
    attr.appendChild(gt);
    attr.appendChild(document.createTextNode(" · Balances: Solana RPC. Not financial advice."));
    card.appendChild(attr);

    root.appendChild(card);
  }

  /* Add a non-destructive "Share report" link inside #verdictExtras when a token verdict renders */
  function attachShareReportLink(analysis) {
    const extras = document.getElementById("verdictExtras");
    if (!extras || !analysis || !analysis.mint) return;
    let link = document.getElementById("pfShareReportLink");
    if (!link) {
      link = el("a", "tagpill pf-share-link", "Shareable report ↗");
      link.id = "pfShareReportLink";
      extras.appendChild(link);
    }
    link.href = "/report?mint=" + encodeURIComponent(analysis.mint);
    link.title = "Open standalone verdict report for " + (analysis.symbol || analysis.mint);
  }

  /* Wiring */
  const scanForm = document.getElementById("scanForm");
  if (scanForm) scanForm.addEventListener("submit", clearSummary);

  window.addEventListener("apeguard:scan", (e) => {
    renderSummary(e && e.detail ? e.detail : null);
  });

  window.addEventListener("apeguard:verdict", (e) => {
    attachShareReportLink(e && e.detail ? e.detail : null);
  });

  if (AG && typeof AG.analysis === "function") {
    const existing = AG.analysis();
    if (existing) attachShareReportLink(existing);
  }
})();
