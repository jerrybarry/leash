/**
 * Scripted agent for the demo, no AI client needed.
 *
 *   1. Buys the weather (1 token): inside the rules, paid straight away.
 *   2. Tries to rent a GPU hour (8 tokens): over the 5-token cap, so the owner is
 *      asked on Telegram. Waits for the decision, then retries once approved.
 *   3. Prints the wallet's budget at the end.
 *
 * Env: LEASH_CONTRACT_ID, LEASH_AGENT_SECRET, DEMO_API_URL (default http://localhost:4021)
 */
import { Keypair } from "@stellar/stellar-sdk";
import { fromUnits, LeashClient, LeashX402, TESTNET, type FetchOutcome } from "@leash/core";

const api = process.env.DEMO_API_URL ?? "http://localhost:4021";
const leash = new LeashClient({ contractId: need("LEASH_CONTRACT_ID"), rpcUrl: process.env.STELLAR_RPC_URL });
const agent = Keypair.fromSecret(need("LEASH_AGENT_SECRET"));
const x402 = new LeashX402(leash, agent, { rpcUrl: process.env.STELLAR_RPC_URL });

console.log(`🐕 Leash wallet ${leash.contractId}\n`);

step("1. Weather (1 token, inside the rules)");
report(await x402.fetch(`${api}/weather?city=Lagos`, {}, "weather for Lagos"));

step("2. GPU hour (8 tokens, over the 5-token cap)");
let out = await x402.fetch(`${api}/gpu-hour`, {}, "rent a GPU hour");
report(out);

if (out.status === "needs_approval") {
  const id = BigInt(out.requestId);
  console.log("   Waiting for the owner on Telegram (up to 5 minutes)…");
  const deadline = Date.now() + 5 * 60_000;
  for (;;) {
    const r = await leash.request(id);
    if (r.status === "Approved") {
      console.log("   ✅ Owner approved. Retrying the request.");
      out = await x402.fetch(`${api}/gpu-hour`, {}, "rent a GPU hour");
      report(out);
      break;
    }
    if (r.status === "Rejected") {
      console.log("   ❌ Owner rejected. Nothing was paid.");
      break;
    }
    if (Date.now() > deadline) {
      console.log("   Timed out waiting. The request stays open; approve it and run again.");
      break;
    }
    await new Promise((res) => setTimeout(res, 5_000));
  }
}

step("3. Wallet after the demo");
const [b, bal] = await Promise.all([leash.budgetStatus(), leash.balance()]);
console.log(`   balance ${fromUnits(bal)} · spent today ${fromUnits(b.spent)} · left today ${fromUnits(b.remaining)}`);

function step(title: string) {
  console.log(`\n▶ ${title}`);
}

function report(o: FetchOutcome) {
  switch (o.status) {
    case "paid":
      console.log(`   💸 Paid ${o.amount}${o.viaPass ? " (owner-approved)" : ""}  ${o.txHash ? TESTNET.explorerTx(o.txHash) : ""}`);
      console.log(`   ← ${o.body.slice(0, 200)}`);
      break;
    case "needs_approval":
      console.log(`   ✋ Over the limit. Asked the owner (request #${o.requestId}).`);
      break;
    case "refused":
      console.log(`   ⛔ Refused: ${o.reason}`);
      break;
    case "ok":
      console.log(`   No payment needed (HTTP ${o.httpStatus}).`);
      break;
    case "payment_failed":
      console.log(`   ⚠️ Payment failed (HTTP ${o.httpStatus}): ${o.body.slice(0, 300)}`);
      break;
  }
}

function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing env ${name}. Run \`npm run deploy:testnet\` and \`set -a; source .env; set +a\`.`);
    process.exit(1);
  }
  return v;
}
