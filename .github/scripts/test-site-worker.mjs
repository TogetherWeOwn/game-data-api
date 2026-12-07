import worker from "./index.js";

export * from "./index.js";

function allowed(queue, body, env) {
  if (queue.endsWith("-refresh")) {
    return (
      body?.kind === "bulk.export" ||
      (env.TEST_SITE_PRICE_ALERT_PROOF === "on" &&
        body?.kind === "price.refresh" &&
        body.store === "steam" &&
        body.region === "us" &&
        body.bucket === 0 &&
        Array.isArray(body.productIds) &&
        body.productIds.length === 1 &&
        typeof body.productIds[0] === "string" &&
        /^[1-9][0-9]{0,9}$/.test(body.productIds[0]))
    );
  }
  if (!queue.endsWith("-alerts") && !queue.endsWith("-altdlq")) return false;
  return (
    (env.TEST_SITE_PRICE_ALERT_PROOF === "on" &&
      (body?.kind === "price.alert.drain" || body?.kind === "price.alert.deliver")) ||
    (env.NEWS_WEBHOOKS === "on" &&
      (body?.kind === "news.webhook.drain" || body?.kind === "news.webhook.deliver"))
  );
}

// Every PR artifact enters through this trusted module, including older PR heads.
export default {
  fetch: worker.fetch,
  async queue(batch, env, ctx) {
    const messages = batch.messages.filter((message) => {
      if (allowed(batch.queue, message.body, env)) return true;
      message.ack();
      return false;
    });
    if (messages.length) await worker.queue({ queue: batch.queue, messages }, env, ctx);
  },
};
