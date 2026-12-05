import * as cheerio from "cheerio";

const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function calendarDate(text: string): string | null {
  const parsed = /^([A-Za-z]+) (\d{1,2}), (20\d{2})$/.exec(text);
  if (!parsed) return null;
  const [, month, day, year] = parsed;
  const index = months.indexOf(month);
  if (index < 0) return null;
  return `${year}-${String(index + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
}

/** Read Steamworks' seasonal headings only. An unrecognized or empty section supplies no facts. */
export function readSteamSalePage(html: string) {
  const $ = cheerio.load(html);
  const section = $("#docMainContentArea .documentation_bbcode > h2.bb_section").filter((_, node) => $(node).text().trim() === "Seasonal Sales");
  if (section.length !== 1) return null;
  const events = [];
  for (const node of section.nextUntil("h2.bb_section", "h2.bb_subsection")) {
    const text = $(node).text().replace(/\s+/g, " ").trim();
    const match = /^(Spring|Summer|Autumn|Winter) Sale (20\d{2})\s*\|\s*(.+)$/.exec(text);
    if (!match) return null;
    const [, season, year, dates] = match;
    if (dates === "TBD") continue;
    const range = dates.split(/\s+[-–—]\s+/);
    if (range.length !== 2) return null;
    const [startsOn, endsOn] = range.map(calendarDate);
    if (!startsOn || !endsOn) return null;
    events.push({ season, year: Number(year), startsOn, endsOn });
  }
  return events.length ? events : null;
}
