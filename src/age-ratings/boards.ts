export const BOARDS = ["ESRB", "PEGI", "USK"] as const;
export type Board = (typeof BOARDS)[number];
export const PLATFORM = "Windows PC";
export const ATTRIBUTION = "Ratings sourced from the public ESRB/PEGI/USK sites; not affiliated.";

export const MARKETS = {
  ESRB: "North America",
  PEGI: "PEGI regions",
  USK: "Germany",
} as const;

export const RATINGS = {
  ESRB: ["Everyone", "Everyone 10+", "Teen", "Mature 17+", "Adults Only 18+"],
  PEGI: ["PEGI 3", "PEGI 7", "PEGI 12", "PEGI 16", "PEGI 18"],
  USK: ["USK 0", "USK 6", "USK 12", "USK 16", "USK 18"],
} as const;

export const DESCRIPTORS = {
  ESRB: [
    "Alcohol Reference",
    "Animated Blood",
    "Blood",
    "Blood and Gore",
    "Comic Mischief",
    "Crude Humor",
    "Drug Reference",
    "Fantasy Violence",
    "Intense Violence",
    "Language",
    "Lyrics",
    "Mature Humor",
    "Mild Blood",
    "Mild Fantasy Violence",
    "Mild Language",
    "Mild Lyrics",
    "Mild Suggestive Themes",
    "Mild Violence",
    "Nudity",
    "Partial Nudity",
    "Real Gambling",
    "Sexual Content",
    "Sexual Themes",
    "Sexual Violence",
    "Simulated Gambling",
    "Strong Language",
    "Strong Lyrics",
    "Strong Sexual Content",
    "Suggestive Themes",
    "Tobacco Reference",
    "Use of Alcohol",
    "Use of Drugs",
    "Use of Drugs and Alcohol",
    "Use of Tobacco",
    "Violence",
    "Violent References",
  ],
  PEGI: [
    "Bad Language",
    "Bad language",
    "Discrimination",
    "Drugs",
    "Fear",
    "Gambling",
    "Horror",
    "In-game purchases",
    "In-game purchases (includes random items)",
    "Sex",
    "Violence",
  ],
  USK: [
    "Abstrakte Gewalt",
    "Belastende Themen",
    "Derbe Sprache",
    "Diskriminierung",
    "Drogen",
    "Erhöhte Kaufanreize",
    "Fantasy-Gewalt",
    "Gewalt",
    "Glücksspiel",
    "Horror",
    "Schreckmomente",
    "Sexuelle Inhalte",
    "Sexualisierte Gewalt",
    "Tabak",
    "Alkohol",
  ],
} as const;

export function boardLookupUrl(board: Board, title: string): string {
  const query = encodeURIComponent(title);
  switch (board) {
    case "ESRB":
      return `https://www.esrb.org/search/?searchKeyword=${query}`;
    case "PEGI":
      return `https://pegi.info/search-pegi?q=${query}`;
    case "USK":
      return `https://usk.de/wp-json/wp/v2/usktitle?search=${query}&platform=673&per_page=10&_embed=wp%3Aterm&_fields=link%2Ctitle%2Cplatform%2Crating%2Cdescriptor%2C_links%2C_embedded`;
  }
}

export function boardSourceUrl(board: Board, title: string, value: string): boolean {
  if (board === "ESRB")
    return /^https:\/\/www\.esrb\.org\/ratings\/[0-9]+\/[a-z0-9-]+\/$/.test(value);
  if (board === "USK") return /^https:\/\/usk\.de\/usktitle\/[0-9]+\/$/.test(value);
  return value === boardLookupUrl(board, title);
}
