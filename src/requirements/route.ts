import { getGame } from "../catalog/repository";
import { isGameId } from "../catalog/routes";
import { sourceJson } from "../catalog/stores";
import { HttpError, json } from "../http";
import { steamAdapter } from "../prices/steam";
import type { Route, RouteContext } from "../routes";
import { parseSteamRequirements, REQUIREMENTS_PATH, REQUIREMENTS_SOURCE, type RequirementFact } from "./steam";

const STEAM_ORIGIN = "https://store.steampowered.com";
const DAY = 86_400_000;
const REFRESH_INTERVAL = 30 * DAY;
const DAILY_FETCH_LIMIT = 100;

type CachedFacts = { checked_at: number | null; facts: string | null };
type SourcedFact = RequirementFact & { source: typeof REQUIREMENTS_SOURCE; url: string; checked_at: string };

async function fetchFacts(appId: string): Promise<RequirementFact[]> {
  const url = new URL("/api/appdetails", STEAM_ORIGIN);
  url.search = new URLSearchParams({ appids: appId, cc: "us", l: "english" }).toString();
  const raw = await sourceJson(fetch, url, { headers: { Accept: "application/json", "Cache-Control": "no-cache" } }, 2 * 1024 * 1024);
  const facts = parseSteamRequirements(raw, appId);
  if (!facts) throw new Error("Unrecognized Steam requirements response");
  return facts;
}

async function requirements(c: RouteContext): Promise<Response> {
  const id = c.params.id.toLowerCase();
  if (!isGameId(id)) throw new HttpError(400, "invalid_game_id", "id must be a catalog game ID");
  if ((c.env.STEAM_SYSTEM_REQUIREMENTS ?? "on") !== "on") {
    throw new HttpError(503, "system_requirements_unavailable", "System requirements are paused");
  }
  const game = await getGame(c.db, { id });
  if (!game) throw new HttpError(404, "game_not_found", "Game not found");
  const steam = game.mappings.filter(({ provider }) => provider === "steam");
  const [mapping] = steam;
  const appId = steam.length === 1 && steamAdapter.productIdPattern.test(mapping.external_id) ? mapping.external_id : null;
  let facts: SourcedFact[] = [];
  if (appId) {
    const cached = await readFacts(c.db, appId);
    if (cached?.facts && cached.checked_at !== null) {
      const checked_at = new Date(cached.checked_at).toISOString();
      const url = new URL("/app/" + appId + "/", STEAM_ORIGIN).href;
      facts = (JSON.parse(cached.facts) as RequirementFact[]).map((fact) => ({
        ...fact, source: REQUIREMENTS_SOURCE, url, checked_at,
      }));
    }
  }
  return json({ data: { id: game.id, requirements: facts } });
}

async function readFacts(db: RouteContext["db"], appId: string): Promise<CachedFacts | null> {
  const now = Date.now();
  const cached = await db.prepare("SELECT checked_at, facts FROM steam_system_requirements WHERE app_id = ?")
    .bind(appId).first<CachedFacts>();
  if (cached?.checked_at != null && cached.checked_at > now - REFRESH_INTERVAL) return cached;
  // A single primary write claims both the app and one slot in the rolling daily source budget.
  // An app can claim at most once per 24 hours, so each indexed row counts one attempt.
  const claim = await db.prepare(
    "INSERT INTO steam_system_requirements (app_id, attempted_at) " +
    "SELECT ?1, ?2 WHERE (SELECT COUNT(*) FROM steam_system_requirements WHERE attempted_at > ?3) < ?4 " +
    "ON CONFLICT (app_id) DO UPDATE SET attempted_at = excluded.attempted_at " +
    "WHERE steam_system_requirements.attempted_at <= ?3 " +
    "AND (steam_system_requirements.checked_at IS NULL OR steam_system_requirements.checked_at <= ?5)",
  ).bind(appId, now, now - DAY, DAILY_FETCH_LIMIT, now - REFRESH_INTERVAL).run();
  if (claim.meta.changes === 1) {
    let facts: RequirementFact[] | undefined;
    try {
      facts = await fetchFacts(appId);
    } catch {
      // Preserve the last successful check. The claim also backs off source failures.
    }
    if (facts) {
      const checked_at = Date.now();
      const serialized = JSON.stringify(facts);
      await db.prepare("UPDATE steam_system_requirements SET checked_at = ?, facts = ? WHERE app_id = ? AND attempted_at = ?")
        .bind(checked_at, serialized, appId, now).run();
      return { checked_at, facts: serialized };
    }
  }
  if (cached?.checked_at != null) return cached;
  const refreshed = await db.prepare("SELECT checked_at, facts FROM steam_system_requirements WHERE app_id = ?")
    .bind(appId).first<CachedFacts>();
  if (refreshed?.checked_at != null) return refreshed;
  throw new HttpError(503, "system_requirements_unavailable", "System requirements could not be checked yet",
    { "Retry-After": "60" });
}

export const requirementsRoute: Route = {
  method: "GET", pattern: REQUIREMENTS_PATH.replace("{id}", ":id"), auth: "key",
  entitlement: "system_requirements", handler: requirements,
};
