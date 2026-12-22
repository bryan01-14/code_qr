"""Captures d'écran de toutes les pages (téléphone + ordinateur). Serveur simulateur sur :3000."""
import sys
from playwright.sync_api import sync_playwright

OUT = sys.argv[1] if len(sys.argv) > 1 else "/tmp/shots"
B = "http://localhost:3000"

with sync_playwright() as p:
    br = p.chromium.launch()
    phone = dict(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    desk = dict(viewport={"width": 1366, "height": 900}, device_scale_factor=1)

    # Connexion
    for name, opts in (("m", phone), ("d", desk)):
        c = br.new_context(**opts); pg = c.new_page()
        pg.goto(B + "/"); pg.wait_for_selector("#auth:not([hidden])"); pg.wait_for_timeout(400)
        pg.screenshot(path=f"{OUT}/auth-{name}.png")
        c.close()

    # Vendeur (inscription + vente)
    c = br.new_context(**desk); pg = c.new_page()
    pg.goto(B + "/"); pg.wait_for_selector("#auth-switch")
    pg.click("#auth-switch"); pg.fill("#name", "Boutique Awa"); pg.fill("#phone", "0700000011"); pg.fill("#pin", "1234"); pg.click("#auth-submit")
    pg.wait_for_selector(".choice"); pg.wait_for_timeout(500)
    pg.screenshot(path=f"{OUT}/dash-empty-d.png", full_page=True)
    pg.click("#qty-plus"); pg.click("#sale-submit"); pg.wait_for_timeout(1200)
    pg.screenshot(path=f"{OUT}/dash-qr-d.png", full_page=True)
    sale_url = pg.inner_text("#cur-url")
    cookies = c.cookies()

    # même vendeur, sur téléphone
    m = br.new_context(**phone); m.add_cookies(cookies); mp = m.new_page()
    mp.goto(B + "/"); mp.wait_for_selector(".choice"); mp.wait_for_timeout(600)
    mp.click(".choice[data-id=film]"); mp.wait_for_timeout(400)
    mp.screenshot(path=f"{OUT}/dash-m.png", full_page=True)

    # Page client
    cp = br.new_context(**phone).new_page()
    cp.goto(sale_url.replace(sale_url.split("/pay/")[0], B)); cp.wait_for_selector("#view-pay:not([hidden])"); cp.wait_for_timeout(500)
    cp.screenshot(path=f"{OUT}/pay-m.png", full_page=True)
    # payer via le simulateur
    if cp.is_visible("#collect"):
        cp.click(".method"); cp.fill("#phone", "0102030405")
    cp.click("#pay-btn"); cp.wait_for_selector("#form:not([hidden])", timeout=8000); cp.wait_for_timeout(400)
    cp.screenshot(path=f"{OUT}/sim-m.png", full_page=True)
    cp.fill("#pin", "1234"); cp.click("#confirm"); cp.wait_for_selector("#view-paid:not([hidden])", timeout=10000); cp.wait_for_timeout(600)
    cp.screenshot(path=f"{OUT}/paid-m.png", full_page=True)

    pg.wait_for_timeout(3000)
    pg.screenshot(path=f"{OUT}/dash-paid-d.png", full_page=True)
    br.close()
print("ok")
