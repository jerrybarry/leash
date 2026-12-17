/**
 * Paying for x402 APIs from a Leash wallet.
 *
 * Flow for one request:
 *   1. Call the URL. Not 402? Return the response; nothing is paid.
 *   2. Read the payment challenge and pick the Stellar option in the wallet's token.
 *   3. Ask the wallet (`check`) whether that payment fits the rules *before* signing:
 *        allowed / allowed_by_pass → sign and retry with the payment header
 *        needs_approval            → open an approval request; owner decides on Telegram
 *        refused                   → stop and say why
 *   4. The facilitator settles a plain token `transfer` from the wallet. The wallet's
 *      `__check_auth` applies the same rules again on-chain, so a client that skips
 *      step 3 still can't overspend.
 */
import { Keypair, MuxedAccount, StrKey, xdr } from "@stellar/stellar-sdk";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequirements } from "@x402/core/types";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { fromUnits, LeashClient, signAsWallet } from "./index.js";

export type FetchOutcome =
  | { status: "ok"; httpStatus: number; body: string }
  | {
      status: "paid";
      httpStatus: number;
      body: string;
      amount: string;
      merchant: string;
      txHash?: string;
      viaPass: boolean;
    }
  | { status: "needs_approval"; requestId: string; amount: string; merchant: string; txHash: string }
  | { status: "refused"; reason: string; amount?: string; merchant?: string }
  | { status: "payment_failed"; httpStatus: number; body: string; amount: string; merchant: string };

export interface LeashX402Options {
  rpcUrl?: string;
}

export class LeashX402 {
  private readonly http: x402HTTPClient;

  constructor(
    private readonly leash: LeashClient,
    private readonly agent: Keypair,
    opts: LeashX402Options = {},
  ) {
    const walletId = leash.contractId;
    // The x402 Stellar client signs the token transfer's auth entry for `address`.
    // Our `authorizeEntry` signs it as the Leash wallet using the agent's key.
    const signer = {
      address: walletId,
      signAuthEntry: async () => {
        throw new Error("Leash signs through authorizeEntry");
      },
      authorizeEntry: (
        entry: xdr.SorobanAuthorizationEntry,
        _signer: unknown,
        validUntilLedger: number,
        passphrase: string,
      ) => signAsWallet(entry, agent, walletId, validUntilLedger, passphrase),
    };
    const scheme = new ExactStellarScheme(
      signer as unknown as ConstructorParameters<typeof ExactStellarScheme>[0],
      opts.rpcUrl ? { url: opts.rpcUrl } : undefined,
    );
    // The x402 client's own spend controls only allow well-known tokens and cap them
    // at $1. Leash enforces the owner's rules on-chain (and fetch() only picks options
    // in the wallet's token), so the client-side controls are turned off here.
    this.http = new x402HTTPClient(
      x402Client.fromConfig({
        schemes: [{ network: "stellar:*", client: scheme }],
        spendControls: false,
      }),
    );
  }

  async fetch(url: string, init: RequestInit = {}, memo?: string): Promise<FetchOutcome> {
    const first = await fetch(url, init);
    if (first.status !== 402) {
      return { status: "ok", httpStatus: first.status, body: await first.text() };
    }

    const challengeBody = await first.json().catch(() => undefined);
    const required = this.http.getPaymentRequiredResponse((h) => first.headers.get(h), challengeBody);
    const { token } = await this.leash.config();
    const option = required.accepts.find(
      (a: PaymentRequirements) =>
        a.scheme === "exact" && String(a.network).startsWith("stellar:") && a.asset === token,
    );
    if (!option) {
      return {
        status: "refused",
        reason: "This API doesn't accept payment in the wallet's token on Stellar.",
      };
    }

    const amountUnits = BigInt(option.amount);
    const amount = fromUnits(amountUnits);
    const merchant = baseAccount(option.payTo);

    const check = await this.leash.check(merchant, amountUnits);
    if (check.kind === "refused") {
      return { status: "refused", reason: check.reason, amount, merchant };
    }
    if (check.kind === "needs_approval") {
      const note = (memo ?? `x402 ${new URL(url).pathname}`).slice(0, 64);
      const { requestId, txHash } = await this.leash.requestApproval(this.agent, merchant, amountUnits, note);
      return { status: "needs_approval", requestId: requestId.toString(), amount, merchant, txHash };
    }

    const payload = await this.http.createPaymentPayload({ ...required, accepts: [option] });
    const paymentHeaders = this.http.encodePaymentSignatureHeader(payload);
    const second = await fetch(url, {
      ...init,
      headers: { ...headersToObject(init.headers), ...paymentHeaders },
    });
    const body = await second.text();
    if (!second.ok) {
      return { status: "payment_failed", httpStatus: second.status, body: body.slice(0, 2000), amount, merchant };
    }

    let txHash: string | undefined;
    try {
      txHash = this.http.getPaymentSettleResponse((h) => second.headers.get(h)).transaction;
    } catch {
      // Some servers don't return a settlement header; the payment still went through.
    }
    return {
      status: "paid",
      httpStatus: second.status,
      body,
      amount,
      merchant,
      txHash,
      viaPass: check.kind === "allowed_by_pass",
    };
  }
}

/** Rules apply to the underlying account of a muxed (M...) address. */
function baseAccount(address: string): string {
  return StrKey.isValidMed25519PublicKey(address)
    ? MuxedAccount.fromAddress(address, "0").baseAccount().accountId()
    : address;
}

function headersToObject(h: RequestInit["headers"]): Record<string, string> {
  if (!h) return {};
  if (h instanceof Headers) return Object.fromEntries(h.entries());
  if (Array.isArray(h)) return Object.fromEntries(h);
  return { ...(h as Record<string, string>) };
}
