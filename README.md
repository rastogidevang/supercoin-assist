# SuperCoin Assist — Gift Card Checkout

A local Chrome extension for watching Flipkart wishlist and product offers, speeding through the order flow, and selecting a Gift Card already attached to your Flipkart account. It does not collect or store gift card numbers, PINs, card details, or OTPs.

## Install

1. Extract this folder.
2. Open `chrome://extensions` in Chrome and enable Developer mode.
3. Choose **Load unpacked** and select this folder.
4. Open Flipkart and sign in normally. The assistant panel appears on Flipkart pages.

## Watch a product

1. Review the shared watchlist rule above the product. To change the ordering mode or per-order limit, choose **Edit shared rule**, then **Save for all watched products**. On the product page, choose **Add this product**.
2. To watch more products, either open each Flipkart product in its own tab and choose **Add this product**, or choose **Browse Tapworthy deals**, search and select multiple catalogue entries, then choose **Add selected products**. Catalogue selection adds those entries to the saved watch list and opens their product tabs in the background. Keep each watched product tab open. The list shows the age of each product's last check; use the × next to a product to stop only that watch. There is no fixed product-count limit, though browser and service response times affect how quickly every item is revisited.
3. The **Monitoring** switch pauses and resumes all watch checks without clearing the watch list or checkout settings. Product tabs share one fair check queue so they do not all poll the services at once. Each turn checks Telegram, Tapworthy, and Flipkart for that tab's exact product; Flipkart's seller check covers up to three saved delivery PINs. A turn starts about once per second when the previous turn has completed, so each product's displayed check age depends on the number of watches and response time. A new Telegram post must link to the exact watched Flipkart product ID and say “back in stock” or “in stock” to count as confirmation. Existing posts are ignored when a watch first starts, so an old alert cannot trigger checkout. A “catalogue did not return this product” message describes that check only; it does not stop the watch or establish that the product is out of stock. If a source cannot be checked, its result remains unknown and polling continues.
4. When a new matching Telegram alert, Tapworthy, Flipkart's seller response, or the enabled Buy Now control confirms availability for that exact product, it opens checkout. SuperCoin benefits and other product offers have independent switches.
5. On your wishlist, open **Checkout settings** and enable **Watch wishlist too** to list eligible SuperCoin deals and receive notifications.

The extension does not click Flipkart's native product-page Buy Now button. As Tapworthy does, it uses Flipkart's cart and checkout APIs to open checkout directly, without waiting for the page button to update. On Flipkart's address/checkout page, it verifies the watched product by its unique product link or, on layouts without a product link, a unique match of the watched title. It carries that product proof forward because Flipkart's payment page may not display the product title, then clicks Flipkart's enabled Continue button so Flipkart can validate the selected delivery address. It carries that confirmation and the order total across to the payment page as well. Repeated displays of the same total are treated as one amount, while conflicting totals still pause order submission. Gift Card, order total, and coverage checks happen on the payment page.

If opening checkout fails, the extension shows the actual failure and retries after increasing delays, up to five minutes between attempts. Rate limits start with a 30-second cooldown. Checkout network requests time out instead of leaving the panel indefinitely on “Opening checkout…”.

## Checkout modes

- **Place orders automatically off (default):** after opening checkout, the extension can apply a uniquely identified SuperCoin benefit, select a uniquely identified Gift Card option, apply one uniquely available checkout coupon when enabled, and prepare a final confirmation button. It carries the fee-inclusive order total across the address-to-payment navigation. If the total is unclear, it can still open payment so you can select Gift Card, but it will not prepare or submit an order until the full total is verified. Review the selected saved address, Gift Card, total, and delivery details before confirming.
- **Place orders automatically on:** the extension submits one order only when it can verify the watched product, one selected saved address, the Gift Card as the selected payment method, a visible Gift Card balance that covers the total, a readable total under the configured cap, and one unambiguous final order button. It rechecks those details immediately before submitting and never retries a submission automatically. A shared checkout lock allows only one watched product to be in checkout at a time; it clears after an order completes, the owning tab closes, or the lock expires.

Use **Maximum order total** to set the order cap. Auto checkout is off by default. If a page, selector, address, total, or balance is unclear, the assistant stops. Flipkart can change its page structure or payment flow at any time; review the actual Flipkart checkout page before placing an order.

## Saved addresses and coupons

The assistant reads visible saved-address choices and lets you select one from the panel when it can identify them. It does not save address text in extension storage. If the address controls are ambiguous, choose directly on Flipkart. The **Auto-apply SuperCoin benefit** switch keeps your previous product-offer preference. **Auto-apply other product offers** starts off. Enable it to apply a single explicitly labeled product discount or coupon on the product page. Bank, EMI, exchange and cashback offers are excluded. At checkout, **Auto-apply checkout coupon** applies a coupon only when there is exactly one visible **Apply** action; if there are multiple offers, choose one yourself.

## Privacy and limits

- Data remains in Chrome's local extension storage: watch preferences, product URL/title, and order cap.
- Availability checks send the watched product ID (not your Flipkart cookies, gift-card details, address, or payment details) to `https://api.tapworthy.in/catalogue`. The request does not include Flipkart cookies.
- Telegram checks read the public channel preview at `https://t.me/s/Flipkart_scdeals_PranayCC` without Telegram sign-in or cookies. The extension does not send product details to Telegram; it matches post links locally against the watched product ID.
- Flipkart seller checks send up to three saved PINs to Flipkart's own product-sellers endpoint on each briefly cached availability cycle. The latest checkout history for each product is saved locally and can include the stock and checkout PINs.
- Checkout requests go to Flipkart's cart and checkout APIs using your signed-in Flipkart session. Gift Card details remain with Flipkart; no card-payment or OTP flow is included.
- The extension has access to Flipkart pages and its cart API hosts, the Tapworthy catalogue, the public Telegram preview, local storage, and notifications.
- Gift Card details remain with Flipkart; no card-payment or OTP flow is included.
- Automated checkout is best-effort and cannot be guaranteed foolproof because Flipkart's live checkout UI, eligibility, and available balance are controlled by Flipkart.
- The reference store listing could not be accessed during this update, so exact feature parity with the original extension is not verified. Known published descriptions include product monitoring, alerts, saved-address handling, coupon application, and faster checkout.

Expand **Last checkout attempt per product** for the recorded stages. Enable **Sound when checkout needs attention** in Checkout settings for an optional chime. Preferences apply across open Flipkart tabs.
