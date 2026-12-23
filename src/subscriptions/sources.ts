import { normalizeNumericExternalId, searchName } from "../catalog/model";
import { cappedText, CatalogSourceError, object, sourceJson } from "../catalog/stores";
import type { PlanEntry } from "../prices/types";
import { eaSubscriptionProductIds } from "../stores/ea/parse";
import {
  EA_PAGE_SIZE,
  EA_SUBSCRIPTION_CAP,
  eaSubscriptionPlan,
  type EaSubscriptionLevel,
} from "../stores/ea/plan";
import { PSN_PRODUCT_ID } from "../stores/psn/plan";
import {
  extractUbisoftSearchConfig,
  ubisoftIndexEntries,
  UBISOFT_CONFIG_ENTRY,
} from "../stores/ubisoft/plan";
import { UBISOFT_ALGOLIA_APP_ID, UBISOFT_PRODUCT_ID } from "../stores/ubisoft/sites";
import {
  EMERALD_PAGE_SIZE,
  emeraldSubscriptionEntry,
  emeraldSubscriptionProductEntry,
  entrySkip,
  nextContinuation,
  PRODUCT_ID,
  XBOX_SUBSCRIPTION_ORDERS,
  XBOX_SUBSCRIPTION_SKU,
  xboxMarket,
  type EmeraldContinuation,
} from "../stores/xbox/plan";
import type { Membership, Service } from "./model";

const US = { code: "us", currency: "USD" };
const MAX_BYTES = 4 * 1024 * 1024;

function insist(condition: unknown, code: string): asserts condition {
  if (!condition) throw new CatalogSourceError(code);
}

const read = (fetcher: typeof fetch, entry: PlanEntry) =>
  sourceJson(fetcher, entry.url, entry.init, MAX_BYTES);

const XBOX_CATALOGS = [
  { plan: "pc", platform: "pc", filter: "PC", availableOn: "PC", platformContext: "pc" },
  {
    plan: "ultimate",
    platform: "xbox-one",
    filter: "XboxOne",
    availableOn: "XboxOne",
    platformContext: "ConsoleGen8",
  },
  {
    plan: "ultimate",
    platform: "xbox-series",
    filter: "XboxSeriesX|S",
    availableOn: "XboxSeriesX",
    platformContext: "ConsoleGen9",
  },
] as const;
const XBOX_GAME_PASS_LISTS = {
  pc: "609d944c-d395-4c0a-9ea4-e9f39b52c1ad",
  ultimate: "97c6c862-d28a-4907-a3d5-c401f2296a53",
};
const XBOX_SUBSCRIPTION_PRODUCT_LIMIT = 1_000;
const XBOX_EA_PLAY_SKU = "CFQ7TTC0K5DH";
const XBOX_UNVERIFIED_GAME_LIMIT = 2;
const XBOX_MAX_CONTINUATION_GAP = 4;
const XBOX_MAX_UNACCOUNTED_PRODUCTS = 1;

export interface MembershipSnapshot {
  rows: Membership[];
  complete: boolean;
}

type XboxCatalog = (typeof XBOX_CATALOGS)[number];
type XboxObservation = { kind: string; membership?: Membership };

function xboxProduct(raw: unknown, { plan, platform, availableOn: device }: XboxCatalog) {
  const {
    productId,
    productKind,
    availableOn,
    includedWithPassesProductIds,
    passMetadataByPassProductId,
  } = object(raw);
  insist(
    typeof productId === "string" &&
      PRODUCT_ID.test(productId) &&
      typeof productKind === "string" &&
      Array.isArray(availableOn) &&
      availableOn.every((platform) => typeof platform === "string"),
    "xbox_subscription_product",
  );
  let membership: Membership | undefined;
  if (productKind === "Game") {
    insist(availableOn.includes(device), "xbox_subscription_platform_mismatch");
    insist(
      Array.isArray(includedWithPassesProductIds) &&
        includedWithPassesProductIds.every((id) => typeof id === "string"),
      "xbox_subscription_pass_ids",
    );
    // Xbox reports inherited access in per-pass metadata and gives bundled EA Play its own SKU.
    const passes = [XBOX_SUBSCRIPTION_SKU[plan], XBOX_EA_PLAY_SKU];
    if (
      passes.some(
        (id) =>
          includedWithPassesProductIds.includes(id) ||
          Object.hasOwn(object(passMetadataByPassProductId), id),
      )
    ) {
      membership = {
        plan,
        platform,
        storeId: productId,
        sourceUrl: "https://www.xbox.com/en-US/xbox-game-pass/games",
        ...(plan === "ultimate" ? { streamingSupported: availableOn.includes("XCloud") } : {}),
      };
    }
  }
  return { productId, kind: productKind, membership };
}

async function scanXboxCatalog(
  fetcher: typeof fetch,
  catalog: XboxCatalog,
  order: (typeof XBOX_SUBSCRIPTION_ORDERS)[number],
  observations: Map<string, XboxObservation>,
  total?: number,
) {
  const { plan, filter } = catalog;
  const market = xboxMarket(US);
  const seen = new Set<string>();
  let returned = 0;
  let continuation: EmeraldContinuation | undefined;
  let unverifiedGames = [...observations.values()].filter(
    ({ kind, membership }) => kind === "Game" && !membership,
  ).length;
  do {
    const entry = emeraldSubscriptionEntry(plan, filter, market, continuation, order);
    const body = object(await read(fetcher, entry));
    const channel = object(object(body.channels).BROWSE);
    const skip = entrySkip(entry);
    const { totalItems, products, encodedCT } = channel;
    const { productSummaries } = body;
    insist(
      skip !== null &&
        typeof totalItems === "number" &&
        Number.isSafeInteger(totalItems) &&
        totalItems > 0 &&
        totalItems <= XBOX_SUBSCRIPTION_PRODUCT_LIMIT &&
        (total === undefined || total === totalItems) &&
        Array.isArray(products) &&
        Array.isArray(productSummaries) &&
        products.length === productSummaries.length &&
        products.length > 0 &&
        products.length <= EMERALD_PAGE_SIZE &&
        skip + products.length <= totalItems,
      "xbox_subscription_page",
    );
    total = totalItems;
    returned += products.length;

    const pageIds = new Set(products.map((product) => object(product).productId));
    for (const raw of productSummaries) {
      const { productId, kind, membership } = xboxProduct(raw, catalog);
      insist(pageIds.delete(productId), "xbox_subscription_product");
      const previous = observations.get(productId);
      insist(
        !previous ||
          (previous.kind === kind &&
            Boolean(previous.membership) === Boolean(membership) &&
            previous.membership?.streamingSupported === membership?.streamingSupported),
        "xbox_subscription_conflicting_product",
      );
      if (!previous && kind === "Game" && !membership) {
        insist(
          ++unverifiedGames <= XBOX_UNVERIFIED_GAME_LIMIT,
          "xbox_subscription_membership_mismatch",
        );
      }
      observations.set(productId, { kind, membership });
      seen.add(productId);
    }
    insist(observations.size <= total, "xbox_subscription_unstable_total");
    const next = nextContinuation(encodedCT, continuation?.page ?? 0, skip, {
      returned: products.length,
      total,
    });
    insist(next !== "invalid" && next !== "page_cap", "xbox_subscription_continuation");
    if (next === null) {
      const gap = total - skip - products.length;
      insist(
        total - skip <= EMERALD_PAGE_SIZE && gap <= XBOX_MAX_CONTINUATION_GAP,
        "xbox_subscription_truncated",
      );
    } else {
      const nextSkip = entrySkip(emeraldSubscriptionEntry(plan, filter, market, next, order));
      insist(nextSkip !== null, "xbox_subscription_skip");
      const gap = nextSkip - skip - products.length;
      insist(gap >= 0 && gap <= XBOX_MAX_CONTINUATION_GAP, "xbox_subscription_skip");
    }
    continuation = next ?? undefined;
  } while (continuation);
  return { total, count: seen.size, distinct: seen.size === returned };
}

async function recoverXboxProduct(
  fetcher: typeof fetch,
  catalog: XboxCatalog,
  observed: ReadonlyMap<string, XboxObservation>,
  total: number,
) {
  const id = XBOX_GAME_PASS_LISTS[catalog.plan];
  const query = new URLSearchParams({
    id,
    language: "en-us",
    market: "US",
    platformContext: catalog.platformContext,
    subscriptionContext: XBOX_SUBSCRIPTION_SKU[catalog.plan].toLowerCase(),
  });
  const list = await sourceJson(
    fetcher,
    `https://catalog.gamepass.com/sigls/v3?${query}`,
    undefined,
    MAX_BYTES,
  );
  insist(
    Array.isArray(list) &&
      list.length > 1 &&
      list.length <= total + 1 &&
      object(list[0]).siglId === id,
    "xbox_subscription_list",
  );
  const ids = new Set<string>();
  for (const row of list.slice(1)) {
    const { id } = object(row);
    insist(
      typeof id === "string" && PRODUCT_ID.test(id) && !ids.has(id),
      "xbox_subscription_list_product",
    );
    ids.add(id);
  }
  const missing = [...ids].filter((productId) => !observed.has(productId));
  if (missing.length !== 1 || ids.size < 2) return;
  const [candidate] = missing;
  // The scoped list can omit games, but every overlapping ID should agree with
  // Emerald on the membership before we use the list to authorize removals.
  if ([...ids].some((productId) => productId !== candidate && !observed.get(productId)?.membership))
    return;
  const { productSummaries } = object(
    await read(fetcher, emeraldSubscriptionProductEntry(candidate, xboxMarket(US))),
  );
  insist(
    Array.isArray(productSummaries) && productSummaries.length === 1,
    "xbox_subscription_product_detail",
  );
  insist(
    object(productSummaries[0]).productId === candidate,
    "xbox_subscription_product_detail_identity",
  );
  return xboxProduct(productSummaries[0], catalog).membership;
}

async function gamePassCatalog(
  fetcher: typeof fetch,
  catalog: XboxCatalog,
): Promise<MembershipSnapshot> {
  const observations = new Map<string, XboxObservation>();
  const [first, second, third] = XBOX_SUBSCRIPTION_ORDERS;
  const firstScan = await scanXboxCatalog(fetcher, catalog, first, observations);
  const { total } = firstScan;
  let complete = firstScan.count === total;
  if (!complete) {
    const secondScan = await scanXboxCatalog(fetcher, catalog, second, observations, total);
    complete = secondScan.count === total;
    if (!complete) {
      if (
        total > EMERALD_PAGE_SIZE &&
        observations.size === total - 1 &&
        firstScan.count === observations.size &&
        secondScan.count === observations.size &&
        firstScan.distinct &&
        secondScan.distinct
      ) {
        const membership = await recoverXboxProduct(fetcher, catalog, observations, total).catch(
          (error: unknown) => {
            if (
              !(error instanceof CatalogSourceError) ||
              error.code === "xbox_subscription_product_detail_identity"
            )
              throw error;
            console.warn({
              event: "xbox_subscription_recovery_incomplete",
              platform: catalog.platform,
              code: error.code,
            });
            return undefined;
          },
        );
        if (membership) {
          observations.set(membership.storeId, { kind: "Game", membership });
          complete = true;
        }
      } else {
        complete =
          (await scanXboxCatalog(fetcher, catalog, third, observations, total)).count === total;
      }
    }
  }
  insist(
    total - observations.size <= XBOX_MAX_UNACCOUNTED_PRODUCTS,
    "xbox_subscription_incomplete",
  );
  const rows = [...observations.values()].flatMap(({ membership }) =>
    membership ? [membership] : [],
  );
  insist(rows.length > 0, "xbox_subscription_empty");
  return { rows, complete };
}

async function eaPlayPlan(fetcher: typeof fetch, plan: EaSubscriptionLevel): Promise<Membership[]> {
  const seen = new Set<string>();
  const memberships: Membership[] = [];
  let total: number | undefined;
  const pages = eaSubscriptionPlan(plan, US);
  for (const [page, entry] of pages.entries()) {
    const { items, totalItems } = object(await read(fetcher, entry));
    const offset = page * EA_PAGE_SIZE;
    insist(
      typeof totalItems === "number" &&
        Number.isSafeInteger(totalItems) &&
        totalItems > 0 &&
        totalItems <= EA_SUBSCRIPTION_CAP[plan] &&
        (total === undefined || total === totalItems) &&
        Array.isArray(items) &&
        items.length === Math.min(EA_PAGE_SIZE, totalItems - offset),
      "ea_subscription_page",
    );
    total = totalItems;
    for (const item of items) {
      const ids = eaSubscriptionProductIds(item);
      const row = object(item);
      const primary = `${String(row.franchiseSlug)}/${String(row.slug)}`;
      insist(
        ids[0] === primary && primary.length <= 200 && !seen.has(primary),
        "ea_subscription_product",
      );
      seen.add(primary);
      const sourceUrl = "https://www.ea.com/ea-play/games";
      for (const storeId of ids) {
        insist(storeId.length <= 200, "ea_subscription_product");
        memberships.push({ plan, platform: "pc", storeId, sourceUrl });
      }
    }
    if (seen.size === total) return memberships;
  }
  throw new CatalogSourceError("ea_subscription_truncated");
}

async function ubisoftPlus(fetcher: typeof fetch): Promise<Membership[]> {
  // The storefront ships its Algolia search config in HTML. Membership comes from index JSON.
  const response = await fetcher(UBISOFT_CONFIG_ENTRY.url, {
    ...UBISOFT_CONFIG_ENTRY.init,
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    throw new CatalogSourceError("ubisoft_subscription_config");
  });
  if (!response.ok) await response.body?.cancel().catch(() => undefined);
  insist(response.ok, "ubisoft_subscription_config");
  const config = extractUbisoftSearchConfig(await cappedText(response, MAX_BYTES));
  insist(config?.appId === UBISOFT_ALGOLIA_APP_ID, "ubisoft_subscription_config");
  const [entry] = ubisoftIndexEntries(US, config.searchKey);
  const url = new URL(entry.url);
  url.searchParams.set("attributesToRetrieve", "id,Platform,partofSubscriptionOffer");
  const { hits, nbHits, nbPages, exhaustiveNbHits } = object(
    await read(fetcher, { ...entry, url: url.href }),
  );
  insist(
    Array.isArray(hits) &&
      hits.length > 0 &&
      hits.length === nbHits &&
      nbPages === 1 &&
      exhaustiveNbHits === true,
    "ubisoft_subscription_page",
  );
  const memberships: Membership[] = [];
  for (const raw of hits) {
    const { id, Platform, partofSubscriptionOffer } = object(raw);
    if (partofSubscriptionOffer === undefined || partofSubscriptionOffer === null) continue;
    insist(
      Array.isArray(partofSubscriptionOffer) &&
        partofSubscriptionOffer.every((offer) => typeof offer === "string"),
      "ubisoft_subscription_offer",
    );
    for (const [offer, plan] of [
      ["Ubisoft+ Premium", "premium"],
      ["Ubisoft+ Classics", "classics"],
    ] as const) {
      if (!partofSubscriptionOffer.includes(offer)) continue;
      insist(
        typeof id === "string" && UBISOFT_PRODUCT_ID.test(id) && Platform === "PC (Digital)",
        "ubisoft_subscription_product",
      );
      memberships.push({
        plan,
        platform: "pc",
        storeId: id,
        sourceUrl: `https://store.ubisoft.com/us/ubisoftplus/games?offer=${plan}`,
      });
    }
  }
  insist(
    memberships.some(({ plan }) => plan === "premium") &&
      memberships.some(({ plan }) => plan === "classics"),
    "ubisoft_subscription_empty",
  );
  return memberships;
}

// What PlayStation adds to a title without naming another edition. Every other edition word stays,
// because IGDB lists many premium editions and remasters as games of their own.
const PSN_TITLE_TAG =
  /(?:\s*[-–—:|([]\s*|\s+)(?:PS[1-5](?:\s*(?:&|and|\+)\s*PS[1-5])?(?: version| emulation)?|PlayStation ?[45] Edition|PlayStation Plus|Standard Edition)\s*[)\]]?\s*$/i;

// IGDB and PlayStation can write one sequel as "2" and "II". A single letter is not here, because it
// can be part of the name: Mega Man X is not Mega Man 10.
const ROMAN_DIGITS = new Map([
  ["ii", 2],
  ["iii", 3],
  ["iv", 4],
  ["vi", 6],
  ["vii", 7],
  ["viii", 8],
  ["ix", 9],
  ["xi", 11],
  ["xii", 12],
  ["xiii", 13],
  ["xiv", 14],
  ["xv", 15],
  ["xvi", 16],
  ["xvii", 17],
  ["xviii", 18],
  ["xix", 19],
  ["xx", 20],
]);

/** A title for an exact comparison with `games.search_name` in mapped_subscription_memberships. */
export function psnTitleKey(title: string): string {
  let name = title.replace(/[™®©℠]/g, "");
  while (PSN_TITLE_TAG.test(name)) name = name.replace(PSN_TITLE_TAG, "");
  return searchName(name)
    .replace(/(?<=[^0-9] )[ivx]+$/, (roman) => String(ROMAN_DIGITS.get(roman) ?? roman))
    .replace(/[ '‘’:;\-–—.,!?]/g, "");
}

const PSN_GROUPS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ", "0-9"];

async function psPlusCatalog(fetcher: typeof fetch, catalog: string): Promise<Membership[]> {
  const url = `https://www.playstation.com/bin/imagic/gameslist?locale=en-us&categoryList=${catalog}`;
  const sourceUrl = "https://www.playstation.com/en-us/ps-plus/games/";
  const body = await sourceJson(fetcher, url, undefined, MAX_BYTES);
  insist(Array.isArray(body) && body.length === PSN_GROUPS.length, "psn_subscription_groups");
  const groups = new Set(PSN_GROUPS);
  const memberships: Membership[] = [];
  for (const raw of body) {
    const { catalogKey, count, games } = object(raw);
    insist(
      typeof catalogKey === "string" &&
        groups.delete(catalogKey) &&
        Array.isArray(games) &&
        games.length === count,
      "psn_subscription_group",
    );
    for (const game of games) {
      const { productId, conceptId, name, device, streamingSupported } = object(game);
      insist(
        typeof productId === "string" &&
          PSN_PRODUCT_ID.test(productId) &&
          typeof conceptId === "number" &&
          Number.isSafeInteger(conceptId) &&
          conceptId > 0 &&
          Array.isArray(device) &&
          device.length > 0 &&
          device.every((platform) => platform === "PS4" || platform === "PS5") &&
          typeof streamingSupported === "boolean",
        "psn_subscription_product",
      );
      for (const platform of device) {
        const fact = {
          platform: platform === "PS4" ? ("ps4" as const) : ("ps5" as const),
          storeId: productId,
          conceptId: String(conceptId),
          titleKey: typeof name === "string" ? psnTitleKey(name) : undefined,
          streamingSupported,
          sourceUrl,
        };
        if (catalog !== "plus-classics-list") memberships.push({ ...fact, plan: "extra" });
        memberships.push({ ...fact, plan: "premium" });
      }
    }
  }
  insist(memberships.length > 0, "psn_subscription_empty");
  return memberships;
}

async function appleArcade(fetcher: typeof fetch): Promise<Membership[]> {
  const devices = [
    ["iphone", "iphone", "iphone"],
    ["ipad", "ipad", "ipad"],
    ["mac", "mac", "mac"],
    ["appletv", "tvos", "apple-tv"],
  ] as const;
  const catalogs = await Promise.all(
    devices.map(async ([device, family, platform]) => {
      const url = `https://apps.apple.com/api/apps/v1/catalog/us/arcade-apps?platform=${device}&sparseLimit=1000`;
      const body = object(await sourceJson(fetcher, url, undefined, MAX_BYTES));
      const { contents, next } = object(body.results);
      // Apple sends all IDs in one response. sparseLimit controls hydration, not the number of IDs.
      insist(
        Array.isArray(contents) &&
          contents.length >= 50 &&
          contents.length < 1000 &&
          !next &&
          !body.next,
        "apple_subscription_page",
      );
      const seen = new Set<string>();
      return contents.map((raw): Membership => {
        const { id, type, attributes } = object(raw);
        const { supportsArcade, deviceFamilies } = object(attributes);
        const storeId = normalizeNumericExternalId(id);
        insist(
          storeId &&
            !seen.has(storeId) &&
            type === "apps" &&
            supportsArcade === true &&
            Array.isArray(deviceFamilies) &&
            deviceFamilies.includes(family),
          "apple_subscription_product",
        );
        seen.add(storeId);
        return {
          plan: "arcade",
          platform,
          storeId,
          sourceUrl: `https://apps.apple.com/us/app/id${storeId}`,
        };
      });
    }),
  );
  return catalogs.flat();
}

export async function collectMemberships(
  service: Service,
  fetcher: typeof fetch,
): Promise<MembershipSnapshot> {
  switch (service) {
    case "game-pass": {
      const platforms = await Promise.all(
        XBOX_CATALOGS.map((catalog) => gamePassCatalog(fetcher, catalog)),
      );
      return {
        rows: platforms.flatMap(({ rows }) => rows),
        complete: platforms.every(({ complete }) => complete),
      };
    }
    case "ea-play":
      return {
        rows: (
          await Promise.all([eaPlayPlan(fetcher, "ea-play"), eaPlayPlan(fetcher, "ea-play-pro")])
        ).flat(),
        complete: true,
      };
    case "ubisoft-plus":
      return { rows: await ubisoftPlus(fetcher), complete: true };
    case "ps-plus":
      return {
        rows: (
          await Promise.all(
            ["plus-games-list", "ubisoft-classics-list", "plus-classics-list"].map((catalog) =>
              psPlusCatalog(fetcher, catalog),
            ),
          )
        ).flat(),
        complete: true,
      };
    case "apple-arcade":
      return { rows: await appleArcade(fetcher), complete: true };
  }
}
