"""Replay the Nintendo support fixtures and verify the tracked product crosswalk."""

import csv
from datetime import date, datetime
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import unicodedata
from urllib.parse import urljoin, urlsplit
from uuid import UUID

ROOT = Path(__file__).resolve().parent
HOSTS = {"en-US": "en-americas-support.nintendo.com", "ja-JP": "support.nintendo.com"}
VERSION = r"(\d+(?:\.\d+)+[a-z]?)"
LABELS = {
    "en-US": re.compile(rf"(?:Latest update: )?Ver\.\s*{VERSION}\s*\(Released ([^)]+)\)"),
    "ja-JP": re.compile(rf"(?:更新データ)?Ver\.\s*{VERSION}\s*[［\[]([\d.]+)[］\]]"),
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def table(filename):
    with (ROOT / filename).open(encoding="utf-8", newline="") as stream:
        return list(csv.DictReader(stream, dialect="excel-tab"))


class ReleaseFragments(HTMLParser):
    def __init__(self, path):
        super().__init__()
        self.pages = {}
        self.page = None
        self.label = None
        self.feed(path.read_text(encoding="utf-8"))
        self.close()
        require(self.page is None and self.label is None, f"Unclosed fixture tags in {path}")

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == "section":
            url = attrs["data-url"]
            require(self.page is None and url not in self.pages, f"Duplicate fixture page: {url}")
            self.page = self.pages[url] = []
        if tag in {"a", "h2", "b"}:
            require(self.page is not None and self.label is None, f"Unexpected {tag} in fixture")
            self.label = (tag, attrs, [])

    def handle_data(self, data):
        if self.label is not None:
            self.label[2].append(data)

    def handle_endtag(self, tag):
        if self.label is not None and tag == self.label[0]:
            _, attrs, parts = self.label
            self.page.append((attrs, " ".join("".join(parts).split())))
            self.label = None
        if tag == "section":
            require(self.label is None, "Unclosed release label")
            self.page = None


def normalize_title(title):
    title = title.translate(str.maketrans({"™": None, "®": None, "’": "'"}))
    return " ".join(unicodedata.normalize("NFKC", title).casefold().split())


def verify_products(products):
    proof = json.loads((ROOT / "catalog-proof.json").read_text(encoding="utf-8"))
    by_id = {row["productId"]: row for row in proof["products"]}
    require(len(by_id) == len(proof["products"]) == len(products), "Duplicate or missing product evidence")
    require(len({row["game_data_api_id"] for row in products.values()}) == len(products), "Reused catalog ID")
    for row in products.values():
        title, nsuid, game_id, platform = (row[k] for k in ("title", "us_eshop_nsuid", "game_data_api_id", "platform"))
        require(re.fullmatch(r"700100\d{8}", nsuid) and str(UUID(game_id)) == game_id, f"Invalid product pin: {title}")
        observed = by_id.pop(nsuid)
        store = observed["store"]
        require(
            platform == "Nintendo Switch"
            and store["platforms"] == [platform]
            and store["dlcType"] is None
            and normalize_title(store["title"]) == normalize_title(title)
            and store["url"].startswith("https://www.nintendo.com/us/store/products/"),
            f"US base game does not match official store record: {title}",
        )
        tracked_price = {"store": "eshop", "productId": nsuid, "region": "us"}
        require(observed["trackedPrice"] == tracked_price, f"Untracked product: {nsuid}")
        candidates = [
            game["id"] for game in observed["catalogCandidates"]
            if normalize_title(game["name"]) == normalize_title(title) and platform in game["platforms"]
        ]
        require(candidates == [game_id], f"Missing or ambiguous Switch catalog match: {title}")
        require(observed["catalogMapping"] is None, f"Direct mapping differs from the recorded verdict: {nsuid}")


def support_url(url, locale):
    parsed = urlsplit(url)
    require(
        parsed.scheme == "https" and parsed.netloc == HOSTS[locale] and not parsed.query,
        f"Invalid support URL: {url}",
    )
    return parsed


def extract_page(source, fragments):
    game, locale, url = (source[key] for key in ("game", "locale", "resolved_url"))
    page = support_url(url, locale)
    requested = support_url(source["requested_url"], locale)
    require(not page.fragment and not requested.fragment, f"Unexpected source fragment: {url}")
    if locale == "en-US":
        require(
            requested == page and re.fullmatch(r"/app/answers/detail/a_id/\d+/", page.path),
            f"Invalid article path: {url}",
        )
    else:
        directory = requested.path.removesuffix("index.html")
        require(re.fullmatch(r"/jp/switch/software_support/[a-z\d]+/", directory), f"Invalid JP game directory: {url}")
        require(page.path.startswith(directory), f"JP redirect left the verified game directory: {url}")

    targets = {attrs["name"]: label for attrs, label in fragments if "name" in attrs}
    for attrs, label in fragments:
        match = LABELS[locale].fullmatch(label)
        require(match, f"Unknown release label in {url}: {label}")
        version, published = match.groups()
        if "name" in attrs:
            continue
        permalink = urljoin(url, attrs.get("href", ""))
        target = support_url(permalink, locale)
        if locale == "en-US" and "href" in attrs:
            require(
                target.path == page.path and targets.get(target.fragment) == label,
                f"Missing local version anchor: {permalink}",
            )
        if locale == "ja-JP":
            require(
                target.path.startswith(directory) and not target.fragment,
                f"JP version link left the verified game directory: {permalink}",
            )
        if (game, locale, version, published) == ("kirby-star-allies", "en-US", "1.1.1", "Mach 16, 2018"):
            normalized = ""
        else:
            format_ = "%B %d, %Y" if locale == "en-US" else "%Y.%m.%d"
            normalized = datetime.strptime(published, format_).date().isoformat()
        yield {
            "game": game, "locale": locale, "version": version, "official_date": published,
            "date": normalized, "precision": "day" if normalized else "", "url": permalink,
        }


def verify():
    product_rows = table("products.tsv")
    products = {row["game"]: row for row in product_rows}
    require(len(products) == len(product_rows), "Duplicate product pin")
    verify_products(products)
    pages = {locale: ReleaseFragments(ROOT / "fixtures" / f"{locale}.html").pages for locale in HOSTS}
    coverage = set()
    actual = []
    for source in table("sources.tsv"):
        game, locale, url = (source[key] for key in ("game", "locale", "resolved_url"))
        date.fromisoformat(source["checked_on"])
        if locale == "en-US":
            heading = source["support_title"].removeprefix("How to Update ").removesuffix(" Update History")
            require(normalize_title(heading) == normalize_title(products[game]["title"]), f"Article title differs: {url}")
        extracted = list(extract_page(source, pages[locale].pop(url)))
        require(extracted, f"No releases in fixture: {url}")
        actual.extend(extracted)
        coverage.add((game, locale))

    positive = {game for game, row in products.items() if row["verdict"] == "verified"}
    negative = {game for game, row in products.items() if row["verdict"] == "no_page_found"}
    require(len(positive) >= 10 and positive | negative == products.keys(), "Incomplete title verdicts")
    require(coverage == {(game, locale) for game in positive for locale in HOSTS}, "Incomplete regional coverage")
    require(not any(pages.values()), "Fixture page has no source record")
    verdict_rows = table("no-page.tsv")
    checked = {(row["game"], row["locale"]) for row in verdict_rows if row["result"]}
    require(checked == {(game, locale) for game in negative for locale in HOSTS}, "Missing no-page verdict")
    require(len(checked) == len(verdict_rows), "Duplicate no-page verdict")

    expected = table("releases.tsv")
    require(actual == expected, "Extracted versions, dates or links differ from releases.tsv")
    by_version = {(r["game"], r["locale"], r["version"]): r for r in actual}
    require(len(by_version) == len(actual), "Duplicate release version in a title and locale")
    require(by_version["splatoon-3", "en-US", "12.0.1"]["date"] == "2026-11-26", "Splatoon 3 US date changed")
    require(by_version["splatoon-3", "ja-JP", "12.0.1"]["date"] == "2026-11-27", "Splatoon 3 JP date changed")
    print(f"Verified {len(positive)} titles in US and JP, {len(actual)} releases, and {len(negative)} no-page titles")


if __name__ == "__main__":
    verify()
