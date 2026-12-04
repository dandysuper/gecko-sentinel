/* ApeGuard Agent Chat UI (vanilla JS, strict CSP: textContent only, no innerHTML, no inline styles). */
(() => {
  const root = document.getElementById("agentRoot");
  if (!root) return;

  const AG = window.ApeGuard;
  const el =
    (AG && AG.el) ||
    ((tag, cls, text) => {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text !== undefined) e.textContent = text;
      return e;
    });

  const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const FACT_REF_RE = /\[(F\d+(?:,\s*F\d+)*)\]/g;

  const SUGGESTIONS = [
    "Is Fartcoin safe?",
    "Scan wallet 1BMCN3Sd41JekBimExcyUqLfH4jo7PaUriKEcKujfmT",
    "What's trending on Solana right now?",
    "Compare WIF and BONK",
    "Check my watchlist",
  ];

  const state = {
    messages: [], // [{ role: "user"|"assistant", content: string }]
    busy: false,
    abortCtrl: null,
    swapSyncFns: new Set(),
  };

  /* ---------- helpers ---------- */

  const shortAddr = (s) => (typeof s === "string" && s.length > 12 ? s.slice(0, 4) + "…" + s.slice(-4) : String(s || ""));
  const currentWallet = () => (AG && typeof AG.wallet === "function" ? AG.wallet() : null);

  function readWatchlistMints() {
    try {
      const raw = localStorage.getItem("ag-watchlist");
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const seen = new Set();
      const out = [];
      for (const item of parsed) {
        const mint = typeof item === "string" ? item.trim() : item && typeof item.mint === "string" ? item.mint.trim() : "";
        if (BASE58_RE.test(mint) && !seen.has(mint)) {
          seen.add(mint);
          out.push(mint);
          if (out.length >= 10) break;
        }
      }
      return out;
    } catch (_) {
      return [];
    }
  }

  function fmtUsd(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return "n/a";
    const n = Number(v);
    const abs = Math.abs(n);
    if (abs >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
    if (abs >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
    if (abs >= 1e3) return "$" + (n / 1e3).toFixed(2) + "K";
    if (abs >= 1) return "$" + n.toFixed(2);
    if (abs === 0) return "$0";
    return "$" + n.toPrecision(3);
  }

  function fmtPct(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return "n/a";
    return (Math.round(Number(v) * 100) / 100).toString() + "%";
  }

  function formatArgsInline(args) {
    if (!args || typeof args !== "object") return "";
    const parts = [];
    for (const [k, v] of Object.entries(args)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        parts.push(k + "=" + v.map((x) => shortAddr(String(x))).join(", "));
      } else if (typeof v === "string") {
        parts.push(k + "=" + (BASE58_RE.test(v) ? shortAddr(v) : v.slice(0, 32)));
      } else {
        parts.push(k + "=" + String(v));
      }
    }
    return parts.join(" · ");
  }

  function factTitle(fact, id) {
    if (!fact) return id;
    return [fact.label, fact.display, fact.source].filter(Boolean).join(" · ");
  }

  function makeFactChip(id, factMap, onInspect) {
    const f = factMap.get(id);
    const chip = el("button", "chip chat-fact-chip");
    chip.type = "button";
    chip.dataset.factId = id;
    chip.appendChild(el("b", "", id));
    chip.title = factTitle(f, id);
    chip.addEventListener("click", () => {
      const latest = factMap.get(id);
      if (onInspect && latest) onInspect(latest);
    });
    return chip;
  }

  function appendWithFactChips(parent, text, factMap, onInspect) {
    FACT_REF_RE.lastIndex = 0;
    let last = 0;
    let m;
    while ((m = FACT_REF_RE.exec(text))) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      const ids = m[1].split(/,\s*/);
      for (let i = 0; i < ids.length; i++) {
        if (i > 0) parent.appendChild(document.createTextNode(" "));
        parent.appendChild(makeFactChip(ids[i], factMap, onInspect));
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  /** Inline markdown subset (**bold**, `code`) + [F#] chips, built with DOM nodes only (no innerHTML). */
  function appendInline(parent, text, factMap, onInspect) {
    const re = /\*\*([^*]+)\*\*|`([^`]+)`/g;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > last) appendWithFactChips(parent, text.slice(last, m.index), factMap, onInspect);
      if (m[1] !== undefined) {
        const b = el("strong");
        appendWithFactChips(b, m[1], factMap, onInspect);
        parent.appendChild(b);
      } else parent.appendChild(el("code", "mono", m[2]));
      last = m.index + m[0].length;
    }
    if (last < text.length) appendWithFactChips(parent, text.slice(last), factMap, onInspect);
  }

  function renderFormattedReply(container, text, factMap, onInspect) {
    container.replaceChildren();
    const lines = String(text || "").split("\n");
    let ul = null;
    let table = null;
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) {
        ul = null;
        table = null;
        continue;
      }
      if (/^\|.*\|$/.test(line)) {
        ul = null;
        if (/^\|[\s:|-]+\|$/.test(line)) continue; // header separator row
        const cells = line.slice(1, -1).split("|").map((c) => c.trim());
        if (!table) {
          const wrap = el("div", "chat-table-wrap");
          table = el("table", "chat-table");
          wrap.appendChild(table);
          container.appendChild(wrap);
          const tr = el("tr");
          for (const c of cells) { const th = el("th"); appendInline(th, c, factMap, onInspect); tr.appendChild(th); }
          table.appendChild(tr);
          continue;
        }
        const tr = el("tr");
        for (const c of cells) { const td = el("td"); appendInline(td, c, factMap, onInspect); tr.appendChild(td); }
        table.appendChild(tr);
        continue;
      }
      table = null;
      const heading = /^#{1,4}\s+(.+)$/.exec(line);
      if (heading) {
        ul = null;
        const h = el("p", "chat-p chat-h");
        appendInline(h, heading[1].replace(/\*\*/g, ""), factMap, onInspect);
        container.appendChild(h);
        continue;
      }
      const bulletMatch = /^(?:[-*•]|\d+\.)\s+(.+)$/.exec(line);
      if (bulletMatch) {
        if (!ul) {
          ul = el("ul", "chat-bullets");
          container.appendChild(ul);
        }
        const li = el("li");
        appendInline(li, bulletMatch[1], factMap, onInspect);
        ul.appendChild(li);
      } else {
        ul = null;
        const p = el("p", "chat-p");
        appendInline(p, line, factMap, onInspect);
        container.appendChild(p);
      }
    }
  }

  /* ---------- card renderers ---------- */

  function openCheckBtn(mint, label) {
    const btn = el("button", "btn ghost chat-act-btn", label || "Open full check");
    btn.type = "button";
    btn.addEventListener("click", () => {
      if (AG && typeof AG.check === "function") AG.check(mint);
    });
    return btn;
  }

  function renderVerdictCard(data, factMap, onInspect) {
    const verdict = String(data.verdict || "BLOCK");
    const card = el("article", "chat-card chat-verdict " + verdict.toLowerCase());

    const head = el("div", "chat-card-h");
    const titleWrap = el("div", "chat-card-title");
    const label = data.name && data.symbol ? data.name + " (" + data.symbol + ")" : data.symbol || shortAddr(data.mint);
    titleWrap.appendChild(el("strong", "", label));
    if (data.trusted) titleWrap.appendChild(el("span", "tagpill trusted", "Trusted"));
    head.append(titleWrap, el("span", "tagpill " + verdict.toLowerCase(), verdict));
    card.appendChild(head);

    if (data.mint) card.appendChild(el("div", "mono muted chat-mint", data.mint));
    if (data.trusted && data.trustedNote) {
      card.appendChild(el("p", "small muted chat-note", data.trustedNote));
    }

    const rules = Array.isArray(data.rules) ? data.rules : [];
    const priority = { block: 0, missing: 1, warn: 2, pending: 3, info: 4, pass: 5 };
    const topRules = [...rules]
      .filter((r) => r.status !== "pass" && r.status !== "info" && r.status !== "pending")
      .sort((a, b) => (priority[a.status] ?? 9) - (priority[b.status] ?? 9))
      .slice(0, 4);

    if (topRules.length > 0) {
      const list = el("ul", "chat-reasons");
      for (const r of topRules) {
        const li = el("li", "chat-reason " + String(r.status || ""));
        li.appendChild(el("span", "pill-s", String(r.status || "").toUpperCase()));
        const txt = el("span", "chat-reason-text", r.text || "");
        li.appendChild(txt);
        if (Array.isArray(r.factIds) && r.factIds.length) {
          const cw = el("span", "chat-inline-chips");
          for (const fid of r.factIds.slice(0, 4)) cw.appendChild(makeFactChip(fid, factMap, onInspect));
          li.appendChild(cw);
        }
        list.appendChild(li);
      }
      card.appendChild(list);
    } else {
      const passCount = rules.filter((r) => r.status === "pass").length;
      const pendCount = rules.filter((r) => r.status === "pending").length;
      card.appendChild(
        el(
          "p",
          "small muted chat-note",
          `All checked rules passed (${passCount} pass${pendCount ? `, ${pendCount} pending swap quote` : ""}).`,
        ),
      );
    }

    const foot = el("div", "chat-card-foot");
    if (data.mint) foot.appendChild(openCheckBtn(data.mint, "Open full check"));
    foot.appendChild(el("span", "small muted", data.attribution || "Data: CoinGecko API & Solana RPC."));
    card.appendChild(foot);
    return card;
  }

  function renderWalletCard(data, factMap, onInspect) {
    const card = el("article", "chat-card chat-wallet");
    const head = el("div", "chat-card-h");
    head.append(
      el("strong", "", "Wallet " + shortAddr(data.owner)),
      el("span", "tagpill", (data.solBalance || "0") + " SOL"),
    );
    card.appendChild(head);

    const counts = data.counts || {};
    const stats = el("div", "chat-pills-row");
    stats.appendChild(el("span", "tagpill", `${data.totalTokens ?? 0} tokens`));
    if (counts.BLOCK) stats.appendChild(el("span", "tagpill block", `${counts.BLOCK} BLOCK`));
    if (counts.WARN) stats.appendChild(el("span", "tagpill warn", `${counts.WARN} WARN`));
    if (counts.PASS) stats.appendChild(el("span", "tagpill pass", `${counts.PASS} PASS`));
    if (counts.TRUSTED) stats.appendChild(el("span", "tagpill trusted", `${counts.TRUSTED} TRUSTED`));
    if (data.skippedCount) stats.appendChild(el("span", "tagpill", `${data.skippedCount} skipped`));
    card.appendChild(stats);

    const tokens = Array.isArray(data.tokens) ? data.tokens : [];
    const checked = tokens.filter((t) => t.verdict);
    const prio = { BLOCK: 0, WARN: 1, PASS: 2, TRUSTED: 3 };
    const sorted = [...checked].sort(
      (a, b) => (prio[a.verdict] ?? 9) - (prio[b.verdict] ?? 9) || (b.valueUsd ?? -1) - (a.valueUsd ?? -1),
    );

    if (sorted.length > 0) {
      const list = el("ul", "chat-wallet-list");
      for (const t of sorted.slice(0, 6)) {
        const li = el("li", "chat-wallet-row");
        const top = el("div", "chat-wallet-row-h");
        const nameEl = el("span", "chat-wallet-sym", [t.symbol, t.name].filter(Boolean).join(" · ") || shortAddr(t.mint));
        const right = el("div", "chat-wallet-row-r");
        right.appendChild(el("span", "tagpill " + String(t.verdict || "").toLowerCase(), t.verdict));
        if (t.mint) right.appendChild(openCheckBtn(t.mint, "Check"));
        top.append(nameEl, right);
        li.appendChild(top);

        const meta = el(
          "div",
          "small muted",
          `Amount ${t.amount} · Value ${fmtUsd(t.valueUsd)}${t.priceUsd !== null && t.priceUsd !== undefined ? " · Price " + fmtUsd(t.priceUsd) : ""}`,
        );
        li.appendChild(meta);

        if (Array.isArray(t.reasons) && t.reasons.length) {
          const r = t.reasons[0];
          const rLine = el("div", "small chat-wallet-reason", r.text + " ");
          for (const fid of (r.factIds || []).slice(0, 3)) {
            rLine.appendChild(makeFactChip(fid, factMap, onInspect));
          }
          li.appendChild(rLine);
        }
        list.appendChild(li);
      }
      card.appendChild(list);
      if (sorted.length > 6) {
        card.appendChild(el("p", "small muted chat-note", `Showing top 6 of ${sorted.length} checked holdings.`));
      }
    } else {
      card.appendChild(el("p", "small muted chat-note", "No non-dust SPL token holdings found to policy-check."));
    }

    const foot = el("div", "chat-card-foot");
    if (data.owner && AG && typeof AG.scan === "function") {
      const scanBtn = el("button", "btn ghost chat-act-btn", "Open in Wallet section");
      scanBtn.type = "button";
      scanBtn.addEventListener("click", () => {
        AG.scan(data.owner);
        const sec = document.getElementById("wallet");
        if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      foot.appendChild(scanBtn);
    }
    foot.appendChild(el("span", "small muted", data.attribution || "CoinGecko / GeckoTerminal / Solana RPC"));
    card.appendChild(foot);
    return card;
  }

  function renderMarketCard(data, factMap, onInspect) {
    const card = el("article", "chat-card chat-market");
    const head = el("div", "chat-card-h");
    const title = data.name && data.symbol ? data.name + " (" + data.symbol + ")" : data.symbol || shortAddr(data.mint);
    head.appendChild(el("strong", "", title));
    if (data.mint) head.appendChild(openCheckBtn(data.mint, "Open full check"));
    card.appendChild(head);

    if (data.mint) card.appendChild(el("div", "mono muted chat-mint", data.mint));

    const grid = el("div", "chat-metric-grid");
    const metrics = [
      ["Price", data.price],
      ["24h Change", data.priceChange24h],
      ["Liquidity", data.liquidity],
      ["24h Volume", data.volume24h],
      ["Market Cap", data.marketCap],
      ["FDV", data.fdv],
    ];
    for (const [label, item] of metrics) {
      const box = el("div", "chat-metric");
      box.appendChild(el("span", "small muted", label));
      const valRow = el("div", "chat-metric-val");
      valRow.appendChild(el("strong", "", item && item.display ? item.display : "n/a"));
      if (item && item.factId) valRow.appendChild(makeFactChip(item.factId, factMap, onInspect));
      box.appendChild(valRow);
      grid.appendChild(box);
    }
    card.appendChild(grid);

    if (data.topPool) {
      const tp = data.topPool;
      const txText = tp.buys24h !== null && tp.sells24h !== null ? ` · ${tp.buys24h} buys / ${tp.sells24h} sells` : "";
      card.appendChild(
        el("p", "small muted chat-note", `Top pool: ${tp.name} on ${tp.dex} · liq ${tp.liquidity} · 24h vol ${tp.volume24h}${txText}`),
      );
    }

    const foot = el("div", "chat-card-foot");
    foot.appendChild(el("span", "small muted", data.attribution || "Market data: CoinGecko API & GeckoTerminal."));
    card.appendChild(foot);
    return card;
  }

  function renderPoolsCard(data, factMap, onInspect) {
    const card = el("article", "chat-card chat-pools");
    const pools = Array.isArray(data.pools) ? data.pools : [];
    const head = el("div", "chat-card-h");
    head.append(el("strong", "", data.title || "Solana pools"), el("span", "tagpill", pools.length + " pools"));
    card.appendChild(head);

    if (pools.length > 0) {
      const wrap = el("div", "tablewrap");
      const table = el("table", "chat-table");
      const thead = el("thead");
      const hr = el("tr");
      for (const h of ["Pool", "DEX", "Price", "Liquidity", "24h Vol", "24h", ""]) hr.appendChild(el("th", "", h));
      thead.appendChild(hr);
      table.appendChild(thead);

      const tbody = el("tbody");
      for (const p of pools) {
        const tr = el("tr");
        const nameTd = el("td");
        nameTd.appendChild(el("strong", "", p.name || "Pool"));
        if (p.age && p.age.display) nameTd.appendChild(el("div", "small muted", "Age " + p.age.display));
        tr.appendChild(nameTd);
        tr.appendChild(el("td", "small muted", p.dex || "—"));

        const cellWithFact = (item) => {
          const td = el("td");
          td.appendChild(document.createTextNode(item && item.display ? item.display : "—"));
          if (item && item.factId) {
            td.appendChild(document.createTextNode(" "));
            td.appendChild(makeFactChip(item.factId, factMap, onInspect));
          }
          return td;
        };

        tr.appendChild(cellWithFact(p.priceUsd));
        tr.appendChild(cellWithFact(p.liquidityUsd));
        tr.appendChild(cellWithFact(p.volume24hUsd));
        tr.appendChild(cellWithFact(p.priceChange24hPct));

        const actTd = el("td");
        if (p.baseMint) actTd.appendChild(openCheckBtn(p.baseMint, "Check"));
        tr.appendChild(actTd);
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      wrap.appendChild(table);
      card.appendChild(wrap);
    } else {
      card.appendChild(el("p", "small muted chat-note", "No pools returned."));
    }

    const foot = el("div", "chat-card-foot");
    foot.appendChild(el("span", "small muted", data.attribution || "Market data: CoinGecko API & GeckoTerminal."));
    card.appendChild(foot);
    return card;
  }

  function renderCompareCard(data, factMap, onInspect) {
    const card = el("article", "chat-card chat-compare");
    const tokens = Array.isArray(data.tokens) ? data.tokens : [];
    const head = el("div", "chat-card-h");
    head.append(el("strong", "", "Side-by-side comparison"), el("span", "tagpill", tokens.length + " tokens"));
    card.appendChild(head);

    if (tokens.length > 0) {
      const wrap = el("div", "tablewrap");
      const table = el("table", "chat-table");
      const thead = el("thead");
      const hr = el("tr");
      hr.appendChild(el("th", "", "Metric"));
      for (const t of tokens) {
        const th = el("th");
        th.appendChild(el("div", "chat-cmp-head", t.symbol || t.name || t.query || shortAddr(t.mint)));
        if (t.mint) th.appendChild(openCheckBtn(t.mint, "Check"));
        hr.appendChild(th);
      }
      thead.appendChild(hr);
      table.appendChild(thead);

      const tbody = el("tbody");
      // Verdict row
      const vr = el("tr");
      vr.appendChild(el("td", "small muted", "Verdict"));
      for (const t of tokens) {
        const td = el("td");
        if (t.verdict) {
          td.appendChild(el("span", "tagpill " + String(t.verdict).toLowerCase(), t.verdict));
        } else {
          td.appendChild(el("span", "small muted", t.error || "Unavailable"));
        }
        vr.appendChild(td);
      }
      tbody.appendChild(vr);

      const rows = [
        ["Price", "price"],
        ["Liquidity", "liquidity"],
        ["Top-10 holders", "top10Holders"],
        ["Holders", "holderCount"],
        ["GT score", "gtScore"],
        ["Mint authority", "mintAuthority"],
        ["Freeze authority", "freezeAuthority"],
      ];
      for (const [label, key] of rows) {
        const tr = el("tr");
        tr.appendChild(el("td", "small muted", label));
        for (const t of tokens) {
          const td = el("td");
          const m = t.metrics && t.metrics[key];
          td.appendChild(document.createTextNode(m && m.display ? m.display : "—"));
          if (m && m.factId) {
            td.appendChild(document.createTextNode(" "));
            td.appendChild(makeFactChip(m.factId, factMap, onInspect));
          }
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      wrap.appendChild(table);
      card.appendChild(wrap);
    }

    const foot = el("div", "chat-card-foot");
    foot.appendChild(el("span", "small muted", data.attribution || "Market data: CoinGecko API & Solana RPC."));
    card.appendChild(foot);
    return card;
  }

  function renderSwapCard(kind, data, factMap, onInspect) {
    const isBuy = kind === "buy";
    if (data.status !== "prepared") {
      const card = el("article", "chat-card chat-swap refused");
      const head = el("div", "chat-card-h");
      head.append(
        el("strong", "", isBuy ? "Buy refused — no transaction built" : "Exit refused — no transaction built"),
        el("span", "tagpill block", data.verdict || "REFUSED"),
      );
      card.appendChild(head);
      if (data.trusted && data.trustedNote) card.appendChild(el("p", "tagpill trusted", data.trustedNote));
      for (const w of data.warnings || []) card.appendChild(el("p", "tagpill warn", w));
      const reasons = Array.isArray(data.reasons) ? data.reasons : [];
      if (reasons.length) {
        const ul = el("ul", "chat-bullets");
        for (const r of reasons) ul.appendChild(el("li", "small", r));
        card.appendChild(ul);
      }
      if (Array.isArray(data.factIds) && data.factIds.length) {
        const cw = el("div", "chips");
        for (const fid of data.factIds.slice(0, 6)) cw.appendChild(makeFactChip(fid, factMap, onInspect));
        card.appendChild(cw);
      }
      if (data.mint) {
        const foot = el("div", "chat-card-foot");
        foot.appendChild(openCheckBtn(data.mint, "Open full check"));
        card.appendChild(foot);
      }
      return card;
    }

    const card = el("article", "chat-card chat-swap prepared");
    const head = el("div", "chat-card-h");
    const title = isBuy
      ? "Prepared buy · " + (data.symbol || shortAddr(data.mint))
      : "Prepared exit to SOL · " + (data.symbol || shortAddr(data.mint));
    head.append(
      el("strong", "", title),
      el("span", "tagpill pass", isBuy ? "PASS · unsigned" : "Simulated OK · unsigned"),
    );
    card.appendChild(head);

    if (data.trusted && data.trustedNote) {
      card.appendChild(el("p", "tagpill trusted chat-swap-note", data.trustedNote));
    }
    for (const w of data.warnings || []) {
      card.appendChild(el("p", "tagpill warn chat-swap-note", w));
    }

    const q = data.quote || {};
    if (isBuy) {
      const lines = [
        `Spend ${q.inSol || data.amountSol + " SOL"}`,
        q.outTokens ? `Est. receive ${q.outTokens} ${data.symbol || ""}`.trim() : null,
        q.impliedPrice ? `Implied price ${q.impliedPrice}` : null,
        q.priceImpact ? `Price impact ${q.priceImpact}` : null,
        q.route ? `Route ${q.route}` : null,
      ].filter(Boolean);
      card.appendChild(el("p", "chat-swap-quote", lines.join(" · ")));
    } else {
      const routeText = Array.isArray(q.routeLabels) && q.routeLabels.length ? q.routeLabels.join(", ") : "Jupiter";
      card.appendChild(
        el(
          "p",
          "chat-swap-quote",
          `Sell ${q.inUi || "?"} for ~${q.outSol || "?"} SOL · min ${q.minOutSol || "?"} SOL · price impact ${fmtPct(q.priceImpactPct)} · route ${routeText}`,
        ),
      );
    }

    if (data.approvalHash) {
      card.appendChild(el("div", "mono muted small", "Approval " + String(data.approvalHash).slice(0, 16) + "…"));
    }

    if (Array.isArray(data.factIds) && data.factIds.length) {
      const cw = el("div", "chips");
      for (const fid of data.factIds.slice(0, 6)) cw.appendChild(makeFactChip(fid, factMap, onInspect));
      card.appendChild(cw);
    }

    const expiryEl = el("div", "small muted chat-expiry");
    const actRow = el("div", "chat-swap-actions");
    const signBtn = el("button", "btn", "Sign & send in wallet");
    signBtn.type = "button";
    const connectBtn = el("button", "btn ghost chat-act-btn", "Connect wallet");
    connectBtn.type = "button";
    const whoEl = el("div", "small muted");
    const txOut = el("div", "small chat-tx-out");

    actRow.append(signBtn, connectBtn, whoEl);
    card.append(expiryEl, actRow, txOut);
    card.appendChild(el("div", "small muted", data.note || "Unsigned. Only your wallet signs and sends."));

    let submitted = false;
    const expiresMs = Date.parse(data.expiresAt || "");

    function sync() {
      const remaining = Number.isFinite(expiresMs) ? Math.max(0, Math.ceil((expiresMs - Date.now()) / 1000)) : 0;
      const connected = currentWallet();
      const walletMatches = Boolean(connected && connected === data.wallet);

      signBtn.hidden = !walletMatches;
      signBtn.disabled = submitted || !remaining;
      connectBtn.hidden = Boolean(connected) || !remaining;
      whoEl.hidden = walletMatches;
      whoEl.textContent = !remaining
        ? ""
        : connected
          ? `Connected wallet (${shortAddr(connected)}) does not match transaction wallet (${shortAddr(data.wallet)}).`
          : `Connect wallet ${shortAddr(data.wallet)} to sign & send.`;
      expiryEl.textContent = remaining
        ? `Approval expires in ${remaining}s`
        : "Approval expired — ask the agent to prepare again.";

      if (!remaining || !card.isConnected) {
        clearInterval(timer);
        state.swapSyncFns.delete(sync);
      }
    }

    connectBtn.addEventListener("click", () => {
      if (AG && typeof AG.connect === "function") {
        AG.connect().catch((e) => {
          txOut.textContent = "Wallet: " + (e && e.message ? e.message : String(e));
        });
      }
    });

    signBtn.addEventListener("click", async () => {
      const remaining = Number.isFinite(expiresMs) ? expiresMs - Date.now() : 0;
      if (submitted || currentWallet() !== data.wallet || remaining <= 0 || !data.unsignedTransaction) return;
      if (!AG || typeof AG.signAndSend !== "function") return;
      submitted = true;
      sync();
      txOut.replaceChildren(el("span", "muted", "Awaiting wallet signature…"));
      try {
        const sig = await AG.signAndSend(data.unsignedTransaction);
        txOut.replaceChildren(document.createTextNode("Submitted: "));
        const link = el("a", "mono", sig);
        link.href = "https://solscan.io/tx/" + encodeURIComponent(sig);
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        txOut.appendChild(link);
      } catch (e) {
        txOut.textContent = "Wallet: " + (e && e.message ? e.message : String(e));
        submitted = false;
        sync();
      }
    });

    const timer = setInterval(sync, 500);
    state.swapSyncFns.add(sync);
    // Defer initial sync one microtask so card.isConnected is true once mounted.
    queueMicrotask(sync);
    return card;
  }

  function renderCard(kind, data, factMap, onInspect) {
    if (!data || typeof data !== "object") return null;
    switch (kind) {
      case "verdict": return renderVerdictCard(data, factMap, onInspect);
      case "wallet": return renderWalletCard(data, factMap, onInspect);
      case "market": return renderMarketCard(data, factMap, onInspect);
      case "pools": return renderPoolsCard(data, factMap, onInspect);
      case "compare": return renderCompareCard(data, factMap, onInspect);
      case "buy": return renderSwapCard("buy", data, factMap, onInspect);
      case "exit": return renderSwapCard("exit", data, factMap, onInspect);
      default: return null;
    }
  }

  /* ---------- UI scaffold ---------- */

  const shell = el("div", "card chat-shell");

  const header = el("div", "card-h chat-head");
  const headLeft = el("div", "chat-head-left");
  headLeft.appendChild(el("h3", "", "ApeGuard Agent"));
  const walletPill = el("span", "tagpill chat-wallet-pill");
  headLeft.appendChild(walletPill);

  const headRight = el("div", "chat-head-right");
  headRight.appendChild(el("span", "tagpill", "tool-calling · cited [F#]"));
  const clearBtn = el("button", "btn ghost chat-clear", "Clear");
  clearBtn.type = "button";
  headRight.appendChild(clearBtn);
  header.append(headLeft, headRight);

  const suggestionsBar = el("div", "chat-suggestions");
  suggestionsBar.setAttribute("role", "group");
  suggestionsBar.setAttribute("aria-label", "Suggested prompts");
  for (const prompt of SUGGESTIONS) {
    const btn = el("button", "chat-sug", prompt);
    btn.type = "button";
    btn.addEventListener("click", () => {
      if (state.busy) return;
      input.value = prompt;
      sendPrompt(prompt);
    });
    suggestionsBar.appendChild(btn);
  }

  const msgList = el("div", "chat-messages");
  msgList.setAttribute("role", "log");
  msgList.setAttribute("aria-live", "polite");

  function renderEmptyState() {
    msgList.replaceChildren();
    const empty = el("div", "chat-empty");
    empty.appendChild(
      el(
        "p",
        "muted",
        "Ask about any Solana token, paste a mint or wallet address, compare tokens, check trending/new pools, or prepare an unsigned buy/exit swap.",
      ),
    );
    msgList.appendChild(empty);
  }
  renderEmptyState();

  const composer = el("form", "chat-composer");
  composer.setAttribute("autocomplete", "off");
  const input = el("textarea", "chat-input");
  input.id = "chatInput";
  input.rows = 2;
  input.maxLength = 2000;
  input.placeholder = "Ask about a Solana token, paste a mint or wallet, or compare tokens…";
  input.setAttribute("aria-label", "Message ApeGuard agent");

  const sendBtn = el("button", "btn chat-send", "Send");
  sendBtn.type = "submit";
  composer.append(input, sendBtn);

  const disclaimer = el(
    "p",
    "small muted chat-disclaimer",
    "Agent replies cite evidence [F#]. Verdicts come from the policy engine, not the LLM. Not financial advice.",
  );

  shell.append(header, suggestionsBar, msgList, composer, disclaimer);
  root.replaceChildren(shell);

  function updateWalletPill() {
    const w = currentWallet();
    walletPill.textContent = w ? "Wallet " + shortAddr(w) : "Wallet not connected";
    for (const fn of state.swapSyncFns) fn();
  }
  updateWalletPill();
  window.addEventListener("apeguard:wallet", updateWalletPill);

  function setBusy(busy) {
    state.busy = busy;
    sendBtn.textContent = busy ? "Stop" : "Send";
    sendBtn.className = busy ? "btn ghost chat-send" : "btn chat-send";
    input.disabled = busy;
    for (const btn of suggestionsBar.querySelectorAll("button")) btn.disabled = busy;
  }

  clearBtn.addEventListener("click", () => {
    if (state.abortCtrl) state.abortCtrl.abort();
    state.messages = [];
    state.swapSyncFns.clear();
    setBusy(false);
    renderEmptyState();
    input.focus();
  });

  function scrollMessages() {
    msgList.scrollTop = msgList.scrollHeight;
  }

  /* ---------- streaming request + turn rendering ---------- */

  async function sendPrompt(rawText) {
    const text = String(rawText || "").trim().slice(0, 2000);
    if (!text || state.busy) return;

    const empty = msgList.querySelector(".chat-empty");
    if (empty) empty.remove();

    input.value = "";

    // User bubble
    const userRow = el("div", "chat-msg user");
    userRow.appendChild(el("div", "chat-bubble", text));
    msgList.appendChild(userRow);

    // Assistant turn container
    const turn = el("div", "chat-msg assistant");
    const trace = el("details", "chat-trace");
    trace.hidden = true;
    const traceSummary = el("summary", "", "Agent trace");
    const traceList = el("ol", "chat-trace-list");
    trace.append(traceSummary, traceList);

    const cardsWrap = el("div", "chat-cards");
    const bodyEl = el("div", "chat-body");
    bodyEl.appendChild(el("span", "chat-thinking muted small", "Thinking…"));
    const factDetail = el("div", "chat-fact-detail small");
    factDetail.hidden = true;
    const errWrap = el("div", "chat-errors");

    turn.append(trace, cardsWrap, bodyEl, factDetail, errWrap);
    msgList.appendChild(turn);
    scrollMessages();

    const factMap = new Map();
    const stepNodes = new Map();
    let stepCount = 0;
    let assistantText = "";
    let gotMessage = false;

    function showFactInspect(fact) {
      factDetail.hidden = false;
      factDetail.replaceChildren();
      factDetail.appendChild(el("b", "mono", "[" + fact.id + "] "));
      factDetail.appendChild(document.createTextNode(`${fact.label}: ${fact.display} · ${fact.source}`));
      if (fact.url && /^https?:\/\//.test(fact.url)) {
        factDetail.appendChild(document.createTextNode(" · "));
        const a = el("a", "", "source");
        a.href = fact.url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        factDetail.appendChild(a);
      }
      const close = el("button", "link-btn chat-fact-close", "×");
      close.type = "button";
      close.setAttribute("aria-label", "Dismiss fact detail");
      close.addEventListener("click", () => {
        factDetail.hidden = true;
      });
      factDetail.appendChild(close);
    }

    function refreshChipTitles() {
      for (const chip of turn.querySelectorAll(".chat-fact-chip")) {
        const fid = chip.dataset.factId;
        if (fid && factMap.has(fid)) {
          chip.title = factTitle(factMap.get(fid), fid);
        }
      }
    }

    function absorbFacts(list) {
      if (!Array.isArray(list)) return;
      for (const f of list) {
        if (f && f.id) factMap.set(f.id, f);
      }
      refreshChipTitles();
    }

    function handleEvent(ev) {
      if (!ev || typeof ev !== "object") return;
      switch (ev.type) {
        case "step": {
          stepCount++;
          trace.hidden = false;
          traceSummary.textContent = `Agent trace · running ${ev.tool}… (${stepCount})`;
          const li = el("li", "chat-trace-step running");
          const top = el("div", "chat-trace-top");
          top.appendChild(el("span", "chat-tool-name mono", ev.tool || "tool"));
          const argsTxt = formatArgsInline(ev.args);
          if (argsTxt) top.appendChild(el("span", "mono muted small", argsTxt));
          const status = el("span", "chat-step-status small muted", "running…");
          const chipsWrap = el("div", "chips");
          li.append(top, status, chipsWrap);
          traceList.appendChild(li);
          stepNodes.set(ev.n, { li, status, chipsWrap });
          scrollMessages();
          break;
        }
        case "tool_result": {
          const node = stepNodes.get(ev.n);
          if (node) {
            node.li.className = "chat-trace-step " + (ev.ok ? "ok" : "fail");
            node.status.textContent = ev.summary || (ev.ok ? "ok" : "failed");
            if (Array.isArray(ev.factIds) && ev.factIds.length) {
              for (const fid of ev.factIds.slice(0, 12)) {
                node.chipsWrap.appendChild(makeFactChip(fid, factMap, showFactInspect));
              }
              if (ev.factIds.length > 12) {
                node.chipsWrap.appendChild(el("span", "small muted", `+${ev.factIds.length - 12} more`));
              }
            }
          }
          traceSummary.textContent = `Agent trace · ${stepCount} step${stepCount === 1 ? "" : "s"}`;
          scrollMessages();
          break;
        }
        case "card": {
          if (ev.data && Array.isArray(ev.data.facts)) absorbFacts(ev.data.facts);
          const cardEl = renderCard(ev.kind, ev.data, factMap, showFactInspect);
          if (cardEl) cardsWrap.appendChild(cardEl);
          scrollMessages();
          break;
        }
        case "facts": {
          absorbFacts(ev.facts);
          break;
        }
        case "message": {
          gotMessage = true;
          assistantText = String(ev.text || "");
          if (assistantText) {
            renderFormattedReply(bodyEl, assistantText, factMap, showFactInspect);
          } else if (Array.isArray(ev.dropped) && ev.dropped.length) {
            bodyEl.replaceChildren(el("p", "small muted", "Some statements were omitted because they lacked evidence citations. Review the cards above."));
          } else {
            bodyEl.replaceChildren();
          }
          if (Array.isArray(ev.dropped) && ev.dropped.length) {
            const d = el("details", "chat-dropped small muted");
            d.appendChild(el("summary", "", `${ev.dropped.length} uncited sentence${ev.dropped.length === 1 ? "" : "s"} removed by citation guard`));
            const ul = el("ul", "chat-bullets");
            for (const s of ev.dropped) ul.appendChild(el("li", "", s));
            d.appendChild(ul);
            bodyEl.appendChild(d);
          }
          scrollMessages();
          break;
        }
        case "error": {
          if (!gotMessage) bodyEl.replaceChildren();
          errWrap.appendChild(el("div", "chat-error small", ev.message || "Agent error"));
          scrollMessages();
          break;
        }
        case "done": {
          if (!gotMessage && !errWrap.childNodes.length) bodyEl.replaceChildren();
          if (stepCount > 0) traceSummary.textContent = `Agent trace · ${stepCount} step${stepCount === 1 ? "" : "s"}`;
          scrollMessages();
          break;
        }
      }
    }

    const nextMessages = state.messages.concat([{ role: "user", content: text }]).slice(-10);
    const payload = { messages: nextMessages };
    const w = currentWallet();
    if (w) payload.wallet = w;
    const wl = readWatchlistMints();
    if (wl.length) payload.watchlist = wl;

    const ac = new AbortController();
    state.abortCtrl = ac;
    setBusy(true);

    try {
      const res = await fetch("/api/agent/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: ac.signal,
      });

      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const j = await res.json();
          if (j && j.message) msg = j.message;
        } catch (_) {}
        handleEvent({ type: "error", message: msg });
        return;
      }

      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() || "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              handleEvent(JSON.parse(trimmed));
            } catch (_) {}
          }
        }
        buf += decoder.decode();
        if (buf.trim()) {
          try {
            handleEvent(JSON.parse(buf.trim()));
          } catch (_) {}
        }
      } else {
        const raw = await res.text();
        for (const line of raw.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            handleEvent(JSON.parse(trimmed));
          } catch (_) {}
        }
      }

      // Commit turn to conversation history only after response finished.
      state.messages = nextMessages;
      if (assistantText) {
        state.messages = state.messages.concat([{ role: "assistant", content: assistantText.slice(0, 2000) }]).slice(-10);
      }
    } catch (e) {
      if (e && e.name === "AbortError") {
        handleEvent({ type: "error", message: "Stopped." });
      } else {
        handleEvent({ type: "error", message: e && e.message ? e.message : String(e) });
      }
    } finally {
      state.abortCtrl = null;
      setBusy(false);
      if (!gotMessage && !errWrap.childNodes.length) bodyEl.replaceChildren();
    }
  }

  composer.addEventListener("submit", (e) => {
    e.preventDefault();
    if (state.busy && state.abortCtrl) {
      state.abortCtrl.abort();
      return;
    }
    sendPrompt(input.value);
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!state.busy) sendPrompt(input.value);
    }
  });
})();
