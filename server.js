import "dotenv/config";
import express from "express";
import crypto from "crypto";

const {
  PORT = 8888,
  PAYPAL_CLIENT_ID,
  PAYPAL_CLIENT_SECRET,
  PAYPAL_ENV = "sandbox", // "sandbox" or "live"
} = process.env;

if (!PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) {
  console.error(
    "Missing PAYPAL_CLIENT_ID or PAYPAL_CLIENT_SECRET. Set them in .env or Railway variables."
  );
  process.exit(1);
}

const PAYPAL_API_BASE =
  PAYPAL_ENV === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";

const app = express();
app.use(express.json());
app.use(express.static("public"));
app.set("view engine", "ejs");

// ----------------------------------------------------------------------------
// Access token cache (in-memory)
//   PayPal access tokens are valid for ~9 hours. We cache and refresh with a
//   small safety margin.
// ----------------------------------------------------------------------------
let tokenCache = { token: null, expiresAt: 0 };

async function getAccessToken() {
  const now = Date.now();
  if (tokenCache.token && tokenCache.expiresAt - 60_000 > now) {
    return tokenCache.token;
  }

  const auth = Buffer.from(
    `${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`
  ).toString("base64");

  const res = await fetch(`${PAYPAL_API_BASE}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`OAuth failed: ${res.status} ${text}`);
  }

  const data = await res.json();
  tokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  };
  return tokenCache.token;
}

// ----------------------------------------------------------------------------
// Persistence stub
//   Replace these with your DB (Postgres, etc.) in production.
//   Right now we keep things in memory for demo purposes.
// ----------------------------------------------------------------------------
const savedTokens = new Map(); // customerId -> [{ paymentMethodToken, last4, brand }]

async function savePaymentMethod({ paymentMethodToken, customerId, card }) {
  const list = savedTokens.get(customerId) || [];
  list.push({
    paymentMethodToken,
    last4: card?.last_digits,
    brand: card?.brand,
    savedAt: new Date().toISOString(),
  });
  savedTokens.set(customerId, list);
  console.log(
    `[vault] Saved payment method ${paymentMethodToken} for customer ${customerId}`
  );
}

// ----------------------------------------------------------------------------
// Routes
// ----------------------------------------------------------------------------

// Render the checkout page, injecting the client ID so we never hard-code it.
app.get("/", (_req, res) => {
  res.render("index", {
    clientId: PAYPAL_CLIENT_ID,
    env: PAYPAL_ENV,
  });
});

// Health check (Railway uses this; also handy for uptime monitors)
app.get("/healthz", (_req, res) => res.json({ ok: true, env: PAYPAL_ENV }));

/**
 * Step 1: Create a Vault Setup Token with 3D Secure contingency.
 *
 * The card object is intentionally empty — the JS SDK's CardFields component
 * fills it in client-side via PayPal-hosted iframes (so we stay out of PCI
 * scope). The `verification_method: SCA_ALWAYS` line is what triggers 3DS.
 *
 * Optionally, the client can pass a `customerId` to attach the new card to
 * an existing PayPal-generated customer.
 */
app.post("/api/vault/setup-token", async (req, res) => {
  try {
    const accessToken = await getAccessToken();
    const requestId = crypto.randomUUID();

    const body = {
      payment_source: {
        card: {
          verification_method: "SCA_ALWAYS", // SCA_ALWAYS or SCA_WHEN_REQUIRED
          experience_context: {
            // Where the buyer returns after the 3DS challenge.
            // Even though CardFields handles the modal in the browser,
            // PayPal still requires these for SCA flows.
            return_url: `${req.protocol}://${req.get("host")}/return`,
            cancel_url: `${req.protocol}://${req.get("host")}/cancel`,
          },
        },
      },
    };

    // Returning payer: attach the new card to an existing customer
    if (req.body?.customerId) {
      body.customer = { id: req.body.customerId };
    }

    const r = await fetch(`${PAYPAL_API_BASE}/v3/vault/setup-tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "PayPal-Request-Id": requestId,
      },
      body: JSON.stringify(body),
    });

    const data = await r.json();
    if (!r.ok) {
      console.error("[setup-token] error", r.status, data);
      return res.status(r.status).json(data);
    }
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Step 2: Exchange the setup token for a permanent payment token.
 *
 * After the SDK's onApprove fires, the front-end POSTs the vaultSetupToken
 * here. We swap it for a payment_token + customer.id, both of which we
 * persist for future charges.
 */
app.post("/api/vault/payment-token", async (req, res) => {
  try {
    const { vaultSetupToken } = req.body;
    if (!vaultSetupToken) {
      return res.status(400).json({ error: "vaultSetupToken is required" });
    }

    const accessToken = await getAccessToken();
    const requestId = crypto.randomUUID();

    const r = await fetch(`${PAYPAL_API_BASE}/v3/vault/payment-tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "PayPal-Request-Id": requestId,
      },
      body: JSON.stringify({
        payment_source: {
          token: { id: vaultSetupToken, type: "SETUP_TOKEN" },
        },
      }),
    });

    const data = await r.json();
    if (!r.ok) {
      console.error("[payment-token] error", r.status, data);
      return res.status(r.status).json(data);
    }

    const paymentMethodToken = data.id;
    const customerId = data.customer?.id;
    const card = data.payment_source?.card;
    // 3DS / SCA results live here. Fields are optional — only present when the
    // issuer / scheme actually returned something for them.
    const authResult = card?.authentication_result || null;

    await savePaymentMethod({ paymentMethodToken, customerId, card });

    // We deliberately don't echo the raw paymentMethodToken back. The
    // doc warns against exposing it client-side.
    res.json({
      ok: true,
      customerId,
      card: card
        ? { brand: card.brand, last4: card.last_digits }
        : null,
      // 3DS / SCA outcome from the server-side exchange. The shape:
      //   {
      //     liability_shift: "POSSIBLE" | "NO" | "UNKNOWN" | "YES",
      //     three_d_secure: {
      //       enrollment_status: "Y" | "N" | "U" | "B" | ...,
      //       authentication_status: "Y" | "N" | "U" | "A" | "C" | "R" | ...,
      //       authentication_flow?: "FRICTIONLESS" | "CHALLENGE",
      //       acs_transaction_id?: "...",
      //       authentication_id?: "...",
      //     }
      //   }
      authenticationResult: authResult,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Optional: List a customer's saved payment methods (server-side only).
 * In a real app you'd authenticate this and never expose token IDs to the UI.
 */
app.get("/api/vault/payment-methods/:customerId", async (req, res) => {
  try {
    const { customerId } = req.params;
    const accessToken = await getAccessToken();

    const r = await fetch(
      `${PAYPAL_API_BASE}/v3/vault/payment-tokens?customer_id=${encodeURIComponent(
        customerId
      )}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "PayPal-Request-Id": crypto.randomUUID(),
        },
      }
    );

    const data = await r.json();
    if (!r.ok) return res.status(r.status).json(data);

    // Strip raw token IDs before returning to the browser.
    const safe = (data.payment_tokens || []).map((t) => ({
      brand: t.payment_source?.card?.brand,
      last4: t.payment_source?.card?.last_digits,
      // Use your own opaque ID here in production:
      ref: crypto.createHash("sha256").update(t.id).digest("hex").slice(0, 16),
    }));
    res.json({ customerId, methods: safe });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3DS return / cancel landing pages (the CardFields modal usually closes
// before these fire, but PayPal still requires the URLs)
app.get("/return", (_req, res) => res.send("3DS verification complete."));
app.get("/cancel", (_req, res) => res.send("3DS verification cancelled."));

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `[boot] Server listening on 0.0.0.0:${PORT} [PayPal env: ${PAYPAL_ENV}]`
  );
  console.log(
    `[boot] Healthcheck available at /healthz`
  );
});

// Fail loud if something crashes the process post-boot
process.on("uncaughtException", (err) => {
  console.error("[fatal] uncaughtException:", err);
});
process.on("unhandledRejection", (err) => {
  console.error("[fatal] unhandledRejection:", err);
});
