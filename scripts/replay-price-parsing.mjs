import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

import {
  CONFIRMING_NUMBER,
  eaDetailBody,
  epicBody,
  literalsReadAs,
  MALFORMED_PERCENTAGES,
  parseRawGiveaway,
  RAW_GIVEAWAYS,
  rawGiveaway,
  steamYenBody,
} from "../test/raw-giveaways.ts";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const pick = (p) => sorted[Math.min(n - 1, Math.max(0, Math.ceil(n * p) - 1))];
  const mid = n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const q1 = pick(0.25);
  const q3 = pick(0.75);
  const mean = sorted.reduce((acc, v) => acc + v, 0) / n;
  return {
    n,
    min: Number(sorted[0].toFixed(3)),
    q1: Number(q1.toFixed(3)),
    median: Number(mid.toFixed(3)),
    mean: Number(mean.toFixed(3)),
    q3: Number(q3.toFixed(3)),
    p95: Number(pick(0.95).toFixed(3)),
    max: Number(sorted[n - 1].toFixed(3)),
    iqr: Number((q3 - q1).toFixed(3)),
    raw: values.map((v) => Number(v.toFixed(3))),
  };
}

function compareTiming(baseStats, candStats) {
  const absDeltaMs = Number((candStats.median - baseStats.median).toFixed(3));
  const relDeltaPct =
    baseStats.median === 0
      ? 0
      : Number((((candStats.median - baseStats.median) / baseStats.median) * 100).toFixed(2));
  const noiseFloor = Math.max(baseStats.iqr, candStats.iqr, 0.05);
  return {
    base: baseStats,
    candidate: candStats,
    absDeltaMs,
    relDeltaPct,
    withinNoise: Math.abs(absDeltaMs) <= noiseFloor,
    noiseFloorMs: Number(noiseFloor.toFixed(3)),
  };
}

function priceState(offer) {
  if (offer.status === "stale") return "expired";
  if (offer.status !== "priced" || offer.price === null) return "missing";
  return offer.price.finalMinor === 0 ? "free" : "priced";
}

function readFixture(relPath) {
  return readFileSync(resolve("test/fixtures", relPath), "utf8");
}

function readJsonFixture(relPath) {
  return JSON.parse(readFixture(relPath));
}

function asRequestedPsn(fixture) {
  const clone = structuredClone(fixture);
  if (clone?.data?.categoryGridRetrieve?.pageInfo) {
    clone.data.categoryGridRetrieve.pageInfo.size = 100;
  }
  return JSON.stringify(clone);
}

function buildHistoricalCorpus() {
  const items = [];
  const add = (store, id, kind, region, body, extra = {}) =>
    items.push({ store, id, kind, region, body, extra });

  for (const [code, currency, file] of [
    ["us", "USD", "steam-appdetails-us.json"],
    ["de", "EUR", "steam-appdetails-de.json"],
    ["jp", "JPY", "steam-appdetails-jp.json"],
  ]) {
    const body = readFixture(file);
    add("steam", file, "batch", { code, currency }, body, { ids: Object.keys(JSON.parse(body)) });
  }
  const top100 = readJsonFixture("steam-top100-6regions.json");
  const steamRegionMap = { us: "USD", gb: "GBP", de: "EUR", jp: "JPY", br: "BRL", ca: "CAD" };
  for (const [code, payload] of Object.entries(top100.regions)) {
    const currency = steamRegionMap[code];
    if (!currency) continue;
    add("steam", `steam-top100:${code}`, "batch", { code, currency }, JSON.stringify(payload), {
      ids: top100.ids,
    });
  }

  for (const [file, code, currency] of [
    ["gog/catalog_us_usd_game.json", "us", "USD"],
    ["gog/catalog_us_usd_game_lastpage.json", "us", "USD"],
    ["gog/catalog_us_usd_dlc.json", "us", "USD"],
    ["gog/catalog_us_usd_pack.json", "us", "USD"],
    ["gog/catalog_us_usd_free.json", "us", "USD"],
    ["gog/catalog_de_eur_game.json", "de", "EUR"],
    ["gog/catalog_jp_usd_game.json", "jp", "JPY"],
    ["gog/catalog_ru_rub_game.json", "ru", "RUB"],
  ]) {
    add("gog", file, "gog_catalog", { code, currency }, readFixture(file));
  }
  add(
    "gog",
    "gog/prices_us.json",
    "gog_prices",
    { code: "us", currency: "USD" },
    readFixture("gog/prices_us.json"),
  );
  add(
    "gog",
    "gog/prices_de.json",
    "gog_prices",
    { code: "de", currency: "EUR" },
    readFixture("gog/prices_de.json"),
  );

  add(
    "epic",
    "epic/free_games_us.json",
    "epic_free",
    { code: "us", currency: "USD" },
    readFixture("epic/free_games_us.json"),
  );
  for (const [file, code, currency] of [
    ["epic/search_us_newest.json", "us", "USD"],
    ["epic/search_us_onsale.json", "us", "USD"],
    ["epic/search_br_onsale.json", "br", "BRL"],
    ["epic/search_jp_onsale.json", "jp", "JPY"],
  ]) {
    add("epic", file, "epic_search", { code, currency }, readFixture(file));
  }

  for (const [file, code, currency, key] of [
    ["battlenet/family-diablo-iv.us.rsc", "us", "USD", "battlenet|family|US|diablo-iv"],
    ["battlenet/family-diablo-iv.eu.rsc", "de", "EUR", "battlenet|family|EU|diablo-iv"],
    ["battlenet/family-diablo-iv.kr.rsc", "kr", "KRW", "battlenet|family|KR|diablo-iv"],
    ["battlenet/family-diablo-iv.tw.rsc", "tw", "TWD", "battlenet|family|TW|diablo-iv"],
    ["battlenet/family-overwatch.us.rsc", "us", "USD", "battlenet|family|US|overwatch"],
    [
      "battlenet/family-world-of-warcraft.us.rsc",
      "us",
      "USD",
      "battlenet|family|US|world-of-warcraft",
    ],
    [
      "battlenet/product-diablo-iv-lord-of-hatred.us.rsc",
      "us",
      "USD",
      "battlenet|product|US|diablo-iv|lord-of-hatred",
    ],
    [
      "battlenet/product-diablo-iv-platinum.us.rsc",
      "us",
      "USD",
      "battlenet|product|US|diablo-iv|platinum",
    ],
  ]) {
    add("battlenet", file, "listing", { code, currency }, readFixture(file), {
      entry: { key, url: "https://us.shop.battle.net/en-us" },
    });
  }

  for (const [file, code, currency, key, wrap] of [
    [
      "psn/grid-en-us-ps5-page1.json",
      "us",
      "USD",
      "psn:grid:US:44d8bb20-653e-431e-8ad0-c0a365f68d2f:0",
      false,
    ],
    [
      "psn/grid-en-us-deals-newhash.json",
      "us",
      "USD",
      "psn:grid:US:44d8bb20-653e-431e-8ad0-c0a365f68d2f:0",
      true,
    ],
    [
      "psn/grid-de-de-deals.json",
      "de",
      "EUR",
      "psn:grid:DE:44d8bb20-653e-431e-8ad0-c0a365f68d2f:0",
      true,
    ],
    [
      "psn/grid-ja-jp-deals.json",
      "jp",
      "JPY",
      "psn:grid:JP:44d8bb20-653e-431e-8ad0-c0a365f68d2f:0",
      true,
    ],
  ]) {
    const raw = readJsonFixture(file);
    add(
      "psn",
      file,
      "listing",
      { code, currency },
      wrap ? asRequestedPsn(raw) : JSON.stringify(raw),
      {
        entry: { key, url: "https://web.np.playstation.com/api/graphql/v1/op" },
      },
    );
  }
  for (const [file, code, currency] of [
    ["psn/product-en-us-sale.json", "us", "USD"],
    ["psn/product-en-us-plus-discount.json", "us", "USD"],
    ["psn/product-en-us-plus-catalog.json", "us", "USD"],
    ["psn/product-en-us-plus-trial.json", "us", "USD"],
    ["psn/product-en-gb-ea-trial.json", "gb", "GBP"],
    ["psn/product-ja-jp.json", "jp", "JPY"],
    ["psn/product-ko-kr.json", "kr", "KRW"],
  ]) {
    const raw = readJsonFixture(file);
    const productId = raw.data.productRetrieve.id;
    add("psn", file, "detail", { code, currency }, JSON.stringify(raw), { productId });
  }

  for (const [file, code, currency, offset] of [
    ["ea/list-us-offset20.json", "us", "USD", 20],
    ["ea/list-de-offset20.json", "de", "EUR", 20],
    ["ea/list-jp-offset20.json", "jp", "JPY", 20],
    ["ea/list-pl-offset20.json", "pl", "PLN", 20],
  ]) {
    add("ea", file, "listing", { code, currency }, readFixture(file), {
      entry: { key: `ea:list:${code}:${offset}`, url: "https://drop-api.ea.com/games" },
    });
  }
  for (const [file, code, currency, slug] of [
    ["ea/game-apex-legends-us.json", "us", "USD", "apex-legends/apex-legends"],
    ["ea/game-battlefield-1-us.json", "us", "USD", "battlefield/battlefield-1"],
    ["ea/game-battlefield-1-de.json", "de", "EUR", "battlefield/battlefield-1"],
    ["ea/game-battlefield-1-jp.json", "jp", "JPY", "battlefield/battlefield-1"],
  ]) {
    add("ea", file, "detail", { code, currency }, readFixture(file), { productId: slug });
  }

  for (const [file, code, currency] of [
    ["xbox/displaycatalog-browse-us.json", "us", "USD"],
    ["xbox/displaycatalog-browse-us-canary.json", "us", "USD"],
    ["xbox/displaycatalog-browse-jp.json", "jp", "JPY"],
  ]) {
    const parsed = readJsonFixture(file);
    const ids = (parsed.Products ?? []).map((p) => p.ProductId).filter(Boolean);
    add("xbox", file, "batch", { code, currency }, JSON.stringify(parsed), { ids });
  }
  for (const [file, code, currency] of [
    ["xbox/emerald-browse-onsale-us.json", "us", "USD"],
    ["xbox/emerald-browse-gamepass-us.json", "us", "USD"],
    ["xbox/emerald-browse-all-jp.json", "jp", "JPY"],
  ]) {
    add("xbox", file, "xbox_emerald", { code, currency }, readFixture(file));
  }

  add(
    "eshop",
    "eshop/algolia-slice-us.json",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("eshop/algolia-slice-us.json"),
    {
      entry: {
        key: "eshop:full:us:0-5000",
        url: "https://u3b6gr4ua3-dsn.algolia.net/1/indexes/*/queries",
      },
    },
  );
  add(
    "eshop",
    "eshop/algolia-deals-ca.json",
    "listing",
    { code: "ca", currency: "CAD" },
    readFixture("eshop/algolia-deals-ca.json"),
    {
      entry: {
        key: "eshop:deals:ca:0-5000",
        url: "https://u3b6gr4ua3-dsn.algolia.net/1/indexes/*/queries",
      },
    },
  );
  add(
    "eshop",
    "eshop/solr-en-gb.json",
    "listing",
    { code: "gb", currency: "GBP" },
    readFixture("eshop/solr-en-gb.json"),
    {
      entry: { key: "eshop:full:gb:p0", url: "https://searching.nintendo-europe.com/en/select" },
    },
  );
  add(
    "eshop",
    "eshop/solr-de-de.json",
    "listing",
    { code: "de", currency: "EUR" },
    readFixture("eshop/solr-de-de.json"),
    {
      entry: { key: "eshop:full:de:p0", url: "https://searching.nintendo-europe.com/de/select" },
    },
  );
  add(
    "eshop",
    "eshop/price-api-gb.json",
    "eshop_prices",
    { code: "gb", currency: "GBP" },
    readFixture("eshop/price-api-gb.json"),
  );

  for (const [file, code, currency] of [
    ["fanatical/us_full_page0.json", "us", "USD"],
    ["fanatical/us_hot_canary.json", "us", "USD"],
    ["fanatical/ca_cases.json", "ca", "CAD"],
  ]) {
    const f = readJsonFixture(file);
    add("fanatical", file, "listing", { code, currency }, JSON.stringify(f.body), {
      entry: f.entry,
    });
  }

  for (const [file, key] of [
    ["humble/store_front.html", "humble:us:hot:store"],
    ["humble/search_bestselling_p1.html", "humble:us:full:bestselling:1"],
    ["humble/product_full_price.html", "humble:us:product:full-price"],
    ["humble/product_sale.html", "humble:us:product:sale"],
  ]) {
    add("humble", file, "listing", { code: "us", currency: "USD" }, readFixture(file), {
      entry: { key, url: "https://www.humblebundle.com/store" },
    });
  }

  add(
    "gmg",
    "gmg/algolia-us-58000-60000.json",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("gmg/algolia-us-58000-60000.json"),
    {
      entry: { key: "gmg:us:ids:58000-60000", url: "https://algolia.net" },
    },
  );
  add(
    "gmg",
    "gmg/pdp-castlevania-belmonts-curse-pc.html",
    "detail",
    { code: "us", currency: "USD" },
    readFixture("gmg/pdp-castlevania-belmonts-curse-pc.html"),
    {
      productId: "castlevania-belmonts-curse-pc",
    },
  );
  add(
    "gmg",
    "gmg/pdp-the-blood-of-dawnwalker-pc.html",
    "detail",
    { code: "us", currency: "USD" },
    readFixture("gmg/pdp-the-blood-of-dawnwalker-pc.html"),
    {
      productId: "the-blood-of-dawnwalker-pc",
    },
  );

  for (const [file, code, currency, locale, shard] of [
    ["twogame/en-us-shard34.json", "us", "USD", "en-us", 34],
    ["twogame/en-us-shard34-full.json", "us", "USD", "en-us", 34],
    ["twogame/en-gb-shard34.json", "gb", "GBP", "en-gb", 34],
    ["twogame/ja-jp-shard34.json", "jp", "JPY", "ja-jp", 34],
  ]) {
    const f = readJsonFixture(file);
    add("2game", file, "listing", { code, currency }, JSON.stringify(f), {
      entry: {
        key: `2game:${code}:shard:${shard}`,
        url: `https://2game.com/api/prices/${locale}/${f.release}/${shard}`,
      },
    });
  }

  for (const [file, code, currency] of [
    ["ubisoft/listing-fr.json", "fr", "EUR"],
    ["ubisoft/listing-br.json", "br", "BRL"],
    ["ubisoft/listing-jp.json", "jp", "JPY"],
    ["ubisoft/listing-anz.json", "au", "AUD"],
  ]) {
    add("ubisoft", file, "listing", { code, currency }, readFixture(file), {
      entry: {
        key: `ubisoft:${code === "au" ? "anz" : code}:games`,
        url: "https://store.ubisoft.com",
      },
    });
  }

  const aypKey = readJsonFixture("allyouplay/key.json");
  add(
    "allyouplay",
    "allyouplay/us_full_q0.json",
    "allyouplay_queries",
    { code: "us", currency: "USD" },
    readFixture("allyouplay/us_full_q0.json"),
    {
      apiKey: aypKey.SecuredApiKey,
    },
  );
  add(
    "dreamgame",
    "dreamgame/deals_p1.html",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("dreamgame/deals_p1.html"),
    {
      entry: { key: "dreamgame:us:hot:p1", url: "https://www.dreamgame.com/en/deals?pagenumber=1" },
    },
  );
  add(
    "dreamgame",
    "dreamgame/games_p2.html",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("dreamgame/games_p2.html"),
    {
      entry: {
        key: "dreamgame:us:full:p2",
        url: "https://www.dreamgame.com/en/games?pagenumber=2",
      },
    },
  );
  add(
    "gamesplanet",
    "gamesplanet/us_feed.xml",
    "gamesplanet_feed",
    { code: "us", currency: "USD" },
    readFixture("gamesplanet/us_feed.xml"),
  );
  add(
    "indiegala",
    "indiegala/page1.xml",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("indiegala/page1.xml"),
    {
      entry: {
        key: "indiegala:us:page:1",
        url: "https://www.indiegala.com/store_games_rss?page=1",
      },
    },
  );
  add(
    "joybuggy",
    "joybuggy/page1.json",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("joybuggy/page1.json"),
    {
      entry: { key: "joybuggy:us:page:1", url: "https://www.joybuggy.com/api/products?page=1" },
    },
  );
  add(
    "planetplay",
    "planetplay/page1_us.json",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("planetplay/page1_us.json"),
    {
      entry: { key: "planetplay:us:page:1", url: "https://api.planetplay.com/products?page=1" },
    },
  );
  add(
    "planetplay",
    "planetplay/page1_de.json",
    "listing",
    { code: "de", currency: "EUR" },
    readFixture("planetplay/page1_de.json"),
    {
      entry: { key: "planetplay:de:page:1", url: "https://api.planetplay.com/products?page=1" },
    },
  );
  for (const [file, code, currency] of [
    ["nuuvem/br_catalog_p1.html", "br", "BRL"],
    ["nuuvem/br_promo_p1.html", "br", "BRL"],
    ["nuuvem/br_publisher_2k_p1.html", "br", "BRL"],
    ["nuuvem/us_publisher_sega_p1.html", "us", "USD"],
  ]) {
    add("nuuvem", file, "nuuvem_cards", { code, currency }, readFixture(file));
  }
  add(
    "macgamestore",
    "macgamestore/action_p1.html",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("macgamestore/action_p1.html"),
    {
      entry: {
        key: "macgamestore:us:cat:1:1",
        url: "https://www.macgamestore.com/category/1/Action/?page=1&orderby=title",
      },
    },
  );
  add(
    "macgamestore",
    "macgamestore/product_3221.html",
    "detail",
    { code: "us", currency: "USD" },
    readFixture("macgamestore/product_3221.html"),
    {
      productId: "3221",
    },
  );
  add(
    "macgamestore",
    "macgamestore/product_4137.html",
    "detail",
    { code: "us", currency: "USD" },
    readFixture("macgamestore/product_4137.html"),
    {
      productId: "4137",
    },
  );
  add(
    "newegg",
    "newegg/all_p1.html",
    "newegg_dept",
    { code: "us", currency: "USD" },
    readFixture("newegg/all_p1.html"),
  );
  add(
    "newegg",
    "newegg/game_p1.html",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("newegg/game_p1.html"),
    {
      entry: {
        key: "newegg:us:game:1",
        url: "https://www.newegg.com/p/pl?N=100161678%20600555229&PageSize=96&page=1",
      },
    },
  );
  add(
    "wingamestore",
    "wingamestore/all_p1.html",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("wingamestore/all_p1.html"),
    {
      entry: {
        key: "wingamestore:us:full:p1",
        url: "https://www.wingamestore.com/listing/all/?newmaxitems=100&page=1",
      },
    },
  );
  add(
    "wingamestore",
    "wingamestore/specials_p1.html",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("wingamestore/specials_p1.html"),
    {
      entry: {
        key: "wingamestore:us:hot:p1",
        url: "https://www.wingamestore.com/listing/Specials/?newmaxitems=100&page=1",
      },
    },
  );
  for (const pid of ["16105", "18719", "19260", "6398", "8093"]) {
    add(
      "wingamestore",
      `wingamestore/product_${pid}.html`,
      "detail",
      { code: "us", currency: "USD" },
      readFixture(`wingamestore/product_${pid}.html`),
      {
        productId: pid,
      },
    );
  }
  add(
    "gamersgate",
    "gamersgate/games_p1.json",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("gamersgate/games_p1.json"),
    {
      entry: {
        key: "gamersgate:us:full:p1",
        url: "https://www.gamersgate.com/api/games/?page=1&per_page=90&sort=alphabetically",
      },
    },
  );
  add(
    "gamersgate",
    "gamersgate/offers_p1.json",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("gamersgate/offers_p1.json"),
    {
      entry: {
        key: "gamersgate:us:hot:p1",
        url: "https://www.gamersgate.com/api/offers/?page=1&per_page=90&sort=alphabetically",
      },
    },
  );
  add(
    "gamebillet",
    "gamebillet/allproducts_p1.html",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("gamebillet/allproducts_p1.html"),
    {
      entry: {
        key: "gamebillet:us:full:p1",
        url: "https://www.gamebillet.com/allproducts?pagenumber=1",
      },
    },
  );
  add(
    "gamebillet",
    "gamebillet/hotdeals_p1.html",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("gamebillet/hotdeals_p1.html"),
    {
      entry: {
        key: "gamebillet:us:hot:p1",
        url: "https://www.gamebillet.com/hotdeals?pagenumber=1",
      },
    },
  );
  for (const slug of [
    "007-first-light-deluxe-edition",
    "esports-manager-2026",
    "hackgu",
    "samurai-maiden",
  ]) {
    add(
      "gamebillet",
      `gamebillet/product_${slug}.html`,
      "detail",
      { code: "us", currency: "USD" },
      readFixture(`gamebillet/product_${slug}.html`),
      {
        productId: slug,
      },
    );
  }
  add(
    "fortuna",
    "fortuna/index.json",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("fortuna/index.json"),
    {
      entry: { key: "fortuna:us:index:0", url: "https://algolia.net" },
    },
  );
  add(
    "fortuna",
    "fortuna/prices-us.json",
    "fortuna_prices",
    { code: "us", currency: "USD" },
    readFixture("fortuna/prices-us.json"),
  );
  add(
    "discover",
    "discover/page0-de.json",
    "listing",
    { code: "de", currency: "EUR" },
    readFixture("discover/page0-de.json"),
    {
      entry: { key: "discover:de:page:0", url: "https://api.discover.games" },
    },
  );
  const discProd = readJsonFixture("discover/product-de.json");
  add(
    "discover",
    "discover/product-de.json",
    "detail",
    { code: "de", currency: "EUR" },
    JSON.stringify(discProd),
    {
      productId:
        "brazilian-drug-dealer-3-i-opened-a-portal-to-hell-in-the-favela-trying-to-revive-mit-aia-i-need-to-close-it",
      productUuid: discProd.sellableProductDetail?.productId,
    },
  );
  add(
    "muve",
    "muve/page1-de.json",
    "listing",
    { code: "de", currency: "EUR" },
    readFixture("muve/page1-de.json"),
    {
      entry: { key: "muve:de:page:1", url: "https://muve.de/api/products?page=1" },
    },
  );
  add(
    "muve",
    "muve/prices-de.json",
    "muve_prices",
    { code: "de", currency: "EUR" },
    readFixture("muve/prices-de.json"),
  );
  add(
    "gamesporium",
    "gamesporium/page1.json",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("gamesporium/page1.json"),
    {
      entry: {
        key: "gamesporium:us:page:1",
        url: "https://gamesporium.com/collections/all/products.json?page=1",
      },
    },
  );
  add(
    "zoom",
    "zoom/sale_twelfth.json",
    "listing",
    { code: "us", currency: "USD" },
    readFixture("zoom/sale_twelfth.json"),
    {
      entry: { key: "zoom:us:list:sale", url: "https://www.zoom-platform.com/api/store" },
    },
  );
  return items;
}

function buildSyntheticCorpus(seed) {
  const rand = mulberry32(seed);
  const gogUs = readJsonFixture("gog/catalog_us_usd_game.json");
  const gogFree = readJsonFixture("gog/catalog_us_usd_free.json");
  const epicFree = readJsonFixture("epic/free_games_us.json");
  const steamUs = readJsonFixture("steam-appdetails-us.json");
  const ggPage = readJsonFixture("gamersgate/games_p1.json");
  const discProd = readJsonFixture("discover/product-de.json");
  const psnProd = readJsonFixture("psn/product-en-us-sale.json");
  const psnGrid = readJsonFixture("psn/grid-en-us-ps5-page1.json");
  const eaGame = readJsonFixture("ea/game-battlefield-1-us.json");
  const ubiFr = readJsonFixture("ubisoft/listing-fr.json");
  const fanUs = readJsonFixture("fanatical/us_full_page0.json");
  const gmgSlice = readJsonFixture("gmg/algolia-us-58000-60000.json");
  const gmgPdp = readFixture("gmg/pdp-the-blood-of-dawnwalker-pc.html");
  const twoGameUs = readJsonFixture("twogame/en-us-shard34.json");
  const gpXml = readFixture("gamesplanet/us_feed.xml");
  const igXml = readFixture("indiegala/page1.xml");
  const jbPage = readJsonFixture("joybuggy/page1.json");
  const wgsAll = readFixture("wingamestore/all_p1.html");
  const wgsProd = readFixture("wingamestore/product_16105.html");
  const mgsProd = readFixture("macgamestore/product_3221.html");
  const xboxDc = readJsonFixture("xbox/displaycatalog-browse-us.json");
  const muvePrices = readJsonFixture("muve/prices-de.json");
  const humbleSaleHtml = readFixture("humble/product_sale.html");

  const moneyCases = [
    {
      id: "m-sm-dec-empty",
      helper: "stores.decimalToMinor",
      category: "missing",
      args: ["", "USD"],
      expect: "throw",
    },
    {
      id: "m-sm-dec-spaces",
      helper: "stores.decimalToMinor",
      category: "missing",
      args: ["   ", "USD"],
      expect: "throw",
    },
    {
      id: "m-sm-disp-empty",
      helper: "stores.displayPriceToMinor",
      category: "missing",
      args: ["", "USD"],
      expect: "null",
    },
    {
      id: "m-pm-disp-empty",
      helper: "prices.displayToMinor",
      category: "missing",
      args: ["", "USD"],
      expect: "null",
    },
    {
      id: "m-gog-disp-empty",
      helper: "gog.displayToMinor",
      category: "missing",
      args: ["", "USD"],
      expect: "null",
    },
    {
      id: "m-sm-dec-hex",
      helper: "stores.decimalToMinor",
      category: "invalid",
      args: ["0x0", "USD"],
      expect: "throw",
    },
    {
      id: "m-sm-dec-neg",
      helper: "stores.decimalToMinor",
      category: "invalid",
      args: [-1, "USD"],
      expect: "throw",
    },
    {
      id: "m-sm-dec-subminor",
      helper: "stores.decimalToMinor",
      category: "invalid",
      args: [0.001, "USD"],
      expect: "throw",
    },
    {
      id: "m-sm-disp-error0",
      helper: "stores.displayPriceToMinor",
      category: "invalid",
      args: ["Error 0", "USD"],
      expect: "null",
    },
    {
      id: "m-sm-disp-na0",
      helper: "stores.displayPriceToMinor",
      category: "invalid",
      args: ["N/A 0", "USD"],
      expect: "null",
    },
    {
      id: "m-sm-disp-items0",
      helper: "stores.displayPriceToMinor",
      category: "invalid",
      args: ["0 items", "USD"],
      expect: "null",
    },
    {
      id: "m-sm-disp-leadzero-comma",
      helper: "stores.displayPriceToMinor",
      category: "invalid",
      args: ["$0,000", "USD"],
      expect: "null",
    },
    {
      id: "m-sm-disp-leadzero-dot",
      helper: "stores.displayPriceToMinor",
      category: "invalid",
      args: ["$0.000", "USD"],
      expect: "null",
    },
    {
      id: "m-sm-disp-leadzero-4",
      helper: "stores.displayPriceToMinor",
      category: "invalid",
      args: ["$0.004", "USD"],
      expect: "null",
    },
    {
      id: "m-pm-disp-error0",
      helper: "prices.displayToMinor",
      category: "invalid",
      args: ["Error 0.00", "USD"],
      expect: "null",
    },
    {
      id: "m-pm-disp-na0",
      helper: "prices.displayToMinor",
      category: "invalid",
      args: ["N/A $0.00", "USD"],
      expect: "null",
    },
    {
      id: "m-pm-disp-unavail0",
      helper: "prices.displayToMinor",
      category: "invalid",
      args: ["Unavailable 0.00", "USD"],
      expect: "null",
    },
    {
      id: "m-pm-disp-leadzero",
      helper: "prices.displayToMinor",
      category: "invalid",
      args: ["$0,000.00", "USD"],
      expect: "null",
    },
    {
      id: "m-pm-disp-jpy-leadzero",
      helper: "prices.displayToMinor",
      category: "invalid",
      args: ["¥0,000", "JPY"],
      expect: "null",
    },
    {
      id: "m-pm-disp-mixedsep",
      helper: "prices.displayToMinor",
      category: "invalid",
      args: ["$1.234.00", "USD"],
      expect: "null",
    },
    {
      id: "m-pm-major-negzero",
      helper: "prices.majorToMinor",
      category: "invalid",
      args: [-0, "USD"],
      expect: "zero_nonneg",
    },
    {
      id: "m-gog-disp-neg0",
      helper: "gog.displayToMinor",
      category: "invalid",
      args: ["-$0.00", "USD"],
      expect: "null",
    },
    {
      id: "m-gog-disp-neg1999",
      helper: "gog.displayToMinor",
      category: "invalid",
      args: ["-$19.99", "USD"],
      expect: "null",
    },
    {
      id: "m-gog-disp-error0",
      helper: "gog.displayToMinor",
      category: "invalid",
      args: ["Error 0", "USD"],
      expect: "null",
    },
    {
      id: "m-gog-disp-na0",
      helper: "gog.displayToMinor",
      category: "invalid",
      args: ["N/A 0", "USD"],
      expect: "null",
    },
    {
      id: "m-gog-disp-000",
      helper: "gog.displayToMinor",
      category: "invalid",
      args: ["$0.000", "USD"],
      expect: "null",
    },
    {
      id: "m-gog-disp-dotdot",
      helper: "gog.displayToMinor",
      category: "invalid",
      args: ["0..00", "USD"],
      expect: "null",
    },
    {
      id: "m-gog-disp-badgroup",
      helper: "gog.displayToMinor",
      category: "invalid",
      args: ["$1,23.45", "USD"],
      expect: "null",
    },
    {
      id: "m-shared-po-zero-reg",
      helper: "shared.pricedOffer",
      category: "invalid",
      args: ["p1", "USD", 0, null, {}],
      expect: "reject",
    },
    {
      id: "m-shared-po-zero-sale",
      helper: "shared.pricedOffer",
      category: "invalid",
      args: ["p1", "USD", 19.99, { major: 0 }, {}],
      expect: "reject",
    },
    {
      id: "m-shared-disc-paid100",
      helper: "shared.discountPercent",
      category: "invalid",
      args: [10000, 1],
      expect: "lt100",
    },
    {
      id: "m-sm-disc-paid100",
      helper: "stores.discountPercent",
      category: "invalid",
      args: [1, 10000],
      expect: "lt100",
    },
    {
      id: "m-sm-disp-zero",
      helper: "stores.displayPriceToMinor",
      category: "explicit_free",
      args: ["$0.00", "USD"],
      expect: 0,
    },
    {
      id: "m-pm-disp-zero",
      helper: "prices.displayToMinor",
      category: "explicit_free",
      args: ["$0.00", "USD"],
      expect: 0,
    },
    {
      id: "m-pm-disp-jpy0",
      helper: "prices.displayToMinor",
      category: "explicit_free",
      args: ["¥0", "JPY"],
      expect: 0,
    },
    {
      id: "m-gog-disp-epic0",
      helper: "gog.displayToMinor",
      category: "explicit_free",
      args: ["0", "USD"],
      expect: 0,
    },
    {
      id: "m-gog-disp-gog0",
      helper: "gog.displayToMinor",
      category: "explicit_free",
      args: ["$0.00", "USD"],
      expect: 0,
    },
    {
      id: "m-shared-po-allowfree",
      helper: "shared.pricedOffer",
      category: "explicit_free",
      args: ["p1", "USD", 19.99, { major: 0 }, {}, { allowFree: true }],
      expect: "free_100",
    },
    {
      id: "m-sm-disp-sub",
      helper: "stores.displayPriceToMinor",
      category: "positive",
      args: ["$12.99/month", "USD"],
      expect: 1299,
    },
    {
      id: "m-sm-disp-twd",
      helper: "stores.displayPriceToMinor",
      category: "positive",
      args: ["NT$2,610", "TWD"],
      expect: 261000,
    },
    {
      id: "m-sm-disp-chf",
      helper: "stores.displayPriceToMinor",
      category: "positive",
      args: ["CHF 1'299.00", "CHF"],
      expect: 129900,
    },
    {
      id: "m-sm-disp-pln",
      helper: "stores.displayPriceToMinor",
      category: "positive",
      args: ["1 299,00 zł", "PLN"],
      expect: 129900,
    },
    {
      id: "m-sm-disp-krw",
      helper: "stores.displayPriceToMinor",
      category: "positive",
      args: ["79,000원", "KRW"],
      expect: 79000,
    },
    {
      id: "m-sm-disp-jpy",
      helper: "stores.displayPriceToMinor",
      category: "positive",
      args: ["100円", "JPY"],
      expect: 100,
    },
    {
      id: "m-pm-disp-eur-dash",
      helper: "prices.displayToMinor",
      category: "positive",
      args: ["1 049,--€", "EUR"],
      expect: 104900,
    },
    {
      id: "m-pm-disp-jpy",
      helper: "prices.displayToMinor",
      category: "positive",
      args: ["¥ 2,633", "JPY"],
      expect: 2633,
    },
    {
      id: "m-pm-disp-brl",
      helper: "prices.displayToMinor",
      category: "positive",
      args: ["R$ 59,90", "BRL"],
      expect: 5990,
    },
    {
      id: "m-pm-disp-cad",
      helper: "prices.displayToMinor",
      category: "positive",
      args: ["CDN$ 79.99", "CAD"],
      expect: 7999,
    },
    {
      id: "m-gog-disp-eur",
      helper: "gog.displayToMinor",
      category: "positive",
      args: ["2,25\u00a0€", "EUR"],
      expect: 225,
    },
    {
      id: "m-gog-disp-rub",
      helper: "gog.displayToMinor",
      category: "positive",
      args: ["1\u00a0300\u00a0₽", "RUB"],
      expect: 130000,
    },
    {
      id: "m-gog-disp-usd",
      helper: "gog.displayToMinor",
      category: "positive",
      args: ["$1,299.99", "USD"],
      expect: 129999,
    },
  ];

  const badWords = ["Error", "N/A", "Unavailable", "TBD", "Pending", "Null", "Missing", "Unknown"];
  const currencies = [
    ["USD", "$", 2],
    ["EUR", "€", 2],
    ["GBP", "£", 2],
    ["JPY", "¥", 0],
    ["KRW", "₩", 0],
    ["BRL", "R$ ", 2],
    ["CAD", "CDN$ ", 2],
  ];
  for (let i = 0; i < 40; i++) {
    const word = badWords[Math.floor(rand() * badWords.length)];
    const [cur, sym, exp] = currencies[Math.floor(rand() * currencies.length)];
    const zeroStr = exp === 0 ? `${word} ${sym}0` : `${word} ${sym}0.00`;
    const helper =
      i % 3 === 0
        ? "stores.displayPriceToMinor"
        : i % 3 === 1
          ? "prices.displayToMinor"
          : "gog.displayToMinor";
    moneyCases.push({
      id: `fuzz-badzero-${i}`,
      helper,
      category: "invalid",
      args: [zeroStr, cur],
      expect: "null",
    });
  }
  for (let i = 0; i < 40; i++) {
    const helper =
      i % 3 === 0
        ? "stores.displayPriceToMinor"
        : i % 3 === 1
          ? "prices.displayToMinor"
          : "gog.displayToMinor";
    const pool =
      helper === "gog.displayToMinor" ? currencies.filter(([c]) => c !== "KRW") : currencies;
    const [cur, sym, exp] = pool[Math.floor(rand() * pool.length)];
    const minor = Math.floor(rand() * 15000) + 100;
    const majorStr =
      exp === 0 ? `${sym}${minor.toLocaleString("en-US")}` : `${sym}${(minor / 100).toFixed(2)}`;
    moneyCases.push({
      id: `fuzz-pos-${i}`,
      helper,
      category: "positive",
      args: [majorStr, cur],
      expect: minor,
    });
  }

  const storeCases = [];
  const addCase = (id, store, category, kind, region, payload, expectSpec) =>
    storeCases.push({ id, store, category, kind, region, payload, expect: expectSpec });

  const us = { code: "us", currency: "USD" };
  const de = { code: "de", currency: "EUR" };
  const fr = { code: "fr", currency: "EUR" };

  {
    const bad99 = structuredClone(steamUs);
    Object.assign(bad99["1091500"].data.price_overview, {
      initial: 1999,
      final: 0,
      discount_percent: 99,
      initial_formatted: "$19.99",
      final_formatted: "$0.00",
    });
    addCase(
      "steam-inv-99pct-zero",
      "steam",
      "invalid",
      "steam_batch",
      us,
      { body: JSON.stringify(bad99), ids: ["1091500"] },
      { productId: "1091500", reject: true },
    );

    const badErr = structuredClone(steamUs);
    Object.assign(badErr["1091500"].data.price_overview, {
      initial: 0,
      final: 0,
      discount_percent: 0,
      initial_formatted: "",
      final_formatted: "Error 0.00",
    });
    addCase(
      "steam-inv-error0",
      "steam",
      "invalid",
      "steam_batch",
      us,
      { body: JSON.stringify(badErr), ids: ["1091500"] },
      { productId: "1091500", reject: true },
    );

    const missingData = { 1091500: { success: true, data: [] } };
    addCase(
      "steam-miss-empty-data",
      "steam",
      "missing",
      "steam_batch",
      us,
      { body: JSON.stringify(missingData), ids: ["1091500"] },
      { productId: "1091500", status: "no_price" },
    );

    const giveaway = structuredClone(steamUs);
    Object.assign(giveaway["1091500"].data.price_overview, {
      initial: 1999,
      final: 0,
      discount_percent: 100,
      initial_formatted: "$19.99",
      final_formatted: "Free",
    });
    addCase(
      "steam-free-giveaway",
      "steam",
      "explicit_free",
      "steam_batch",
      us,
      { body: JSON.stringify(giveaway), ids: ["1091500"] },
      {
        productId: "1091500",
        status: "priced",
        finalMinor: 0,
        initialMinor: 1999,
        discountPercent: 100,
      },
    );

    addCase(
      "steam-pos-real",
      "steam",
      "positive",
      "steam_batch",
      us,
      { body: JSON.stringify(steamUs), ids: ["1091500"] },
      { productId: "1091500", status: "priced", minFinal: 1 },
    );
  }

  {
    const badZeroNoDisc = structuredClone(gogUs);
    badZeroNoDisc.products = [badZeroNoDisc.products[0]];
    badZeroNoDisc.products[0].price.final = "$0.00";
    badZeroNoDisc.products[0].price.finalMoney.amount = "0.00";
    badZeroNoDisc.products[0].price.discount = null;
    addCase(
      "gog-inv-zero-nodisc",
      "gog",
      "invalid",
      "gog_catalog",
      us,
      { body: JSON.stringify(badZeroNoDisc) },
      { productId: "1207658787", reject: true },
    );

    const missDisplay = structuredClone(gogUs);
    missDisplay.products = [missDisplay.products[0]];
    delete missDisplay.products[0].price.final;
    missDisplay.products[0].price.finalMoney.amount = "0.00";
    missDisplay.products[0].price.discount = "-100%";
    addCase(
      "gog-miss-display-zero",
      "gog",
      "missing",
      "gog_catalog",
      us,
      { body: JSON.stringify(missDisplay) },
      { productId: "1207658787", reject: true },
    );

    const negDisp = structuredClone(gogUs);
    negDisp.products = [negDisp.products[0]];
    negDisp.products[0].price.final = "-$0.00";
    negDisp.products[0].price.finalMoney.amount = "0.00";
    negDisp.products[0].price.discount = "-100%";
    addCase(
      "gog-inv-negzero-disp",
      "gog",
      "invalid",
      "gog_catalog",
      us,
      { body: JSON.stringify(negDisp) },
      { productId: "1207658787", reject: true },
    );

    const giveaway = structuredClone(gogUs);
    giveaway.products = [giveaway.products[0]];
    giveaway.products[0].price.final = "$0.00";
    giveaway.products[0].price.base = "$9.99";
    giveaway.products[0].price.discount = "-100%";
    giveaway.products[0].price.finalMoney.amount = "0.00";
    giveaway.products[0].price.finalMoney.discount = "9.99";
    addCase(
      "gog-free-giveaway",
      "gog",
      "explicit_free",
      "gog_catalog",
      us,
      { body: JSON.stringify(giveaway) },
      {
        productId: "1207658787",
        status: "priced",
        finalMinor: 0,
        initialMinor: 999,
        discountPercent: 100,
      },
    );

    addCase(
      "gog-free-demo",
      "gog",
      "explicit_free",
      "gog_catalog",
      us,
      { body: JSON.stringify(gogFree) },
      {
        productId: "1749944763",
        status: "priced",
        finalMinor: 0,
        initialMinor: 0,
        discountPercent: 0,
      },
    );
    addCase(
      "gog-pos-real",
      "gog",
      "positive",
      "gog_catalog",
      us,
      { body: JSON.stringify(gogUs) },
      {
        productId: "1207658787",
        status: "priced",
        finalMinor: 249,
        initialMinor: 999,
        discountPercent: 75,
      },
    );
  }

  {
    const badZero = structuredClone(epicFree);
    const bread = badZero.data.Catalog.searchStore.elements[1];
    bread.price.totalPrice.discount = 0;
    addCase(
      "epic-inv-zero-disc0",
      "epic",
      "invalid",
      "epic_free",
      us,
      { body: JSON.stringify(badZero) },
      { productId: bread.id, reject: true },
    );

    const missFmt = structuredClone(epicFree);
    const bread2 = missFmt.data.Catalog.searchStore.elements[1];
    delete bread2.price.totalPrice.fmtPrice;
    addCase(
      "epic-miss-fmt-zero",
      "epic",
      "missing",
      "epic_free",
      us,
      { body: JSON.stringify(missFmt) },
      { productId: bread2.id, reject: true },
    );

    const expOffer = structuredClone(epicFree);
    expOffer.data.Catalog.searchStore.elements[1].expiryDate = "2026-12-01T00:00:00.000Z";
    addCase(
      "epic-exp-offer",
      "epic",
      "expired",
      "epic_free",
      us,
      { body: JSON.stringify(expOffer) },
      { productId: bread.id, status: "unavailable" },
    );

    addCase(
      "epic-free-giveaway",
      "epic",
      "explicit_free",
      "epic_free",
      us,
      { body: JSON.stringify(epicFree) },
      {
        productId: "f0a333114190492c84a9decd2bb43875",
        status: "priced",
        finalMinor: 0,
        initialMinor: 1499,
        discountPercent: 100,
      },
    );
    addCase(
      "epic-free-f2p",
      "epic",
      "explicit_free",
      "epic_free",
      us,
      { body: JSON.stringify(epicFree) },
      {
        productId: "0623017cf9f341efbe07557f46beb4e8",
        status: "priced",
        finalMinor: 0,
        initialMinor: 0,
        discountPercent: 0,
      },
    );
  }

  {
    const badZero = structuredClone(ggPage);
    badZero.catalog = [badZero.catalog[0]];
    badZero.catalog[0].raw_price = "0.00";
    badZero.catalog[0].price = "$ 0.00";
    badZero.catalog[0].discount_percent = 0;
    const ggId = String(badZero.catalog[0].id);
    addCase(
      "gg-inv-zero-nodisc",
      "gamersgate",
      "invalid",
      "listing",
      us,
      {
        body: JSON.stringify(badZero),
        entry: {
          key: "gamersgate:us:full:p1",
          url: "https://www.gamersgate.com/api/games/?page=1",
        },
      },
      { productId: ggId, reject: true },
    );

    const giveaway = structuredClone(ggPage);
    giveaway.catalog = [giveaway.catalog[0]];
    giveaway.catalog[0].raw_price = "0.00";
    giveaway.catalog[0].price = "$ 0.00";
    giveaway.catalog[0].baseprice = "$ 19.99";
    giveaway.catalog[0].discount_percent = 100;
    addCase(
      "gg-free-giveaway",
      "gamersgate",
      "explicit_free",
      "listing",
      us,
      {
        body: JSON.stringify(giveaway),
        entry: {
          key: "gamersgate:us:full:p1",
          url: "https://www.gamersgate.com/api/games/?page=1",
        },
      },
      {
        productId: ggId,
        status: "priced",
        finalMinor: 0,
        initialMinor: 1999,
        discountPercent: 100,
      },
    );
  }

  {
    const deSku = (doc) =>
      doc.sellableProductDetail.skus.find((sku) => sku.availableCountries?.includes("DE"));
    const badZero = structuredClone(discProd);
    deSku(badZero).pricing.finalPrice = 0;
    deSku(badZero).pricing.discount = 30;
    addCase(
      "disc-inv-zero-30pct",
      "discover",
      "invalid",
      "discover_detail",
      de,
      {
        body: JSON.stringify(badZero),
        productId: "test-slug",
        productUuid: discProd.sellableProductDetail.productId,
      },
      { productId: "test-slug", reject: true },
    );

    const expGiveaway = structuredClone(discProd);
    deSku(expGiveaway).pricing.price = 1499;
    deSku(expGiveaway).pricing.finalPrice = 0;
    deSku(expGiveaway).pricing.discount = 100;
    deSku(expGiveaway).pricing.promotionEndDate = "2026-12-01T00:00:00Z";
    addCase(
      "disc-exp-giveaway",
      "discover",
      "expired",
      "discover_detail",
      de,
      {
        body: JSON.stringify(expGiveaway),
        productId: "test-slug",
        productUuid: discProd.sellableProductDetail.productId,
      },
      {
        productId: "test-slug",
        status: "priced",
        finalMinor: 1499,
        initialMinor: 1499,
        discountPercent: 0,
      },
    );

    const activeGiveaway = structuredClone(discProd);
    deSku(activeGiveaway).pricing.price = 1499;
    deSku(activeGiveaway).pricing.finalPrice = 0;
    deSku(activeGiveaway).pricing.discount = 100;
    deSku(activeGiveaway).pricing.promotionEndDate = "2026-12-10T00:00:00Z";
    addCase(
      "disc-free-giveaway",
      "discover",
      "explicit_free",
      "discover_detail",
      de,
      {
        body: JSON.stringify(activeGiveaway),
        productId: "test-slug",
        productUuid: discProd.sellableProductDetail.productId,
      },
      {
        productId: "test-slug",
        status: "priced",
        finalMinor: 0,
        initialMinor: 1499,
        discountPercent: 100,
      },
    );

    addCase(
      "disc-pos-detail",
      "discover",
      "positive",
      "discover_detail",
      de,
      {
        body: JSON.stringify(discProd),
        productId: "test-slug",
        productUuid: discProd.sellableProductDetail.productId,
      },
      { productId: "test-slug", status: "priced", minFinal: 1 },
    );
  }

  {
    addCase(
      "fortuna-inv-subminor",
      "fortuna",
      "invalid",
      "fortuna_offer",
      us,
      {
        productId: "f1",
        record: { currency_code: "USD", base_srp: 19.99, discounted_srp: 0.001, discount_rate: 99 },
      },
      { productId: "f1", reject: true },
    );
    addCase(
      "fortuna-inv-zero-20pct",
      "fortuna",
      "invalid",
      "fortuna_offer",
      us,
      {
        productId: "f2",
        record: { currency_code: "USD", base_srp: 19.99, discounted_srp: 0, discount_rate: 20 },
      },
      { productId: "f2", reject: true },
    );
    addCase(
      "fortuna-miss-disc-srp",
      "fortuna",
      "missing",
      "fortuna_offer",
      us,
      {
        productId: "f3",
        record: { currency_code: "USD", base_srp: 19.99, discounted_srp: null, discount_rate: 50 },
      },
      { productId: "f3", reject: true },
    );
    addCase(
      "fortuna-free-giveaway",
      "fortuna",
      "explicit_free",
      "fortuna_offer",
      us,
      {
        productId: "f4",
        record: { currency_code: "USD", base_srp: 19.99, discounted_srp: 0, discount_rate: 100 },
      },
      {
        productId: "f4",
        status: "priced",
        finalMinor: 0,
        initialMinor: 1999,
        discountPercent: 100,
      },
    );
    addCase(
      "fortuna-pos",
      "fortuna",
      "positive",
      "fortuna_offer",
      us,
      {
        productId: "f5",
        record: { currency_code: "USD", base_srp: 19.99, discounted_srp: 9.99, discount_rate: 50 },
      },
      { productId: "f5", status: "priced", finalMinor: 999, initialMinor: 1999 },
    );
  }

  {
    const wgsBlankLd = wgsProd.replace(/"price":\s*"[^"]+"/, '"price": ""');
    addCase(
      "wgs-miss-ld-empty",
      "wingamestore",
      "missing",
      "detail",
      us,
      { body: wgsBlankLd, productId: "16105" },
      { productId: "16105", reject: true },
    );

    const wgsZeroProd = wgsProd
      .replace(/"price":\s*"[^"]+"/, '"price": "0.00"')
      .replace(/<em><i>\$<\/i>[0-9.]+<\/em>/, "<em><i>$</i>0.00</em>");
    addCase(
      "wgs-inv-prod-zero",
      "wingamestore",
      "invalid",
      "detail",
      us,
      { body: wgsZeroProd, productId: "16105" },
      { productId: "16105", reject: true },
    );

    const wgsListZero = wgsAll.replace(/<em><i>\$<\/i>[0-9.]+<\/em>/, "<em><i>$</i>0.00</em>");
    addCase(
      "wgs-inv-list-zero",
      "wingamestore",
      "invalid",
      "wgs_listing_zero",
      us,
      {
        body: wgsListZero,
        entry: {
          key: "wingamestore:us:full:p1",
          url: "https://www.wingamestore.com/listing/all/?newmaxitems=100&page=1",
        },
      },
      { zeroForbidden: true },
    );
  }

  {
    addCase(
      "psn-inv-val0-unavail",
      "psn",
      "invalid",
      "psn_value",
      us,
      { value: 0, display: "Unavailable", currency: "USD" },
      { expectNull: true },
    );
    addCase(
      "psn-inv-val0-empty",
      "psn",
      "missing",
      "psn_value",
      us,
      { value: 0, display: "", currency: "USD" },
      { expectNull: true },
    );

    const psnZeroBase = structuredClone(psnGrid);
    psnZeroBase.data.categoryGridRetrieve.products = [
      psnZeroBase.data.categoryGridRetrieve.products[0],
    ];
    const pid = psnZeroBase.data.categoryGridRetrieve.products[0].id;
    psnZeroBase.data.categoryGridRetrieve.products[0].price = {
      isFree: false,
      basePrice: "$0.00",
      discountedPrice: "$0.00",
      discountText: null,
      upsellServiceBranding: ["NONE"],
    };
    addCase(
      "psn-inv-grid-zero-notfree",
      "psn",
      "invalid",
      "listing",
      us,
      {
        body: JSON.stringify(psnZeroBase),
        entry: {
          key: "psn:grid:US:44d8bb20-653e-431e-8ad0-c0a365f68d2f:0",
          url: "https://web.np.playstation.com",
        },
      },
      { productId: pid, reject: true },
    );

    const psnBadSale = structuredClone(psnProd);
    const ppid = psnBadSale.data.productRetrieve.id;
    const cta = psnBadSale.data.productRetrieve.webctas.find((c) => c.type === "ADD_TO_CART");
    cta.price.discountedValue = 0;
    cta.price.discountedPrice = "Unavailable";
    cta.price.discountText = "-50%";
    addCase(
      "psn-inv-prod-zero-unavail",
      "psn",
      "invalid",
      "detail",
      us,
      { body: JSON.stringify(psnBadSale), productId: ppid },
      { productId: ppid, reject: true },
    );

    const psnGiveaway = structuredClone(psnProd);
    const cta2 = psnGiveaway.data.productRetrieve.webctas.find((c) => c.type === "ADD_TO_CART");
    cta2.price.basePriceValue = 1999;
    cta2.price.basePrice = "$19.99";
    cta2.price.discountedValue = 0;
    cta2.price.discountedPrice = "$0.00";
    cta2.price.discountText = "-100%";
    addCase(
      "psn-free-giveaway",
      "psn",
      "explicit_free",
      "detail",
      us,
      { body: JSON.stringify(psnGiveaway), productId: ppid },
      {
        productId: ppid,
        status: "priced",
        finalMinor: 0,
        initialMinor: 1999,
        discountPercent: 100,
      },
    );
  }

  {
    addCase(
      "bnet-inv-zero-unavail",
      "battlenet",
      "invalid",
      "bnet_fields",
      us,
      { currency: "USD", raw: 0, fullAmount: "Unavailable", discountAmount: "Unavailable" },
      { expectInvalid: true },
    );
    addCase(
      "bnet-inv-zero-tbd",
      "battlenet",
      "invalid",
      "bnet_fields",
      us,
      {
        currency: "USD",
        raw: 0,
        fullAmount: "$19.99",
        discountAmount: "TBD",
        discountPercentage: 100,
      },
      { expectInvalid: true },
    );
    addCase(
      "bnet-free-giveaway",
      "battlenet",
      "explicit_free",
      "bnet_fields",
      us,
      { currency: "USD", raw: 0, fullAmount: "$19.99", discountPercentage: 100 },
      { expectPriceMinor: 0, expectDiscount: 100 },
    );
    addCase(
      "bnet-free-explicit-word",
      "battlenet",
      "explicit_free",
      "bnet_fields",
      us,
      { currency: "USD", raw: 0, fullAmount: "Free" },
      { expectPriceMinor: 0, expectDiscount: 0 },
    );
  }

  {
    const ubiGiveaway = structuredClone(ubiFr);
    ubiGiveaway.hits = [ubiGiveaway.hits[0]];
    ubiGiveaway.nbHits = 1;
    const uid = ubiGiveaway.hits[0].objectID;
    ubiGiveaway.hits[0].availability = 1;
    ubiGiveaway.hits[0].default_price = { EUR: 29.99 };
    ubiGiveaway.hits[0].price = { EUR: 0 };
    ubiGiveaway.hits[0].promotion_percentage = 100;
    addCase(
      "ubi-free-giveaway",
      "ubisoft",
      "explicit_free",
      "listing",
      fr,
      {
        body: JSON.stringify(ubiGiveaway),
        entry: { key: "ubisoft:fr:games", url: "https://store.ubisoft.com" },
      },
      { productId: uid, status: "priced", finalMinor: 0, initialMinor: 2999, discountPercent: 100 },
    );

    const ubiCorrupt = structuredClone(ubiFr);
    ubiCorrupt.hits = [ubiCorrupt.hits[0]];
    ubiCorrupt.nbHits = 1;
    ubiCorrupt.hits[0].availability = 1;
    ubiCorrupt.hits[0].default_price = { EUR: 29.99 };
    ubiCorrupt.hits[0].price = { EUR: 0 };
    ubiCorrupt.hits[0].promotion_percentage = 0;
    addCase(
      "ubi-inv-zero-with-base",
      "ubisoft",
      "invalid",
      "listing",
      fr,
      {
        body: JSON.stringify(ubiCorrupt),
        entry: { key: "ubisoft:fr:games", url: "https://store.ubisoft.com" },
      },
      { productId: uid, reject: true },
    );
  }

  {
    const fanZeroNoSale = structuredClone(fanUs);
    const hit = fanZeroNoSale.body.results[0].hits.find(
      (h) => h.fullPrice?.USD > 0 && !h.free_to_play,
    );
    fanZeroNoSale.body.results[0].hits = [structuredClone(hit)];
    fanZeroNoSale.body.results[0].hits[0].price.USD = 0;
    fanZeroNoSale.body.results[0].hits[0].on_sale = false;
    addCase(
      "fan-inv-zero-nosale",
      "fanatical",
      "invalid",
      "listing",
      us,
      { body: JSON.stringify(fanZeroNoSale.body), entry: fanZeroNoSale.entry },
      { productId: `${hit.type}/${hit.slug}`, reject: true },
    );

    const fanGiveaway = structuredClone(fanZeroNoSale);
    fanGiveaway.body.results[0].hits[0].on_sale = true;
    addCase(
      "fan-free-giveaway",
      "fanatical",
      "explicit_free",
      "listing",
      us,
      { body: JSON.stringify(fanGiveaway.body), entry: fanGiveaway.entry },
      {
        productId: `${hit.type}/${hit.slug}`,
        status: "priced",
        finalMinor: 0,
        discountPercent: 100,
      },
    );
  }

  {
    const humZeroNoSale = humbleSaleHtml
      .replace(/\\"currentPrice\\":\{[^}]*\\"centAmount\\":[0-9]+/, (m) =>
        m.replace(/[0-9]+$/, "0"),
      )
      .replace(/\\"isSale\\":true/, '\\"isSale\\":false');
    addCase(
      "humble-inv-zero-nosale",
      "humble",
      "invalid",
      "humble_zero_check",
      us,
      {
        body: humZeroNoSale,
        entry: { key: "humble:us:product:sale", url: "https://www.humblebundle.com/store" },
      },
      { zeroForbidden: true },
    );

    const humGiveaway = humbleSaleHtml.replace(
      /\\"currentPrice\\":\{[^}]*\\"centAmount\\":[0-9]+/,
      (m) => m.replace(/[0-9]+$/, "0"),
    );
    addCase(
      "humble-free-giveaway",
      "humble",
      "explicit_free",
      "humble_giveaway_check",
      us,
      {
        body: humGiveaway,
        entry: { key: "humble:us:product:sale", url: "https://www.humblebundle.com/store" },
      },
      { expectAnyFreeGiveaway: true },
    );
  }

  {
    const gmgZero = structuredClone(gmgSlice);
    gmgZero.hits = [gmgZero.hits[0]];
    gmgZero.nbHits = 1;
    const gid = String(gmgZero.hits[0].Url)
      .replace(/^\/games\//, "")
      .replace(/\/$/, "");
    gmgZero.hits[0].Regions.US.Rrp = 29.99;
    gmgZero.hits[0].Regions.US.Drp = 0;
    addCase(
      "gmg-inv-slice-zero",
      "gmg",
      "invalid",
      "listing",
      us,
      {
        body: JSON.stringify(gmgZero),
        entry: { key: "gmg:us:ids:58000-60000", url: "https://algolia.net" },
      },
      { productId: gid, reject: true },
    );

    const gmgPdpZero = gmgPdp
      .replace(/"Price":\s*[0-9.]+/, '"Price":0')
      .replace(/"OldPrice":\s*[0-9.]+/, '"OldPrice":49.99');
    addCase(
      "gmg-inv-pdp-zero",
      "gmg",
      "invalid",
      "detail",
      us,
      { body: gmgPdpZero, productId: "the-blood-of-dawnwalker-pc" },
      { productId: "the-blood-of-dawnwalker-pc", reject: true },
    );

    const tgZero = structuredClone(twoGameUs);
    const firstParent = Object.keys(tgZero.prices.parents)[0];
    tgZero.prices.parents = { [firstParent]: tgZero.prices.parents[firstParent] };
    tgZero.prices.parents[firstParent].choices = [tgZero.prices.parents[firstParent].choices[0]];
    tgZero.prices.parents[firstParent].choices[0].segments[0].price = "0.00";
    tgZero.prices.parents[firstParent].choices[0].segments[0].compareAt = "19.99";
    addCase(
      "2game-inv-zero",
      "2game",
      "invalid",
      "listing",
      us,
      {
        body: JSON.stringify(tgZero),
        entry: {
          key: "2game:us:shard:34",
          url: `https://2game.com/api/prices/en-us/${twoGameUs.release}/34`,
        },
      },
      { productId: firstParent, reject: true },
    );

    const gpZero = gpXml.replace(/<price>[^<]+<\/price>/, "<price>0.00</price>");
    addCase(
      "gp-inv-zero",
      "gamesplanet",
      "invalid",
      "gp_zero_check",
      us,
      {
        body: gpZero,
        entry: {
          key: "gamesplanet:us:feed",
          url: "https://us.gamesplanet.com/api/v1/products/feed.xml",
        },
      },
      { zeroForbidden: true },
    );

    const igZero = igXml.replace(
      /<discountPriceUSD>[^<]+<\/discountPriceUSD>/,
      "<discountPriceUSD>0.00</discountPriceUSD>",
    );
    addCase(
      "ig-inv-zero",
      "indiegala",
      "invalid",
      "ig_zero_check",
      us,
      {
        body: igZero,
        entry: {
          key: "indiegala:us:page:1",
          url: "https://www.indiegala.com/store_games_rss?page=1",
        },
      },
      { zeroForbidden: true },
    );

    const mgsZero = mgsProd
      .replace(/"price":\s*"[^"]+"/, '"price": "0.00"')
      .replace(/<i>\$<\/i>[0-9.]+/, "<i>$</i>0.00");
    addCase(
      "mgs-inv-zero",
      "macgamestore",
      "invalid",
      "detail",
      us,
      { body: mgsZero, productId: "3221" },
      { productId: "3221", reject: true },
    );

    const jbZero = [structuredClone(jbPage[0])];
    jbZero[0].isActive = true;
    jbZero[0].gn_stock = 10;
    jbZero[0].region = "US";
    jbZero[0].price = 29.99;
    jbZero[0].isSaleActive = true;
    jbZero[0].salePrice = 0;
    addCase(
      "jb-inv-zero-sale",
      "joybuggy",
      "invalid",
      "listing",
      us,
      {
        body: JSON.stringify(jbZero),
        entry: { key: "joybuggy:us:page:1", url: "https://www.joybuggy.com/api/products?page=1" },
      },
      { productId: jbZero[0].productId, reject: true },
    );

    const xboxZero = structuredClone(xboxDc);
    const xProd = xboxZero.Products.find((p) =>
      p.DisplaySkuAvailabilities?.some((s) =>
        s.Availabilities?.some((a) => a.OrderManagementData?.Price?.MSRP > 0),
      ),
    );
    xboxZero.Products = [structuredClone(xProd)];
    for (const s of xboxZero.Products[0].DisplaySkuAvailabilities) {
      for (const a of s.Availabilities ?? []) {
        if (a.OrderManagementData?.Price?.MSRP > 0) a.OrderManagementData.Price.ListPrice = 0;
      }
    }
    addCase(
      "xbox-inv-list0",
      "xbox",
      "invalid",
      "xbox_batch",
      us,
      { body: JSON.stringify(xboxZero), ids: [xProd.ProductId] },
      { productId: xProd.ProductId, reject: true },
    );

    const muveZero = structuredClone(muvePrices);
    const muveSku = String(muveZero.data[0].sku);
    muveZero.data = [muveZero.data[0]];
    muveZero.data[0].has_special_price = true;
    muveZero.data[0].special_price = "0.00";
    addCase(
      "muve-inv-special0",
      "muve",
      "invalid",
      "muve_zero",
      de,
      { body: JSON.stringify(muveZero), sku: muveSku },
      { productId: muveSku, reject: true },
    );

    const eaGiveaway = structuredClone(eaGame);
    eaGiveaway.platformDetails[0].editions[0].price.displayTotal = "$19.99";
    eaGiveaway.platformDetails[0].editions[0].price.displayTotalWithDiscount = "$0.00";
    eaGiveaway.platformDetails[0].editions[0].price.discountPercentage = 100;
    addCase(
      "ea-free-giveaway",
      "ea",
      "explicit_free",
      "detail",
      us,
      { body: JSON.stringify(eaGiveaway), productId: "battlefield/battlefield-1" },
      {
        productId: "battlefield/battlefield-1:standard",
        status: "priced",
        finalMinor: 0,
        initialMinor: 1999,
        discountPercent: 100,
      },
    );

    const eaBadErr = structuredClone(eaGame);
    eaBadErr.platformDetails[0].editions[0].price.displayTotal = "$19.99";
    eaBadErr.platformDetails[0].editions[0].price.displayTotalWithDiscount = "Error 0.00";
    eaBadErr.platformDetails[0].editions[0].price.discountPercentage = 100;
    addCase(
      "ea-inv-error0",
      "ea",
      "invalid",
      "detail",
      us,
      { body: JSON.stringify(eaBadErr), productId: "battlefield/battlefield-1" },
      { productId: "battlefield/battlefield-1:standard", reject: true },
    );
  }

  {
    // FireFlower (EUR, pricedOffer-protected)
    const ffBody = JSON.stringify({
      data: [
        {
          type: "product",
          attributes: {
            name: "Synthetic",
            slug: "ff-zero",
            currency: "EUR",
            price: "0.00",
            compare_at_price: "19.99",
            purchasable: true,
            available: true,
            in_stock: true,
          },
        },
      ],
      meta: { count: 1, total_count: 1, total_pages: 1 },
      links: { self: "https://fireflowergames.com/api/v2/storefront/products?page=1" },
    });
    addCase(
      "ff-inv-zero",
      "fireflower",
      "invalid",
      "listing",
      de,
      {
        body: ffBody,
        entry: {
          key: "fireflower:eu:page:1",
          url: "https://fireflowergames.com/api/v2/storefront/products?page=1",
        },
      },
      { productId: "ff-zero", reject: true },
    );

    // Gamesporium (USD, pricedOffer-protected)
    const gsPage = readJsonFixture("gamesporium/page1.json");
    const gsZero = structuredClone(gsPage);
    gsZero.products = [gsZero.products[0]];
    for (const v of gsZero.products[0].variants) {
      v.available = true;
      v.price = "0.00";
      v.compare_at_price = "19.99";
    }
    addCase(
      "gs-inv-zero",
      "gamesporium",
      "invalid",
      "listing",
      us,
      {
        body: JSON.stringify(gsZero),
        entry: {
          key: "gamesporium:us:page:1",
          url: "https://gamesporium.com/collections/all/products.json?page=1",
        },
      },
      { productId: String(gsZero.products[0].handle), reject: true },
    );

    // PlanetPlay (USD, pricedOffer-protected)
    const ppPage = readJsonFixture("planetplay/page1_us.json");
    const ppZero = structuredClone(ppPage);
    const ppFirst = (ppZero.data ?? ppZero.products ?? ppZero)[0];
    if (ppFirst) {
      if (ppFirst.price !== undefined) ppFirst.price = 0;
      if (ppFirst.salePrice !== undefined) ppFirst.salePrice = 0;
      if (ppFirst.finalPrice !== undefined) ppFirst.finalPrice = 0;
      addCase(
        "pp-inv-zero",
        "planetplay",
        "invalid",
        "pp_zero_check",
        us,
        {
          body: JSON.stringify(ppZero),
          entry: { key: "planetplay:us:page:1", url: "https://api.planetplay.com/products?page=1" },
        },
        { zeroForbidden: true },
      );
    }

    // eShop Price API (GBP, pricedOffer-protected without modifying eshop/parse.ts!)
    const eshopGb = readJsonFixture("eshop/price-api-gb.json");
    const eshopZero = structuredClone(eshopGb);
    const pricedItem = eshopZero.prices.find((p) => p.regular_price?.raw_value);
    if (pricedItem) {
      pricedItem.discount_price = {
        amount: "£0.00",
        currency: "GBP",
        raw_value: "0.00",
        start_datetime: "2026-12-01T00:00:00Z",
        end_datetime: "2026-12-10T00:00:00Z",
      };
      addCase(
        "eshop-inv-zero-disc",
        "eshop",
        "invalid",
        "eshop_zero_check",
        { code: "gb", currency: "GBP" },
        { body: JSON.stringify(eshopZero), ids: [String(pricedItem.title_id)] },
        { productId: String(pricedItem.title_id), reject: true },
      );
    }

    // GameBillet (USD, pricedOffer-protected without modifying gamebillet/parse.ts!)
    const gbProd = readFixture("gamebillet/product_hackgu.html");
    const gbZero = gbProd.replace("$4.21", "$0.00");
    addCase(
      "gb-inv-zero",
      "gamebillet",
      "invalid",
      "detail",
      us,
      { body: gbZero, productId: "hackgu" },
      { productId: "hackgu", reject: true },
    );

    // AllYouPlay (USD, already guards price <= 0 -> no_price)
    const aypKey = readJsonFixture("allyouplay/key.json");
    const aypRaw = readJsonFixture("allyouplay/us_full_q0.json");
    const aypZero = structuredClone(aypRaw);
    aypZero.results[0].hits = [aypZero.results[0].hits[0]];
    aypZero.results[0].nbHits = 1;
    aypZero.results[1].hits = [];
    aypZero.results[1].nbHits = 0;
    aypZero.results[0].hits[0].price = 0;
    addCase(
      "ayp-miss-zero",
      "allyouplay",
      "missing",
      "allyouplay_zero",
      us,
      { body: JSON.stringify(aypZero), apiKey: aypKey.SecuredApiKey },
      { zeroForbidden: true },
    );

    // DreamGame, Nuuvem, Zoom (already guard zero -> no_price or reject)
    const zoomSale = readJsonFixture("zoom/sale_twelfth.json");
    const zZero = structuredClone(zoomSale);
    if (Array.isArray(zZero.products) && zZero.products[0]) {
      zZero.products = [zZero.products[0]];
      zZero.products[0].onsale = true;
      zZero.products[0].sale_price = 0;
      addCase(
        "zoom-inv-zero",
        "zoom",
        "invalid",
        "listing",
        us,
        {
          body: JSON.stringify(zZero),
          entry: { key: "zoom:us:list:sale", url: "https://www.zoom-platform.com/public/sale" },
        },
        { zeroForbidden: true },
      );
    }
  }

  addCurrencyAndUnderflowCases(moneyCases);
  for (const spec of FOREIGN_DISPLAY_SPECS)
    storeCases.push({
      id: spec.caseId,
      store: spec.store,
      category: "invalid",
      region: us,
      ...FOREIGN_DISPLAY_OFFERS[spec.store](spec.productId, spec.display),
      expect: { productId: spec.productId, reject: true },
    });
  for (const [store, build] of Object.entries(FOREIGN_DISPLAY_OFFERS))
    storeCases.push({
      id: `${store}-free-own-mark`,
      store,
      category: "explicit_free",
      region: us,
      ...build(FOREIGN_DISPLAY_IDS[store](99), "$0.00"),
      expect: {
        productId: FOREIGN_DISPLAY_IDS[store](99),
        status: "priced",
        finalMinor: 0,
        initialMinor: 1999,
        discountPercent: 100,
      },
    });
  addBattlenetEvidenceCases(addCase, us);
  for (const { caseId, productId, kind, read, text } of PSN_DISCOUNT_SPECS)
    storeCases.push({
      id: caseId,
      store: "psn",
      category: kind === "giveaway" ? "explicit_free" : "invalid",
      region: us,
      ...PSN_READS[read](productId, text),
      expect:
        kind === "giveaway"
          ? {
              productId,
              status: "priced",
              finalMinor: 0,
              initialMinor: 1999,
              discountPercent: 100,
            }
          : { productId, reject: true },
    });
  for (const spec of [...RAW_AMOUNT_SPECS, ...RAW_CONFIRMATION_SPECS, ...MALFORMED_DISCOUNT_SPECS])
    storeCases.push({
      id: spec.caseId,
      store: spec.store,
      category: spec.kind === "giveaway" ? "explicit_free" : "invalid",
      kind: "raw_amount",
      payload: { id: spec.productId, sale: spec.sale, confirmation: spec.confirmation },
      expect:
        spec.kind === "giveaway"
          ? {
              productId: spec.productId,
              status: "priced",
              finalMinor: 0,
              initialMinor: 1999,
              discountPercent: 100,
            }
          : { productId: spec.productId, reject: true },
    });
  for (const { caseId, productId, kind, base, sale, rate, finalMinor } of FORTUNA_RATE_SPECS)
    storeCases.push({
      id: caseId,
      store: "fortuna",
      category: kind === "giveaway" ? "explicit_free" : kind === "paid" ? "positive" : "invalid",
      region: { code: "us", currency: "USD" },
      kind: "listing",
      payload: {
        body: `[{"product_title":"Game","base_srp":${base},"currency_code":"USD","discounted_srp":${sale}${rate === undefined ? "" : `,"discount_rate":${rate}`}}]`,
        entry: {
          key: "fortuna:us:prices:0:0",
          url: "https://api.fortuna",
          known: { Game: { id: productId, title: "Game", slug: productId } },
        },
      },
      expect:
        finalMinor === undefined
          ? { productId, reject: true }
          : {
              productId,
              status: "priced",
              finalMinor,
              initialMinor: Number(base.replace(".", "")),
            },
    });
  for (const { caseId, productId, kind, gameId, sale, confirmation } of EA_DETAIL_SPECS)
    storeCases.push({
      id: caseId,
      store: "ea",
      category: kind === "giveaway" ? "explicit_free" : "invalid",
      region: { code: "us", currency: "USD" },
      kind: "detail",
      payload: {
        productId: gameId,
        body: eaDetailBody(gameId, [{ id: productId, sale, percentage: confirmation }]),
      },
      expect:
        kind === "giveaway"
          ? { productId, status: "priced", finalMinor: 0, initialMinor: 1999, discountPercent: 100 }
          : { productId, reject: true },
    });
  for (const { caseId, productId, kind, read, yen, amounts } of SCALED_AMOUNT_SPECS)
    storeCases.push({
      id: caseId,
      store: read.store,
      category: kind === "giveaway" ? "explicit_free" : "invalid",
      region: { code: "jp", currency: "JPY" },
      kind: read.kind,
      payload: read.payload(productId, yen, amounts),
      expect:
        kind === "giveaway"
          ? { productId, status: "priced", finalMinor: 0, initialMinor: yen, discountPercent: 100 }
          : { productId, reject: true },
    });

  return { seed, moneyCases, storeCases };
}

const TINY = `0.${"0".repeat(330)}1`;

const DISPLAY_HELPERS = [
  "prices.displayToMinor",
  "stores.displayPriceToMinor",
  "gog.displayToMinor",
];
const DECIMAL_HELPERS = [
  "prices.decimalTextToMinor",
  "stores.decimalToMinor",
  "gog.decimalToMinor",
];
const GOG_CURRENCIES = new Set([
  "USD",
  "GBP",
  "EUR",
  "BRL",
  "CAD",
  "AUD",
  "PLN",
  "RUB",
  "CNY",
  "JPY",
]);

const FOREIGN_MARKS = [
  ["€0.00", "USD"],
  ["0.00 €", "USD"],
  ["£0.00", "USD"],
  ["¥0.00", "USD"],
  ["R$0.00", "USD"],
  ["C$0.00", "USD"],
  ["0.00 zł", "USD"],
  ["$0.00", "GBP"],
  ["$0,00", "EUR"],
  ["$0", "JPY"],
  ["$0.00 €", "USD"],
  ["€0.00 $", "USD"],
  ["US$0.00 £", "USD"],
  ["€$0.00", "USD"],
  ["$€0.00", "USD"],
  ["$0.00 EUR", "USD"],
  ["€19.99", "USD"],
  ["$19.99 €", "USD"],
  ["R$ 19,99", "EUR"],
];

const REGIONAL_MARKS = [
  ["US$", "USD"],
  ["£", "GBP"],
  ["€", "EUR"],
  ["R$", "BRL"],
  ["$", "CAD"],
  ["C$", "CAD"],
  ["CA$", "CAD"],
  ["CDN$ ", "CAD"],
  ["A$", "AUD"],
  ["AU$", "AUD"],
  ["zł", "PLN"],
  ["₽", "RUB"],
  ["руб.", "RUB"],
  ["¥", "CNY"],
  ["元", "CNY"],
  ["¥", "JPY"],
  ["￥", "JPY"],
  ["円", "JPY"],
  ["₩", "KRW"],
  ["원", "KRW"],
  ["NT$", "TWD"],
  ["HK$", "HKD"],
  ["S$", "SGD"],
  ["NZ$", "NZD"],
  ["Mex$", "MXN"],
  ["CHF ", "CHF"],
  ["SFr. ", "CHF"],
  ["kr", "SEK"],
  ["kr", "NOK"],
  ["kr.", "DKK"],
  ["Kč", "CZK"],
  ["Ft", "HUF"],
  ["₺", "TRY"],
  ["TL", "TRY"],
  ["₴", "UAH"],
  ["₹", "INR"],
  ["RM", "MYR"],
  ["Rp", "IDR"],
  ["₱", "PHP"],
  ["฿", "THB"],
  ["S/.", "PEN"],
  ["₡", "CRC"],
  ["CLP$", "CLP"],
  ["COL$", "COP"],
  ["Arg$", "ARS"],
];

function addCurrencyAndUnderflowCases(moneyCases) {
  const add = (helper, category, text, currency, expect) =>
    moneyCases.push({
      id: `${category}-${helper}-${currency}-${text.length > 40 ? "tiny" : text}`,
      helper,
      category,
      args: [text, currency],
      expect,
    });
  for (const helper of DISPLAY_HELPERS) {
    for (const [text, currency] of FOREIGN_MARKS) add(helper, "invalid", text, currency, "null");
    for (const text of [TINY, `$${TINY}`]) add(helper, "invalid", text, "USD", "null");
    for (const [mark, currency] of REGIONAL_MARKS) {
      if (helper === "gog.displayToMinor" && !GOG_CURRENCIES.has(currency)) continue;
      const whole = ["JPY", "KRW", "CLP"].includes(currency);
      add(helper, "explicit_free", `${mark}${whole ? "0" : "0.00"}`, currency, 0);
      add(helper, "positive", `${mark}${whole ? "1,999" : "19.99"}`, currency, 1999);
      add(helper, "positive", `${whole ? "1,999" : "19.99"} ${mark.trim()}`, currency, 1999);
    }
  }
  for (const helper of DECIMAL_HELPERS) {
    const rejected = helper === "stores.decimalToMinor" ? "throw" : "null";
    for (const text of [TINY, `0.${"0".repeat(300)}1`, "0.001"])
      add(helper, "invalid", text, "USD", rejected);
    add(helper, "explicit_free", "0.00", "USD", 0);
    add(helper, "positive", "19.99", "USD", 1999);
  }
}

const FOREIGN_DISPLAY_IDS = {
  steam: (n) => String(990000 + n),
  gog: (n) => String(770000 + n),
  epic: (n) => (660000 + n).toString(16).padStart(32, "0"),
  ea: (n) => `synthetic/game-${n}`,
  battlenet: (n) => String(880000 + n),
  psn: (n) => `UP0000-PPSA${10000 + n}_00-SYNTHETIC${String(n).padStart(7, "0")}`,
};

/** Each builder returns a $19.99 offer at 100% off whose sale price is shown as `display`. */
const FOREIGN_DISPLAY_OFFERS = {
  steam: (id, display) => ({
    kind: "steam_batch",
    payload: {
      ids: [id],
      body: JSON.stringify({
        [id]: {
          success: true,
          data: {
            price_overview: {
              currency: "USD",
              initial: 1999,
              final: 0,
              discount_percent: 100,
              initial_formatted: "$19.99",
              final_formatted: display,
            },
          },
        },
      }),
    },
  }),
  gog: (id, display) => ({
    kind: "gog_catalog",
    payload: {
      body: JSON.stringify({
        pages: 1,
        productCount: 1,
        products: [
          {
            id,
            slug: `game_${id}`,
            title: "Synthetic Game",
            productType: "game",
            productState: "default",
            price: {
              final: display,
              base: "$19.99",
              discount: "-100%",
              finalMoney: { amount: "0.00", currency: "USD", discount: "19.99" },
              baseMoney: { amount: "19.99", currency: "USD" },
            },
          },
        ],
      }),
    },
  }),
  epic: (id, display) => {
    const doc = readJsonFixture("epic/free_games_us.json");
    const [, giveaway] = doc.data.Catalog.searchStore.elements;
    giveaway.id = id;
    Object.assign(giveaway.price.totalPrice, {
      originalPrice: 1999,
      discountPrice: 0,
      discount: 1999,
      fmtPrice: { originalPrice: "$19.99", discountPrice: display },
    });
    doc.data.Catalog.searchStore.elements = [giveaway];
    return { kind: "epic_free", payload: { body: JSON.stringify(doc) } };
  },
  ea: (id, display) => ({
    kind: "listing",
    payload: {
      body: JSON.stringify({
        totalItems: 204,
        items: [
          {
            slug: id.split("/")[1],
            title: "Synthetic Game",
            isFreeToPlay: false,
            franchiseSlug: "synthetic",
            price: {
              currency: "USD",
              displayTotal: "$19.99",
              displayTotalWithDiscount: display,
              discountPercentage: 100,
            },
          },
        ],
      }),
      entry: { key: "ea:list:us:20", url: "https://drop-api.ea.com/games" },
    },
  }),
  battlenet: (id, display) => ({
    kind: "listing",
    payload: {
      body: `1:${JSON.stringify({
        slug: `game-${id}`,
        title: "Synthetic Game",
        productIds: [Number(id)],
        price: {
          currency: "USD",
          fullAmount: "$$19.99",
          discountAmount: display.replace(/^\$/, "$$$$"),
          rawDiscountAmount: 19.99,
          raw: 0,
          discountPercentage: 100,
          virtualCurrency: false,
        },
      })}`,
      entry: { key: "battlenet|family|US|diablo-iv", url: "https://us.shop.battle.net/en-us" },
    },
  }),
  psn: (id, display, discountText = "-100%") => ({
    kind: "listing",
    payload: {
      body: JSON.stringify({
        data: {
          categoryGridRetrieve: {
            pageInfo: { isLast: true, offset: 0, size: 100, totalCount: 1 },
            products: [
              {
                id,
                name: "Synthetic Game",
                storeDisplayClassification: "FULL_GAME",
                price: {
                  basePrice: "$19.99",
                  discountText,
                  discountedPrice: display,
                  isExclusive: false,
                  isFree: false,
                  isTiedToSubscription: false,
                  serviceBranding: ["NONE"],
                  upsellServiceBranding: ["NONE"],
                  upsellText: null,
                },
              },
            ],
          },
        },
      }),
      entry: {
        key: "psn:grid:US:44d8bb20-653e-431e-8ad0-c0a365f68d2f:0",
        url: "https://web.np.playstation.com/api/graphql/v1/op",
      },
    },
  }),
};

const FOREIGN_DISPLAY_SPECS = Object.keys(FOREIGN_DISPLAY_OFFERS).flatMap((store) =>
  ["€0.00", "R$0.00", "$0.00 €", "€$0.00"].map((display, i) => ({
    caseId: `${store}-inv-mark-${i}`,
    store,
    region: "us",
    currency: "USD",
    productId: FOREIGN_DISPLAY_IDS[store](i + 1),
    kind: "corrupted",
    display,
  })),
);

/** Discount texts beside a zero PSN sale price. Only a complete 100% confirms a giveaway. */
const DISCOUNT_TEXTS = {
  corrupted: [
    "-0.100%",
    "-1100%",
    "-100% extra",
    "-100% -50%",
    "-1.100%",
    "-0,100\u00a0%",
    "Save 100%",
    "-101%",
    "-100",
    "%",
  ],
  giveaway: ["–100\u00a0%"],
};
const PSN_READS = {
  listing: (id, text) => FOREIGN_DISPLAY_OFFERS.psn(id, "$0.00", text),
  "product-number": (id, text) => psnProductSale(id, text, { discountedValue: 0 }),
  "product-display": (id, text) => psnProductSale(id, text, {}),
};
const PSN_DISCOUNT_SPECS = Object.keys(PSN_READS).flatMap((read, r) =>
  Object.entries(DISCOUNT_TEXTS).flatMap(([kind, texts], k) =>
    texts.map((text, i) => ({
      caseId: `psn-${read}-${kind}-${i}`,
      store: "psn",
      region: "us",
      currency: "USD",
      productId: FOREIGN_DISPLAY_IDS.psn(200 + 100 * r + 50 * k + i),
      kind,
      read,
      text,
    })),
  ),
);

function psnProductSale(productId, discountText, amounts) {
  const price = {
    basePrice: "$19.99",
    discountedPrice: "$0.00",
    discountText,
    currencyCode: "USD",
    isFree: false,
    ...amounts,
  };
  const webctas = [{ type: "ADD_TO_CART", price }];
  const productRetrieve = { id: productId, name: "Synthetic Game", webctas };
  return {
    kind: "detail",
    payload: { productId, body: JSON.stringify({ data: { productRetrieve } }) },
  };
}

/** JSON number literals, kept as text. JSON.parse returns 0 for the first three. */
const RAW_AMOUNT_SPECS = Object.entries(RAW_GIVEAWAYS).flatMap(([store, { region, id }]) =>
  [
    ["1e-400", "corrupted"],
    ["-1e-400", "corrupted"],
    [TINY, "corrupted"],
    ["1e-300", "corrupted"],
    ["0.00", "giveaway"],
    [`0.${"0".repeat(330)}`, "giveaway"],
  ].map(([sale, kind], i) => ({
    caseId: `${store}-raw-${kind}-${i}`,
    store,
    region: region.code,
    currency: region.currency,
    productId: id(i + 1),
    kind,
    sale,
  })),
);

/** Literals for the number that confirms a zero sale. JSON.parse reads all of a store's as equal. */
const RAW_CONFIRMATION_SPECS = Object.entries(CONFIRMING_NUMBER).flatMap(([store, whole]) => {
  const { exact, rounded } = literalsReadAs(whole);
  return [
    [rounded[0], "corrupted"],
    [rounded[1], "corrupted"],
    [rounded[2], "corrupted"],
    [exact[3], "giveaway"],
  ].map(([confirmation, kind], i) => {
    const { region, id } = rawGiveaway(store, 51 + i);
    return {
      caseId: `${store}-confirm-${kind}-${i}`,
      store,
      region: region.code,
      currency: region.currency,
      productId: id,
      kind,
      sale: "0",
      confirmation,
    };
  });
});

/** Discounts that JSON.parse reads as huge or infinite numbers, from every store that needs one. */
const MALFORMED_DISCOUNT_SPECS = Object.keys(CONFIRMING_NUMBER).flatMap((store) =>
  MALFORMED_PERCENTAGES.map((confirmation, i) => {
    const { region, id } = rawGiveaway(store, 61 + i);
    return {
      caseId: `${store}-malformed-discount-${i}`,
      store,
      region: region.code,
      currency: region.currency,
      productId: id,
      kind: "corrupted",
      sale: "0",
      confirmation,
    };
  }),
);

/** The same discounts on the editions and add-ons of EA's detail page, with a free and a paid sale. */
const EA_DETAIL_SPECS = [":edition", "/addon"].flatMap((part, p) =>
  ["0.00", "9.99"].flatMap((sale, f) =>
    [...MALFORMED_PERCENTAGES, ...(sale === "0.00" ? ["1e2"] : [])].map((confirmation, i) => {
      const { id: gameId } = rawGiveaway("ea", 200 + 40 * p + 20 * f + i);
      const kind = confirmation === "1e2" ? "giveaway" : "corrupted";
      return {
        caseId: `ea-detail-${p}-${f}-${kind}-${i}`,
        store: "ea",
        region: "us",
        currency: "USD",
        productId: gameId + part,
        kind,
        gameId,
        sale,
        confirmation,
      };
    }),
  ),
);

/** Fortuna's rate selects between the regular and the sale price. Prices are JSON text. */
const FORTUNA_RATE_SPECS = [
  ["corrupted", "0.01", `100.${"0".repeat(20)}1`],
  ["corrupted", "0.01", "101"],
  ["corrupted", "9.99", '"bad"'],
  ["corrupted", "9.99", '"50"'],
  ["corrupted", "9.99", "true"],
  ["corrupted", "9.99", "null"],
  ["corrupted", "9.99", undefined],
  ["corrupted", "9.99", "0"],
  ["corrupted", "9.99", "1e-400"],
  ["corrupted", "9.99", "-50"],
  ["corrupted", "0.01", "50"],
  ["paid", "null", "0", 1999],
  ["paid", "null", undefined, 1999],
  ["paid", "9.99", "50", 999],
  ["paid", "9.99", `50.${"0".repeat(20)}1`, 999],
  ["paid", "0.01", `99.${"9".repeat(20)}`, 1],
  ["giveaway", "0", "100", 0],
  ["corrupted", "0.01", "98.94999999999999999999", undefined, "20.00"],
  ["corrupted", "0.01", "9894999999999999999999e-20", undefined, "20.00"],
  ["paid", "0.01", "98.95", 1, "20.00"],
  ["corrupted", "1", `93.${"9".repeat(20)}`, undefined, "20.00"],
  ["paid", "1", "94", 100, "20.00"],
  ["paid", "1", "96", 100, "20.00"],
  ["corrupted", "1", `96.${"0".repeat(20)}1`, undefined, "20.00"],
  ["corrupted", "0.33", "30.61224489795918367346", undefined, "0.49"],
  ["paid", "0.33", "30.61224489795918367347", 33, "0.49"],
].map(([kind, sale, rate, finalMinor, base = "19.99"], i) => ({
  base,
  caseId: `fortuna-rate-${kind}-${i}`,
  store: "fortuna",
  region: "us",
  currency: "USD",
  productId: rawGiveaway("fortuna", 81 + i).id,
  kind,
  sale,
  rate,
  finalMinor,
}));

const epicYenBody = (id, yen, amounts) =>
  epicBody([{ id, currency: "JPY", decimals: 6, shown: `¥${yen}`, ...amounts }]);
const EPIC_YEN_ENTRY = {
  key: "epic:jp:full:editions:0",
  url: "https://store.epicgames.com/graphql",
};
const SCALED_READS = [
  {
    store: "epic",
    kind: "listing",
    payload: (id, yen, amounts) => ({ body: epicYenBody(id, yen, amounts), entry: EPIC_YEN_ENTRY }),
  },
  {
    store: "epic",
    kind: "epic_free",
    payload: (id, yen, amounts) => ({ body: epicYenBody(id, yen, amounts) }),
  },
  {
    store: "steam",
    kind: "steam_batch",
    payload: (id, yen, { originalPrice }) => ({
      body: steamYenBody(id, originalPrice, yen),
      ids: [id],
    }),
  },
];

/** Yen giveaways whose raw amounts are above MAX_MINOR until the parser scales them down. */
const SCALED_AMOUNT_SPECS = SCALED_READS.flatMap((read, r) => {
  const yen = read.store === "epic" ? 10001 : 100_000_001;
  const raw = yen * (read.store === "epic" ? 1_000_000 : 100);
  const { exact, rounded } = literalsReadAs(raw);
  const whole = String(raw);
  const fields =
    read.store === "epic"
      ? [
          (literal) => ({ originalPrice: whole, discount: literal }),
          (literal) => ({ originalPrice: literal, discount: whole }),
        ]
      : [(literal) => ({ originalPrice: literal })];
  return fields.flatMap((amountsOf, f) =>
    [
      [rounded[0], "corrupted"],
      [rounded[1], "corrupted"],
      [rounded[4], "corrupted"],
      [exact[0], "giveaway"],
      [exact[3], "giveaway"],
    ].map(([literal, kind], i) => ({
      caseId: `${read.store}-${read.kind}-scaled-${f}-${kind}-${i}`,
      store: read.store,
      region: "jp",
      currency: "JPY",
      productId: rawGiveaway(read.store, 100 + 20 * r + 10 * f + i).id,
      kind,
      read,
      yen,
      amounts: amountsOf(literal),
    })),
  );
});

function addBattlenetEvidenceCases(addCase, us) {
  const giveaway = {
    currency: "USD",
    fullAmount: "$$19.99",
    discountAmount: "",
    rawDiscountAmount: 19.99,
    raw: 0,
    discountPercentage: 100,
  };
  const add = (id, category, change, expect) =>
    addCase(
      `bnet-${id}`,
      "battlenet",
      category,
      "bnet_fields",
      us,
      { ...giveaway, ...change },
      expect,
    );
  const free = { expectPriceMinor: 0, expectDiscount: 100 };
  add("free-blank-confirmed", "explicit_free", {}, free);
  add("free-omitted-confirmed", "explicit_free", { discountAmount: null }, free);
  add("free-shown", "explicit_free", { discountAmount: "$$0.00" }, free);
  add(
    "pos-blank-sale-display",
    "positive",
    { raw: 9.99, rawDiscountAmount: 10, discountPercentage: 50 },
    { expectPriceMinor: 999, expectDiscount: 50 },
  );
  for (const [id, change] of [
    ["raw-missing", { raw: null }],
    ["raw-text", { raw: "0" }],
    ["raw-one-cent", { raw: 0.01 }],
    ["amount-off-missing", { rawDiscountAmount: null }],
    ["amount-off-zero", { rawDiscountAmount: 0 }],
    ["amount-off-short", { rawDiscountAmount: 19.98 }],
    ["amount-off-text", { rawDiscountAmount: "19.99" }],
    ["percent-missing", { discountPercentage: null }],
    ["percent-zero", { discountPercentage: 0 }],
    ["percent-99", { discountPercentage: 99 }],
    ["percent-text", { discountPercentage: "100" }],
    ["full-missing", { fullAmount: null }],
    ["full-blank", { fullAmount: "" }],
    ["full-zero", { fullAmount: "$$0.00" }],
    ["full-mismatch", { fullAmount: "$$9.99" }],
    ["full-foreign", { fullAmount: "€19.99" }],
    ["shown-percent-99", { discountAmount: "$$0.00", discountPercentage: 99 }],
  ])
    add(`inv-${id}`, id.endsWith("missing") ? "missing" : "invalid", change, {
      expectInvalid: true,
    });
}

async function bundleTarget(rootDir, outFile) {
  const src = (rel) => JSON.stringify(resolve(rootDir, "src", rel));
  await build({
    stdin: {
      resolveDir: rootDir,
      contents: `
        export { ADAPTERS } from ${src("prices/engine.ts")};
        export * as storesMoney from ${src("stores/money.ts")};
        export * as pricesMoney from ${src("prices/money.ts")};
        export * as shared from ${src("stores/shared.ts")};
        export { displayToMinor as gogDisplayToMinor, decimalToMinor as gogDecimalToMinor, parseGogCatalogPage, parseGogPrices } from ${src("stores/gog/parse.ts")};
        export { parseEpicFreeGames, parseEpicSearchPage } from ${src("stores/epic/parse.ts")};
        export { valueToMinor as psnValueToMinor } from ${src("stores/psn/parse.ts")};
        export { priceFields as bnetPriceFields } from ${src("stores/battlenet/parse.ts")};
        export { parseDiscoverDetail } from ${src("stores/discover/parse.ts")};
        export { fortunaOffer, parseFortunaPrices } from ${src("stores/fortuna/parse.ts")};
        export { parseMuvePrices } from ${src("stores/muve/parse.ts")};
        export { parsePriceApi } from ${src("stores/eshop/parse.ts")};
        export { ESHOP_REGIONS } from ${src("stores/eshop/plan.ts")};
        export { steamAdapter } from ${src("prices/steam.ts")};
        export { parseGamesplanetFeed } from ${src("stores/gamesplanet/parse.ts")};
        export { parseEmeraldBrowse } from ${src("stores/xbox/parse.ts")};
        export { parseCards as parseNuuvemCards } from ${src("stores/nuuvem/parse.ts")};
        export { parseQueries as parseAllyouplayQueries } from ${src("stores/allyouplay/parse.ts")};
        export { queryEntries as allyouplayQueryEntries, SLICE_WIDTH as ALLYOUPLAY_SLICE_WIDTH } from ${src("stores/allyouplay/plan.ts")};
        export { parseNeweggPage } from ${src("stores/newegg/parse.ts")};
      `,
    },
    nodePaths: [resolve("node_modules")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: outFile,
  });
}

function runHistoricalItem(mod, item) {
  const adapter = mod.ADAPTERS[item.store];
  switch (item.kind) {
    case "batch":
      return adapter.parseBatch(item.body, item.extra.ids, item.region, NOW);
    case "listing":
      return adapter.parseListing(item.body, item.region, item.extra.entry, NOW);
    case "detail": {
      const entry = adapter.detailRequest(
        item.extra.productId,
        item.region,
        item.extra.productUuid ? { productUuid: item.extra.productUuid } : undefined,
      );
      return adapter.parseDetail(item.body, item.region, entry, NOW);
    }
    case "gog_catalog":
      return mod.parseGogCatalogPage(item.body, item.region);
    case "gog_prices": {
      const map = mod.parseGogPrices(item.body, item.region);
      return {
        offers: [...map.entries()].map(([productId, p]) => ({
          productId,
          status: "priced",
          currency: item.region.currency,
          initialMinor: p.initialMinor,
          finalMinor: p.finalMinor,
          discountPercent:
            p.initialMinor === 0 ? 0 : Math.round((1 - p.finalMinor / p.initialMinor) * 100),
        })),
        rejected: [],
      };
    }
    case "epic_free":
      return mod.parseEpicFreeGames(item.body, item.region, NOW);
    case "xbox_emerald": {
      const m = mod.ADAPTERS.xbox.regions.find((r) => r.code === item.region.code);
      return mod.parseEmeraldBrowse(item.body, m);
    }
    case "nuuvem_cards":
      return mod.parseNuuvemCards(item.body, item.region);
    case "allyouplay_queries": {
      const lo = 36000;
      const w = mod.ALLYOUPLAY_SLICE_WIDTH;
      const [entry] = mod.allyouplayQueryEntries(
        item.region,
        "full",
        item.extra.apiKey,
        [
          { lo, hi: lo + w, page: 0 },
          { lo: lo + w, hi: lo + 2 * w, page: 0 },
        ],
        (index) => `q${index}`,
      );
      return mod.parseAllyouplayQueries(item.body, item.region, entry, "full");
    }
    case "newegg_dept":
      return mod.parseNeweggPage(item.body, item.region, "game", { facets: [], page: 1 });
    case "gamesplanet_feed": {
      const gpReg = mod.ADAPTERS.gamesplanet.regions.find((r) => r.code === item.region.code);
      return mod.parseGamesplanetFeed(item.body, gpReg);
    }
    case "epic_search":
      return mod.parseEpicSearchPage(item.body, item.region, NOW);
    case "eshop_prices": {
      const data = JSON.parse(item.body);
      const nsuids = (data.prices ?? []).map((p) => String(p.title_id));
      const eshopReg = mod.ESHOP_REGIONS.find((r) => r.code === item.region.code);
      return mod.parsePriceApi(item.body, eshopReg, NOW, nsuids);
    }
    case "fortuna_prices": {
      const parsed = JSON.parse(item.body);
      const list = Array.isArray(parsed) ? parsed : Object.values(parsed);
      const known = Object.fromEntries(
        list
          .filter((r) => r && typeof r.product_name === "string")
          .map((r, i) => [r.product_name, { id: `fortuna-${i}`, title: r.product_name }]),
      );
      return mod.parseFortunaPrices(item.body, item.region, {
        key: "fortuna:us:prices:0:0",
        url: "https://api.fortuna",
        known,
      });
    }
    case "muve_prices": {
      const data = JSON.parse(item.body).data ?? [];
      const known = Object.fromEntries(
        data.map((r) => [
          String(r.sku),
          { id: String(r.sku), title: String(r.sku), slug: String(r.sku) },
        ]),
      );
      return mod.parseMuvePrices(item.body, item.region, {
        key: "muve:de:prices:1",
        url: "https://muve.de",
        known,
      });
    }
    default:
      throw new Error(`unknown historical kind ${item.kind}`);
  }
}

function runMoneyCase(mod, tc) {
  let result;
  let threw = false;
  try {
    if (tc.helper === "stores.decimalToMinor") result = mod.storesMoney.decimalToMinor(...tc.args);
    else if (tc.helper === "stores.displayPriceToMinor")
      result = mod.storesMoney.displayPriceToMinor(...tc.args);
    else if (tc.helper === "stores.discountPercent")
      result = mod.storesMoney.discountPercent(...tc.args);
    else if (tc.helper === "prices.displayToMinor")
      result = mod.pricesMoney.displayToMinor(...tc.args);
    else if (tc.helper === "prices.majorToMinor") result = mod.pricesMoney.majorToMinor(...tc.args);
    else if (tc.helper === "gog.displayToMinor") result = mod.gogDisplayToMinor(...tc.args);
    else if (tc.helper === "gog.decimalToMinor") result = mod.gogDecimalToMinor(...tc.args);
    else if (tc.helper === "prices.decimalTextToMinor")
      result = mod.pricesMoney.decimalTextToMinor(...tc.args);
    else if (tc.helper === "shared.pricedOffer") result = mod.shared.pricedOffer(...tc.args);
    else if (tc.helper === "shared.discountPercent")
      result = mod.shared.discountPercent(...tc.args);
    else throw new Error(`unknown helper ${tc.helper}`);
  } catch {
    threw = true;
  }

  let passed = false;
  let falseZero = false;
  let lostGiveaway = false;
  if (tc.expect === "throw") {
    passed = threw;
    if (!threw && result === 0) falseZero = true;
  } else if (tc.expect === "null") {
    passed = !threw && result === null;
    if (!threw && result === 0) falseZero = true;
  } else if (tc.expect === "zero_nonneg") {
    passed = !threw && result === 0 && !Object.is(result, -0);
  } else if (tc.expect === "reject") {
    passed = !threw && typeof result === "string";
    if (!threw && typeof result === "object" && result !== null && result.finalMinor === 0)
      falseZero = true;
  } else if (tc.expect === "lt100") {
    passed = !threw && typeof result === "number" && result < 100 && result > 0;
  } else if (tc.expect === "free_100") {
    passed =
      !threw &&
      typeof result === "object" &&
      result !== null &&
      result.status === "priced" &&
      result.finalMinor === 0 &&
      result.discountPercent === 100;
    if (!passed) lostGiveaway = true;
  } else if (typeof tc.expect === "number") {
    passed = !threw && result === tc.expect;
    if (tc.expect === 0 && !passed) lostGiveaway = true;
  }
  return {
    id: tc.id,
    category: tc.category,
    passed,
    falseZero,
    lostGiveaway,
    result: threw ? "THREW" : result,
  };
}

function runStoreCase(mod, tc) {
  const adapter = mod.ADAPTERS[tc.store];
  let parsed = null;
  let special = null;
  if (tc.kind === "steam_batch" || tc.kind === "xbox_batch") {
    parsed = adapter.parseBatch(tc.payload.body, tc.payload.ids, tc.region, NOW);
  } else if (tc.kind === "raw_amount") {
    const { id, sale, confirmation } = tc.payload;
    parsed = parseRawGiveaway(adapter, id, sale, NOW, confirmation);
  } else if (tc.kind === "gog_catalog") {
    parsed = mod.parseGogCatalogPage(tc.payload.body, tc.region);
  } else if (tc.kind === "epic_free") {
    parsed = mod.parseEpicFreeGames(tc.payload.body, tc.region, NOW);
  } else if (
    tc.kind === "listing" ||
    tc.kind === "wgs_listing_zero" ||
    tc.kind === "humble_zero_check" ||
    tc.kind === "humble_giveaway_check" ||
    tc.kind === "ig_zero_check" ||
    tc.kind === "pp_zero_check"
  ) {
    parsed = adapter.parseListing(tc.payload.body, tc.region, tc.payload.entry, NOW);
  } else if (tc.kind === "detail") {
    const entry = adapter.detailRequest(tc.payload.productId, tc.region);
    parsed = adapter.parseDetail(tc.payload.body, tc.region, entry, NOW);
  } else if (tc.kind === "discover_detail") {
    const entry = adapter.detailRequest(tc.payload.productId, tc.region, {
      productUuid: tc.payload.productUuid,
    });
    parsed = mod.parseDiscoverDetail(tc.payload.body, tc.region, entry, NOW);
  } else if (tc.kind === "fortuna_offer") {
    const out = mod.fortunaOffer(
      tc.payload.record,
      { id: tc.payload.productId, title: "Fortuna Game" },
      tc.region,
    );
    parsed =
      typeof out === "string"
        ? { offers: [], rejected: [{ productId: tc.payload.productId, reason: out }] }
        : { offers: [out], rejected: [] };
  } else if (tc.kind === "psn_value") {
    special = mod.psnValueToMinor(tc.payload.value, tc.payload.display, tc.payload.currency);
  } else if (tc.kind === "bnet_fields") {
    special = mod.bnetPriceFields(tc.payload);
  } else if (tc.kind === "eshop_zero_check") {
    const eshopReg = mod.ESHOP_REGIONS.find((r) => r.code === tc.region.code);
    parsed = mod.parsePriceApi(tc.payload.body, eshopReg, NOW, tc.payload.ids);
  } else if (tc.kind === "allyouplay_zero") {
    const lo = 36000;
    const w = mod.ALLYOUPLAY_SLICE_WIDTH;
    const [entry] = mod.allyouplayQueryEntries(
      tc.region,
      "full",
      tc.payload.apiKey,
      [
        { lo, hi: lo + w, page: 0 },
        { lo: lo + w, hi: lo + 2 * w, page: 0 },
      ],
      (index) => `q${index}`,
    );
    parsed = mod.parseAllyouplayQueries(tc.payload.body, tc.region, entry, "full");
  } else if (tc.kind === "gp_zero_check") {
    const gpReg = mod.ADAPTERS.gamesplanet.regions.find((r) => r.code === tc.region.code);
    parsed = mod.parseGamesplanetFeed(tc.payload.body, gpReg);
  } else if (tc.kind === "muve_zero") {
    const known = {
      [tc.payload.sku]: { id: tc.payload.sku, title: tc.payload.sku, slug: tc.payload.sku },
    };
    parsed = mod.parseMuvePrices(tc.payload.body, tc.region, {
      key: "muve:de:prices:1",
      url: "https://muve.de",
      known,
    });
  } else {
    throw new Error(`unknown store case kind ${tc.kind}`);
  }

  let passed = false;
  let falseZero = false;
  let lostGiveaway = false;
  const ex = tc.expect;

  if (ex.expectNull) {
    passed = special === null;
    if (special === 0) falseZero = true;
  } else if (ex.expectInvalid) {
    passed = special === "invalid";
    if (typeof special === "object" && special !== null && special.priceMinor === 0)
      falseZero = true;
  } else if (ex.expectPriceMinor !== undefined) {
    passed =
      typeof special === "object" &&
      special !== null &&
      special.priceMinor === ex.expectPriceMinor &&
      special.discountPercent === ex.expectDiscount;
    if (!passed && ex.expectPriceMinor === 0) lostGiveaway = true;
  } else if (ex.zeroForbidden) {
    const z = parsed.offers.filter((o) => o.status === "priced" && o.finalMinor === 0);
    passed = z.length === 0;
    if (z.length > 0) falseZero = true;
  } else if (ex.expectAnyFreeGiveaway) {
    const g = parsed.offers.find(
      (o) => o.status === "priced" && o.finalMinor === 0 && o.discountPercent === 100,
    );
    passed = Boolean(g);
    if (!passed) lostGiveaway = true;
  } else if (ex.reject) {
    const offer = parsed.offers.find((o) => o.productId === ex.productId);
    const rej = parsed.rejected.find((r) => r.productId === ex.productId);
    passed = offer === undefined && rej !== undefined;
    if (offer && offer.status === "priced" && offer.finalMinor === 0) falseZero = true;
  } else {
    const offer = parsed.offers.find((o) => o.productId === ex.productId);
    if (!offer) {
      passed = false;
      if (tc.category === "explicit_free") lostGiveaway = true;
    } else {
      passed = offer.status === ex.status;
      if (ex.finalMinor !== undefined) passed &&= offer.finalMinor === ex.finalMinor;
      if (ex.initialMinor !== undefined) passed &&= offer.initialMinor === ex.initialMinor;
      if (ex.discountPercent !== undefined) passed &&= offer.discountPercent === ex.discountPercent;
      if (ex.minFinal !== undefined) passed &&= offer.finalMinor >= ex.minFinal;
      if (tc.category === "explicit_free" && !passed) lostGiveaway = true;
      if (
        (tc.category === "missing" || tc.category === "invalid" || tc.category === "expired") &&
        offer.status === "priced" &&
        offer.finalMinor === 0
      ) {
        falseZero = true;
      }
    }
  }
  return {
    id: tc.id,
    store: tc.store,
    category: tc.category,
    passed,
    falseZero,
    lostGiveaway,
    parsed,
  };
}

function evaluateBundle(mod, historical, synthetic) {
  const t0 = performance.now();
  const moneyResults = synthetic.moneyCases.map((tc) => runMoneyCase(mod, tc));
  const t1 = performance.now();

  let histOffers = 0;
  let histPriced = 0;
  let histFree = 0;
  let histSignalZero = 0;
  let histRejected = 0;
  const histErrors = [];
  const histSignature = [];
  for (const item of historical) {
    try {
      const res = runHistoricalItem(mod, item);
      histOffers += res.offers.length;
      histRejected += res.rejected.length;
      for (const o of res.offers) {
        if (o.status === "priced") {
          histPriced++;
          if (o.finalMinor === 0) {
            if (item.store === "discover" && item.kind === "listing") histSignalZero++;
            else histFree++;
          }
          histSignature.push(
            `${item.store}:${item.id}:${o.productId}:${o.currency}:${o.initialMinor}:${o.finalMinor}:${o.discountPercent}:${o.saleEndsAt ?? "u"}`,
          );
        } else {
          histSignature.push(`${item.store}:${item.id}:${o.productId}:${o.status}`);
        }
      }
    } catch (error) {
      histErrors.push({ store: item.store, id: item.id, error: String(error) });
    }
  }
  const t2 = performance.now();

  const storeResults = synthetic.storeCases.map((tc) => runStoreCase(mod, tc));
  const t3 = performance.now();

  const allCases = [...moneyResults, ...storeResults];
  const byCategory = {};
  for (const r of allCases) {
    const slot = (byCategory[r.category] ??= {
      total: 0,
      passed: 0,
      failed: 0,
      falseZeroes: 0,
      lostGiveaways: 0,
    });
    slot.total++;
    if (r.passed) slot.passed++;
    else slot.failed++;
    if (r.falseZero) slot.falseZeroes++;
    if (r.lostGiveaway) slot.lostGiveaways++;
  }

  return {
    timingMs: {
      moneyHelpers: Number((t1 - t0).toFixed(3)),
      historicalFixtures: Number((t2 - t1).toFixed(3)),
      syntheticMatrix: Number((t3 - t2).toFixed(3)),
      total: Number((t3 - t0).toFixed(3)),
    },
    historical: {
      fixtures: historical.length,
      errors: histErrors,
      offers: histOffers,
      priced: histPriced,
      explicitFree: histFree,
      signalOnlyZero: histSignalZero,
      rejected: histRejected,
      signature: histSignature,
    },
    synthetic: {
      total: allCases.length,
      passed: allCases.filter((r) => r.passed).length,
      failed: allCases.filter((r) => !r.passed).length,
      falseZeroes: allCases.filter((r) => r.falseZero).length,
      lostGiveaways: allCases.filter((r) => r.lostGiveaway).length,
      byCategory,
      failures: allCases
        .filter((r) => !r.passed)
        .map((r) => ({
          id: r.id,
          category: r.category,
          falseZero: r.falseZero,
          lostGiveaway: r.lostGiveaway,
        })),
    },
    storeOutputs: Object.fromEntries(storeResults.map((r) => [r.id, r.parsed])),
  };
}

async function runConsumerReplay(rootDir, label, storeOutputs, warmReps) {
  const src = (rel) => JSON.stringify(resolve(rootDir, "src", rel));
  const built = await build({
    stdin: {
      resolveDir: rootDir,
      contents: `
        import { ADAPTERS } from ${src("prices/engine.ts")};
        import { applyOffers } from ${src("prices/refresh.ts")};
        import { listDeals } from ${src("offers/deals.ts")};
        import { pricesForGames, resolveGames } from ${src("offers/game.ts")};
        import { toolsByName } from ${src("mcp/tools.ts")};

        function wrapDb(rawDb, metrics) {
          const record = (res) => {
            metrics.d1Statements++;
            metrics.d1RowsRead += res?.meta?.rows_read ?? 0;
            metrics.d1RowsWritten += res?.meta?.rows_written ?? 0;
            return res;
          };
          const wrapStmt = (stmt) => ({
            bind(...args) { return wrapStmt(stmt.bind(...args)); },
            async first(col) { return col === undefined ? stmt.first() : stmt.first(col); },
            async all() { return record(await stmt.all()); },
            async run() { return record(await stmt.run()); },
            raw: stmt,
          });
          return {
            prepare(sql) { return wrapStmt(rawDb.prepare(sql)); },
            async batch(stmts) {
              const res = await rawDb.batch(stmts.map((s) => s.raw ?? s));
              for (const r of res) record(r);
              return res;
            },
            exec(sql) { return rawDb.exec(sql); },
            withSession() { return wrapDb(rawDb, metrics); },
          };
        }

        function wrapR2(metrics) {
          const store = new Map();
          return {
            async head(key) { return store.has(key) ? { key } : null; },
            async put(key, val) { metrics.r2Puts++; store.set(key, val); return { key }; },
            async get(key) { return store.has(key) ? { text: async () => store.get(key) } : null; },
          };
        }

        export default {
          async fetch(request, env) {
            const url = new URL(request.url);
            const body = await request.json();
            if (url.pathname === "/apply-and-read") {
              const metrics = { d1Statements: 0, d1RowsRead: 0, d1RowsWritten: 0, r2Puts: 0 };
              const db = wrapDb(env.DB, metrics);
              const data = wrapR2(metrics);
              const wenv = { ...env, DB: db, DATA: data };
              const tApply0 = performance.now();
              const applyResults = [];
              for (const batch of body.batches) {
                const adapter = ADAPTERS[batch.store];
                const res = await applyOffers(wenv, adapter, {
                  region: batch.region,
                  checkKey: batch.checkKey,
                  offers: batch.offers,
                  unconfirmedIds: batch.unconfirmedIds,
                  rawResponses: [{ url: "https://fixture.local/" + batch.store, body: "{}" }],
                  bodyHash: batch.bodyHash,
                  fetchedAt: body.now,
                });
                applyResults.push({ store: batch.store, ...res });
              }
              const applyMs = performance.now() - tApply0;

              const tRead0 = performance.now();
              const dealsPage = await listDeals({ DB: env.DB }, new URL("https://fixture.local/v1/deals?limit=100&sort=discount"), body.now);
              const gameIds = body.gameIds;
              const resolved = await resolveGames(env.DB, gameIds);
              const games = gameIds.map((id) => resolved.get(id)).filter(Boolean);
              const gamePricesUs = await pricesForGames({ DB: env.DB }, games, "us", body.now);
              const gamePricesFr = await pricesForGames({ DB: env.DB }, games, "fr", body.now);
              const gamePricesDe = await pricesForGames({ DB: env.DB }, games, "de", body.now);
              const gamePricesJp = await pricesForGames({ DB: env.DB }, games, "jp", body.now);
              const readMs = performance.now() - tRead0;
              const deals = [...dealsPage.body.items];
              for (let next = dealsPage.body.next; next; ) {
                const page = await listDeals({ DB: env.DB }, new URL("https://fixture.local/v1/deals?limit=100&sort=discount&cursor=" + encodeURIComponent(next)), body.now);
                deals.push(...page.body.items);
                next = page.body.next;
              }

              const mcpCtx = {
                request: new Request("https://fixture.local/mcp"),
                url: new URL("https://fixture.local/mcp"),
                env: { ...env, DB: env.DB },
                db: env.DB,
                ctx: { waitUntil() {} },
                params: {},
                principal: { accountId: "acc", keyId: "key", plan: "internal" },
              };
              const origNow = Date.now;
              Date.now = () => body.now;
              const mcpDealsItems = [];
              try {
                let cursor;
                do {
                  const mcpDeals = await toolsByName.get("search_deals").call(mcpCtx, { limit: 100, sort: "discount", ...(cursor && { cursor }) });
                  const mcpDealsJson = mcpDeals.structuredContent ?? JSON.parse(mcpDeals.content[0].text);
                  mcpDealsItems.push(...(mcpDealsJson.items ?? []));
                  cursor = mcpDealsJson.next;
                } while (cursor);
              } finally {
                Date.now = origNow;
              }

              const snapZeros = await env.DB.prepare("SELECT store, product_id, region, final_minor, discount_percent FROM game_price_snapshot WHERE status = 'priced' AND final_minor = 0 AND source_ref != 'two-examples'").all();
              const curZeros = await env.DB.prepare("SELECT store, product_id, region, final_minor, low_minor, discount_percent FROM price_current WHERE status = 'priced' AND final_minor = 0 AND source_ref != 'two-examples'").all();
              const poisonedLows = await env.DB.prepare("SELECT store, product_id, region, low_minor FROM price_current WHERE low_minor = 0 AND source_ref != 'two-examples'").all();
              const alertDrops = await env.DB.prepare("SELECT store, product_id, region, previous_minor, final_minor FROM price_alert_drops").all();

              const twoResults = [];
              for (const c of body.twoChecks) {
                const g = (await resolveGames(env.DB, [c.gameId])).get(c.gameId);
                const [gp] = await pricesForGames({ DB: env.DB }, [g], c.region, c.at);
                const match = gp.offers.find((o) => o.store === c.store && o.productId === c.productId && o.region === c.region);
                twoResults.push({ id: c.id, status: match?.status ?? null, price: match?.price ?? null, checkedAt: match?.checkedAt ?? null, edition: match?.edition ?? null, platform: match?.platform ?? null });
              }

              return Response.json({
                metrics,
                applyMs,
                readMs,
                applyResults,
                deals,
                mcpDeals: mcpDealsItems,
                gamePrices: [...gamePricesUs, ...gamePricesFr, ...gamePricesDe, ...gamePricesJp],
                snapZeros: snapZeros.results,
                curZeros: curZeros.results,
                poisonedLows: poisonedLows.results,
                alertDrops: alertDrops.results,
                twoResults,
              });
            }
            if (url.pathname === "/read-bench") {
              const t0 = performance.now();
              const dealsPage = await listDeals({ DB: env.DB }, new URL("https://fixture.local/v1/deals?limit=100&sort=discount"), body.now);
              const resolved = await resolveGames(env.DB, body.gameIds);
              const games = body.gameIds.map((id) => resolved.get(id)).filter(Boolean);
              const gp = await pricesForGames({ DB: env.DB }, games, "us", body.now);
              return Response.json({ ms: performance.now() - t0, deals: dealsPage.body.items.length, games: gp.length });
            }
            return new Response("not found", { status: 404 });
          },
        };
      `,
    },
    nodePaths: [resolve("node_modules")],
    bundle: true,
    format: "esm",
    external: ["cloudflare:workers"],
    write: false,
  });

  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name: `replay-consumer-${label}`,
      modules: true,
      script: built.outputFiles[0].text,
      compatibilityDate: "2026-12-01",
      d1Databases: ["DB"],
    }),
  );

  try {
    const db = await mf.getD1Database("DB");
    for (const migration of await readD1Migrations("migrations")) {
      await db.batch(migration.queries.map((sql) => db.prepare(sql)));
    }

    const examples = readJsonFixture("two/examples.json");
    const baselineNow = NOW - 3_600_000;

    const replaySpecs = [
      {
        caseId: "gg-inv-zero-nodisc",
        store: "gamersgate",
        region: "us",
        currency: "USD",
        productId: "77807",
        kind: "corrupted",
      },
      {
        caseId: "disc-inv-zero-30pct",
        store: "discover",
        region: "de",
        currency: "EUR",
        productId: "test-slug",
        kind: "corrupted",
      },
      {
        caseId: "fortuna-inv-zero-20pct",
        store: "fortuna",
        region: "us",
        currency: "USD",
        productId: "f2",
        kind: "corrupted",
      },
      {
        caseId: "wgs-inv-prod-zero",
        store: "wingamestore",
        region: "us",
        currency: "USD",
        productId: "16105",
        kind: "corrupted",
      },
      {
        caseId: "gog-inv-zero-nodisc",
        store: "gog",
        region: "us",
        currency: "USD",
        productId: "1207658787",
        kind: "corrupted",
      },
      {
        caseId: "epic-inv-zero-disc0",
        store: "epic",
        region: "us",
        currency: "USD",
        productId: "f0a333114190492c84a9decd2bb43875",
        kind: "corrupted",
      },
      {
        caseId: "fan-inv-zero-nosale",
        store: "fanatical",
        region: "us",
        currency: "USD",
        productId:
          storeOutputs["fan-inv-zero-nosale"]?.offers[0]?.productId ??
          storeOutputs["fan-inv-zero-nosale"]?.rejected[0]?.productId ??
          "fan-zero",
        kind: "corrupted",
      },
      {
        caseId: "gmg-inv-pdp-zero",
        store: "gmg",
        region: "us",
        currency: "USD",
        productId: "the-blood-of-dawnwalker-pc",
        kind: "corrupted",
      },
      {
        caseId: "2game-inv-zero",
        store: "2game",
        region: "us",
        currency: "USD",
        productId:
          storeOutputs["2game-inv-zero"]?.offers[0]?.productId ??
          storeOutputs["2game-inv-zero"]?.rejected[0]?.productId ??
          "2g-zero",
        kind: "corrupted",
      },
      {
        caseId: "mgs-inv-zero",
        store: "macgamestore",
        region: "us",
        currency: "USD",
        productId: "3221",
        kind: "corrupted",
      },
      {
        caseId: "jb-inv-zero-sale",
        store: "joybuggy",
        region: "us",
        currency: "USD",
        productId:
          storeOutputs["jb-inv-zero-sale"]?.offers[0]?.productId ??
          storeOutputs["jb-inv-zero-sale"]?.rejected[0]?.productId ??
          "jb-zero",
        kind: "corrupted",
      },
      {
        caseId: "xbox-inv-list0",
        store: "xbox",
        region: "us",
        currency: "USD",
        productId:
          storeOutputs["xbox-inv-list0"]?.offers[0]?.productId ??
          storeOutputs["xbox-inv-list0"]?.rejected[0]?.productId ??
          "xbox-zero",
        kind: "corrupted",
      },
      {
        caseId: "direct-apply-malformed",
        store: "steam",
        region: "us",
        currency: "USD",
        productId: "999001",
        kind: "corrupted",
        directOffer: {
          productId: "999001",
          status: "priced",
          currency: "USD",
          initialMinor: 2999,
          finalMinor: 0,
          discountPercent: 0,
        },
      },
      {
        caseId: "steam-free-giveaway",
        store: "steam",
        region: "us",
        currency: "USD",
        productId: "1091500",
        kind: "giveaway",
      },
      {
        caseId: "gog-free-giveaway",
        store: "gog",
        region: "us",
        currency: "USD",
        productId: "1207658788",
        remapFrom: "1207658787",
        kind: "giveaway",
      },
      {
        caseId: "epic-free-giveaway",
        store: "epic",
        region: "us",
        currency: "USD",
        productId: "00000000000000000000000000000001",
        remapFrom: "f0a333114190492c84a9decd2bb43875",
        kind: "giveaway",
      },
      {
        caseId: "ubi-free-giveaway",
        store: "ubisoft",
        region: "fr",
        currency: "EUR",
        productId: storeOutputs["ubi-free-giveaway"]?.offers[0]?.productId ?? "ubi-giveaway",
        kind: "giveaway",
      },
      ...FOREIGN_DISPLAY_SPECS,
      ...RAW_AMOUNT_SPECS,
      ...RAW_CONFIRMATION_SPECS,
      ...MALFORMED_DISCOUNT_SPECS,
      ...EA_DETAIL_SPECS,
      ...SCALED_AMOUNT_SPECS,
      ...PSN_DISCOUNT_SPECS.filter((s) => s.kind === "giveaway" || /-[0-3]$/.test(s.caseId)),
      ...Object.keys(FOREIGN_DISPLAY_OFFERS).map((store) => ({
        caseId: `${store}-free-own-mark`,
        store,
        region: "us",
        currency: "USD",
        productId: FOREIGN_DISPLAY_IDS[store](99),
        kind: "giveaway",
      })),
    ];

    const ggFirstId =
      storeOutputs["gg-inv-zero-nodisc"]?.offers[0]?.productId ??
      storeOutputs["gg-inv-zero-nodisc"]?.rejected[0]?.productId;
    if (ggFirstId) replaySpecs[0].productId = ggFirstId;

    const seedStmts = [];
    const gameIds = [];
    for (let i = 0; i < replaySpecs.length; i++) {
      const s = replaySpecs[i];
      const gameId = `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
      s.gameId = gameId;
      gameIds.push(gameId);
      seedStmts.push(
        db
          .prepare(
            "INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata) VALUES (?1, ?2, ?3, ?4, 'igdb', '{}')",
          )
          .bind(gameId, `replay-${i}`, `Replay Game ${i}`, `replay game ${i}`),
        db
          .prepare(
            "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES (?1, ?2, ?3)",
          )
          .bind(s.store, s.productId, gameId),
        db
          .prepare(`INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
          VALUES (?1, ?2, ?3, ?4, 'priced', ?5, 2999, 2999, 0, 'baseline', 'store_api', 'direct', 1, 'baseline')`)
          .bind(s.store, s.productId, s.region, baselineNow, s.currency),
        db
          .prepare(`INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at, low_currency, low_minor, low_since)
          VALUES (?1, ?2, ?3, 'priced', ?4, 2999, 2999, 0, 'baseline', ?5, 'store_api', 'direct', 1, 'baseline', ?5, ?4, 2999, ?5)`)
          .bind(s.store, s.productId, s.region, s.currency, baselineNow),
      );
    }

    const ms = (iso) => Date.parse(iso);
    for (const g of examples.games) {
      seedStmts.push(
        db
          .prepare(
            "INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata) VALUES (?1, ?2, ?3, lower(?3), 'igdb', '{}')",
          )
          .bind(g.id, g.slug, g.name),
      );
    }
    for (const sel of examples.match) {
      const q = sel.quote;
      const disc =
        q.initialMinor && q.finalMinor !== null
          ? Math.round(100 - (q.finalMinor * 100) / q.initialMinor)
          : q.finalMinor === null
            ? null
            : 0;
      const cur = q.status === "priced" ? sel.currency : null;
      seedStmts.push(
        db
          .prepare(
            "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES (?1, ?2, ?3)",
          )
          .bind(sel.store, sel.productId, sel.gameId),
        db
          .prepare(`INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'two', 'store_api', 'direct', 1, 'two-examples')`)
          .bind(
            sel.store,
            sel.productId,
            sel.region,
            ms(q.changedAt),
            q.status,
            cur,
            q.initialMinor,
            q.finalMinor,
            disc,
          ),
        db
          .prepare(`INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent, state_key, changed_at, sale_ends_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'two', ?9, ?10, 'store_api', 'direct', 1, 'two-examples', ?9)`)
          .bind(
            sel.store,
            sel.productId,
            sel.region,
            q.status,
            cur,
            q.initialMinor,
            q.finalMinor,
            disc,
            ms(q.changedAt),
            q.saleEndsAt === null ? null : ms(q.saleEndsAt),
          ),
      );
    }
    const isoBase = new Date(baselineNow).toISOString();
    seedStmts.push(
      db
        .prepare(
          "INSERT INTO accounts (id, name, plan, status, created_at, updated_at) VALUES ('acct_replay0001', 'Replay Subscriber', 'pro', 'active', ?1, ?1)",
        )
        .bind(isoBase),
      db
        .prepare(
          "INSERT INTO api_keys (id, account_id, name, key_hash, last4, status, created_at) VALUES ('0123456789abcdef', 'acct_replay0001', 'replay', '0000000000000000000000000000000000000000000000000000000000000000', '1234', 'active', ?1)",
        )
        .bind(isoBase),
    );
    const alertKeys = new Set();
    for (const s of replaySpecs) {
      const ak = `${s.store}:${s.region}:${s.currency}`;
      if (alertKeys.has(ak)) continue;
      alertKeys.add(ak);
      seedStmts.push(
        db
          .prepare(
            "INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency, drop_percent, created_at, verified_at) VALUES (?1, '0123456789abcdef', 'https://example.test/hook', 'secret', 'chal', '', ?2, ?3, ?4, 50, ?5, ?5)",
          )
          .bind(`al-${alertKeys.size}`, s.store, s.region, s.currency, baselineNow),
      );
    }
    await db.batch(seedStmts);

    const batches = [];
    for (let i = 0; i < replaySpecs.length; i++) {
      const s = replaySpecs[i];
      let offers = [];
      let unconfirmedIds = [];
      if (s.directOffer) {
        offers = [s.directOffer];
      } else {
        const out = storeOutputs[s.caseId];
        const targetId = s.remapFrom ?? s.productId;
        const found = out?.offers?.find((o) => o.productId === targetId);
        if (found) {
          offers = [{ ...found, productId: s.productId }];
        } else {
          unconfirmedIds = [s.productId];
        }
      }
      batches.push({
        store: s.store,
        region: s.region,
        checkKey: `replay:${s.caseId}`,
        bodyHash: `hash-${i}`,
        offers,
        unconfirmedIds,
      });
    }

    const twoChecks = examples.match.map((sel) => ({
      id: sel.case,
      gameId: sel.gameId,
      store: sel.store,
      productId: sel.productId,
      region: sel.region,
      at: ms(sel.observedAt),
      expected: sel.expected,
    }));

    const res = await mf.dispatchFetch("http://fixture/apply-and-read", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ batches, gameIds, now: NOW, twoChecks }),
    });
    if (res.status !== 200)
      throw new Error(`consumer replay failed (${label}): ${res.status} ${await res.text()}`);
    const data = await res.json();

    const corruptedIds = new Set(
      replaySpecs.filter((s) => s.kind === "corrupted").map((s) => `${s.store}:${s.productId}`),
    );
    const giveawayIds = new Set(
      replaySpecs.filter((s) => s.kind === "giveaway").map((s) => `${s.store}:${s.productId}`),
    );
    const keyOf = (r) => `${r.store}:${r.product_id ?? r.productId}`;

    const falseZeroSnapshots = data.snapZeros.filter((r) => corruptedIds.has(keyOf(r))).length;
    const falseZeroCurrent = data.curZeros.filter((r) => corruptedIds.has(keyOf(r))).length;
    const poisonedLowZero = data.poisonedLows.filter((r) => corruptedIds.has(keyOf(r))).length;
    const falseZeroAlerts = data.alertDrops.filter(
      (r) => corruptedIds.has(keyOf(r)) && r.final_minor === 0,
    ).length;
    const falseZeroDealsApi = data.deals.filter(
      (d) => corruptedIds.has(keyOf(d)) && d.price?.finalMinor === 0,
    ).length;
    const falseZeroMcpDeals = data.mcpDeals.filter(
      (d) => corruptedIds.has(keyOf(d)) && d.price?.finalMinor === 0,
    ).length;
    const allGameOffers = data.gamePrices.flatMap((g) => g.offers);
    const falseZeroGamePricesApi = allGameOffers.filter(
      (o) => corruptedIds.has(keyOf(o)) && priceState(o) === "free",
    ).length;

    const preservedGiveawaysCurrent = data.curZeros.filter((r) => giveawayIds.has(keyOf(r))).length;
    const preservedGiveawaysDeals = data.deals.filter(
      (d) => giveawayIds.has(keyOf(d)) && d.price?.finalMinor === 0,
    ).length;
    const preservedGiveawaysMcp = data.mcpDeals.filter(
      (d) => giveawayIds.has(keyOf(d)) && d.price?.finalMinor === 0,
    ).length;
    const preservedGiveawaysAlerts = data.alertDrops.filter(
      (r) => giveawayIds.has(keyOf(r)) && r.final_minor === 0,
    ).length;
    const lostGiveawaysConsumer = giveawayIds.size - preservedGiveawaysCurrent;

    const twoContractPassed = data.twoResults.every((r, idx) => {
      const exp = twoChecks[idx].expected;
      return priceState({ status: r.status, price: r.price }) === exp.state;
    });

    const readSamples = [];
    for (let i = -3; i < warmReps; i++) {
      const r = await mf.dispatchFetch("http://fixture/read-bench", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ gameIds, now: NOW }),
      });
      const json = await r.json();
      if (i >= 0) readSamples.push(json.ms);
    }

    return {
      downstreamCosts: {
        ...data.metrics,
        applyMs: Number(data.applyMs.toFixed(3)),
        readMs: Number(data.readMs.toFixed(3)),
        falseZeroSnapshots,
        falseZeroCurrent,
        poisonedLowZero,
        falseZeroAlerts,
        falseZeroDealsApi,
        falseZeroMcpDeals,
        falseZeroGamePricesApi,
      },
      giveaways: {
        expected: giveawayIds.size,
        preservedCurrent: preservedGiveawaysCurrent,
        preservedDealsApi: preservedGiveawaysDeals,
        preservedMcpDeals: preservedGiveawaysMcp,
        preservedAlerts: preservedGiveawaysAlerts,
        lost: lostGiveawaysConsumer,
      },
      twoContractPassed,
      twoResults: data.twoResults.map((r, idx) => ({
        case: twoChecks[idx].id,
        expected: twoChecks[idx].expected.state,
        observed: priceState({ status: r.status, price: r.price }),
      })),
      readBenchStats: stats(readSamples),
    };
  } finally {
    await mf.dispose();
  }
}

if (process.argv.includes("--worker-cold")) {
  const idx = process.argv.indexOf("--worker-cold");
  const bundlePath = process.argv[idx + 1];
  const corpusPath = process.argv[idx + 2];
  const { historical, synthetic } = JSON.parse(readFileSync(corpusPath, "utf8"));
  const tStart = performance.now();
  const mod = await import(pathToFileURL(bundlePath).href);
  const tImport = performance.now();
  const res = evaluateBundle(mod, historical, synthetic);
  const tEnd = performance.now();
  process.stdout.write(
    JSON.stringify({
      importMs: Number((tImport - tStart).toFixed(3)),
      evalMs: Number((tEnd - tImport).toFixed(3)),
      totalMs: Number((tEnd - tStart).toFixed(3)),
      phases: res.timingMs,
    }),
  );
  process.exit(0);
}

const args = process.argv.slice(2);
let baseRef = "bad45176d841c84c889a59c0bc14b7c2f2001a56";
let seed = 2026122001;
let coldPairs = 7;
let warmPairs = 11;
let jsonOut = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--seed") seed = Number(args[++i]);
  else if (args[i] === "--cold") coldPairs = Number(args[++i]);
  else if (args[i] === "--warm") warmPairs = Number(args[++i]);
  else if (args[i] === "--json") jsonOut = args[++i];
  else if (!args[i].startsWith("--")) baseRef = args[i];
}

const baseSha = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", baseRef], {
  encoding: "utf8",
}).trim();
const headSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const dirty =
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim().length > 0;

const tempDir = mkdtempSync(join(tmpdir(), "price-replay-"));
try {
  const baseDir = join(tempDir, "base");
  const archive = join(tempDir, "base.tar");
  execFileSync("mkdir", ["-p", baseDir]);
  execFileSync("git", ["archive", "--output", archive, baseSha, "src"]);
  execFileSync("tar", ["-xf", archive, "-C", baseDir]);

  const baseBundle = join(tempDir, "base.mjs");
  const candBundle = join(tempDir, "candidate.mjs");
  await Promise.all([bundleTarget(baseDir, baseBundle), bundleTarget(process.cwd(), candBundle)]);

  const historical = buildHistoricalCorpus();
  const synthetic = buildSyntheticCorpus(seed);
  const corpusPath = join(tempDir, "corpus.json");
  writeFileSync(corpusPath, JSON.stringify({ historical, synthetic }));

  const [baseMod, candMod] = await Promise.all([
    import(pathToFileURL(baseBundle).href),
    import(pathToFileURL(candBundle).href),
  ]);

  const baseEval = evaluateBundle(baseMod, historical, synthetic);
  const candEval = evaluateBundle(candMod, historical, synthetic);

  const baseSigSet = new Set(baseEval.historical.signature);
  const candSigSet = new Set(candEval.historical.signature);
  const historicalDiffs = {
    onlyInBase: [...baseSigSet].filter((s) => !candSigSet.has(s)),
    onlyInCandidate: [...candSigSet].filter((s) => !baseSigSet.has(s)),
  };

  const baseConsumer = await runConsumerReplay(baseDir, "base", baseEval.storeOutputs, warmPairs);
  const candConsumer = await runConsumerReplay(
    process.cwd(),
    "candidate",
    candEval.storeOutputs,
    warmPairs,
  );

  const coldRaw = {
    base: [],
    candidate: [],
    baseImport: [],
    candImport: [],
    baseEval: [],
    candEval: [],
  };
  for (let i = 0; i < coldPairs; i++) {
    const order = i % 2 === 0 ? ["base", "candidate"] : ["candidate", "base"];
    for (const side of order) {
      const out = execFileSync(
        process.execPath,
        [
          resolve("scripts/replay-price-parsing.mjs"),
          "--worker-cold",
          side === "base" ? baseBundle : candBundle,
          corpusPath,
        ],
        { encoding: "utf8" },
      );
      const parsed = JSON.parse(out);
      coldRaw[side].push(parsed.totalMs);
      if (side === "base") {
        coldRaw.baseImport.push(parsed.importMs);
        coldRaw.baseEval.push(parsed.evalMs);
      } else {
        coldRaw.candImport.push(parsed.importMs);
        coldRaw.candEval.push(parsed.evalMs);
      }
    }
  }

  const warmRepsPerSample = 5;
  for (let w = 0; w < 3; w++) {
    evaluateBundle(baseMod, historical, synthetic);
    evaluateBundle(candMod, historical, synthetic);
  }
  const warmRaw = {
    base: [],
    candidate: [],
    phases: {
      base: { moneyHelpers: [], historicalFixtures: [], syntheticMatrix: [] },
      candidate: { moneyHelpers: [], historicalFixtures: [], syntheticMatrix: [] },
    },
  };
  for (let i = 0; i < warmPairs; i++) {
    const order = i % 2 === 0 ? ["base", "candidate"] : ["candidate", "base"];
    for (const side of order) {
      const mod = side === "base" ? baseMod : candMod;
      let moneyMs = 0;
      let histMs = 0;
      let synMs = 0;
      const t0 = performance.now();
      for (let r = 0; r < warmRepsPerSample; r++) {
        const res = evaluateBundle(mod, historical, synthetic);
        moneyMs += res.timingMs.moneyHelpers;
        histMs += res.timingMs.historicalFixtures;
        synMs += res.timingMs.syntheticMatrix;
      }
      const totalMs = performance.now() - t0;
      warmRaw[side].push(totalMs);
      warmRaw.phases[side].moneyHelpers.push(moneyMs);
      warmRaw.phases[side].historicalFixtures.push(histMs);
      warmRaw.phases[side].syntheticMatrix.push(synMs);
    }
  }

  const report = {
    commits: { base: baseSha, candidate: headSha, candidateDirty: dirty },
    seed,
    command: `node scripts/replay-price-parsing.mjs ${baseSha} --seed ${seed} --cold ${coldPairs} --warm ${warmPairs}`,
    historical: {
      base: { ...baseEval.historical, signature: undefined },
      candidate: { ...candEval.historical, signature: undefined },
      diffs: historicalDiffs,
    },
    synthetic: {
      base: baseEval.synthetic,
      candidate: candEval.synthetic,
      delta: {
        falseZeroes: candEval.synthetic.falseZeroes - baseEval.synthetic.falseZeroes,
        lostGiveaways: candEval.synthetic.lostGiveaways - baseEval.synthetic.lostGiveaways,
        failedCases: candEval.synthetic.failed - baseEval.synthetic.failed,
      },
    },
    consumer: {
      base: baseConsumer,
      candidate: candConsumer,
    },
    timings: {
      coldTotalMs: compareTiming(stats(coldRaw.base), stats(coldRaw.candidate)),
      coldEvalOnlyMs: compareTiming(stats(coldRaw.baseEval), stats(coldRaw.candEval)),
      coldImportOnlyMs: compareTiming(stats(coldRaw.baseImport), stats(coldRaw.candImport)),
      warmParser5xMs: compareTiming(stats(warmRaw.base), stats(warmRaw.candidate)),
      warmPhases5xMs: {
        moneyHelpers: compareTiming(
          stats(warmRaw.phases.base.moneyHelpers),
          stats(warmRaw.phases.candidate.moneyHelpers),
        ),
        historicalFixtures: compareTiming(
          stats(warmRaw.phases.base.historicalFixtures),
          stats(warmRaw.phases.candidate.historicalFixtures),
        ),
        syntheticMatrix: compareTiming(
          stats(warmRaw.phases.base.syntheticMatrix),
          stats(warmRaw.phases.candidate.syntheticMatrix),
        ),
      },
      warmConsumerReadMs: compareTiming(baseConsumer.readBenchStats, candConsumer.readBenchStats),
    },
  };

  if (jsonOut) {
    writeFileSync(jsonOut, JSON.stringify(report, null, 2));
  }

  console.log(`\n=== Price Parsing Replay Report (seed=${seed}) ===`);
  console.log(`Base:      ${baseSha}`);
  console.log(`Candidate: ${headSha}${dirty ? " (dirty working tree)" : ""}`);
  console.log(`\n[Historical Fixtures] count=${report.historical.base.fixtures}`);
  console.log(
    `  Base:      offers=${report.historical.base.offers} priced=${report.historical.base.priced} explicitFree=${report.historical.base.explicitFree} signalZero=${report.historical.base.signalOnlyZero} rejected=${report.historical.base.rejected} errors=${report.historical.base.errors.length}`,
  );
  console.log(
    `  Candidate: offers=${report.historical.candidate.offers} priced=${report.historical.candidate.priced} explicitFree=${report.historical.candidate.explicitFree} signalZero=${report.historical.candidate.signalOnlyZero} rejected=${report.historical.candidate.rejected} errors=${report.historical.candidate.errors.length}`,
  );
  console.log(
    `  Diffs:     onlyInBase=${historicalDiffs.onlyInBase.length} onlyInCandidate=${historicalDiffs.onlyInCandidate.length}`,
  );
  if (report.historical.base.errors.length > 0)
    console.log("  Base errors:", report.historical.base.errors);
  if (report.historical.candidate.errors.length > 0)
    console.log("  Candidate errors:", report.historical.candidate.errors);

  console.log(`\n[Synthetic Matrix] total=${report.synthetic.base.total} cases`);
  console.log(
    `  Base:      passed=${report.synthetic.base.passed} failed=${report.synthetic.base.failed} falseZeroes=${report.synthetic.base.falseZeroes} lostGiveaways=${report.synthetic.base.lostGiveaways}`,
  );
  console.log(
    `  Candidate: passed=${report.synthetic.candidate.passed} failed=${report.synthetic.candidate.failed} falseZeroes=${report.synthetic.candidate.falseZeroes} lostGiveaways=${report.synthetic.candidate.lostGiveaways}`,
  );
  console.log("  Base by category:", JSON.stringify(report.synthetic.base.byCategory));
  console.log("  Cand by category:", JSON.stringify(report.synthetic.candidate.byCategory));

  console.log(`\n[Consumer & Downstream Costs (Local D1 + Miniflare)]`);
  console.log("  Base costs:     ", JSON.stringify(baseConsumer.downstreamCosts));
  console.log("  Candidate costs:", JSON.stringify(candConsumer.downstreamCosts));
  console.log(
    "  Base giveaways: ",
    JSON.stringify(baseConsumer.giveaways),
    "TWO contract:",
    baseConsumer.twoContractPassed,
  );
  console.log(
    "  Cand giveaways: ",
    JSON.stringify(candConsumer.giveaways),
    "TWO contract:",
    candConsumer.twoContractPassed,
  );

  console.log(`\n[Timings (Cold n=${coldPairs}, Warm n=${warmPairs})]`);
  for (const [name, t] of [
    ["Cold total (import+eval)", report.timings.coldTotalMs],
    ["Cold eval-only", report.timings.coldEvalOnlyMs],
    ["Warm parser 5x", report.timings.warmParser5xMs],
    ["Warm consumer read", report.timings.warmConsumerReadMs],
  ]) {
    console.log(
      `  ${name}: base med=${t.base.median}ms (IQR ${t.base.iqr}, min-max ${t.base.min}-${t.base.max}) | cand med=${t.candidate.median}ms (IQR ${t.candidate.iqr}, min-max ${t.candidate.min}-${t.candidate.max}) | delta=${t.absDeltaMs >= 0 ? "+" : ""}${t.absDeltaMs}ms (${t.relDeltaPct >= 0 ? "+" : ""}${t.relDeltaPct}%) withinNoise=${t.withinNoise}`,
    );
  }
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
