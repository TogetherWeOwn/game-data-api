import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCatalogLinks } from "../../src/catalog/listing-links";
import { runMapDecisions } from "../../src/catalog/mapdecide";
import { titleSlug } from "../../src/catalog/model";
import { importIgdbGames, importStoreGames } from "../../src/catalog/repository";
import type { WorkerEnv } from "../../src/env";
import { linkResellerPage, readSlugRedirects, type SlugFetcher } from "../../src/prices/slugs";
import type { Offer, PriceSlugsMessage } from "../../src/prices/types";
import { twoGameAdapter } from "../../src/stores/twogame/adapter";
import { migrate } from "../helpers";
import { chooseCatalogGame } from "./catalog-review-fixture";
import { onWrites } from "./write-batches";

const DAY = 86_400_000;
const t0 = Date.parse("2026-12-03T12:00:00Z");
/** A redirect is read again after 30 days. */
const later = t0 + 31 * DAY;
const id = "ztorm-900001";
const queue = { send: async () => {}, sendBatch: async () => {} } as unknown as Queue;

const GONE = null;
/** A page that is there but names no slug. */
const UNCLEAR = Symbol("200");
type Answer = string | typeof GONE | typeof UNCLEAR;
type Answers = Answer | ReadonlyMap<string, Answer>;

const answering =
  (answers: Answers): SlugFetcher =>
  async (url) => {
    const answer = answers instanceof Map ? answers.get(url.split("/").pop()!) : answers;
    if (answer === GONE) return new Response(null, { status: 404 });
    if (answer === UNCLEAR) return new Response("");
    return new Response(null, {
      status: 308,
      headers: { Location: `/en-us/product/${titleSlug(answer)}-steam-key` },
    });
  };

function read(answers: Answers, at: number, db: D1Database = env.DB) {
  const productIds = answers instanceof Map ? [...answers.keys()] : [id];
  const message: PriceSlugsMessage = { kind: "price.slugs", store: "2game", productIds };
  return readSlugRedirects(
    { ...env, DB: db },
    twoGameAdapter,
    message,
    answering(answers),
    () => at,
  );
}

const sweep = (at: number, db: D1Database = env.DB, productIds = [id]) =>
  linkResellerPage(
    { ...env, DB: db, REFRESH_QUEUE: queue } as unknown as WorkerEnv,
    twoGameAdapter,
    productIds.map((productId) => ({ productId })) as Offer[],
    at,
  );

/** Runs `before` ahead of the nth write, as if the read stalled there. */
function stalled(nth: number, before: () => Promise<unknown>) {
  let batches = 0;
  const db = onWrites(async (statements) => {
    batches += 1;
    if (batches === nth) await before();
    return env.DB.batch(statements);
  });
  return { db, reached: () => batches >= nth };
}

/** Fails the batch that has the matching statement. */
function failing(sql: string) {
  const matching = new WeakSet<D1PreparedStatement>();
  return {
    prepare: (query: string) => {
      const prepared = env.DB.prepare(query);
      if (!query.includes(sql)) return prepared;
      return {
        bind: (...values: unknown[]) => {
          const bound = prepared.bind(...values);
          matching.add(bound);
          return bound;
        },
      };
    },
    batch: async (statements: D1PreparedStatement[]) => {
      if (statements.some((statement) => matching.has(statement))) throw new Error("D1 down");
      return env.DB.batch(statements);
    },
  } as D1Database;
}

async function state(productId = id) {
  const [slug, link, review] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      "SELECT slug FROM store_product_slug WHERE store = '2game' AND product_id = ?1",
    ).bind(productId),
    env.DB.prepare(
      "SELECT games.display_name AS name FROM game_external_ids JOIN games ON games.id = game_id WHERE provider = '2game' AND external_id = ?1",
    ).bind(productId),
    env.DB.prepare(
      "SELECT title, decision FROM catalog_map_review WHERE provider = '2game' AND external_id = ?1",
    ).bind(productId),
  ]);
  return {
    slug: slug.results[0]?.slug ?? null,
    link: link.results[0]?.name ?? null,
    review: review.results[0]?.title ?? null,
    decision: review.results[0]?.decision ?? null,
  };
}

/** The days from a read at `at` until the redirect is due again. */
const dueAfter = async (at: number, productId = id) =>
  ((await env.DB.prepare("SELECT leased_until FROM job_lease WHERE name = ?1")
    .bind(`slug-read:2game:${productId}`)
    .first<number>("leased_until"))! -
    at) /
  DAY;

/** Lets the decision job pick Emberfall for each open review. */
const decide = () =>
  runMapDecisions(
    {
      ...(env as unknown as WorkerEnv),
      AI: chooseCatalogGame("Emberfall"),
    },
    t0 + 1000,
  );

const linked = (title: string) => ({
  slug: `${titleSlug(title)}-steam-key`,
  link: title,
  review: null,
  decision: null,
});
const unmatched = (title: string) => ({ ...linked(title), link: null });
const undecided = {
  slug: "emberfall-steam-key",
  link: null,
  review: "emberfall",
  decision: null,
};
const applied = { ...undecided, link: "Emberfall", decision: "applied" };
const gone = { slug: null, link: null, review: null, decision: null };

beforeAll(async () => {
  await migrate();
  await importStoreGames(env.DB, "steam", [
    { external_id: "9100001", name: "Ashen Causeway" },
    // Both titles can produce the redirect slug. The catalog still shows two distinct titles.
    { external_id: "9100002", name: "Emberfall+" },
    { external_id: "9100003", name: "Emberfall" },
    { external_id: "9100005", name: "Marrow" },
    { external_id: "9100006", name: "Marrow: Definitive Edition" },
  ]);
  await importIgdbGames(env.DB, [
    {
      external_id: "9200001",
      name: "Quarry",
      external_ids: [],
      metadata: { first_release_date: null, genres: [], platforms: ["Nintendo DS"] },
    },
  ]);
});

async function reset() {
  await env.DB.batch(
    [
      "DELETE FROM game_external_ids WHERE provider = '2game'",
      "DELETE FROM reseller_link_judged",
      "DELETE FROM reseller_link_confirmed",
      "DELETE FROM catalog_map_review",
      "DELETE FROM store_product_slug",
      "DELETE FROM store_product_slug_gone",
      "DELETE FROM job_lease",
    ].map((sql) => env.DB.prepare(sql)),
  );
}

beforeEach(async () => {
  // The decision job logs each answer.
  vi.spyOn(console, "log").mockImplementation(() => {});
  await reset();
});

describe("two overlapping reads of a 2Game redirect", () => {
  const cases = [
    ["removes no confirmed link", "Ashen Causeway", "Pine Moss"],
    ["erases no confirmed review", "Emberfall", "Pine Moss"],
    ["adds no link after a confirmed miss", "Pine Moss", "Ashen Causeway"],
    ["forgets no confirmed product by its 404", "Ashen Causeway", GONE],
    ["forgets no applied review by its 404", "Emberfall", GONE],
  ] as const;

  it.each(cases)("the older, saved after the newer one: %s", async (_, title, late) => {
    await read(title, t0);
    await decide();
    const before = await state();
    expect(before.slug).toBe(`${titleSlug(title)}-steam-key`);
    if (title === "Emberfall") expect(before).toEqual(applied);
    const { db, reached } = stalled(1, () => read(title, later + 1000));
    await read(late, later, db);
    expect(reached()).toBe(true);
    expect(await state()).toEqual(before);
    expect(await dueAfter(later + 1000)).toBe(30);
    await sweep(later + DAY);
    expect(await state()).toEqual(before);
  });

  it.each(cases.slice(0, 3))(
    "the older, saved before the newer one and linked after it: %s",
    async (_, title, late) => {
      await read(title, t0);
      const before = await state();
      if (title === "Emberfall") expect(before).toEqual(undecided);
      const newer = async () => {
        await env.DB.prepare("DELETE FROM job_lease").run();
        await read(title, later + 1000);
      };
      const { db, reached } = stalled(2, newer);
      await read(late, later, db);
      expect(reached()).toBe(true);
      expect(await state()).toEqual(before);
    },
  );

  it.each([
    ["Marrow Definitive Edition", "Marrow", "Marrow: Definitive Edition", null, "Marrow"],
    ["Quarry", "Quarry", null, "quarry", "Ashen Causeway"],
    ["Quarry", "Quarry", null, "quarry", GONE],
  ])(
    "the older keeps the correction of %s, linked to %s",
    async (title, old, link, review, late) => {
      const gameId = (await env.DB.prepare("SELECT id FROM games WHERE display_name = ?1")
        .bind(old)
        .first<string>("id"))!;
      const mismatch = {
        mapped: new Map([[id, { gameId, method: "title" as const }]]),
        ambiguous: new Map(),
      };
      await publishCatalogLinks(env.DB, "2game", [id], mismatch, () => t0 - 1);
      await read(title, t0);
      const corrected = await state();
      expect(corrected).toEqual({ ...unmatched(title), link, review });
      // A 404 commits everything in its first batch.
      for (const nth of late === GONE ? [1] : [1, 2]) {
        await env.DB.prepare("DELETE FROM job_lease").run();
        const at = later + nth * DAY;
        const { db, reached } = stalled(nth, async () => {
          await env.DB.prepare("DELETE FROM job_lease").run();
          await read(title, at + 1000);
        });
        await read(late, at, db);
        expect(reached()).toBe(true);
        expect(await state(), `batch ${nth}`).toEqual(corrected);
        await sweep(at + DAY / 2);
        expect(await state(), `sweep after batch ${nth}`).toEqual(corrected);
      }
    },
  );

  it("the older brings back nothing that the newer found gone", async () => {
    await read("Ashen Causeway", t0);
    const { db, reached } = stalled(1, () => read(GONE, later + 1000));
    await read("Ashen Causeway", later, db);
    expect(reached()).toBe(true);
    expect(await state()).toEqual(gone);
    await sweep(later + DAY);
    expect(await state()).toEqual(gone);
  });

  it("a returned product is read on day 8, when an older redirect was saved after its 404", async () => {
    await read("Ashen Causeway", t0);
    const { db } = stalled(1, () => read(GONE, later + 1000));
    await read("Ashen Causeway", later, db);
    expect(await dueAfter(later + 1000)).toBe(7);
    expect(await read("Ashen Causeway", later + 8 * DAY)).toMatchObject({ read: 1, slugs: 1 });
    expect(await state()).toEqual(linked("Ashen Causeway"));
  });

  it("a 404 and a redirect of the same millisecond end alike in either order", async () => {
    for (const [first, second] of [
      ["Ashen Causeway", GONE],
      [GONE, "Ashen Causeway"],
    ] as const) {
      for (const nth of [1, 2]) {
        await reset();
        await read("Ashen Causeway", t0);
        const { db } = stalled(nth, async () => {
          await env.DB.prepare("DELETE FROM job_lease").run();
          await read(first, later);
        });
        await read(second, later, db);
        if (nth === 1 || second !== GONE) {
          expect(await state(), `${first} then ${second}, batch ${nth}`).toEqual(gone);
          expect(await dueAfter(later)).toBe(7);
        }
        await sweep(later + DAY / 2);
        expect(await state()).toEqual(gone);
      }
    }
  });

  it("each product of a mixed page follows its own newest read", async () => {
    const page = [
      ["ztorm-900011", "Emberfall", GONE, "Emberfall", applied, 30],
      ["ztorm-900012", "Emberfall", "Emberfall", GONE, gone, 7],
      [
        "ztorm-900013",
        "Ashen Causeway",
        "Pine Moss",
        "Ashen Causeway",
        linked("Ashen Causeway"),
        30,
      ],
      ["ztorm-900014", "Ashen Causeway", GONE, "Pine Moss", unmatched("Pine Moss"), 30],
      ["ztorm-900015", "Pine Moss", "Ashen Causeway", GONE, gone, 7],
      ["ztorm-900016", "Emberfall", "Pine Moss", UNCLEAR, unmatched("Pine Moss"), 7],
      ["ztorm-900017", "Emberfall", UNCLEAR, "Emberfall", applied, 30],
    ] as const;
    const answers = (column: 1 | 2 | 3) =>
      new Map<string, Answer>(page.map((row) => [row[0], row[column]]));
    await read(answers(1), t0);
    await decide();
    let go = () => {};
    let saved = () => {};
    const waiting = new Promise<void>((resolve) => (go = resolve));
    const ready = new Promise<void>((resolve) => (saved = resolve));
    const newer = stalled(2, async () => {
      saved();
      await waiting;
    });
    let finished: Promise<unknown> = Promise.resolve();
    const older = stalled(1, async () => {
      finished = read(answers(3), later + 1000, newer.db);
      await ready;
    });
    await read(answers(2), later, older.db);
    go();
    await finished;
    await sweep(
      later + DAY / 2,
      env.DB,
      page.map(([productId]) => productId),
    );
    for (const [productId, , , , wanted, days] of page) {
      expect(await state(productId), productId).toEqual(wanted);
      expect(await dueAfter(later + 1000, productId), productId).toBe(days);
    }
  });

  it("a later rename, 404 and return each still win", async () => {
    await read("Ashen Causeway", t0);
    const { db } = stalled(1, () => read("Ashen Causeway", later + 1000));
    await read("Pine Moss", later, db);
    await read("Pine Moss", later + 31 * DAY);
    expect(await state()).toEqual(unmatched("Pine Moss"));
    await read(GONE, later + 62 * DAY);
    expect(await state()).toEqual(gone);
    await read("Ashen Causeway", later + 93 * DAY);
    expect(await state()).toEqual(linked("Ashen Causeway"));
  });
});

describe("every order of two overlapping 2Game redirect reads", () => {
  const expected = new Map<Answer, Awaited<ReturnType<typeof state>>>([
    ["Emberfall", undecided],
    ["Ashen Causeway", linked("Ashen Causeway")],
    ["Pine Moss", unmatched("Pine Moss")],
    [GONE, gone],
  ]);
  const orders = ["OONN", "ONON", "ONNO", "NOON", "NONO", "NNOO"];

  /** A read that stops before each of its writes until `step` lets it go on. */
  async function stepped(answer: Answer, at: number, failAt: number) {
    let batches = 0;
    let proceed = () => {};
    let stopped = () => {};
    const stop = () => new Promise<void>((resolve) => (stopped = resolve));
    let next = stop();
    const db = onWrites(async (statements) => {
      const go = new Promise<void>((resolve) => (proceed = resolve));
      stopped();
      await go;
      batches += 1;
      if (batches === failAt) throw new Error("D1 down");
      return env.DB.batch(statements);
    });
    let ended = false;
    const run = read(answer, at, db)
      .catch((error: Error) => expect(error.message).toBe("D1 down"))
      .finally(() => {
        ended = true;
        stopped();
      });
    await next;
    return async () => {
      if (ended) return;
      next = stop();
      proceed();
      await next;
      if (ended) await run;
    };
  }

  it.each([
    ["Emberfall", "Ashen Causeway", "no failure", null, 0],
    ["Ashen Causeway", "Pine Moss", "no failure", null, 0],
    ["Pine Moss", "Emberfall", "no failure", null, 0],
    ["Emberfall", "Ashen Causeway", "the newer not saving its slug", "N", 1],
    ["Emberfall", "Ashen Causeway", "the newer not linking", "N", 2],
    ["Emberfall", "Ashen Causeway", "the older not saving its slug", "O", 1],
    ["Emberfall", "Ashen Causeway", "the older not linking", "O", 2],
  ])(
    "ends as the newest saved read says, from %s and %s with %s",
    async (first, other, _, failing, failAt) => {
      const answers: Answer[] =
        first === "Emberfall" ? [first, other, GONE, UNCLEAR] : [first, other, GONE];
      for (const older of answers) {
        for (const newer of answers) {
          for (const order of orders) {
            await reset();
            await read(first, t0);
            if (first === "Emberfall") await decide();
            const step = {
              O: await stepped(older, later, failing === "O" ? failAt : 0),
              N: await stepped(newer, later + 1000, failing === "N" ? failAt : 0),
            };
            for (const which of order) await step[which as "O" | "N"]();
            const saved: { answer: Answer; at: number }[] = [];
            if (failing !== "N" || failAt !== 1) saved.push({ answer: newer, at: later + 1000 });
            if (failing !== "O" || failAt !== 1) saved.push({ answer: older, at: later });
            const [newest] = [...saved.map(({ answer }) => answer), first].filter(
              (answer) => answer !== UNCLEAR,
            );
            // The older read ended the review before the newer one brought its title back.
            const replaced =
              older === GONE
                ? order.startsWith("O") && !(failing === "O" && failAt === 1)
                : older === other && order.startsWith("OO") && failing !== "O";
            const wanted =
              newest === "Emberfall" && first === "Emberfall" && !replaced
                ? applied
                : expected.get(newest);
            const name = `${String(first)}, ${String(older)} then ${String(newer)}, ${order}`;
            if (failing === null) expect(await state(), name).toEqual(wanted);
            const { answer, at } = saved[0];
            const days = answer === GONE || answer === UNCLEAR ? 7 : 30;
            expect(await dueAfter(at), name).toBe(days);
            await sweep(later + DAY / 2);
            expect(await state(), `${name}, swept`).toEqual(wanted);
          }
        }
      }
    },
  );
});

describe("an interrupted read of a 2Game redirect", () => {
  it("that found a 404 changes nothing, so a returned product links to a game added since", async () => {
    await read("Jade Lighthouse", t0);
    const before = await state();
    expect(before).toEqual(unmatched("Jade Lighthouse"));
    await expect(read(GONE, later, failing("store_product_slug_gone"))).rejects.toThrow("D1 down");
    expect(await state()).toEqual(before);
    await importStoreGames(env.DB, "steam", [{ external_id: "9100005", name: "Jade Lighthouse" }]);
    await sweep(later + 500);
    expect(await state()).toEqual(linked("Jade Lighthouse"));
    await read("Jade Lighthouse", later + 1000);
    expect(await state()).toEqual(linked("Jade Lighthouse"));
  });

  it("that found a 404 keeps the slug and the link together until the retry drops both", async () => {
    await read("Ashen Causeway", t0);
    await expect(read(GONE, later, failing("store_product_slug_gone"))).rejects.toThrow("D1 down");
    expect(await state()).toEqual(linked("Ashen Causeway"));
    await read(GONE, later + 1000);
    expect(await state()).toEqual(gone);
  });

  it("that saved a new slug but not its link is finished by the retry or the next sweep", async () => {
    for (const finish of [() => read("Pine Moss", later + 1000), () => sweep(later + DAY)]) {
      await reset();
      await read("Ashen Causeway", t0);
      const link = failing("INSERT INTO reseller_link_judged");
      await expect(read("Pine Moss", later, link)).rejects.toThrow("D1 down");
      expect(await state()).toEqual({ ...unmatched("Pine Moss"), link: "Ashen Causeway" });
      await finish();
      expect(await state()).toEqual(unmatched("Pine Moss"));
    }
  });
});
