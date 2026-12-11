import { titleKey } from "./content";

interface PublisherSource {
  name: string;
  publisher: string;
  feed: string;
  channel: string;
  locale: string;
  postPath: RegExp;
  game: { title: string; provider: "steam" | "xbox" | "psn"; externalId: string; product: string };
}

export const PUBLISHER_SOURCES = {
  arenanet: {
    name: "ArenaNet",
    publisher: "ArenaNet",
    locale: "en-US",
    feed: "https://www.guildwars2.com/en/feed/",
    channel: "https://www.guildwars2.com/en",
    postPath: /^\/en\/news\/[a-z\d][a-z\d-]*\/$/,
    game: {
      title: "Guild Wars 2",
      provider: "steam",
      externalId: "1284210",
      product: "https://store.steampowered.com/app/1284210/Guild_Wars_2/",
    },
  },
  "xbox-wire": {
    name: "Xbox Wire",
    publisher: "Xbox Game Studios",
    locale: "en-US",
    feed: "https://news.xbox.com/en-us/feed/",
    channel: "https://news.xbox.com/en-us/",
    postPath: /^\/en-us\/\d{4}\/\d{2}\/\d{2}\/state-of-decay-3-[a-z\d-]+\/$/,
    game: {
      title: "State of Decay 3",
      provider: "xbox",
      externalId: "9N7RC4B4K05K",
      product: "https://www.xbox.com/en-US/games/store/state-of-decay-3/9n7rc4b4k05k",
    },
  },
  "playstation-blog": {
    name: "PlayStation Blog",
    publisher: "Insomniac Games",
    locale: "en-US",
    feed: "https://blog.playstation.com/feed/",
    channel: "https://blog.playstation.com/",
    postPath: /^\/\d{4}\/\d{2}\/\d{2}\/marvels-wolverine-[a-z\d-]+\/$/,
    game: {
      title: "Marvel’s Wolverine",
      provider: "psn",
      externalId: "UP9000-PPSA03671_00-MARVELSWOLVERINE",
      product: "https://www.playstation.com/en-us/games/marvels-wolverine/",
    },
  },
} as const satisfies Record<string, PublisherSource>;

export type PublisherSourceId = keyof typeof PUBLISHER_SOURCES;
export const publisherSourceIds = Object.keys(PUBLISHER_SOURCES) as PublisherSourceId[];
export const PUBLISHER_RELEASE_WINDOW_MS = 86_400_000;

export function publisherSourceForFeed(url: string): PublisherSourceId | undefined {
  return publisherSourceIds.find((id) => PUBLISHER_SOURCES[id].feed === url);
}

export function publisherPostUrl(id: PublisherSourceId, value: string): string | null {
  const pin = PUBLISHER_SOURCES[id];
  if (value.length > 1_024) return null;
  try {
    const url = new URL(value);
    if (
      url.origin !== new URL(pin.feed).origin ||
      url.username ||
      url.password ||
      !pin.postPath.test(url.pathname) ||
      [...url.searchParams.keys()].some((key) => !/^utm_(?:source|medium|campaign)$/.test(key))
    )
      return null;
    return url.origin + url.pathname;
  } catch {
    return null;
  }
}

const exclusions =
  /\b(?:reprint(?:ed)?|originally (?:published|posted)|roundup|recap|podcast|showcase|gift guide|free play days|game of the year|share of the week|interview|behind the scenes|playstation plus|black friday|franchise savings)\b/i;

export function isPublisherUpdate(
  id: PublisherSourceId,
  title: string,
  author: string,
  categories: readonly string[],
): boolean {
  if (exclusions.test(title) || categories.some((category) => exclusions.test(category)))
    return false;
  const headline = titleKey(title).replaceAll("’", "'");
  if (id === "arenanet") {
    return (
      titleKey(author) === "the guild wars 2 team" &&
      categories.includes("launcher") &&
      !/\b(?:guild wars afterlife|bundle|prepurchase|franchise|supply drop)\b/.test(headline) &&
      /\b(?:patch|hotfix|update|beta|event|celebration|now live|living world seasons)\b/.test(
        headline,
      )
    );
  }
  const pin = PUBLISHER_SOURCES[id];
  const game = titleKey(pin.game.title).replaceAll("’", "'");
  if (!headline.startsWith(`${game} `) && !headline.startsWith(`${game}:`)) return false;
  if (!categories.includes(game)) return false;
  if (id === "xbox-wire") {
    return (
      /, xbox wire editor(?:-in-chief)?$/i.test(author) &&
      /\b(?:patch|hotfix|update|launch(?:es|ing)?|expansion|game preview|event)\b/.test(headline)
    );
  }
  return (
    categories.includes(titleKey(pin.publisher)) &&
    titleKey(author) === "aaron jason espinoza" &&
    /\b(?:patch|hotfix|update|launch(?:es|ing)?|expansion|event)\b/.test(headline)
  );
}
