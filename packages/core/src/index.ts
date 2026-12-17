/**
 * @leash/core — a small typed client for the Leash policy contract.
 *
 * Reads go through simulation (no fees, no signature). Writes are built,
 * simulated, signed with the given key, sent, and polled until final.
 */
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  nativeToScVal,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

export const TESTNET = {
  rpcUrl: "https://soroban-testnet.stellar.org",
  passphrase: Networks.TESTNET,
  explorerTx: (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`,
};

export interface LeashConfig {
  owner: string;
  agent: string;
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

export interface PaymentRequest {
  id: bigint;
  merchant: string;
  amount: bigint;
  memo: string;
  created_at: bigint;
  status: RequestStatus;
}

export type PayOutcome =
  | { kind: "paid"; txHash: string }
  | { kind: "needs_approval"; requestId: bigint; txHash: string };

/** Contract error codes, mirrored from contracts/leash-policy/src/lib.rs */
export const LEASH_ERRORS: Record<number, string> = {
  1: "InvalidAmount",
  2: "InvalidLimits",
  3: "Frozen",
  4: "MerchantNotAllowed",
  5: "RequestNotFound",
  6: "RequestNotPending",
  7: "InsufficientBalance",
};

export class LeashError extends Error {
  constructor(public code: string, detail?: string) {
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

  async config(): Promise<LeashConfig> {
    return this.read("config");
  }
  async budgetStatus(): Promise<BudgetStatus> {
    return this.read("budget_status");
  }
  async balance(): Promise<bigint> {
    return this.read("balance");
  }
  async isMerchant(merchant: string): Promise<boolean> {
    return this.read("is_merchant", addr(merchant));
  }
  async request(id: bigint): Promise<PaymentRequest> {
    const raw = await this.read<Record<string, unknown>>("request", u64(id));
    return { ...(raw as unknown as PaymentRequest), status: enumTag(raw.status) as RequestStatus };
  }

  // ---------- writes ----------

  /** Agent pays a merchant. `amount` is in token units (7 decimals). */
  async pay(agent: Keypair, merchant: string, amount: bigint, memo: string): Promise<PayOutcome> {
    const { result, txHash } = await this.write(
      agent,
      "pay",
      addr(merchant),
      nativeToScVal(amount, { type: "i128" }),
      nativeToScVal(memo, { type: "string" }),
    );
    const tag = enumTag(result);
    if (tag === "Paid") return { kind: "paid", txHash };
    const requestId = BigInt((result as unknown[])[1] as bigint);
    return { kind: "needs_approval", requestId, txHash };
  }

  async approve(owner: Keypair, id: bigint) {
    return (await this.write(owner, "approve", u64(id))).txHash;
  }
  async reject(owner: Keypair, id: bigint) {
    return (await this.write(owner, "reject", u64(id))).txHash;
  }
  async setMerchant(owner: Keypair, merchant: string, allowed: boolean) {
    return (await this.write(owner, "set_merchant", addr(merchant), nativeToScVal(allowed))).txHash;
  }
  async setFrozen(owner: Keypair, frozen: boolean) {
    return (await this.write(owner, "set_frozen", nativeToScVal(frozen))).txHash;
  }

  // ---------- events ----------

  /** Contract events since `startLedger`, newest last. */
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
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw toLeashError(sim.error);
    if (!sim.result) throw new LeashError("NoResult", method);
    return scValToNative(sim.result.retval) as T;
  }

  private async write(signer: Keypair, method: string, ...args: xdr.ScVal[]) {
    const account = await this.server.getAccount(signer.publicKey());
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.passphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(60)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw toLeashError(sim.error);
    const prepared = rpc.assembleTransaction(tx, sim).build();
    prepared.sign(signer);

    const sent = await this.server.sendTransaction(prepared);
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
const sym = (s: string) => xdr.ScVal.scvSymbol(s).toXDR("base64");

function enumTag(v: unknown): string {
  // scValToNative renders unit enum variants as ["Tag"] and tuple variants as ["Tag", ...values].
  if (Array.isArray(v)) return String(v[0]);
  return String(v);
}

function toLeashError(raw: string): LeashError {
  const m = raw.match(/Error\(Contract, #(\d+)\)/);
  if (m) return new LeashError(LEASH_ERRORS[Number(m[1])] ?? `Contract#${m[1]}`);
  return new LeashError("SimulationFailed", raw.slice(0, 400));
}
