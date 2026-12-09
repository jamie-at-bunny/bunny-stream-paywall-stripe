import * as BunnySDK from "npm:@bunny.net/edgescript-sdk@0.13.0";
import process from "node:process";
import { Lettermint } from "npm:lettermint@3";
import Stripe from "npm:stripe@23";
import * as z from "npm:zod@4";

// Parsed at startup, so a missing secret stops the script on its first run
// with the variable's name in the error.
const env = z
  .object({
    SITE_URL: z.url(),
    STRIPE_SECRET_KEY: z.string().regex(/^(sk|rk)_/),
    STRIPE_PRICE_ID: z.string().startsWith("price_"),
    STRIPE_WEBHOOK_SECRET: z.string().startsWith("whsec_"),
    STREAM_LIBRARY_ID: z.string().min(1),
    STREAM_VIDEO_ID: z.string().min(1),
    STREAM_TOKEN_KEY: z.string().min(1),
    LETTERMINT_PROJECT_TOKEN: z.string().startsWith("lm_"),
    EMAIL_FROM: z.string().min(1),
  })
  .parse(process.env);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

const toHex = (buffer: ArrayBuffer) =>
  [...new Uint8Array(buffer)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

async function sha256(input: string) {
  return toHex(await crypto.subtle.digest("SHA-256", encoder.encode(input)));
}

function redirect(location: string) {
  return new Response(null, { status: 303, headers: { Location: location } });
}

const watchUrl = (sessionId: string) =>
  `${env.SITE_URL}/watch.html?session_id=${encodeURIComponent(sessionId)}`;

// ---------------------------------------------------------------------------
// Stripe Checkout
// ---------------------------------------------------------------------------

const stripe = new Stripe(env.STRIPE_SECRET_KEY, {
  httpClient: Stripe.createFetchHttpClient(),
});

async function startCheckout() {
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    line_items: [{ price: env.STRIPE_PRICE_ID, quantity: 1 }],
    // Makes Stripe the merchant of record, so it handles the tax on this sale.
    managed_payments: { enabled: true },
    // {CHECKOUT_SESSION_ID} is a literal string. Stripe swaps in the real ID.
    success_url: `${env.SITE_URL}/watch.html?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${env.SITE_URL}/`,
  });
  return redirect(session.url ?? "/");
}

// The session ID is the access key. Anyone can type one into a URL, so every
// visit asks Stripe whether that session was paid and not refunded since.
// The charge comes back inside the session, so one request answers both.
async function isPaid(id: string | null) {
  if (!id?.startsWith("cs_")) return false;
  try {
    const session = await stripe.checkout.sessions.retrieve(id, {
      expand: ["payment_intent.latest_charge"],
    });
    const intent = session.payment_intent;
    const charge = typeof intent === "object" ? intent?.latest_charge : null;
    const refunded = typeof charge === "object" && charge?.refunded === true;
    return session.payment_status === "paid" && !refunded;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The signed Bunny Stream player URL
// ---------------------------------------------------------------------------

async function signedEmbedUrl() {
  const expires = Math.floor(Date.now() / 1000) + 60 * 60 * 4;
  const token = await sha256(
    env.STREAM_TOKEN_KEY + env.STREAM_VIDEO_ID + expires,
  );
  return (
    `https://player.mediadelivery.net/embed/` +
    `${env.STREAM_LIBRARY_ID}/${env.STREAM_VIDEO_ID}` +
    `?token=${token}&expires=${expires}`
  );
}

// ---------------------------------------------------------------------------
// The watch page: a static file, gated on the way in and signed on the way out
// ---------------------------------------------------------------------------

async function gateWatchPage(request: Request, url: URL) {
  if (!(await isPaid(url.searchParams.get("session_id")))) return redirect("/");

  // HTMLRewriter can only read uncompressed HTML, so ask for the page as it is.
  const headers = new Headers(request.headers);
  headers.set("Accept-Encoding", "identity");
  return new Request(request, { headers });
}

async function signWatchPage(response: Response) {
  const src = await signedEmbedUrl();
  const page = new HTMLRewriter()
    .on("iframe#player", {
      element(player) {
        player.setAttribute("src", src);
      },
    })
    .transform(response);

  const headers = new Headers(page.headers);
  headers.set("Cache-Control", "private, no-store");
  return new Response(page.body, { status: page.status, headers });
}

// ---------------------------------------------------------------------------
// Stripe webhook: emails every buyer their watch link
// ---------------------------------------------------------------------------

const lettermint = new Lettermint({ sendingToken: env.LETTERMINT_PROJECT_TOKEN });

async function sendLink(to: string, sessionId: string) {
  await lettermint.emails.send({
    from: env.EMAIL_FROM,
    to: [to],
    subject: "Your video is ready",
    text: `Thanks for buying. Watch any time, on any device, at ${watchUrl(sessionId)}`,
  });
}

const webCrypto = Stripe.createSubtleCryptoProvider();

async function stripeWebhook(request: Request) {
  let event: Stripe.Event;
  try {
    // The signature covers the exact raw body, so pass the text as it arrived.
    event = await stripe.webhooks.constructEventAsync(
      await request.text(),
      request.headers.get("stripe-signature") ?? "",
      env.STRIPE_WEBHOOK_SECRET,
      undefined,
      webCrypto,
    );
  } catch {
    return new Response("Invalid signature", { status: 400 });
  }

  try {
    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      const email = session.customer_details?.email;
      if (session.payment_status === "paid" && email) {
        await sendLink(email, session.id);
      }
    }
    return new Response("ok");
  } catch (error) {
    console.error("webhook failed", error);
    // A 500 tells Stripe to deliver the event again later.
    return new Response("Try again", { status: 500 });
  }
}

// ---------------------------------------------------------------------------
// The middleware. Client hooks run on every request, cache hit or miss.
// ---------------------------------------------------------------------------

BunnySDK.net.http
  .servePullZone({ url: env.SITE_URL })
  .onClientRequest(async ({ request }) => {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;

    if (route === "POST /buy") return startCheckout();
    if (route === "POST /webhooks/stripe") return stripeWebhook(request);
    if (url.pathname === "/watch.html") return gateWatchPage(request, url);

    return request;
  })
  .onClientResponse(async ({ request, response }) => {
    const isWatchPage = new URL(request.url).pathname === "/watch.html";
    if (!isWatchPage || response.status !== 200) return response;

    return signWatchPage(response);
  });
