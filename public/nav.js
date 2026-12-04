/* ApeGuard site navigation: mobile dropdown menu, IntersectionObserver active-section highlight,
 * Wallet segmented tabs (Holdings | Watchlist), and collapsed About anchor handling. CSP-safe. */
(() => {
  const WALLET_TAB_KEY = "ag-wallet-tab";
  const WATCHLIST_KEY = "ag-watchlist";
  const SUB_ANCHOR_TO_NAV = { watchlist: "wallet" };
  const DETAILS_ANCHORS = new Set(["how", "blink", "data"]);

  const nav = document.getElementById("nav");
  const linksWrap = document.getElementById("navLinks");
  const menuBtn = document.getElementById("navMenuBtn");

  const reducedMotion = () =>
    Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  function scrollToEl(el) {
    if (!el || typeof el.scrollIntoView !== "function") return;
    el.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
  }

  /* ---------- mobile collapsible menu ---------- */
  function setOpen(open) {
    if (!nav) return;
    nav.classList.toggle("open", open);
    if (menuBtn) menuBtn.setAttribute("aria-expanded", open ? "true" : "false");
  }

  if (nav && menuBtn) {
    menuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      setOpen(!nav.classList.contains("open"));
    });
    document.addEventListener("click", (e) => {
      if (nav.classList.contains("open") && !nav.contains(e.target)) setOpen(false);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && nav.classList.contains("open")) {
        setOpen(false);
        menuBtn.focus();
      }
    });
    if (window.matchMedia) {
      const mq = window.matchMedia("(min-width: 721px)");
      const onChange = (ev) => {
        if (ev.matches) setOpen(false);
      };
      if (mq.addEventListener) mq.addEventListener("change", onChange);
      else if (mq.addListener) mq.addListener(onChange);
    }
  }

  /* ---------- Wallet segmented control (Holdings | Watchlist) ---------- */
  const walletTabs = Array.from(document.querySelectorAll("[data-wallet-tab]"));
  const holdingsPanel = document.getElementById("walletHoldings");
  const watchlistPanel = document.getElementById("watchlist");
  const countBadge = document.getElementById("watchlistTabCount");

  function readSavedWalletTab() {
    try {
      const v = localStorage.getItem(WALLET_TAB_KEY);
      return v === "watchlist" ? "watchlist" : "holdings";
    } catch (_) {
      return "holdings";
    }
  }

  function saveWalletTab(tab) {
    try {
      localStorage.setItem(WALLET_TAB_KEY, tab);
    } catch (_) {}
  }

  function setWalletTab(tab, persist) {
    if (!walletTabs.length || !holdingsPanel || !watchlistPanel) return;
    const next = tab === "watchlist" ? "watchlist" : "holdings";
    for (const btn of walletTabs) {
      const on = btn.getAttribute("data-wallet-tab") === next;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    }
    holdingsPanel.hidden = next !== "holdings";
    watchlistPanel.hidden = next !== "watchlist";
    if (persist) saveWalletTab(next);
  }

  function syncWatchlistCount() {
    if (!countBadge) return;
    let count = 0;
    try {
      const raw = localStorage.getItem(WATCHLIST_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) count = parsed.length;
    } catch (_) {
      count = 0;
    }
    countBadge.hidden = count <= 0;
    countBadge.textContent = count > 0 ? String(count) : "";
  }

  if (walletTabs.length) {
    for (let i = 0; i < walletTabs.length; i++) {
      const btn = walletTabs[i];
      btn.addEventListener("click", () => {
        setWalletTab(btn.getAttribute("data-wallet-tab"), true);
      });
      btn.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
        e.preventDefault();
        const dir = e.key === "ArrowRight" ? 1 : -1;
        const target = walletTabs[(i + dir + walletTabs.length) % walletTabs.length];
        setWalletTab(target.getAttribute("data-wallet-tab"), true);
        target.focus();
      });
    }

    const scanForm = document.getElementById("scanForm");
    if (scanForm) {
      scanForm.addEventListener("submit", () => setWalletTab("holdings", true));
    }
    window.addEventListener("apeguard:scan", () => setWalletTab("holdings", true));
    window.addEventListener("apeguard:watchlist-changed", syncWatchlistCount);
    window.addEventListener("storage", (e) => {
      if (!e || !e.key || e.key === WATCHLIST_KEY) syncWatchlistCount();
    });
    syncWatchlistCount();
  }

  /* ---------- About <details> & sub-anchor handling ---------- */
  function activateHashTarget(rawId, shouldScroll) {
    const id = String(rawId || "").replace(/^#/, "");
    if (!id) return false;
    if (id === "watchlist") {
      setWalletTab("watchlist", true);
      if (shouldScroll) {
        const walletSec = document.getElementById("wallet");
        if (walletSec) scrollToEl(walletSec);
      }
      return true;
    }
    if (DETAILS_ANCHORS.has(id)) {
      const details = document.getElementById(id);
      if (details && String(details.tagName || "").toUpperCase() === "DETAILS") {
        details.open = true;
        if (shouldScroll) scrollToEl(details);
        return true;
      }
    }
    return false;
  }

  document.addEventListener("click", (e) => {
    const link = e.target && typeof e.target.closest === "function" ? e.target.closest('a[href^="#"]') : null;
    if (!link) return;
    const id = (link.getAttribute("href") || "").slice(1);
    if (id === "watchlist" || DETAILS_ANCHORS.has(id)) {
      activateHashTarget(id, true);
    }
  });

  /* ---------- active-section highlight ---------- */
  const linkById = new Map();
  const sections = [];
  if (linksWrap) {
    const links = Array.from(linksWrap.querySelectorAll('a[href^="#"]'));
    for (const a of links) {
      const id = a.getAttribute("href").slice(1);
      const sec = document.getElementById(id);
      if (!sec) continue;
      linkById.set(id, a);
      sections.push(sec);
    }
    // Sort in document order so highlight follows page order even if nav markup changes.
    sections.sort((a, b) => {
      if (a === b) return 0;
      if (typeof a.compareDocumentPosition === "function") {
        return a.compareDocumentPosition(b) & 4 ? -1 : 1; // 4 === Node.DOCUMENT_POSITION_FOLLOWING
      }
      return 0;
    });

    let currentId = "";
    function setActive(rawId) {
      const id = SUB_ANCHOR_TO_NAV[rawId] || rawId;
      if (!id || id === currentId || !linkById.has(id)) return;
      currentId = id;
      for (const [key, a] of linkById) {
        const on = key === id;
        a.classList.toggle("active", on);
        if (on) a.setAttribute("aria-current", "location");
        else a.removeAttribute("aria-current");
      }
      const activeEl = linkById.get(id);
      if (activeEl && nav && !nav.classList.contains("open") && linksWrap.scrollWidth > linksWrap.clientWidth) {
        const left = activeEl.offsetLeft - (linksWrap.clientWidth - activeEl.offsetWidth) / 2;
        if (typeof linksWrap.scrollTo === "function") {
          linksWrap.scrollTo({ left: Math.max(0, left), behavior: reducedMotion() ? "auto" : "smooth" });
        }
      }
    }

    for (const a of links) {
      a.addEventListener("click", () => {
        setActive(a.getAttribute("href").slice(1));
        setOpen(false);
      });
    }

    window.addEventListener("hashchange", () => {
      const id = location.hash.replace(/^#/, "");
      activateHashTarget(id, true);
      const mapped = SUB_ANCHOR_TO_NAV[id] || id;
      if (linkById.has(mapped)) setActive(mapped);
    });

    // Initial state on load: #watchlist hash overrides saved tab; #how/#blink/#data opens its <details>.
    const initial = location.hash.replace(/^#/, "");
    if (initial === "watchlist") {
      activateHashTarget("watchlist", true);
    } else {
      setWalletTab(readSavedWalletTab(), false);
      if (initial) activateHashTarget(initial, true);
    }

    if (sections.length) {
      const mappedInitial = SUB_ANCHOR_TO_NAV[initial] || initial;
      setActive(linkById.has(mappedInitial) ? mappedInitial : sections[0].id);

      if ("IntersectionObserver" in window) {
        const visible = new Set();
        const io = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (entry.isIntersecting) visible.add(entry.target.id);
              else visible.delete(entry.target.id);
            }
            if (visible.size) {
              const first = sections.find((s) => visible.has(s.id));
              if (first) setActive(first.id);
            } else {
              const cut = window.innerHeight * 0.35;
              let best = sections[0].id;
              for (const s of sections) {
                if (s.getBoundingClientRect().top <= cut) best = s.id;
              }
              setActive(best);
            }
          },
          { rootMargin: "-20% 0px -55% 0px", threshold: [0, 0.1, 0.25] },
        );
        for (const s of sections) io.observe(s);
      }
    }
  } else {
    // Fallback if navLinks is absent: still initialize wallet tabs and hash targets.
    const initial = location.hash.replace(/^#/, "");
    if (initial === "watchlist") activateHashTarget("watchlist", true);
    else {
      setWalletTab(readSavedWalletTab(), false);
      if (initial) activateHashTarget(initial, true);
    }
  }
})();
