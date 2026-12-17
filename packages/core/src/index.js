/**
 * @leash/core — a small typed client for the Leash policy contract.
 *
 * Reads go through simulation (no fees, no signature). Writes are built,
 * simulated, signed with the given key, sent, and polled until final.
 */
import { Account, Address, BASE_FEE, Contract, Keypair, Networks, nativeToScVal, rpc, scValToNative, TransactionBuilder, xdr, } from "@stellar/stellar-sdk";
export const TESTNET = {
    rpcUrl: "https://soroban-testnet.stellar.org",
    passphrase: Networks.TESTNET,
    explorerTx: (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`,
};
/** Contract error codes, mirrored from contracts/leash-policy/src/lib.rs */
export const LEASH_ERRORS = {
    1: "InvalidAmount",
    2: "InvalidLimits",
    3: "Frozen",
    4: "MerchantNotAllowed",
    5: "RequestNotFound",
    6: "RequestNotPending",
    7: "InsufficientBalance",
};
export class LeashError extends Error {
    code;
    constructor(code, detail) {
        super(detail ? `${code}: ${detail}` : code);
        this.code = code;
    }
}
/** Token amounts use 7 decimals on Stellar. */
export const toUnits = (amount) => {
    const [whole, frac = ""] = String(amount).split(".");
    if (frac.length > 7)
        throw new LeashError("InvalidAmount", "more than 7 decimals");
    return BigInt(whole || "0") * 10000000n + BigInt(frac.padEnd(7, "0"));
};
export const fromUnits = (units) => {
    const neg = units < 0n;
    const abs = neg ? -units : units;
    const whole = abs / 10000000n;
    const frac = (abs % 10000000n).toString().padStart(7, "0").replace(/0+$/, "");
    return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
};
export class LeashClient {
    server;
    contract;
    passphrase;
    constructor(opts) {
        this.server = new rpc.Server(opts.rpcUrl ?? TESTNET.rpcUrl);
        this.contract = new Contract(opts.contractId);
        this.passphrase = opts.networkPassphrase ?? TESTNET.passphrase;
    }
    get contractId() {
        return this.contract.contractId();
    }
    // ---------- reads ----------
    async config() {
        return this.read("config");
    }
    async budgetStatus() {
        return this.read("budget_status");
    }
    async balance() {
        return this.read("balance");
    }
    async isMerchant(merchant) {
        return this.read("is_merchant", addr(merchant));
    }
    async request(id) {
        const raw = await this.read("request", u64(id));
        return { ...raw, status: enumTag(raw.status) };
    }
    // ---------- writes ----------
    /** Agent pays a merchant. `amount` is in token units (7 decimals). */
    async pay(agent, merchant, amount, memo) {
        const { result, txHash } = await this.write(agent, "pay", addr(merchant), nativeToScVal(amount, { type: "i128" }), nativeToScVal(memo, { type: "string" }));
        const tag = enumTag(result);
        if (tag === "Paid")
            return { kind: "paid", txHash };
        const requestId = BigInt(result[1]);
        return { kind: "needs_approval", requestId, txHash };
    }
    async approve(owner, id) {
        return (await this.write(owner, "approve", u64(id))).txHash;
    }
    async reject(owner, id) {
        return (await this.write(owner, "reject", u64(id))).txHash;
    }
    async setMerchant(owner, merchant, allowed) {
        return (await this.write(owner, "set_merchant", addr(merchant), nativeToScVal(allowed))).txHash;
    }
    async setFrozen(owner, frozen) {
        return (await this.write(owner, "set_frozen", nativeToScVal(frozen))).txHash;
    }
    // ---------- events ----------
    /** Contract events since `startLedger`, newest last. */
    async events(startLedger, kind) {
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
    async read(method, ...args) {
        // Simulation does not check the source account, so a throwaway one is enough.
        const source = new Account(Keypair.random().publicKey(), "0");
        const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.passphrase })
            .addOperation(this.contract.call(method, ...args))
            .setTimeout(30)
            .build();
        const sim = await this.server.simulateTransaction(tx);
        if (rpc.Api.isSimulationError(sim))
            throw toLeashError(sim.error);
        if (!sim.result)
            throw new LeashError("NoResult", method);
        return scValToNative(sim.result.retval);
    }
    async write(signer, method, ...args) {
        const account = await this.server.getAccount(signer.publicKey());
        const tx = new TransactionBuilder(account, {
            fee: BASE_FEE,
            networkPassphrase: this.passphrase,
        })
            .addOperation(this.contract.call(method, ...args))
            .setTimeout(60)
            .build();
        const sim = await this.server.simulateTransaction(tx);
        if (rpc.Api.isSimulationError(sim))
            throw toLeashError(sim.error);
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
// ---------- helpers ----------
const addr = (a) => new Address(a).toScVal();
const u64 = (n) => nativeToScVal(n, { type: "u64" });
const sym = (s) => xdr.ScVal.scvSymbol(s).toXDR("base64");
function enumTag(v) {
    // scValToNative renders unit enum variants as ["Tag"] and tuple variants as ["Tag", ...values].
    if (Array.isArray(v))
        return String(v[0]);
    return String(v);
}
function toLeashError(raw) {
    const m = raw.match(/Error\(Contract, #(\d+)\)/);
    if (m)
        return new LeashError(LEASH_ERRORS[Number(m[1])] ?? `Contract#${m[1]}`);
    return new LeashError("SimulationFailed", raw.slice(0, 400));
}
