const TAPWORTHY_CATALOGUE_URL = "https://api.tapworthy.in/catalogue";
const TELEGRAM_CHANNEL_URL = "https://t.me/s/Flipkart_scdeals_PranayCC";
const probeInflight = new Map();
const probeCache = new Map();
const PROBE_CACHE_MS = 900;
const telegramProbeCache = new Map();
const telegramProbeInflight = new Map();
const TELEGRAM_CACHE_MS = 900;
let watchListMutationQueue = Promise.resolve();
let watchTabOpenQueue = Promise.resolve();
let monitorQueue = [];
let monitorSlot = null;
let monitorPumpTimer = 0;
const monitorLastServed = new Map();
let checkoutMutationQueue = Promise.resolve();
let activeCheckoutLock = null;
const CHECKOUT_LOCK_KEY = "gcxActiveCheckoutLock";

function normalizeFlipkartProductUrl(rawUrl) {
  try {
    if (!rawUrl) return "";
    const candidate = new URL(rawUrl, "https://www.flipkart.com");
    if (candidate && (candidate.protocol !== "https:" || !/(^|\.)flipkart\.com$/i.test(candidate.hostname))) return "";
    const path = candidate.pathname;
    if (!/\/p\//i.test(path)) return "";
    return `https://www.flipkart.com${path}`;
  } catch (_) { return ""; }
}

function normalizeProductWatchList(watches) {
  if (!Array.isArray(watches)) return [];
  const byUrl = new Map();
  for (const watch of watches) {
    const productId = /^(?:[A-Z0-9]{16}|97[89]\d{10})$/i.test(String(watch?.productId || "")) ? String(watch.productId).toUpperCase() : "";
    const url = normalizeFlipkartProductUrl(watch?.url);
    if (!url || !String(watch?.title || "").trim()) continue;
    byUrl.set(url, {
      url,
      title: String(watch.title).trim().slice(0, 140),
      productId,
      listingId: /^LST[A-Z0-9]+$/i.test(String(watch.listingId || "")) ? String(watch.listingId).toUpperCase() : "",
      origin: watch.origin === "tapworthy" ? "tapworthy" : "manual"
    });
  }
  return [...byUrl.values()];
}

function mutateProductWatchList(action, watchUrl, watch) {
  const operation = watchListMutationQueue.then(async () => {
    const stored = await new Promise(resolve => chrome.storage.local.get(["productWatches", "productWatch"], resolve));
    const current = Array.isArray(stored.productWatches)
      ? stored.productWatches
      : (stored.productWatch ? [stored.productWatch] : []);
    let watches = normalizeProductWatchList(current);
    if (action === "add") watches = normalizeProductWatchList([...watches, watch]);
    else if (action === "addMany" && Array.isArray(watch)) watches = normalizeProductWatchList([...watches, ...watch]);
    else if (action === "remove") watches = watches.filter(item => item.url !== String(watchUrl || "").split(/[?#]/)[0]);
    else throw new Error("Unsupported product watch operation.");
    await new Promise(resolve => chrome.storage.local.set({ productWatches: watches }, resolve));
    await new Promise(resolve => chrome.storage.local.remove(["productWatch", "pendingProduct"], resolve));
    return watches;
  });
  watchListMutationQueue = operation.catch(() => undefined);
  return operation;
}

async function fetchTapworthyCatalogue() {
  const response = await fetch(TAPWORTHY_CATALOGUE_URL, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    cache: "no-store",
    credentials: "omit",
    body: JSON.stringify({ productIds: [] })
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Tapworthy could not load its deal catalogue.");
  const matches = Array.isArray(body.matches) ? body.matches : [];
  const watches = matches.filter(item => item && item.scanNotify !== false).map(item => {
    const productId = validProductId(item.productId);
    if (!productId) return null;
    const listingId = /^LST[A-Z0-9]+$/i.test(String(item.listingId || ""))
      ? String(item.listingId).toUpperCase()
      : "";
    const rawUrl = item.productUrl || item.url || item.buyUrl || "";
    const url = normalizeFlipkartProductUrl(rawUrl);
    const title = String(item.title || item.label || item.name || "").trim().slice(0, 140);
    if (!url || !title) return null;
    return { url, title, productId, listingId, origin: "tapworthy" };
  }).filter(Boolean);
  return { watches, total: Number(body.total) || watches.length };
}

function requestMonitorSlot(sender, watchUrl, sendResponse) {
  const tabId = sender?.tab?.id;
  const url = String(watchUrl || "").split(/[?#]/)[0];
  if (!tabId || !url || !sender.url?.startsWith("https://www.flipkart.com/")) {
    sendResponse({ ok: false, granted: false });
    return false;
  }
  monitorQueue.push({ tabId, url, sendResponse, queuedAt: Date.now() });
  if (!monitorPumpTimer) {
    monitorPumpTimer = setTimeout(pumpMonitorQueue, 100);
  }
  return true;
}

async function pumpMonitorQueue() {
  monitorPumpTimer = 0;
  if (monitorSlot && monitorSlot.expiresAt <= Date.now()) monitorSlot = null;
  if (monitorSlot || !monitorQueue.length) return;
  const pending = monitorQueue.splice(0);
  const stored = await new Promise(resolve => chrome.storage.local.get(["monitoringEnabled", "productWatches"], resolve));
  const enabled = stored.monitoringEnabled !== false;
  const watches = normalizeProductWatchList(stored.productWatches || []);
  const valid = pending.filter(item => enabled && watches.some(watch => watch.url === item.url));
  if (!valid.length) {
    pending.forEach(item => item.sendResponse({ ok: true, granted: false, reason: enabled ? "removed" : "paused" }));
    return;
  }
  valid.sort((a, b) => (monitorLastServed.get(a.url) || 0) - (monitorLastServed.get(b.url) || 0) || a.queuedAt - b.queuedAt);
  const winner = valid[0];
  pending.filter(item => item !== winner).forEach(item => item.sendResponse({ ok: true, granted: false }));
  const slotId = `${winner.tabId}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;
  monitorSlot = { slotId, tabId: winner.tabId, url: winner.url, expiresAt: Date.now() + 120_000 };
  monitorLastServed.set(winner.url, Date.now());
  winner.sendResponse({ ok: true, granted: true, slotId });
  setTimeout(() => {
    if (monitorSlot?.slotId === slotId) {
      monitorSlot = null;
      if (monitorQueue.length && !monitorPumpTimer) monitorPumpTimer = setTimeout(pumpMonitorQueue, 0);
    }
  }, 120_000);
}

function acquireCheckoutLock(sender, watchUrl, title, sendResponse) {
  const operation = checkoutMutationQueue.then(async () => {
    const tabId = sender?.tab?.id;
    const url = String(watchUrl || "").split(/[?#]/)[0];
    if (!tabId || !url || !sender.url?.startsWith("https://www.flipkart.com/")) {
      sendResponse({ ok: false, acquired: false });
      return;
    }
    const persisted = await new Promise(resolve => chrome.storage.local.get(CHECKOUT_LOCK_KEY, resolve));
    if (!activeCheckoutLock) activeCheckoutLock = persisted[CHECKOUT_LOCK_KEY] || null;
    const now = Date.now();
    if (activeCheckoutLock && activeCheckoutLock.expiresAt <= now) activeCheckoutLock = null;
    if (activeCheckoutLock && (activeCheckoutLock.tabId !== tabId || activeCheckoutLock.url !== url)) {
      sendResponse({ ok: true, acquired: false, productTitle: activeCheckoutLock.title || "another watched product" });
      return;
    }
    activeCheckoutLock = { tabId, url, title: String(title || "").slice(0, 140), acquiredAt: now, expiresAt: now + 30 * 60_000 };
    await new Promise(resolve => chrome.storage.local.set({ [CHECKOUT_LOCK_KEY]: activeCheckoutLock }, resolve));
    sendResponse({ ok: true, acquired: true });
  });
  checkoutMutationQueue = operation.catch(() => undefined);
  return true;
}

function releaseCheckoutLock(watchUrl, tabId) {
  const operation = checkoutMutationQueue.then(async () => {
    const url = String(watchUrl || "").split(/[?#]/)[0];
    if (!activeCheckoutLock) {
      const stored = await new Promise(resolve => chrome.storage.local.get(CHECKOUT_LOCK_KEY, resolve));
      activeCheckoutLock = stored[CHECKOUT_LOCK_KEY] || null;
    }
    if (activeCheckoutLock && (!url || activeCheckoutLock.url === url) && (!tabId || activeCheckoutLock.tabId === tabId)) {
      activeCheckoutLock = null;
      await new Promise(resolve => chrome.storage.local.remove(CHECKOUT_LOCK_KEY, resolve));
    }
  });
  checkoutMutationQueue = operation.catch(() => undefined);
  return operation;
}

chrome.tabs.onRemoved.addListener(tabId => {
  if (monitorSlot?.tabId === tabId) monitorSlot = null;
  if (activeCheckoutLock?.tabId === tabId) {
    activeCheckoutLock = null;
    chrome.storage.local.remove(CHECKOUT_LOCK_KEY);
  } else {
    chrome.storage.local.get(CHECKOUT_LOCK_KEY, stored => {
      if (stored[CHECKOUT_LOCK_KEY]?.tabId === tabId) chrome.storage.local.remove(CHECKOUT_LOCK_KEY);
    });
  }
});

function validProductId(value) {
  const id = String(value || "").trim().toUpperCase();
  return /^(?:[A-Z0-9]{16}|97[89]\d{10})$/.test(id) ? id : "";
}

async function probeAvailability(productId) {
  const id = validProductId(productId);
  if (!id) return { ok: false, error: "This product page did not provide a valid product ID." };

  const cached = probeCache.get(id);
  if (cached && Date.now() - cached.at < PROBE_CACHE_MS) return { ...cached.result, cached: true };
  if (probeInflight.has(id)) return probeInflight.get(id);

  const request = (async () => {
    const response = await fetch(TAPWORTHY_CATALOGUE_URL, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      cache: "no-store",
      credentials: "omit",
      body: JSON.stringify({ productIds: [id] })
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      return { ok: false, error: "Tapworthy could not check availability right now." };
    }

    const matches = Array.isArray(body.matches) ? body.matches : [];
    const match = matches.find(item => validProductId(item?.productId) === id);
    return {
      ok: true,
      matched: Boolean(match),
      inStock: Boolean(match && match.inStock === true),
      title: match && typeof match.title === "string" ? match.title.slice(0, 160) : "",
      productId: id
    };
  })();

  probeInflight.set(id, request);
  try {
    const result = await request;
    probeCache.set(id, { at: Date.now(), result });
    return { ...result, cached: false };
  } catch (_) {
    return { ok: false, error: "Tapworthy could not check availability right now." };
  } finally {
    probeInflight.delete(id);
  }
}

function decodeHtml(value) {
  return String(value || "")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function productIdFromDealUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !/(^|\.)flipkart\.com$/i.test(url.hostname)) return "";
    const queryId = String(url.searchParams.get("pid") || "").trim().toUpperCase();
    const listingId = String(url.searchParams.get("lid") || "").trim().toUpperCase();
    const listingProductId = listingId.match(/^LSTBOK(97[89]\d{10})/i)?.[1] || listingId.match(/^LST([A-Z0-9]{16})/i)?.[1] || "";
    const pathId = String(url.pathname.match(/\/p\/([^/]+)/i)?.[1] || "").trim().toUpperCase();
    const id = [queryId, listingProductId, pathId].find(candidate => /^(?:[A-Z0-9]{16}|97[89]\d{10})$/.test(candidate)) || "";
    return /^(?:[A-Z0-9]{16}|97[89]\d{10})$/.test(id) ? id : "";
  } catch (_) {
    return "";
  }
}

function parseTelegramDeals(html, expectedProductId) {
  const id = validProductId(expectedProductId);
  if (!id) return { ok: false, error: "Invalid watched product ID." };

  // Telegram's public preview exposes each post with a data-post channel/id
  // attribute. Split at those boundaries so a neighboring post's link or
  // stock wording cannot be attributed to the wrong product.
  const markers = [...String(html || "").matchAll(/data-post=["']([^"']+\/([0-9]+))["']/gi)];
  if (!markers.length) return { ok: true, latestPostId: "0", matchingPosts: [] };
  let latestPostId = "0";
  const matchingPosts = [];
  for (let index = 0; index < markers.length; index++) {
    const postId = markers[index][2];
    if (BigInt(postId) > BigInt(latestPostId)) latestPostId = postId;
    const start = markers[index].index;
    const end = index + 1 < markers.length ? markers[index + 1].index : String(html).length;
    const post = String(html).slice(start, end);
    const urls = [...post.matchAll(/href=["'](https?:[^"']+)["']/gi)]
      .map(match => decodeHtml(match[1]));
    if (!urls.some(url => productIdFromDealUrl(url) === id)) continue;
    const textMatch = post.match(/class=["'][^"']*tgme_widget_message_text[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    const message = decodeHtml(textMatch?.[1] || "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    const negative = /\b(?:not\s+in\s+stock|out\s+of\s+stock|sold\s+out|no\s+stock|unavailable)\b/i.test(message);
    const positive = /\bback\s+in\s+stock\b|\bin\s+stock\b/i.test(message);
    if (positive && !negative) {
      matchingPosts.push({ postId, message: message.slice(0, 400) });
    }
  }
  return { ok: true, latestPostId, matchingPosts };
}

async function probeTelegramAvailability(productId) {
  const id = validProductId(productId);
  if (!id) return { ok: false, error: "Invalid watched product ID." };
  const now = Date.now();
  const cached = telegramProbeCache.get(id);
  if (cached && now - cached.at < TELEGRAM_CACHE_MS) return { ...cached.result, cached: true };
  if (telegramProbeInflight.has(id)) return telegramProbeInflight.get(id);
  const request = (async () => {
    try {
      const response = await fetch(TELEGRAM_CHANNEL_URL, {
        method: "GET",
        headers: { Accept: "text/html" },
        cache: "no-store",
        credentials: "omit",
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) return { ok: false, error: "Could not read the public Telegram channel." };
      const parsed = parseTelegramDeals(await response.text(), id);
      return parsed.ok ? { ...parsed, matched: parsed.matchingPosts.length > 0, inStock: parsed.matchingPosts.length > 0 } : parsed;
    } catch (_) {
      return { ok: false, error: "Could not read the public Telegram channel." };
    }
  })();
  telegramProbeInflight.set(id, request);
  try {
    const result = await request;
    telegramProbeCache.set(id, { at: Date.now(), result });
    return { ...result, cached: false };
  } finally {
    telegramProbeInflight.delete(id);
  }
}

let audioSetup;
async function playAttentionSound() {
  if (!(await chrome.storage.local.get("attentionSound")).attentionSound) return;
  if (!audioSetup) audioSetup = (async () => {
    if (!(await chrome.offscreen.hasDocument())) await chrome.offscreen.createDocument({
      url: "attention.html", reasons: ["AUDIO_PLAYBACK"], justification: "Play the enabled checkout attention sound."
    });
  })().finally(() => { audioSetup = null; });
  await audioSetup;
  await chrome.runtime.sendMessage({type: "gcx.playChime"});
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return undefined;

  if (message.type === "gcx.attention" && sender.tab && sender.url?.startsWith("https://www.flipkart.com/")) {
    playAttentionSound().then(() => sendResponse({ok:true}), () => sendResponse({ok:false}));
    return true;
  }
  if (message.type === "notify") {
    const title = typeof message.title === "string" ? message.title.slice(0, 80) : "SuperCoin deal found";
    const body = typeof message.message === "string" ? message.message.slice(0, 240) : "A watched Flipkart deal is available.";
    chrome.notifications.create({
      type: "basic",
      iconUrl: chrome.runtime.getURL("icon.png"),
      title,
      message: body
    }, () => {
      // Notification failures must not interrupt the page watcher.
      void chrome.runtime.lastError;
    });
    return undefined;
  }

  if (message.type === "gcx.probeAvailability") {
    if (!sender.url || !sender.url.startsWith("https://www.flipkart.com/")) {
      sendResponse({ ok: false, error: "Availability checks are only allowed from Flipkart." });
      return false;
    }
    probeAvailability(message.productId)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, error: "Tapworthy could not check availability right now." }));
    return true;
  }

  if (message.type === "gcx.probeTelegramAvailability") {
    if (!sender.url || !sender.url.startsWith("https://www.flipkart.com/")) {
      sendResponse({ ok: false, error: "Telegram availability checks are only allowed from Flipkart." });
      return false;
    }
    probeTelegramAvailability(message.productId)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, error: "Could not read the public Telegram channel." }));
    return true;
  }

  if (message.type === "gcx.mutateProductWatch") {
    if (!sender.url || !sender.url.startsWith("https://www.flipkart.com/")) {
      sendResponse({ ok: false, error: "Product watches can only be managed from Flipkart." });
      return false;
    }
    mutateProductWatchList(message.action, message.url, message.watch)
      .then(watches => {
        if (message.action === "remove") {
          const removedUrl = String(message.url || "").split(/[?#]/)[0];
          releaseCheckoutLock(removedUrl, sender.tab?.id);
          chrome.storage.local.get("gcxWatchStatuses", stored => {
            const statuses = stored.gcxWatchStatuses || {};
            if (Object.hasOwn(statuses, removedUrl)) {
              delete statuses[removedUrl];
              chrome.storage.local.set({ gcxWatchStatuses: statuses });
            }
          });
        }
        sendResponse({ ok: true, watches });
      })
      .catch(() => sendResponse({ ok: false, error: "Could not update the watched product list." }));
    return true;
  }

  if (message.type === "gcx.fetchTapworthyCatalogue") {
    if (!sender.url || !sender.url.startsWith("https://www.flipkart.com/")) {
      sendResponse({ ok: false, error: "The catalogue can only be loaded from Flipkart." });
      return false;
    }
    fetchTapworthyCatalogue()
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(error => sendResponse({ ok: false, error: error?.message || "Could not load Tapworthy deals." }));
    return true;
  }

  if (message.type === "gcx.openWatchTabs") {
    if (!sender.url || !sender.url.startsWith("https://www.flipkart.com/")) {
      sendResponse({ ok: false, error: "Product tabs can only be opened from Flipkart." });
      return false;
    }
    const selected = normalizeProductWatchList(message.watches || []);
    watchTabOpenQueue = watchTabOpenQueue.then(async () => {
      const currentTabs = await chrome.tabs.query({ url: "https://www.flipkart.com/*" });
      const openUrls = new Set(currentTabs.map(tab => String(tab.url || "").split(/[?#]/)[0]));
      const openProductIds = new Set(currentTabs.map(tab => productIdFromDealUrl(tab.url || "")).filter(Boolean));
      const opened = [];
      for (const watch of selected) {
        if (openUrls.has(watch.url) || (watch.productId && openProductIds.has(watch.productId))) continue;
        const tab = await chrome.tabs.create({ url: watch.url, active: false });
        openUrls.add(watch.url);
        if (watch.productId) openProductIds.add(watch.productId);
        opened.push(tab.id);
      }
      return { ok: true, opened: opened.length, watches: selected };
    }).then(sendResponse, error => sendResponse({ ok: false, error: error?.message || "Could not open the selected product tabs." }));
    return true;
  }

  if (message.type === "gcx.requestMonitorSlot") {
    return requestMonitorSlot(sender, message.watchUrl, sendResponse);
  }

  if (message.type === "gcx.finishMonitorSlot") {
    if (monitorSlot?.slotId === message.slotId && monitorSlot.tabId === sender.tab?.id) {
      monitorSlot = null;
      if (monitorQueue.length && !monitorPumpTimer) monitorPumpTimer = setTimeout(pumpMonitorQueue, 0);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "gcx.acquireCheckoutLock") {
    return acquireCheckoutLock(sender, message.watchUrl, message.title, sendResponse);
  }

  if (message.type === "gcx.releaseCheckoutLock") {
    releaseCheckoutLock(message.watchUrl, sender.tab?.id).then(() => sendResponse({ ok: true }));
    return true;
  }

  return undefined;
});
