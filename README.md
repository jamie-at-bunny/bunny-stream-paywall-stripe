![Sell a video with Stripe Checkout, built on bunny.net.](.github/cover.png)

# Selling videos with Bunny Stream and Stripe

A paywall for a single video with no app server, no user accounts, and no database. One Edge Script sits in front of a static site. Bunny Stream won't play the video without a signed token, and the script won't sign that token until Stripe confirms the payment.

This is the finished project from the tutorial **Selling videos with Bunny Stream and Stripe**.

## How it works

- **Bunny Stream** hosts the video and refuses to play it without a signed token.
- **Bunny Storage** serves the static sales and watch pages behind a Pull Zone.
- **An Edge Script** runs as middleware on that Pull Zone. It creates the Checkout Session, checks each visit to the watch page with Stripe, uses `HTMLRewriter` to fill in the player with a signed URL, and emails the buyer their watch link.
- **Stripe Checkout** collects the money. With Managed Payments on, Stripe is the merchant of record and handles the tax on sales in the countries it covers.

The Checkout Session ID is the access key. Stripe sends the buyer to `/watch.html?session_id=cs_...` after paying, and on every visit, the script asks Stripe whether that session is paid. The same link goes out by email, so it works on any device. Anyone with the link can watch, which is the tradeoff for needing no accounts and no database. A full refund switches the link off.

The script is the only component that holds secrets.

## What's in the repo

| Path | What it is |
| --- | --- |
| `public/index.html` | The sales page. The buy button is a plain form that posts to `/buy`. |
| `public/watch.html` | The watch page, with an empty player the script fills in. |
| `script/main.ts` | The Edge Script: routes, Stripe, the watch page gate, and the webhook. |
| `.env.example` | Every environment variable the script needs. |

## Routes

| Route | What the script does |
| --- | --- |
| `POST /buy` | Creates a Checkout Session and redirects to Stripe. |
| `/watch.html?session_id=...` | Asks Stripe if the session is paid and not fully refunded, then lets the request through to the static page and sets the player's `src` to a freshly signed URL on the way out. Anything else goes back to the sales page. |
| `POST /webhooks/stripe` | Verifies Stripe's signature and emails the watch link on `checkout.session.completed`. |

## Set it up

You'll need a [bunny.net](https://bunny.net) account with the bunny.net CLI installed, a Stripe account in test mode with the [Stripe CLI](https://docs.stripe.com/stripe-cli), and a [Lettermint](https://lettermint.co) project API token (or a key for any other email provider, such as [Resend](https://resend.com)).

### 1. Lock the video

Upload your video to a Stream library. Under **Stream > your library > Security**, turn on **embed view token authentication** and **CDN token authentication**, copy the **Token authentication key**, and add your site's hostname to **Allowed domains**.

The embed token only guards the player page. CDN token authentication signs the playlist and MP4 URLs behind it, which would otherwise work for anyone who copied them. It covers every direct URL in the library, thumbnails and previews included, so a Stream thumbnail used as a poster image on a public page returns a 403. Both switches from the CLI:

```bash
bunny stream libraries security update <library> --embed-token --cdn-token
```

To read the token authentication key from the CLI instead of the dashboard:

```bash
bunny stream libraries security show <library> --show-secret
```

### 2. Publish the sales page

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

Open **Settings > Managed Payments** in the Stripe Dashboard and accept its terms. Managed Payments makes Stripe the merchant of record, so Stripe calculates, collects, and remits the tax in the countries it covers. It needs API version `2025-03-31.basil` or later, and the Stripe SDK the script imports sends a newer one with every request. To handle the tax yourself, remove the `managed_payments` line from `startCheckout` in `script/main.ts`.

Create a restricted API key with write access to Checkout Sessions and read access to PaymentIntents and Charges. The script reads the charge to spot refunds.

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

Scaffold a middleware script project, then create the script on bunny.net from inside the project folder. `--no-pull-zone` stops the CLI from creating a second Pull Zone, since the script belongs on the site's:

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

If the client hooks don't run, the routes don't either and no error tells you. You can check the setting under the Pull Zone's **General > Origin**.

### 5. Set the variables and deploy

Set each variable from `.env.example`, using `--secret` for the secrets:

```bash
bunny scripts env set SITE_URL https://sites-video-shop-<suffix>.b-cdn.net
```

```bash
bunny scripts env set STRIPE_SECRET_KEY rk_test_... --secret
```

Or fill in a local `.env` and push it in one go:

```bash
bunny scripts env push --all --secrets STRIPE_SECRET_KEY,STRIPE_WEBHOOK_SECRET,STREAM_TOKEN_KEY,LETTERMINT_PROJECT_TOKEN
```

Deploy it:

```bash
bunny scripts deploy <file>
```

## Check it works

Buy the video with Stripe's test card, `4242 4242 4242 4242`. You should land on the watch page with the video playing, and the same link should turn up in your inbox. Open it in a private window and it plays there too.

Then try to get in without paying:

```bash
curl -I "https://<your-site>/watch.html?session_id=cs_test_made_up"
```

That should send you back to `/` with a `303`. The bare player URL, `https://player.mediadelivery.net/embed/{library_id}/{video_id}`, should give you a `403`.

If the watch page loads with an empty player for anyone, **Run script before cache** is off on the Pull Zone. If the player shows a 403 after you've paid, check `STREAM_TOKEN_KEY` and `STREAM_VIDEO_ID`.

## What this leaves out

- **Sharing.** Anyone with the link can watch. I'm fine with that for a £29 workshop, and a full refund turns the link off.
- **Downloads.** Someone determined can still save the video. Look at MediaCage Enterprise DRM if that matters for what you sell.
- **Stripe outages.** Every visit checks with Stripe, so the watch page goes down when Stripe does.
- **Duplicate emails.** Stripe sometimes sends a webhook twice, so a buyer might get two emails.
- **Tax in every country.** Managed Payments covers 80-plus countries. Stripe Tax can handle the rest.
- **A catalog.** Selling several videos needs a price and video ID for each, plus a check that the session bought the video being watched.
