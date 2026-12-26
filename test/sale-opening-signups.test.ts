import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import { signupFunnel } from "../src/funnel";
import {
  createSignupToken,
  issueEmailedLink,
  markOpeningSignupTracking,
  pruneSignupTokens,
  randomToken,
  TOKEN_RETENTION_MS,
} from "../src/signup";
import { WINTER_SALE_OPENING, WINTER_SALE_SIGNUP_SOURCE } from "../src/signup-source";
import { admin, call, createAccount, migrate } from "./helpers";

const source = WINTER_SALE_SIGNUP_SOURCE;
const start = Date.parse(WINTER_SALE_OPENING.from);
const end = Date.parse(WINTER_SALE_OPENING.to);
const email = () => `sale-${crypto.randomUUID()}@example.com`;
const issue = (at: number, tag: typeof source | null = source, address = email()) =>
  createSignupToken(env.DB, address, null, "email", randomToken(), at, null, tag);
const opening = async (now: number) =>
  (await signupFunnel(env.DB, now)).saleSignupCohort.openingHours;

beforeAll(migrate);

it("keeps opening counts aggregate-only, separates coverage from zero and observes both boundaries", async () => {
  const report = await admin("/v1/admin/funnel");
  expect(report.status).toBe(200);
  expect(await report.json()).toMatchObject({
    saleSignupCohort: { source, openingHours: WINTER_SALE_OPENING },
  });
  expect((await call("/v1/admin/funnel")).status).toBe(401);

  await markOpeningSignupTracking(env.DB, start + 1);
  expect(await opening(end + 60_000)).toEqual({
    ...WINTER_SALE_OPENING,
    status: "unavailable",
    signupAttempts: null,
  });
  await markOpeningSignupTracking(env.DB, start - 1);
  expect(await opening(start - 1)).toEqual({
    ...WINTER_SALE_OPENING,
    status: "pending",
    signupAttempts: null,
  });
  expect(await opening(end + 59_999)).toEqual({
    ...WINTER_SALE_OPENING,
    status: "pending",
    signupAttempts: null,
  });
  expect(await opening(end + 60_000)).toEqual({
    ...WINTER_SALE_OPENING,
    status: "reported",
    signupAttempts: 0,
  });

  const existing = email();
  await createAccount({ email: existing });
  await issue(start - 1);
  await issue(start);
  await issue(end - 1);
  await issue(end);
  await issue(start, null);
  await issue(start, source, existing);

  expect(await opening(end + 60_000)).toEqual({
    ...WINTER_SALE_OPENING,
    status: "reported",
    signupAttempts: 2,
  });
  const { results } =
    await env.DB.prepare(`SELECT day, signup_attempts, winter_sale_attempts FROM signup_funnel_days
    WHERE day IN ('2026-12-17', '2026-12-18') ORDER BY day`).all();
  expect(results).toEqual([
    { day: "2026-12-17", signup_attempts: 4, winter_sale_attempts: 3 },
    { day: "2026-12-18", signup_attempts: 1, winter_sale_attempts: 1 },
  ]);
});

it("reports zero after the grace period when tracking starts exactly at opening", async () => {
  await env.DB.prepare(
    "UPDATE sale_opening_signups SET tracking_started_at = NULL, attempts = 0 WHERE starts_at = ?",
  )
    .bind(start)
    .run();
  await markOpeningSignupTracking(env.DB, start);

  expect(await opening(end + 59_999)).toMatchObject({ status: "pending", signupAttempts: null });
  expect(await opening(end + 60_000)).toMatchObject({ status: "reported", signupAttempts: 0 });
});

it("reverses a failed email withdrawal without changing daily accounting", async () => {
  const attempts = () =>
    env.DB.prepare("SELECT attempts FROM sale_opening_signups WHERE starts_at = ?")
      .bind(start)
      .first<number>("attempts");
  const daily = () =>
    env.DB.prepare(
      "SELECT coalesce(sum(winter_sale_attempts), 0) AS n FROM signup_funnel_days",
    ).first<number>("n");
  const priorDaily = (await daily())!;
  const priorAttempts = (await attempts())!;
  const failed = email();
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const failingSender = {
      send: async () => {
        expect(await attempts()).toBe(priorAttempts + 1);
        throw new Error("fixture delivery failed");
      },
    } as unknown as SendEmail;
    await issueEmailedLink(
      { ...env, SIGNUP_EMAIL: failingSender, EMAIL_FROM: "no-reply@example.com" },
      failed,
      null,
      randomToken(),
      end - 1,
      null,
      "https://game-data-api.test",
      source,
    );
    expect(logs).toHaveBeenCalledWith({ code: "signup_email_failed", name: "Error" });
    expect(
      await env.DB.prepare("SELECT 1 FROM signup_tokens WHERE email = ?").bind(failed).first(),
    ).toBeNull();
    expect(await attempts()).toBe(priorAttempts);
    expect(await daily()).toBe(priorDaily + 1);
  } finally {
    logs.mockRestore();
  }
});

it("keeps the count when normal token retention expires", async () => {
  const address = email();
  await issue(end - 1, source, address);
  const attempts = () =>
    env.DB.prepare("SELECT attempts FROM sale_opening_signups WHERE starts_at = ?")
      .bind(start)
      .first("attempts");
  const issued = await attempts();
  await pruneSignupTokens(env.DB, end + TOKEN_RETENTION_MS);
  expect(
    await env.DB.prepare("SELECT 1 FROM signup_tokens WHERE email = ?").bind(address).first(),
  ).toBeNull();
  expect(await attempts()).toBe(issued);
});
