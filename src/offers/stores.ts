import { ADAPTERS } from "../prices/engine";

/** Display names per price adapter key (docs/stores.md); a test keeps it in step with ADAPTERS. */
export const STORE_NAMES: Readonly<Record<string, string>> = {
  steam: "Steam",
  gog: "GOG",
  "2game": "2Game",
  gmg: "Green Man Gaming",
  fanatical: "Fanatical",
  epic: "Epic Games Store",
  ubisoft: "Ubisoft Store",
  ea: "EA app",
  xbox: "Microsoft Store",
  eshop: "Nintendo eShop",
  battlenet: "Battle.net",
  psn: "PlayStation Store",
  humble: "Humble Store",
  allyouplay: "AllYouPlay",
  dreamgame: "DreamGame",
  gamesplanet: "Gamesplanet",
  indiegala: "IndieGala Store",
  joybuggy: "JoyBuggy",
  planetplay: "PlanetPlay",
  nuuvem: "Nuuvem",
  macgamestore: "MacGameStore",
  newegg: "Newegg",
  wingamestore: "WinGameStore",
  gamersgate: "GamersGate",
  gamebillet: "GameBillet",
  fortuna: "Fortuna Digital",
  discover: "Discover Games Store",
  muve: "Muve",
  gamesporium: "Gamesporium",
  fireflower: "FireFlower Games",
  playsum: "Playsum",
  rockstar: "Rockstar Store",
  zapagames: "Zapagames",
  zoom: "ZOOM Platform",
};

export const storeName = (store: string): string => STORE_NAMES[store] ?? store;

/** Every region code some adapter prices, for validating `region` on cross-store routes. */
export const ALL_REGIONS: ReadonlySet<string> = new Set(
  Object.values(ADAPTERS).flatMap((adapter) => adapter.regions.map((region) => region.code)),
);
