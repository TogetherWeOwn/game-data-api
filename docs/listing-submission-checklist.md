# Listing submission checklist (owner, one sitting)

What this is: the steps to list the Game Data API on free developer directories. Everything is prepared; you only submit from your own accounts. About 75 minutes for Part A. Part B is optional and best on December 17.

Everything you paste is in [go-to-market.md](./go-to-market.md) under **Ready-to-paste text** and **Tagged links per channel**. Use each site's own tagged link so we can see which listing brings signups. Never paste an API key anywhere.

The checks are done: on December 5 a Free production key worked in Node, Python and Postman, and Starter Checkout opened without a charge.

If a site rejects the listing or asks for a change, note what it said in the queue row and move on to the next one. Don't argue the review.

## Before you start (5 minutes)

- Sign in to GitHub as the account you want shown on the pull requests (`TogetherWeOwn` org or your own).
- Have [go-to-market.md](./go-to-market.md) open in another tab for the text.

## Part A: one sitting

Do them in this order. Postman comes first because one list wants its link.

### 1. Postman Public API Network (10 min)

1. Sign in at postman.com (free account). Create a **public** workspace named "Game Data API".
2. Import the collection from `https://game-data-api-production.5150.workers.dev/docs/game-data-api-steam-sale.postman_collection.json`. Leave the `apiKey` variable empty.
3. In the workspace description, paste the **Short** text and the Postman link `https://game-data-api-production.5150.workers.dev/docs?source=postman`.
4. Publish the workspace to the Public API Network. Copy its "Run in Postman" link for step 4.

### 2. public-apis/public-apis on GitHub (10 min)

1. Open `https://github.com/public-apis/public-apis`, press **Fork**.
2. In your fork, edit `README.md`. Find the **Games & Comics** table. Add the **GitHub-list table row** from go-to-market.md, keeping the table in alphabetical order by name.
3. Commit, then **Open pull request**. Title: `Add Game Data API`. Description: one plain sentence: "Adds Game Data API (official-store game prices, price history, popularity ranks and cross-store IDs). Free tier, API key, HTTPS." Tick their checklist items.

### 3. public-api-lists/public-api-lists on GitHub (10 min)

Same as step 2 at `https://github.com/public-api-lists/public-api-lists`, **Games & Comics** table. In the row, change `source=public-apis` to `source=public-api-lists`.

### 4. marcelscruz/public-apis on GitHub (10 min)

Same as step 2 at `https://github.com/marcelscruz/public-apis`. Change the link to `source=publicapis-dev`. Its table has one more column, "Call this API": paste the "Run in Postman" link from step 1.

### 5. APIs.guru (5 min)

1. Open apis.guru and press **Add API**.
2. OpenAPI URL: `https://game-data-api-production.5150.workers.dev/v1/openapi.json`. Website: `https://game-data-api-production.5150.workers.dev/docs?source=apis-guru`.
3. Submit. It becomes a GitHub issue or pull request; nothing else to do.

### 6. Free Public APIs (5 min)

On freepublicapis.com, use the submission form. Name and **Short** text from go-to-market.md. Link: `https://game-data-api-production.5150.workers.dev/docs?source=freepublicapis`. If it asks for a URL it can test without a key, give `https://game-data-api-production.5150.workers.dev/v1/plans`.

### 7. RapidAPI Hub (15 min)

1. Create a provider account on rapidapi.com and choose **Add API**.
2. Import the OpenAPI URL from step 5. Paste the **Long** text. Website: `https://game-data-api-production.5150.workers.dev/?source=rapidapi`.
3. Add only a free plan on RapidAPI. In the description, say paid plans are at `https://game-data-api-production.5150.workers.dev/pricing`. If their terms forbid linking to outside billing, leave the listing unpublished and note it in the queue row.

### 8. APILayer marketplace (5 min)

Fill in the provider application form with the **Long** text and `https://game-data-api-production.5150.workers.dev/?source=apilayer`. Approval can take days; nothing else to do now.

## Part B: launch posts (optional, best on December 17 after 18:00 UTC when the Steam Winter Sale opens)

- **Show HN:** title `Show HN: Game Data API – official-store game prices, ranks and cross-store IDs`, link `https://game-data-api-production.5150.workers.dev/docs?source=hacker-news`. Stay to answer comments that day.
- **Reddit:** r/webdev (Showoff Saturday only) and r/SideProject. Text post with the **Short** text and `https://game-data-api-production.5150.workers.dev/docs?source=reddit`. On r/gamedev, post only in the thread their rules allow.
- **Product Hunt:** launch post with the **Short** text, screenshots of `/docs` and the dashboard, link `https://game-data-api-production.5150.workers.dev/?source=product-hunt`.
- **dev.to or Hashnode article:** links `…/docs?source=dev-to` or `…/docs?source=hashnode`.

## When you're done

Tell MausBot which steps you submitted (for example "1–6 done, RapidAPI blocked by terms"). The queue row's owner records it; signups per listing then show up in the operator funnel.
