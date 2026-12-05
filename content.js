(() => {
  if (window.top !== window) return;
  // An extension reload can inject a new content script into a tab while the
  // previous instance's timers and observer are still attached. Stop that
  // instance before rebuilding the panel.
  if (typeof window.__gcxTeardown === "function") {
    try { window.__gcxTeardown(); } catch (_) { /* stale instance cleanup is best effort */ }
  }
  // Clear a stale panel left by a version that did not expose a teardown hook.
  document.getElementById("gcx-panel")?.remove();

  const DEFAULTS = {
    attentionSound: false,
    monitoringEnabled: true,
    wishlistWatch: false,
    productWatches: [],
    autoSubmit: false,
    autoApplyProductOffer: true, // Existing preference for the SuperCoin benefit.
    autoApplyOtherProductOffers: false,
    autoApplyCoupon: true,
    refreshSec: 1,
    maxOrderValue: 5000
  };
  let cfg = { ...DEFAULTS };
  let panel, statusEl, detailsEl, dealsEl, intervalId, mutationObserver, mutationTimer;
  let busy = false;
  let checkoutRunning = false;
  let observedOrderTotal = null;
  let verifiedAddressFallback = null;
  let verifiedProductFallback = null;
  let stopped = false;
  let suppressCollapsedClick = false;
  let monitorHistory = [];
  let monitorCycle = 0;
  let historyExpanded = false;
  let lastCheckAt = 0;
  let productTickRunning = false;
  let catalogueWatches = [];
  let selectedCatalogueIds = new Set();
  let catalogueLoading = false;
  let watchStatuses = {};
  const VERIFIED_ORDER_TOTAL_KEY = "gcx-verified-order-total";
  const VERIFIED_ADDRESS_KEY = "gcx-verified-address";
  const VERIFIED_PRODUCT_KEY = "gcx-verified-product";
  const CHECKOUT_FAILURE_KEY = "gcx-checkout-failure";
  const CHECKOUT_ATTEMPTS_KEY = "gcx-checkout-attempts";
  const GIFT_CARD_ATTEMPT_COUNT_KEY = "gcx-giftcard-attempt-count-product";
  const MONITOR_HISTORY_KEY = "gcx-monitor-history";
  const MAX_MONITOR_HISTORY = 50;
  const ACTIVE_WATCH_KEY = "gcx-active-watch-url";
  const PENDING_WATCH_KEY = "gcx-pending-watch-url";
  const CHECKOUT_LOCK_OWN_KEY = "gcx-checkout-lock-own-url";

  const teardown = () => {
    stopped = true;
    if (intervalId) clearInterval(intervalId);
    if (mutationTimer) clearTimeout(mutationTimer);
    mutationObserver?.disconnect();
    chrome.storage.onChanged.removeListener(onWatchListChanged);
    panel?.remove();
    if (window.__gcxTeardown === teardown) delete window.__gcxTeardown;
  };
  window.__gcxTeardown = teardown;

  const store = {
    get: () => new Promise(resolve => chrome.storage.local.get(null, resolve)),
    set: values => new Promise(resolve => chrome.storage.local.set(values, resolve)),
    mutateWatch: (action, watchOrUrl) => new Promise(resolve => {
      chrome.runtime.sendMessage({
        type: "gcx.mutateProductWatch",
        action,
        url: typeof watchOrUrl === "string" ? watchOrUrl : undefined,
        watch: typeof watchOrUrl === "object" ? watchOrUrl : undefined
      }, resolve);
    }),
    fetchCatalogue: () => new Promise(resolve => chrome.runtime.sendMessage({ type: "gcx.fetchTapworthyCatalogue" }, resolve)),
    openWatchTabs: watches => new Promise(resolve => chrome.runtime.sendMessage({ type: "gcx.openWatchTabs", watches }, resolve)),
    requestMonitorSlot: watchUrl => new Promise(resolve => chrome.runtime.sendMessage({ type: "gcx.requestMonitorSlot", watchUrl }, resolve)),
    finishMonitorSlot: slotId => new Promise(resolve => chrome.runtime.sendMessage({ type: "gcx.finishMonitorSlot", slotId }, resolve)),
    acquireCheckout: (watchUrl, title) => new Promise(resolve => chrome.runtime.sendMessage({ type: "gcx.acquireCheckoutLock", watchUrl, title }, resolve)),
    releaseCheckout: watchUrl => new Promise(resolve => chrome.runtime.sendMessage({ type: "gcx.releaseCheckoutLock", watchUrl }, resolve))
  };
  const text = el => (el?.innerText || el?.textContent || "").replace(/\s+/g, " ").trim();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  function normalizeProductWatches(watches) {
    if (!Array.isArray(watches)) return [];
    const byUrl = new Map();
    for (const watch of watches) {
      const url = String(watch?.url || "").split(/[?#]/)[0];
      if (!/^https:\/\/www\.flipkart\.com\/.+\/p\//i.test(url) || !String(watch?.title || "").trim()) continue;
      byUrl.set(url, {
        url,
        title: String(watch.title).trim().slice(0, 140),
        productId: /^(?:[A-Z0-9]{16}|97[89]\d{10})$/i.test(String(watch.productId || "")) ? String(watch.productId).toUpperCase() : "",
        listingId: /^LST[A-Z0-9]+$/i.test(String(watch.listingId || "")) ? String(watch.listingId).toUpperCase() : "",
        origin: watch.origin === "tapworthy" ? "tapworthy" : "manual"
      });
    }
    return [...byUrl.values()];
  }

  const settingControls = {
    autoSubmit: "gcx-auto", autoApplyProductOffer: "gcx-product-offer", autoApplyOtherProductOffers: "gcx-other-product-offers",
    autoApplyCoupon: "gcx-coupon", wishlistWatch: "gcx-wishlist",
    maxOrderValue: "gcx-cap", attentionSound: "gcx-sound"
  };
  const attempts = new Map();
  const attemptPrefix = "gcxLastAttempt:";
  function renderAttempts() {
    const list = panel?.querySelector("#gcx-attempts");
    if (!list) return;
    list.replaceChildren();
    for (const attempt of [...attempts.values()].sort((a,b) => b.at - a.at)) {
      list.append(make("b", "", attempt.title));
      for (const event of attempt.events) {
        list.append(make("div", "", new Date(event.at).toLocaleTimeString() + " · " + event.message));
      }
    }
    if (!attempts.size) list.textContent = "No checkout attempts recorded.";
  }
  function trace(message, reset = false) {
    const watch = cfg.productWatch;
    if (!watch) return;
    const key = attemptPrefix + watch.url;
    const at = Date.now();
    const previous = reset ? null : attempts.get(key);
    if (previous?.events.at(-1)?.message === message) return;
    const events = [...(previous?.events || []), { at, message }].slice(-32);
    const record = { title: watch.title, events, at };
    attempts.set(key, record);
    chrome.storage.local.set({ [key]: record });
    renderAttempts();
  }
  function onWatchListChanged(changes, areaName) {
    if (areaName !== "local" || stopped) return;
    for (const [key, id] of Object.entries(settingControls)) {
      if (!changes[key]) continue;
      cfg[key] = changes[key].newValue ?? DEFAULTS[key];
      const el = panel?.querySelector("#" + id);
      if (el) el[key === "maxOrderValue" ? "value" : "checked"] = cfg[key];
    }
    if (changes.autoSubmit || changes.maxOrderValue) {
      if (panel) panel.querySelector("#gcx-rule-editor").open = false;
      refreshSharedRule();
    }
    for (const [key, change] of Object.entries(changes)) {
      if (key.startsWith(attemptPrefix) && change.newValue) {
        attempts.set(key, change.newValue);
        renderAttempts();
      }
    }
    if (changes.monitoringEnabled) {
      cfg.monitoringEnabled = changes.monitoringEnabled.newValue !== false;
      renderMonitoringPower();
      if (!cfg.monitoringEnabled) {
        panel?.classList.remove("gcx-checking");
        setStatus("Monitoring paused. Your watched products and settings are saved.", "neutral");
      } else setStatus("Monitoring resumed. Checking watched products…", "watching");
    }
    if (changes.gcxWatchStatuses) {
      watchStatuses = changes.gcxWatchStatuses.newValue || {};
      renderWatchedProducts();
    }
    if (!changes.productWatches) return;
    cfg.productWatches = normalizeProductWatches(changes.productWatches.newValue);
    const activeUrl = sessionStorage.getItem(ACTIVE_WATCH_KEY);
    if (cfg.productWatch) {
      const currentUrl = cfg.productWatch.url;
      const updated = cfg.productWatches.find(item => item.url === currentUrl) || null;
      if (!updated) {
        clearWatchContext(currentUrl, true);
        setStatus("This product was removed from the watched list. Checkout automation is paused.", "blocked");
      } else cfg.productWatch = updated;
    } else {
      const pageUrl = /\/p\//i.test(location.pathname) ? currentProductUrl() : activeUrl;
      cfg.productWatch = cfg.productWatches.find(item => item.url === pageUrl || (pageUrl === currentProductUrl() && watchMatchesCurrentPage(item))) || null;
      if (cfg.productWatch && /\/p\//i.test(location.pathname)) sessionStorage.setItem(ACTIVE_WATCH_KEY, cfg.productWatch.url);
    }
    refreshPanelProduct();
    renderWatchedProducts();
  }

  chrome.storage.onChanged.addListener(onWatchListChanged);

  function persistObservedOrderTotal() {
    if (!cfg.productWatch?.url || !Number.isFinite(observedOrderTotal) || observedOrderTotal <= 0) return;
    try {
      sessionStorage.setItem(VERIFIED_ORDER_TOTAL_KEY, JSON.stringify({
        productUrl: cfg.productWatch.url,
        amount: observedOrderTotal
      }));
    } catch (_) { /* final submission remains blocked if the amount cannot be recovered */ }
  }

  function clearObservedOrderTotal() {
    observedOrderTotal = null;
    try { sessionStorage.removeItem(VERIFIED_ORDER_TOTAL_KEY); } catch (_) { /* best effort */ }
  }

  function persistVerifiedAddress(address) {
    const pin = String(address?.pin || address?.label?.match(/\b\d{6}\b/)?.[0] || "");
    const label = String(address?.label || "").trim();
    if (!cfg.productWatch?.url || !/^\d{6}$/.test(pin) || label.length < 12) return;
    verifiedAddressFallback = {
      selected: true,
      label,
      pin,
      key: `verified:${pin}:${label}`,
      source: "verified-checkout"
    };
    try {
      sessionStorage.setItem(VERIFIED_ADDRESS_KEY, JSON.stringify({
        productUrl: cfg.productWatch.url,
        label,
        pin
      }));
    } catch (_) { /* address verification remains on the current page */ }
  }

  function clearVerifiedAddress() {
    verifiedAddressFallback = null;
    try { sessionStorage.removeItem(VERIFIED_ADDRESS_KEY); } catch (_) { /* best effort */ }
  }

  function clearVerifiedProduct() {
    verifiedProductFallback = null;
    try { sessionStorage.removeItem(VERIFIED_PRODUCT_KEY); } catch (_) { /* best effort */ }
  }
  function productIdFromUrl(value, fallbackListingId = "") {
    try {
      const url = new URL(value || location.href, location.origin);
      const fromQuery = String(url.searchParams.get("pid") || "").trim().toUpperCase();
      const listingId = String(url.searchParams.get("lid") || fallbackListingId || "").trim().toUpperCase();
      const fromListing = listingId.match(/^LSTBOK(97[89]\d{10})/i)?.[1] || listingId.match(/^LST([A-Z0-9]{16})/i)?.[1] || "";
      const fromPath = String(url.pathname.match(/\/p\/([^/]+)/i)?.[1] || "").trim().toUpperCase();
      let metadataId = "";
      if (!fromQuery && !fromListing && url.href === location.href) {
        const candidates = new Set();
        for (const el of document.querySelectorAll('link[rel="canonical"],meta[property="og:url"],a[href*="pid="]')) {
          const href = el.href || el.content;
          if (!href) continue;
          const target = new URL(href, location.origin);
          if (target.origin === url.origin && target.pathname === url.pathname && target.searchParams.has("pid")) candidates.add(target.searchParams.get("pid").toUpperCase());
        }
        for (const el of document.querySelectorAll('script[type="application/ld+json"]')) {
          try {
            const node = JSON.parse(el.textContent);
            if (node["@type"] === "Product" && /^(?:[A-Z0-9]{16}|97[89]\d{10})$/i.test(node.sku || "")) candidates.add(node.sku.toUpperCase());
          } catch (_) {}
        }
        if (candidates.size === 1) metadataId = [...candidates][0];
      }
      const id = [fromQuery, fromListing, metadataId, fromPath].find(candidate => /^(?:[A-Z0-9]{16}|97[89]\d{10})$/.test(candidate)) || "";
      return /^(?:[A-Z0-9]{16}|97[89]\d{10})$/.test(id) ? id : "";
    } catch (_) {
      return "";
    }
  }

  function listingIdFromUrl(value) {
    try {
      const url = new URL(value || location.href, location.origin);
      const id = String(url.searchParams.get("lid") || "").trim();
      return /^LST[A-Z0-9]+$/i.test(id) ? id : "";
    } catch (_) {
      return "";
    }
  }

  async function probeTapworthyAvailability(productId) {
    if (!productId) return { ok: false, error: "Could not read this product’s ID." };
    try {
      return await chrome.runtime.sendMessage({ type: "gcx.probeAvailability", productId });
    } catch (_) {
      return { ok: false, error: "Tapworthy availability check is unavailable." };
    }
  }

  async function probeTelegramAvailability(productId) {
    if (!productId) return { ok: false, error: "Could not read this product’s ID." };
    try {
      return await chrome.runtime.sendMessage({ type: "gcx.probeTelegramAvailability", productId });
    } catch (_) {
      return { ok: false, error: "Could not read the public Telegram channel." };
    }
  }

  function freshTelegramConfirmation(result, productId) {
    if (!result?.ok) return result;
    const cursorKey = `gcx-telegram-post-cursor-${productId}`;
    const latest = String(result.latestPostId || "0");
    const cursor = sessionStorage.getItem(cursorKey);
    if (cursor === null) {
      // Establish a baseline on the first read: an old channel post must not
      // trigger checkout merely because the user started watching later.
      sessionStorage.setItem(cursorKey, latest);
      return { ...result, matched: false, inStock: false, isBaseline: true };
    }
    let matchingPosts = [];
    try {
      const priorId = BigInt(cursor);
      matchingPosts = (result.matchingPosts || []).filter(post => BigInt(post.postId) > priorId);
    } catch (_) {
      matchingPosts = [];
    }
    if (/^\d+$/.test(latest) && (!/^\d+$/.test(cursor) || BigInt(latest) > BigInt(cursor))) {
      sessionStorage.setItem(cursorKey, latest);
    }
    const match = matchingPosts[0] || null;
    return { ...result, matchingPosts, matched: Boolean(match), inStock: Boolean(match), matchedPost: match };
  }

  let sellerProbeCache = null;
  let sellerProbeInFlight = null;
  const SELLER_PROBE_CACHE_MS = 2000;

  function collectSavedPincodes(payload) {
    const addresses = [];
    const seen = new Set();
    function walk(node, depth) {
      if (!node || typeof node !== "object" || depth > 8 || addresses.length >= 40) return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item, depth + 1);
        return;
      }
      const pin = String(node.pincode || node.pinCode || "").trim();
      if (/^\d{6}$/.test(pin) && !seen.has(pin)) {
        seen.add(pin);
        addresses.push({ pin, isDefault: node.isDefault === true });
      }
      for (const value of Object.values(node)) {
        if (value && typeof value === "object") walk(value, depth + 1);
      }
    }
    walk(payload, 0);
    return addresses.sort((a, b) => Number(b.isDefault) - Number(a.isDefault)).map(item => item.pin);
  }

  function parseFlipkartJson(value) {
    const raw = String(value || "").trim().replace(/^\)\]\}',?\s*/, "");
    try { return JSON.parse(raw); } catch (_) { return null; }
  }

  function displayedProductPin() {
    const field = document.querySelector('input#pincodeInputId, input[placeholder*="pincode" i]');
    return /^[1-9]\d{5}$/.test(field?.value?.trim()) ? field.value.trim() : "";
  }

  async function probeFlipkartSellers(watch, productId) {
    const pagePin = displayedProductPin();
    const cacheKey = `${pagePin}|${productId}|${watch.listingId || listingIdFromUrl(location.href) || ""}`;
    const now = Date.now();
    if (sellerProbeCache?.key === cacheKey && now - sellerProbeCache.at < SELLER_PROBE_CACHE_MS) {
      return { ...sellerProbeCache.result, cached: true };
    }
    if (sellerProbeInFlight) return { ...(await sellerProbeInFlight), cached: true };

    sellerProbeInFlight = (async () => {
      let listingId;
      try {
        listingId = await resolveCheckoutListingId(watch, productId);
      } catch (_) {
        return { ok: false, error: "Could not resolve the Flipkart listing for a direct availability check." };
      }
      if (!listingId) return { ok: false, error: "Could not resolve the Flipkart listing for a direct availability check." };

      let contacts;
      try {
        const response = await fetch("https://www.flipkart.com/api/1/contacts", {
          method: "GET",
          credentials: "include",
          headers: { Accept: "*/*", "X-User-Agent": flipkartUserAgent() },
          cache: "no-store"
        });
        if (!response.ok) return { ok: false, error: "Could not read saved delivery PINs from Flipkart." };
        contacts = collectSavedPincodes(parseFlipkartJson(await response.text()));
      } catch (_) {
        return { ok: false, error: "Could not read saved delivery PINs from Flipkart." };
      }
      if (!contacts.length) return { ok: false, error: "No saved delivery PIN was available for a stock check." };

      if (contacts.includes(pagePin)) contacts = [pagePin, ...contacts.filter(pin => pin !== pagePin)];
      const pid = encodeURIComponent(productId);
      let sawSuccessfulResponse = false;
      let sawUnknownState = false;
      let sawOutOfStock = false;
      let sawNotServiceable = false;
      for (const pincode of contacts.slice(0, 3)) {
        try {
          const response = await fetch(`https://www.flipkart.com/api/3/page/dynamic/product-sellers?pid=${pid}`, {
            method: "POST",
            credentials: "include",
            headers: {
              Accept: "*/*",
              "Content-Type": "application/json",
              "X-User-Agent": flipkartUserAgent()
            },
            body: JSON.stringify({
              requestContext: { productId, listingId },
              locationContext: { pincode }
            }),
            cache: "no-store"
          });
          if (!response.ok) continue;
          sawSuccessfulResponse = true;
          const payload = parseFlipkartJson(await response.text());
          const state = window.GCXCheckout.sellerAvailabilityState(payload);
          if (state === "IN_STOCK") return { ok: true, inStock: true, pincode };
          if (state === "OUT_OF_STOCK") sawOutOfStock = true;
          else if (state === "NOT_SERVICEABLE") sawNotServiceable = true;
          else sawUnknownState = true;
        } catch (_) {
          // Try the next saved delivery PIN.
        }
      }
      if (sawSuccessfulResponse && (sawOutOfStock || sawNotServiceable) && !sawUnknownState) {
        return { ok: true, inStock: false };
      }
      return {
        ok: false,
        error: sawSuccessfulResponse
          ? "Flipkart returned an availability response the extension could not interpret."
          : "Flipkart availability could not be checked for the saved PINs."
      };
    })();

    try {
      const result = await sellerProbeInFlight;
      sellerProbeCache = { key: cacheKey, at: Date.now(), result };
      return { ...result, cached: false };
    } finally {
      sellerProbeInFlight = null;
    }
  }
  const setStatus = (message, kind = "") => {
    if (!statusEl) return;
    const label = statusEl.querySelector(".gcx-status-text");
    if (label) label.textContent = message;
    else statusEl.textContent = message;
    statusEl.dataset.kind = kind;
    if (kind === "blocked" && cfg.productWatch && window.GCXCheckout.isCheckoutPage()) {
      trace(message);
      attention(message);
    }
  };

  function attention(reason) {
    if (!cfg.attentionSound || !cfg.monitoringEnabled || !cfg.productWatch) return;
    const key = "gcx-attention:" + cfg.productWatch.url;
    if (sessionStorage.getItem(key) === reason) return;
    sessionStorage.setItem(key, reason);
    chrome.runtime.sendMessage({ type: "gcx.attention" }).catch(() => {});
  }
  function probeDisplay(source, result) {
    if (result?.skipped) return { text: "Not checked", freshness: "—", kind: "neutral" };
    if (!result?.ok) return { text: result?.error || "Check failed", freshness: "Unavailable", kind: "error" };
    let label = "Checked";
    if (source === "Telegram") label = result.isBaseline ? "Connected · baseline" : result.matched ? "Matching stock alert" : "No new matching alert";
    if (source === "Tapworthy") label = result.matched ? (result.inStock ? "In stock" : "Product found" ) : "No product match";
    if (source === "Flipkart") label = result.inStock ? `Available at ${result.pincode}` : "Not available for saved PINs";
    return { text: label, freshness: result.cached ? "Cached" : "Fresh", kind: result.inStock || result.matched ? "match" : "neutral" };
  }

  function setProbeRow(source, result) {
    const row = panel?.querySelector(`[data-source="${source.toLowerCase()}"]`);
    if (!row) return probeDisplay(source, result);
    const state = probeDisplay(source, result);
    row.querySelector(".gcx-probe-result").textContent = state.text;
    const freshness = row.querySelector(".gcx-freshness");
    freshness.textContent = state.freshness;
    row.dataset.kind = state.kind;
    return state;
  }

  function renderMonitorHistory() {
    if (!panel) return;
    const list = panel.querySelector("#gcx-history-list");
    const controls = panel.querySelector("#gcx-history-more");
    const entries = historyExpanded ? [...monitorHistory].reverse() : monitorHistory.slice(-4).reverse();
    list.replaceChildren();
    if (!monitorHistory.length) {
      const empty = make("div", "gcx-history-empty", "No checks recorded yet");
      list.appendChild(empty);
    } else {
      for (const entry of entries) {
        const item = make("div", "gcx-history-item");
        const time = make("time", "gcx-history-time", entry.time);
        const detail = make("span", "gcx-history-detail", entry.summary);
        item.append(time, detail);
        list.appendChild(item);
      }
    }
    controls.hidden = monitorHistory.length <= 4;
    controls.textContent = historyExpanded ? "Show latest" : `Show all (${monitorHistory.length})`;
  }

  function recordMonitorCycle(results, summaryOverride = "") {
    const at = Date.now();
    lastCheckAt = at;
    const number = ++monitorCycle;
    const cycleMeta = panel?.querySelector("#gcx-cycle-meta");
    if (cycleMeta) {
      cycleMeta.textContent = `Cycle ${number.toLocaleString()} · checked just now`;
      cycleMeta.dataset.checkedAt = String(at);
    }
    const states = [
      setProbeRow("Telegram", results.telegram),
      setProbeRow("Tapworthy", results.tapworthy),
      setProbeRow("Flipkart", results.flipkart)
    ];
    const summary = summaryOverride || states.map((state, index) => `${["Telegram", "Tapworthy", "Flipkart"][index]}: ${state.text} (${state.freshness})`).join(" · ");
    panel?.classList.remove("gcx-checking");
    monitorHistory.push({
      cycle: number,
      at,
      time: new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      productUrl: cfg.productWatch?.url || "",
      summary
    });
    monitorHistory = monitorHistory.slice(-MAX_MONITOR_HISTORY);
    try { sessionStorage.setItem(MONITOR_HISTORY_KEY, JSON.stringify(monitorHistory)); } catch (_) { /* history remains available for this page */ }
    const watchUrl = cfg.productWatch?.url;
    if (watchUrl) {
      const next = { ...watchStatuses, [watchUrl]: { checkedAt: at, summary: summary.slice(0, 220) } };
      watchStatuses = next;
      store.set({ gcxWatchStatuses: next }).catch(() => undefined);
    }
    renderMonitorHistory();
    renderWatchedProducts();
  }

  function updateCheckAge() {
    const meta = panel?.querySelector("#gcx-cycle-meta");
    if (!meta || !lastCheckAt) return;
    const seconds = Math.max(0, Math.floor((Date.now() - lastCheckAt) / 1000));
    meta.textContent = `Cycle ${monitorCycle.toLocaleString()} · checked ${seconds < 2 ? "just now" : `${seconds}s ago`}`;
  }

  function resetMonitorHistory() {
    monitorHistory = [];
    monitorCycle = 0;
    lastCheckAt = 0;
    historyExpanded = false;
    try { sessionStorage.setItem(MONITOR_HISTORY_KEY, "[]"); } catch (_) { /* ignore unavailable storage */ }
    const meta = panel?.querySelector("#gcx-cycle-meta");
    if (meta) meta.textContent = "Waiting for first check";
    for (const source of ["telegram", "tapworthy", "flipkart"]) {
      const row = panel?.querySelector(`[data-source="${source}"]`);
      if (!row) continue;
      row.querySelector(".gcx-probe-result").textContent = "Waiting for check";
      row.querySelector(".gcx-freshness").textContent = "—";
      row.dataset.kind = "neutral";
    }
    renderMonitorHistory();
  }
  const currentProductUrl = () => location.href.split(/[?#]/)[0];
  function watchMatchesCurrentPage(watch) {
    if (!watch || !/\/p\//i.test(location.pathname)) return false;
    if (watch.url === currentProductUrl()) return true;
    const pageProductId = productIdFromUrl(location.href);
    return Boolean(watch.productId && pageProductId && watch.productId === pageProductId);
  }

  function visible(el) {
    if (!el || !el.isConnected || el.getAttribute("aria-hidden") === "true") return false;
    const style = getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && el.getClientRects().length > 0;
  }

  function make(tag, className, label) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (label != null) el.textContent = label;
    return el;
  }

  function applyPanelPosition(position, expanded = false) {
    if (!panel || !position || !Number.isFinite(Number(position.x)) || !Number.isFinite(Number(position.y))) return;
    const rect = panel.getBoundingClientRect();
    const maxLeft = Math.max(0, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(0, window.innerHeight - rect.height - 8);
    const left = Math.min(maxLeft, Math.max(8, 8 + Number(position.x) * Math.max(0, window.innerWidth - 64)));
    const top = Math.min(maxTop, Math.max(8, 8 + Number(position.y) * Math.max(0, window.innerHeight - 64)));
    panel.style.setProperty("right", "auto", "important");
    panel.style.setProperty("bottom", "auto", "important");
    panel.style.setProperty("left", `${left}px`, "important");
    panel.style.setProperty("top", `${top}px`, "important");
  }

  function enablePanelDragging(button) {
    let drag = null;
    button.addEventListener("pointerdown", event => {
      if (!event.isPrimary || event.button !== 0) return;
      const rect = panel.getBoundingClientRect();
      drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, moved: false };
      button.setPointerCapture(event.pointerId);
    });
    button.addEventListener("pointermove", event => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      const left = Math.min(window.innerWidth - panel.offsetWidth - 8, Math.max(8, drag.left + dx));
      const top = Math.min(window.innerHeight - panel.offsetHeight - 8, Math.max(8, drag.top + dy));
      panel.style.setProperty("right", "auto", "important");
      panel.style.setProperty("bottom", "auto", "important");
      panel.style.setProperty("left", `${left}px`, "important");
      panel.style.setProperty("top", `${top}px`, "important");
    });
    const finish = event => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      if (drag.moved) {
        const maxLeft = Math.max(1, window.innerWidth - panel.offsetWidth - 16);
        const maxTop = Math.max(1, window.innerHeight - panel.offsetHeight - 16);
        cfg.panelPosition = {
          x: Math.min(1, Math.max(0, (panel.offsetLeft - 8) / maxLeft)),
          y: Math.min(1, Math.max(0, (panel.offsetTop - 8) / maxTop))
        };
        store.set({ panelPosition: cfg.panelPosition }).catch(() => undefined);
        suppressCollapsedClick = true;
        setTimeout(() => { suppressCollapsedClick = false; }, 0);
      }
      drag = null;
    };
    button.addEventListener("pointerup", finish);
    button.addEventListener("pointercancel", finish);
    window.addEventListener("resize", () => applyPanelPosition(cfg.panelPosition, !panel?.classList.contains("gcx-minimized")));
  }

  function refreshSharedRule() {
    if (!panel) return;
    panel.querySelector("#gcx-rule-mode").textContent = cfg.autoSubmit
      ? "Place qualifying orders automatically"
      : "Prepare checkout for your review";
    panel.querySelector("#gcx-rule-limit").textContent =
      "Gift card only · Up to ₹" + Number(cfg.maxOrderValue).toLocaleString("en-IN") + " per order";
  }

  function renderPanel() {
    panel = document.createElement("aside");
    panel.id = "gcx-panel";
    panel.setAttribute("aria-label", "SuperCoin deal assistant");
    panel.innerHTML = `
      <button type="button" class="gcx-collapsed" aria-label="Open SuperCoin Assist" title="Open SuperCoin Assist"><span aria-hidden="true">S</span></button>
      <div class="gcx-head">
        <div class="gcx-brand"><span class="gcx-mark">S</span><div><strong>SuperCoin Assist</strong><small>Flipkart deal checkout</small></div></div>
        <button type="button" class="gcx-close" aria-label="Collapse to floating icon" title="Collapse to floating icon">−</button>
      </div>
      <div class="gcx-status" id="gcx-status" data-kind="neutral" role="status" aria-live="polite"><span class="gcx-pulse"></span><span class="gcx-status-text">Ready when you are</span></div>
      <section class="gcx-rule" aria-label="Shared watchlist rule">
        <small>SHARED WATCHLIST RULE</small>
        <strong id="gcx-rule-mode"></strong>
        <div id="gcx-rule-limit"></div>
        <p>Applies to all current and future watched products.</p>
        <details id="gcx-rule-editor"><summary>Edit shared rule</summary>
      <label class="gcx-toggle gcx-auto-toggle"><span><b>Place orders automatically</b><small>Off means you confirm each order on the payment page</small></span><input type="checkbox" id="gcx-auto"><i></i></label>
        <label class="gcx-number"><span>Maximum per order</span><span>₹ <input id="gcx-cap" type="number" min="1" step="1" inputmode="numeric"></span></label>
          <button type="button" class="gcx-primary" id="gcx-save-rule">Save for all watched products</button>
          <button type="button" class="gcx-text-button" id="gcx-cancel-rule">Cancel</button>
        </details>
      </section>
      <section class="gcx-current"><small id="gcx-product-label">CURRENT PRODUCT</small><div id="gcx-product">No product selected</div><button type="button" class="gcx-primary" id="gcx-watch-product">Add this product</button></section>
      <label class="gcx-toggle gcx-monitor-toggle"><span><b>Monitoring</b><small id="gcx-monitor-hint">Pause all watch checks</small></span><input type="checkbox" id="gcx-monitoring"><i></i></label>
      <section class="gcx-watched-list" aria-label="All watched products"><div class="gcx-section-heading"><strong>Watched products</strong><span id="gcx-watch-count">0</span></div><div id="gcx-watch-items" class="gcx-watch-items"></div></section>
      <button type="button" class="gcx-secondary gcx-catalogue-open" id="gcx-catalogue-open">Browse Tapworthy deals</button>
      <section class="gcx-catalogue" id="gcx-catalogue" hidden aria-label="Tapworthy deal catalogue">
        <div class="gcx-section-heading"><strong>Add from Tapworthy</strong><button type="button" class="gcx-text-button" id="gcx-catalogue-close">Close</button></div>
        <p class="gcx-catalogue-note">Select deals to watch. Flipkart product tabs will open in the background, one per selected product.</p>
        <input class="gcx-catalogue-search" id="gcx-catalogue-search" type="search" placeholder="Search deals" autocomplete="off" aria-label="Search Tapworthy deals">
        <div class="gcx-catalogue-actions"><button type="button" class="gcx-text-button" id="gcx-catalogue-all">Select visible</button><button type="button" class="gcx-text-button" id="gcx-catalogue-clear">Clear</button><span id="gcx-catalogue-count"></span></div>
        <div class="gcx-catalogue-list" id="gcx-catalogue-list" role="group" aria-label="Available deals"></div>
        <button type="button" class="gcx-primary" id="gcx-catalogue-start" disabled>Add selected products</button>
      </section>
      <section class="gcx-live" aria-label="Live availability checks">
        <div class="gcx-section-heading"><strong>Live checks</strong><span class="gcx-live-dot" aria-hidden="true"></span></div>
        <div class="gcx-cycle-meta" id="gcx-cycle-meta">Waiting for first check</div>
        <div class="gcx-probes">
          <div class="gcx-probe" data-source="telegram"><span class="gcx-probe-icon gcx-telegram-icon" aria-hidden="true">➤</span><span class="gcx-probe-copy"><b>Telegram</b><small class="gcx-probe-result">Waiting for check</small></span><span class="gcx-freshness">—</span></div>
          <div class="gcx-probe" data-source="tapworthy"><span class="gcx-probe-icon gcx-tapworthy-icon" aria-hidden="true">T</span><span class="gcx-probe-copy"><b>Tapworthy</b><small class="gcx-probe-result">Waiting for check</small></span><span class="gcx-freshness">—</span></div>
          <div class="gcx-probe" data-source="flipkart"><span class="gcx-probe-icon gcx-flipkart-icon" aria-hidden="true">f</span><span class="gcx-probe-copy"><b>Flipkart availability</b><small class="gcx-probe-result">Waiting for check</small></span><span class="gcx-freshness">—</span></div>
        </div>
      </section>
      <section class="gcx-history" aria-label="Recent availability checks">
        <div class="gcx-section-heading"><strong>Recent checks</strong><button type="button" class="gcx-text-button" id="gcx-history-clear">Clear</button></div>
        <div class="gcx-history-list" id="gcx-history-list" aria-live="polite"></div>
        <button type="button" class="gcx-text-button gcx-history-more" id="gcx-history-more" hidden>Show all</button>
      </section>
      <div id="gcx-deals" class="gcx-deals"></div>
      <details class="gcx-settings"><summary>Last checkout attempt per product</summary><div id="gcx-attempts"></div></details>
      <details class="gcx-settings"><summary>Checkout settings</summary>
        <label class="gcx-toggle"><span><b>Auto-apply SuperCoin benefit</b><small>Apply the product’s SuperCoin benefit before checkout</small></span><input type="checkbox" id="gcx-product-offer"><i></i></label>
        <label class="gcx-toggle"><span><b>Auto-apply other product offers</b><small>Apply a single clearly labeled product discount or coupon</small></span><input type="checkbox" id="gcx-other-product-offers"><i></i></label>
        <label class="gcx-toggle"><span><b>Auto-apply checkout coupon</b><small>Only when one Apply action is unambiguous</small></span><input type="checkbox" id="gcx-coupon"><i></i></label>
        <label class="gcx-toggle"><span><b>Sound when checkout needs attention</b></span><input type="checkbox" id="gcx-sound"><i></i></label>
        <label class="gcx-toggle"><span><b>Watch wishlist too</b><small>Show available SuperCoin offers</small></span><input type="checkbox" id="gcx-wishlist"><i></i></label>
      </details>
      <div class="gcx-foot">Gift Card only · Tapworthy gets product IDs; Flipkart checks delivery PINs</div>`;
    document.body.appendChild(panel);
    applyPanelPosition(cfg.panelPosition);
    statusEl = panel.querySelector("#gcx-status");
    detailsEl = panel.querySelector("#gcx-product");
    dealsEl = panel.querySelector("#gcx-deals");

    renderAttempts();
    const sound = panel.querySelector("#gcx-sound");
    sound.checked = cfg.attentionSound;
    sound.onchange = () => store.set({attentionSound: sound.checked});
    const auto = panel.querySelector("#gcx-auto");
    const productOffer = panel.querySelector("#gcx-product-offer");
    const otherOffers = panel.querySelector("#gcx-other-product-offers");
    otherOffers.checked = cfg.autoApplyOtherProductOffers === true;
    otherOffers.onchange = () => store.set({ autoApplyOtherProductOffers: otherOffers.checked });
    const coupon = panel.querySelector("#gcx-coupon");
    const cap = panel.querySelector("#gcx-cap");
    const wishlist = panel.querySelector("#gcx-wishlist");
    const monitoring = panel.querySelector("#gcx-monitoring");
    panel.querySelector("#gcx-history-clear").addEventListener("click", () => {
      monitorHistory = [];
      historyExpanded = false;
      try { sessionStorage.setItem(MONITOR_HISTORY_KEY, "[]"); } catch (_) { /* ignore unavailable storage */ }
      renderMonitorHistory();
    });
    panel.querySelector("#gcx-history-more").addEventListener("click", () => {
      historyExpanded = !historyExpanded;
      renderMonitorHistory();
    });
    auto.checked = cfg.autoSubmit === true;
    productOffer.checked = cfg.autoApplyProductOffer !== false;
    coupon.checked = cfg.autoApplyCoupon !== false;
    cap.value = cfg.maxOrderValue;
    wishlist.checked = cfg.wishlistWatch === true;
    monitoring.checked = cfg.monitoringEnabled !== false;
    panel.querySelector(".gcx-close").addEventListener("click", () => {
      panel.classList.add("gcx-minimized");
      applyPanelPosition(cfg.panelPosition, true);
    });
    const collapsedButton = panel.querySelector(".gcx-collapsed");
    collapsedButton.addEventListener("click", () => {
      if (suppressCollapsedClick) {
        suppressCollapsedClick = false;
        return;
      }
      panel.classList.remove("gcx-minimized");
      applyPanelPosition(cfg.panelPosition, true);
    });
    enablePanelDragging(collapsedButton);
    panel.querySelector("#gcx-watch-product").addEventListener("click", toggleProductWatch);
    monitoring.addEventListener("change", async () => {
      cfg.monitoringEnabled = monitoring.checked;
      await store.set({ monitoringEnabled: cfg.monitoringEnabled });
      renderMonitoringPower();
      setStatus(cfg.monitoringEnabled
        ? "Monitoring resumed. Checking watched products…"
        : "Monitoring paused. Your watched products and settings are saved.", cfg.monitoringEnabled ? "watching" : "neutral");
    });
    bindCataloguePicker();
    refreshSharedRule();
    const editor = panel.querySelector("#gcx-rule-editor");
    editor.addEventListener("toggle", () => {
      auto.checked = !!cfg.autoSubmit;
      cap.value = cfg.maxOrderValue;
      cap.setCustomValidity("");
    });
    panel.querySelector("#gcx-cancel-rule").onclick = () => { editor.open = false; };
    panel.querySelector("#gcx-save-rule").onclick = async () => {
      const limit = Number(cap.value);
      cap.setCustomValidity(Number.isSafeInteger(limit) && limit > 0 ? "" : "Enter a positive whole-rupee limit.");
      if (!cap.reportValidity()) return;
      const rule = { autoSubmit: auto.checked, maxOrderValue: limit };
      try {
        await chrome.storage.local.set(rule);
        Object.assign(cfg, rule);
        refreshSharedRule();
        editor.open = false;
        setStatus("Shared rule saved for all watched products.", "neutral");
      } catch (_) {
        setStatus("Could not save the shared rule. Try again.", "blocked");
      }
    };
    productOffer.addEventListener("change", async () => {
      cfg.autoApplyProductOffer = productOffer.checked;
      await store.set({ autoApplyProductOffer: cfg.autoApplyProductOffer });
      setStatus(cfg.autoApplyProductOffer
        ? "Product SuperCoin benefit auto-apply is on."
        : "SuperCoin benefit auto-apply is off.", "neutral");
    });
    coupon.addEventListener("change", async () => {
      cfg.autoApplyCoupon = coupon.checked;
      await store.set({ autoApplyCoupon: cfg.autoApplyCoupon });
    });
    wishlist.addEventListener("change", async () => {
      cfg.wishlistWatch = wishlist.checked;
      await store.set({ wishlistWatch: cfg.wishlistWatch });
      startMonitoring();
    });
    refreshPanelProduct();
    renderMonitorHistory();
    renderMonitoringPower();
  }

  function renderMonitoringPower() {
    const input = panel?.querySelector("#gcx-monitoring");
    const hint = panel?.querySelector("#gcx-monitor-hint");
    if (input) input.checked = cfg.monitoringEnabled !== false;
    if (hint) hint.textContent = cfg.monitoringEnabled !== false ? "Pause all watch checks" : "Paused · watches are saved";
    panel?.classList.toggle("gcx-paused", cfg.monitoringEnabled === false);
  }

  function bindCataloguePicker() {
    const picker = panel?.querySelector("#gcx-catalogue");
    const search = panel?.querySelector("#gcx-catalogue-search");
    const list = panel?.querySelector("#gcx-catalogue-list");
    if (!picker || !search || !list) return;
    panel.querySelector("#gcx-catalogue-open").addEventListener("click", () => {
      picker.hidden = false;
      selectedCatalogueIds.clear();
      renderCataloguePicker();
      if (!catalogueWatches.length && !catalogueLoading) loadCatalogue();
      search.focus();
    });
    panel.querySelector("#gcx-catalogue-close").addEventListener("click", () => { picker.hidden = true; });
    search.addEventListener("input", renderCataloguePicker);
    panel.querySelector("#gcx-catalogue-all").addEventListener("click", () => {
      for (const watch of visibleCatalogueWatches()) {
        if (!cfg.productWatches.some(item => item.productId === watch.productId)) selectedCatalogueIds.add(watch.productId);
      }
      renderCataloguePicker();
    });
    panel.querySelector("#gcx-catalogue-clear").addEventListener("click", () => {
      selectedCatalogueIds.clear();
      renderCataloguePicker();
    });
    list.addEventListener("change", event => {
      const input = event.target;
      if (!input.matches("input[data-product-id]")) return;
      if (input.checked) selectedCatalogueIds.add(input.dataset.productId);
      else selectedCatalogueIds.delete(input.dataset.productId);
      renderCataloguePicker();
    });
    panel.querySelector("#gcx-catalogue-start").addEventListener("click", addSelectedCatalogueWatches);
  }

  async function loadCatalogue() {
    catalogueLoading = true;
    renderCataloguePicker();
    const list = panel?.querySelector("#gcx-catalogue-list");
    try {
      const response = await store.fetchCatalogue();
      if (!response?.ok) throw new Error(response?.error || "Could not load Tapworthy deals.");
      catalogueWatches = Array.isArray(response.watches) ? response.watches : [];
      renderCataloguePicker();
    } catch (error) {
      if (list) {
        list.replaceChildren();
        list.appendChild(make("div", "gcx-catalogue-empty", error?.message || "Could not load Tapworthy deals."));
      }
    } finally {
      catalogueLoading = false;
      renderCataloguePicker();
    }
  }

  function visibleCatalogueWatches() {
    const query = String(panel?.querySelector("#gcx-catalogue-search")?.value || "").trim().toLowerCase();
    return catalogueWatches.filter(watch => !query || `${watch.title} ${watch.productId}`.toLowerCase().includes(query));
  }

  function renderCataloguePicker() {
    const list = panel?.querySelector("#gcx-catalogue-list");
    const count = panel?.querySelector("#gcx-catalogue-count");
    const start = panel?.querySelector("#gcx-catalogue-start");
    if (!list || !count || !start) return;
    list.replaceChildren();
    if (catalogueLoading) {
      list.appendChild(make("div", "gcx-catalogue-empty", "Loading Tapworthy deals…"));
    } else if (!catalogueWatches.length) {
      list.appendChild(make("div", "gcx-catalogue-empty", "No deals are available in the catalogue."));
    } else {
      const matches = visibleCatalogueWatches();
      if (!matches.length) list.appendChild(make("div", "gcx-catalogue-empty", "No deals match that search."));
      for (const watch of matches) {
        const alreadyWatching = cfg.productWatches.some(item => item.productId === watch.productId);
        const row = make("label", "gcx-catalogue-item");
        const input = document.createElement("input");
        input.type = "checkbox";
        input.dataset.productId = watch.productId;
        input.checked = alreadyWatching || selectedCatalogueIds.has(watch.productId);
        input.disabled = alreadyWatching;
        const copy = make("span", "gcx-catalogue-copy");
        const title = make("b", "", watch.title);
        const meta = make("small", "", alreadyWatching ? "Already watching" : watch.productId);
        copy.append(title, meta);
        row.append(input, copy);
        list.appendChild(row);
      }
    }
    const selectedCount = selectedCatalogueIds.size;
    count.textContent = `${selectedCount} selected`;
    start.disabled = selectedCount === 0 || catalogueLoading;
    start.textContent = selectedCount ? `Add selected products · ${selectedCount}` : "Add selected products";
  }

  async function addSelectedCatalogueWatches() {
    const selected = catalogueWatches.filter(watch => selectedCatalogueIds.has(watch.productId));
    if (!selected.length || catalogueLoading) return;
    if (selected.length >= 10 && !window.confirm(`This will open ${selected.length} Flipkart product tabs in the background. Continue?`)) return;
    const start = panel?.querySelector("#gcx-catalogue-start");
    if (start) { start.disabled = true; start.textContent = "Adding watches…"; }
    const mutation = await store.mutateWatch("addMany", selected);
    if (!mutation?.ok) {
      setStatus(mutation?.error || "Could not add the selected watches.", "blocked");
      renderCataloguePicker();
      return;
    }
    cfg.productWatches = normalizeProductWatches(mutation.watches);
    const tabs = await store.openWatchTabs(selected);
    selectedCatalogueIds.clear();
    renderWatchedProducts();
    renderCataloguePicker();
    setStatus(tabs?.ok
      ? `Watching ${selected.length} selected product${selected.length === 1 ? "" : "s"}. Product tabs opened in the background.`
      : `Watches were saved, but product tabs could not be opened: ${tabs?.error || "open the product pages manually"}.`, tabs?.ok ? "watching" : "blocked");
  }

  function refreshPanelProduct() {
    const watching = cfg.productWatch;
    const currentPageTitle = /\/p\//i.test(location.pathname) ? text(document.querySelector("h1")) : "";
    if (detailsEl) detailsEl.textContent = watching?.title || (cfg.wishlistWatch && !currentPageTitle ? "Wishlist offers" : currentPageTitle || "No product selected");
    const label = panel?.querySelector("#gcx-product-label");
    if (label) label.textContent = watching ? "ACTIVE ON THIS TAB" : "CURRENT PRODUCT";
    const button = panel?.querySelector("#gcx-watch-product");
    if (button) {
      if (/\/p\//i.test(location.pathname)) {
        button.textContent = cfg.productWatches.some(item => watchMatchesCurrentPage(item)) ? "Stop watching this product" : "Add this product";
      } else if (watching) button.textContent = "Stop watching selected product";
      else button.textContent = "Open a product page to watch";
      button.disabled = !/\/p\//i.test(location.pathname) && !watching;
    }
    renderWatchedProducts();
  }

  function renderWatchedProducts() {
    const list = panel?.querySelector("#gcx-watch-items");
    const section = panel?.querySelector(".gcx-watched-list");
    const count = panel?.querySelector("#gcx-watch-count");
    if (!list || !section || !count) return;
    const watches = normalizeProductWatches(cfg.productWatches);
    cfg.productWatches = watches;
    count.textContent = String(watches.length);
    section.hidden = false;
    list.replaceChildren();
    if (!watches.length) list.appendChild(make("small", "gcx-watch-active", "No products added yet."));
    for (const watch of watches) {
      const row = make("div", "gcx-watch-item");
      const title = make("span", "gcx-watch-title", watch.title);
      const status = watchStatuses[watch.url];
      const age = status?.checkedAt ? `${Math.max(0, Math.floor((Date.now() - status.checkedAt) / 1000))}s ago` : cfg.monitoringEnabled === false ? "Paused" : "Waiting";
      const active = make("small", "gcx-watch-active", cfg.productWatch?.url === watch.url ? `This tab · ${age}` : age);
      active.title = status?.summary || (cfg.monitoringEnabled === false ? "Monitoring paused" : "Waiting for first check");
      const remove = make("button", "gcx-watch-remove", "×");
      remove.type = "button";
      remove.setAttribute("aria-label", `Stop watching ${watch.title}`);
      remove.title = "Stop watching this product";
      remove.addEventListener("click", () => removeWatchedProduct(watch.url));
      row.append(title, active, remove);
      list.appendChild(row);
    }
  }

  function clearWatchContext(url, force = false) {
    if (cfg.productWatch?.url !== url && !force) return;
    if (cfg.productWatch?.url === url) cfg.productWatch = null;
    sessionStorage.removeItem(ACTIVE_WATCH_KEY);
    clearObservedOrderTotal();
    clearVerifiedAddress();
    clearVerifiedProduct();
    for (const key of ["gcx-checkout-started", CHECKOUT_FAILURE_KEY, CHECKOUT_ATTEMPTS_KEY,
      "gcx-restock-refresh-at", "gcx-payment-navigation-attempt-product", "gcx-submit-attempt-product",
      "gcx-giftcard-attempt-product", GIFT_CARD_ATTEMPT_COUNT_KEY, "gcx-coupon-attempt-product",
      "gcx-supercoin-apply-attempt-product"]) sessionStorage.removeItem(key);
    resetMonitorHistory();
  }

  async function removeWatchedProduct(url) {
    const wasActive = cfg.productWatch?.url === url;
    const result = await store.mutateWatch("remove", url);
    if (!result?.ok) {
      setStatus(result?.error || "Could not stop watching this product.", "blocked");
      return;
    }
    cfg.productWatches = normalizeProductWatches(result.watches);
    if (wasActive) clearWatchContext(url, true);
    refreshPanelProduct();
    startMonitoring();
    setStatus(`Stopped watching ${cfg.productWatches.length ? "this product" : "all products"}.`);
  }

  async function toggleProductWatch() {
    const path = location.pathname;
    if (!/\/p\//i.test(path)) {
      if (cfg.productWatch) await removeWatchedProduct(cfg.productWatch.url);
      else setStatus("Open a product page to start watching it.", "blocked");
      return;
    }
    const url = currentProductUrl();
    const existing = cfg.productWatches.find(item => watchMatchesCurrentPage(item));
    if (existing) {
      await removeWatchedProduct(existing.url);
      return;
    }
    const title = text(document.querySelector("h1"));
    if (!title) {
      setStatus("Could not verify the product title. Watch was not started.", "blocked");
      return;
    }
    const watch = {
      url,
      title: title.slice(0, 140),
      productId: productIdFromUrl(location.href),
      listingId: listingIdFromUrl(location.href)
    };
    cfg.productWatch = watch;
    sessionStorage.setItem(ACTIVE_WATCH_KEY, watch.url);
    resetMonitorHistory();
    clearObservedOrderTotal();
    clearVerifiedAddress();
    clearVerifiedProduct();
    sessionStorage.removeItem("gcx-checkout-started");
    sessionStorage.removeItem(CHECKOUT_FAILURE_KEY);
    sessionStorage.removeItem(CHECKOUT_ATTEMPTS_KEY);
    sessionStorage.removeItem("gcx-restock-refresh-at");
    sessionStorage.removeItem("gcx-payment-navigation-attempt-product");
    observedOrderTotal = null;
    sessionStorage.removeItem("gcx-submit-attempt-product");
    sessionStorage.removeItem("gcx-giftcard-attempt-product");
    sessionStorage.removeItem(GIFT_CARD_ATTEMPT_COUNT_KEY);
    sessionStorage.removeItem("gcx-coupon-attempt-product");
    sessionStorage.removeItem("gcx-supercoin-apply-attempt-product");
    sessionStorage.removeItem("gcx-other-offer-attempt");
    const result = await store.mutateWatch("add", watch);
    if (!result?.ok) {
      cfg.productWatch = null;
      sessionStorage.removeItem(ACTIVE_WATCH_KEY);
      refreshPanelProduct();
      setStatus(result?.error || "Could not start watching this product.", "blocked");
      return;
    }
    cfg.productWatches = normalizeProductWatches(result.watches);
    refreshPanelProduct();
    setStatus("Watching this product for availability and SuperCoin offers.", "watching");
    startMonitoring();
  }

  function parsePrice(value) {
    const match = String(value || "").replace(/,/g, "").match(/₹\s*(\d+(?:\.\d{1,2})?)/);
    return match ? Number(match[1]) : null;
  }

  function hasSuperCoinOffer(value) {
    const summary = String(value || "");
    if (!/super\s*coins?/i.test(summary)) return false;
    return /(100\s*%\s*super\s*coins?|pay\s*with\s*super\s*coins?|super\s*coins?\s*only|up\s*to\s*\d+\s*%[^.]{0,60}super\s*coins?|super\s*coins?\s*(?:benefit|offer)[^.₹]{0,60}₹\s*[\d,]+(?:\.\d{1,2})?[^.]{0,24}\boff\b|save\s+(?:extra\s+)?₹\s*[\d,]+(?:\.\d{1,2})?\s*off[^.]{0,60}(?:using|with|via)[^.]{0,30}super\s*coins?)/i.test(summary);
  }

  function scanWishlist() {
    const seen = new Set();
    const deals = [];
    for (const link of document.querySelectorAll('a[href*="/p/"]')) {
      const url = link.href.split(/[?#]/)[0];
      if (seen.has(url)) continue;
      let card = link;
      for (let i = 0; i < 7 && card.parentElement; i++) {
        card = card.parentElement;
        const candidate = text(card);
        if (candidate.length > 30 && candidate.length < 900 && /super\s*coins?/i.test(candidate)) break;
      }
      const summary = text(card);
      if (!hasSuperCoinOffer(summary)) continue;
      if (/out of stock|sold out|currently unavailable/i.test(summary)) continue;
      seen.add(url);
      deals.push({ url, title: text(link).slice(0, 90) || "SuperCoin deal", price: parsePrice(summary) });
    }
    return deals;
  }

  function addDealRow(deal) {
    const row = make("div", "gcx-deal");
    const title = make("span", "gcx-deal-title", deal.title + (deal.price ? ` · ₹${deal.price}` : ""));
    const open = make("button", "gcx-small", "Open");
    open.type = "button";
    open.addEventListener("click", async () => {
      sessionStorage.setItem(PENDING_WATCH_KEY, deal.url);
      location.href = deal.url;
    });
    row.append(title, open);
    dealsEl.appendChild(row);
  }

  async function sendNotification(title, message) {
    try { await chrome.runtime.sendMessage({ type: "notify", title, message }); } catch (_) { /* Notifications are optional. */ }
  }

  function wishlistTick() {
    if (!cfg.wishlistWatch || !/\/wishlist/i.test(location.pathname)) return;
    const deals = scanWishlist();
    dealsEl.replaceChildren();
    deals.forEach(addDealRow);
    setStatus(deals.length ? `${deals.length} deal${deals.length === 1 ? "" : "s"} found in your wishlist.` : "Watching wishlist for eligible SuperCoin offers.", deals.length ? "ready" : "watching");
    const key = deals.map(deal => `${deal.url}:${deal.price ?? ""}`).sort().join("|");
    const oldKey = sessionStorage.getItem("gcx-wishlist-key") || "";
    if (key && key !== oldKey) {
      sessionStorage.setItem("gcx-wishlist-key", key);
      sendNotification("SuperCoin deal found", deals.map(deal => deal.title).slice(0, 3).join(", "));
    } else if (!key && oldKey) {
      sessionStorage.removeItem("gcx-wishlist-key");
    }
  }

  function productOfferSection(title) {
    const heading = document.querySelector("h1");
    let node = heading;
    for (let depth = 0; node && depth < 10; depth++, node = node.parentElement) {
      const summary = text(node);
      // Flipkart's product details and SuperCoin card sit in separate columns
      // on some layouts. Their shared product container can exceed the former
      // 6,000-character cutoff. The H1 identity is verified before this helper,
      // so use the nearest bounded ancestor that contains the offer instead of
      // requiring the full title text to be repeated inside that container.
      if (summary.length > 50000) break;
      if (hasSuperCoinOffer(summary)) return { element: node, text: summary };
    }
    return null;
  }

  function findSuperCoinBenefitAction(scope) {
    const matchingLabels = [...scope.querySelectorAll("div, span, p, strong, b, label")]
      .filter(el => visible(el) && /super\s*coins?\s*benefit/i.test(text(el)) && text(el).length <= 100);
    const labels = matchingLabels.filter(el => !matchingLabels.some(other => other !== el && el.contains(other)));
    if (labels.length > 1) return { state: "ambiguous" };
    if (!labels.length) return { state: "not-required" };

    const exactActions = (root, action) => {
      const candidates = [...root.querySelectorAll("button, a, [role='button'], div, span")]
        .filter(el => visible(el) && text(el).toLowerCase() === action.toLowerCase());
      return candidates.filter(el => ![...el.children].some(child => visible(child) && text(child).toLowerCase() === action.toLowerCase()));
    };

    let node = labels[0];
    for (let depth = 0; node && depth < 7 && scope.contains(node); depth++, node = node.parentElement) {
      const summary = text(node);
      if (summary.length > 800) break;
      if (!/super\s*coins?\s*benefit/i.test(summary) || !hasSuperCoinOffer(summary)) continue;
      if (window.GCXCheckout.productDiscountKind(summary.replace(/super\s*coins?\s*benefit/gi, ""), "") === "discount") return { state: "ambiguous" };
      const apply = exactActions(node, "Apply");
      if (apply.length === 1) return { state: "needs-apply", element: apply[0] };
      if (apply.length > 1) return { state: "ambiguous" };
      const remove = exactActions(node, "Remove");
      if (remove.length === 1 || /\bapplied\b/i.test(summary)) return { state: "applied" };
      if (remove.length > 1) return { state: "ambiguous" };
    }
    return { state: "not-required" };
  }

  function offerLabels(root, pattern) {
    const nodes = [...root.querySelectorAll("div,span,p,button,[role=button]")].filter(el =>
      !el.closest("#gcx-panel") && pattern.test(text(el)) && visible(el));
    return nodes.filter(el => !nodes.some(other => other !== el && el.contains(other)));
  }

  function couponDrawerOffers() {
    const titles = offerLabels(document, /^coupons$/i);
    if (titles.length !== 1) return [];
    for (let box = titles[0].parentElement; box && box !== document.body; box = box.parentElement) {
      if (box.querySelector("h1,#gcx-panel") || text(box).length > 1800) break;
      const actions = offerLabels(box, /^(apply|applied|remove)$/i);
      if (!actions.length) continue;
      const amounts = offerLabels(box, /^₹[\d,]+(?:\.\d+)?\s*off$/i);
      if (actions.length !== 1 || amounts.length !== 1 ||
          window.GCXCheckout.productDiscountKind("Coupon " + text(box)) !== "discount") return [];
      return [{action: actions[0], label: text(actions[0]).toLowerCase(), key: "coupon:" + text(amounts[0]).replace(/\s+/g, "").toLowerCase()}];
    }
    return [];
  }

  function couponEntry() {
    const entries = offerLabels(document, /^₹[\d,]+(?:\.\d+)?\s*off\s+with coupon$/i);
    return entries.length === 1 ? entries[0] : null;
  }

  function otherProductOffers() {
    const heading = document.querySelector("h1");
    let scope = heading?.parentElement;
    while (scope && scope !== document.body) {
      if (scope.querySelector("#gcx-panel") || text(scope).length > 50000) break;
      const matches = [];
      const selector = "button, [role=button], a, div, span";
      for (const action of scope.querySelectorAll(selector)) {
        const label = text(action).toLowerCase();
        if (!["apply", "applied", "remove"].includes(label) || !visible(action) ||
            action.matches(":disabled,[aria-disabled=true]") ||
            [...action.children].some(child => text(child).toLowerCase() === label)) continue;
        let row = action.parentElement;
        while (row && scope.contains(row)) {
          const summary = text(row);
          if (summary.length > 300 || row.querySelector('a[href*="/p/"]')) break;
          const metadata = [...row.querySelectorAll("img")].map(img => img.alt + " " + img.src).join(" ");
          const kind = window.GCXCheckout.productDiscountKind(summary, metadata);
          if (kind === "excluded") break;
          if (kind === "discount") {
            const amount = summary.match(/^coupon offer\s*(₹[\d,]+(?:\.\d+)?\s*off)\s*(?:applied|remove)$/i);
            const key = amount ? "coupon:" + amount[1].replace(/\s+/g, "").toLowerCase() : summary.replace(/\b(?:apply|applied|remove)\b/gi, "").replace(/\s+/g, " ").trim();
            matches.push({ action, label, key });
            break;
          }
          row = row.parentElement;
        }
      }
      if (matches.length) return matches;
      scope = scope.parentElement;
    }
    return [];
  }

  async function applyOtherProductOffer(watch) {
    let pending;
    try { pending = JSON.parse(sessionStorage.getItem("gcx-other-offer-attempt")); } catch (_) {}
    if (pending?.[0] === watch.url) {
      if ([...couponDrawerOffers(), ...otherProductOffers()].some(row => row.key === pending[1] && row.label !== "apply")) return true;
      setStatus("Product discount application is unconfirmed. Review it on Flipkart or turn off other product offers.", "blocked");
      return false;
    }
    let rows = couponDrawerOffers();
    if (!rows.length && couponEntry()) {
      if (!offerLabels(document, /^coupons$/i).length) {
        couponEntry().click();
        await sleep(700);
      }
      rows = couponDrawerOffers();
      if (!rows.length) {
        setStatus("Open the product coupon to review its terms. No combined offers were selected.", "blocked");
        return false;
      }
    }
    if (!rows.length) rows = otherProductOffers();
    if (!rows.some(row => row.label === "apply")) return true;
    if (rows.length !== 1) {
      setStatus("Multiple product offers are available. Choose one on Flipkart or turn off other product offers.", "blocked");
      return false;
    }
    if (!cfg.autoApplyOtherProductOffers || !cfg.monitoringEnabled || !watchMatchesCurrentPage(watch) || cfg.productWatch?.url !== watch.url) return false;
    const row = rows[0];
    const attempt = JSON.stringify([watch.url, row.key]);
    sessionStorage.setItem("gcx-other-offer-attempt", attempt);
    row.action.click();
    await sleep(700);
    const confirmed = [...couponDrawerOffers(), ...otherProductOffers()].some(item => item.key === row.key && item.label !== "apply");
    if (confirmed) { trace("Product discount applied · " + row.key); return true; }
    setStatus("Check whether Flipkart applied the product discount before continuing.", "blocked");
    return false;
  }

  function flipkartUserAgent() {
    const pageUa = window.appEnvironment?.fkUA;
    return typeof pageUa === "string" && pageUa.trim()
      ? pageUa
      : `${navigator.userAgent} FKUA/website/42/website/Desktop`;
  }

  function currentDataCenter() {
    const env = window.appEnvironment || {};
    const id = String(env.dcId || env.dc || env.dataCenterId || "2").trim();
    return /^[A-Za-z0-9-]{1,16}$/.test(id) ? id : "2";
  }

  function dataCenterFromError(status, responseText) {
    if (status !== 406) return "";
    let body;
    try { body = JSON.parse(responseText); } catch (_) { return ""; }
    const code = body?.ERROR_CODE;
    const message = String(body?.ERROR_MESSAGE || "");
    if (String(code) !== "2000" && !/DC Change/i.test(message)) return "";
    const id = body?.RESPONSE?.id || body?.META_INFO?.dcInfo?.id || "";
    return /^[A-Za-z0-9-]{1,16}$/.test(String(id)) ? String(id) : "";
  }

  function hasFlipkartApiError(responseText) {
    const match = String(responseText || "").match(/"ERROR_CODE"\s*:\s*(null|"[^"]*"|-?\d+)/);
    return Boolean(match && match[1] !== "null");
  }

  async function resolveCheckoutListingId(watch, productId) {
    const listingPrefix = /^97[89]\d{10}$/.test(productId) ? "LSTBOK" + productId : "LST" + productId;
    const pageListing = listingIdFromUrl(location.href);
    const known = pageListing?.toUpperCase().startsWith(listingPrefix) ? pageListing : watch.listingId;
    if (new RegExp("^" + listingPrefix + "[A-Z0-9]+$", "i").test(String(known || ""))) return String(known);
    const pageUrl = watch.url === currentProductUrl() ? location.href : watch.url;
    const response = await checkoutFetch(pageUrl, {
      method: "GET",
      credentials: "include",
      headers: { Accept: "text/html", "X-User-Agent": flipkartUserAgent() },
      cache: "no-store"
    });
    if (!response.ok) return "";
    const html = await response.text();
    const matches = [...new Set(html.match(new RegExp("\\b" + listingPrefix + "[A-Z0-9]+\\b", "gi")) || [])];
    return matches.length === 1 ? matches[0] : "";
  }

  async function checkoutFetch(url, options) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } catch (error) {
      if (error?.name === "AbortError") throw new Error("Flipkart checkout request timed out after 15 seconds.");
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function flipkartRomePost(dataCenter, path, body) {
    let dc = dataCenter || "2";
    let lastStatus = 0;
    for (let hop = 0; hop < 3; hop += 1) {
      const response = await checkoutFetch(`https://${dc}.rome.api.flipkart.com${path}`, {
        method: "POST",
        credentials: "include",
        headers: {
          Accept: "*/*",
          "Content-Type": "application/json",
          "X-User-Agent": flipkartUserAgent(),
          Origin: "https://www.flipkart.com",
          Referer: location.href
        },
        body: JSON.stringify(body),
        cache: "no-store"
      });
      const responseText = await response.text();
      if (response.ok) return { ok: true, status: response.status, text: responseText };
      const nextDc = dataCenterFromError(response.status, responseText);
      lastStatus = response.status;
      if (!nextDc || nextDc === dc) return { ok: false, status: response.status, text: responseText };
      dc = nextDc;
    }
    return { ok: false, status: lastStatus, text: "" };
  }

  async function openDirectCheckout(watch, productId) {
    const pid = String(productId || "").trim().toUpperCase();
    if (!/^(?:[A-Z0-9]{16}|97[89]\d{10})$/.test(pid)) return { ok: false, error: "Could not verify the Flipkart product ID." };
    let listingId;
    try {
      listingId = await resolveCheckoutListingId(watch, pid);
    } catch (_) {
      return { ok: false, error: "Could not resolve the Flipkart listing. No checkout was started." };
    }
    if (!/^LST[A-Z0-9]+$/i.test(listingId)) {
      return { ok: false, error: "Could not resolve the Flipkart listing. No checkout was started." };
    }

    const cartContext = {
      [listingId]: {
        productId: pid,
        quantity: 1,
        cashifyDiscountApplied: false,
        vulcanDiscountApplied: false,
        payWithEMISelected: false
      }
    };
    const cart = await flipkartRomePost(currentDataCenter(), "/api/5/cart", {
      cartContext,
      pageType: "ProductPage"
    });
    if (cart.status === 429) return { ok: false, error: "Flipkart rate limited the cart request (429)." };
    if (!cart.ok || hasFlipkartApiError(cart.text)) return { ok: false, error: `Flipkart could not add this product to checkout (${cart.status}).` };

    const checkout = await flipkartRomePost(currentDataCenter(), "/api/5/checkout?infoLevel=order_summary", {
      checkoutType: "PHYSICAL",
      cartRequest: { pageType: "ProductPage", cartContext }
    });
    if (checkout.status === 429 || /"ERROR_CODE"\s*:\s*"?429/.test(checkout.text)) return { ok: false, error: "Flipkart rate limited checkout (429)." };
    if (/not serviceable|cannot be delivered|not deliverable/i.test(parseFlipkartJson(checkout.text)?.ERROR_MESSAGE || "")) return { ok: false, error: "Flipkart could not deliver to the checkout PIN." };
    if (!checkout.ok || hasFlipkartApiError(checkout.text)) {
      const message = String(parseFlipkartJson(checkout.text)?.ERROR_MESSAGE || "");
      if (/out of stock|unavailable|not available for purchase/i.test(message)) {
        return { ok: false, error: "Flipkart says this listing is unavailable for purchase at checkout." };
      }
      return { ok: false, error: `Flipkart could not open checkout (${checkout.status}). Stock was reported before checkout. Confirm availability using Flipkart’s Buy button.` };
    }
    return { ok: true };
  }

  async function productTick() {
    if (productTickRunning || cfg.monitoringEnabled === false) return;
    if (!watchMatchesCurrentPage(cfg.productWatch)) return;
    if (sessionStorage.getItem(CHECKOUT_LOCK_OWN_KEY) === cfg.productWatch.url) {
      await store.releaseCheckout(cfg.productWatch.url);
      sessionStorage.removeItem(CHECKOUT_LOCK_OWN_KEY);
    }
    productTickRunning = true;
    let slotId = "";
    try {
      const slot = await store.requestMonitorSlot(cfg.productWatch.url);
      if (!slot?.granted) return;
      slotId = slot.slotId || "";
      await runProductTick();
    } finally {
      if (slotId) store.finishMonitorSlot(slotId).catch(() => undefined);
      productTickRunning = false;
    }
  }

  async function runProductTick() {
    if (busy || cfg.monitoringEnabled === false) return;
    if (/\/p\//i.test(location.pathname)) {
      const pageWatch = cfg.productWatches.find(item => watchMatchesCurrentPage(item)) || null;
      if (pageWatch && cfg.productWatch?.url !== pageWatch.url) {
        cfg.productWatch = pageWatch;
        sessionStorage.setItem(ACTIVE_WATCH_KEY, pageWatch.url);
        resetMonitorHistory();
        refreshPanelProduct();
      } else if (!pageWatch && !watchMatchesCurrentPage(cfg.productWatch)) {
        cfg.productWatch = null;
        sessionStorage.removeItem(ACTIVE_WATCH_KEY);
        refreshPanelProduct();
      }
    }
    const watch = cfg.productWatch;
    if (!watch || !watchMatchesCurrentPage(watch)) return;
    panel?.classList.add("gcx-checking");
    const cycleMeta = panel?.querySelector("#gcx-cycle-meta");
    if (cycleMeta) cycleMeta.textContent = `Cycle ${(monitorCycle + 1).toLocaleString()} · checking…`;
    // A payment-page product proof belongs only to the checkout transition
    // that created it; discard it if this tab returns to the product page.
    if (verifiedProductFallback || sessionStorage.getItem(VERIFIED_PRODUCT_KEY)) clearVerifiedProduct();
    const failure = window.GCXCheckout.checkoutFailureStatus(
      sessionStorage.getItem(CHECKOUT_FAILURE_KEY), watch.url, Date.now()
    );
    if (failure?.state === "waiting") {
      recordMonitorCycle({ telegram: { skipped: true }, tapworthy: { skipped: true }, flipkart: { skipped: true } }, "Waiting for checkout retry");
      setStatus(`Checkout did not open: ${failure.error} Retrying in ${Math.max(1, Math.ceil(failure.retryInMs / 1000))}s.`, "blocked");
      return;
    }
    if (failure?.state === "retry") {
      sessionStorage.setItem(CHECKOUT_ATTEMPTS_KEY, String(failure.attempts));
      sessionStorage.removeItem(CHECKOUT_FAILURE_KEY);
      sessionStorage.removeItem("gcx-checkout-started");
    } else if (sessionStorage.getItem("gcx-checkout-started") === watch.url) {
      // Old versions left this one-shot marker set after a failed attempt or
      // browser back navigation, suppressing every future checkout attempt.
      sessionStorage.removeItem("gcx-checkout-started");
    }
    const heading = text(document.querySelector("h1"));
    if (!heading || (heading !== watch.title && !heading.startsWith(watch.title))) {
      recordMonitorCycle({ telegram: { skipped: true }, tapworthy: { skipped: true }, flipkart: { skipped: true } }, "Product identity could not be verified");
      setStatus("Product identity changed or could not be verified. Checkout is paused.", "blocked");
      return;
    }
    const productId = productIdFromUrl(location.href, watch.listingId) || watch.productId || "";
    const [telegramResult, availability, sellers] = await Promise.all([
      probeTelegramAvailability(productId),
      probeTapworthyAvailability(productId),
      probeFlipkartSellers(watch, productId)
    ]);
    if (cfg.monitoringEnabled === false || stopped) return;
    const telegram = freshTelegramConfirmation(telegramResult, productId);
    recordMonitorCycle({ telegram, tapworthy: availability, flipkart: sellers });
    const buyNow = window.GCXCheckout.findBuyNowAction();
    const decision = window.GCXCheckout.availabilityDecision({
      telegram,
      tapworthy: availability,
      sellers,
      buyNow: buyNow.state === "found" && !buyNow.element.disabled && buyNow.element.getAttribute("aria-disabled") !== "true"
    });
    if (!decision.available) {
      const telegramState = telegram?.ok
        ? telegram.isBaseline
          ? "Telegram connected; watching for a new matching stock alert. "
          : "No new matching Telegram stock alert. "
        : "Telegram feed could not be checked. ";
      const prefix = availability?.ok && !availability.matched
        ? "Tapworthy's catalogue did not return this product in the latest check. "
        : availability?.matched
          ? "Tapworthy and Flipkart have not confirmed this product yet. "
          : "Tapworthy has no ready match. ";
      const detail = decision.error ? `${decision.error} ` : "";
      setStatus(`${telegramState}${prefix}${detail}Watching availability…`, "watching");
      return;
    }
    const offer = cfg.autoApplyProductOffer ? productOfferSection(watch.title) : null;
    if (cfg.autoApplyProductOffer && !offer) {
      setStatus("Could not match a SuperCoin offer on this product page. Turn off SuperCoin benefit auto-apply to continue without selecting it.", "blocked");
      return;
    }
    if (cfg.autoApplyProductOffer) {
      const benefit = findSuperCoinBenefitAction(offer.element);
      if (benefit.state === "ambiguous") {
        setStatus("More than one SuperCoin benefit action matched. Apply it manually before checkout.", "blocked");
        return;
      }
      if (benefit.state === "needs-apply") {
        const attemptKey = "gcx-supercoin-apply-attempt-product";
        if (sessionStorage.getItem(attemptKey) === watch.url) {
          setStatus("SuperCoin benefit application was not confirmed. Review it in Flipkart before continuing.", "blocked");
          return;
        }
        sessionStorage.setItem(attemptKey, watch.url);
        setStatus("Applying the SuperCoin benefit…", "ready");
        benefit.element.click();
        await sleep(700);
        const updatedOffer = productOfferSection(watch.title);
        const confirmed = updatedOffer ? findSuperCoinBenefitAction(updatedOffer.element) : { state: "missing" };
        if (confirmed.state !== "applied") {
          setStatus("Could not verify the SuperCoin benefit was applied. Review it in Flipkart.", "blocked");
          return;
        }
      }
    }
    if (cfg.autoApplyOtherProductOffers && !(await applyOtherProductOffer(watch))) return;
    if (!watchMatchesCurrentPage(watch) || cfg.productWatch?.url !== watch.url || !cfg.monitoringEnabled) return;
    const previous = sessionStorage.getItem("gcx-product-ready");
    if (previous !== watch.url) {
      sessionStorage.setItem("gcx-product-ready", watch.url);
      sendNotification("Watched product is available", watch.title);
    }
    const started = sessionStorage.getItem("gcx-checkout-started");
    if (started !== watch.url && !busy) {
      sessionStorage.setItem("gcx-checkout-started", watch.url);
      setStatus(`${decision.source} reports this product is available. Opening checkout…`, "ready");
      await beginProductCheckout(watch, availability?.productId || productId, sellers?.pincode);
    }
  }

  async function beginProductCheckout(watch, productId, stockPin) {
    if (busy || cfg.monitoringEnabled === false) return;
    const lock = await store.acquireCheckout(watch.url, watch.title);
    if (!lock?.acquired) {
      setStatus(`Another watched product is already in checkout${lock?.productTitle ? ` (${lock.productTitle})` : ""}. This product will stay on the watch list.`, "watching");
      sessionStorage.removeItem("gcx-checkout-started");
      return;
    }
    if (cfg.monitoringEnabled === false) {
      await store.releaseCheckout(watch.url);
      sessionStorage.removeItem("gcx-checkout-started");
      return;
    }
    busy = true;
    sessionStorage.setItem("gcx-stock-pin:" + watch.url, stockPin || "");
    sessionStorage.removeItem("gcx-attention:" + watch.url);
    sessionStorage.removeItem("gcx-payment-evidence");
    sessionStorage.removeItem("gcx-pin-comparison");
    trace("Opening checkout", true);
    sessionStorage.setItem(CHECKOUT_LOCK_OWN_KEY, watch.url);
    clearObservedOrderTotal();
    clearVerifiedAddress();
    clearVerifiedProduct();
    setStatus("Availability confirmed. Opening Flipkart checkout…", "ready");
    try {
      window.GCXCheckout.rememberProductImage(watch);
      const result = await openDirectCheckout(watch, productId);
      if (cfg.monitoringEnabled === false) {
        await store.releaseCheckout(watch.url);
        sessionStorage.removeItem(CHECKOUT_LOCK_OWN_KEY);
        sessionStorage.removeItem("gcx-checkout-started");
        setStatus("Monitoring was paused before checkout opened. No navigation or order action was taken.", "neutral");
        return;
      }
      if (!result.ok) {
        await store.releaseCheckout(watch.url);
        sessionStorage.removeItem(CHECKOUT_LOCK_OWN_KEY);
        recordCheckoutFailure(watch, result.error || "Could not open Flipkart checkout. Review the cart manually.");
        setStatus(result.error || "Could not open Flipkart checkout. Review the cart manually.", "blocked");
        return;
      }
      sessionStorage.removeItem(CHECKOUT_FAILURE_KEY);
      sessionStorage.removeItem(CHECKOUT_ATTEMPTS_KEY);
      location.assign("https://www.flipkart.com/viewcheckout?loginFlow=false&checkoutInitiated=true");
    } catch (error) {
      await store.releaseCheckout(watch.url);
      sessionStorage.removeItem(CHECKOUT_LOCK_OWN_KEY);
      const message = error?.message || "Could not open Flipkart checkout. Review the cart manually.";
      recordCheckoutFailure(watch, message);
      setStatus(message, "blocked");
    } finally {
      busy = false;
    }
  }

  function recordCheckoutFailure(watch, error) {
    trace(error);
    const previous = Math.max(0, Number(sessionStorage.getItem(CHECKOUT_ATTEMPTS_KEY)) || 0);
    const attempts = previous + 1;
    sessionStorage.setItem(CHECKOUT_ATTEMPTS_KEY, String(attempts));
    sessionStorage.setItem(CHECKOUT_FAILURE_KEY, JSON.stringify({
      productUrl: watch.url,
      error: String(error).slice(0, 240),
      at: Date.now(),
      attempts
    }));
  }

  async function checkoutTick() {
    if (cfg.monitoringEnabled === false || busy || checkoutRunning || !window.GCXCheckout.isCheckoutPage()) return;
    checkoutRunning = true;
    try {
      await runCheckoutTick();
    } finally {
      checkoutRunning = false;
    }
  }

  function isViewCheckoutPage() {
    return /\/viewcheckout(?:\/|\?|$)/i.test(location.pathname + location.search);
  }

  async function continueToPaymentPage(continueButton) {
    const attemptKey = "gcx-payment-navigation-attempt-product";
    if (sessionStorage.getItem(attemptKey) === cfg.productWatch?.url) {
      setStatus("Payment page navigation did not complete. Tap Continue on Flipkart to proceed manually.", "blocked");
      return;
    }
    if (!continueButton?.isConnected || continueButton.disabled || continueButton.getAttribute("aria-disabled") === "true") {
      setStatus("Flipkart’s Continue button is unavailable. Review the selected address on the page.", "blocked");
      return;
    }
    sessionStorage.setItem(attemptKey, cfg.productWatch?.url || "");
    persistFlipkartAcceptedAddress();
    persistObservedOrderTotal();
    setStatus(observedOrderTotal > 0
      ? "Flipkart’s Continue button was clicked. Opening payment options…"
      : "Flipkart’s Continue button was clicked. Order submission stays paused until the full total is verified.", observedOrderTotal > 0 ? "ready" : "watching");
    continueButton.click();
    await sleep(1200);
    if (isViewCheckoutPage()) {
      clearVerifiedAddress();
      sessionStorage.removeItem(attemptKey);
      setStatus("Flipkart did not advance after Continue. Check the address or any page prompt, then tap Continue manually.", "blocked");
    }
  }

  function persistFlipkartAcceptedAddress() {
    if (!cfg.productWatch?.url) return;
    verifiedAddressFallback = {
      selected: true,
      label: "Selected address accepted by Flipkart",
      pin: "",
      key: `flipkart:${cfg.productWatch.url}`,
      source: "flipkart-continue"
    };
    try {
      sessionStorage.setItem(VERIFIED_ADDRESS_KEY, JSON.stringify({
        productUrl: cfg.productWatch.url,
        acceptedByFlipkart: true
      }));
    } catch (_) { /* Flipkart remains in control of checkout navigation */ }
  }

  function persistVerifiedProduct(snapshot) {
    if (!cfg.productWatch?.url || !snapshot?.productVerified) return;
    const record = {
      productUrl: cfg.productWatch.url,
      verifiedProductUrl: snapshot.productUrl === cfg.productWatch.url ? snapshot.productUrl : "",
      matchedText: snapshot.productMatchedText || "",
      source: "checkout-summary"
    };
    const verified = window.GCXCheckout.readVerifiedProduct(
      JSON.stringify(record), cfg.productWatch.url, cfg.productWatch.title
    );
    if (!verified) return;
    verifiedProductFallback = verified;
    try { sessionStorage.setItem(VERIFIED_PRODUCT_KEY, JSON.stringify(record)); } catch (_) { /* live page evidence remains valid */ }
  }

  async function runCheckoutTick() {
    if (!cfg.productWatch) {
      dealsEl.querySelector("#gcx-confirm-pay")?.remove();
      setStatus("Watch a specific product before assisted checkout can continue.", "blocked");
      return;
    }
    const snapshot = window.GCXCheckout.snapshot(cfg.productWatch.title, verifiedAddressFallback, verifiedProductFallback, cfg.productWatch);
    if (!snapshot.productVerified) {
      dealsEl.querySelector("#gcx-confirm-pay")?.remove();
      setStatus(snapshot.reason || "Checkout page is not fully identifiable. Review it manually.", "blocked");
      renderAddressChoices(snapshot.addressOptions);
      return;
    }
    if (snapshot.productUrl && snapshot.productUrl !== cfg.productWatch.url) {
      setStatus("Checkout product does not match the watched product. No action taken.", "blocked");
      return;
    }
    if (snapshot.orderTotal > 0) observedOrderTotal = snapshot.orderTotal;
    else if (!snapshot.payment.selectedGiftCard && snapshot.total > 0) observedOrderTotal = snapshot.total;
    const stockPin = sessionStorage.getItem("gcx-stock-pin:" + cfg.productWatch.url);
    const checkoutPin = snapshot.address?.pin || snapshot.address?.label?.match(/\b[1-9]\d{5}\b/)?.[0];
    if (stockPin && (checkoutPin || isViewCheckoutPage())) {
      const previousComparison = sessionStorage.getItem("gcx-pin-comparison");
      const comparison = checkoutPin ? `Stock PIN ${stockPin} · checkout PIN ${checkoutPin} · ${stockPin === checkoutPin ? "match" : "different"}` : `Stock PIN ${stockPin} · checkout PIN unknown`;
      if (previousComparison !== comparison) { trace(comparison); sessionStorage.setItem("gcx-pin-comparison", comparison); }
    }
    if (isViewCheckoutPage()) {
      if (observedOrderTotal > cfg.maxOrderValue) {
        setStatus(`Order total ₹${observedOrderTotal.toLocaleString("en-IN")} exceeds your ₹${cfg.maxOrderValue.toLocaleString("en-IN")} cap.`, "blocked");
        return;
      }
      const continueAction = window.GCXCheckout.findContinueAction();
      if (continueAction.state !== "found") {
        setStatus(continueAction.state === "ambiguous"
          ? "More than one Continue button is visible. Choose the correct one on Flipkart."
          : "Could not find an enabled Continue button. Confirm a delivery address on Flipkart first.", "blocked");
        renderAddressChoices(snapshot.addressOptions);
        return;
      }
      persistVerifiedProduct(snapshot);
      persistObservedOrderTotal();
      await continueToPaymentPage(continueAction.element);
      return;
    }
    if (observedOrderTotal > 0) persistObservedOrderTotal();
    if (!snapshot.payment.selectedGiftCard) {
      const attemptCount = Math.max(0, Number(sessionStorage.getItem(GIFT_CARD_ATTEMPT_COUNT_KEY)) || 0);
      const giftCard = window.GCXCheckout.findGiftCardOption();
      if (giftCard.state !== "found") {
        setStatus(giftCard.state === "ambiguous"
          ? "More than one Apply Gift Card control matched. Select the correct one on Flipkart."
          : "Could not locate the Apply Gift Card control. Select it on Flipkart to continue.", "blocked");
        return;
      }
      if (attemptCount >= 3) {
        setStatus("Gift Card selection was not confirmed after three attempts. Select it manually on Flipkart.", "blocked");
        return;
      }
      sessionStorage.setItem(GIFT_CARD_ATTEMPT_COUNT_KEY, String(attemptCount + 1));
      trace("Applying gift card");
      giftCard.element.click();
      await sleep(650);
      const afterGiftCard = window.GCXCheckout.snapshot(cfg.productWatch.title, verifiedAddressFallback, verifiedProductFallback, cfg.productWatch);
      if (!afterGiftCard.payment.selectedGiftCard) {
        setStatus(`Clicked Apply Gift Card, but Flipkart has not confirmed it yet (attempt ${attemptCount + 1}/3).`, "watching");
        return;
      }
      sessionStorage.removeItem(GIFT_CARD_ATTEMPT_COUNT_KEY);
      sessionStorage.removeItem("gcx-giftcard-attempt-product");
    }

    if (cfg.autoApplyCoupon) {
      const attempted = sessionStorage.getItem("gcx-coupon-attempt-product");
      if (attempted !== snapshot.productIdentity) {
        const coupon = window.GCXCheckout.findSingleCouponAction();
        if (coupon.state === "found") {
          sessionStorage.setItem("gcx-coupon-attempt-product", snapshot.productIdentity);
          coupon.element.click();
          await sleep(900);
        }
      }
    }

    const verified = window.GCXCheckout.snapshot(cfg.productWatch.title, verifiedAddressFallback, verifiedProductFallback, cfg.productWatch);
    const buttonState = window.GCXCheckout.findFinalSubmitAction().state;
    const evidence = `Gift card ${verified.payment.selectedGiftCard ? "selected" : "unconfirmed"} · full coverage ${verified.payment.giftCardCoversTotal ? "confirmed" : "unconfirmed"} · final button ${buttonState}`;
    if (sessionStorage.getItem("gcx-payment-evidence") !== evidence) {
      trace(evidence);
      sessionStorage.setItem("gcx-payment-evidence", evidence);
    }
    if (!verified.productVerified || (verified.productUrl && verified.productUrl !== cfg.productWatch.url)) {
      setStatus("Checkout product changed while preparing it. No order will be submitted.", "blocked");
      dealsEl.querySelector("#gcx-confirm-pay")?.remove();
      return;
    }
    if (verified.orderTotal > 0) observedOrderTotal = verified.orderTotal;
    if (verified.totalState !== "found") {
      setStatus("Checkout total changed or became ambiguous. Review it manually.", "blocked");
      renderAddressChoices(verified.addressOptions);
      return;
    }
    if (!verified.payment.selectedGiftCard) {
      setStatus("Select Flipkart Gift Card on the payment page. No other method will be used.", "blocked");
      return;
    }
    if (!observedOrderTotal || observedOrderTotal > cfg.maxOrderValue) {
      setStatus(observedOrderTotal ? `Order total ₹${observedOrderTotal.toLocaleString("en-IN")} exceeds your ₹${cfg.maxOrderValue.toLocaleString("en-IN")} cap.` : "Could not read the final order total. Checkout is paused.", "blocked");
      return;
    }
    persistObservedOrderTotal();
    if (verified.payment.giftCardCoversTotal !== true) {
      setStatus("Gift Card coverage is not confirmed or a balance remains due. No order will be submitted.", "blocked");
      return;
    }
    if (!verified.address.selected) {
      setStatus("Choose a saved delivery address in Flipkart. Checkout is paused until the selection is clear.", "blocked");
      renderAddressChoices(verified.addressOptions);
      return;
    }
    const finalAction = window.GCXCheckout.findFinalSubmitAction();
    if (finalAction.state !== "found") {
      dealsEl.querySelector("#gcx-confirm-pay")?.remove();
      setStatus("Final order button is missing or ambiguous. Review checkout manually.", "blocked");
      return;
    }
    setStatus(`Gift Card covers the total · ${verified.address.label} · ₹${observedOrderTotal.toLocaleString("en-IN")}`, "ready");
    renderAddressChoices(verified.addressOptions);

    const guardKey = submissionGuard(verified, observedOrderTotal);
    if (cfg.autoSubmit) {
      await submitOrder(guardKey);
    } else {
      trace("Waiting for manual confirmation");
      attention("Manual confirmation required");
      renderConfirmButton(observedOrderTotal, guardKey);
    }
  }

  function submissionGuard(snapshot, total) {
    return [snapshot.productIdentity, total, snapshot.address.key, snapshot.payment.selectedGiftCard, snapshot.payment.giftCardCoversTotal].join("|");
  }

  function renderAddressChoices(options = []) {
    const section = make("div", "gcx-addresses");
    const old = dealsEl.querySelector(".gcx-addresses");
    old?.remove();
    if (!Array.isArray(options) || options.length === 0) return;
    section.appendChild(make("small", "gcx-label", "SAVED DELIVERY ADDRESSES"));
    for (const option of options) {
      const button = make("button", option.selected ? "gcx-address gcx-selected" : "gcx-address", option.label);
      button.type = "button";
      button.addEventListener("click", async () => {
        const labelVisible = [...(option.radio?.labels || [])].some(visible) || visible(option.radio?.closest("label"));
        if (!option.radio?.isConnected || (!visible(option.radio) && !labelVisible)) {
          setStatus("Address options changed. Choose an address in Flipkart and retry.", "blocked");
          return;
        }
        sessionStorage.removeItem("gcx-payment-navigation-attempt-product");
        option.radio.click();
        await sleep(500);
        await checkoutTick();
      });
      section.appendChild(button);
    }
    dealsEl.appendChild(section);
  }

  function renderConfirmButton(total, guardKey) {
    const old = dealsEl.querySelector("#gcx-confirm-pay");
    old?.remove();
    const button = make("button", "gcx-primary gcx-confirm", `Confirm & pay ₹${total.toLocaleString("en-IN")}`);
    button.id = "gcx-confirm-pay";
    button.type = "button";
    button.addEventListener("click", () => submitOrder(guardKey));
    dealsEl.appendChild(button);
  }

  async function submitOrder(expectedKey) {
    if (busy) return;
    if (cfg.autoSubmit && cfg.monitoringEnabled === false) {
      setStatus("Monitoring is paused. Resume it before automatic order submission.", "blocked");
      return;
    }
    busy = true;
    const current = window.GCXCheckout.snapshot(cfg.productWatch?.title || "", verifiedAddressFallback, verifiedProductFallback, cfg.productWatch);
    if (current.orderTotal > 0) observedOrderTotal = current.orderTotal;
    const currentTotal = observedOrderTotal;
    const cap = Number(cfg.maxOrderValue);
    const action = window.GCXCheckout.findFinalSubmitAction();
    if (!currentTotal || current.totalState !== "found" || !current.productVerified || (current.productUrl && current.productUrl !== cfg.productWatch?.url) || submissionGuard(current, currentTotal) !== expectedKey || currentTotal > cap || !current.payment.selectedGiftCard || current.payment.giftCardCoversTotal !== true || !current.address.selected || action.state !== "found") {
      setStatus(current.reason || "Checkout details changed or a required check failed. Nothing was submitted.", "blocked");
      busy = false;
      await checkoutTick();
      return;
    }
    if (cfg.autoSubmit && current.productSource === "checkout-init") {
      setStatus("The product is linked to this checkout session, but was not rechecked on the order summary. Review the item and confirm manually.", "blocked");
      busy = false;
      return;
    }
    if (!cfg.autoSubmit && !panel.querySelector("#gcx-confirm-pay")) {
      setStatus("Final confirmation expired. Review checkout and try again.", "blocked");
      busy = false;
      return;
    }
    const attemptKey = "gcx-submit-attempt-product";
    if (cfg.autoSubmit && cfg.monitoringEnabled === false) {
      setStatus("Monitoring was paused before submission. No order was submitted.", "blocked");
      busy = false;
      return;
    }
    if (cfg.autoSubmit && sessionStorage.getItem(attemptKey) === current.productIdentity) {
      setStatus("A submission was already attempted for this order. Check Flipkart before taking another action.", "blocked");
      busy = false;
      return;
    }
    if (cfg.autoSubmit) sessionStorage.setItem(attemptKey, current.productIdentity);
    panel.querySelector("#gcx-confirm-pay")?.remove();
    setStatus("Submitting one verified order…", "ready");
    trace("Final order click attempted");
    action.element.click();
    await sleep(1200);
    if (!window.GCXCheckout.isOrderConfirmationPage()) {
      setStatus("Submission was sent. Verify Flipkart's order result before retrying.", "blocked");
    } else {
      const completedWatchUrl = cfg.productWatch.url;
      await store.releaseCheckout(completedWatchUrl);
      sessionStorage.removeItem(CHECKOUT_LOCK_OWN_KEY);
      await removeWatchedProduct(completedWatchUrl);
      setStatus("Order confirmation detected on Flipkart.", "ready");
    }
    busy = false;
  }

  let displayedProduct = "";
  function syncProductPage() {
    if (!/\/p\//i.test(location.pathname)) return;
    const key = location.href + "|" + text(document.querySelector("h1"));
    if (key === displayedProduct) return;
    displayedProduct = key;
    cfg.productWatch = cfg.productWatches.find(watchMatchesCurrentPage) || null;
    if (cfg.productWatch) sessionStorage.setItem(ACTIVE_WATCH_KEY, cfg.productWatch.url);
    else sessionStorage.removeItem(ACTIVE_WATCH_KEY);
    refreshPanelProduct();
  }

  function startMonitoring() {
    if (intervalId) clearInterval(intervalId);
    intervalId = setInterval(async () => {
      syncProductPage();
      updateCheckAge();
      if (stopped || busy) return;
      if (cfg.monitoringEnabled === false) return;
      try {
        wishlistTick();
        await productTick();
        await checkoutTick();
      } catch (_) {
        setStatus("Could not safely read this Flipkart page. Review it manually.", "blocked");
      }
    }, 1000);
  }

  async function initialize() {
    const stored = await store.get();
    if (stopped) return;
    for (const [key, value] of Object.entries(stored)) if (key.startsWith(attemptPrefix)) attempts.set(key, value);
    cfg = { ...DEFAULTS, ...stored };
    cfg.monitoringEnabled = stored.monitoringEnabled !== false;
    watchStatuses = stored.gcxWatchStatuses && typeof stored.gcxWatchStatuses === "object" ? stored.gcxWatchStatuses : {};
    const hasNewWatchList = Array.isArray(stored.productWatches);
    cfg.productWatches = normalizeProductWatches(hasNewWatchList ? stored.productWatches : (stored.productWatch ? [stored.productWatch] : []));
    const pageProductUrl = /\/p\//i.test(location.pathname) ? currentProductUrl() : "";
    const legacyWatchUrl = !hasNewWatchList ? String(stored.productWatch?.url || "").split(/[?#]/)[0] : "";
    const activeWatchUrl = pageProductUrl || sessionStorage.getItem(ACTIVE_WATCH_KEY) || legacyWatchUrl;
    cfg.productWatch = cfg.productWatches.find(item => item.url === activeWatchUrl || (pageProductUrl && watchMatchesCurrentPage(item))) || null;
    const pendingWatchUrl = String(sessionStorage.getItem(PENDING_WATCH_KEY) || stored.pendingProduct || "").split(/[?#]/)[0];
    if (pageProductUrl && pendingWatchUrl === pageProductUrl && !cfg.productWatch) {
      cfg.productWatch = {
        url: pageProductUrl,
        title: text(document.querySelector("h1")).slice(0, 140),
        productId: productIdFromUrl(location.href),
        listingId: listingIdFromUrl(location.href)
      };
      if (cfg.productWatch.title) cfg.productWatches = normalizeProductWatches([...cfg.productWatches, cfg.productWatch]);
    }
    if (cfg.productWatch && (pageProductUrl || /\/(?:payments|viewcheckout)/i.test(location.pathname))) {
      sessionStorage.setItem(ACTIVE_WATCH_KEY, cfg.productWatch.url);
    }
    sessionStorage.removeItem(PENDING_WATCH_KEY);
    try {
      const savedHistory = JSON.parse(sessionStorage.getItem(MONITOR_HISTORY_KEY) || "[]");
      monitorHistory = Array.isArray(savedHistory)
        ? savedHistory.filter(entry => entry?.productUrl === cfg.productWatch?.url).slice(-MAX_MONITOR_HISTORY)
        : [];
      monitorCycle = monitorHistory.reduce((max, entry) => Math.max(max, Number(entry.cycle) || 0), 0);
      lastCheckAt = Number(monitorHistory.at(-1)?.at) || 0;
    } catch (_) {
      monitorHistory = [];
    }
    if (stored.wishlistWatch === undefined && stored.on !== undefined) cfg.wishlistWatch = stored.on === true;
    if (stored.autoSubmit === undefined && stored.confirmBeforePay === false) cfg.autoSubmit = true;
    if (!Number.isFinite(Number(cfg.maxOrderValue)) || Number(cfg.maxOrderValue) <= 0) cfg.maxOrderValue = DEFAULTS.maxOrderValue;
    if (!Number.isFinite(Number(cfg.refreshSec)) || Number(cfg.refreshSec) < 1) cfg.refreshSec = 1;
    observedOrderTotal = window.GCXCheckout.readVerifiedOrderTotal(
      sessionStorage.getItem(VERIFIED_ORDER_TOTAL_KEY),
      cfg.productWatch?.url
    );
    verifiedAddressFallback = window.GCXCheckout.readVerifiedAddress(
      sessionStorage.getItem(VERIFIED_ADDRESS_KEY),
      cfg.productWatch?.url
    );
    verifiedProductFallback = window.GCXCheckout.readVerifiedProduct(
      sessionStorage.getItem(VERIFIED_PRODUCT_KEY),
      cfg.productWatch?.url,
      cfg.productWatch?.title
    );
    // Compatibility for a payment page opened by the previous extension
    // build: its per-tab marker is written only after stock was confirmed and
    // checkout APIs succeeded with this exact watched product ID.
    if (!verifiedProductFallback && /\/payments(?:\/|$)/i.test(location.pathname) &&
        cfg.productWatch?.url && sessionStorage.getItem("gcx-checkout-started") === cfg.productWatch.url &&
        sessionStorage.getItem("gcx-product-ready") === cfg.productWatch.url) {
      const record = JSON.stringify({
        productUrl: cfg.productWatch.url,
        verifiedProductUrl: cfg.productWatch.url,
        source: "checkout-init"
      });
      verifiedProductFallback = window.GCXCheckout.readVerifiedProduct(record, cfg.productWatch.url, cfg.productWatch.title);
      if (verifiedProductFallback) sessionStorage.setItem(VERIFIED_PRODUCT_KEY, record);
    }
    const migratedSettings = {};
    if (stored.wishlistWatch === undefined && stored.on !== undefined) migratedSettings.wishlistWatch = cfg.wishlistWatch;
    if (stored.autoSubmit === undefined && stored.confirmBeforePay === false) migratedSettings.autoSubmit = true;
    if (Object.keys(migratedSettings).length) await store.set(migratedSettings);
    if (!hasNewWatchList && stored.productWatch) {
      const migrated = await store.mutateWatch("add", stored.productWatch);
      if (migrated?.ok) cfg.productWatches = normalizeProductWatches(migrated.watches);
    }
    if (!hasNewWatchList || stored.productWatch || stored.pendingProduct) {
      chrome.storage.local.remove(["productWatch", "pendingProduct"]);
    }
    renderPanel();
    if (lastCheckAt) updateCheckAge();
    if (pendingWatchUrl === pageProductUrl && pageProductUrl && cfg.productWatch) {
      const result = await store.mutateWatch("add", cfg.productWatch);
      if (result?.ok) cfg.productWatches = normalizeProductWatches(result.watches);
      sessionStorage.setItem(ACTIVE_WATCH_KEY, cfg.productWatch.url);
      refreshPanelProduct();
    }
    setStatus(cfg.monitoringEnabled === false
      ? "Monitoring paused. Your watched products and settings are saved."
      : cfg.autoSubmit
        ? "Auto checkout is enabled. Orders submit only after all checks pass."
        : "Manual confirmation is on. Review the order before paying.", cfg.monitoringEnabled === false ? "neutral" : cfg.autoSubmit ? "ready" : "neutral");
    startMonitoring();
    mutationObserver = new MutationObserver(records => {
      if (records.every(record => panel.contains(record.target))) return;
      clearTimeout(mutationTimer);
      mutationTimer = setTimeout(() => {
        if (busy || cfg.monitoringEnabled === false) return;
        wishlistTick();
        productTick();
        checkoutTick();
      }, 120);
    });
    mutationObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "aria-checked", "aria-selected"] });
  }

  initialize();
})();
