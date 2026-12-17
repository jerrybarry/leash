/**
 * @leash/core — typed client for the Leash wallet contract.
 *
 * Leash is a custom account: it holds the funds and the agent's ed25519 key
 * signs *for the wallet's address*. Agent calls (`pay`, `request_approval`) are
 * authorised through the wallet's `__check_auth`; owner calls are signed by
 * the owner's own key.
 */
import {
  Account,
  Address,
  authorizeEntry,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  nativeToScVal,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

export { LeashX402, type FetchOutcome } from "./x402.js";

export const TESTNET = {
  rpcUrl: "https://soroban-testnet.stellar.org",
  passphrase: Networks.TESTNET,
  caip2: "stellar:testnet",
  explorerTx: (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`,
};

export interface LeashConfig {
  owner: string;
  agent: Buffer;
  token: string;
  per_payment_cap: bigint;
  budget: bigint;
  window_secs: bigint;
  frozen: boolean;
}

export interface BudgetStatus {
  spent: bigint;
  remaining: bigint;
  window_started_at: bigint;
  resets_at: bigint;
}

export type RequestStatus = "Pending" | "Approved" | "Rejected";
export type RequestKind = "Payment" | "Pass";

export interface PaymentRequest {
  id: bigint;
  kind: RequestKind;
  merchant: string;
  amount: bigint;
  memo: string;
  created_at: bigint;
  status: RequestStatus;
}

export type PayOutcome =
  | { kind: "paid"; txHash: string }
  | { kind: "needs_approval"; requestId: bigint; txHash: string };

export type SpendCheck =
  | { kind: "allowed" }
  | { kind: "allowed_by_pass" }
  | { kind: "needs_approval" }
  | { kind: "refused"; reason: string };

/** Contract error codes, mirrored from contracts/leash-policy/src/lib.rs */
export const LEASH_ERRORS: Record<number, string> = {
  1: "InvalidAmount",
  2: "InvalidLimits",
  3: "Frozen",
  4: "MerchantNotAllowed",
  5: "RequestNotFound",
  6: "RequestNotPending",
  7: "InsufficientBalance",
  8: "OverLimit",
  9: "UnsupportedAuthContext",
  10: "NotAgent",
};

export class LeashError extends Error {
  constructor(
    public code: string,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

/** Token amounts use 7 decimals on Stellar. */
export const toUnits = (amount: string | number): bigint => {
  const [whole, frac = ""] = String(amount).split(".");
  if (frac.length > 7) throw new LeashError("InvalidAmount", "more than 7 decimals");
  return BigInt(whole || "0") * 10_000_000n + BigInt(frac.padEnd(7, "0"));
};
export const fromUnits = (units: bigint): string => {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
};

// ---------------- Signing for the wallet ----------------

/** The signature value Leash's `__check_auth` expects (`AgentSignature`). */
export function agentSignatureScVal(agent: Keypair, payload: Uint8Array): xdr.ScVal {
  const signature = agent.sign(Buffer.from(payload));
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("public_key"),
      val: xdr.ScVal.scvBytes(agent.rawPublicKey()),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("signature"),
      val: xdr.ScVal.scvBytes(signature),
    }),
  ]);
}

/** Signs an auth entry on behalf of the Leash wallet with the agent's key. */
export function signAsWallet(
  entry: xdr.SorobanAuthorizationEntry,
  agent: Keypair,
  walletId: string,
  validUntilLedger: number,
  passphrase: string,
): Promise<xdr.SorobanAuthorizationEntry> {
  return authorizeEntry(
    entry,
    async (_preimage: unknown, payload: Uint8Array) => ({
      signatureScVal: agentSignatureScVal(agent, payload),
      address: walletId,
    }),
    validUntilLedger,
    passphrase,
    walletId,
  );
}

/** Signs the entry if it is the wallet's; leaves any other entry untouched. */
async function signIfWallet(
  entry: xdr.SorobanAuthorizationEntry,
  agent: Keypair,
  walletId: string,
  validUntilLedger: number,
  passphrase: string,
): Promise<xdr.SorobanAuthorizationEntry> {
  try {
    return await signAsWallet(entry, agent, walletId, validUntilLedger, passphrase);
  } catch (err) {
    if (/no credential node for address/.test(String(err))) return entry;
    throw err;
  }
}

// ---------------- Client ----------------

export interface LeashClientOptions {
  contractId: string;
  rpcUrl?: string;
  networkPassphrase?: string;
}

export class LeashClient {
  readonly server: rpc.Server;
  readonly contract: Contract;
  readonly passphrase: string;

  constructor(opts: LeashClientOptions) {
    this.server = new rpc.Server(opts.rpcUrl ?? TESTNET.rpcUrl);
    this.contract = new Contract(opts.contractId);
    this.passphrase = opts.networkPassphrase ?? TESTNET.passphrase;
  }

  get contractId(): string {
    return this.contract.contractId();
  }

  // ---------- reads ----------

  config(): Promise<LeashConfig> {
    return this.read("config");
  }
  budgetStatus(): Promise<BudgetStatus> {
    return this.read("budget_status");
  }
  balance(): Promise<bigint> {
    return this.read("balance");
  }
  /** The wallet token's symbol, e.g. "native" (XLM) or "USDC". */
  async tokenSymbol(): Promise<string> {
    const { token } = await this.config();
    const source = new Account(Keypair.random().publicKey(), "0");
    const tx = this.buildTx(source, new Contract(token).call("symbol"));
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim) || !sim.result) return "token";
    const sym = String(scValToNative(sim.result.retval));
    return sym === "native" ? "XLM" : sym;
  }
  isMerchant(merchant: string): Promise<boolean> {
    return this.read("is_merchant", addr(merchant));
  }
  async request(id: bigint): Promise<PaymentRequest> {
    const raw = await this.read<Record<string, unknown>>("request", u64(id));
    return {
      ...(raw as unknown as PaymentRequest),
      kind: enumTag(raw.kind) as RequestKind,
      status: enumTag(raw.status) as RequestStatus,
    };
  }
  async check(merchant: string, amount: bigint): Promise<SpendCheck> {
    const raw = await this.read<unknown>("check", addr(merchant), i128(amount));
    switch (enumTag(raw)) {
      case "Allowed":
        return { kind: "allowed" };
      case "AllowedByPass":
        return { kind: "allowed_by_pass" };
      case "NeedsApproval":
        return { kind: "needs_approval" };
      default: {
        const code = Number((raw as unknown[])[1]);
        return { kind: "refused", reason: LEASH_ERRORS[code] ?? `Contract#${code}` };
      }
    }
  }

  // ---------- agent writes (authorised through the wallet) ----------

  async pay(agent: Keypair, merchant: string, amount: bigint, memo: string): Promise<PayOutcome> {
    const { result, txHash } = await this.agentInvoke(agent, "pay", addr(merchant), i128(amount), str(memo));
    if (enumTag(result) === "Paid") return { kind: "paid", txHash };
    return { kind: "needs_approval", requestId: BigInt((result as unknown[])[1] as bigint), txHash };
  }

  async requestApproval(agent: Keypair, merchant: string, amount: bigint, memo: string) {
    const { result, txHash } = await this.agentInvoke(
      agent,
      "request_approval",
      addr(merchant),
      i128(amount),
      str(memo),
    );
    return { requestId: BigInt(result as bigint), txHash };
  }

  // ---------- owner writes ----------

  approve(owner: Keypair, id: bigint) {
    return this.ownerInvoke(owner, "approve", u64(id));
  }
  reject(owner: Keypair, id: bigint) {
    return this.ownerInvoke(owner, "reject", u64(id));
  }
  setMerchant(owner: Keypair, merchant: string, allowed: boolean) {
    return this.ownerInvoke(owner, "set_merchant", addr(merchant), nativeToScVal(allowed));
  }
  setFrozen(owner: Keypair, frozen: boolean) {
    return this.ownerInvoke(owner, "set_frozen", nativeToScVal(frozen));
  }

  // ---------- events ----------

  async events(startLedger: number, kind?: LeashEventKind) {
    const topics = kind ? [[sym("leash"), sym(kind), "*"]] : undefined;
    const res = await this.server.getEvents({
      startLedger,
      filters: [{ type: "contract", contractIds: [this.contractId], ...(topics ? { topics } : {}) }],
      limit: 100,
    });
    return {
      latestLedger: res.latestLedger,
      events: res.events.map((e) => ({
        ledger: e.ledger,
        txHash: e.txHash,
        topics: e.topic.map((t) => scValToNative(t)),
        value: scValToNative(e.value),
      })),
    };
  }

  // ---------- internals ----------

  private async read<T>(method: string, ...args: xdr.ScVal[]): Promise<T> {
    // Simulation does not check the source account, so a throwaway one is enough.
    const source = new Account(Keypair.random().publicKey(), "0");
    const tx = this.buildTx(source, this.contract.call(method, ...args));
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw toLeashError(sim.error);
    if (!sim.result) throw new LeashError("NoResult", method);
    return scValToNative(sim.result.retval) as T;
  }

  /** Owner calls: the owner's G account is the transaction source and signs it. */
  private async ownerInvoke(owner: Keypair, method: string, ...args: xdr.ScVal[]) {
    const account = await this.server.getAccount(owner.publicKey());
    const tx = this.buildTx(account, this.contract.call(method, ...args));
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw toLeashError(sim.error);
    return (await this.submit(rpc.assembleTransaction(tx, sim).build(), owner)).txHash;
  }

  /**
   * Agent calls: the agent's G account pays the fee, and the agent signs the
   * wallet's auth entry so the call passes `__check_auth`.
   */
  private async agentInvoke(agent: Keypair, method: string, ...args: xdr.ScVal[]) {
    const account = await this.server.getAccount(agent.publicKey());
    const seq = account.sequenceNumber();

    // 1. Record which authorisations the call needs.
    const recorded = await this.server.simulateTransaction(
      this.buildTx(new Account(agent.publicKey(), seq), this.contract.call(method, ...args)),
    );
    if (rpc.Api.isSimulationError(recorded)) throw toLeashError(recorded.error);

    // 2. Sign the wallet's entries with the agent key.
    const until = (await this.server.getLatestLedger()).sequence + 60;
    const auth = await Promise.all(
      (recorded.result?.auth ?? []).map((e) =>
        signIfWallet(e, agent, this.contractId, until, this.passphrase),
      ),
    );

    // 3. Re-simulate with real signatures so __check_auth runs and the footprint is right.
    const op = Operation.invokeContractFunction({
      contract: this.contractId,
      function: method,
      args,
      auth,
    });
    const tx = this.buildTx(new Account(agent.publicKey(), seq), op);
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw toLeashError(sim.error);
    return this.submit(rpc.assembleTransaction(tx, sim).build(), agent);
  }

  private buildTx(source: Account, op: xdr.Operation) {
    return new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(op)
      .setTimeout(60)
      .build();
  }

  private async submit(tx: ReturnType<TransactionBuilder["build"]>, signer: Keypair) {
    tx.sign(signer);
    const sent = await this.server.sendTransaction(tx);
    if (sent.status === "ERROR") {
      throw new LeashError("SendFailed", sent.errorResult?.toXDR("base64"));
    }
    const final = await this.server.pollTransaction(sent.hash, { attempts: 30 });
    if (final.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new LeashError("TxFailed", `${final.status} ${sent.hash}`);
    }
    const result = final.returnValue ? scValToNative(final.returnValue) : undefined;
    return { result, txHash: sent.hash };
  }
}

export type LeashEventKind =
  | "paid"
  | "approval_needed"
  | "approved"
  | "rejected"
  | "merchant"
  | "frozen";

// ---------- helpers ----------

const addr = (a: string) => new Address(a).toScVal();
const u64 = (n: bigint) => nativeToScVal(n, { type: "u64" });
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const str = (s: string) => nativeToScVal(s, { type: "string" });
const sym = (s: string) => xdr.ScVal.scvSymbol(s).toXDR("base64");

/** scValToNative renders enum variants as ["Tag"] or ["Tag", ...values]. */
export function enumTag(v: unknown): string {
  return Array.isArray(v) ? String(v[0]) : String(v);
}

export function toLeashError(raw: string): LeashError {
  const m = raw.match(/Error\(Contract, #(\d+)\)/);
  if (m) return new LeashError(LEASH_ERRORS[Number(m[1])] ?? `Contract#${m[1]}`);
  return new LeashError("SimulationFailed", raw.slice(0, 400));
}
