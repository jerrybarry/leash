#!/usr/bin/env node
/**
 * Leash MCP server.
 *
 * Gives an AI agent (Claude Code, Cursor, any MCP client) a wallet it can spend
 * from, but only inside the rules its owner set on-chain. The agent's key can
 * only sign payments *as the Leash wallet*, and the wallet's `__check_auth`
 * enforces the rules on every one.
 *
 * Env:
 *   LEASH_CONTRACT_ID   the Leash wallet contract (C...)
 *   LEASH_AGENT_SECRET  the agent's secret key (S...); testnet only
 *   LEASH_RPC_URL     optional, defaults to public testnet RPC
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Keypair } from "@stellar/stellar-sdk";
import { z } from "zod";
import { fromUnits, LeashClient, LeashError, LeashX402, TESTNET, toUnits } from "@leash/core";

const contractId = need("LEASH_CONTRACT_ID");
const agent = Keypair.fromSecret(need("LEASH_AGENT_SECRET"));
const rpcUrl = process.env.LEASH_RPC_URL;
const leash = new LeashClient({ contractId, rpcUrl });
const x402 = new LeashX402(leash, agent, { rpcUrl });

const server = new McpServer({ name: "leash", version: "0.2.0" });

server.registerTool(
  "leash_status",
  {
    title: "Wallet status",
    description:
      "Show the Leash wallet's balance, what it has spent in the current budget window, " +
      "how much is left, and the rules. Check this before paying for anything.",
    inputSchema: {},
  },
  async () =>
    run(async () => {
      const [cfg, budget, balance, symbol] = await Promise.all([
        leash.config(),
        leash.budgetStatus(),
        leash.balance(),
        leash.tokenSymbol(),
      ]);
      return {
        wallet: contractId,
        token: symbol,
        token_contract: cfg.token,
        note: `All amounts are in ${symbol}.`,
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
  "leash_fetch",
  {
    title: "Call a paid API (x402)",
    description:
      "Make an HTTP request. If the API asks for payment (HTTP 402, x402 protocol), pay it " +
      "from the Leash wallet when the owner's rules allow it. If the price is over the " +
      "limit, the owner is asked on Telegram and you get a request id: tell the user it is " +
      "waiting for approval, then call leash_check_request, and once it is approved call " +
      "leash_fetch again with the same URL. Payments to merchants the owner hasn't approved " +
      "are refused.",
    inputSchema: {
      url: z.string().url(),
      method: z.enum(["GET", "POST"]).default("GET"),
      body: z.string().optional().describe("JSON body for POST requests"),
      memo: z.string().max(64).optional().describe("What this is for, shown to the owner"),
    },
  },
  async ({ url, method, body, memo }) =>
    run(async () => {
      const init: RequestInit =
        method === "POST"
          ? { method, body, headers: { "content-type": "application/json" } }
          : { method };
      const out = await x402.fetch(url, init, memo);
      switch (out.status) {
        case "ok":
          return { status: "ok_no_payment_needed", http_status: out.httpStatus, body: clip(out.body) };
        case "paid":
          return {
            status: "paid",
            amount: out.amount,
            merchant: out.merchant,
            approved_by_owner: out.viaPass,
            tx: out.txHash ? TESTNET.explorerTx(out.txHash) : undefined,
            http_status: out.httpStatus,
            body: clip(out.body),
          };
        case "needs_approval":
          return {
            status: "waiting_for_owner_approval",
            request_id: out.requestId,
            amount: out.amount,
            merchant: out.merchant,
            next: "Tell the user. When leash_check_request says approved, call leash_fetch again.",
          };
        case "refused":
          return { status: "refused", reason: explain(out.reason) ?? out.reason, amount: out.amount };
        case "payment_failed":
          return { status: "payment_failed", http_status: out.httpStatus, body: clip(out.body) };
      }
    }),
);

server.registerTool(
  "leash_pay",
  {
    title: "Send a payment",
    description:
      "Send tokens from the Leash wallet to an approved merchant (not for x402 APIs; use " +
      "leash_fetch for those). Over the limit, the payment is held for the owner's approval " +
      "and sent automatically once approved.",
    inputSchema: {
      merchant: z.string().describe("Merchant's Stellar address"),
      amount: z.string().regex(/^\d+(\.\d{1,7})?$/).describe('Amount in tokens, e.g. "0.25"'),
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
  "leash_check_request",
  {
    title: "Check a held payment",
    description: "See whether the owner has approved or rejected a payment that was over the limit.",
    inputSchema: { request_id: z.string().regex(/^\d+$/) },
  },
  async ({ request_id }) =>
    run(async () => {
      const r = await leash.request(BigInt(request_id));
      return {
        request_id,
        status: r.status.toLowerCase(),
        kind: r.kind === "Pass" ? "retry_paid_api" : "payment",
        amount: fromUnits(BigInt(r.amount)),
        merchant: r.merchant,
        memo: r.memo,
        next:
          r.status === "Approved" && r.kind === "Pass"
            ? "Approved: call leash_fetch again with the same URL within the hour."
            : r.status === "Approved"
              ? "Approved: the payment has been sent."
              : undefined,
      };
    }),
);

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
        ? (explain(err.code) ?? err.message)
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
    OverLimit: "Over the wallet's limits. Use leash_fetch or leash_pay, which ask the owner.",
    NotAgent: "This agent key is no longer allowed to use the wallet.",
  }[code];
}

function clip(s: string) {
  return s.length > 4000 ? s.slice(0, 4000) + "…" : s;
}

function bigintSafe(_k: string, v: unknown) {
  return typeof v === "bigint" ? v.toString() : v;
}
