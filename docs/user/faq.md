# FAQ

## Which keys work where?

`gda_live_` keys work only on production. `gda_test_` keys work only on staging and local development.

## Why did I get `429 too_many_auth_attempts`?

Too many unknown keys were tried from your address. Check the key for typos and retry after a few seconds.

## I lost my keys. How do I get back in?

Request an email sign-in link at `/signup` and open it in the same browser. You can then get a new key; your other keys and plan stay in place.

## How do I see how much quota I have left?

`GET /v1/usage` returns requests used this month, available quota and the UTC reset time. Data responses also carry `X-Quota-*` headers.

## How do I cancel or change my payment method?

From the dashboard, verify your account email, then change the payment method or cancel at the end of the billing period.

## Which plans include bulk exports?

Pro and Business.
