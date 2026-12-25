import { expect, it } from "vitest";
import { countRejections } from "../src/prices/log-reasons";

const count = (reasons: string[]) => countRejections(reasons.map((reason) => ({ reason })));

it("counts refused zeros and unreadable sale fields as price rejections", () => {
  const reasons = [
    "unconfirmed_free_price",
    "bad_sale_flag",
    "unreadable discount rate",
    "unreadable sale flag",
    "unreadable sale price",
  ];
  expect(count(reasons)).toEqual({ price: 5 });
  const unknown = ["FAKE_UNKNOWN", ...reasons.map((reason) => `${reason} FAKE`)];
  expect(count([...reasons, ...unknown])).toEqual({ price: 5, other: 6 });
});
