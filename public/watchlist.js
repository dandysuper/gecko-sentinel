/* ApeGuard watchlist UI + pure core (UMD-style so Vitest/Node can import core logic, while browser loads as a plain script).
 * Strict CSP: no inline styles, no innerHTML, no eval. Every displayed verdict/reason/fact id comes from /api/analyze. */
(function (factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else if (typeof window !== "undefined" && typeof document !== "undefined") {
    var boot = function () {
      api.mountWatchlist({
        window: window,
        document: document,
        localStorage: window.localStorage,
        fetch: window.fetch ? window.fetch.bind(window) : null,
        Notification: typeof Notification !== "undefined" ? Notification : null,
        ApeGuard: window.ApeGuard || null,
      });
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", boot, { once: true });
    } else {
      boot();
    }
  }
})(function () {
  "use strict";

  var STORAGE_KEY = "ag-watchlist";
  var AUTO_KEY = "ag-watch-auto";
  var MAX_ITEMS = 25;
  var AUTO_INTERVAL_MS = 10 * 60 * 1000;
  var DEFAULT_RECHECK_DELAY_MS = 350;
  var TOAST_DURATION_MS = 10000;

  var BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  var BASE58_ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  var FACT_ID_RE = /^F\d+$/;
  var VALID_VERDICTS = { PASS: true, WARN: true, BLOCK: true };
  var RULE_PRIORITY = { block: 0, missing: 1, warn: 2, pending: 3, info: 4, pass: 5 };

  var EXAMPLE_TOKENS = [
    { mint: "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump", symbol: "Fartcoin" },
    { mint: "MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5", symbol: "MEW" },
  ];

  /* -------------------- pure validation & helpers -------------------- */

  /** Validate Solana base58 mint address (syntax + exact 32-byte decoded length). */
  function isBase58Mint(value) {
    if (typeof value !== "string") return false;
    var s = value.trim();
    if (!BASE58_RE.test(s)) return false;
    var bytes = [0];
    for (var i = 0; i < s.length; i++) {
      var carry = BASE58_ALPHA.indexOf(s.charAt(i));
      if (carry < 0) return false;
      for (var j = 0; j < bytes.length; j++) {
        carry += bytes[j] * 58;
        bytes[j] = carry & 0xff;
        carry >>= 8;
      }
      while (carry > 0) {
        bytes.push(carry & 0xff);
        carry >>= 8;
      }
    }
    var zeros = 0;
    while (zeros < s.length && s.charAt(zeros) === "1") zeros++;
    var nonZeroLen = bytes.length === 1 && bytes[0] === 0 ? 0 : bytes.length;
    return zeros + nonZeroLen === 32;
  }

  function shortMint(mint) {
    if (typeof mint !== "string" || mint.length <= 10) return String(mint || "");
    return mint.slice(0, 4) + "…" + mint.slice(-4);
  }

  function cleanText(value, maxLen) {
    if (typeof value !== "string") return null;
    var t = value.trim();
    if (!t) return null;
    return t.length > maxLen ? t.slice(0, maxLen) : t;
  }

  function normalizeVerdict(value) {
    if (typeof value !== "string") return null;
    var up = value.trim().toUpperCase();
    return VALID_VERDICTS[up] ? up : null;
  }

  function normalizeIso(value, fallbackIso) {
    if (typeof value === "string" && value.trim()) {
      var ms = Date.parse(value);
      if (Number.isFinite(ms)) return new Date(ms).toISOString();
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return new Date(value).toISOString();
    }
    return fallbackIso;
  }

  function normalizeFactIds(raw) {
    if (!Array.isArray(raw)) return [];
    var seen = {};
    var out = [];
    for (var i = 0; i < raw.length && out.length < 12; i++) {
      var id = typeof raw[i] === "string" ? raw[i].trim() : "";
      if (FACT_ID_RE.test(id) && !seen[id]) {
        seen[id] = true;
        out.push(id);
      }
    }
    return out;
  }

  function normalizeLast(raw, fallbackIso) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    var verdict = normalizeVerdict(raw.verdict);
    if (!verdict) return null;
    return {
      verdict: verdict,
      checkedAt: normalizeIso(raw.checkedAt, fallbackIso),
      topReason: cleanText(raw.topReason, 280),
      factIds: normalizeFactIds(raw.factIds),
    };
  }

  function normalizePrev(raw, fallbackIso) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    var verdict = normalizeVerdict(raw.verdict);
    if (!verdict) return null;
    return {
      verdict: verdict,
      checkedAt: normalizeIso(raw.checkedAt, fallbackIso),
    };
  }

  function normalizeItem(raw, nowIso) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    var mint = typeof raw.mint === "string" ? raw.mint.trim() : "";
    if (!isBase58Mint(mint)) return null;
    var addedAt = normalizeIso(raw.addedAt, nowIso);
    var last = normalizeLast(raw.last, addedAt);
    var prev = last ? normalizePrev(raw.prev, addedAt) : null;
    return {
      mint: mint,
      symbol: cleanText(raw.symbol, 32),
      name: cleanText(raw.name, 80),
      addedAt: addedAt,
      last: last,
      prev: prev,
    };
  }

  /** Merge two normalized entries for the same mint, preserving richer data and newest check. */
  function mergeItems(existing, incoming) {
    var existingAddedMs = Date.parse(existing.addedAt);
    var incomingAddedMs = Date.parse(incoming.addedAt);
    var addedAt =
      Number.isFinite(existingAddedMs) && Number.isFinite(incomingAddedMs)
        ? existingAddedMs <= incomingAddedMs
          ? existing.addedAt
          : incoming.addedAt
        : existing.addedAt || incoming.addedAt;

    var last = existing.last;
    var prev = existing.prev;
    if (!existing.last && incoming.last) {
      last = incoming.last;
      prev = incoming.prev;
    } else if (existing.last && incoming.last) {
      var exMs = Date.parse(existing.last.checkedAt);
      var inMs = Date.parse(incoming.last.checkedAt);
      if (Number.isFinite(inMs) && (!Number.isFinite(exMs) || inMs > exMs)) {
        last = incoming.last;
        prev = incoming.prev || { verdict: existing.last.verdict, checkedAt: existing.last.checkedAt };
      } else if (!prev && incoming.prev) {
        prev = incoming.prev;
      }
    }

    return {
      mint: existing.mint,
      symbol: existing.symbol || incoming.symbol || null,
      name: existing.name || incoming.name || null,
      addedAt: addedAt,
      last: last,
      prev: prev,
    };
  }

  /** Validate, repair, deduplicate, and cap a raw watchlist payload (JSON string or array). */
  function repairWatchlist(rawInput, nowIso) {
    var ts = normalizeIso(nowIso, new Date().toISOString());
    var parsed = rawInput;
    var wasRepaired = false;

    if (typeof rawInput === "string") {
      if (!rawInput.trim()) return { items: [], repaired: rawInput !== "" && rawInput !== "[]" };
      try {
        parsed = JSON.parse(rawInput);
      } catch (_) {
        return { items: [], repaired: true };
      }
    }

    if (!Array.isArray(parsed)) {
      return { items: [], repaired: rawInput !== null && rawInput !== undefined };
    }

    var byMint = {};
    var order = [];
    for (var i = 0; i < parsed.length; i++) {
      var item = normalizeItem(parsed[i], ts);
      if (!item) {
        wasRepaired = true;
        continue;
      }
      if (byMint[item.mint]) {
        byMint[item.mint] = mergeItems(byMint[item.mint], item);
        wasRepaired = true;
      } else {
        byMint[item.mint] = item;
        order.push(item.mint);
      }
    }

    if (order.length > MAX_ITEMS) {
      order = order.slice(0, MAX_ITEMS);
      wasRepaired = true;
    }

    var items = [];
    for (var k = 0; k < order.length; k++) {
      items.push(byMint[order[k]]);
    }

    if (!wasRepaired) {
      var canonical = JSON.stringify(items);
      var original = typeof rawInput === "string" ? rawInput : JSON.stringify(parsed);
      if (canonical !== original) wasRepaired = true;
    }

    return { items: items, repaired: wasRepaired };
  }

  function loadWatchlist(storage, nowIso) {
    if (!storage) return [];
    var raw = null;
    try {
      raw = storage.getItem(STORAGE_KEY);
    } catch (_) {
      return [];
    }
    if (raw === null || raw === undefined) return [];
    var res = repairWatchlist(raw, nowIso);
    if (res.repaired) {
      try {
        storage.setItem(STORAGE_KEY, JSON.stringify(res.items));
      } catch (_) {}
    }
    return res.items;
  }

  function saveWatchlist(storage, items, nowIso) {
    var res = repairWatchlist(Array.isArray(items) ? items : [], nowIso);
    if (storage) {
      try {
        storage.setItem(STORAGE_KEY, JSON.stringify(res.items));
      } catch (_) {}
    }
    return res.items;
  }

  function loadAutoRecheck(storage) {
    if (!storage) return false;
    try {
      return storage.getItem(AUTO_KEY) === "1";
    } catch (_) {
      return false;
    }
  }

  function saveAutoRecheck(storage, enabled) {
    if (!storage) return;
    try {
      storage.setItem(AUTO_KEY, enabled ? "1" : "0");
    } catch (_) {}
  }

  function findItem(items, mint) {
    if (!Array.isArray(items) || typeof mint !== "string") return null;
    for (var i = 0; i < items.length; i++) {
      if (items[i].mint === mint) return items[i];
    }
    return null;
  }

  function hasMint(items, mint) {
    return findItem(items, mint) !== null;
  }

  /** Extract only fields returned by /api/analyze (verdict, top reason, factIds, symbol, name). */
  function extractSummary(analysis) {
    if (!analysis || typeof analysis !== "object") return null;
    var verdict = normalizeVerdict(analysis.verdict);
    if (!verdict) return null;

    var topReason = null;
    var factIds = [];

    if (Array.isArray(analysis.rules) && analysis.rules.length > 0) {
      var concerning = [];
      var passed = [];
      for (var i = 0; i < analysis.rules.length; i++) {
        var r = analysis.rules[i];
        if (!r || typeof r !== "object") continue;
        if (r.status === "block" || r.status === "missing" || r.status === "warn") {
          concerning.push(r);
        } else if (r.status === "pass") {
          passed.push(r);
        }
      }
      if (concerning.length > 0) {
        concerning.sort(function (a, b) {
          var pa = RULE_PRIORITY[a.status] !== undefined ? RULE_PRIORITY[a.status] : 9;
          var pb = RULE_PRIORITY[b.status] !== undefined ? RULE_PRIORITY[b.status] : 9;
          return pa - pb;
        });
        topReason = cleanText(concerning[0].text, 280);
        factIds = normalizeFactIds(concerning[0].factIds);
      } else if (analysis.trusted && cleanText(analysis.trustedNote, 280)) {
        topReason = cleanText(analysis.trustedNote, 280);
        var tIds = [];
        for (var t = 0; t < passed.length; t++) {
          if (Array.isArray(passed[t].factIds)) tIds = tIds.concat(passed[t].factIds);
        }
        factIds = normalizeFactIds(tIds).slice(0, 4);
      } else if (passed.length > 0) {
        topReason = "All checked policy rules passed.";
        var pIds = [];
        for (var p = 0; p < passed.length; p++) {
          if (Array.isArray(passed[p].factIds)) pIds = pIds.concat(passed[p].factIds);
        }
        factIds = normalizeFactIds(pIds).slice(0, 4);
      }
    } else if (Array.isArray(analysis.reasons) && analysis.reasons.length > 0) {
      // Wallet scan token shape: { verdict, reasons: [{ text, factIds }] }
      var first = analysis.reasons[0];
      if (first && typeof first === "object") {
        topReason = cleanText(first.text, 280);
        factIds = normalizeFactIds(first.factIds);
      }
    } else if (verdict === "PASS") {
      topReason = analysis.trusted && cleanText(analysis.trustedNote, 280)
        ? cleanText(analysis.trustedNote, 280)
        : "All checked policy rules passed.";
    }

    return {
      verdict: verdict,
      topReason: topReason,
      factIds: factIds,
      symbol: cleanText(analysis.symbol, 32),
      name: cleanText(analysis.name, 80),
    };
  }

  /** Add or merge an item into the watchlist (enforces MAX_ITEMS cap). */
  function upsertItem(items, rawInput, nowIso) {
    var ts = normalizeIso(nowIso, new Date().toISOString());
    var list = Array.isArray(items) ? items.slice() : [];
    var incoming = normalizeItem(rawInput, ts);
    if (!incoming) {
      return { items: list, item: null, added: false, updated: false, full: false, invalid: true };
    }

    for (var i = 0; i < list.length; i++) {
      if (list[i].mint === incoming.mint) {
        var merged = mergeItems(list[i], incoming);
        list[i] = merged;
        return { items: list, item: merged, added: false, updated: true, full: false, invalid: false };
      }
    }

    if (list.length >= MAX_ITEMS) {
      return { items: list, item: null, added: false, updated: false, full: true, invalid: false };
    }

    list.unshift(incoming);
    return { items: list, item: incoming, added: true, updated: false, full: false, invalid: false };
  }

  function removeItem(items, mint) {
    var list = Array.isArray(items) ? items : [];
    var out = [];
    var removed = false;
    for (var i = 0; i < list.length; i++) {
      if (list[i].mint === mint) {
        removed = true;
      } else {
        out.push(list[i]);
      }
    }
    return { items: out, removed: removed };
  }

  function getVerdictChange(item) {
    if (!item || !item.last || !item.prev) return null;
    if (item.prev.verdict && item.last.verdict && item.prev.verdict !== item.last.verdict) {
      return { from: item.prev.verdict, to: item.last.verdict };
    }
    return null;
  }

  /** Apply an /api/analyze result to a watched item and detect verdict changes. */
  function applyAnalysis(items, mint, analysis, nowIso) {
    var ts = normalizeIso(nowIso, new Date().toISOString());
    var summary = extractSummary(analysis);
    var list = Array.isArray(items) ? items.slice() : [];
    if (!summary) {
      return { items: list, item: null, change: null };
    }

    for (var i = 0; i < list.length; i++) {
      if (list[i].mint !== mint) continue;
      var cur = list[i];
      var nextPrev = cur.last
        ? { verdict: cur.last.verdict, checkedAt: cur.last.checkedAt }
        : null;
      var nextLast = {
        verdict: summary.verdict,
        checkedAt: ts,
        topReason: summary.topReason,
        factIds: summary.factIds,
      };
      var updated = {
        mint: cur.mint,
        symbol: summary.symbol || cur.symbol || null,
        name: summary.name || cur.name || null,
        addedAt: cur.addedAt,
        last: nextLast,
        prev: nextPrev,
      };
      list[i] = updated;
      return { items: list, item: updated, change: getVerdictChange(updated) };
    }

    return { items: list, item: null, change: null };
  }

  function itemLabel(item) {
    if (!item) return "";
    return item.symbol || item.name || shortMint(item.mint);
  }

  function formatChangeAlert(item, change) {
    if (!item || !change) return "";
    return "ApeGuard: " + itemLabel(item) + " " + change.from + " → " + change.to;
  }

  function formatRelativeTime(iso, nowMs) {
    var then = Date.parse(iso);
    if (!Number.isFinite(then)) return "";
    var now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
    var diffSec = Math.floor((now - then) / 1000);
    if (diffSec < 45) return "just now";
    var mins = Math.floor(diffSec / 60);
    if (mins < 60) return mins + "m ago";
    var hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + "h ago";
    var days = Math.floor(hrs / 24);
    if (days < 30) return days + "d ago";
    var months = Math.floor(days / 30);
    return months + "mo ago";
  }

  /** Parse Retry-After header (seconds or HTTP-date) into positive integer seconds, or null. */
  function parseRetryAfter(headerValue, nowMs) {
    if (headerValue === null || headerValue === undefined) return null;
    var s = String(headerValue).trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
      var n = Number(s);
      return Number.isFinite(n) && n >= 0 ? n : null;
    }
    var ms = Date.parse(s);
    if (Number.isFinite(ms)) {
      var now = typeof nowMs === "number" ? nowMs : Date.now();
      return Math.max(1, Math.ceil((ms - now) / 1000));
    }
    return null;
  }

  /* -------------------- sequential recheck runner -------------------- */

  function defaultSleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  /** Fetch /api/analyze?mint=... for one mint and return structured result. */
  async function fetchAnalysis(mint, fetchFn, nowMs) {
    if (!fetchFn) {
      return { ok: false, status: 0, retryAfterSec: null, message: "Fetch unavailable", data: null };
    }
    var url = "/api/analyze?mint=" + encodeURIComponent(mint);
    var res;
    try {
      res = await fetchFn(url);
    } catch (e) {
      return { ok: false, status: 0, retryAfterSec: null, message: String((e && e.message) || e || "Network error"), data: null };
    }
    var retryHeader = res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null;
    var retryAfterSec = parseRetryAfter(retryHeader, nowMs);
    var json = null;
    try {
      json = await res.json();
    } catch (_) {}

    if (res.status === 429) {
      var retryLabel = retryAfterSec !== null ? "Retry after " + retryAfterSec + "s." : "Please retry shortly.";
      var baseMsg = (json && json.message) || "Too many requests";
      return {
        ok: false,
        status: 429,
        retryAfterSec: retryAfterSec,
        message: "Rate limited (429): " + baseMsg + " " + retryLabel,
        data: null,
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        retryAfterSec: retryAfterSec,
        message: (json && json.message) || "HTTP " + res.status,
        data: null,
      };
    }

    return { ok: true, status: res.status, retryAfterSec: null, message: null, data: json };
  }

  /**
   * Sequentially re-check a list of mints (1 request at a time, small delay between calls).
   * Stops immediately on HTTP 429 (with retry-after message) or HTTP 503.
   */
  async function recheckAllSequential(mints, opts) {
    var o = opts || {};
    var fetchFn = o.fetch;
    var delayMs = typeof o.delayMs === "number" ? o.delayMs : DEFAULT_RECHECK_DELAY_MS;
    var sleepFn = o.sleep || defaultSleep;
    var nowFn = o.now || function () { return Date.now(); };
    var shouldContinue = o.shouldContinue || function () { return true; };
    var shouldCheck = o.shouldCheck || function () { return true; };
    var onStart = o.onStart || null;
    var onResult = o.onResult || null;

    var checked = 0;
    var changed = 0;
    var results = [];
    var stopped = null;
    var stopMessage = null;
    var retryAfterSec = null;

    for (var i = 0; i < mints.length; i++) {
      if (!shouldContinue()) {
        stopped = "cancelled";
        break;
      }
      var mint = mints[i];
      if (!shouldCheck(mint)) continue;
      if (onStart) onStart(mint, i, mints.length);
      var r = await fetchAnalysis(mint, fetchFn, nowFn());
      if (!shouldContinue()) {
        stopped = "cancelled";
        break;
      }
      if (!shouldCheck(mint)) continue;
      results.push({ mint: mint, result: r });
      if (r.status === 429) {
        stopped = "rate_limited";
        retryAfterSec = r.retryAfterSec;
        stopMessage = r.message;
        if (onResult) onResult(mint, r, i, mints.length);
        break;
      }
      if (r.status === 503) {
        stopped = "unavailable";
        stopMessage = r.message || "Service unavailable (503).";
        if (onResult) onResult(mint, r, i, mints.length);
        break;
      }
      if (r.ok) checked++;
      var resMeta = onResult ? onResult(mint, r, i, mints.length) : null;
      if (resMeta && resMeta.change) changed++;

      if (i < mints.length - 1 && delayMs > 0 && shouldContinue()) {
        await sleepFn(delayMs);
      }
    }

    return {
      checked: checked,
      changed: changed,
      stopped: stopped,
      retryAfterSec: retryAfterSec,
      message: stopMessage,
      results: results,
    };
  }

  /* -------------------- browser UI controller -------------------- */

  function mountWatchlist(env) {
    var win = env.window;
    var doc = env.document;
    var storage = env.localStorage || null;
    var fetchFn = env.fetch || null;
    var NotificationCtor = env.Notification || null;
    var bridge = env.ApeGuard || (win && win.ApeGuard) || null;
    var nowFn = env.now || function () { return Date.now(); };
    var delayMs = typeof env.recheckDelayMs === "number" ? env.recheckDelayMs : DEFAULT_RECHECK_DELAY_MS;
    var autoIntervalMs = typeof env.autoIntervalMs === "number" ? env.autoIntervalMs : AUTO_INTERVAL_MS;
    var sleepFn = env.sleep || defaultSleep;

    var el = (bridge && bridge.el) || function (tag, cls, text) {
      var node = doc.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    };

    var state = {
      items: loadWatchlist(storage, new Date(nowFn()).toISOString()),
      autoEnabled: loadAutoRecheck(storage),
      autoTimer: null,
      timeTimer: null,
      batchRunning: false,
      checkingMints: {},
      rowErrors: {},
      statusMsg: "",
      statusErr: false,
      epoch: 0,
      selfDispatching: false,
      currentAnalysis: (bridge && typeof bridge.analysis === "function" ? bridge.analysis() : null),
      scanTokensByMint: {},
      scanObserver: null,
      toastHost: null,
    };

    function nowIso() {
      return new Date(nowFn()).toISOString();
    }

    function persistAndNotify() {
      state.items = saveWatchlist(storage, state.items, nowIso());
      if (win && typeof win.dispatchEvent === "function") {
        state.selfDispatching = true;
        try {
          var ev = typeof CustomEvent === "function"
            ? new CustomEvent("apeguard:watchlist-changed", { detail: { count: state.items.length } })
            : { type: "apeguard:watchlist-changed" };
          win.dispatchEvent(ev);
        } catch (_) {
          // Ignore environments without CustomEvent constructor
        } finally {
          state.selfDispatching = false;
        }
      }
    }

    /* ---------- alerts: in-page toast + optional browser Notification ---------- */

    function ensureToastHost() {
      if (state.toastHost && state.toastHost.isConnected !== false) return state.toastHost;
      if (!doc || !doc.body) return null;
      var existing = doc.querySelector ? doc.querySelector(".wl-toasts") : null;
      if (existing) {
        state.toastHost = existing;
        return existing;
      }
      var host = el("div", "wl-toasts");
      host.setAttribute("aria-live", "polite");
      host.setAttribute("aria-atomic", "false");
      doc.body.appendChild(host);
      state.toastHost = host;
      return host;
    }

    function showToast(opts) {
      var host = ensureToastHost();
      if (!host) return null;
      var kind = opts.kind || "info";
      var toast = el("div", "wl-toast wl-toast-" + kind);
      toast.setAttribute("role", "status");

      var head = el("div", "wl-toast-head");
      head.appendChild(el("strong", "wl-toast-title", opts.title || "Watchlist"));
      var close = el("button", "wl-toast-close", "×");
      close.type = "button";
      close.setAttribute("aria-label", "Dismiss notification");
      close.addEventListener("click", function () {
        if (toast.parentNode) toast.parentNode.removeChild(toast);
      });
      head.appendChild(close);
      toast.appendChild(head);

      if (opts.body) {
        toast.appendChild(el("p", "small muted wl-toast-body", opts.body));
      }

      if (opts.mint && bridge && typeof bridge.check === "function") {
        var viewBtn = el("button", "link-btn wl-toast-action", "Run full check");
        viewBtn.type = "button";
        viewBtn.addEventListener("click", function () {
          bridge.check(opts.mint);
          if (toast.parentNode) toast.parentNode.removeChild(toast);
        });
        toast.appendChild(viewBtn);
      }

      host.appendChild(toast);
      if (typeof setTimeout === "function") {
        setTimeout(function () {
          if (toast.parentNode) toast.parentNode.removeChild(toast);
        }, opts.durationMs || TOAST_DURATION_MS);
      }
      return toast;
    }

    function notifyVerdictChange(item, change) {
      if (!item || !change) return;
      var title = formatChangeAlert(item, change);
      var body = (item.last && item.last.topReason)
        ? item.last.topReason
        : "Mint " + shortMint(item.mint) + " verdict changed from " + change.from + " to " + change.to + ".";
      var kind = change.to === "BLOCK" ? "block" : change.to === "WARN" ? "warn" : "pass";

      showToast({ title: title, body: body, kind: kind, mint: item.mint });

      if (NotificationCtor && NotificationCtor.permission === "granted") {
        try {
          new NotificationCtor(title, { body: body, icon: "/icon.png" });
        } catch (_) {}
      }
    }

    /* ---------- watchlist mutations ---------- */

    function addToWatchlist(input) {
      var res = upsertItem(state.items, input, nowIso());
      if (res.invalid) return res;
      if (res.full) {
        state.statusMsg = "Watchlist is full (max " + MAX_ITEMS + " tokens). Remove a token first.";
        state.statusErr = true;
        showToast({ title: "Watchlist full", body: state.statusMsg, kind: "warn" });
        renderAll();
        return res;
      }
      state.items = res.items;
      state.statusMsg = "";
      state.statusErr = false;
      persistAndNotify();
      renderAll();
      return res;
    }

    function removeFromWatchlist(mint) {
      var res = removeItem(state.items, mint);
      if (!res.removed) return false;
      state.items = res.items;
      delete state.rowErrors[mint];
      delete state.checkingMints[mint];
      persistAndNotify();
      renderAll();
      return true;
    }

    function clearWatchlist() {
      state.epoch++;
      state.batchRunning = false;
      state.checkingMints = {};
      state.rowErrors = {};
      state.items = [];
      state.statusMsg = "";
      state.statusErr = false;
      persistAndNotify();
      renderAll();
    }

    function applyAnalysisToWatched(mint, analysis) {
      if (!hasMint(state.items, mint)) return null;
      var res = applyAnalysis(state.items, mint, analysis, nowIso());
      if (!res.item) return null;
      state.items = res.items;
      delete state.rowErrors[mint];
      persistAndNotify();
      if (res.change) notifyVerdictChange(res.item, res.change);
      return res;
    }

    /* ---------- re-check single & sequential all ---------- */

    async function recheckSingle(mint) {
      if (state.checkingMints[mint] || !hasMint(state.items, mint)) return null;
      var myEpoch = state.epoch;
      state.checkingMints[mint] = true;
      delete state.rowErrors[mint];
      renderWatchlist();

      var res = await fetchAnalysis(mint, fetchFn, nowFn());
      delete state.checkingMints[mint];

      if (myEpoch !== state.epoch || !hasMint(state.items, mint)) {
        renderWatchlist();
        return res;
      }

      if (!res.ok) {
        state.rowErrors[mint] = res.message || "Check failed";
        if (res.status === 429) {
          state.statusMsg = res.message;
          state.statusErr = true;
        }
        renderWatchlist();
        return res;
      }

      var applied = applyAnalysisToWatched(mint, res.data);
      renderAll();
      return { ok: true, result: res, applied: applied };
    }

    async function recheckAll(opts) {
      var silentEmpty = Boolean(opts && opts.silentEmpty);
      if (state.batchRunning) return null;
      if (!state.items.length) {
        if (!silentEmpty) {
          state.statusMsg = "Add at least one token to re-check.";
          state.statusErr = false;
          renderWatchlist();
        }
        return null;
      }

      var myEpoch = state.epoch;
      state.batchRunning = true;
      state.statusErr = false;
      var mints = state.items.map(function (it) { return it.mint; });
      state.statusMsg = "Re-checking 1 of " + mints.length + "…";
      renderWatchlist();

      var summary = await recheckAllSequential(mints, {
        fetch: fetchFn,
        delayMs: delayMs,
        sleep: sleepFn,
        now: nowFn,
        shouldContinue: function () {
          return myEpoch === state.epoch;
        },
        shouldCheck: function (mint) {
          return hasMint(state.items, mint);
        },
        onStart: function (mint, idx, total) {
          var item = findItem(state.items, mint);
          state.checkingMints[mint] = true;
          delete state.rowErrors[mint];
          state.statusMsg = "Re-checking " + (idx + 1) + " of " + total + " (" + itemLabel(item || { mint: mint }) + ")…";
          state.statusErr = false;
          renderWatchlist();
        },
        onResult: function (mint, r) {
          delete state.checkingMints[mint];
          if (myEpoch !== state.epoch || !hasMint(state.items, mint)) return null;
          if (!r.ok) {
            state.rowErrors[mint] = r.message || "Check failed";
            return null;
          }
          var applied = applyAnalysisToWatched(mint, r.data);
          renderAll();
          return applied;
        },
      });

      state.batchRunning = false;
      state.checkingMints = {};

      if (myEpoch !== state.epoch) {
        renderWatchlist();
        return summary;
      }

      if (summary.stopped === "rate_limited") {
        state.statusMsg =
          (summary.message || "Rate limited (429).") +
          " Stopped after " + summary.checked + " of " + mints.length + ".";
        state.statusErr = true;
        showToast({ title: "Watchlist paused (429)", body: state.statusMsg, kind: "warn" });
      } else if (summary.stopped === "unavailable") {
        state.statusMsg = summary.message || "Server unavailable — stopped re-check.";
        state.statusErr = true;
      } else if (summary.stopped === "cancelled") {
        state.statusMsg = "";
        state.statusErr = false;
      } else {
        state.statusMsg =
          "Checked " + summary.checked + " of " + mints.length + " token" + (mints.length === 1 ? "" : "s") +
          (summary.changed ? " · " + summary.changed + " verdict change" + (summary.changed === 1 ? "" : "s") : "") + ".";
        state.statusErr = false;
      }

      renderAll();
      return summary;
    }

    /* ---------- auto re-check timer ---------- */

    function syncAutoTimer() {
      if (state.autoTimer !== null) {
        clearInterval(state.autoTimer);
        state.autoTimer = null;
      }
      if (state.autoEnabled && typeof setInterval === "function") {
        state.autoTimer = setInterval(function () {
          if (state.items.length > 0 && !state.batchRunning) {
            recheckAll({ silentEmpty: true });
          }
        }, autoIntervalMs);
      }
    }

    function setAutoEnabled(enabled) {
      state.autoEnabled = Boolean(enabled);
      saveAutoRecheck(storage, state.autoEnabled);
      syncAutoTimer();
      renderWatchlist();
    }

    /* ---------- #verdictExtras rendering ---------- */

    function renderVerdictExtras() {
      var box = doc.getElementById("verdictExtras");
      if (!box) return;
      box.replaceChildren();

      var a = state.currentAnalysis;
      if (!a || !isBase58Mint(a.mint)) return;

      var watched = hasMint(state.items, a.mint);
      var toggle = el("button", "btn ghost wl-btn-sm wl-watch-toggle" + (watched ? " is-watched" : ""), watched ? "★ Watching" : "☆ Watch");
      toggle.type = "button";
      toggle.setAttribute("aria-pressed", watched ? "true" : "false");
      toggle.addEventListener("click", function () {
        if (hasMint(state.items, a.mint)) {
          removeFromWatchlist(a.mint);
        } else {
          var summary = extractSummary(a);
          var ts = nowIso();
          addToWatchlist({
            mint: a.mint,
            symbol: a.symbol || null,
            name: a.name || null,
            addedAt: ts,
            last: summary
              ? { verdict: summary.verdict, checkedAt: ts, topReason: summary.topReason, factIds: summary.factIds }
              : null,
            prev: null,
          });
        }
      });

      var share = el("a", "btn ghost wl-btn-sm wl-share-link", "Share report");
      share.href = "/report?mint=" + encodeURIComponent(a.mint);

      box.appendChild(toggle);
      box.appendChild(share);
    }

    /* ---------- #scanResults wallet-token card enhancement ---------- */

    function extractMintFromCard(card) {
      if (!card || !card.querySelectorAll) return null;
      var monos = card.querySelectorAll(".mono");
      for (var i = 0; i < monos.length; i++) {
        var text = (monos[i].textContent || "").trim();
        if (isBase58Mint(text)) return text;
      }
      return null;
    }

    function parseCardHeaderLabel(card, mint) {
      var link = card && card.querySelector ? card.querySelector(".card-h a") : null;
      var raw = link && link.textContent ? link.textContent.trim() : "";
      if (!raw || raw === mint) return { symbol: null, name: null };
      var parts = raw.split(" · ");
      if (parts.length >= 2) {
        return { symbol: cleanText(parts[0], 32), name: cleanText(parts.slice(1).join(" · "), 80) };
      }
      return { symbol: cleanText(raw, 32), name: null };
    }

    function updateScanButtonVisual(btn, mint) {
      var watched = hasMint(state.items, mint);
      // Only write when something changed: writes inside #scanResults re-trigger the MutationObserver.
      var label = watched ? "★ Watching" : "☆ Watch";
      var cls = "btn ghost wl-btn-sm wl-scan-watch" + (watched ? " is-watched" : "");
      if (btn.textContent !== label) btn.textContent = label;
      if (btn.getAttribute("aria-pressed") !== (watched ? "true" : "false")) btn.setAttribute("aria-pressed", watched ? "true" : "false");
      if (btn.className !== cls) btn.className = cls;
    }

    function enhanceScanCards() {
      var container = doc.getElementById("scanResults");
      if (!container || !container.querySelectorAll) return;
      // Pause the observer while we add/update our own buttons (prevents a mutation feedback loop).
      if (state.scanObserver) state.scanObserver.disconnect();
      try {
        enhanceScanCardsInner(container);
      } finally {
        if (state.scanObserver) state.scanObserver.observe(container, { childList: true, subtree: true });
      }
    }

    function enhanceScanCardsInner(container) {
      var cards = container.querySelectorAll("article.wallet-token");
      for (var i = 0; i < cards.length; i++) {
        var card = cards[i];
        var mint = extractMintFromCard(card);
        if (!mint) continue;

        var existing = card.querySelector(".wl-scan-watch");
        if (existing) {
          updateScanButtonVisual(existing, mint);
          continue;
        }

        var btn = el("button", "btn ghost wl-btn-sm wl-scan-watch", "☆ Watch");
        btn.type = "button";
        btn.setAttribute("data-watch-mint", mint);
        updateScanButtonVisual(btn, mint);

        (function (targetMint, targetCard) {
          btn.addEventListener("click", function () {
            if (hasMint(state.items, targetMint)) {
              removeFromWatchlist(targetMint);
              return;
            }
            var scanTok = state.scanTokensByMint[targetMint] || null;
            var fallback = parseCardHeaderLabel(targetCard, targetMint);
            var summary = scanTok ? extractSummary(scanTok) : null;
            var ts = nowIso();
            addToWatchlist({
              mint: targetMint,
              symbol: (scanTok && scanTok.symbol) || fallback.symbol || null,
              name: (scanTok && scanTok.name) || fallback.name || null,
              addedAt: ts,
              last: summary
                ? { verdict: summary.verdict, checkedAt: ts, topReason: summary.topReason, factIds: summary.factIds }
                : null,
              prev: null,
            });
          });
        })(mint, card);

        var row = el("div", "wl-scan-row");
        row.appendChild(btn);
        card.appendChild(row);
      }
    }

    /* ---------- #watchlistRoot rendering ---------- */

    function renderAlertButton() {
      if (!NotificationCtor) return null;
      var perm = NotificationCtor.permission || "default";
      var label =
        perm === "granted"
          ? "Browser alerts on"
          : perm === "denied"
            ? "Browser alerts blocked"
            : "Enable browser alerts";
      var btn = el("button", "btn ghost wl-btn-sm wl-notif-btn" + (perm === "granted" ? " is-on" : ""), label);
      btn.type = "button";
      if (perm === "granted" || perm === "denied") {
        btn.disabled = true;
      }
      if (perm === "denied") {
        btn.title = "Notifications are blocked in your browser settings for this site.";
      }
      btn.addEventListener("click", async function () {
        if (typeof NotificationCtor.requestPermission !== "function") return;
        try {
          await NotificationCtor.requestPermission();
        } catch (_) {}
        renderWatchlist();
      });
      return btn;
    }

    function renderToolbar() {
      var bar = el("div", "card wl-toolbar");
      var top = el("div", "wl-toolbar-top");

      var left = el("div", "wl-toolbar-left");
      left.appendChild(el("span", "tagpill wl-count", state.items.length + " / " + MAX_ITEMS + " watched"));

      var recheckAllBtn = el(
        "button",
        "btn wl-btn-sm wl-recheck-all",
        state.batchRunning ? "Checking…" : "Re-check all"
      );
      recheckAllBtn.type = "button";
      recheckAllBtn.disabled = state.batchRunning || state.items.length === 0;
      recheckAllBtn.addEventListener("click", function () {
        recheckAll({ silentEmpty: false });
      });

      var clearBtn = el("button", "btn ghost wl-btn-sm wl-clear-btn", "Clear");
      clearBtn.type = "button";
      clearBtn.disabled = state.items.length === 0;
      clearBtn.addEventListener("click", clearWatchlist);

      left.appendChild(recheckAllBtn);
      var notifBtn = renderAlertButton();
      if (notifBtn) left.appendChild(notifBtn);
      left.appendChild(clearBtn);
      top.appendChild(left);

      var autoLabel = el("label", "chk wl-auto-toggle");
      var autoInput = el("input");
      autoInput.type = "checkbox";
      autoInput.checked = state.autoEnabled;
      autoInput.addEventListener("change", function () {
        setAutoEnabled(autoInput.checked);
      });
      autoLabel.appendChild(autoInput);
      autoLabel.appendChild(el("i"));
      autoLabel.appendChild(el("span", "", "Auto re-check every 10 min while this tab is open"));
      top.appendChild(autoLabel);

      bar.appendChild(top);

      if (state.statusMsg) {
        var st = el("p", "wl-status small" + (state.statusErr ? " err" : " muted"), state.statusMsg);
        st.setAttribute("role", "status");
        bar.appendChild(st);
      }
      return bar;
    }

    function renderEmptyState() {
      var box = el("div", "card wl-empty");
      box.appendChild(el("h3", "", "No tokens watched yet"));
      box.appendChild(
        el(
          "p",
          "muted small wl-empty-copy",
          "Check any Solana token above and press ☆ Watch, or click ☆ Watch on any holding after scanning your wallet. Up to " +
            MAX_ITEMS +
            " tokens are saved locally in your browser — no account needed."
        )
      );
      var exRow = el("div", "wl-examples");
      for (var i = 0; i < EXAMPLE_TOKENS.length; i++) {
        (function (ex) {
          var b = el("button", "btn ghost wl-btn-sm wl-example-btn", "Watch " + ex.symbol);
          b.type = "button";
          b.setAttribute("data-example-mint", ex.mint);
          b.addEventListener("click", function () {
            var res = addToWatchlist({ mint: ex.mint, symbol: ex.symbol });
            if (res.added && fetchFn) {
              recheckSingle(ex.mint);
            }
          });
          exRow.appendChild(b);
        })(EXAMPLE_TOKENS[i]);
      }
      box.appendChild(exRow);
      return box;
    }

    function renderItemCard(item) {
      var change = getVerdictChange(item);
      var card = el("article", "card wl-item" + (change ? " wl-changed" : ""));
      card.setAttribute("data-mint", item.mint);

      var head = el("div", "card-h wl-item-head");
      var idWrap = el("div", "wl-item-id");
      var titleParts = [];
      if (item.symbol) titleParts.push(item.symbol);
      if (item.name && item.name !== item.symbol) titleParts.push(item.name);
      var titleText = titleParts.length ? titleParts.join(" · ") : shortMint(item.mint);
      idWrap.appendChild(el("h3", "wl-title", titleText));
      var mintEl = el("span", "mono muted wl-mint", shortMint(item.mint));
      mintEl.title = item.mint;
      idWrap.appendChild(mintEl);
      head.appendChild(idWrap);

      var badges = el("div", "wl-badges");
      if (change) {
        var chCls = "tagpill wl-change wl-change-" + change.to.toLowerCase();
        badges.appendChild(el("span", chCls, change.from + " → " + change.to));
      }
      if (item.last) {
        badges.appendChild(el("span", "tagpill " + item.last.verdict.toLowerCase(), item.last.verdict));
        var rel = el("span", "small muted wl-time", formatRelativeTime(item.last.checkedAt, nowFn()));
        rel.title = item.last.checkedAt;
        rel.setAttribute("data-checked-at", item.last.checkedAt);
        badges.appendChild(rel);
      } else {
        badges.appendChild(el("span", "tagpill", "Not checked yet"));
      }
      head.appendChild(badges);
      card.appendChild(head);

      if (item.last && (item.last.topReason || (item.last.factIds && item.last.factIds.length))) {
        var reasonRow = el("div", "wl-reason-row");
        if (item.last.topReason) {
          reasonRow.appendChild(el("p", "small wl-reason", item.last.topReason));
        }
        if (item.last.factIds && item.last.factIds.length) {
          var chipsWrap = el("div", "wl-chips");
          for (var c = 0; c < item.last.factIds.length; c++) {
            chipsWrap.appendChild(el("span", "chip wl-chip", "[" + item.last.factIds[c] + "]"));
          }
          reasonRow.appendChild(chipsWrap);
        }
        card.appendChild(reasonRow);
      }

      if (state.rowErrors[item.mint]) {
        card.appendChild(el("p", "small wl-row-err", state.rowErrors[item.mint]));
      }

      var actions = el("div", "wl-actions");
      var isChecking = Boolean(state.checkingMints[item.mint]);

      var recheckBtn = el("button", "btn ghost wl-btn-sm wl-recheck-btn", isChecking ? "Checking…" : "Re-check");
      recheckBtn.type = "button";
      recheckBtn.disabled = isChecking || state.batchRunning;
      recheckBtn.addEventListener("click", function () {
        recheckSingle(item.mint);
      });

      var fullBtn = el("button", "btn ghost wl-btn-sm wl-full-btn", "Full check");
      fullBtn.type = "button";
      fullBtn.addEventListener("click", function () {
        if (bridge && typeof bridge.check === "function") {
          bridge.check(item.mint);
        }
      });

      var removeBtn = el("button", "btn ghost wl-btn-sm wl-remove-btn", "Remove");
      removeBtn.type = "button";
      removeBtn.addEventListener("click", function () {
        removeFromWatchlist(item.mint);
      });

      actions.appendChild(recheckBtn);
      actions.appendChild(fullBtn);
      actions.appendChild(removeBtn);
      card.appendChild(actions);

      return card;
    }

    function renderWatchlist() {
      var root = doc.getElementById("watchlistRoot");
      if (!root) return;
      root.replaceChildren();

      root.appendChild(renderToolbar());

      if (!state.items.length) {
        root.appendChild(renderEmptyState());
      } else {
        var list = el("div", "wl-list");
        for (var i = 0; i < state.items.length; i++) {
          list.appendChild(renderItemCard(state.items[i]));
        }
        root.appendChild(list);
      }

      root.appendChild(
        el(
          "p",
          "attr small muted",
          "Policy verdicts use CoinGecko API / GeckoTerminal onchain data and Solana RPC. Watchlist is stored locally in your browser."
        )
      );
    }

    function renderAll() {
      renderWatchlist();
      renderVerdictExtras();
      enhanceScanCards();
    }

    /* ---------- window & DOM listeners ---------- */

    function onVerdict(e) {
      var detail = e && e.detail ? e.detail : null;
      state.currentAnalysis = detail;
      if (detail && isBase58Mint(detail.mint) && hasMint(state.items, detail.mint)) {
        applyAnalysisToWatched(detail.mint, detail);
      }
      renderAll();
    }

    function onScan(e) {
      var detail = e && e.detail ? e.detail : null;
      if (detail && Array.isArray(detail.tokens)) {
        for (var i = 0; i < detail.tokens.length; i++) {
          var t = detail.tokens[i];
          if (t && isBase58Mint(t.mint)) {
            state.scanTokensByMint[t.mint] = t;
          }
        }
      }
      // app.js emits apeguard:scan right before appending #scanResults cards synchronously,
      // so run now AND in a microtask after the cards land in the DOM.
      enhanceScanCards();
      if (typeof queueMicrotask === "function") {
        queueMicrotask(enhanceScanCards);
      } else {
        Promise.resolve().then(enhanceScanCards);
      }
    }

    function onExternalChanged() {
      if (state.selfDispatching) return;
      state.items = loadWatchlist(storage, nowIso());
      renderAll();
    }

    function onStorage(e) {
      if (!e || e.key === STORAGE_KEY) {
        state.items = loadWatchlist(storage, nowIso());
        renderAll();
      } else if (e.key === AUTO_KEY) {
        state.autoEnabled = loadAutoRecheck(storage);
        syncAutoTimer();
        renderWatchlist();
      }
    }

    if (win && typeof win.addEventListener === "function") {
      win.addEventListener("apeguard:verdict", onVerdict);
      win.addEventListener("apeguard:scan", onScan);
      win.addEventListener("apeguard:watchlist-changed", onExternalChanged);
      win.addEventListener("storage", onStorage);
    }

    var scanRoot = doc.getElementById("scanResults");
    if (scanRoot && typeof MutationObserver !== "undefined") {
      try {
        state.scanObserver = new MutationObserver(function () {
          enhanceScanCards();
        });
        state.scanObserver.observe(scanRoot, { childList: true, subtree: true });
      } catch (_) {}
    }

    if (typeof setInterval === "function") {
      state.timeTimer = setInterval(function () {
        var root = doc.getElementById("watchlistRoot");
        if (!root || !root.querySelectorAll) return;
        var nodes = root.querySelectorAll(".wl-time[data-checked-at]");
        var now = nowFn();
        for (var i = 0; i < nodes.length; i++) {
          var iso = nodes[i].getAttribute("data-checked-at");
          if (iso) nodes[i].textContent = formatRelativeTime(iso, now);
        }
      }, 60000);
    }

    syncAutoTimer();
    renderAll();

    function destroy() {
      state.epoch++;
      if (state.autoTimer !== null) clearInterval(state.autoTimer);
      if (state.timeTimer !== null) clearInterval(state.timeTimer);
      if (state.scanObserver) state.scanObserver.disconnect();
      if (win && typeof win.removeEventListener === "function") {
        win.removeEventListener("apeguard:verdict", onVerdict);
        win.removeEventListener("apeguard:scan", onScan);
        win.removeEventListener("apeguard:watchlist-changed", onExternalChanged);
        win.removeEventListener("storage", onStorage);
      }
    }

    return {
      getState: function () { return state; },
      renderAll: renderAll,
      recheckSingle: recheckSingle,
      recheckAll: recheckAll,
      addToWatchlist: addToWatchlist,
      removeFromWatchlist: removeFromWatchlist,
      clearWatchlist: clearWatchlist,
      setAutoEnabled: setAutoEnabled,
      destroy: destroy,
    };
  }

  return {
    STORAGE_KEY: STORAGE_KEY,
    AUTO_KEY: AUTO_KEY,
    MAX_ITEMS: MAX_ITEMS,
    AUTO_INTERVAL_MS: AUTO_INTERVAL_MS,
    DEFAULT_RECHECK_DELAY_MS: DEFAULT_RECHECK_DELAY_MS,
    EXAMPLE_TOKENS: EXAMPLE_TOKENS,
    isBase58Mint: isBase58Mint,
    shortMint: shortMint,
    normalizeVerdict: normalizeVerdict,
    normalizeFactIds: normalizeFactIds,
    normalizeItem: normalizeItem,
    mergeItems: mergeItems,
    repairWatchlist: repairWatchlist,
    loadWatchlist: loadWatchlist,
    saveWatchlist: saveWatchlist,
    loadAutoRecheck: loadAutoRecheck,
    saveAutoRecheck: saveAutoRecheck,
    findItem: findItem,
    hasMint: hasMint,
    extractSummary: extractSummary,
    upsertItem: upsertItem,
    removeItem: removeItem,
    getVerdictChange: getVerdictChange,
    applyAnalysis: applyAnalysis,
    itemLabel: itemLabel,
    formatChangeAlert: formatChangeAlert,
    formatRelativeTime: formatRelativeTime,
    parseRetryAfter: parseRetryAfter,
    fetchAnalysis: fetchAnalysis,
    recheckAllSequential: recheckAllSequential,
    mountWatchlist: mountWatchlist,
  };
});
