"""Check both locales of each edition on a Worker version before activation."""

import argparse
import hashlib
import json
import shutil
import time
from pathlib import Path
from urllib.error import HTTPError, URLError

from tools.static_site import open_delivery_receipt


def check(base, assets):
    from playwright.sync_api import sync_playwright

    for region in ("global", "jp"):
        path = "site-status/" + region + ".json"
        expected = json.loads((assets / path).read_bytes())
        for attempt in range(24):
            try:
                with open_delivery_receipt(base + "/" + path, timeout=15) as response:
                    if (
                        json.load(response) == expected
                        and response.headers.get("X-OurNotes-Delivery")
                        == "static-assets"
                    ):
                        break
            except (HTTPError, URLError, ValueError, TimeoutError):
                pass
            if attempt == 23:
                raise ValueError("Public version did not converge: " + path)
            time.sleep(5)
    with sync_playwright() as pw:
        chrome = shutil.which("google-chrome")
        browser = pw.chromium.launch(
            executable_path=str(Path(chrome).resolve()) if chrome else None
        )
        page = browser.new_page()
        for region in ("global", "jp"):
            for lang in ("zh-CN", "en"):
                for suffix in ("", "tools/song-ranking/", "rankings/"):
                    path = f"{region}/{lang}/{suffix}"
                    response = page.goto(
                        base + "/" + path, wait_until="domcontentloaded", timeout=60000
                    )
                    if (
                        response.status != 200
                        or response.headers.get("x-ournotes-delivery")
                        != "static-assets"
                    ):
                        raise ValueError("Missing static response: " + path)
                    received = response.body()
                    expected_html = (assets / path / "index.html").read_bytes()
                    if received != expected_html:
                        raise ValueError(f"Public HTML differs from candidate: {path} "
                                         f"received={hashlib.sha256(received).hexdigest()} "
                                         f"expected={hashlib.sha256(expected_html).hexdigest()}")
                    if suffix == "":
                        icon = page.locator("#site-navigation .nav-primary svg").first
                        width = icon.bounding_box(timeout=15000)["width"]
                        if not 0 < width <= 32:
                            raise ValueError(f"Homepage navigation icon is {width}px: {path}")
                    if suffix == "tools/song-ranking/":
                        page.locator('song-ranking tbody tr[data-podium="1"]').first.wait_for(
                            timeout=60000
                        )
                    print("OK", path, flush=True)
        browser.close()


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("url")
    p.add_argument("assets", type=Path)
    args = p.parse_args()
    check(args.url.rstrip("/"), args.assets)
