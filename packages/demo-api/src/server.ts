/**
 * A tiny paid API for demoing Leash, using the x402 protocol on Stellar testnet.
 *
 *   GET /weather?city=Lagos   costs 1 token  (inside the demo agent's limits)
 *   GET /gpu-hour             costs 8 tokens (over the 5-token cap → needs the owner)
 *
 * It runs its own x402 facilitator in-process (from @x402/stellar), so the demo
 * needs no outside service. Set FACILITATOR_URL to use a hosted facilitator instead.
 *
 * Env (written by `npm run deploy:testnet`):
 *   DEMO_MERCHANT        address that receives payments
 *   LEASH_TOKEN          token contract the API charges in
 *   FACILITATOR_SECRET   funded testnet key that submits settlements and pays their fees
 *   PORT                 default 4021
 */
import express from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient, type FacilitatorClient } from "@x402/core/server";
import { x402Facilitator } from "@x402/core/facilitator";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme as StellarServerScheme } from "@x402/stellar/exact/server";
import { ExactStellarScheme as StellarFacilitatorScheme } from "@x402/stellar/exact/facilitator";

const NETWORK = "stellar:testnet" as const;
const merchant = need("DEMO_MERCHANT");
const token = need("LEASH_TOKEN");
const port = Number(process.env.PORT ?? 4021);
const rpcConfig = process.env.STELLAR_RPC_URL ? { url: process.env.STELLAR_RPC_URL } : undefined;

function facilitatorClient(): FacilitatorClient {
  if (process.env.FACILITATOR_URL) {
    return new HTTPFacilitatorClient({ url: process.env.FACILITATOR_URL });
  }
  const signer = createEd25519Signer(need("FACILITATOR_SECRET"), NETWORK);
  const facilitator = new x402Facilitator().register(
    NETWORK,
    new StellarFacilitatorScheme([signer], {
      rpcConfig,
      // A smart-account payer runs its own __check_auth, so settlement costs a little
      // more than a plain account's. Allow up to 0.2 XLM.
      maxTransactionFeeStroops: 2_000_000,
    }),
  );
  return {
    verify: (payload, requirements) => facilitator.verify(payload, requirements),
    settle: (payload, requirements) => facilitator.settle(payload, requirements),
    getSupported: async () =>
      facilitator.getSupported() as unknown as Awaited<ReturnType<FacilitatorClient["getSupported"]>>,
  };
}

const price = (tokens: number) => ({
  asset: token,
  amount: String(BigInt(Math.round(tokens * 1e7))),
  extra: { areFeesSponsored: true },
});

const resourceServer = new x402ResourceServer(facilitatorClient()).register(
  NETWORK,
  new StellarServerScheme(),
);

const app = express();

app.get("/", (_req, res) => {
  res.json({
    name: "Leash demo API",
    paid_endpoints: {
      "GET /weather?city=Lagos": "1 token",
      "GET /gpu-hour": "8 tokens",
    },
    pays_to: merchant,
  });
});

app.use(
  paymentMiddleware(
    {
      "GET /weather": {
        accepts: { scheme: "exact", network: NETWORK, payTo: merchant, price: price(1) },
        description: "Current weather for a city",
        mimeType: "application/json",
      },
      "GET /gpu-hour": {
        accepts: { scheme: "exact", network: NETWORK, payTo: merchant, price: price(8) },
        description: "One hour of (pretend) GPU time",
        mimeType: "application/json",
      },
    },
    resourceServer,
  ),
);

app.get("/weather", (req, res) => {
  const city = String(req.query.city ?? "Lagos");
  res.json({ city, temp_c: 29, sky: "partly cloudy", humidity: 0.74, source: "leash-demo" });
});

app.get("/gpu-hour", (_req, res) => {
  res.json({ job_id: `gpu-${Date.now()}`, gpu: "H100 (pretend)", minutes: 60, status: "provisioned" });
});

app.listen(port, () => {
  console.log(`Leash demo API on http://localhost:${port}`);
  console.log(`  /weather  → 1 token   /gpu-hour → 8 tokens   paid to ${merchant}`);
});

function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing env ${name}. Run \`npm run deploy:testnet\` and \`set -a; source .env; set +a\`.`);
    process.exit(1);
  }
  return v;
}
