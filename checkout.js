(() => {
  const normalize = value => String(value || "").replace(/\s+/g, " ").trim();
  const visible = el => {
    if (!el || !el.isConnected || el.getAttribute("aria-hidden") === "true") return false;
    const style = getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && el.getClientRects().length > 0;
  };
  const labelOf = el => normalize(el?.innerText || el?.textContent || el?.getAttribute?.("aria-label") || "");
  const unique = items => items.length === 1 ? { state: "found", element: items[0] } : { state: items.length ? "ambiguous" : "missing", element: null };
  const parseRupees = value => {
    const matches = [...String(value || "").matchAll(/₹\s*([\d,]+(?:\.\d{1,2})?)/g)];
    return matches.map(match => Number(match[1].replace(/,/g, ""))).filter(Number.isFinite);
  };
  const controls = selector => [...document.querySelectorAll(selector)].filter(visible);

  function findAction(labels) {
    const wanted = new Set(labels.map(label => label.toLowerCase()));
    const candidates = controls('button, a[href], [role="button"], input[type="button"], input[type="submit"], [tabindex]')
      .filter(el => {
        const label = labelOf(el).replace(/[\u200B-\u200D\uFEFF]/g, "").toLowerCase();
        const exactMatch = wanted.has(label);
        const continueMatch = wanted.has("continue") && /^continue(?:\s+(?:to\s+)?payment)?$/i.test(label);
        return (exactMatch || continueMatch) && !el.disabled && el.getAttribute("aria-disabled") !== "true";
      });
    return unique(candidates);
  }

  function findContinueAction() {
    const action = findAction(["Continue"]);
    if (action.state !== "missing") return action;
    const candidates = controls("span, div, a, button")
      .filter(el => !el.closest?.("#gcx-panel"))
      .filter(el => /^continue(?:\s+(?:to\s+)?payment)?$/i.test(labelOf(el).replace(/[\u200B-\u200D\uFEFF]/g, "")))
      .filter(el => ![...(el.children || [])].some(child => /^continue(?:\s+(?:to\s+)?payment)?$/i.test(labelOf(child))))
      .filter(el => typeof el.click === "function");
    return unique(candidates);
  }

  function findBuyNowAction() {
    const candidates = controls('button, [role="button"]')
      .filter(el => /^buy now(?:\s+at\s+₹?\s*[\d,]+(?:\.\d{1,2})?)?$/i.test(labelOf(el)))
      .filter(el => !el.disabled && el.getAttribute("aria-disabled") !== "true");
    // This is an availability signal only; we never click it. Flipkart can
    // render both a main and sticky Buy Now control for the same product.
    return candidates.length
      ? { state: "found", element: candidates[0] }
      : { state: "missing", element: null };
  }

  function availabilityDecision({ telegram, tapworthy, sellers, buyNow }) {
    if (telegram?.ok && telegram.matched && telegram.inStock === true) {
      return { available: true, source: "Telegram", error: "" };
    }
    if (tapworthy?.ok && tapworthy.matched && tapworthy.inStock === true) {
      return { available: true, source: "Tapworthy", error: "" };
    }
    if (sellers?.ok && sellers.inStock === true) {
      return { available: true, source: "Flipkart", error: "" };
    }
    if (buyNow) return { available: true, source: "Flipkart page", error: "" };
    return {
      available: false,
      source: "",
      error: sellers?.ok === false ? String(sellers.error || "Flipkart could not verify availability.") : ""
    };
  }

  function sellerAvailabilityState(payload) {
    const response = payload?.RESPONSE;
    if (!response || typeof response !== "object") return "UNKNOWN";
    const actionTypes = [];
    let serviceable = response.pageContext?.trackingDataV2?.serviceable === true;
    let explicitlyNotServiceable = response.pageContext?.trackingDataV2?.serviceable === false;
    function walk(node, depth) {
      if (!node || typeof node !== "object" || depth > 10) return;
      if (Array.isArray(node)) {
        for (const item of node.slice(0, 60)) walk(item, depth + 1);
        return;
      }
      if (typeof node.productActionButtonType === "string") actionTypes.push(node.productActionButtonType);
      if (node.npsListing && typeof node.npsListing === "object") {
        if (node.npsListing.serviceable === true) serviceable = true;
        if (node.npsListing.serviceable === false) explicitlyNotServiceable = true;
        const options = node.npsListing.promise?.serviceabilityOptions;
        if (Array.isArray(options)) {
          for (const option of options) {
            const value = option?.isServiceable?.value;
            if (value === true) serviceable = true;
            if (value === false) explicitlyNotServiceable = true;
          }
        }
      }
      for (const value of Object.values(node)) {
        if (value && typeof value === "object") walk(value, depth + 1);
      }
    }
    walk(response, 0);
    if (serviceable || actionTypes.some(type => type === "BUY_NOW" || type === "ADD_TO_CART")) return "IN_STOCK";
    if (actionTypes.some(type => ["OUT_OF_STOCK", "SOLD_OUT", "NOTIFY_ME"].includes(type))) return "OUT_OF_STOCK";
    if (explicitlyNotServiceable) return "NOT_SERVICEABLE";
    return "UNKNOWN";
  }

  function giftCardTextElements() {
    const matches = controls('label, button, [role="button"], [role="checkbox"], span, div, p, [tabindex]')
      .filter(el => !el.closest?.("#gcx-panel"))
      .map(element => ({ element, label: labelOf(element) }))
      .filter(item => /^apply\s+gift\s*card\b/i.test(item.label) && item.label.length <= 320 && !/credit\s*card|debit\s*card/i.test(item.label));
    if (!matches.length) return [];
    const shortest = Math.min(...matches.map(item => item.label.length));
    return matches.filter(item => item.label.length === shortest &&
      ![...(item.element.children || [])].some(child => labelOf(child) === item.label))
      .map(item => item.element);
  }

  function findGiftCardOption() {
    const labels = controls("label")
      .filter(el => /\bgift\s*card\b/i.test(labelOf(el)) && !/credit\s*card|debit\s*card/i.test(labelOf(el)))
      .filter(el => !!el.querySelector('input[type="radio"], input[type="checkbox"]'));
    const semantic = controls('[role="radio"], [role="checkbox"]')
      .filter(el => /\bgift\s*card\b/i.test(labelOf(el)) && !/credit\s*card|debit\s*card/i.test(labelOf(el)));
    if (labels.length || semantic.length) {
      return unique([...new Set((labels.length ? labels : semantic).map(el => el.closest?.("label") || el))]);
    }

    // Flipkart's payment page can render the "Apply Gift Card" text beside a
    // custom checkbox without labeling the checkbox. Search the text's compact
    // row for that sibling control; clicking the text leaf alone may not
    // trigger Flipkart's checkbox handler.
    const relatedControls = [];
    for (const textElement of giftCardTextElements()) {
      let row = textElement;
      for (let depth = 0; row && depth <= 6; depth++, row = row.parentElement) {
        const rowText = labelOf(row);
        if (!rowText || rowText.length > 700) break;
        const inputs = [...(row.querySelectorAll?.('input[type="checkbox"], input[type="radio"]') || [])]
          .filter(input => !input.checked)
          .filter(input => {
            const labelText = [...(input.labels || [])].map(labelOf).join(" ");
            return /gift\s*card/i.test(`${labelText} ${rowText}`) && !/credit\s*card|debit\s*card/i.test(labelText);
          });
        const roles = [...(row.querySelectorAll?.('[role="checkbox"], [role="radio"]') || [])]
          .filter(control => control.getAttribute("aria-checked") !== "true")
          .filter(control => /gift\s*card/i.test(labelOf(control)) || /apply\s+gift\s*card/i.test(rowText));
        if (inputs.length + roles.length === 1) {
          const control = inputs[0] || roles[0];
          const visibleLabel = [...(control.labels || [])].find(visible);
          relatedControls.push(visibleLabel || control);
          break;
        }
        if (inputs.length + roles.length > 1) return { state: "ambiguous", element: null };
      }
    }
    if (relatedControls.length) return unique([...new Set(relatedControls)]);

    const textTargets = giftCardTextElements();
    return unique(textTargets.map(el => el.closest?.("label") || el));
  }

  function giftCardRowEvidence() {
    for (const textElement of giftCardTextElements()) {
      let row = textElement;
      for (let depth = 0; row && depth <= 5; depth++, row = row.parentElement) {
        const rowText = labelOf(row);
        if (rowText.length > 700) break;
        const controlsInRow = [...(row.querySelectorAll?.('input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]') || [])];
        const selected = controlsInRow.some(control => control.checked === true || control.getAttribute("aria-checked") === "true") ||
          (/^(?:remove|applied|selected)\b/i.test(rowText) && /gift\s*card/i.test(rowText));
        if (selected) return { selected: true, description: rowText };
      }
    }
    return { selected: false, description: "" };
  }

  function selectedGiftCard(total = findTotal()) {
    const checked = [...document.querySelectorAll('input[type="radio"]:checked, input[type="checkbox"]:checked')]
      .filter(input => [...(input.labels || [])].some(visible) || visible(input.closest("label") || input.parentElement));
    const semanticChecked = controls('[role="radio"][aria-checked="true"], [role="checkbox"][aria-checked="true"]');
    const selected = [...checked, ...semanticChecked];
    const labels = selected.map(input => input.labels?.length ? [...input.labels].map(labelOf).join(" ") : labelOf(input.closest("label") || input.parentElement));
    const giftCardIndex = labels.findIndex(label => /\bgift\s*card\b/i.test(label) && !/credit\s*card|debit\s*card/i.test(label));
    let description = "";
    if (giftCardIndex >= 0) {
      const control = selected[giftCardIndex];
      let container = control.closest("label") || control.parentElement?.parentElement || control.parentElement;
      for (let level = 0; level < 4 && container?.parentElement; level++) {
        const parent = container.parentElement;
        const parentText = labelOf(parent);
        if (parentText.length > 800 || !/gift\s*card/i.test(parentText)) break;
        container = parent;
      }
      description = labelOf(container);
    } else {
      const evidence = giftCardRowEvidence();
      if (!evidence.selected) return {
        selectedGiftCard: false,
        giftCardCoversTotal: false,
        orderTotal: total.orderTotal ?? total.value
      };
      description = evidence.description;
    }
    const zeroPayable = total.payableState === "found" && total.payableTotal === 0;
    // An available balance alone does not prove that Flipkart applied it.
    // Require zero payable or an explicit applied/redeemed amount covering
    // the order before allowing any final submission.
    const appliedAmount = description.match(/(?:applied|redeemed|used)[^₹]{0,35}₹\s*([\d,]+(?:\.\d{1,2})?)/i);
    const applied = appliedAmount ? Number(appliedAmount[1].replace(/,/g, "")) : null;
    const orderTotal = total.orderTotal ?? (
      applied != null && total.payableState === "found"
        ? applied + total.payableTotal
        : total.value
    );
    const coversByAppliedAmount = orderTotal != null && applied != null && applied >= orderTotal;
    return {
      selectedGiftCard: true,
      giftCardCoversTotal: zeroPayable || coversByAppliedAmount,
      orderTotal
    };
  }

  function findTotal() {
    const labels = controls("span, strong, b, p, label, td, [role='row'], [aria-label]").filter(el => {
      return /^(total payable|amount payable|payable amount|order total|total amount)$/i.test(labelOf(el));
    });
    const orderRows = [];
    const payableRows = [];
    for (const label of labels) {
      // On the current Flipkart payment page, "Total Amount" is the amount
      // still due after discounts and Gift Cards have been applied.
      const isOrderTotal = /^order total$/i.test(labelOf(label));
      let row = label;
      for (let depth = 0; depth < 4 && row.parentElement; depth++) {
        row = row.parentElement;
        const prices = parseRupees(labelOf(row));
        if (prices.length) {
          (isOrderTotal ? orderRows : payableRows).push({ label, row, value: prices[prices.length - 1] });
          break;
        }
      }
    }
    const uniqueItems = items => [...new Map(items.map(item => [item.row, item])).values()];
    const uniqueOrders = uniqueItems(orderRows);
    const uniquePayables = uniqueItems(payableRows);
    const orderSummary = summarizeAmounts(uniqueOrders.map(item => item.value));
    const payableSummary = summarizeAmounts(uniquePayables.map(item => item.value));
    const orderTotal = orderSummary.value;
    const payableTotal = payableSummary.value;
    const orderState = orderSummary.state;
    const payableState = payableSummary.state;
    const value = orderTotal ?? (payableState === "found" ? payableTotal : null);
    const state = value != null ? "found" : (orderState === "ambiguous" || payableState === "ambiguous" ? "ambiguous" : "missing");
    return { state, value, orderTotal, orderState, payableTotal, payableState };
  }

  function summarizeAmounts(values) {
    const amounts = [...new Set(values.filter(value => Number.isFinite(value)))];
    if (amounts.length === 1) return { state: "found", value: amounts[0] };
    if (amounts.length > 1) return { state: "ambiguous", value: null };
    return { state: "missing", value: null };
  }

  function readVerifiedOrderTotal(raw, expectedProductUrl) {
    if (!raw || !expectedProductUrl) return null;
    try {
      const record = JSON.parse(raw);
      const amount = Number(record?.amount);
      return record?.productUrl === expectedProductUrl && Number.isFinite(amount) && amount > 0
        ? amount
        : null;
    } catch (_) {
      return null;
    }
  }

  function checkoutFailureStatus(raw, expectedProductUrl, now = Date.now()) {
    if (!raw || !expectedProductUrl) return null;
    try {
      const record = JSON.parse(raw);
      const attempts = Math.max(0, Math.floor(Number(record?.attempts) || 0));
      const at = Number(record?.at);
      const error = normalize(record?.error);
      if (record?.productUrl !== expectedProductUrl || !attempts || !Number.isFinite(at) || !error) return null;
      // Checkout can transiently fail on Flipkart (for example, HTTP 500).
      // Keep the watch active and back off between retries instead of making
      // the user stop and restart it. Cap the delay to avoid a rapid loop.
      const delayMs = Math.min(5 * 60 * 1000, (/unavailable for purchase/i.test(error) ? 300000 : /rate limited|429/i.test(error) ? 30000 : 5000) * (3 ** Math.min(attempts - 1, 5)));
      const retryInMs = Math.max(0, at + delayMs - now);
      return { state: retryInMs > 0 ? "waiting" : "retry", attempts, error, retryInMs };
    } catch (_) {
      return null;
    }
  }

  function getAddressOptions() {
    const radios = [...document.querySelectorAll('input[type="radio"]')]
      .filter(radio => [...(radio.labels || [])].some(visible) || visible(radio.closest("label") || radio.parentElement));
    const semanticRadios = controls('[role="radio"]');
    const options = new Map();
    for (const element of [...radios, ...semanticRadios]) {
      const native = element.matches('input[type="radio"]') ? element : element.querySelector('input[type="radio"]') || element.closest("label")?.querySelector('input[type="radio"]');
      const label = native?.labels?.length ? [...native.labels].map(labelOf).join(" ") : labelOf(element.closest("label") || element.parentElement?.parentElement || element.parentElement);
      if (!label || /gift\s*card|credit\s*card|debit\s*card|upi|net banking|wallet/i.test(label)) continue;
      if (label.length < 24 || !/(?:\baddress\b|\bdeliver to\b|\bflat\b|\bhouse\b|\broad\b|\bstreet\b|\blane\b|\bsector\b|\bapartment\b|\b\d{6}\b)/i.test(label)) continue;
      const control = native || element;
      const key = native ? `${native.name}:${native.value}:${label}` : label;
      if (!options.has(key)) options.set(key, { radio: control, key, label: label.slice(0, 72), selected: control.checked === true || element.getAttribute("aria-checked") === "true" });
    }
    return [...options.values()];
  }

  function verifyDisplayedDeliveryAddress(value, hasChangeControl) {
    const text = normalize(value);
    const start = text.toLowerCase().indexOf("deliver to");
    const afterLabel = start >= 0 ? text.slice(start + "deliver to".length).replace(/^\s*:?\s*/, "") : "";
    const pinMatch = afterLabel.match(/\b\d{6}\b/);
    if (!hasChangeControl || !pinMatch || afterLabel.length < 18 || afterLabel.length > 700) {
      return { selected: false, label: "", pin: "" };
    }
    const pin = pinMatch[0];
    const label = afterLabel.slice(0, afterLabel.indexOf(pin) + pin.length).replace(/\bchange\b/ig, "").trim();
    if (label.length < 12) return { selected: false, label: "", pin: "" };
    return { selected: true, label: label.slice(0, 160), pin };
  }

  function displayedDeliveryAddress() {
    const candidates = controls("div, section, li, p, span")
      .filter(el => !el.closest?.("#gcx-panel"))
      .map(el => ({ element: el, text: labelOf(el) }))
      .filter(item => item.text.length >= 24 && item.text.length <= 700 && /deliver to/i.test(item.text) && /\b\d{6}\b/.test(item.text))
      .sort((a, b) => a.text.length - b.text.length);
    const verified = new Map();
    for (const candidate of candidates) {
      let node = candidate.element;
      for (let depth = 0; node && depth <= 6; depth++, node = node.parentElement) {
        const blockText = labelOf(node);
        if (blockText.length > 900) break;
        if (!/deliver to/i.test(blockText)) continue;
        const hasChange = [...(node.querySelectorAll?.('button, a, [role="button"]') || [])]
          .some(control => visible(control) && /^change$/i.test(labelOf(control)));
        const evidence = verifyDisplayedDeliveryAddress(blockText, hasChange);
        if (evidence.selected && (!verified.has(evidence.pin) || evidence.label.length < verified.get(evidence.pin).label.length)) {
          verified.set(evidence.pin, evidence);
        }
      }
    }
    return verified.size === 1 ? [...verified.values()][0] : { selected: false, label: "", pin: "" };
  }

  function readVerifiedAddress(raw, expectedProductUrl) {
    if (!raw || !expectedProductUrl) return null;
    try {
      const record = JSON.parse(raw);
      const pin = String(record?.pin || "");
      const label = normalize(record?.label);
      if (record?.productUrl === expectedProductUrl && record?.acceptedByFlipkart === true) {
        return {
          selected: true,
          label: "Selected address accepted by Flipkart",
          pin: "",
          key: `flipkart:${expectedProductUrl}`,
          source: "flipkart-continue"
        };
      }
      if (record?.productUrl !== expectedProductUrl || !/^\d{6}$/.test(pin) || label.length < 12) return null;
      return { selected: true, label, pin, key: `verified:${pin}:${label}`, source: "verified-checkout" };
    } catch (_) {
      return null;
    }
  }

  function selectedAddress(options, displayed = null, fallback = null) {
    const selected = options.filter(option => option.selected);
    if (selected.length === 1) {
      const label = selected[0].label;
      if (/^(deliver here|use this address|add new address)$/i.test(label)) return { selected: false, label: "" };
      return { selected: true, label: label || "Selected saved address", key: selected[0].key, source: "radio" };
    }
    if (options.length === 0 && displayed?.selected) {
      return { selected: true, label: displayed.label, pin: displayed.pin, key: `visible:${displayed.pin}:${displayed.label}`, source: "visible-summary" };
    }
    if (fallback?.selected) return fallback;
    return { selected: false, label: "" };
  }

  function productDiscountKind(summary, imageLabels = "") {
    if (/super[\s_-]*coins?|\b(?:using|redeem|emi|bank|card|exchange|cashback|membership|subscription)\b/i.test(summary + " " + imageLabels)) return "excluded";
    return /\b(?:coupon|special price|seller offer|product offer|extra discount)\b/i.test(summary) &&
      /(?:₹\s*[\d,]+|\d+\s*%)/.test(summary) ? "discount" : "unknown";
  }

  function findSingleCouponAction() {
    const candidates = controls('button, [role="button"]').filter(el => /^apply$/i.test(labelOf(el)) && !el.disabled && el.getAttribute("aria-disabled") !== "true");
    return unique(candidates);
  }

  function checkoutPageText() {
    if (!document.body?.cloneNode) return "";
    const page = document.body.cloneNode(true);
    page.querySelector?.("#gcx-panel")?.remove();
    return normalize(page.innerText || page.textContent || "");
  }

  function verifyCheckoutProduct(expectedTitle, pageText) {
    const expected = normalize(expectedTitle).toLowerCase();
    const signature = expected.slice(0, 60);
    if (signature.length < 24) return { state: "missing", matchedText: "" };
    // Flipkart sometimes repeats the collection name immediately after the brand.
    // Remove only the exact adjacent repetition from this watched title.
    let page = normalize(pageText).toLowerCase();
    const words = expected.split(" ");
    for (let end = Math.min(7, words.length - 2); end >= 2; end--) {
      const collection = words.slice(1, end).join(" ");
      const start = words[0] + " " + collection;
      page = page.replaceAll(start + " " + collection + " ", start + " ");
    }
    const first = page.indexOf(signature);
    if (first < 0) return { state: "missing", matchedText: "" };
    return page.indexOf(signature, first + signature.length) < 0
      ? { state: "found", matchedText: signature }
      : { state: "ambiguous", matchedText: "" };
  }

  function productImageKey(src) {
    if (!src) return "";
    try {
      const url = new URL(src, location.origin);
      if (!/(?:^|\.)flixcart\.com$/.test(url.hostname)) return "";
      return url.pathname.match(/\/image\/(?:\d+|original)\/(?:\d+\/)?(.+\/[^/]*original-[a-z0-9]+\.[a-z]+)$/i)?.[1] || "";
    } catch (_) { return ""; }
  }

  function rememberProductImage(watch) {
    sessionStorage.removeItem("gcx-item-image");
    if (!watch?.productId || location.href.split(/[?#]/)[0] !== watch.url) return;
    const images = [...document.images].filter(img => {
      const rect = img.getBoundingClientRect();
      const link = img.closest("a[href]")?.href;
      return rect.width >= 220 && rect.height >= 220 && visible(img) &&
        (!link || !link.includes("/p/") || link.split(/[?#]/)[0] === watch.url);
    });
    const key = images.map(img => productImageKey(img.currentSrc || img.src)).find(Boolean);
    if (key) sessionStorage.setItem("gcx-item-image", JSON.stringify({url:watch.url, pid:watch.productId, key}));
  }

  function verifyCatalogueItem(watch) {
    if (!watch?.productId || !watch?.url || !/\/viewcheckout/.test(location.pathname)) return false;
    const words = text => normalize(text).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(word => word !== "for").join(" ");
    const slug = words(new URL(watch.url).pathname.split("/p/")[0]);
    if (slug.length < 24) return false;
    const leaves = controls("div,span,p").filter(el => !el.children.length && !el.closest("#gcx-panel"));
    if (leaves.filter(el => /^qty\s*:/i.test(labelOf(el))).length !== 1) return false;
    const titles = leaves.filter(el => words(labelOf(el)) === slug);
    if (titles.length !== 1) return false;
    // Require independent SKU evidence from the order item's artwork.
    const models = (watch.title.match(/\b[A-Z0-9]{6,}\b/gi) || []).filter(word => /[a-z]/i.test(word) && /\d/.test(word));
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem("gcx-item-image")); } catch (_) {}
    const imageKey = saved?.url === watch.url && saved?.pid === watch.productId ? saved.key : "";
    const ids = [watch.productId, ...models].map(word => word.toLowerCase());
    let row = titles[0].parentElement;
    while (row && row !== document.body && !row.querySelector("#gcx-panel")) {
      if (/qty\s*:\s*1\b/i.test(row.innerText)) {
        const sources = [...row.querySelectorAll("img")].map(img => img.currentSrc || img.src);
        for (const el of row.querySelectorAll('[style*="background"]')) {
          const match = el.style.backgroundImage.match(/^url\(["']?(.*?)["']?\)$/);
          if (match) sources.push(match[1]);
        }
        return sources.some(src => {
          if (!src) return false;
          if (imageKey && productImageKey(src) === imageKey) return true;
          const url = new URL(src, location.origin);
          return /(?:^|\.)flixcart\.com$/.test(url.hostname) &&
            url.pathname.toLowerCase().split(/[^a-z0-9]+/).some(token => ids.includes(token));
        });
      }
      row = row.parentElement;
    }
    return false;
  }

  function readVerifiedProduct(raw, expectedProductUrl, expectedTitle) {
    if (!raw || !expectedProductUrl || !expectedTitle) return null;
    try {
      const record = JSON.parse(raw);
      if (record?.productUrl !== expectedProductUrl) return null;
      if (record.verifiedProductUrl === expectedProductUrl) {
        return { state: "found", url: expectedProductUrl, matchedText: "", source: record.source === "checkout-init" ? "checkout-init" : "checkout-summary" };
      }
      const signature = normalize(expectedTitle).toLowerCase().slice(0, 60);
      const matchedText = normalize(record?.matchedText).toLowerCase();
      return signature.length >= 24 && matchedText === signature
        ? { state: "found", url: "", matchedText, source: record.source === "checkout-init" ? "checkout-init" : "checkout-summary" }
        : null;
    } catch (_) {
      return null;
    }
  }

  function productLink(expectedTitle, verifiedFallback = null, watch = null) {
    const links = controls('a[href*="/p/"]');
    const uniqueLinks = [...new Map(links.map(link => [link.href.split(/[?#]/)[0], link])).values()];
    if (uniqueLinks.length > 1) return { state: "ambiguous", url: "" };
    if (uniqueLinks.length === 0) {
      const titleMatch = verifyCheckoutProduct(expectedTitle, checkoutPageText());
      if (titleMatch.state === "missing" && verifyCatalogueItem(watch)) return { state: "found", url: watch.url, source: "checkout-summary" };
      return titleMatch.state === "missing" && /\/payments(?:\/|\?|$)/i.test(location.pathname + location.search) && verifiedFallback?.state === "found"
        ? verifiedFallback
        : { state: titleMatch.state, url: "", matchedText: titleMatch.matchedText, source: "page" };
    }
    return { state: "found", url: uniqueLinks[0].href.split(/[?#]/)[0], matchedText: "", source: "page" };
  }

  function snapshot(expectedTitle = "", fallbackAddress = null, verifiedProductFallback = null, watch = null) {
    const product = productLink(expectedTitle, verifiedProductFallback, watch);
    const total = findTotal();
    const payment = selectedGiftCard(total);
    const addressOptions = getAddressOptions();
    const address = selectedAddress(addressOptions, displayedDeliveryAddress(), fallbackAddress);
    const problems = [];
    if (product.state !== "found") problems.push("Could not uniquely verify the product in checkout.");
    if (total.state !== "found") problems.push("Could not uniquely read the payable total.");
    if (!payment.selectedGiftCard) problems.push("Gift Card is not selected.");
    if (!address.selected) problems.push("A saved delivery address is not clearly selected.");
    const state = problems.length ? "blocked" : "ready";
    const guardKey = state === "ready" ? [product.url, total.value, address.label, payment.selectedGiftCard, payment.giftCardCoversTotal].join("|") : "";
    return {
      state,
      reason: problems[0] || "",
      productUrl: product.url || "",
      productMatchedText: product.matchedText || "",
      productSource: product.source || "page",
      productVerified: product.state === "found",
      productIdentity: product.url || product.matchedText || "",
      total: total.value,
      orderTotal: payment.orderTotal,
      totalState: total.state,
      payment,
      address,
      addressOptions,
      guardKey
    };
  }

  function isCheckoutPage() {
    const route = `${location.pathname} ${location.search}`;
    const body = labelOf(document.body);
    return /checkout|payment|cart|order-summary/i.test(route) || (/payment options/i.test(body) && /order summary/i.test(body));
  }

  function findFinalSubmitAction() {
    return findAction(["Pay Now", "Place Order", "Place your order", "Confirm Order"]);
  }

  function isOrderConfirmationPage() {
    const body = labelOf(document.body);
    return /order (?:placed|confirmed|successfully placed)|thank you for your order/i.test(body) && !findFinalSubmitAction().element;
  }

  window.GCXCheckout = { productDiscountKind, rememberProductImage, findAction, findContinueAction, findBuyNowAction, availabilityDecision, sellerAvailabilityState, findGiftCardOption, findSingleCouponAction, verifyCheckoutProduct, readVerifiedProduct, summarizeAmounts, readVerifiedOrderTotal, checkoutFailureStatus, verifyDisplayedDeliveryAddress, readVerifiedAddress, snapshot, isCheckoutPage, findFinalSubmitAction, isOrderConfirmationPage };
})();
