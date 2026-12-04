/* ApeGuard discover UI (feature module). Strict CSP: no inline styles/handlers, textContent only. */
(() => {
  const root = document.getElementById("discoverRoot");
  if (!root) return;

  const WATCHLIST_KEY = "ag-watchlist";
  const WATCHLIST_MAX = 25;
  const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

  const el =
    (window.ApeGuard && window.ApeGuard.el) ||
    ((tag, cls, text) => {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text !== undefined) e.textContent = text;
      return e;
    });

  const state = {
    kind: "trending",
    loadedOnce: false,
    loading: false,
    reqId: 0,
    byKind: { trending: null, new: null },
  };

  /* ---------- watchlist localStorage helpers ---------- */
  function readWatchlist() {
    try {
      const raw = localStorage.getItem(WATCHLIST_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (item) => item && typeof item === "object" && typeof item.mint === "string" && item.mint.length > 0,
      );
    } catch (_) {
      return [];
    }
  }

  function watchedSet() {
    return new Set(readWatchlist().map((item) => item.mint));
  }

  function addToWatchlist(mint, symbol) {
    const existing = readWatchlist();
    const seen = new Set();
    const deduped = [];
    for (const item of existing) {
      if (seen.has(item.mint)) continue;
      seen.add(item.mint);
      deduped.push(item);
      if (deduped.length >= WATCHLIST_MAX) break;
    }
    if (seen.has(mint)) return { status: "exists", items: deduped };
    if (deduped.length >= WATCHLIST_MAX) return { status: "full", items: deduped };

    const next = [...deduped, { mint, symbol: symbol || "" }];
    try {
      localStorage.setItem(WATCHLIST_KEY, JSON.stringify(next));
    } catch (_) {
      return { status: "error", items: deduped };
    }
    try {
      window.dispatchEvent(new CustomEvent("apeguard:watchlist-changed", { detail: next }));
    } catch (_) {}
    return { status: "added", items: next };
  }

  /* ---------- shell ---------- */
  const bar = el("div", "disc-bar");
  const tabs = el("div", "disc-tabs");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Pool feeds");

  const tabTrending = el("button", "disc-tab active", "Trending");
  tabTrending.type = "button";
  tabTrending.setAttribute("role", "tab");
  tabTrending.setAttribute("aria-selected", "true");
  tabTrending.dataset.kind = "trending";

  const tabNew = el("button", "disc-tab", "New pools");
  tabNew.type = "button";
  tabNew.setAttribute("role", "tab");
  tabNew.setAttribute("aria-selected", "false");
  tabNew.dataset.kind = "new";

  tabs.append(tabTrending, tabNew);

  const controls = el("div", "disc-controls");
  const metaText = el("span", "small muted disc-meta", "");
  const refreshBtn = el("button", "btn ghost disc-refresh", "Refresh");
  refreshBtn.type = "button";
  controls.append(metaText, refreshBtn);

  bar.append(tabs, controls);

  const statusEl = el("div", "disc-status", "");
  statusEl.setAttribute("role", "status");
  statusEl.hidden = true;

  const listWrap = el("div", "disc-list");
  const placeholder = el("div", "card disc-empty");
  placeholder.append(
    el("p", "muted", "Scroll here or select a tab to load live Solana pools with automatic top-5 policy screening."),
  );
  listWrap.append(placeholder);

  const sourcesDetails = el("details", "card disc-sources");
  sourcesDetails.hidden = true;
  const sourcesSummary = el("summary", "small", "Evidence sources");
  const sourcesList = el("ul", "sources small");
  sourcesDetails.append(sourcesSummary, sourcesList);

  const attr = el("p", "attr small muted disc-attr");
  attr.append(document.createTextNode("Data: "));
  const cgLink = el("a", "", "CoinGecko");
  cgLink.href = "https://www.coingecko.com/en/api";
  cgLink.target = "_blank";
  cgLink.rel = "noopener";
  const gtLink = el("a", "", "GeckoTerminal");
  gtLink.href = "https://www.geckoterminal.com";
  gtLink.target = "_blank";
  gtLink.rel = "noopener";
  attr.append(cgLink, document.createTextNode(" / "), gtLink, document.createTextNode(" onchain"));

  root.replaceChildren(bar, statusEl, listWrap, sourcesDetails, attr);

  /* ---------- helpers ---------- */
  function setStatus(msg, mode) {
    statusEl.hidden = !msg;
    statusEl.textContent = msg || "";
    statusEl.className = "disc-status" + (mode ? " " + mode : "");
  }

  function updateTabUi() {
    const isTrending = state.kind === "trending";
    tabTrending.className = "disc-tab" + (isTrending ? " active" : "");
    tabTrending.setAttribute("aria-selected", isTrending ? "true" : "false");
    tabNew.className = "disc-tab" + (!isTrending ? " active" : "");
    tabNew.setAttribute("aria-selected", !isTrending ? "true" : "false");
  }

  function shortMint(mint) {
    return mint && mint.length > 12 ? mint.slice(0, 4) + "…" + mint.slice(-4) : mint || "unknown";
  }

  function formatTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function syncWatchButtons() {
    const watched = watchedSet();
    root.querySelectorAll("button.disc-watch[data-mint]").forEach((btn) => {
      const m = btn.dataset.mint;
      const active = Boolean(m && watched.has(m));
      btn.textContent = active ? "Watching" : "Watch";
      btn.setAttribute("aria-pressed", active ? "true" : "false");
      btn.classList.toggle("watched", active);
    });
  }

  function metricCell(label, display, fact, extraCls) {
    const cell = el("div", "disc-metric");
    cell.append(el("span", "disc-mlabel", label));
    const val = el("span", "disc-mval" + (extraCls ? " " + extraCls : ""), display || "—");
    if (fact) {
      val.title = `[${fact.id}] ${fact.label}: ${fact.display}` + (fact.path ? ` (${fact.path})` : "");
    }
    cell.append(val);
    return cell;
  }

  function renderPoolCard(pool, factById, watched) {
    const verdict = pool.screen && pool.screen.verdict ? pool.screen.verdict : null;
    const verdictCls = verdict ? verdict.toLowerCase() : "none";

    const card = el("article", "card disc-card" + (verdict ? " verdict-" + verdictCls : ""));

    // Header: symbol + name + dex + verdict pill
    const head = el("div", "disc-head");
    const titleWrap = el("div", "disc-title");

    const nameLine = el("div", "disc-nameline");
    const symText = (pool.baseToken && pool.baseToken.symbol) || pool.poolName || "Token";
    nameLine.append(el("span", "disc-sym", symText));
    if (pool.baseToken && pool.baseToken.name && pool.baseToken.name !== symText) {
      nameLine.append(el("span", "disc-name muted", pool.baseToken.name));
    }

    const subLine = el("div", "disc-sub");
    if (pool.dex) subLine.append(el("span", "disc-dex", pool.dex));
    if (pool.baseToken && pool.baseToken.mint) {
      const mEl = el("span", "mono muted disc-mint", shortMint(pool.baseToken.mint));
      mEl.title = pool.baseToken.mint;
      subLine.append(mEl);
    } else {
      subLine.append(el("span", "small muted", pool.poolName));
    }
    titleWrap.append(nameLine, subLine);

    const pill = el("span", "tagpill disc-verdict " + verdictCls, verdict || "—");
    if (verdict) pill.title = "Policy verdict: " + verdict;
    else if (pool.trusted) pill.title = "Trusted or quote asset (auto-screen skipped)";
    else if (pool.screen && pool.screen.error) pill.title = "Auto-screen unavailable";
    else pill.title = "Not auto-screened";

    head.append(titleWrap, pill);
    card.append(head);

    // Metrics grid — every value comes from the per-response Ledger fact display
    const fids = pool.factIds || {};
    const priceFact = fids.priceUsd ? factById[fids.priceUsd] : null;
    const liqFact = fids.liquidityUsd ? factById[fids.liquidityUsd] : null;
    const volFact = fids.volume24hUsd ? factById[fids.volume24hUsd] : null;
    const chgFact = fids.priceChange24hPct ? factById[fids.priceChange24hPct] : null;
    const ageFact = fids.poolAgeHours ? factById[fids.poolAgeHours] : null;
    const buysFact = fids.buys24h ? factById[fids.buys24h] : null;
    const sellsFact = fids.sells24h ? factById[fids.sells24h] : null;

    let chgDisplay = "—";
    let chgCls = "flat";
    if (chgFact && pool.priceChange24hPct !== null && pool.priceChange24hPct !== undefined) {
      chgDisplay = pool.priceChange24hPct > 0 && !chgFact.display.startsWith("+") ? "+" + chgFact.display : chgFact.display;
      chgCls = pool.priceChange24hPct > 0 ? "pos" : pool.priceChange24hPct < 0 ? "neg" : "flat";
    }

    const txnsCell = el("div", "disc-metric");
    txnsCell.append(el("span", "disc-mlabel", "24h Txns"));
    const txnsVal = el("span", "disc-mval");
    if (buysFact || sellsFact) {
      const bText = buysFact ? buysFact.display + "B" : "—";
      const sText = sellsFact ? sellsFact.display + "S" : "—";
      txnsVal.textContent = bText + " / " + sText;
      const parts = [];
      if (buysFact) parts.push(`[${buysFact.id}] ${buysFact.display} buys`);
      if (sellsFact) parts.push(`[${sellsFact.id}] ${sellsFact.display} sells`);
      txnsVal.title = parts.join(" · ");
    } else {
      txnsVal.textContent = "—";
    }
    txnsCell.append(txnsVal);

    const metrics = el("div", "disc-metrics");
    metrics.append(
      metricCell("Price", priceFact ? priceFact.display : "—", priceFact, ""),
      metricCell("Liquidity", liqFact ? liqFact.display : "—", liqFact, ""),
      metricCell("24h Vol", volFact ? volFact.display : "—", volFact, ""),
      metricCell("24h Change", chgDisplay, chgFact, chgCls),
      metricCell("Age", ageFact ? ageFact.display : "—", ageFact, ""),
      txnsCell,
    );
    card.append(metrics);

    // Screening reason(s)
    const reasonWrap = el("div", "disc-reason");
    if (pool.screen && pool.screen.reasons && pool.screen.reasons.length) {
      const top = pool.screen.reasons[0];
      const line = el("p", "small disc-reason-line");
      line.append(document.createTextNode(top.text));
      if (top.factIds && top.factIds.length) {
        const chipsWrap = el("span", "disc-chips");
        for (const fid of top.factIds) {
          const f = factById[fid];
          const chip = el("span", "chip", fid);
          if (f) chip.title = `${f.label}: ${f.display}`;
          chipsWrap.append(chip);
        }
        line.append(document.createTextNode(" "), chipsWrap);
      }
      reasonWrap.append(line);
      if (pool.screen.reasons.length > 1) {
        const second = pool.screen.reasons[1];
        const sLine = el("p", "small muted disc-reason-sub", second.text);
        reasonWrap.append(sLine);
      }
    } else if (pool.screen && pool.screen.error) {
      reasonWrap.append(el("p", "small muted disc-reason-line", "Auto-screen: " + pool.screen.error));
    } else if (pool.trusted) {
      reasonWrap.append(el("p", "small muted disc-reason-line", "Trusted / quote asset — auto-screen skipped."));
    } else {
      reasonWrap.append(el("p", "small muted disc-reason-line", "Not auto-screened — run Full check for a policy verdict."));
    }
    card.append(reasonWrap);

    // Action buttons
    const actions = el("div", "disc-actions");
    const mint = pool.baseToken && pool.baseToken.mint;
    const validMint = Boolean(mint && BASE58_RE.test(mint));

    const checkBtn = el("button", "btn disc-act", "Full check");
    checkBtn.type = "button";
    checkBtn.disabled = !validMint;
    if (validMint) {
      checkBtn.addEventListener("click", () => {
        if (window.ApeGuard && typeof window.ApeGuard.check === "function") {
          window.ApeGuard.check(mint);
        }
      });
    }

    const isInList = Boolean(validMint && watched.has(mint));
    const watchBtn = el("button", "btn ghost disc-act disc-watch" + (isInList ? " watched" : ""), isInList ? "Watching" : "Watch");
    watchBtn.type = "button";
    watchBtn.disabled = !validMint;
    watchBtn.setAttribute("aria-pressed", isInList ? "true" : "false");
    if (validMint) {
      watchBtn.dataset.mint = mint;
      watchBtn.addEventListener("click", () => {
        const res = addToWatchlist(mint, (pool.baseToken && pool.baseToken.symbol) || "");
        if (res.status === "full") {
          setStatus(`Watchlist is full (max ${WATCHLIST_MAX} tokens). Remove one before adding another.`, "err");
        } else if (res.status === "error") {
          setStatus("Could not save to localStorage.", "err");
        } else {
          syncWatchButtons();
        }
      });
    }

    actions.append(checkBtn, watchBtn);
    card.append(actions);

    return card;
  }

  function renderData(data) {
    const pools = Array.isArray(data.pools) ? data.pools : [];
    const factById = Object.fromEntries((data.facts || []).map((f) => [f.id, f]));
    const watched = watchedSet();
    const screenedCount = pools.filter((p) => p.screen && p.screen.verdict).length;
    const kindLabel = data.kind === "new" ? "new pools" : "trending pools";
    const timeStr = formatTime(data.generatedAt);
    metaText.textContent = `${pools.length} ${kindLabel} · ${screenedCount} screened${timeStr ? " · " + timeStr : ""}`;

    listWrap.replaceChildren();
    if (!pools.length) {
      const empty = el("div", "card disc-empty");
      empty.append(el("p", "muted", "No Solana pools returned right now."));
      listWrap.append(empty);
    } else {
      const grid = el("div", "disc-grid");
      for (const pool of pools) grid.append(renderPoolCard(pool, factById, watched));
      listWrap.append(grid);
    }

    const sources = Array.isArray(data.sources) ? data.sources : [];
    sourcesDetails.hidden = !sources.length;
    sourcesList.replaceChildren();
    for (const s of sources) {
      const li = el("li");
      li.append(el("b", "", s.id + " "));
      li.append(document.createTextNode(`(${s.kind}) ${s.label}: `));
      if (typeof s.url === "string" && /^https?:/.test(s.url)) {
        const a = el("a", "", s.url);
        a.href = s.url;
        a.target = "_blank";
        a.rel = "noopener";
        li.append(a);
      } else {
        li.append(document.createTextNode(String(s.url || "")));
      }
      sourcesList.append(li);
    }
  }

  /* ---------- loading ---------- */
  let observer = null;
  function stopObserving() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  async function load(kind, force) {
    state.kind = kind;
    state.loadedOnce = true;
    stopObserving();
    updateTabUi();

    if (!force && state.byKind[kind]) {
      setStatus("", "");
      renderData(state.byKind[kind]);
      return;
    }

    const reqId = ++state.reqId;
    state.loading = true;
    refreshBtn.disabled = true;
    setStatus(
      `Loading ${kind === "new" ? "new" : "trending"} Solana pools and running policy checks on top 5 tokens…`,
      "loading",
    );

    try {
      const r = await fetch(`/api/discover?kind=${encodeURIComponent(kind)}&screen=1`);
      const j = await r.json().catch(() => ({}));
      if (reqId !== state.reqId) return;
      if (!r.ok) throw new Error(j.message || `HTTP ${r.status}`);
      state.byKind[kind] = j;
      setStatus("", "");
      renderData(j);
    } catch (e) {
      if (reqId !== state.reqId) return;
      setStatus(String((e && e.message) || e || "Failed to load pools"), "err");
    } finally {
      if (reqId === state.reqId) {
        state.loading = false;
        refreshBtn.disabled = false;
      }
    }
  }

  /* ---------- events ---------- */
  tabTrending.addEventListener("click", () => load("trending", false));
  tabNew.addEventListener("click", () => load("new", false));
  refreshBtn.addEventListener("click", () => load(state.kind, true));

  window.addEventListener("apeguard:watchlist-changed", syncWatchButtons);
  window.addEventListener("storage", (e) => {
    if (!e || !e.key || e.key === WATCHLIST_KEY) syncWatchButtons();
  });

  /* ---------- lazy load via IntersectionObserver ---------- */
  if ("IntersectionObserver" in window) {
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && !state.loadedOnce) {
          load(state.kind, false);
        }
      },
      { rootMargin: "120px 0px", threshold: 0.01 },
    );
    observer.observe(root);
  }
})();
