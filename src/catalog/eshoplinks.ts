import { planUsEshopConfirmations, type UsEshopConfirmed } from "../prices/eshop-confirmations";
import type { Offer, Rejected } from "../prices/types";
import { PLATFORM_NAMES, resolveConsoleTitles, titleHint } from "../stores/catalog-map";
import { isSameTitle, tidy } from "../stores/title-variants";
import { ESHOP_TITLE_ID } from "./igdb";
import {
  keptSince,
  listingQueries,
  observationStatements,
  publishObservations,
} from "./listing-links";
import type { LinkOutcome } from "./storelinks";

// A changed price can outlive its page confirmation. Its raw source key distinguishes
// a full observation from a deals page, which supplies no title evidence.
// Count claims in the batch that publishes the page. A current observation replaces that
// product's old claim, including when a renamed product and its replacement arrive together.
// Links without a judgement belong to IGDB. They count only for US products, and a title cannot replace them.
// A US price or a review row shows that the US store has the product. IGDB lists other regions' products too.
// A product with a refused price is still a claim. It keeps a link that its title supports, but gets no new one,
// which could show an older price under another game. Its review row keeps the claim for the other pages.
const byTitle = listingQueries(`
  page AS MATERIALIZED (
    SELECT product.key AS id, product.value AS game_id, ?2->>'at' AS at,
      product.value IS NOT NULL AND product.key IN (SELECT value FROM json_each(?2, '$.refused'))
        AND coalesce(link_game.merged_into, link.game_id) IS NOT product.value AS held
    FROM json_each(?2, '$.products') AS product
    LEFT JOIN reseller_link_judged AS judged ON judged.provider = ?1 AND judged.external_id = product.key
    LEFT JOIN game_external_ids AS link ON link.provider = ?1 AND link.external_id = product.key
    LEFT JOIN games AS link_game ON link_game.id = link.game_id
    LEFT JOIN price_current AS price ON price.store = ?1 AND price.product_id = product.key AND price.region = 'us'
    LEFT JOIN confirmed ON confirmed.id = product.key
    WHERE (link.game_id IS NULL OR judged.judged_at IS NOT NULL)
      AND (product.value IS NOT NULL OR judged.judged_at IS NOT NULL OR EXISTS (
        SELECT 1 FROM catalog_map_review AS review WHERE review.provider = ?1 AND review.external_id = product.key
      ))
      AND (judged.judged_at IS NULL OR judged.judged_at <= ?2->>'at')
      AND (confirmed.at IS NULL OR confirmed.at <= ?2->>'at')
      AND (price.changed_at IS NULL OR price.changed_at < ?2->>'at'
        OR (product.value IS NULL AND price.source_ref GLOB 'raw/eshop/us/eshop_deals_us_*'))
      AND NOT EXISTS (SELECT 1 FROM price_check WHERE store = ?1 AND region = 'us'
        AND check_key = ?2->>'checkKey' AND last_success_at >= ?2->>'at')
  ), targets AS (
    SELECT DISTINCT game_id FROM page WHERE game_id IS NOT NULL
    UNION
    SELECT value->>'gameId' FROM json_each(?2, '$.igdb')
  ), linked AS MATERIALIZED (
    SELECT targets.game_id, link.external_id AS id FROM targets
    CROSS JOIN game_external_ids AS link INDEXED BY game_external_ids_game
    WHERE link.provider = ?1 AND link.game_id IN (
      SELECT targets.game_id UNION ALL SELECT id FROM games WHERE merged_into = targets.game_id
    ) AND link.external_id NOT IN (SELECT id FROM page)
      AND (
        EXISTS (SELECT 1 FROM reseller_link_judged AS judged
          WHERE judged.provider = ?1 AND judged.external_id = link.external_id)
        OR EXISTS (SELECT 1 FROM price_current AS price
          WHERE price.store = ?1 AND price.product_id = link.external_id AND price.region = 'us')
        OR EXISTS (SELECT 1 FROM catalog_map_review AS review
          WHERE review.provider = ?1 AND review.external_id = link.external_id)
        OR link.external_id IN (SELECT value->>'id' FROM json_each(?2, '$.igdb'))
      )
  ), claims AS (
    SELECT game_id, id FROM page WHERE game_id IS NOT NULL
    UNION SELECT game_id, id FROM linked
    UNION SELECT review.candidates->>0, review.external_id FROM catalog_map_review AS review
      WHERE review.provider = ?1 AND review.external_id NOT IN (SELECT id FROM page)
        AND NOT EXISTS (SELECT 1 FROM game_external_ids AS link
          WHERE link.provider = ?1 AND link.external_id = review.external_id)
  ), excess AS (
    SELECT claims.game_id, games.display_name AS title
    FROM claims CROSS JOIN games ON games.id = claims.game_id
    GROUP BY claims.game_id HAVING count(*) > (
      SELECT count(DISTINCT value) FROM json_each(games.display_metadata, '$.platforms')
      WHERE value IN (SELECT value FROM json_each(?2, '$.consoles'))
    )
  ), observed AS (
    SELECT page.id, page.at,
      CASE WHEN excess.game_id IS NULL AND NOT page.held THEN page.game_id END AS game_id,
      coalesce(excess.title, held_game.display_name) AS title,
      CASE WHEN excess.game_id IS NOT NULL OR page.held THEN json_array(page.game_id) END AS candidates
    FROM page LEFT JOIN excess USING (game_id)
    LEFT JOIN games AS held_game ON page.held AND held_game.id = page.game_id
    UNION ALL
    SELECT linked.id, max(judged.judged_at, coalesce(lc.at, 0), ?2->>'at'), NULL, excess.title, json_array(linked.game_id)
    FROM linked JOIN excess USING (game_id)
    CROSS JOIN reseller_link_judged AS judged ON judged.provider = ?1 AND judged.external_id = linked.id
    LEFT JOIN confirmed AS lc ON lc.id = linked.id
  )`);

export const ESHOP_STALE_ERROR = "eshop_links_stale";
// A bad JSON path raises an error that quotes it, and it is evaluated only for rows WHERE keeps.
const ESHOP_STALE_SQL = `SELECT json_extract('{}', '${ESHOP_STALE_ERROR}:' || expect.key)
  FROM json_each(?2) AS expect
  LEFT JOIN reseller_link_judged AS judged
    ON judged.provider = ?1 AND judged.external_id = expect.key
  WHERE judged.judged_at IS NOT expect.value`;

// Replan if any planned product changes link source or judgement before prices commit.
const ESHOP_PLAN_STATE_SQL = `SELECT json_extract('{}', '${ESHOP_STALE_ERROR}:' || (expect.value->>'id'))
  FROM json_each(?2) AS expect
  LEFT JOIN reseller_link_judged AS judged
    ON judged.provider = ?1 AND judged.external_id = expect.value->>'id'
  LEFT JOIN game_external_ids AS link
    ON link.provider = ?1 AND link.external_id = expect.value->>'id'
  WHERE judged.judged_at IS NOT (expect.value->>'judgedAt')
     OR link.game_id IS NOT (expect.value->>'gameId')`;

// A product that IGDB links has no US price while the store's first price for it is refused. Without a
// review row it would not count on another page. The row stays, as other rows of products that IGDB links do.
const newRefusedClaims = `
  SELECT link.provider, link.external_id, game.display_name, json_array(game.id), ?2->>'at'
  FROM json_each(?2, '$.refused') AS refused
  CROSS JOIN game_external_ids AS link ON link.provider = ?1 AND link.external_id = refused.value
  CROSS JOIN games AS linked ON linked.id = link.game_id
  CROSS JOIN games AS game ON game.id = coalesce(linked.merged_into, linked.id)
  WHERE NOT EXISTS (SELECT 1 FROM price_current AS price
      WHERE price.store = ?1 AND price.product_id = link.external_id AND price.region = 'us')
    AND NOT EXISTS (SELECT 1 FROM catalog_map_review AS review
      WHERE review.provider = ?1 AND review.external_id = link.external_id)`;

export interface EshopLinkPlan {
  newerFull: ReadonlySet<string>;
  newerDeals: ReadonlySet<string>;
  statements: D1PreparedStatement[];
  /** For the end of the same batch, after the links and prices. */
  after: D1PreparedStatement[];
  fallback?: () => Promise<EshopLinkPlan>;
  needsWrite: boolean;
  unchangedLinked: number | null;
  openCount: number;
  totalCount: number;
  guardCount: number;
}

export async function prepareEshopLinkStatements(
  db: D1Database,
  offers: readonly Offer[],
  at: number,
  checkKey?: string,
  rejected: readonly Rejected[] = [],
  previouslyConfirmed?: UsEshopConfirmed,
): Promise<EshopLinkPlan> {
  const offered = new Set(offers.map(({ productId }) => productId));
  const refused = rejected.filter(({ productId }) => !offered.has(productId));
  const newer = await planUsEshopConfirmations(
    db,
    at,
    [...offered, ...refused.map(({ productId }) => productId)],
    ESHOP_STALE_ERROR,
    previouslyConfirmed,
  );
  const hints = new Map(
    [...offers, ...refused].flatMap(({ productId, meta }) => {
      if (newer.full.has(productId)) return [];
      if (!ESHOP_TITLE_ID.test(productId) || meta === undefined) return [];
      const nonGame = meta.kind !== undefined && meta.kind !== "game" && meta.kind !== "edition";
      if (!nonGame && (!meta.title || !tidy(meta.title))) return [];
      const hint = titleHint(productId, meta);
      return hint === null ? [] : [[productId, hint] as const];
    }),
  );
  const { results: states } = await db
    .prepare(`
    SELECT keys.value AS id, link.game_id, coalesce(game.merged_into, link.game_id) AS canonical_id,
      judged.judged_at, review.title
    FROM json_each(?) AS keys
    LEFT JOIN game_external_ids AS link ON link.provider = 'eshop' AND link.external_id = keys.value
    LEFT JOIN games AS game ON game.id = link.game_id
    LEFT JOIN reseller_link_judged AS judged ON judged.provider = 'eshop' AND judged.external_id = keys.value
    LEFT JOIN catalog_map_review AS review ON review.provider = 'eshop' AND review.external_id = keys.value
  `)
    .bind(JSON.stringify([...hints.keys()]))
    .all<{
      id: string;
      game_id: string | null;
      canonical_id: string | null;
      judged_at: number | null;
      title: string | null;
    }>();
  const open = states.filter(({ game_id, judged_at }) => !game_id || judged_at !== null);
  const igdb = states.flatMap(({ id, canonical_id, judged_at }) =>
    canonical_id && judged_at === null ? [{ id, gameId: canonical_id }] : [],
  );
  const { mapped, guards } = await resolveConsoleTitles(
    db,
    open.map(({ id }) => hints.get(id)!),
    "switch",
    ESHOP_STALE_ERROR,
  );
  if (newer.guard) guards.push(newer.guard);
  const products: Record<string, string | null> = {};
  for (const { id, judged_at, title } of open) {
    const match = mapped.get(id);
    // A newer US deals confirmation blocks attaching or changing a link from a delayed full sweep,
    // while still allowing an older full sweep to unlink a renamed product when no newer full sweep saw it.
    if (match && newer.deals.has(id)) continue;
    // Missing platform data is not evidence that a refused product changed its name.
    if (!match && title && isSameTitle(title, hints.get(id)!.title ?? "")) continue;
    if (match || judged_at !== null || title) products[id] = match?.gameId ?? null;
  }
  const expected = states.map(({ id, judged_at, game_id }) => ({
    id,
    judgedAt: judged_at,
    gameId: game_id,
  }));
  if (expected.length > 0) {
    guards.push(db.prepare(ESHOP_PLAN_STATE_SQL).bind("eshop", JSON.stringify(expected)));
  }
  const fallback = previouslyConfirmed
    ? undefined
    : () =>
        prepareEshopLinkStatements(db, offers, at, checkKey, rejected, {
          full: newer.full,
          deals: newer.deals,
        });
  // With no claims to settle, skip expanding link confirmations. Prices still need the guards.
  if (Object.keys(products).length === 0 && igdb.length === 0 && refused.length === 0) {
    return {
      newerFull: newer.full,
      newerDeals: newer.deals,
      statements: guards,
      after: [],
      fallback,
      needsWrite: false,
      unchangedLinked: 0,
      openCount: open.length,
      totalCount: states.length,
      guardCount: guards.length,
    };
  }
  const values = JSON.stringify({
    at,
    checkKey,
    products,
    igdb,
    consoles: PLATFORM_NAMES.switch,
    refused: refused.map(({ productId }) => productId),
  });
  const after = refused.length
    ? [
        db
          .prepare(`INSERT INTO catalog_map_review (provider, external_id, title, candidates, observed_at)
            ${newRefusedClaims}
            ON CONFLICT (provider, external_id) DO NOTHING`)
          .bind("eshop", values),
      ]
    : [];
  // An unchanged sweep needs one read of the claims. If anything differs or a claim is new, the
  // write batch reads them again so it also sees pages that finished during this check.
  const unchanged = previouslyConfirmed
    ? null
    : await db
        .prepare(`
    WITH ${byTitle.observations}
    SELECT count(observed.game_id) AS linked,
      max(CASE WHEN judged.judged_at < observed.at AND (confirmed.at IS NULL OR confirmed.at < observed.at)
        THEN observed.at END) AS confirmed_at,
      min(CASE WHEN judged.judged_at < observed.at AND (confirmed.at IS NULL OR confirmed.at < observed.at)
        THEN observed.id END) AS first_id,
      json_group_object(observed.id, observed.at)
        FILTER (WHERE judged.judged_at < observed.at AND (confirmed.at IS NULL OR confirmed.at < observed.at))
        AS products,
      (SELECT json_group_object(ids.id, state.judged_at) FROM (
        SELECT key AS id FROM json_each(?2, '$.products')
        UNION SELECT id FROM observed
      ) AS ids
      LEFT JOIN reseller_link_judged AS state ON state.provider = ?1 AND state.external_id = ids.id) AS judged_all
    FROM observed
    LEFT JOIN game_external_ids AS link ON link.provider = ?1 AND link.external_id = observed.id
    LEFT JOIN catalog_map_review AS review ON review.provider = ?1 AND review.external_id = observed.id
    LEFT JOIN reseller_link_judged AS judged ON judged.provider = ?1 AND judged.external_id = observed.id
    LEFT JOIN confirmed ON confirmed.id = observed.id
    HAVING count(*) FILTER (
      WHERE link.game_id IS NOT observed.game_id
        OR review.title IS NOT observed.title
        OR review.candidates IS NOT observed.candidates
        OR judged.provider IS NULL
        OR (observed.at > judged.judged_at AND observed.at < ${keptSince})
    ) = 0 AND NOT EXISTS (${newRefusedClaims})
  `)
        .bind("eshop", values, at)
        .first<{
          linked: number;
          confirmed_at: number | null;
          first_id: string | null;
          products: string;
          judged_all: string;
        }>();
  if (unchanged !== null) {
    const statements = [...guards];
    if (unchanged.judged_all !== "{}") {
      statements.push(db.prepare(ESHOP_STALE_SQL).bind("eshop", unchanged.judged_all));
    }
    const needsWrite = unchanged.first_id !== null && unchanged.confirmed_at !== null;
    if (needsWrite) {
      statements.push(
        db
          .prepare(`
          INSERT INTO reseller_link_confirmed (provider, confirmed_at, first_id, products)
          VALUES (?1, ?2, ?3, ?4)
          ON CONFLICT (provider, confirmed_at, first_id) DO UPDATE SET
            products = json_patch(products, excluded.products)
          WHERE reseller_link_confirmed.products IS NOT excluded.products
        `)
          .bind("eshop", unchanged.confirmed_at, unchanged.first_id, unchanged.products),
        db
          .prepare(
            `DELETE FROM reseller_link_confirmed WHERE provider = ?1 AND confirmed_at < ${keptSince}`,
          )
          .bind("eshop"),
      );
    }
    return {
      newerFull: newer.full,
      newerDeals: newer.deals,
      statements,
      after,
      fallback,
      needsWrite,
      unchangedLinked: unchanged.linked,
      openCount: open.length,
      totalCount: states.length,
      guardCount: guards.length,
    };
  }
  return {
    newerFull: newer.full,
    newerDeals: newer.deals,
    statements: [...guards, ...observationStatements(db, "eshop", values, at, byTitle)],
    after,
    fallback,
    needsWrite: true,
    unchangedLinked: null,
    openCount: open.length,
    totalCount: states.length,
    guardCount: guards.length,
  };
}

export async function linkEshopProducts(
  db: D1Database,
  offers: readonly Offer[],
  at: number,
  checkKey?: string,
): Promise<LinkOutcome> {
  const publish = async (plan: EshopLinkPlan) => {
    if (plan.unchangedLinked !== null) {
      if (plan.needsWrite) await db.batch(plan.statements);
      const unmatched = plan.openCount - plan.unchangedLinked;
      return { linked: plan.totalCount - unmatched, unmatched, written: 0, unlinked: 0 };
    }
    const result = await publishObservations(db, plan.openCount, plan.statements, plan.guardCount);
    result.linked += plan.totalCount - plan.openCount;
    return result;
  };
  const plan = await prepareEshopLinkStatements(db, offers, at, checkKey);
  try {
    return await publish(plan);
  } catch (error) {
    if (!String(error).includes(ESHOP_STALE_ERROR) || !plan.fallback) throw error;
    return publish(await plan.fallback());
  }
}
