import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { titleSlug } from "../../src/catalog/model";
import { importStoreGames } from "../../src/catalog/repository";
import type { WorkerEnv } from "../../src/env";
import { linkResellerPage, readSlugRedirects, type SlugFetcher } from "../../src/prices/slugs";
import type { Offer, PriceSlugsMessage } from "../../src/prices/types";
import { twoGameAdapter } from "../../src/stores/twogame/adapter";
import { migrate } from "../helpers";

const DAY = 86_400_000;
const t0 = Date.parse("2026-12-03T12:00:00Z");
/** A redirect is read again after 30 days. */
const later = t0 + 31 * DAY;
const id = "ztorm-900001";
const queue = { send: async () => {}, sendBatch: async () => {} } as unknown as Queue;

const GONE = null;
type Answer = string | typeof GONE;

const answering =
  (answer: Answer): SlugFetcher =>
  async () =>
    answer === GONE
      ? new Response(null, { status: 404 })
      : new Response(null, {
          status: 308,
          headers: { Location: `/en-us/product/${titleSlug(answer)}-steam-key` },
        });

function read(answer: Answer, at: number, db: D1Database = env.DB, productIds = [id]) {
  const message: PriceSlugsMessage = { kind: "price.slugs", store: "2game", productIds };
  return readSlugRedirects(
    { ...env, DB: db },
    twoGameAdapter,
    message,
    answering(answer),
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

/** Runs `before` ahead of the nth batch, as if the read stalled there. */
function stalled(nth: number, before: () => Promise<unknown>) {
  let batches = 0;
  const db = {
    prepare: env.DB.prepare.bind(env.DB),
    batch: async (statements: D1PreparedStatement[]) => {
      batches += 1;
      if (batches === nth) await before();
      return env.DB.batch(statements);
    },
  } as D1Database;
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

async function state() {
  const [slug, link, review] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      "SELECT slug FROM store_product_slug WHERE store = '2game' AND product_id = ?1",
    ).bind(id),
    env.DB.prepare(
      "SELECT games.display_name AS name FROM game_external_ids JOIN games ON games.id = game_id WHERE provider = '2game' AND external_id = ?1",
    ).bind(id),
    env.DB.prepare(
      "SELECT title FROM catalog_map_review WHERE provider = '2game' AND external_id = ?1",
    ).bind(id),
  ]);
  return {
    slug: slug.results[0]?.slug ?? null,
    link: link.results[0]?.name ?? null,
    review: review.results[0]?.title ?? null,
  };
}

const linked = (title: string) => ({
  slug: `${titleSlug(title)}-steam-key`,
  link: title,
  review: null,
});
const unmatched = (title: string) => ({ ...linked(title), link: null });
const gone = { slug: null, link: null, review: null };

beforeAll(async () => {
  await migrate();
  await importStoreGames(env.DB, "steam", [
    { external_id: "9100001", name: "Ashen Causeway" },
    { external_id: "9100002", name: "Emberfall" },
    { external_id: "9100003", name: "Emberfall" },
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

beforeEach(reset);

describe("two overlapping reads of a 2Game redirect", () => {
  const cases = [
    ["removes no confirmed link", "Ashen Causeway", "Pine Moss"],
    ["erases no confirmed review", "Emberfall", "Pine Moss"],
    ["adds no link after a confirmed miss", "Pine Moss", "Ashen Causeway"],
    ["forgets no confirmed product by its 404", "Ashen Causeway", GONE],
  ] as const;

  it.each(cases)("the older, saved after the newer one: %s", async (_, title, late) => {
    await read(title, t0);
    const before = await state();
    expect(before.slug).toBe(`${titleSlug(title)}-steam-key`);
    const { db, reached } = stalled(1, () => read(title, later + 1000));
    await read(late, later, db);
    expect(reached()).toBe(true);
    expect(await state()).toEqual(before);
    await sweep(later + DAY);
    expect(await state()).toEqual(before);
  });

  it.each(cases.slice(0, 3))(
    "the older, saved before the newer one and linked after it: %s",
    async (_, title, late) => {
      await read(title, t0);
      const before = await state();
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

  it("the older brings back nothing that the newer found gone", async () => {
    await read("Ashen Causeway", t0);
    const { db, reached } = stalled(1, () => read(GONE, later + 1000));
    await read("Ashen Causeway", later, db);
    expect(reached()).toBe(true);
    expect(await state()).toEqual(gone);
    await sweep(later + DAY);
    expect(await state()).toEqual(gone);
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
  const all = [
    ["Ashen Causeway", "Pine Moss"],
    ["Emberfall", "Ashen Causeway"],
    ["Pine Moss", "Emberfall"],
  ] as const;
  const expected = {
    "Ashen Causeway": linked("Ashen Causeway"),
    Emberfall: { slug: "emberfall-steam-key", link: null, review: "emberfall" },
    "Pine Moss": unmatched("Pine Moss"),
  };
  const orders = ["OONN", "ONON", "ONNO", "NOON", "NONO", "NNOO"];

  /** A read that stops before each of its batches until `step` lets it go on. */
  async function stepped(answer: Answer, at: number, failAt: number) {
    let batches = 0;
    let proceed = () => {};
    let stopped = () => {};
    const stop = () => new Promise<void>((resolve) => (stopped = resolve));
    let next = stop();
    const db = {
      prepare: env.DB.prepare.bind(env.DB),
      batch: async (statements: D1PreparedStatement[]) => {
        const go = new Promise<void>((resolve) => (proceed = resolve));
        stopped();
        await go;
        batches += 1;
        if (batches === failAt) throw new Error("D1 down");
        return env.DB.batch(statements);
      },
    } as D1Database;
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
    ["without a failure", null, 0],
    ["when the newer read fails to save its slug", "N", 1],
    ["when the newer read fails to link", "N", 2],
    ["when the older read fails to save its slug", "O", 1],
    ["when the older read fails to link", "O", 2],
  ])("ends as the newest saved read says, %s", async (_, failing, failAt) => {
    for (const [first, other] of failing === null ? all : all.slice(0, 1)) {
      const answers = [first, other, GONE];
      for (const older of answers) {
        for (const newer of answers) {
          for (const order of orders) {
            await reset();
            await read(first, t0);
            const step = {
              O: await stepped(older, later, failing === "O" ? failAt : 0),
              N: await stepped(newer, later + 1000, failing === "N" ? failAt : 0),
            };
            for (const which of order) await step[which as "O" | "N"]();
            const newest = failing === "N" && failAt === 1 ? older : newer;
            const wanted = newest === GONE ? gone : expected[newest as keyof typeof expected];
            const name = `${first}, ${older} then ${newer}, ${order}`;
            if (failing === null) expect(await state(), name).toEqual(wanted);
            await sweep(later + DAY / 2);
            expect(await state(), `${name}, swept`).toEqual(wanted);
          }
        }
      }
    }
  });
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
