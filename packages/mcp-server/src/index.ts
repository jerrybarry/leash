#!/usr/bin/env node
/**
 * Leash MCP server.
 *
 * Gives an AI agent (Claude Code, Cursor, any MCP client) a wallet it can
 * spend from, but only through the Leash policy contract. The agent's key can
 * call `pay` and nothing else; the contract decides whether a payment goes out
 * now, waits for the owner's approval, or is refused.
 *
 * Env:
 *   LEASH_CONTRACT_ID   the deployed policy contract (C...)
 *   LEASH_AGENT_SECRET  the agent's secret key (S...); testnet only
 *   STELLAR_RPC_URL     optional, defaults to public testnet RPC
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Keypair } from "@stellar/stellar-sdk";
import { z } from "zod";
import { fromUnits, LeashClient, LeashError, TESTNET, toUnits } from "@leash/core";

const contractId = need("LEASH_CONTRACT_ID");
const agent = Keypair.fromSecret(need("LEASH_AGENT_SECRET"));
const leash = new LeashClient({ contractId, rpcUrl: process.env.STELLAR_RPC_URL });

const server = new McpServer({ name: "leash", version: "0.1.0" });

server.registerTool(
  "leash_status",
  {
    title: "Wallet status",
    description:
      "Show the agent wallet's balance, what it has spent in the current budget window, " +
      "how much is left, and the spending rules. Call this before paying for anything.",
    inputSchema: {},
  },
  async () =>
    run(async () => {
      const [cfg, budget, balance] = await Promise.all([
        leash.config(),
        leash.budgetStatus(),
        leash.balance(),
      ]);
      return {
        wallet: contractId,
        balance: fromUnits(balance),
        frozen: cfg.frozen,
        per_payment_cap: fromUnits(cfg.per_payment_cap),
        budget: fromUnits(cfg.budget),
        spent_this_window: fromUnits(budget.spent),
        remaining_this_window: fromUnits(budget.remaining),
        window_resets_at: new Date(Number(budget.resets_at) * 1000).toISOString(),
      };
    }),
);

server.registerTool(
  "leash_check_merchant",
  {
    title: "Is this merchant approved?",
    description: "Check whether the owner has approved a merchant address for payments.",
    inputSchema: { merchant: z.string().describe("Stellar address (G... or C...)") },
  },
  async ({ merchant }) => run(async () => ({ merchant, approved: await leash.isMerchant(merchant) })),
);

server.registerTool(
  "leash_pay",
  {
    title: "Pay a merchant",
    description:
      "Pay an approved merchant from the agent wallet. If the amount is over the per-payment " +
      "cap or the remaining budget, the payment is held and the owner is asked to approve it; " +
      "you get a request id back and should tell the user it is waiting for approval. " +
      "Payments to merchants the owner has not approved are refused.",
    inputSchema: {
      merchant: z.string().describe("Merchant's Stellar address"),
      amount: z.string().regex(/^\d+(\.\d{1,7})?$/).describe("Amount in tokens, e.g. \"0.25\""),
      memo: z.string().max(64).describe("What the payment is for, shown to the owner"),
    },
  },
  async ({ merchant, amount, memo }) =>
    run(async () => {
      const out = await leash.pay(agent, merchant, toUnits(amount), memo);
      return out.kind === "paid"
        ? { status: "paid", amount, merchant, tx: TESTNET.explorerTx(out.txHash) }
        : {
            status: "waiting_for_owner_approval",
            request_id: out.requestId.toString(),
            amount,
            merchant,
            tx: TESTNET.explorerTx(out.txHash),
          };
    }),
);

server.registerTool(
  "leash_check_request",
  {
    title: "Check a held payment",
    description: "See whether the owner has approved or rejected a held payment.",
    inputSchema: { request_id: z.string().regex(/^\d+$/) },
  },
  async ({ request_id }) =>
    run(async () => {
      const r = await leash.request(BigInt(request_id));
      return {
        request_id,
        status: r.status.toLowerCase(),
        amount: fromUnits(BigInt(r.amount)),
        merchant: r.merchant,
        memo: r.memo,
      };
    }),
);

// TODO(day 6–7): leash_fetch — call an HTTP endpoint and settle an x402 / MPP
// payment challenge through the policy contract. See README "Roadmap".

await server.connect(new StdioServerTransport());

// ---------- helpers ----------

function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing env ${name}. See README "How to run".`);
    process.exit(1);
  }
  return v;
}

async function run(fn: () => Promise<unknown>) {
  try {
    const data = await fn();
    return { content: [{ type: "text" as const, text: JSON.stringify(data, bigintSafe, 2) }] };
  } catch (err) {
    const msg =
      err instanceof LeashError
        ? explain(err.code) ?? err.message
        : err instanceof Error
          ? err.message
          : String(err);
    return { isError: true, content: [{ type: "text" as const, text: msg }] };
  }
}

function explain(code: string): string | undefined {
  return {
    MerchantNotAllowed:
      "Refused: the owner has not approved this merchant. Ask the user to add it in Leash first.",
    Frozen: "Refused: the owner has frozen this wallet.",
    InsufficientBalance: "Refused: the wallet does not have enough funds.",
    InvalidAmount: "Refused: the amount must be greater than zero.",
    RequestNotFound: "No held payment with that id.",
  }[code];
}

function bigintSafe(_k: string, v: unknown) {
  return typeof v === "bigint" ? v.toString() : v;
}
