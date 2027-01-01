import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONFIDENCE_THRESHOLD,
  DECISIONS_PER_RUN,
  decisionInput,
  MAX_ATTEMPTS,
  readDecision,
  runMapDecisions,
  scheduleMapDecisions,
} from "../../src/catalog/mapdecide";
import { publishCatalogLinks } from "../../src/catalog/listing-links";
import {
  importIgdbGames,
  importStoreGames,
  resolveExternalGameId,
} from "../../src/catalog/repository";
import { linkResellerProducts } from "../../src/catalog/resellerlinks";
import { linkStoreProducts, storeProductsFromOffers } from "../../src/catalog/storelinks";
import type { WorkerEnv } from "../../src/env";
import type { Region } from "../../src/prices/types";
import { parseHits as parseAllYouPlay } from "../../src/stores/allyouplay/parse";
import { resolveCatalogMatches } from "../../src/stores/catalog-map";
import { parseHits } from "../../src/stores/fanatical/parse";
import { migrate } from "../helpers";
import { onWrites } from "./write-batches";

const PC = "PC (Microsoft Windows)";
const LONG_NAME = `Warden's ${"Ashen Shore ".repeat(7)}End`;
const t0 = Date.parse("2026-12-03T12:00:00Z");
const game = async (igdbId: string) => (await resolveExternalGameId(env.DB, "igdb", igdbId))!;
const candidates = [
  { id: "a", name: "Chaser", source: "igdb", released: "2003-03-01", platforms: [PC] },
  { id: "b", name: "Chaser", source: "igdb", released: null, platforms: [] },
];

function fakeAi(
  answer: (input: {
    state: string;
    questions: { game: { criteria: Record<string, string> } };
  }) => unknown,
) {
  const calls: unknown[] = [];
  const ai = {
    run: async (model: string, input: never) => {
      calls.push({ model, input });
      return answer(input);
    },
  } as unknown as Ai;
  return { ai, calls };
}

const withAi = (ai: Ai | undefined): WorkerEnv => ({ ...(env as unknown as WorkerEnv), AI: ai });

const review = (provider: string, externalId: string) =>
  env.DB.prepare(
    "SELECT decision, game_id, confidence, decided_by, attempts FROM catalog_map_review WHERE provider = ? AND external_id = ?",
  )
    .bind(provider, externalId)
    .first<{
      decision: string | null;
      game_id: string | null;
      confidence: number | null;
      decided_by: string | null;
      attempts: number;
    }>();

const link = (provider: string, externalId: string) =>
  env.DB.prepare("SELECT game_id FROM game_external_ids WHERE provider = ? AND external_id = ?")
    .bind(provider, externalId)
    .first<string>("game_id");

const igdb = (
  external_id: string,
  name: string,
  platforms: string[],
  first_release_date: number | null = null,
) => ({
  external_id,
  name,
  external_ids: [],
  metadata: { first_release_date, genres: [], platforms },
});

beforeAll(async () => {
  await migrate();
  await importIgdbGames(env.DB, [
    igdb("2001", "Twin", [PC], Date.parse("2015-05-01T00:00:00Z") / 1000),
    igdb("2002", "Twin", [PC, "Mac"]),
    igdb("2003", "Kao", [PC]),
    igdb("2004", "Kao", [PC]),
    igdb("2005", "Orchard", ["Mac"]),
    igdb("2006", "Orchard", []),
  ]);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM catalog_map_review"),
    env.DB.prepare(
      "DELETE FROM reseller_link_judged WHERE provider IN ('fortuna', 'macgamestore', 'fanatical')",
    ),
    env.DB.prepare(
      "DELETE FROM game_external_ids WHERE provider IN ('fortuna', 'macgamestore', 'fanatical')",
    ),
    env.DB.prepare("DELETE FROM reseller_link_confirmed"),
  ]);
});

describe("decision model answers", () => {
  it("labels each candidate with its name, release date and platforms, and offers none", () => {
    const input = decisionInput("fortuna", "pc", 'Chaser "Deluxe"', candidates, t0);
    expect(input.model).toBe("clef");
    expect(
      decisionInput("fortuna", "pc", "Chaser", candidates, t0, "@cf/cloudflare/clef-flash").model,
    ).toBe("clef-flash");
    expect(input.state).toContain("Today is 2026-12-03");
    expect(input.state).toContain("A PC (Windows) game store (fortuna)");
    expect(input.state).toContain('JSON string "Chaser \\"Deluxe\\""');
    expect(decisionInput("macgamestore", "mac", "Chaser", candidates, t0).state).toContain(
      "A Mac game store (macgamestore)",
    );
    expect(input.questions.game.criteria).toEqual({
      g1: `Chaser (first released 2003-03-01); platforms: ${PC}`,
      g2: "Chaser (release date unknown); platforms: unknown",
      none: "None of these, or the title alone cannot tell them apart",
    });
  });

  it("applies only a candidate at or above the threshold; anything else is left for review", () => {
    const answer = (choice: string, p: number) => ({
      answers: { game: { choice, probabilities: { [choice]: p } } },
    });
    expect(readDecision(answer("g1", CONFIDENCE_THRESHOLD), candidates, "m")).toEqual({
      decision: "applied",
      gameId: "a",
      confidence: CONFIDENCE_THRESHOLD,
      decidedBy: "m",
    });
    expect(readDecision({ result: answer("g2", 0.95) }, candidates, "m")).toMatchObject({
      decision: "applied",
      gameId: "b",
    });
    expect(readDecision(answer("g1", 0.89), candidates, "m")).toEqual({
      decision: "review",
      gameId: "a",
      confidence: 0.89,
      decidedBy: "m",
    });
    expect(readDecision(answer("none", 0.99), candidates, "m")).toEqual({
      decision: "review",
      gameId: null,
      confidence: 0.99,
      decidedBy: "m",
    });
    expect(readDecision(answer("g3", 0.99), candidates, "m")).toBeNull();
    expect(readDecision(answer("g01", 0.99), candidates, "m")).toBeNull();
    expect(readDecision(answer("g1", 1.5), candidates, "m")).toBeNull();
    expect(readDecision({ answers: {} }, candidates, "m")).toBeNull();
  });
});

describe("the decision job", () => {
  it("logs provider input units and failures only for attempted mapping calls", async () => {
    await linkResellerProducts(env.DB, "fortuna", [{ productId: "twin", title: "Twin" }], t0);
    const success = {
      result: {
        usage: { input_tokens: 31 },
        answers: { game: { choice: "g1", probabilities: { g1: 0.99 } } },
      },
    };
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("private upstream detail"))
      .mockResolvedValueOnce(success);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const measured = () =>
      log.mock.calls
        .map(([record]) => record)
        .filter((record) => record?.event === "workers_ai_call");
    const live = { ...withAi({ run } as unknown as Ai), KEY_ENV: "live" as const };
    try {
      await runMapDecisions({ ...live, AI: undefined }, t0 + 1);
      expect(measured()).toEqual([]);
      await runMapDecisions(live, t0 + 2);
      await runMapDecisions(live, t0 + 3);
      await runMapDecisions(live, t0 + 4);
      expect(run).toHaveBeenCalledTimes(2);
      for (const call of [1, 2]) {
        expect(run).toHaveBeenNthCalledWith(call, "@cf/cloudflare/clef", expect.anything(), {
          tags: ["game-data-api:live:catalog-mapping"],
        });
      }
      const event = {
        event: "workers_ai_call",
        tag: "game-data-api:live:catalog-mapping",
        model: "@cf/cloudflare/clef",
      };
      expect(measured()).toEqual([
        { ...event, outcome: "failed", inputTokens: null },
        { ...event, outcome: "succeeded", inputTokens: 31 },
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it("decides undecided rows, links confident picks, and keeps them through the next sweep", async () => {
    await linkResellerProducts(
      env.DB,
      "fortuna",
      [
        { productId: "twin", title: "Twin" },
        { productId: "kao", title: "Kao" },
      ],
      t0,
    );
    const { ai, calls } = fakeAi((input) => {
      const criteria = input.questions.game.criteria;
      const year = Object.entries(criteria).find(([, text]) => text.includes("2015"))?.[0];
      return year
        ? { answers: { game: { choice: year, probabilities: { [year]: 0.97 } } } }
        : { answers: { game: { choice: "g1", probabilities: { g1: 0.5 } } } };
    });

    expect(await runMapDecisions(withAi(ai), t0 + 1)).toEqual({
      result: "decided",
      decided: 2,
      applied: 1,
    });
    expect(calls).toHaveLength(2);
    expect(await review("fortuna", "twin")).toEqual({
      decision: "applied",
      game_id: await game("2001"),
      confidence: 0.97,
      decided_by: "@cf/cloudflare/clef",
      attempts: 0,
    });
    expect(await review("fortuna", "kao")).toMatchObject({ decision: "review", confidence: 0.5 });
    expect(await link("fortuna", "twin")).toBe(await game("2001"));
    expect(await link("fortuna", "kao")).toBeNull();

    expect(await runMapDecisions(withAi(ai), t0 + 2)).toEqual({
      result: "nothing_due",
      decided: 0,
      applied: 0,
    });
    await linkResellerProducts(
      env.DB,
      "fortuna",
      [
        { productId: "twin", title: "Twin" },
        { productId: "kao", title: "Kao" },
      ],
      t0 + 3,
    );
    expect(await link("fortuna", "twin")).toBe(await game("2001"));
    expect(await review("fortuna", "twin")).toMatchObject({ decision: "applied" });
  });

  it("drops a decision when the product's title or candidates change, and the link with it", async () => {
    await linkResellerProducts(env.DB, "fortuna", [{ productId: "twin", title: "Twin" }], t0);
    const { ai } = fakeAi(() => ({
      answers: { game: { choice: "g1", probabilities: { g1: 0.99 } } },
    }));
    await runMapDecisions(withAi(ai), t0 + 1);
    expect(await link("fortuna", "twin")).not.toBeNull();

    await linkResellerProducts(env.DB, "fortuna", [{ productId: "twin", title: "Kao" }], t0 + 2);
    expect(await review("fortuna", "twin")).toEqual({
      decision: null,
      game_id: null,
      confidence: null,
      decided_by: null,
      attempts: 0,
    });
    expect(await link("fortuna", "twin")).toBeNull();
  });

  it("never writes a decision for a row that changed while the model was asked", async () => {
    await linkResellerProducts(env.DB, "fortuna", [{ productId: "twin", title: "Twin" }], t0);
    const run = runMapDecisions(
      withAi({
        run: async () => {
          await env.DB.prepare("UPDATE catalog_map_review SET title = 'Twin 2'").run();
          return { answers: { game: { choice: "g1", probabilities: { g1: 0.99 } } } };
        },
      } as unknown as Ai),
      t0 + 1,
    );
    await run;
    expect(await review("fortuna", "twin")).toMatchObject({ decision: null });
    expect(await link("fortuna", "twin")).toBeNull();
  });

  it("keeps a cleared review and link cleared when a delayed reseller observation arrives", async () => {
    const ambiguous = { productId: "twin", title: "Twin" };
    await linkResellerProducts(env.DB, "fortuna", [ambiguous], t0);
    await linkResellerProducts(env.DB, "fortuna", [{ productId: "twin" }], t0 + 3);
    await linkResellerProducts(env.DB, "fortuna", [ambiguous], t0 + 1);
    expect(await review("fortuna", "twin")).toBeNull();
    expect(await link("fortuna", "twin")).toBeNull();
  });

  it("uses explicit non-game classifications to clear store reviews and fence older listings", async () => {
    const ambiguous = { productId: "orchard", title: "Orchard" };
    await linkStoreProducts(env.DB, "macgamestore", [ambiguous], t0);
    const dlc = storeProductsFromOffers([
      { productId: "orchard", status: "no_price", meta: { kind: "dlc", title: "Orchard" } },
    ]);
    await linkStoreProducts(env.DB, "macgamestore", dlc, t0 + 3);
    await linkStoreProducts(env.DB, "macgamestore", [ambiguous], t0 + 1);
    expect(await review("macgamestore", "orchard")).toBeNull();
    expect(await link("macgamestore", "orchard")).toBeNull();
  });

  it("keeps a model answer when a newer sweep only sees the same evidence", async () => {
    const ambiguous = { productId: "twin", title: "Twin" };
    await linkResellerProducts(env.DB, "fortuna", [ambiguous], t0);
    const ai = {
      run: async () => {
        await linkResellerProducts(env.DB, "fortuna", [ambiguous], t0 + 3);
        return { answers: { game: { choice: "g1", probabilities: { g1: 0.99 } } } };
      },
    } as unknown as Ai;

    expect(await runMapDecisions(withAi(ai), t0 + 1)).toMatchObject({ decided: 1, applied: 1 });
    expect(await review("fortuna", "twin")).toMatchObject({ decision: "applied" });
    expect(await link("fortuna", "twin")).not.toBeNull();
  });

  it("fences stale observations and model answers after a newer sweep changes the evidence", async () => {
    await linkResellerProducts(env.DB, "fortuna", [{ productId: "twin", title: "Twin" }], t0);
    const ai = {
      run: async () => {
        await linkResellerProducts(
          env.DB,
          "fortuna",
          [{ productId: "twin", title: "Kao" }],
          t0 + 3,
        );
        await linkResellerProducts(
          env.DB,
          "fortuna",
          [{ productId: "twin", title: "Twin" }],
          t0 + 2,
        );
        return { answers: { game: { choice: "g1", probabilities: { g1: 0.99 } } } };
      },
    } as unknown as Ai;

    expect(await runMapDecisions(withAi(ai), t0 + 1)).toMatchObject({ decided: 0, applied: 0 });
    expect(await review("fortuna", "twin")).toMatchObject({ decision: null });
    expect(
      await env.DB.prepare(
        "SELECT title FROM catalog_map_review WHERE provider = 'fortuna'",
      ).first<string>("title"),
    ).toBe("Kao");
    expect(await link("fortuna", "twin")).toBeNull();
  });

  it.each(["fortuna", "macgamestore"] as const)(
    "keeps a decision committed just before the %s sweep publishes",
    async (provider) => {
      const product = { productId: "orchard", title: "Orchard" };
      const write = (db: D1Database, at: number) =>
        provider === "fortuna"
          ? linkResellerProducts(db, provider, [product], at)
          : linkStoreProducts(db, provider, [product], at);
      await write(env.DB, t0);
      const { ai } = fakeAi(() => ({
        answers: { game: { choice: "g1", probabilities: { g1: 0.99 } } },
      }));
      const db = onWrites(async (statements) => {
        await runMapDecisions(withAi(ai), t0 + 1);
        return env.DB.batch(statements);
      });
      expect(await write(db, t0 + 2)).toMatchObject({ linked: 1, unlinked: 0 });
      const decided = await review(provider, "orchard");
      expect(decided).toMatchObject({ decision: "applied" });
      expect(await link(provider, "orchard")).toBe(decided?.game_id);
    },
  );

  it("does nothing without the AI binding, and a failing call ends the run without using up attempts", async () => {
    await linkResellerProducts(env.DB, "fortuna", [{ productId: "twin", title: "Twin" }], t0);
    expect(await runMapDecisions(withAi(undefined), t0)).toEqual({ result: "no_ai_binding" });
    const { ai } = fakeAi(() => {
      throw new Error("capacity");
    });
    expect(await runMapDecisions(withAi(ai), t0)).toEqual({
      result: "decided",
      decided: 0,
      applied: 0,
    });
    expect(await review("fortuna", "twin")).toMatchObject({ decision: null, attempts: 0 });
  });

  it("retries failed calls and unreadable answers up to MAX_ATTEMPTS, then leaves the row for review", async () => {
    await linkResellerProducts(env.DB, "fortuna", [{ productId: "twin", title: "Twin" }], t0);
    const { ai } = fakeAi(() => ({ unexpected: true }));
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
      await runMapDecisions(withAi(ai), t0);
      expect(await review("fortuna", "twin")).toMatchObject({ decision: null, attempts: attempt });
    }
    await runMapDecisions(withAi(ai), t0);
    expect(await review("fortuna", "twin")).toMatchObject({
      decision: "review",
      decided_by: "error:malformed",
      game_id: null,
    });
    expect(await link("fortuna", "twin")).toBeNull();
  });

  it("decides store-linked products for the store's own platform; the job keeps an existing link, the next sweep applies the decision", async () => {
    const offer = { productId: "orchard", title: "Orchard" };
    await linkStoreProducts(env.DB, "macgamestore", [offer], t0);
    expect(await review("macgamestore", "orchard")).toMatchObject({ decision: null });
    const { ai, calls } = fakeAi(() => ({
      answers: { game: { choice: "g1", probabilities: { g1: 0.95 } } },
    }));
    await env.DB.prepare(
      "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('macgamestore', 'orchard', ?)",
    )
      .bind(await game("2006"))
      .run();
    await runMapDecisions(withAi(ai), t0 + 1);
    expect(JSON.stringify(calls[0])).toContain("A Mac game store (macgamestore)");
    const orchards = [await game("2005"), await game("2006")].sort();
    expect(await review("macgamestore", "orchard")).toMatchObject({
      decision: "applied",
      game_id: orchards[0],
    });
    expect(await link("macgamestore", "orchard")).toBe(await game("2006"));
    await linkStoreProducts(env.DB, "macgamestore", [offer], t0 + 2);
    expect(await link("macgamestore", "orchard")).toBe(orchards[0]);
  });

  it("drops a decision when only the candidates change", async () => {
    await linkResellerProducts(env.DB, "fortuna", [{ productId: "twin", title: "Twin" }], t0);
    const { ai } = fakeAi(() => ({
      answers: { game: { choice: "g1", probabilities: { g1: 0.99 } } },
    }));
    await runMapDecisions(withAi(ai), t0 + 1);
    await env.DB.prepare("UPDATE catalog_map_review SET observed_at = ?1").bind(t0).run();
    const { results } = await env.DB.prepare("SELECT candidates FROM catalog_map_review").all<{
      candidates: string;
    }>();
    const third = [...(JSON.parse(results[0].candidates) as string[]), await game("2003")].sort();
    await publishCatalogLinks(
      env.DB,
      "fortuna",
      ["twin"],
      {
        mapped: new Map(),
        ambiguous: new Map([["twin", { title: "Twin", candidates: third }]]),
      },
      () => t0 + 2,
    );
    expect(await review("fortuna", "twin")).toEqual({
      decision: null,
      game_id: null,
      confidence: null,
      decided_by: null,
      attempts: 0,
    });
  });

  it("excludes known incompatible candidates from the model's choices", async () => {
    await linkResellerProducts(env.DB, "fortuna", [{ productId: "orchard", title: "Orchard" }], t0);
    const { ai } = fakeAi(({ questions }) => {
      expect(Object.keys(questions.game.criteria)).toEqual(["g1", "none"]);
      expect(questions.game.criteria.g1).toContain("platforms: unknown");
      return { answers: { game: { choice: "g1", probabilities: { g1: 0.97 } } } };
    });
    expect(await runMapDecisions(withAi(ai), t0 + 1)).toMatchObject({ decided: 1, applied: 1 });
    expect(await link("fortuna", "orchard")).toBe(await game("2006"));
  });

  it("leaves a row whose candidates left the catalog for review without asking", async () => {
    await linkResellerProducts(env.DB, "fortuna", [{ productId: "twin", title: "Twin" }], t0);
    await env.DB.prepare(
      "UPDATE catalog_map_review SET candidates = json_array('gone-1', 'gone-2')",
    ).run();
    const { ai, calls } = fakeAi(() => ({}));
    await runMapDecisions(withAi(ai), t0);
    expect(calls).toHaveLength(0);
    expect(await review("fortuna", "twin")).toMatchObject({
      decision: "review",
      decided_by: "error:stale_candidates",
    });
  });

  it("asks about at most DECISIONS_PER_RUN rows per run, oldest first", async () => {
    await linkResellerProducts(
      env.DB,
      "fortuna",
      Array.from({ length: DECISIONS_PER_RUN + 5 }, (_, i) => ({
        productId: `t${i}`,
        title: "Twin",
      })),
      t0,
    );
    const { ai, calls } = fakeAi(() => ({
      answers: { game: { choice: "none", probabilities: { none: 0.9 } } },
    }));
    await runMapDecisions(withAi(ai), t0);
    expect(calls).toHaveLength(DECISIONS_PER_RUN);
  });

  it("queues a run from the cron only while undecided rows exist and AI is bound", async () => {
    const sent: unknown[] = [];
    const queue = { send: async (body: unknown) => void sent.push(body) } as unknown as Queue;
    const cronEnv = (ai: Ai | undefined) => ({ ...withAi(ai), REFRESH_QUEUE: queue });
    const { ai } = fakeAi(() => ({}));
    await scheduleMapDecisions(cronEnv(ai));
    expect(sent).toEqual([]);
    await linkResellerProducts(env.DB, "fortuna", [{ productId: "twin", title: "Twin" }], t0);
    await scheduleMapDecisions(cronEnv(undefined));
    expect(sent).toEqual([]);
    await scheduleMapDecisions(cronEnv(ai));
    expect(sent).toEqual([{ kind: "catalog.map_decide" }]);
  });
});

/** Models that are sure of the game with the title in the question. Without one, the eager model takes the first game. */
const sure = (otherwise: "none" | "g1") =>
  withAi(
    fakeAi(({ state, questions }) => {
      const title = JSON.parse(/JSON string (".*?[^\\]")\./.exec(state)![1]) as string;
      const choice =
        Object.entries(questions.game.criteria).find(([, text]) =>
          text.startsWith(`${title} (`),
        )?.[0] ?? otherwise;
      return { answers: { game: { choice, probabilities: { [choice]: 0.99 } } } };
    }).ai,
  );

describe("PC evidence during classification", () => {
  const product = { productId: "harbor", title: "Lunar Harbor" };
  const consoleGame = igdb("2521", product.title, ["Dreamcast"]);
  const windows = igdb("2522", product.title, [PC]);
  const steam = { provider: "steam" as const, external_id: "925211" };
  const gog = { provider: "gog" as const, external_id: "925212" };
  const port = { ...consoleGame, external_ids: [steam] };
  const current = () => review("fortuna", product.productId);
  const linked = () => link("fortuna", product.productId);

  beforeEach(async () => {
    await importIgdbGames(env.DB, [port, windows]);
    await linkResellerProducts(env.DB, "fortuna", [product], t0);
    expect(await current()).toMatchObject({ decision: null, attempts: 0 });
  });

  async function pick(during?: () => Promise<void>, at = t0 + 1, platform = "Dreamcast") {
    const offered: string[] = [];
    const { ai } = fakeAi(async ({ questions }) => {
      const entries = Object.entries(questions.game.criteria);
      const [choice] = entries.find(([, label]) => label.includes(platform))!;
      await during?.();
      offered.push(...entries.map(([, label]) => label));
      return { answers: { game: { choice, probabilities: { [choice]: 0.99 } } } };
    });
    const result = await runMapDecisions(withAi(ai), at);
    expect(offered).toContainEqual(expect.stringContaining("Dreamcast"));
    expect(offered).toContainEqual(expect.stringContaining(PC));
    return result;
  }

  it("discards a late pick after full withdrawal and can decide again after restoration", async () => {
    const before = await current();
    const result = await pick(() => importIgdbGames(env.DB, [consoleGame]));
    expect(await link("steam", steam.external_id)).toBeNull();
    expect.soft(result).toMatchObject({ decided: 0, applied: 0 });
    expect.soft(await current()).toEqual(before);
    expect.soft(await linked()).toBeNull();

    await importIgdbGames(env.DB, [port]);
    expect(await pick(undefined, t0 + 2)).toMatchObject({ decided: 1, applied: 1 });
    expect(await linked()).toBe(await game(port.external_id));
  });

  it("accepts a late pick when one of two independent IDs remains", async () => {
    await importIgdbGames(env.DB, [{ ...port, external_ids: [steam, gog] }]);
    const result = await pick(() => importIgdbGames(env.DB, [{ ...port, external_ids: [gog] }]));
    const id = await game(port.external_id);
    expect(await link("steam", steam.external_id)).toBeNull();
    expect(await link("gog", gog.external_id)).toBe(id);
    expect(result).toMatchObject({ decided: 1, applied: 1 });
    expect(await current()).toMatchObject({ decision: "applied", game_id: id });
    expect(await linked()).toBe(id);
  });

  it("accepts a pick if the ID is restored before the write", async () => {
    const result = await pick(async () => {
      await importIgdbGames(env.DB, [consoleGame]);
      await importIgdbGames(env.DB, [port]);
    });
    expect(result).toMatchObject({ decided: 1, applied: 1 });
    expect(await linked()).toBe(await game(port.external_id));
  });

  it("rechecks the platform when the pick originally needed no store ID", async () => {
    const changed = { ...windows, metadata: consoleGame.metadata };
    const result = await pick(() => importIgdbGames(env.DB, [changed]), t0 + 1, PC);
    expect(result).toMatchObject({ decided: 0, applied: 0 });
    expect(await current()).toMatchObject({ decision: null });
    expect(await linked()).toBeNull();
  });

  it.each(["direct", "manual"])("preserves a newer %s mapping", async (source) => {
    const id = await game(windows.external_id);
    const result = await pick(async () => {
      await importIgdbGames(env.DB, [consoleGame]);
      if (source === "direct") {
        await linkResellerProducts(
          env.DB,
          "fortuna",
          [{ ...product, igdbId: windows.external_id }],
          t0 + 2,
        );
      } else {
        await env.DB.batch([
          env.DB.prepare(`UPDATE catalog_map_review SET decision = 'applied', game_id = ?, decided_by = 'manual',
            decided_at = ? WHERE provider = 'fortuna' AND external_id = 'harbor'`).bind(id, t0 + 2),
          env.DB.prepare(
            "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('fortuna', 'harbor', ?)",
          ).bind(id),
        ]);
      }
    });
    expect(result).toMatchObject({ decided: 0, applied: 0 });
    expect(await linked()).toBe(id);
    if (source === "direct") expect(await current()).toBeNull();
    else expect(await current()).toMatchObject({ decided_by: "manual", game_id: id });
  });

  it("retries a delayed failed call with only the Windows game after withdrawal", async () => {
    const failed = fakeAi(async () => {
      await importIgdbGames(env.DB, [consoleGame]);
      throw new Error("capacity");
    });
    await runMapDecisions(withAi(failed.ai), t0 + 1);
    expect(await link("steam", steam.external_id)).toBeNull();
    expect(await current()).toMatchObject({ decision: null, attempts: 0 });
    expect(await linked()).toBeNull();

    const retry = fakeAi(() => ({
      answers: { game: { choice: "g1", probabilities: { g1: 0.99 } } },
    }));
    expect(await runMapDecisions(withAi(retry.ai), t0 + 2)).toMatchObject({ applied: 1 });
    expect(JSON.stringify(retry.calls)).not.toContain("Dreamcast");
    expect(await linked()).toBe(await game(windows.external_id));
  });

  it.each([1, MAX_ATTEMPTS - 1])(
    "ignores a delayed malformed retry with attempts at %i",
    async (attempts) => {
      const { ai } = fakeAi(() => ({}));
      for (let i = 0; i < attempts; i++) await runMapDecisions(withAi(ai), t0 + i + 1);
      expect(await current()).toMatchObject({ attempts });
      const db = onWrites(async (statements) => {
        await importIgdbGames(env.DB, [consoleGame]);
        return env.DB.batch(statements);
      });
      const result = await runMapDecisions({ ...withAi(ai), DB: db }, t0 + attempts + 1);
      expect(result).toMatchObject({ decided: 0, applied: 0 });
      expect(await current()).toMatchObject({ decision: null, attempts });
      expect(await linked()).toBeNull();
      expect(await runMapDecisions(sure("g1"), t0 + attempts + 2)).toMatchObject({ applied: 1 });
      expect(await linked()).toBe(await game(windows.external_id));
    },
  );
});

describe("disputed PC decisions", () => {
  const product = { productId: "river", title: "Silver River Song" };
  const candidate = igdb("2511", "Silver: River Song", [PC]);
  const namesake = igdb("2512", "Silver River: Song", [PC]);
  const other = igdb("2513", "Other Game", [PC]);
  const claim = (row: typeof candidate) => ({
    ...row,
    external_ids: [{ provider: "steam" as const, external_id: "925111" }],
  });
  const sweep = (at: number) => linkResellerProducts(env.DB, "fortuna", [product], at);

  beforeEach(async () => {
    await importIgdbGames(env.DB, [candidate, namesake, other]);
  });

  it.each([false, true])(
    "holds a delayed pick when a claim arrives before commit (candidate owns ID: %s)",
    async (owns) => {
      const owner = owns ? candidate : other;
      const claimant = owns ? other : candidate;
      await importIgdbGames(env.DB, [claim(owner)]);
      expect(await link("steam", "925111")).toBe(await game(owner.external_id));
      await sweep(t0);
      await linkResellerProducts(env.DB, "fortuna", [{ productId: "twin", title: "Twin" }], t0);
      expect(await review("fortuna", "river")).toMatchObject({ decision: null });

      // Both answers are ready. Change only the catalog, without another listing sweep.
      const db = onWrites(async (statements) => {
        await importIgdbGames(env.DB, [claim(claimant)]);
        return env.DB.batch(statements);
      });
      const result = await runMapDecisions({ ...sure("g1"), DB: db }, t0 + 1);
      expect.soft(result).toMatchObject({ decided: 1, applied: 1 });
      expect.soft(await link("fortuna", "river")).toBeNull();
      expect.soft(await review("fortuna", "river")).toMatchObject({
        decision: "review",
        decided_by: "disputed_pc_id",
        game_id: null,
        confidence: null,
      });
      const twin = await link("fortuna", "twin");
      expect(twin).toBeTruthy();
      expect(await review("fortuna", "twin")).toMatchObject({ decision: "applied", game_id: twin });
      expect(await link("steam", "925111")).toBe(await game(owner.external_id));
      expect(await runMapDecisions(sure("g1"), t0 + 2)).toMatchObject({ result: "nothing_due" });

      await importIgdbGames(env.DB, [claimant]);
      await sweep(t0 + 3);
      expect(await review("fortuna", "river")).toMatchObject({ decision: null });
      expect(await runMapDecisions(sure("g1"), t0 + 4)).toMatchObject({ applied: 1 });
      expect(await link("fortuna", "river")).toBeTruthy();
    },
  );

  it("revokes an automatic pick but preserves a manual override on repeated rematches", async () => {
    await importIgdbGames(env.DB, [claim(candidate)]);
    await sweep(t0 - 2);
    expect(await runMapDecisions(sure("g1"), t0 - 1)).toMatchObject({ applied: 1 });
    expect(await link("fortuna", "river")).toBeTruthy();
    await importIgdbGames(env.DB, [claim(other)]);
    await sweep(t0);
    expect(await review("fortuna", "river")).toMatchObject({ decided_by: "disputed_pc_id" });
    expect(await link("fortuna", "river")).toBeNull();
    const id = await game(candidate.external_id);
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE catalog_map_review SET decision = 'applied', game_id = ?, decided_by = 'manual',
           decided_at = ? WHERE provider = 'fortuna' AND external_id = 'river'`,
      ).bind(id, t0 + 1),
      env.DB.prepare(
        "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('fortuna', 'river', ?)",
      ).bind(id),
    ]);
    const manual = await review("fortuna", "river");
    for (const at of [t0 + 2, t0 + 3]) {
      await sweep(at);
      expect.soft(await review("fortuna", "river")).toEqual(manual);
      expect.soft(await link("fortuna", "river")).toBe(id);
    }
    await importIgdbGames(env.DB, [igdb("2514", "Silver: River Song", [PC])]);
    await sweep(t0 + 4);
    expect(await review("fortuna", "river")).toMatchObject({ decided_by: "disputed_pc_id" });
    expect(await link("fortuna", "river")).toBeNull();
  });
});

describe.each(["fortuna", "fanatical"] as const)(
  "a pack that %s also calls by one game",
  (store) => {
    const sweep = (titles: string[], at: number) => {
      const rows = titles.map((title) => ({ productId: "pack", title }));
      return store === "fortuna"
        ? linkResellerProducts(env.DB, store, rows, at)
        : linkStoreProducts(env.DB, store, rows, at);
    };
    /** The link after each step of two rounds of matching and review. */
    const rounds = async (titles: string[], model: WorkerEnv) => {
      const links: (string | null)[] = [];
      for (const at of [t0, t0 + 2]) {
        await sweep(titles, at);
        links.push(await link(store, "pack"));
        await runMapDecisions(model, at + 1);
        links.push(await link(store, "pack"));
      }
      return links;
    };
    const PACK = "Cinder Vale + Briar Saga";
    const PC_PACK = "Briar Saga + Quillon";
    const DOUBLE_PACK = `${PACK} Double Pack`;
    const REMASTER = "Cinder Vale (Remastered)";

    beforeAll(() =>
      importIgdbGames(env.DB, [
        igdb("3001", "Cinder Vale", [PC], Date.parse("2009-05-01T00:00:00Z") / 1000),
        igdb("3002", "Briar Saga", [PC]),
        igdb("3003", "Quillon", [PC]),
        igdb("3004", "Cinder Vale Remastered", [PC]),
        igdb("3005", "Tern", ["Mac"]),
        igdb("3006", "Far Meadow: Lost Coast", [PC]),
        igdb("3007", "Far Meadow Gold Edition", [PC]),
        igdb("9001", PACK, ["PlayStation 4"]),
        igdb("9002", PC_PACK, [PC]),
        igdb("9003", "Quillon + Cinder Vale", [PC]),
      ]),
    );

    describe.each(["none", "g1"] as const)(
      "with a model that otherwise answers %s",
      (otherwise) => {
        it.each([
          [[PACK, "Cinder Vale"]],
          [["Cinder Vale", PACK]],
          [[PACK, "Cinder Vale", "Briar Saga"]],
          [["Cinder Vale", "Briar Saga", PACK]],
          [["Cinder Vale Remastered", "Cinder Vale", PACK]],
          [[`${PACK} Pack`, "Cinder Vale", "Cinder Vale Remastered"]],
          [["Cinder Vale (2009)", "Cinder Vale + Quillon"]],
          [["Cinder Vale Remastered", "Tern", "Cinder Vale + Tern"]],
          [[PACK, "Cinder Vale Remastered"]],
          [["Cinder Vale Remastered", PACK]],
          [["Cinder Vale Remastered", "Cinder Vale + Quillon"]],
          [["Briar Saga + Cinder Vale Pack", "Cinder Vale - Remastered"]],
          [[PACK, "Cinder Vale", "Quillon"]],
          [["Quillon", "Cinder Vale", PACK]],
          [[DOUBLE_PACK, REMASTER]],
          [[REMASTER, DOUBLE_PACK]],
          [[REMASTER, `${PACK} (Twin Pack)`]],
          [[REMASTER, `${PACK} Value Bundle`]],
          [["Cinder Vale Deluxe Edition", REMASTER]],
          [[REMASTER, "Cinder Vale Deluxe Edition"]],
          [["Quillon + Cinder Vale", "Cinder Vale", "Briar Saga"]],
        ])("never links %j to a game", async (titles) => {
          expect(await rounds(titles, sure(otherwise))).toEqual([null, null, null, null]);
        });

        it.each([
          "Cinder Vale + Quillon Value Bundle",
          "Cinder Vale & Briar Saga Double Pack",
          "Cinder Vale and Briar Saga",
          "Cinder Vale, Tern",
          "Cinder Vale / Briar Saga",
          "Cinder Vale - Briar Saga",
          "Cinder Vale + Moss Grove Bundle",
          "Cinder Vale + Moss Grove",
          "Cinder Vale (Remastered) + Moss Grove Bundle",
          "Cinder Vale + Soundtrack Bundle",
          "Cinder Vale Bundle",
          "Moss Grove",
        ])("does not take %s for the remaster that another title only resembles", async (other) => {
          for (const like of [REMASTER, "Cinder Vale - Remastered", "Cinder Vale Remastered (EU)"])
            for (const titles of [
              [like, other],
              [other, like],
            ])
              expect(await rounds(titles, sure(otherwise))).toEqual([null, null, null, null]);
        });

        it.each([
          [["Cinder Vale (2009)", "Cinder Vale + Moss Grove Bundle"]],
          [["Cinder Vale 豪華版", "Cinder Vale + Moss Grove Bundle"]],
          [["Cinder Vale (EU) Deluxe Edition", "Cinder Vale + Moss Grove Bundle"]],
          [["Kao (EU)", "Kao + Moss Grove Bundle"]],
        ])("does not link %j", async (titles) => {
          for (const rows of [titles, titles.toReversed()])
            expect(await rounds(rows, sure(otherwise))).toEqual([null, null, null, null]);
        });

        it.each([
          [["Cinder Vale Deluxe Edition", "Cinder Vale + Season Pass"]],
          [["Cinder Vale (Steam) Deluxe Edition", "Cinder Vale + Season Pass"]],
        ])("links %j to the game of the edition", async (titles) => {
          const original = await game("3001");
          expect(await rounds(titles, sure(otherwise))).toEqual(Array(4).fill(original));
        });

        it.each([
          ["Far Meadow - Lost Coast", "3006"],
          ["Far Meadow Gold Edition", "3007"],
        ])("links %s next to the same title with an add-on to %s", async (title, id) => {
          const own = await game(id);
          const titles = [`${title} Steam Key`, `${title} + Soundtrack`];
          expect(await rounds(titles, sure(otherwise))).toEqual(Array(4).fill(own));
        });

        it.each<[string[], string]>([
          [[PC_PACK, "Briar Saga"], "9002"],
          [["Briar Saga", PC_PACK], "9002"],
          [["Quillon + Cinder Vale", "Cinder Vale Remastered"], "9003"],
          [["Cinder Vale Remastered", "Quillon + Cinder Vale"], "9003"],
          [[REMASTER, "Quillon + Cinder Vale", "Quillon + Cinder Vale Double Pack"], "9003"],
        ])("links %j to the entry of the pack, %s", async (titles, id) => {
          const pack = await game(id);
          expect((await rounds(titles, sure(otherwise))).slice(1)).toEqual([pack, pack, pack]);
        });

        it.each([
          [["Cinder Vale Remastered"]],
          [["Cinder Vale Remastered", "Cinder Vale Remastered + Season Pass"]],
          [["Cinder Vale Remastered + Season Pass", "Cinder Vale Remastered"]],
          [["Cinder Vale Remastered", "Cinder Vale Remastered + Season Pass Bundle"]],
          [["Cinder Vale Remastered Steam Key", "Cinder Vale + Season Pass Bundle"]],
          [["Cinder Vale + Ashen Shore", "Cinder Vale Remastered"]],
          [[REMASTER, "Cinder Vale - Remastered", "Cinder Vale Remastered (EU)"]],
          [["Cinder Vale Remastered Deluxe Edition (EU)", REMASTER]],
        ])("links %j to the remaster before any review", async (titles) => {
          const remaster = await game("3004");
          expect(await rounds(titles, sure(otherwise))).toEqual([
            remaster,
            remaster,
            remaster,
            remaster,
          ]);
        });

        it.each(["Pack", "(EU)"])(
          "keeps the entry of the pack when its pages change places, %s",
          async (end) => {
            const titles = [PC_PACK, `${PC_PACK} ${end}`, "Briar Saga"];
            await rounds(titles, sure(otherwise));
            await sweep(titles.reverse(), t0 + 4);
            expect(await link(store, "pack")).toBe(await game("9002"));
          },
        );

        it.each([[["Kao + Season Pass", "Kao"]], [["Kao", "Kao + Season Pass"]]])(
          "still picks one of two games for the add-on listing %j",
          async (titles) => {
            const [before, ...after] = await rounds(titles, sure("g1"));
            expect(before).toBeNull();
            expect([await game("2003"), await game("2004")]).toContain(after[0]);
            expect(new Set(after).size).toBe(1);
          },
        );
      },
    );

    it.each([
      [["Cinder Vale", PACK], ["9001"]],
      [["Cinder Vale", "Cinder Vale + Quillon"], []],
      [[REMASTER, "Cinder Vale + Moss Grove Bundle"], []],
      [["Kao + Moss Grove Bundle", "Kao (EU)"], []],
      [
        ["Kao (EU)", "Kao EU"],
        ["2003", "2004"],
      ],
      [["Cinder Vale", "Cinder Vale Remastered", "Cinder Vale + Season Pass"], []],
    ])("lists %j for review with the games %j", async (titles, offered) => {
      await sweep(titles, t0);
      const { results } = await env.DB.prepare("SELECT candidates FROM catalog_map_review").all<{
        candidates: string;
      }>();
      const ids = await Promise.all(offered.map((id) => game(id)));
      expect(results.flatMap((row) => JSON.parse(row.candidates))).toEqual(ids.sort());
      expect(results).toHaveLength(ids.length > 0 ? 1 : 0);
    });

    /** The review row that the matcher wrote before it left out the games of a pack. */
    const olderRow = async (at: number, title = "Cinder Vale", ids = ["3001", "9001"]) =>
      publishCatalogLinks(
        env.DB,
        store,
        ["pack"],
        {
          mapped: new Map(),
          ambiguous: new Map([
            ["pack", { title, candidates: (await Promise.all(ids.map((id) => game(id)))).sort() }],
          ]),
        },
        () => at,
      );

    it.each([[[PACK, "Cinder Vale"]], [["Cinder Vale", PACK]]])(
      "takes back a game that review applied to %j",
      async (titles) => {
        await olderRow(t0);
        await runMapDecisions(sure("none"), t0 + 1);
        expect(await link(store, "pack")).toBe(await game("3001"));
        await sweep(titles, t0 + 2);
        expect(await link(store, "pack")).toBeNull();
        await runMapDecisions(sure("g1"), t0 + 3);
        await sweep(titles, t0 + 4);
        expect(await link(store, "pack")).toBeNull();
      },
    );

    it.each([
      [["Cinder Vale", PACK], "3001"],
      [[REMASTER, DOUBLE_PACK], "3004"],
      [[REMASTER, "Cinder Vale + Moss Grove Bundle"], "3004"],
    ])(
      "drops an answer about the older row of %j that comes after a new sweep",
      async (titles, id) => {
        await olderRow(t0, titles[0], [id, "9001"]);
        const late = fakeAi(async () => {
          await sweep(titles, t0 + 2);
          return { answers: { game: { choice: "g1", probabilities: { g1: 0.99 } } } };
        });
        expect(await runMapDecisions(withAi(late.ai), t0 + 1)).toMatchObject({ applied: 0 });
        expect(await link(store, "pack")).toBeNull();
      },
    );

    it.each([
      [[PACK, "Cinder Vale Remastered"]],
      [["Cinder Vale Remastered", PACK]],
      [[DOUBLE_PACK, REMASTER]],
      [[REMASTER, DOUBLE_PACK]],
      [["Cinder Vale + Moss Grove Bundle", REMASTER]],
      [[REMASTER, "Cinder Vale & Briar Saga Double Pack"]],
    ])("takes back the remaster that the matcher linked to %j", async (titles) => {
      const gameId = await game("3004");
      await publishCatalogLinks(
        env.DB,
        store,
        ["pack"],
        { mapped: new Map([["pack", { gameId, method: "title" }]]), ambiguous: new Map() },
        () => t0,
      );
      expect(await link(store, "pack")).toBe(gameId);
      await sweep(titles, t0 + 2);
      expect(await link(store, "pack")).toBeNull();
    });

    it("reviews a pack again after an answer that chose the remaster of one game", async () => {
      const titles = ["Cinder Vale Remastered", "Quillon + Cinder Vale"];
      await olderRow(t0, titles[0], ["3004", "9003"]);
      await runMapDecisions(sure("none"), t0 + 1);
      expect(await link(store, "pack")).toBe(await game("3004"));
      await sweep(titles, t0 + 2);
      expect(await link(store, "pack")).toBeNull();
      await runMapDecisions(sure("none"), t0 + 3);
      expect(await link(store, "pack")).toBe(await game("9003"));
    });
  },
);

describe.each(["fortuna", "gamesplanet", "fanatical"] as const)(
  "a product that %s calls by several games",
  (store) => {
    let id = "";
    let lastId = 0;
    const newProduct = () => (id = `9-${++lastId}`);
    type Row = { title: string; steamAppId?: string; slug?: string; parentSlug?: string };
    const sweep = (rows: (string | Row)[], at: number) => {
      const own = rows.map((row) => ({
        productId: id,
        ...(typeof row === "string" ? { title: row } : row),
      }));
      return store === "fanatical"
        ? linkStoreProducts(env.DB, store, own, at)
        : linkResellerProducts(env.DB, store, own, at);
    };
    const nameOf = (gameId: string) =>
      env.DB.prepare("SELECT display_name AS name FROM games WHERE id = ?")
        .bind(gameId)
        .first("name");
    /** The linked game, or the games that a review can choose from. */
    const result = async () => {
      const gameId = await link(store, id);
      if (gameId !== null) return nameOf(gameId);
      const offered = await env.DB.prepare(
        "SELECT candidates FROM catalog_map_review WHERE provider = ? AND external_id = ?",
      )
        .bind(store, id)
        .first<string>("candidates");
      const names = (JSON.parse(offered ?? "[]") as string[]).map(nameOf);
      return (await Promise.all(names)).sort();
    };
    const unsure = withAi(
      fakeAi(() => ({ answers: { game: { choice: "none", probabilities: { none: 0.99 } } } })).ai,
    );
    /** Every result in both orders of the rows, after matching, review and matching again. */
    const results = async (rows: (string | Row)[], model = unsure) => {
      const seen = new Set<string>();
      for (const own of [rows, rows.toReversed()]) {
        newProduct();
        for (const at of [t0, t0 + 2]) {
          await sweep(own, at);
          seen.add(JSON.stringify(await result()));
          await runMapDecisions(model, at + 1);
          seen.add(JSON.stringify(await result()));
        }
      }
      return [...seen].map((one) => JSON.parse(one));
    };

    beforeAll(async () => {
      // The slugs of these games fit their names. The slug of a game that only IGDB has does not.
      await importStoreGames(
        env.DB,
        "steam",
        [
          "Dune Fall",
          "Dune Fall Remastered",
          "Orrery",
          "Reed",
          "Reed+",
          "Orrery: Gold Edition",
          "Twice",
          "Twice",
          "Reed + Orrery",
        ].map((name, n) => ({
          external_id: String(520001 + n),
          name,
        })),
      );
      await importIgdbGames(env.DB, [
        igdb("4001", "Kestrel", [PC]),
        igdb("4002", "Orrery + Dune Fall", [PC]),
        igdb("4003", "Dated", [PC], Date.parse("2001-05-01T00:00:00Z") / 1000),
        igdb("4004", "Dated", [PC], Date.parse("2011-05-01T00:00:00Z") / 1000),
        igdb("4005", "Dune Fall: Harbor Edition", [PC]),
        igdb("4006", "Petrel", ["PlayStation 4"]),
        igdb("4007", "Marlin", ["PlayStation 4"]),
        igdb("4008", "Marlin", [PC]),
        igdb("4009", "Skerry", []),
        igdb("4010", "Dusk: Harbor Isle", [PC]),
        igdb("4011", "Otters + Robots", [PC]),
        igdb("4012", "Orrery + Reed+", [PC]),
        igdb("4013", "Otters + Robots + Kestrel", [PC]),
        igdb("4014", "Kestrel + Orrery Double Pack", [PC]),
        igdb("4015", "Kestrel: Harbor Edition", [PC]),
        igdb("4016", "Warden's Rest: Night Watch", [PC]),
        igdb("4017", "Don’t Blink", [PC]),
        igdb("4018", "Half-Light & Ember", [PC]),
        igdb("4019", "Cobalt!", [PC]),
        igdb("4020", "Kestrel Zero", [PC]),
        igdb("4021", "雪国", [PC]),
        igdb("4022", "Kestrel+", [PC]),
        igdb("4023", "Ashen - Vigil", [PC]),
        igdb("4024", "Salt & Ember™", [PC]),
        igdb("4025", "Marrow’s Edge", [PC]),
        igdb("4026", LONG_NAME, [PC]),
        igdb("4027", "3D Harbor", [PC]),
        igdb("4028", "Tom & Wren", [PC]),
        igdb("4029", "Écluse Nord", [PC]),
        igdb("4030", "Rue Écluse", [PC]),
        igdb("4031", "Côté", [PC]),
        igdb("4032", "Święto Lasu", [PC]),
        igdb("4033", "Iron Quay IV", [PC]),
        igdb("4034", "Stone VII", [PC]),
        igdb("4035", "Sand and Shoal", [PC]),
        igdb("4036", "Sand & Shoal", [PC]),
        igdb("4037", "Sand & Shoal Remastered", [PC]),
        igdb("4038", "Q&A", [PC]),
        igdb("4039", "Fern & Fell", [PC]),
        igdb("4040", "Fern & Fell+", [PC]),
        igdb("4041", "Dune Fall: Ultimate Edition", [PC]),
        igdb("4042", "!!!", [PC]),
        igdb("4043", "Copper Mile 3", [PC]),
        igdb("4044", "Tarn Kart", ["Wii"]),
      ]);
    });

    it.each([
      [["Dune Fall", "Orrery"]],
      [["Dune Fall", "Kestrel"]],
      [["Dune Fall", "Dune Fall Remastered"]],
      [["Dune Fall Deluxe Edition", "Dune Fall Remastered"]],
      [["Reed", "Reed+"]],
      [["Dune Fall", "Kestrel", "Orrery"]],
      [["Dune Fall Steam Key", "Kestrel (EU)"]],
      [["Dune Fall", "Orrery Deluxe Edition"]],
      [["Kestrel", "Dune Fall + Season Pass"]],
      [["Dune Fall", "Dune Fall Bundle"]],
      [["Kestrel", "Dune Fall + Orrery Double Pack"]],
      [["Orrery + Dune Fall", "Kestrel"]],
      [["Orrery + Dune Fall", "Dune Fall", "Kestrel"]],
      [["Kao", "Kestrel"]],
      [["Dated (2001)", "Dated (2011)"]],
    ])("gives %j no game and no review", async (titles) => {
      expect(await results(titles, sure("g1"))).toEqual([[]]);
    });

    it("lets the platform rule out the game of another title", async () => {
      expect(await results(["Dune Fall", "Petrel"])).toEqual(["Dune Fall"]);
      expect(await results(["Dune Fall", "Petrel Steam Key"])).toEqual(["Dune Fall"]);
      expect(await results(["Dune Fall Steam Key", "Petrel"], sure("g1"))).toEqual([[]]);
      expect(await results(["Dune Fall", "Skerry Steam Key"], sure("g1"))).toEqual([[]]);
    });

    it("does not let the platform choose a game that another title rules out", async () => {
      expect(await results(["Marlin"])).toEqual(["Marlin"]);
      expect(await results(["Marlin", "Kestrel Deluxe Edition"], sure("g1"))).toEqual([[]]);
    });

    it("still asks which game a name means when several games have it", async () => {
      expect(await results(["Kao", "Kao Steam Key"])).toEqual([["Kao", "Kao"]]);
      expect(await results(["Dated", "Dated (2011)"])).toEqual([["Dated"]]);
    });

    it("clears a review that an older version applied to titles of two games", async () => {
      newProduct();
      const gameId = await env.DB.prepare(
        "SELECT id FROM games WHERE display_name = 'Kestrel'",
      ).first<string>("id");
      const older = { title: "Kestrel", candidates: [gameId!] };
      await publishCatalogLinks(
        env.DB,
        store,
        [id],
        { mapped: new Map(), ambiguous: new Map([[id, older]]) },
        () => t0,
      );
      await runMapDecisions(sure("none"), t0 + 1);
      expect(await result()).toBe("Kestrel");
      for (const at of [t0 + 2, t0 + 4]) {
        await sweep(["Kestrel", "Dune Fall"], at);
        await runMapDecisions(sure("g1"), at + 1);
        expect(await result()).toEqual([]);
      }
      await sweep(["Kestrel"], t0 + 6);
      expect(await result()).toBe("Kestrel");
    });

    it.each<[string[], string]>([
      [["Reed+"], "Reed+"],
      [["Reed+", "Reed+ (PC)"], "Reed+"],
      [["Reed+ Deluxe Edition", "Reed+"], "Reed+"],
      [["Orrery", "Orrery Deluxe Edition"], "Orrery"],
      [["Orrery", "ORRERY"], "Orrery"],
      [["Dune Fall Remastered", "Dune Fall + Season Pass Bundle"], "Dune Fall Remastered"],
      [["Skerry", "Skerry (2015)"], "Skerry"],
      [["Dune Fall", "Moss Grove + Harbor Isle"], "Dune Fall"],
    ])("links %j to %s", async (titles, name) => {
      expect(await results(titles)).toEqual([name]);
    });

    it.each([
      [["Orrery + Dune Fall", "Dune Fall"]],
      [["Orrery + Reed+", "Reed+"]],
      [["Orrery + Reed+", "Orrery", "Reed+"]],
      [["Otters + Robots + Kestrel", "Otters + Robots"]],
      [["Otters + Robots + Kestrel", "Otters + Robots", "Kestrel"]],
      [["Kestrel + Orrery Double Pack", "Orrery"]],
    ])("links %j to the entry of the pack in the end", async (titles) => {
      const seen = await results(titles, sure("none"));
      expect(seen).toContain(titles[0]);
      expect(new Set(seen.flat())).toEqual(new Set([titles[0]]));
    });

    it("does not link a game next to its edition with an entry of its own", async () => {
      expect(await results(["Orrery (EU)", "Orrery: Gold Edition (EU)"])).toEqual([[]]);
      expect(await results(["Orrery Deluxe Edition (EU)", "Orrery: Gold Edition (EU)"])).toEqual([
        [],
      ]);
    });

    it("takes the link back when a second title names another game", async () => {
      newProduct();
      await sweep(["Orrery"], t0);
      expect(await result()).toBe("Orrery");
      await sweep(["Dune Fall", "Orrery"], t0 + 2);
      expect(await result()).toEqual([]);
    });

    it("drops the choice of a review when a second title names another game", async () => {
      newProduct();
      await sweep(["Kao"], t0);
      await runMapDecisions(sure("g1"), t0 + 1);
      expect(await result()).toBe("Kao");
      await sweep(["Kao", "Orrery"], t0 + 2);
      expect(await result()).toEqual([]);
    });

    it("asks about several games of one name with the title that the store lists first", async () => {
      newProduct();
      await sweep(["Kao Steam Key", "Kao"], t0);
      const { title } = (await env.DB.prepare(
        "SELECT title FROM catalog_map_review WHERE provider = ? AND external_id = ?",
      )
        .bind(store, id)
        .first<{ title: string }>())!;
      expect(title).toBe("Kao Steam Key");
    });

    if (store !== "fanatical") {
      it.each([
        [["Reed+", "Kestrel 完全版"], ["Reed+"]],
        [["Orrery + Reed+", "Orrery 完全版", "Zephyr Lane"], ["Orrery + Reed+"]],
        [["Reed Orrery 完全版", "Reed 完全版", "Orrery Steam Key"], ["Reed + Orrery"]],
        [["Reed Orrery 完全版", "Orrery Steam Key"], []],
      ])(
        "does not link %j, where only a slug names a game, before a review",
        async (titles, offered) => {
          expect(await results(titles)).toEqual([offered]);
        },
      );
    }

    if (store === "fanatical") {
      it.each([
        ["Kestrel", "dune-fall"],
        ["Kestrel", "twice"],
        ["Kestrel Deluxe Edition", "dune-fall"],
        ["Kestrel (2015)", "dune-fall"],
        ["Kestrel + Season Pass", "dune-fall"],
        ["Kao", "dune-fall"],
        ["Dune Fall", "orrery"],
        ["Dune Fall", "dune-fall-remastered"],
        ["Dune Fall (EU)", "dune-fall-remastered"],
        ["Dune Fall Remastered", "reed"],
        ["Reed+", "reed"],
        ["DF: Mega Upgrade", "twice"],
        ["Orrery + Dune Fall", "reed"],
      ])(
        "gives %s with the unrelated parent %s no game and no review",
        async (title, parentSlug) => {
          expect(await results([{ title, parentSlug }], sure("g1"))).toEqual([[]]);
          expect(await results([{ title, parentSlug }, { title }], sure("g1"))).toEqual([[]]);
        },
      );

      it.each([
        ["Dune Fall Remastered", "dune-fall", "Dune Fall Remastered"],
        ["Dune Fall (Remastered)", "dune-fall", "Dune Fall Remastered"],
        ["Dune Fall Remastered Deluxe Edition", "dune-fall", "Dune Fall Remastered"],
        ["Dune Fall: Harbor Edition", "dune-fall", "Dune Fall: Harbor Edition"],
        ["Dune Fall - Harbor Edition (EU)", "dune-fall", "Dune Fall: Harbor Edition"],
        ["Orrery + Dune Fall", "dune-fall", "Orrery + Dune Fall"],
        ["Dune Fall Deluxe Edition", "dune-fall", "Dune Fall"],
        ["Dune Fall Deluxe Edition", "dune-fall-remastered", "Dune Fall Remastered"],
        ["DF: Mega Upgrade", "dune-fall", "Dune Fall"],
        ["Dune Fall + Season Pass", "dune-fall-remastered", "Dune Fall Remastered"],
      ])("links %s with the parent %s to %s", async (title, parentSlug, name) => {
        expect(await results([{ title, parentSlug }])).toEqual([name]);
        expect(await results([{ title, parentSlug }, { title }])).toEqual([name]);
      });

      // Only IGDB has these parents, so their slugs are not in game_slugs.
      it.each([
        ["Dune Fall (EU)", "kestrel"],
        ["Dune Fall 豪華版", "kestrel"],
        ["Dune Fall", "kestrel"],
        ["Dune Fall Deluxe Edition", "kestrel"],
        ["Dune Fall + Season Pass", "kestrel"],
        ["Kestrel (EU)", "kestrel-harbor-edition"],
        ["Kestrel Zero", "kestrel"],
        ["Kestrel+ (EU)", "kestrel"],
        ["Dune Fall (EU)", "kao"],
        ["Dune Fall (EU)", "dusk-harbor-isle"],
        ["Dune Fall (EU)", "otters-robots"],
        ["Dune Fall (EU)", "wardens-rest-night-watch"],
        ["Dune Fall (EU)", "warden-s-rest-night-watch"],
        ["Dune Fall (EU)", "dont-blink"],
        ["Dune Fall (EU)", "half-light-ember"],
        ["Dune Fall (EU)", "cobalt"],
        ["Dune Fall (EU)", "ashen-vigil"],
        ["Dune Fall (EU)", "salt-ember"],
        ["Dune Fall (EU)", "marrow-s-edge"],
        ["Dune Fall (EU)", "3-d-harbor"],
        ["Dune Fall (EU)", LONG_NAME.replaceAll("'", "").replaceAll(" ", "-").toLowerCase()],
        ["KS: Mega Upgrade", "kestrel"],
        ["雪国", "kestrel"],
        ["Kao", "kestrel"],
        ["Kao (EU)", "kestrel"],
        ["Dated Deluxe Edition", "kestrel"],
      ])(
        "gives %s with the unrelated parent %s, found by name, no game and no review",
        async (title, parentSlug) => {
          expect(await results([{ title, parentSlug }], sure("g1"))).toEqual([[]]);
          expect(await results([{ title, parentSlug }, { title }], sure("g1"))).toEqual([[]]);
        },
      );

      it.each([
        ["Kestrel: Harbor Edition (EU)", "kestrel", "Kestrel: Harbor Edition"],
        ["Kestrel - Harbor Edition", "kestrel", "Kestrel: Harbor Edition"],
        ["Kestrel (EU)", "kestrel", "Kestrel"],
        ["Kestrel Deluxe Edition", "kestrel", "Kestrel"],
        ["Kestrel + Orrery Double Pack", "kestrel", "Kestrel + Orrery Double Pack"],
        [
          "Warden's Rest: Night Watch (EU)",
          "wardens-rest-night-watch",
          "Warden's Rest: Night Watch",
        ],
        ["Don't Blink Deluxe Edition", "dont-blink", "Don’t Blink"],
        ["Otters + Robots (EU)", "otters-robots", "Otters + Robots"],
      ])("links %s with the parent %s, found by name, to %s", async (title, parentSlug, name) => {
        expect(await results([{ title, parentSlug }])).toEqual([name]);
      });

      // The first pages have their slug in game_slugs. The others are only found by name.
      it.each([
        ["Dune Fall (EU)", "orrery"],
        ["Dune Fall 豪華版", "orrery"],
        ["Dune Fall Steam Key", "orrery"],
        ["Dune Fall Deluxe Edition", "orrery"],
        ["Dune Fall (EU)", "twice"],
        ["Dune Fall (EU)", "dune-fall-remastered"],
        ["Dune Fall Deluxe Edition", "dune-fall-remastered"],
        ["Dune Fall Remastered (EU)", "reed"],
        ["Kestrel (EU)", "dune-fall"],
        ["Kao", "dune-fall"],
        ["Kao (EU)", "dune-fall"],
        ["Dune Fall (EU)", "kestrel"],
        ["Dune Fall 豪華版", "kestrel"],
        ["Dune Fall Deluxe Edition", "kestrel"],
        ["Dune Fall (EU)", "kao"],
        ["Dune Fall (EU)", "3-d-harbor"],
        ["Dune Fall (EU)", "dont-blink"],
        ["Dune Fall (EU)", "wardens-rest-night-watch"],
        ["Kestrel (EU)", "kestrel-harbor-edition"],
        ["Kestrel Zero (EU)", "kestrel"],
        ["Orrery + Dune Fall (EU)", "kestrel"],
        ["Kao", "kestrel"],
        ["Dated Deluxe Edition", "kestrel"],
        ["Dune Fall (EU)", "dune-fall-ultimate-edition"],
        ["Dune Fall (EU)", "dune-fall-ultimate-edition-steam-key"],
      ])("gives %s on the unrelated page %s no game and no review", async (title, slug) => {
        expect(await results([{ title, slug }], sure("g1"))).toEqual([[]]);
        expect(await results([{ title, slug }, { title }], sure("g1"))).toEqual([[]]);
      });

      it.each([
        ["Dune Fall (EU)", "dune-fall", "Dune Fall"],
        ["Dune Fall Deluxe Edition", "dune-fall", "Dune Fall"],
        ["Dune Fall Remastered (EU)", "dune-fall", "Dune Fall Remastered"],
        ["Dune Fall: Harbor Edition (EU)", "dune-fall", "Dune Fall: Harbor Edition"],
        ["Orrery + Dune Fall (EU)", "dune-fall", "Orrery + Dune Fall"],
        ["Kestrel (EU)", "kestrel", "Kestrel"],
        ["Kestrel: Harbor Edition (EU)", "kestrel", "Kestrel: Harbor Edition"],
        ["Kestrel: Harbor Edition (EU)", "kestrel-harbor-edition", "Kestrel: Harbor Edition"],
        ["Kestrel + Orrery Double Pack (EU)", "kestrel", "Kestrel + Orrery Double Pack"],
        ["3D Harbor (EU)", "3-d-harbor", "3D Harbor"],
        ["Otters + Robots (EU)", "otters-robots", "Otters + Robots"],
        ["Reed+ Deluxe Edition", "reed-deluxe-edition", "Reed+"],
        ["Reed+ (EU)", "reed-pc", "Reed+"],
        ["Kestrel+ Deluxe Edition", "kestrel-deluxe-edition", "Kestrel+"],
      ])("links %s on the page %s to %s", async (title, slug, name) => {
        expect(await results([{ title, slug }])).toEqual([name]);
        expect(await results([{ title, slug }, { title }])).toEqual([name]);
      });

      it.each([
        ["Dune Fall", "dune-fall", "orrery"],
        ["Dune Fall", "dune-fall", "kestrel"],
        ["Dune Fall", "dune-fall", "dune-fall-remastered"],
        ["Kestrel", "kestrel", "orrery"],
        ["Kestrel", "kestrel", "kestrel-harbor-edition"],
      ])("keeps the exact title %s of the game %s on the page %s", async (title, own, slug) => {
        const row = { title, slug };
        expect(await results([row])).toEqual([title]);
        expect(await results([{ ...row, parentSlug: own }])).toEqual([title]);
        expect(await results([{ ...row, parentSlug: "reed" }], sure("g1"))).toEqual([[]]);
      });

      // Each slug is one that a store can give the name. The names are only in IGDB.
      it.each([
        ["Tom & Wren", "tom-and-wren"],
        ["Tom & Wren", "tom-wren"],
        ["Q&A", "q-and-a"],
        ["Écluse Nord", "ecluse-nord"],
        ["Rue Écluse", "rue-ecluse"],
        ["Côté", "cote"],
        ["Święto Lasu", "swieto-lasu"],
        ["Iron Quay IV", "iron-quay-4"],
        ["Stone VII", "stone-7"],
        ["Kestrel", "kestrel-eu"],
        ["Kestrel", "kestrel-steam-key"],
        ["Kestrel", "kestrel-deluxe-edition"],
        ["Orrery", "orrery-eu"],
      ])("finds %s by the slug %s", async (name, slug) => {
        const other = { title: "Dune Fall (EU)" };
        expect(await results([{ ...other, slug }], sure("g1"))).toEqual([[]]);
        expect(await results([{ ...other, parentSlug: slug }], sure("g1"))).toEqual([[]]);
        const own = { title: `${name} (EU)` };
        expect(await results([{ ...own, slug }])).toEqual([name]);
        expect(await results([{ ...own, parentSlug: slug }])).toEqual([name]);
      });

      it.each([
        ["Dune Fall", "dune-fall"],
        ["Tom & Wren", "tom-and-wren"],
        ["Tom & Wren", "tom-wren"],
        ["Écluse Nord", "ecluse-nord"],
        ["Don’t Blink", "dont-blink"],
        ["3D Harbor", "3-d-harbor"],
        ["Iron Quay IV", "iron-quay-iv"],
        ["Copper Mile 3", "copper-mile-3"],
        ["Reed+", "reed"],
        ["Fern & Fell+", "fern-and-fell"],
        ["Dune Fall: Ultimate Edition", "dune-fall-ultimate-edition"],
        ["Marlin", "marlin"],
      ])("takes %s on its own page %s before an unrelated parent", async (title, slug) => {
        const parentSlug = "kestrel";
        expect(await results([{ title, slug, parentSlug }])).toEqual([title]);
        expect(await results([{ title: `${title} (EU)`, slug, parentSlug }])).toEqual([title]);
      });

      // A slug that repeats the tag, the edition or the other number of a title proves no more than the title.
      it.each([
        ["Dune Fall", "dune-fall-eu"],
        ["Dune Fall", "dune-fall-steam-key"],
        ["Dune Fall", "dune-fall-deluxe-edition"],
        ["Dune Fall", "dune-fall-deluxe-edition-eu"],
        ["Dune Fall: Ultimate Edition", "dune-fall-ultimate-edition-steam-key"],
        ["Tom & Wren", "tom-and-wren-eu"],
        ["Reed+", "reed-deluxe-edition"],
        ["Marlin", "marlin-eu"],
        ["Iron Quay IV", "iron-quay-4"],
        ["Iron Quay IV", "iron-quay-iv-eu"],
        ["Stone VII", "stone-7-eu"],
        ["Copper Mile 3", "copper-mile-iii"],
      ])("does not take %s on the page %s before an unrelated parent", async (name, slug) => {
        const other = name.replace("IV", "4").replace("VII", "7").replace("3", "III");
        for (const title of [name, `${name} (EU)`, `${name} Steam Key`, `${other} (EU)`]) {
          for (const parentSlug of ["orrery", "kestrel"])
            expect(await results([{ title, slug, parentSlug }], sure("g1"))).toEqual([[]]);
          expect(await results([{ title, slug }])).toEqual([name]);
          expect(await results([{ title, slug, parentSlug: "opaque-parent" }])).toEqual([name]);
        }
      });

      it.each([
        ["Iron Quay 4", "iron-quay-iv", "Iron Quay IV"],
        ["Copper Mile III (EU)", "copper-mile-3", "Copper Mile 3"],
      ])("takes %s on the page %s that has the number of the game", async (title, slug, name) => {
        expect(await results([{ title, slug, parentSlug: "kestrel" }])).toEqual([name]);
      });

      it.each([
        ["Kao", "kao", ["Kao", "Kao"]],
        ["Tarn Kart", "tarn-kart", ["Tarn Kart"]],
      ])(
        "does not ask about %s next to an unrelated parent, also on %s",
        async (name, slug, asked) => {
          for (const title of [name, `${name} (EU)`]) {
            for (const page of [slug, `${slug}-eu`, "opaque"]) {
              const row = { title, slug: page };
              for (const parentSlug of ["orrery", "kestrel"]) {
                expect(await results([{ ...row, parentSlug }], sure("g1"))).toEqual([[]]);
                expect(await results([{ ...row, parentSlug }, row], sure("g1"))).toEqual([[]]);
              }
              expect(await results([row])).toEqual([asked]);
              expect(await results([{ ...row, parentSlug: slug }])).toEqual([asked]);
            }
          }
        },
      );

      it("fits a page to any of the games that its slug can name", async () => {
        const slug = "sand-and-shoal";
        for (const name of ["Sand and Shoal", "Sand & Shoal", "Sand & Shoal Remastered"])
          expect(await results([{ title: `${name} (EU)`, slug }])).toEqual([name]);
        expect(await results([{ title: "Dune Fall (EU)", slug }], sure("g1"))).toEqual([[]]);
      });

      it("reads a slug whole before it drops a tag or an edition", async () => {
        const row = { title: "Orrery: Gold Edition (EU)", slug: "orrery-eu" };
        const add = "INSERT INTO game_slugs (slug, game_id) VALUES ('orrery-eu', ?)";
        await env.DB.prepare(add)
          .bind(await game("4010"))
          .run();
        expect(await results([row], sure("g1"))).toEqual([[]]);
        await env.DB.prepare("DELETE FROM game_slugs WHERE slug = 'orrery-eu'").run();
        expect(await results([row])).toEqual(["Orrery: Gold Edition"]);
      });

      it("finds a listed slug behind a tag", async () => {
        const row = { title: "Dune Fall (EU)", slug: "zephyr-lane-eu" };
        expect(await results([row])).toEqual(["Dune Fall"]);
        const add = "INSERT INTO game_slugs (slug, game_id) VALUES ('zephyr-lane', ?)";
        await env.DB.prepare(add)
          .bind(await game("4010"))
          .run();
        expect(await results([row], sure("g1"))).toEqual([[]]);
        await env.DB.prepare("DELETE FROM game_slugs WHERE slug = 'zephyr-lane'").run();
      });

      it("does not take a page for one of a game if neither has a letter in its slug", async () => {
        const row = { title: "雪国", slug: "東方", parentSlug: "kestrel" };
        expect(await results([row], sure("g1"))).toEqual([[]]);
      });

      it("compares the page with the title and with the parent", async () => {
        const slug = "kestrel";
        const parentSlug = "dune-fall";
        for (const title of ["Dune Fall (EU)", "Dune Fall Remastered", "DF: Mega Upgrade"])
          expect(await results([{ title, slug, parentSlug }], sure("g1"))).toEqual([[]]);
        const row = { title: "DF: Mega Upgrade", parentSlug };
        expect(await results([{ ...row, slug: "opaque" }])).toEqual(["Dune Fall"]);
        expect(await results([{ ...row, slug: parentSlug }])).toEqual(["Dune Fall"]);
      });

      it.each(["slug", "parentSlug"] as const)(
        "asks which game of one name is meant if the %s has that name too",
        async (source) => {
          for (const slug of ["kao", "opaque", undefined])
            expect(await results([{ title: "Kao (EU)", [source]: slug }])).toEqual([
              ["Kao", "Kao"],
            ]);
        },
      );

      it.each(["opaque-parent", "kest", "kestrel-two", "dune", "warden", "雪国"])(
        "ignores the page and the parent %s that no game has",
        async (slug) => {
          for (const source of ["slug", "parentSlug"])
            expect(await results([{ title: "Dune Fall (EU)", [source]: slug }])).toEqual([
              "Dune Fall",
            ]);
        },
      );

      it("reads every page of a list that needs more than one query", async () => {
        const word = (n: number) => String.fromCharCode(97 + (n % 26), 97 + Math.floor(n / 26));
        const many = Array.from({ length: 390 }, (_, n) => ({
          productId: `many-${n}`,
          title: `Zephyr ${word(n)} (EU)`,
          slug: `${word(n)}zephyrs-${word(n)}lane`,
        }));
        newProduct();
        const row = { productId: id, title: "Dune Fall (EU)", slug: "kestrel" };
        await linkStoreProducts(env.DB, store, [...many, row], t0);
        expect(await result()).toEqual([]);
      });

      it("judges a page the same whatever other products it is matched with", async () => {
        const row = { title: "Dune Fall (EU)", slug: "kestrel" };
        const others = [
          { productId: "other-1", title: "Kestrel", slug: "kestrel" },
          { productId: "other-2", title: "Kestrel (EU)", parentSlug: "kestrel" },
        ];
        for (const batch of [[], others]) {
          newProduct();
          await linkStoreProducts(env.DB, store, [{ productId: id, ...row }, ...batch], t0);
          expect(await result()).toEqual([]);
        }
      });

      it("compares the page of a product from another store with its title", async () => {
        const linked = async (name: string, seName: string) => {
          const hit = { id: String(++lastId), name, seName };
          const prices = { USD: { price: 10, oldPrice: 20, currencyCode: "USD" } };
          const { offers } = parseAllYouPlay([{ ...hit, prices }], { currency: "USD" } as Region);
          await linkStoreProducts(env.DB, "allyouplay", storeProductsFromOffers(offers), t0);
          const gameId = await link("allyouplay", offers[0].productId);
          return gameId && nameOf(gameId);
        };
        expect(await linked("Dune Fall (EU)", "orrery")).toBeNull();
        expect(await linked("Dune Fall (EU)", "kestrel")).toBeNull();
        expect(await linked("Dune Fall (EU)", "opaque")).toBe("Dune Fall");
        expect(await linked("Dune Fall Remastered (EU)", "dune-fall")).toBe("Dune Fall Remastered");
      });

      it.each(["slug", "parentSlug"])("judges a %s the same without its alias", async (source) => {
        const row = { title: "Dune Fall (EU)", [source]: "orrery" };
        const release = { title: "Orrery: Gold Edition (EU)", [source]: "orrery" };
        const answers = async () => [await results([row], sure("g1")), await results([release])];
        const before = await answers();
        expect(before).toEqual([[[]], ["Orrery: Gold Edition"]]);
        const slug = env.DB.prepare(
          "DELETE FROM game_slugs WHERE slug = 'orrery' RETURNING game_id",
        );
        const gameId = await slug.first<string>("game_id");
        expect(await answers()).toEqual(before);
        const restore = env.DB.prepare(
          "INSERT INTO game_slugs (slug, game_id) VALUES ('orrery', ?)",
        );
        await restore.bind(gameId).run();
        expect(await answers()).toEqual(before);
      });

      it("finds a page and a parent by the name of an entry that was merged into it", async () => {
        const merge = env.DB.prepare(`
          INSERT INTO games (id, slug, display_name, search_name, display_source, merged_into)
          VALUES ('merged-name', 'game-merged-name', 'Windhover', 'windhover', 'igdb', ?)`);
        await merge.bind(await game("4001")).run();
        for (const source of ["slug", "parentSlug"]) {
          const row = { [source]: "windhover" };
          expect(await results([{ ...row, title: "Dune Fall (EU)" }], sure("g1"))).toEqual([[]]);
          expect(await results([{ ...row, title: "Kestrel (EU)" }])).toEqual(["Kestrel"]);
        }
        const own = { slug: "windhover", parentSlug: "dune-fall" };
        for (const title of ["Windhover", "Windhover (EU)"])
          expect(await results([{ ...own, title }])).toEqual(["Kestrel"]);
        const tagged = { ...own, slug: "windhover-eu" };
        for (const title of ["Windhover", "Windhover (EU)"])
          expect(await results([{ ...tagged, title }], sure("g1"))).toEqual([[]]);
      });

      it("does not link a parent that one of the rows only knows by name", async () => {
        const gameId = await resolveExternalGameId(env.DB, "steam", "520003");
        const merge = env.DB.prepare(`
          INSERT INTO games (id, slug, display_name, search_name, display_source, merged_into)
          VALUES ('merged-row', 'game-merged-row', 'Sandpiper', 'sandpiper', 'igdb', ?)`);
        await merge.bind(gameId).run();
        const row = { title: "OR: Mega Upgrade", parentSlug: "orrery" };
        expect(await results([row])).toEqual(["Orrery"]);
        expect(await results([row, { ...row, parentSlug: "sandpiper" }])).toEqual([[]]);
      });

      it.each([
        { slug: "orrery" },
        { slug: "kestrel" },
        { parentSlug: "kestrel" },
        { slug: "dune-fall-eu", parentSlug: "kestrel" },
      ])("takes back the link and the review of a product with %o", async (source) => {
        const row = { title: "Dune Fall (EU)", ...source };
        const gameId = (await resolveExternalGameId(env.DB, "steam", "520001"))!;
        for (const linked of [true, false]) {
          newProduct();
          const mapped = new Map([[id, { gameId, method: "title" as const }]]);
          const ambiguous = new Map([[id, { title: row.title, candidates: [gameId] }]]);
          const older = linked
            ? { mapped, ambiguous: new Map() }
            : { mapped: new Map(), ambiguous };
          await publishCatalogLinks(env.DB, store, [id], older, () => t0 - 9);
          await runMapDecisions(sure("g1"), t0 - 8);
          expect(await result()).toBe("Dune Fall");
          await sweep([row], t0);
          expect(await result()).toEqual([]);
          await runMapDecisions(sure("g1"), t0 + 1);
          await sweep([{ title: row.title }], t0 + 2);
          expect(await result()).toBe("Dune Fall");
        }
      });

      it("does not take the pack that is the parent of one of its games", async () => {
        const slug = "SELECT slug FROM games WHERE display_name = 'Orrery + Dune Fall'";
        const parentSlug = (await env.DB.prepare(slug).first<string>("slug"))!;
        expect(await results([{ title: "Dune Fall", parentSlug }], sure("g1"))).toEqual([[]]);
        expect(await results([{ title: "Dune Fall (EU)", parentSlug }], sure("g1"))).toEqual([[]]);
      });

      it("takes no parent when the pages of a product have different ones", async () => {
        const row = { title: "DF: Mega Upgrade", parentSlug: "dune-fall" };
        expect(await results([row, { ...row, parentSlug: "dune-fall-remastered" }])).toEqual([[]]);
      });

      it("takes the store's own slug before an unrelated parent", async () => {
        const row = { title: "Orrery", parentSlug: "dune-fall" };
        expect(await results([row])).toEqual([[]]);
        expect(await results([{ ...row, slug: "opaque-product" }])).toEqual([[]]);
        expect(await results([{ ...row, slug: "orrery" }])).toEqual(["Orrery"]);
        expect(await results([{ ...row, slug: "orrery", title: "Orrery (EU)" }])).toEqual([
          "Orrery",
        ]);
        expect(await results([{ ...row, slug: "reed", title: "Orrery (EU)" }])).toEqual([[]]);
      });

      it("takes an older slug of the game before an unrelated parent", async () => {
        const row = { title: "Orrery", slug: "orrery-early-access", parentSlug: "dune-fall" };
        expect(await results([row], sure("g1"))).toEqual([[]]);
        const gameId = await resolveExternalGameId(env.DB, "steam", "520003");
        const add = "INSERT INTO game_slugs (slug, game_id) VALUES ('orrery-early-access', ?)";
        await env.DB.prepare(add).bind(gameId).run();
        expect(await results([row])).toEqual(["Orrery"]);
        const tagged = { ...row, slug: "orrery-early-access-eu" };
        expect(await results([tagged], sure("g1"))).toEqual([[]]);
      });

      it("takes a slug with another number before an unrelated parent only if it is listed", async () => {
        const row = { title: "Iron Quay IV (EU)", slug: "iron-quay-4", parentSlug: "dune-fall" };
        const add = "INSERT INTO game_slugs (slug, game_id) VALUES ('iron-quay-4', ?)";
        await env.DB.prepare(add)
          .bind(await game("4033"))
          .run();
        expect(await results([row])).toEqual(["Iron Quay IV"]);
        await env.DB.prepare("DELETE FROM game_slugs WHERE slug = 'iron-quay-4'").run();
        expect(await results([row], sure("g1"))).toEqual([[]]);
      });

      it("compares a slug that is too long for the list by the whole name", async () => {
        const slug = LONG_NAME.replaceAll(/\W+/g, "-").toLowerCase();
        const listed = slug.slice(0, 72).replace(/-$/, "");
        const add = "INSERT INTO game_slugs (slug, game_id) VALUES (?, ?)";
        await env.DB.prepare(add)
          .bind(listed, await game("4026"))
          .run();
        const row = { title: `${LONG_NAME} (EU)`, parentSlug: "dune-fall" };
        expect(await results([{ ...row, slug }])).toEqual([LONG_NAME]);
        expect(await results([{ ...row, slug: `${slug}-eu` }], sure("g1"))).toEqual([[]]);
        await env.DB.prepare("DELETE FROM game_slugs WHERE slug = ?").bind(listed).run();
      });

      it.each([
        ["Dusk: Harbor Isle", "dusk-harbor-isle", "dune-fall"],
        ["Dusk: Harbor Isle (EU)", "dusk-harbor-isle", "kestrel"],
        ["Kestrel Zero", "kestrel-zero", "kestrel"],
        ["Warden's Rest: Night Watch", "wardens-rest-night-watch", "kestrel"],
      ])(
        "compares the name of %s with the page slug %s next to %s",
        async (title, slug, parentSlug) => {
          const name = title.replace(" (EU)", "");
          expect(await results([{ title, slug, parentSlug }])).toEqual([name]);
          expect(await results([{ title, slug: "opaque", parentSlug }], sure("g1"))).toEqual([[]]);
        },
      );

      it("does not let a parent choose between titles of two games", async () => {
        const row = { title: "Orrery", parentSlug: "orrery" };
        expect(await results([row, "Kestrel"], sure("g1"))).toEqual([[]]);
        expect(await results([{ ...row, parentSlug: "dune-fall" }, "Kestrel"])).toEqual([[]]);
        const other = { title: "Orrery", parentSlug: "dune-fall" };
        expect(await results([row, other], sure("g1"))).toEqual([[]]);
      });

      it("judges the title and the parent of a parsed page", async () => {
        const parsed = async (name: string, parent_slug?: string, slug?: string) => {
          const page = slug ?? `opaque-${++lastId}`;
          const hit = { name, parent_slug, slug: page, type: "game" };
          const prices = { price: { USD: 10 }, fullPrice: { USD: 20 } };
          const { offers } = parseHits([{ ...hit, ...prices }], { currency: "USD" } as Region);
          id = offers[0].productId;
          await linkStoreProducts(env.DB, store, storeProductsFromOffers(offers), t0);
          return result();
        };
        expect(await parsed("Kestrel", "dune-fall")).toEqual([]);
        expect(await parsed("Dune Fall Remastered", "dune-fall")).toBe("Dune Fall Remastered");
        expect(await parsed("Dune Fall", "dune-fall")).toBe("Dune Fall");
        expect(await parsed("Dune Fall (EU)", "kestrel")).toEqual([]);
        expect(await parsed("Kestrel: Harbor Edition (EU)", "kestrel")).toBe(
          "Kestrel: Harbor Edition",
        );
        expect(await parsed("Dune Fall (EU)", undefined, "orrery")).toEqual([]);
        expect(await parsed("Dune Fall (EU)", undefined, "kestrel")).toEqual([]);
        expect(await parsed("Dune Fall (EU)", "kestrel", "dune-fall-eu")).toEqual([]);
        expect(await parsed("Dune Fall (EU)", "kestrel", "dune-fall")).toBe("Dune Fall");
        expect(await parsed("Dune Fall (EU)")).toBe("Dune Fall");
      });

      it("reads an exact title the same whatever other products it is matched with", async () => {
        const exact = ["Dune Fall 完全版", "Orrery"].map((title) => ({
          productId: "exact",
          title,
          exactTitle: true,
        }));
        const other = { productId: "other", title: "Dune Fall 完全版" };
        for (const batch of [exact, [...exact, other]]) {
          const match = (await resolveCatalogMatches(env.DB, batch)).mapped.get("exact");
          expect(await nameOf(match?.gameId ?? "")).toBe("Orrery");
        }
      });
      return;
    }

    it.each([
      ["Dune Fall Remastered 豪華版", "Orrery"],
      ["Dune Fall 完全版", "Orrery"],
      ["Dune Fall 完全版", "Kestrel"],
      ["Dune Fall 完全版", "Orrery Steam Key"],
      ["Dune Fall 完全版", "Dusk: Harbor Isle"],
      ["Reed+", "Orrery Deluxe Edition"],
    ])("counts the slug of %s against %s", async (title, other) => {
      expect(await results([title, other], sure("g1"))).toEqual([[]]);
    });

    it("counts the id of a game in a pack against any other title", async () => {
      const pack = { title: "Dune Fall + Orrery Double Pack", steamAppId: "520001" };
      expect(await results([pack, "Kestrel"])).toEqual([[]]);
      expect(await results([pack, "Kestrel (2015)"])).toEqual([[]]);
      expect(
        await results([{ ...pack, title: "Dune Fall + Kestrel" }, "Orrery + Dune Fall"]),
      ).toEqual([[]]);
      const part = { title: "Dune Fall + Orrery Isle Bundle", steamAppId: "520003" };
      expect(await results([part, "Dune Fall"], sure("g1"))).toEqual([[]]);
      expect(await results([{ ...pack, title: "Orrery + Dune Fall" }])).toEqual([
        "Orrery + Dune Fall",
      ]);
    });
  },
);
