# Official news webhooks

Pro and Business keys can subscribe to future announcements for a catalog game. A Pro key can register up to 25 subscriptions. A Business key can register up to 100. Subscriptions, including their management routes, belong to the key that registered them. Rotating or recovering a key moves them to the replacement. A rotated key can manage them until its grace period ends.

1. Send `POST /v1/news-webhooks` with `gameId` and your public HTTPS `endpoint`. Use port 443 and keep credentials, queries and fragments out of the endpoint URL. Keep the returned `signingSecret` and `challenge` in your secret store.
2. At the endpoint's HTTPS origin, serve `GET /.well-known/gda-news-webhooks/{id}` with a 2xx status and the challenge as the `X-GDA-Webhook-Challenge` response header. Call `POST /v1/news-webhooks/{id}/verify` to activate the subscription.
3. Use `GET /v1/news-webhooks` to list subscriptions and `DELETE /v1/news-webhooks/{id}` to remove one.

The `game.news.published` event contains `id`, `type`, `subscriptionId`, `gameId` and `item`. Its `item` is the same attributed official update served in news history. A reserved item carries permitted facts, the verbatim title and the official link. A removed item suppresses queued sends.

Verify `X-GDA-Signature` by computing HMAC-SHA256 with the registration secret as UTF-8 over the `X-GDA-Timestamp` header, a dot and the exact request body bytes. Compare the lowercase hex MAC with the value after `v1=` using a constant-time comparison. Check the timestamp, in Unix seconds, against a short time window such as five minutes. Confirm that `X-GDA-Event-Id` matches `id` in the body. Persist the event ID with the handling result so repeated attempts return 2xx without repeating the action.

GDA attempts delivery up to four times. After a failure, the queue schedules the next attempt with a delay of 30, 60 or 90 seconds, depending on the attempt. Each attempt signs the current allowed item with a fresh timestamp and the same event ID. A lost acknowledgement can cause another attempt. The operator can redrive a dead-letter delivery once within 24 hours of GDA first seeing the post with `POST /v1/admin/news-webhooks/deliveries/{id}/retry`. Use the delivery ID in D1 when investigating a failed attempt.

On restart, the five-minute scheduler picks up dispatch leases that expired before delivery. The D1 outbox and queue messages carry identities and delivery state. Turning off `NEWS_WEBHOOKS` at deployment stops management and dispatch. The feature also requires `NEWS_PAID_READ`.
