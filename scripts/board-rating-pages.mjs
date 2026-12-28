import { load } from "cheerio/slim";
import { DESCRIPTORS, RATINGS, boardLookupUrl, boardSourceUrl } from "../src/age-ratings/boards.ts";

const text = (value) =>
  typeof value === "string" ? value.normalize("NFC").replace(/\s+/gu, " ").trim() : "";

function esrb($, title) {
  const results = $("#results[aria-busy=false]");
  const cards = results.find(".game").toArray();
  if (text($("h1 .key").text()) !== title || !results.length || !cards.length) return undefined;
  if (results.find(".paginate a").length) return undefined;
  const matches = [];
  for (const card of cards) {
    const heading = $(card).find(".heading-content");
    const link = heading.find("h2 a");
    const cardTitle = text(link.text());
    if (!cardTitle) return undefined;
    const platforms = heading.find(".platforms").text().split(",").map(text);
    if (cardTitle !== title || !platforms.includes("Windows PC")) continue;
    const cells = $(card).find(".content table td");
    if (cells.length !== 4) return undefined;
    const labels = text(cells.eq(1).text());
    matches.push({
      rating: text(cells.eq(0).find("img").attr("alt")),
      descriptors:
        labels === "No Descriptors" || labels === "No Content Descriptors"
          ? []
          : labels.split(",").map(text),
      source_url: link.attr("href"),
    });
  }
  return matches;
}

function pegi($, title) {
  const results = $("#results");
  const count = /^([\d]+) results?$/.exec(text(results.find(".results-count strong").text()));
  const cards = results.find("article.game").toArray();
  if (
    text($("#input-search-game").attr("value")) !== title ||
    !count ||
    Number(count[1]) < cards.length
  )
    return undefined;
  if (Number(count[1]) !== cards.length) return undefined;
  const matches = [];
  for (const card of cards) {
    const row = $(card);
    const cardTitle = text(row.find(".game-content__header-title h3").text());
    if (!cardTitle) return undefined;
    if (cardTitle !== title || !row.find(".platform li .icon-pc").length) continue;
    const age = /^age rating (\d+)$/.exec(
      text(row.find(".game-content__header-rating img").attr("alt")),
    );
    const descriptors = row
      .find(".descriptors-category__item img")
      .toArray()
      .map((image) => text($(image).attr("alt")));
    matches.push({
      rating: age && `PEGI ${age[1]}`,
      descriptors,
      source_url: boardLookupUrl("PEGI", title),
    });
  }
  return matches;
}

function exactMatch(board, title, matches) {
  if (!matches || matches.length > 1) return undefined;
  if (!matches.length) return null;
  const [facts] = matches;
  if (
    !RATINGS[board].includes(facts.rating) ||
    !facts.descriptors.every((label) => DESCRIPTORS[board].includes(label)) ||
    !boardSourceUrl(board, title, facts.source_url)
  )
    return undefined;
  return facts;
}

export function readBoardRating(board, title, html) {
  const $ = load(html);
  const matches = board === "ESRB" ? esrb($, title) : pegi($, title);
  return exactMatch(board, title, matches);
}

// USK's public title API exposes PC, rating and descriptor terms separately. WordPress dates
// describe the post, so they cannot establish the date of the board's rating decision.
function uskRating(name) {
  const label = text(name).toLowerCase();
  if (label === "keine jugendfreigabe gemäß § 14 juschg") return "USK 18";
  if (/^(?:freigegeben )?ohne altersbeschränkung(?: gemäß § 14 juschg)?$/.test(label))
    return "USK 0";
  const age = /^(?:freigegeben )?ab (6|12|16) jahren(?: gemäß § 14 juschg)?$/.exec(label);
  return age && `USK ${age[1]}`;
}

export function readUskRating(title, rows, total) {
  if (!Array.isArray(rows) || !Number.isSafeInteger(total) || total < rows.length) return undefined;
  if (rows.length !== total) return undefined;
  const matches = [];
  for (const row of rows) {
    const rendered = row?.title?.rendered;
    if (typeof rendered !== "string") return undefined;
    const rowTitle = text(load(rendered, {}, false).root().text());
    if (!rowTitle) return undefined;
    if (rowTitle !== title) continue;
    if (!Array.isArray(row.platform)) return undefined;
    if (!row.platform.includes(673)) continue;
    const groups = row._embedded?.["wp:term"];
    if (!Array.isArray(groups)) return undefined;
    const terms = groups.flat();
    if (
      !terms.some((term) => term?.taxonomy === "platform" && term.id === 673 && term.slug === "pc")
    )
      return undefined;
    if (!Array.isArray(row.rating) || row.rating.length !== 1 || !Array.isArray(row.descriptor))
      return undefined;
    const rating = terms.find((term) => term?.taxonomy === "rating" && term.id === row.rating[0]);
    const descriptors = row.descriptor.map((id) =>
      text(terms.find((term) => term?.taxonomy === "descriptor" && term.id === id)?.name),
    );
    matches.push({ rating: uskRating(rating?.name), descriptors, source_url: row.link });
  }
  return exactMatch("USK", title, matches);
}
