# Selling videos with Bunny Stream and Stripe

A paywall for a single video with no app server and no user accounts. One Edge Script sits in front of a static site. Bunny Stream won't play the video without a signed token, and the script won't sign that token until Stripe confirms the payment.

This is the finished project from the tutorial **Selling Videos with Bunny Stream and Stripe**.

## How it works

- **Bunny Stream** hosts the video and refuses to play it without a signed token.
- **Bunny Storage** serves the static HTML behind a Pull Zone.
- **An Edge Script** runs as middleware on that Pull Zone. It creates the checkout session, checks that Stripe has marked it paid, sets a signed access cookie, and signs the player URL.
- **Stripe Checkout** collects the money. With Managed Payments on, Stripe is the merchant of record and handles the tax on sales in the countries it covers.
- **Bunny Database** stores each purchase, and an emailed access code lets the buyer watch on another device.

The script is the only component that holds secrets.

## What's in the repo

| Path | What it is |
| --- | --- |
| `public/index.html` | The sales page. The buy button is a plain form that posts to `/buy`. |
| `public/watch.html` | The player page, with an empty `iframe#player` the script fills in. |
| `public/unlock.html` | Where a returning buyer enters their access code. |
| `script/main.ts` | The Edge Script: routes, the gate, Stripe, the webhook and the signed player URL. |
| `schema.sql` | The `purchases` table for Bunny Database. |
| `.env.example` | Every environment variable the script needs. |

## Routes

| Route | What the script does |
| --- | --- |
| `POST /buy` | Creates a Checkout Session and redirects to Stripe. |
| `GET /thanks?session_id=...` | Asks Stripe if the session is paid, records it, sets the cookie. |
| `POST /unlock` | Checks an access code against the database and sets the cookie. |
| `POST /webhooks/stripe` | Verifies Stripe's signature and records `checkout.session.completed`. |
| `GET /watch.html` | Redirects to `/unlock.html` without a valid cookie, otherwise signs the player URL. |

## Set it up

You'll need a [bunny.net](https://bunny.net) account with the bunny.net CLI installed, a Stripe account in test mode with the [Stripe CLI](https://docs.stripe.com/stripe-cli), and a [Resend](https://resend.com) API key (or any email provider with an HTTP API).

### 1. Lock the video

Upload your video to a Stream library. Under **Stream > your library > Security**, turn on **embed view token authentication** and **CDN token authentication**, copy the **Token authentication key**, and add your site's hostname to **Allowed domains**.

The embed token only guards the player page. CDN token authentication signs the playlist and MP4 URLs behind it, which would otherwise work for anyone who copied them. It covers every direct URL in the library, thumbnails and previews included, so a Stream thumbnail used as a poster image on a public page returns a 403. The same switch from the CLI:

```bash
bunny stream libraries security update <library> --cdn-token
```

To read the token authentication key from the CLI instead of the dashboard:

```bash
bunny stream libraries security show <library> --show-secret
```

### 2. Publish the pages

```bash
bunny sites create video-shop
```

```bash
bunny sites deploy ./public
```

The site is served at `https://sites-video-shop-<suffix>.b-cdn.net`. `bunny sites show` prints the URL and the Pull Zone ID, which you'll need in step 4.

### 3. Set up Stripe

Create the product and its one-time price, and copy the `price_` ID from the response:

```bash
stripe prices create \
  -d currency=gbp \
  -d unit_amount=2900 \
  -d "product_data[name]=Edge Scripting from scratch" \
  -d "product_data[tax_code]=txcd_20060158"
```

Open **Settings > Managed Payments** in the Stripe Dashboard and accept its terms. Managed Payments makes Stripe the merchant of record, so Stripe calculates, collects, and remits the tax in the countries it covers. It needs your account's default API version to be `2025-03-31.basil` or later. To handle the tax yourself, remove the `managed_payments[enabled]` line from `startCheckout` in `script/main.ts`.

Create a restricted API key that can only read and write Checkout Sessions.

Add a webhook endpoint for the `checkout.session.completed` event and copy the signing secret from the `secret` field of the response:

```bash
stripe webhook_endpoints create \
  -d url=https://<your-site>/webhooks/stripe \
  -d "enabled_events[]=checkout.session.completed"
```

While you're building, the Stripe CLI can forward events instead. It prints its own signing secret when it starts:

```bash
stripe listen \
  --events checkout.session.completed \
  --forward-to https://<your-site>/webhooks/stripe
```

### 4. Create the script

Scaffold a middleware script project, then create the script on bunny.net from inside the project folder. `--no-pull-zone` stops the CLI creating a second Pull Zone, since the script belongs on the site's:

```bash
bunny scripts init --name video-shop-gate --type middleware
cd video-shop-gate
bunny scripts create video-shop-gate --type middleware --no-pull-zone
```

Replace the scaffolded entry file with `script/main.ts`.

Attach the script to the site's Pull Zone and turn on **Run script before cache** (`EdgeScriptExecutionPhase` 2) in one call, using the Pull Zone ID from `bunny sites show` and the script ID from `bunny scripts create`:

```bash
bunny api POST /pullzone/<pull-zone-id> \
  --body '{"MiddlewareScriptId": <script-id>, "EdgeScriptExecutionPhase": 2}'
```

If the client hooks don't run, the gate doesn't either and no error tells you. You can check the setting under the Pull Zone's **General > Origin**.

### 5. Create the database

Run these from the script's project folder. Create the database and an auth token:

```bash
bunny db create --name video-shop --link --token --save-env
```

The CLI writes `BUNNY_DATABASE_URL` and `BUNNY_DATABASE_AUTH_TOKEN` to a `.env` file. Create the table, passing the path to this repo's `schema.sql`:

```bash
bunny db shell -e schema.sql
```

Push both values to the script, storing the token as a secret:

```bash
bunny scripts env push --all --secrets BUNNY_DATABASE_AUTH_TOKEN
```

### 6. Set the variables and deploy

Set each remaining variable from `.env.example`, using `--secret` for the secrets:

```bash
bunny scripts env set SITE_URL https://sites-video-shop-<suffix>.b-cdn.net
```

```bash
bunny scripts env set COOKIE_SECRET <long-random-string> --secret
```

Deploy it:

```bash
bunny scripts deploy <file>
```

## Check it works

1. `curl -I https://<your-site>/watch.html` returns a `303` to `/unlock.html`.
2. The unsigned player URL, `https://player.mediadelivery.net/embed/{library_id}/{video_id}`, returns `403`.
3. The `playlist.m3u8` URL from the watch page's network tab returns `403` once you remove its query string.
4. `/thanks?session_id=cs_test_made_up` sends you back to the sales page.
5. A test purchase with card `4242 4242 4242 4242` lands on `/watch.html` with the video playing, and the access code email arrives alongside Link's receipt.
6. The emailed code unlocks the video in a private window.

If the watch page loads without a cookie, **Run script before cache** is switched off on the Pull Zone. If the player shows a 403 after a successful purchase, check that `STREAM_TOKEN_KEY` holds the token authentication key and that `STREAM_VIDEO_ID` matches the video.

## What this leaves out

- Buyers can still save the video with a download tool. MediaCage Enterprise DRM is strongly recommended for content you need to protect.
- A copied player link stops working with its four-hour token, but the file URLs the player loads last up to ten hours.
- Allowed domains only stops other sites that send a referrer. A request with no referrer still passes.
- A code works for whoever holds it.
- Refunds don't revoke access. The `revoked` column is there for when you add a `charge.refunded` handler.
- Tax outside the countries Managed Payments covers. Stripe Tax can calculate and collect it inside Checkout.
- A catalogue. That needs a video ID on each purchase and in the cookie's signature.
