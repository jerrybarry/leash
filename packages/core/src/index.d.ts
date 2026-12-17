/**
 * @leash/core — a small typed client for the Leash policy contract.
 *
 * Reads go through simulation (no fees, no signature). Writes are built,
 * simulated, signed with the given key, sent, and polled until final.
 */
import { Contract, Keypair, Networks, rpc } from "@stellar/stellar-sdk";
export declare const TESTNET: {
    rpcUrl: string;
    passphrase: Networks;
    explorerTx: (hash: string) => string;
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
export type PayOutcome = {
    kind: "paid";
    txHash: string;
} | {
    kind: "needs_approval";
    requestId: bigint;
    txHash: string;
};
/** Contract error codes, mirrored from contracts/leash-policy/src/lib.rs */
export declare const LEASH_ERRORS: Record<number, string>;
export declare class LeashError extends Error {
    code: string;
    constructor(code: string, detail?: string);
}
/** Token amounts use 7 decimals on Stellar. */
export declare const toUnits: (amount: string | number) => bigint;
export declare const fromUnits: (units: bigint) => string;
export interface LeashClientOptions {
    contractId: string;
    rpcUrl?: string;
    networkPassphrase?: string;
}
export declare class LeashClient {
    readonly server: rpc.Server;
    readonly contract: Contract;
    readonly passphrase: string;
    constructor(opts: LeashClientOptions);
    get contractId(): string;
    config(): Promise<LeashConfig>;
    budgetStatus(): Promise<BudgetStatus>;
    balance(): Promise<bigint>;
    isMerchant(merchant: string): Promise<boolean>;
    request(id: bigint): Promise<PaymentRequest>;
    /** Agent pays a merchant. `amount` is in token units (7 decimals). */
    pay(agent: Keypair, merchant: string, amount: bigint, memo: string): Promise<PayOutcome>;
    approve(owner: Keypair, id: bigint): Promise<string>;
    reject(owner: Keypair, id: bigint): Promise<string>;
    setMerchant(owner: Keypair, merchant: string, allowed: boolean): Promise<string>;
    setFrozen(owner: Keypair, frozen: boolean): Promise<string>;
    /** Contract events since `startLedger`, newest last. */
    events(startLedger: number, kind?: LeashEventKind): Promise<{
        latestLedger: number;
        events: {
            ledger: number;
            txHash: string;
            topics: any[];
            value: any;
        }[];
    }>;
    private read;
    private write;
}
export type LeashEventKind = "paid" | "approval_needed" | "approved" | "rejected" | "merchant" | "frozen";
