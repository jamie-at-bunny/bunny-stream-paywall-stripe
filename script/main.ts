import * as BunnySDK from "npm:@bunny.net/edgescript-sdk@0.13.0";
import process from "node:process";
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
    RESEND_API_KEY: z.string().min(1),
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

async function hmac(secret: string, message: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

// Compare two strings without leaking where they differ.
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function redirect(location: string) {
  return new Response(null, { status: 303, headers: { Location: location } });
}

const watchUrl = (sessionId: string) =>
  `${env.SITE_URL}/watch?session_id=${encodeURIComponent(sessionId)}`;

// ---------------------------------------------------------------------------
// Stripe Checkout
// ---------------------------------------------------------------------------

const CheckoutSession = z.object({
  id: z.string(),
  payment_status: z.enum(["paid", "unpaid", "no_payment_required"]),
  customer_details: z.object({ email: z.email().nullable() }).nullable(),
});

async function stripe<T>(schema: z.ZodType<T>, path: string, body?: URLSearchParams) {
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
    body,
  });
  if (!response.ok) throw new Error(`Stripe returned ${response.status}`);
  return schema.parse(await response.json());
}

async function startCheckout() {
  const session = await stripe(
    CheckoutSession.extend({ url: z.url() }),
    "checkout/sessions",
    new URLSearchParams({
      mode: "payment",
      "line_items[0][price]": env.STRIPE_PRICE_ID,
      "line_items[0][quantity]": "1",
      // Makes Stripe the merchant of record, so it handles the tax on this sale.
      "managed_payments[enabled]": "true",
      // {CHECKOUT_SESSION_ID} is a literal string. Stripe swaps in the real ID.
      success_url: `${env.SITE_URL}/watch?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${env.SITE_URL}/`,
    }),
  );
  return redirect(session.url);
}

// The charge comes back inside the session, so one request answers both
// "was it paid?" and "was it refunded?".
const SessionWithCharge = CheckoutSession.extend({
  payment_intent: z
    .object({ latest_charge: z.object({ refunded: z.boolean() }).nullable() })
    .nullable(),
});

// The session ID is the access key. Anyone can type one into a URL, so every
// visit asks Stripe whether that session was paid and not refunded since.
async function isPaid(id: string | null) {
  if (!id?.startsWith("cs_")) return false;
  try {
    const session = await stripe(
      SessionWithCharge,
      `checkout/sessions/${encodeURIComponent(id)}?expand[]=payment_intent.latest_charge`,
    );
    const refunded = session.payment_intent?.latest_charge?.refunded ?? false;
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
// The watch page, built per request so the signed URL is never cached
// ---------------------------------------------------------------------------

async function watch(url: URL) {
  if (!(await isPaid(url.searchParams.get("session_id")))) return redirect("/");

  const page = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Watch: Edge Scripting from scratch</title>
    <link rel="stylesheet" href="/styles.css" />
  </head>
  <body>
    <main class="wide">
      <h1>Edge Scripting from scratch</h1>
      <iframe
        src="${await signedEmbedUrl()}"
        title="Edge Scripting from scratch"
        allow="accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture"
        allowfullscreen
      ></iframe>
      <p>Bookmark this page to watch again. The link is in your email too.</p>
    </main>
  </body>
</html>`;

  return new Response(page, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}

// ---------------------------------------------------------------------------
// Stripe webhook: emails every buyer their watch link
// ---------------------------------------------------------------------------

async function sendLink(to: string, sessionId: string) {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      to,
      subject: "Your video is ready",
      text: `Thanks for buying. Watch any time, on any device, at ${watchUrl(sessionId)}`,
    }),
  });
  if (!response.ok) throw new Error(`Email provider returned ${response.status}`);
}

const StripeEvent = z.object({
  type: z.string(),
  data: z.object({ object: z.unknown() }),
});

async function stripeWebhook(request: Request) {
  // The signature covers the exact raw body, so don't parse it first.
  const payload = await request.text();
  const header = request.headers.get("stripe-signature") ?? "";

  const timestamp = header.match(/t=(\d+)/)?.[1] ?? "";
  const signatures = [...header.matchAll(/v1=([a-f0-9]+)/g)].map((m) => m[1]);
  const expected = await hmac(env.STRIPE_WEBHOOK_SECRET, `${timestamp}.${payload}`);

  const fresh = Math.abs(Date.now() / 1000 - Number(timestamp)) < 300;
  const genuine = signatures.some((signature) => safeEqual(signature, expected));
  if (!fresh || !genuine) return new Response("Invalid signature", { status: 400 });

  try {
    const event = StripeEvent.parse(JSON.parse(payload));
    if (event.type === "checkout.session.completed") {
      const session = CheckoutSession.parse(event.data.object);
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
    if (route === "GET /watch") return watch(url);
    if (route === "POST /webhooks/stripe") return stripeWebhook(request);

    return request;
  });
