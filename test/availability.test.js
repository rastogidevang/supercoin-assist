const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(new URL("../checkout.js", `file://${__filename}`), "utf8");
const window = {};
const documentMock = { nodes: [], bySelector: null, querySelectorAll(selector) {
  if (this.bySelector) return this.bySelector[selector] || [];
  if (selector.includes('a[href]')) return this.nodes.filter(node => !node.nonSemantic);
  return this.nodes;
} };
vm.runInNewContext(source, {
  window,
  document: documentMock,
  location: { pathname: "/", search: "" },
  getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" })
});

test("the enabled Flipkart Continue action is uniquely discoverable", () => {
  const button = {
    isConnected: true,
    disabled: false,
    innerText: "Continue",
    getAttribute: () => null,
    getClientRects: () => [{}]
  };
  documentMock.nodes = [button];
  const action = window.GCXCheckout.findAction(["Continue"]);
  assert.equal(action.state, "found");
  assert.equal(action.element, button);
  documentMock.nodes = [];
});

test("a visible Continue link with payment wording is discoverable", () => {
  const link = {
    isConnected: true,
    disabled: false,
    innerText: "Continue to Payment",
    getAttribute: () => null,
    getClientRects: () => [{}]
  };
  documentMock.nodes = [link];
  const action = window.GCXCheckout.findAction(["Continue"]);
  assert.equal(action.state, "found");
  assert.equal(action.element, link);
  documentMock.nodes = [];
});

test("a visible Flipkart Continue text control is discoverable without button semantics", () => {
  const control = {
    nonSemantic: true,
    isConnected: true,
    innerText: "Continue",
    children: [],
    getAttribute: () => null,
    getClientRects: () => [{}],
    click() {}
  };
  documentMock.nodes = [control];
  const action = window.GCXCheckout.findContinueAction();
  assert.equal(action.state, "found");
  assert.equal(action.element, control);
  documentMock.nodes = [];
});

test("Apply Gift Card text remains discoverable when Flipkart omits a label and checkbox role", () => {
  const control = {
    isConnected: true,
    innerText: "Apply Gift Card",
    children: [],
    getAttribute: () => null,
    getClientRects: () => [{}],
    closest: () => null,
    click() {}
  };
  documentMock.bySelector = {
    label: [],
    '[role="radio"], [role="checkbox"]': [],
    'label, button, [role="button"], [role="checkbox"], span, div, p, [tabindex]': [control]
  };
  const option = window.GCXCheckout.findGiftCardOption();
  assert.equal(option.state, "found");
  assert.equal(option.element, control);
  documentMock.bySelector = null;
});

test("a visible Buy Now signal can confirm availability when Flipkart API is unknown", () => {
  const result = window.GCXCheckout.availabilityDecision({
    tapworthy: { ok: true, matched: false },
    sellers: { ok: false, error: "temporary endpoint error" },
    buyNow: true
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { available: true, source: "Flipkart page", error: "" });
});

test("an API error without a page signal remains unknown instead of out of stock", () => {
  const result = window.GCXCheckout.availabilityDecision({
    tapworthy: { ok: true, matched: false },
    sellers: { ok: false, error: "temporary endpoint error" },
    buyNow: false
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { available: false, source: "", error: "temporary endpoint error" });
});

test("an unrecognized seller response is unknown, not out of stock", () => {
  assert.equal(window.GCXCheckout.sellerAvailabilityState({ RESPONSE: { product: { title: "Example" } } }), "UNKNOWN");
});

test("an explicit Buy Now seller action confirms stock", () => {
  assert.equal(window.GCXCheckout.sellerAvailabilityState({ RESPONSE: { product: { productActionButtonType: "BUY_NOW" } } }), "IN_STOCK");
});

test("Flipkart seller serviceability confirms availability for the checked PIN", () => {
  assert.equal(window.GCXCheckout.sellerAvailabilityState({
    RESPONSE: { pageContext: { trackingDataV2: { serviceable: true } } }
  }), "IN_STOCK");
});

test("unserviceable PINs are distinguished from national out-of-stock", () => {
  assert.equal(window.GCXCheckout.sellerAvailabilityState({
    RESPONSE: { product: { npsListing: { serviceable: false } } }
  }), "NOT_SERVICEABLE");
});

test("checkout product title verifies the watched item when Flipkart renders no product link", () => {
  const result = window.GCXCheckout.verifyCheckoutProduct(
    "Honeywell Air Touch V5 4 stage filtration, Covers 589 sq.ft,H13 HEPA Filter, WiFi App",
    "Deliver to Example Recipient Honeywell Air Touch V5 4 stage filtration, Covers 589 sq.ft,H13 HEPA ..."
  );
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { state: "found", matchedText: "honeywell air touch v5 4 stage filtration, covers 589 sq.ft," });
});

test("product verification carries across checkout only for the exact watched product", () => {
  const productUrl = "https://www.flipkart.com/example/p/itm123";
  const title = "Honeywell Air Touch V5 4 stage filtration, Covers 589 sq.ft,H13 HEPA Filter";
  const signature = title.toLowerCase().slice(0, 60);
  const record = JSON.stringify({ productUrl, matchedText: signature });
  assert.deepEqual(JSON.parse(JSON.stringify(window.GCXCheckout.readVerifiedProduct(record, productUrl, title))), {
    state: "found", url: "", matchedText: signature, source: "checkout-summary"
  });
  assert.equal(window.GCXCheckout.readVerifiedProduct(record, "https://www.flipkart.com/other/p/itm456", title), null);
  assert.equal(window.GCXCheckout.readVerifiedProduct(record, productUrl, "Different product title"), null);
});

test("checkout product title does not verify when it is absent from the order page", () => {
  const result = window.GCXCheckout.verifyCheckoutProduct(
    "Honeywell Air Touch V5 4 stage filtration, Covers 589 sq.ft,H13 HEPA Filter, WiFi App",
    "Deliver to Example Recipient Example product"
  );
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { state: "missing", matchedText: "" });
});

test("repeated checkout title evidence stays ambiguous", () => {
  const title = "Honeywell Air Touch V5 4 stage filtration, Covers 589 sq.ft,H13 HEPA Filter, WiFi App";
  const signature = title.toLowerCase().slice(0, 60);
  const result = window.GCXCheckout.verifyCheckoutProduct(title, `${signature} item ${signature}`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { state: "ambiguous", matchedText: "" });
});

test("duplicate checkout totals are accepted only when every visible amount agrees", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(window.GCXCheckout.summarizeAmounts([11625, 11625]))), { state: "found", value: 11625 });
  assert.deepEqual(JSON.parse(JSON.stringify(window.GCXCheckout.summarizeAmounts([11625, 11249]))), { state: "ambiguous", value: null });
});

test("stored all-in total is reused only for the same watched product", () => {
  const record = JSON.stringify({ productUrl: "https://www.flipkart.com/example/p/itm123", amount: 11625 });
  assert.equal(window.GCXCheckout.readVerifiedOrderTotal(record, "https://www.flipkart.com/example/p/itm123"), 11625);
  assert.equal(window.GCXCheckout.readVerifiedOrderTotal(record, "https://www.flipkart.com/other/p/itm456"), null);
  assert.equal(window.GCXCheckout.readVerifiedOrderTotal(JSON.stringify({ productUrl: "x", amount: 0 }), "x"), null);
});

test("a visible delivery summary with a PIN and Change control confirms the selected address", () => {
  const result = window.GCXCheckout.verifyDisplayedDeliveryAddress(
    "Deliver to: Example Recipient HOME Unit 42, Example City 111111 0000000000",
    true
  );
  assert.equal(result.selected, true);
  assert.equal(result.pin, "111111");
  assert.match(result.label, /Example Recipient HOME/);
});

test("delivery text without a Change control or PIN is not treated as a selected saved address", () => {
  assert.equal(window.GCXCheckout.verifyDisplayedDeliveryAddress("Deliver to: Example Recipient HOME Example City 111111", false).selected, false);
  assert.equal(window.GCXCheckout.verifyDisplayedDeliveryAddress("Deliver to: Example Recipient HOME", true).selected, false);
});

test("verified address evidence is reused only for the same watched product", () => {
  const record = JSON.stringify({ productUrl: "https://www.flipkart.com/example/p/itm123", label: "Example Recipient HOME Example City 111111", pin: "111111" });
  assert.equal(window.GCXCheckout.readVerifiedAddress(record, "https://www.flipkart.com/example/p/itm123").selected, true);
  assert.equal(window.GCXCheckout.readVerifiedAddress(record, "https://www.flipkart.com/other/p/itm456"), null);
});

test("Flipkart accepting Continue confirms the selected delivery address for this product", () => {
  const productUrl = "https://www.flipkart.com/example/p/itm123";
  const record = JSON.stringify({ productUrl, acceptedByFlipkart: true });
  assert.deepEqual(JSON.parse(JSON.stringify(window.GCXCheckout.readVerifiedAddress(record, productUrl))), {
    selected: true,
    label: "Selected address accepted by Flipkart",
    pin: "",
    key: `flipkart:${productUrl}`,
    source: "flipkart-continue"
  });
});

test("checkout failures keep retrying with a backoff", () => {
  const productUrl = "https://www.flipkart.com/example/p/itm123";
  const raw = JSON.stringify({ productUrl, error: "Flipkart could not open checkout (503).", at: 1000, attempts: 1 });
  assert.deepEqual(JSON.parse(JSON.stringify(window.GCXCheckout.checkoutFailureStatus(raw, productUrl, 2000))), {
    state: "waiting", attempts: 1, error: "Flipkart could not open checkout (503).", retryInMs: 4000
  });
  assert.equal(window.GCXCheckout.checkoutFailureStatus(raw, productUrl, 7000).state, "retry");
  const laterAttempt = JSON.stringify({ productUrl, error: "failed", at: 1000, attempts: 3 });
  assert.equal(window.GCXCheckout.checkoutFailureStatus(laterAttempt, productUrl, 999999).state, "retry");
  assert.equal(window.GCXCheckout.checkoutFailureStatus(raw, "https://www.flipkart.com/other/p/itm456", 2000), null);
});

test("rate-limited checkout waits 30 seconds and repeated failures resume after five minutes", () => {
  const status = (attempts, elapsed) => window.GCXCheckout.checkoutFailureStatus(
    JSON.stringify({ productUrl: "watch", error: "Rate limited (429)", attempts, at: 1000 }),
    "watch", 1000 + elapsed);
  assert.equal(status(1, 1000).retryInMs, 29000);
  assert.equal(status(1, 30000).state, "retry");
  assert.equal(status(50, 299999).state, "waiting");
  assert.equal(status(50, 300000).state, "retry");
});

test("a duplicated collection name still identifies the same Classique watch", () => {
  const title = "Titan Classique Slim Wear 2 Hands + Date@3H ice blue Dial Silver ...more";
  const summary = "Titan Classique Slim Wear Classique Slim Wear 2 Hands + Date@3H ice blue Dial Silver Strap Analog Watch";
  assert.equal(window.GCXCheckout.verifyCheckoutProduct(title, summary).state, "found");
  assert.equal(window.GCXCheckout.verifyCheckoutProduct(title, summary + " " + summary).state, "ambiguous");
  assert.equal(window.GCXCheckout.verifyCheckoutProduct(title, summary.replace("ice blue", "black")).state, "missing");
});

test("confirmed unavailable listings back off for five minutes", () => {
  const url = "https://www.flipkart.com/watch/p/example";
  const record = JSON.stringify({ productUrl: url, error: "This listing is unavailable for purchase", attempts: 1, at: 10000 });
  assert.equal(window.GCXCheckout.checkoutFailureStatus(record, url, 11000).retryInMs, 299000);
});

test("ordinary product discounts exclude SuperCoins and payment-dependent offers", () => {
  const kind = window.GCXCheckout.productDiscountKind;
  assert.equal(kind("Seller offer · ₹50 off · Apply"), "discount");
  assert.equal(kind("Coupon · 10% off · Apply"), "discount");
  assert.equal(kind("Coupon · ₹50 off using 50 SuperCoins · Apply"), "excluded");
  assert.equal(kind("Coupon · ₹50 off · Apply", "supercoin-icon"), "excluded");
  assert.equal(kind("Bank offer · 10% off · Apply"), "excluded");
  assert.equal(kind("₹50 off · Apply"), "unknown");
});
