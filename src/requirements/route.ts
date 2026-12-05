import { normalizeExternalId } from "../catalog/model";
import { HttpError, json } from "../http";
import type { Route } from "../routes";
import { publishProfiles } from "./model";
import { pilot, publisherSources } from "./pilot";
import { postPilot, postPilotSources } from "./post-pilot";
import { winterSaleProfiles, winterSaleSources } from "./winter-sale";
import { winterSaleCohort3Profiles, winterSaleCohort3Sources } from "./winter-sale-cohort-3";
import { winterSaleCohort4Profiles, winterSaleCohort4Sources } from "./winter-sale-cohort-4";
import { winterSaleCohort5Profiles, winterSaleCohort5Sources } from "./winter-sale-cohort-5";
import { winterSaleCohort6Profiles, winterSaleCohort6Sources } from "./winter-sale-cohort-6";

export const REQUIREMENTS_PATH = "/v1/games/external/steam/{appId}/system-requirements";

const catalog = {
  ...pilot, ...postPilot, ...winterSaleProfiles, ...winterSaleCohort3Profiles, ...winterSaleCohort4Profiles,
  ...winterSaleCohort5Profiles, ...winterSaleCohort6Profiles,
};
const sources = {
  ...publisherSources, ...postPilotSources, ...winterSaleSources, ...winterSaleCohort3Sources, ...winterSaleCohort4Sources,
  ...winterSaleCohort5Sources, ...winterSaleCohort6Sources,
};

export const requirementsRoute: Route = {
  method: "GET",
  pattern: REQUIREMENTS_PATH.replace("{appId}", ":appId"),
  auth: "key",
  entitlement: "system_requirements",
  handler: async ({ params }) => {
    const appId = normalizeExternalId("steam", params.appId);
    if (!appId) throw new HttpError(400, "invalid_external_id", "Invalid Steam app ID");
    if (!Object.hasOwn(catalog, appId)) {
      throw new HttpError(404, "requirements_outside_pilot", "This game is outside the system requirements catalog");
    }

    return json({
      data: { steam_app_id: appId, profiles: publishProfiles(catalog[appId], sources) },
    });
  },
};
