"""Run against local HTML fixtures with a fresh Chrome profile."""
import tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright

ext = Path(__file__).resolve().parents[1]
origin = 'https://www.flipkart.com'
product = origin + '/sample/p/itm123'
fixture = f"""<a href="{product}">Example watch</a>
<div>Deliver to: Example recipient Example Street 560002 <button>Change</button></div>
<div><span>Order total</span> ₹400</div><div><span>Total payable</span> ₹0</div>
<label><input type="checkbox" id="gift">Apply Gift Card</label>
<button id="final" onclick="document.body.dataset.clicks=Number(document.body.dataset.clicks||0)+1">Confirm Order</button>"""
with tempfile.TemporaryDirectory() as profile, sync_playwright() as pw:
    ctx = pw.chromium.launch_persistent_context(profile, executable_path=pw.chromium.executable_path,
        headless=True, args=[f'--disable-extensions-except={ext}', f'--load-extension={ext}'])
    ctx.route('**/*', lambda route: route.fulfill(content_type='text/html; charset=utf-8', body=fixture)
              if route.request.url.startswith(origin+'/') else route.abort())
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
    worker.evaluate('(url)=>chrome.storage.local.set({productWatches:[{url,title:"Example watch"}],autoSubmit:true, attentionSound:true, maxOrderValue:350})',product)
    page = ctx.new_page()
    page.add_init_script(f'sessionStorage.setItem("gcx-active-watch-url","{product}");sessionStorage.setItem("gcx-stock-pin:{product}","560001")')
    page.goto(origin+'/payments')
    page.wait_for_function('document.querySelector("#gift").checked')
    page.wait_for_function('document.querySelector("#gcx-attempts").textContent.includes("exceeds")', timeout=5000)
    history = page.locator('#gcx-attempts').text_content()
    assert '560001' in history and '560002' in history and 'different' in history
    assert 'full coverage confirmed' in history and 'button found' in history
    assert page.locator('body').get_attribute('data-clicks') is None
    page.wait_for_timeout(600)
    assert worker.evaluate('chrome.offscreen.hasDocument()')
    other = ctx.new_page()
    other.goto(origin+'/home')
    other.wait_for_selector('#gcx-panel')
    other.locator('summary').filter(has_text='Checkout settings').click()
    for control in ['gcx-coupon','gcx-product-offer','gcx-sound']:
        other.locator('label').filter(has=other.locator('#'+control)).click()
        page.wait_for_function('(id)=>!document.getElementById(id).checked', arg=control)
    other.locator('#gcx-rule-editor summary').click()
    other.locator('label').filter(has=other.locator('#gcx-auto')).click()
    other.locator('#gcx-cap').fill('500')
    other.locator('#gcx-save-rule').click()
    page.wait_for_function('document.querySelector("#gcx-cap").value==="500"')
    page.wait_for_selector('#gcx-confirm-pay')
    assert page.locator('body').get_attribute('data-clicks') is None
    page.locator('#final').evaluate('(el)=>el.disabled=true')
    other.locator("#gcx-rule-editor summary").click()
    other.locator("label").filter(has=other.locator("#gcx-auto")).click()
    other.locator("#gcx-save-rule").click()
    page.wait_for_function('document.querySelector("#gcx-attempts").textContent.includes("final button missing")')
    assert page.locator('body').get_attribute('data-clicks') is None
    page.locator('#final').evaluate('(el)=>el.disabled=false')
    page.wait_for_function('document.body.dataset.clicks==="1"')
    page.wait_for_timeout(2400)
    assert page.locator('body').get_attribute('data-clicks')=='1'
    other.reload()
    other.wait_for_function('document.querySelector("#gcx-attempts")?.textContent.includes("Final order click attempted")')
    ctx.close()
print("Passed simulated gift-card checkout, cap, PIN mismatch, sound dispatch, cross-tab updates, history, and duplicate-click guard.")
