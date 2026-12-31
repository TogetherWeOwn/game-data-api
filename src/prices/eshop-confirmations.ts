// US slices have dynamic keys. An unchanged price advances only its page's confirmation,
// even when the title has no link or judgement. Check once per statement in the write batch.
export const newerUsEshopProducts = (at: "?3" | "?4") => `
  SELECT product.key FROM price_check AS checks CROSS JOIN json_each(checks.confirmed) AS product
  WHERE checks.store = 'eshop' AND checks.region = 'us'
    AND checks.last_success_at > ${at} AND product.value > ${at}`;
