import { expect, it } from "vitest";
// @ts-expect-error Plain ESM modules shared with the ops-server collector.
import { readBoardRating, readUskRating } from "../scripts/board-rating-pages.mjs";

const title = "Cyberpunk 2077";
const edition = `${title}: Ultimate Edition`;

function esrbCard(name: string, platform: string, rating: string) {
  return `<div class="game">
    <div class="heading-content">
      <h2><a href="https://www.esrb.org/ratings/36949/cyberpunk-2077/">${name}</a></h2>
      <div class="platforms">${platform}</div>
    </div>
    <div class="content"><table><tr>
      <td><img src="/fake-rating-logo.svg" alt="${rating}"></td>
      <td>Blood and Gore,<br> Use of Drugs and Alcohol</td>
      <td>No Interactive Elements</td>
      <td><div class="synopsis">Fictional prose for this test alone.</div></td>
    </tr></table></div>
  </div>`;
}

function pegiCard(name: string, platform: string, rating: number) {
  return `<article class="game">
    <div class="game-content__header-title"><h3>${name}</h3></div>
    <div class="game-content__header-rating"><img src="/fake-rating-logo.svg" alt="age rating ${rating}"></div>
    <div class="descriptors-category__item"><img src="/fake-violence-logo.svg" alt="Violence"></div>
    <div class="platform"><ul><li><div class="icon-${platform}">PC - 10/12/2020</div></li></ul></div>
  </article>`;
}

it("extracts only ESRB facts from a unique exact title and platform match", () => {
  const page = (cards: string) => `<h1>Results for <span class="key">${title}</span></h1>
    <div id="results" aria-busy="false">${cards}</div>`;
  const other = esrbCard(edition, "Windows PC", "Teen") + esrbCard(title, "Stadia", "Teen");
  const correct = esrbCard(title, "Windows PC, PlayStation 5", "Mature 17+");
  expect(readBoardRating("ESRB", title, page(other + correct))).toEqual({
    rating: "Mature 17+",
    descriptors: ["Blood and Gore", "Use of Drugs and Alcohol"],
    source_url: "https://www.esrb.org/ratings/36949/cyberpunk-2077/",
  });
  expect(readBoardRating("ESRB", title, page(other))).toBeNull();
  expect(readBoardRating("ESRB", title, page(correct + correct))).toBeUndefined();
  expect(readBoardRating("ESRB", title, page(correct + '<div class="paginate"><a>Next</a></div>'))).toBeUndefined();
  expect(readBoardRating("ESRB", title, "<title>Challenge</title>")).toBeUndefined();
});

it("matches the PEGI PC record without borrowing the edition, console or release date", () => {
  const page = (cards: string, count: number) => `<input id="input-search-game" value="${title}">
    <div id="results"><div class="results-count"><strong>${count} results</strong></div>${cards}</div>`;
  const other = pegiCard(edition, "pc", 12) + pegiCard(title, "playstation-5", 16);
  const correct = pegiCard(title, "pc", 18);
  expect(readBoardRating("PEGI", title, page(other + correct, 3))).toEqual({
    rating: "PEGI 18",
    descriptors: ["Violence"],
    source_url: "https://pegi.info/search-pegi?q=Cyberpunk%202077",
  });
  expect(readBoardRating("PEGI", title, page(other, 2))).toBeNull();
  expect(readBoardRating("PEGI", title, page(other + correct, 8))).toBeUndefined();
});

it("uses the USK PC title's assigned rating and content terms", () => {
  const row = {
    link: "https://usk.de/usktitle/48018/",
    title: { rendered: title },
    platform: [673],
    rating: [735],
    descriptor: [100],
    date: "2020-12-10T00:00:00",
    _embedded: { "wp:term": [
      [{ id: 673, slug: "pc", taxonomy: "platform" }],
      [{ id: 735, name: "keine Jugendfreigabe gemäß § 14 JuSchG", taxonomy: "rating" }],
      [{ id: 100, name: "Gewalt", taxonomy: "descriptor" }],
      [{ id: 101, name: "Irrelevant", taxonomy: "additional_descriptor" }],
    ] },
  };
  const others = [{ ...row, title: { rendered: edition } }, { ...row, platform: [717] }];
  expect(readUskRating(title, [...others, row], 3)).toEqual({
    rating: "USK 18", descriptors: ["Gewalt"], source_url: "https://usk.de/usktitle/48018/",
  });
  expect(readUskRating(title, others, 2)).toBeNull();
  expect(readUskRating(title, [row], 2)).toBeUndefined();
  expect(readUskRating(title, [row, row], 2)).toBeUndefined();
  expect(readUskRating("Game & Story", [{ ...row, title: { rendered: "Game &amp; Story" } }], 1)).toMatchObject({
    rating: "USK 18",
  });
  expect(readUskRating(title, [{ ...row, descriptor: [101] }], 1)).toBeUndefined();
  expect(readUskRating(title, [{ ...row, _embedded: {} }], 1)).toBeUndefined();
});
