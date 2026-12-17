#![no_std]
//! # Leash
//!
//! A wallet for AI agents with spending rules enforced on-chain.
//!
//! Leash is a Soroban **custom account**. It holds the funds at its own address,
//! and the agent's ed25519 key is its only spending signer. Every authorisation
//! the agent signs passes through [`__check_auth`](LeashPolicy::__check_auth),
//! which applies the owner's rules:
//!
//! * **Approved merchants only.** Transfers to any other address are refused.
//! * **Per-payment cap** and **budget per window** (a day by default).
//! * **Over the limit?** The agent asks the owner. An approved request either
//!   pays immediately (`pay`) or grants a one-time pass for that exact merchant
//!   and amount, so an x402 payment can be retried and settle (`request_approval`).
//! * **Freeze switch** that stops all spending.
//! * The agent can authorise **only** token transfers of the configured token and
//!   the wallet's own `pay` / `request_approval`. Token approvals, contract
//!   deployments and calls to any other contract are refused.
//!
//! Because x402 on Stellar settles a plain SEP-41 `transfer(from, to, amount)`
//! authorised by the payer, any standard x402 facilitator can settle a payment
//! from a Leash wallet, and the rules still apply.
//!
//! Note: `__check_auth` emits no events, because x402 facilitators reject a
//! payment whose simulation emits anything other than the token's `transfer`.

use soroban_sdk::{
    auth::{Context, ContractContext, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    panic_with_error, symbol_short, token, Address, BytesN, Env, MuxedAddress, String, Symbol,
    TryFromVal, Vec,
};

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;
/// How long an approved one-time pass stays usable.
pub const PASS_TTL_SECS: u64 = 3_600;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
    InvalidLimits = 2,
    Frozen = 3,
    MerchantNotAllowed = 4,
    RequestNotFound = 5,
    RequestNotPending = 6,
    InsufficientBalance = 7,
    /// Inside the rules except for size: ask the owner.
    OverLimit = 8,
    /// The agent tried to authorise something other than a payment.
    UnsupportedAuthContext = 9,
    /// Signed by a key that isn't the agent's.
    NotAgent = 10,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub owner: Address,
    /// The agent's ed25519 public key.
    pub agent: BytesN<32>,
    pub token: Address,
    pub per_payment_cap: i128,
    pub budget: i128,
    pub window_secs: u64,
    pub frozen: bool,
}

/// Signature the agent attaches to its authorisations.
/// Field names match the map the Stellar SDKs build for ed25519 signers.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentSignature {
    pub public_key: BytesN<32>,
    pub signature: BytesN<64>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RequestKind {
    /// Approving sends the payment from the wallet straight away.
    Payment,
    /// Approving grants a one-time pass for this merchant and amount (x402 retry).
    Pass,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RequestStatus {
    Pending,
    Approved,
    Rejected,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentRequest {
    pub id: u64,
    pub kind: RequestKind,
    pub merchant: Address,
    pub amount: i128,
    pub memo: String,
    pub created_at: u64,
    pub status: RequestStatus,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PayOutcome {
    Paid,
    NeedsApproval(u64),
}

/// Result of a dry-run check, for clients deciding what to do before paying.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SpendCheck {
    Allowed,
    /// Allowed because the owner approved this exact payment.
    AllowedByPass,
    NeedsApproval,
    Refused(u32),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BudgetStatus {
    pub spent: i128,
    pub remaining: i128,
    pub window_started_at: u64,
    pub resets_at: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    WindowStart,
    Spent,
    NextRequestId,
    Merchant(Address),
    Request(u64),
    /// One-time pass: (merchant, amount) -> expiry timestamp.
    Pass(Address, i128),
}

// ---------------- Events (never emitted from __check_auth) ----------------

#[contractevent(topics = ["leash", "paid"])]
pub struct Paid {
    #[topic]
    pub merchant: Address,
    pub amount: i128,
    pub memo: String,
}

#[contractevent(topics = ["leash", "approval_needed"])]
pub struct ApprovalNeeded {
    #[topic]
    pub request_id: u64,
    pub kind: RequestKind,
    pub merchant: Address,
    pub amount: i128,
    pub memo: String,
}

#[contractevent(topics = ["leash", "approved"])]
pub struct Approved {
    #[topic]
    pub request_id: u64,
    pub merchant: Address,
    pub amount: i128,
}

#[contractevent(topics = ["leash", "rejected"])]
pub struct Rejected {
    #[topic]
    pub request_id: u64,
}

#[contractevent(topics = ["leash", "merchant"])]
pub struct MerchantSet {
    #[topic]
    pub merchant: Address,
    pub allowed: bool,
}

#[contractevent(topics = ["leash", "frozen"])]
pub struct FrozenSet {
    pub frozen: bool,
}

#[contract]
pub struct LeashPolicy;

#[contractimpl]
impl LeashPolicy {
    pub fn __constructor(
        env: Env,
        owner: Address,
        agent: BytesN<32>,
        token: Address,
        per_payment_cap: i128,
        budget: i128,
        window_secs: u64,
    ) {
        check_limits(&env, per_payment_cap, budget, window_secs);
        let s = env.storage().instance();
        s.set(
            &DataKey::Config,
            &Config {
                owner,
                agent,
                token,
                per_payment_cap,
                budget,
                window_secs,
                frozen: false,
            },
        );
        s.set(&DataKey::WindowStart, &env.ledger().timestamp());
        s.set(&DataKey::Spent, &0i128);
        s.set(&DataKey::NextRequestId, &1u64);
    }

    // ---------------- Agent (authorised through __check_auth) ----------------

    /// Pay a merchant directly from the wallet. Over the limit, the payment is
    /// held and the owner is asked; approving sends it.
    pub fn pay(env: Env, merchant: Address, amount: i128, memo: String) -> PayOutcome {
        env.current_contract_address().require_auth();
        bump(&env);
        let cfg = config(&env);
        match spend(&env, &cfg, &merchant, amount) {
            Ok(()) => {
                transfer_out(&env, &cfg, &merchant, amount);
                Paid {
                    merchant,
                    amount,
                    memo,
                }
                .publish(&env);
                PayOutcome::Paid
            }
            Err(Error::OverLimit) => PayOutcome::NeedsApproval(open_request(
                &env,
                RequestKind::Payment,
                merchant,
                amount,
                memo,
            )),
            Err(e) => panic_with_error!(&env, e),
        }
    }

    /// Ask the owner to allow one over-limit payment (used before retrying an
    /// x402 request). Approved merchants only.
    pub fn request_approval(env: Env, merchant: Address, amount: i128, memo: String) -> u64 {
        env.current_contract_address().require_auth();
        bump(&env);
        let cfg = config(&env);
        if cfg.frozen {
            panic_with_error!(&env, Error::Frozen);
        }
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        if !is_allowed(&env, &merchant) {
            panic_with_error!(&env, Error::MerchantNotAllowed);
        }
        open_request(&env, RequestKind::Pass, merchant, amount, memo)
    }

    // ---------------- Owner ----------------

    pub fn approve(env: Env, request_id: u64) {
        let cfg = config(&env);
        cfg.owner.require_auth();
        bump(&env);
        let mut req = pending_request(&env, request_id);
        match req.kind {
            RequestKind::Payment => {
                transfer_out(&env, &cfg, &req.merchant, req.amount);
                let spent = roll_window(&env, &cfg);
                set_spent(&env, spent.saturating_add(req.amount));
            }
            RequestKind::Pass => {
                let key = DataKey::Pass(req.merchant.clone(), req.amount);
                let expires = env.ledger().timestamp() + PASS_TTL_SECS;
                env.storage().persistent().set(&key, &expires);
                env.storage()
                    .persistent()
                    .extend_ttl(&key, DAY_IN_LEDGERS, DAY_IN_LEDGERS);
            }
        }
        req.status = RequestStatus::Approved;
        save_request(&env, &req);
        Approved {
            request_id,
            merchant: req.merchant,
            amount: req.amount,
        }
        .publish(&env);
    }

    pub fn reject(env: Env, request_id: u64) {
        let cfg = config(&env);
        cfg.owner.require_auth();
        bump(&env);
        let mut req = pending_request(&env, request_id);
        req.status = RequestStatus::Rejected;
        save_request(&env, &req);
        Rejected { request_id }.publish(&env);
    }

    pub fn set_merchant(env: Env, merchant: Address, allowed: bool) {
        config(&env).owner.require_auth();
        bump(&env);
        let key = DataKey::Merchant(merchant.clone());
        if allowed {
            env.storage().persistent().set(&key, &true);
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        } else {
            env.storage().persistent().remove(&key);
        }
        MerchantSet { merchant, allowed }.publish(&env);
    }

    pub fn set_limits(env: Env, per_payment_cap: i128, budget: i128, window_secs: u64) {
        let mut cfg = config(&env);
        cfg.owner.require_auth();
        check_limits(&env, per_payment_cap, budget, window_secs);
        cfg.per_payment_cap = per_payment_cap;
        cfg.budget = budget;
        cfg.window_secs = window_secs;
        save_config(&env, &cfg);
    }

    pub fn set_agent(env: Env, agent: BytesN<32>) {
        let mut cfg = config(&env);
        cfg.owner.require_auth();
        cfg.agent = agent;
        save_config(&env, &cfg);
    }

    pub fn set_frozen(env: Env, frozen: bool) {
        let mut cfg = config(&env);
        cfg.owner.require_auth();
        cfg.frozen = frozen;
        save_config(&env, &cfg);
        FrozenSet { frozen }.publish(&env);
    }

    pub fn withdraw(env: Env, to: Address, amount: i128) {
        let cfg = config(&env);
        cfg.owner.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        transfer_out(&env, &cfg, &to, amount);
        bump(&env);
    }

    // ---------------- Views ----------------

    pub fn config(env: Env) -> Config {
        config(&env)
    }

    pub fn is_merchant(env: Env, merchant: Address) -> bool {
        is_allowed(&env, &merchant)
    }

    /// Would a payment of `amount` to `merchant` go through right now?
    pub fn check(env: Env, merchant: Address, amount: i128) -> SpendCheck {
        let cfg = config(&env);
        if cfg.frozen {
            return SpendCheck::Refused(Error::Frozen as u32);
        }
        if amount <= 0 {
            return SpendCheck::Refused(Error::InvalidAmount as u32);
        }
        if pass_valid(&env, &merchant, amount) {
            return SpendCheck::AllowedByPass;
        }
        if !is_allowed(&env, &merchant) {
            return SpendCheck::Refused(Error::MerchantNotAllowed as u32);
        }
        let (_, spent) = current_window(&env, &cfg, env.ledger().timestamp());
        if within_limits(&cfg, spent, amount) {
            SpendCheck::Allowed
        } else {
            SpendCheck::NeedsApproval
        }
    }

    pub fn budget_status(env: Env) -> BudgetStatus {
        let cfg = config(&env);
        let (start, spent) = current_window(&env, &cfg, env.ledger().timestamp());
        BudgetStatus {
            spent,
            remaining: (cfg.budget - spent).max(0),
            window_started_at: start,
            resets_at: start + cfg.window_secs,
        }
    }

    pub fn request(env: Env, request_id: u64) -> PaymentRequest {
        env.storage()
            .persistent()
            .get(&DataKey::Request(request_id))
            .unwrap_or_else(|| panic_with_error!(&env, Error::RequestNotFound))
    }

    pub fn balance(env: Env) -> i128 {
        let cfg = config(&env);
        token::Client::new(&env, &cfg.token).balance(&env.current_contract_address())
    }
}

#[contractimpl]
impl CustomAccountInterface for LeashPolicy {
    type Signature = AgentSignature;
    type Error = Error;

    #[allow(non_snake_case)]
    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: AgentSignature,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Error> {
        let cfg = config(&env);
        if signature.public_key != cfg.agent {
            return Err(Error::NotAgent);
        }
        env.crypto().ed25519_verify(
            &signature.public_key,
            &signature_payload.into(),
            &signature.signature,
        );
        if cfg.frozen {
            return Err(Error::Frozen);
        }

        let me = env.current_contract_address();
        for ctx in auth_contexts.iter() {
            let Context::Contract(c) = ctx else {
                return Err(Error::UnsupportedAuthContext);
            };
            if c.contract == me {
                // The wallet's own agent entry points apply the rules themselves.
                if c.fn_name == symbol_short!("pay")
                    || c.fn_name == Symbol::new(&env, "request_approval")
                {
                    continue;
                }
                return Err(Error::UnsupportedAuthContext);
            }
            if c.contract == cfg.token && c.fn_name == symbol_short!("transfer") {
                let (to, amount) = parse_transfer(&env, &c, &me)?;
                spend(&env, &cfg, &to, amount)?;
                continue;
            }
            return Err(Error::UnsupportedAuthContext);
        }
        bump(&env);
        Ok(())
    }
}

// ---------------- Rules ----------------

/// Applies every rule to one outgoing payment and records it if allowed.
/// Emits nothing (it runs inside `__check_auth`).
fn spend(env: &Env, cfg: &Config, merchant: &Address, amount: i128) -> Result<(), Error> {
    if cfg.frozen {
        return Err(Error::Frozen);
    }
    if amount <= 0 {
        return Err(Error::InvalidAmount);
    }
    let spent = roll_window(env, cfg);

    // An owner-approved pass for this exact payment overrides the size limits.
    if pass_valid(env, merchant, amount) {
        env.storage()
            .persistent()
            .remove(&DataKey::Pass(merchant.clone(), amount));
        set_spent(env, spent.saturating_add(amount));
        return Ok(());
    }
    if !is_allowed(env, merchant) {
        return Err(Error::MerchantNotAllowed);
    }
    if !within_limits(cfg, spent, amount) {
        return Err(Error::OverLimit);
    }
    set_spent(env, spent + amount);
    Ok(())
}

fn within_limits(cfg: &Config, spent: i128, amount: i128) -> bool {
    amount <= cfg.per_payment_cap
        && spent
            .checked_add(amount)
            .map(|t| t <= cfg.budget)
            .unwrap_or(false)
}

fn parse_transfer(env: &Env, c: &ContractContext, me: &Address) -> Result<(Address, i128), Error> {
    if c.args.len() != 3 {
        return Err(Error::UnsupportedAuthContext);
    }
    let from = Address::try_from_val(env, &c.args.get_unchecked(0))
        .map_err(|_| Error::UnsupportedAuthContext)?;
    if &from != me {
        return Err(Error::UnsupportedAuthContext);
    }
    // SEP-41 `to` may be a muxed address; the rules apply to the underlying account.
    let to = MuxedAddress::try_from_val(env, &c.args.get_unchecked(1))
        .map_err(|_| Error::UnsupportedAuthContext)?
        .address();
    let amount = i128::try_from_val(env, &c.args.get_unchecked(2))
        .map_err(|_| Error::UnsupportedAuthContext)?;
    Ok((to, amount))
}

fn pass_valid(env: &Env, merchant: &Address, amount: i128) -> bool {
    env.storage()
        .persistent()
        .get::<_, u64>(&DataKey::Pass(merchant.clone(), amount))
        .map(|exp| env.ledger().timestamp() <= exp)
        .unwrap_or(false)
}

// ---------------- Storage helpers ----------------

fn config(env: &Env) -> Config {
    env.storage().instance().get(&DataKey::Config).unwrap()
}

fn save_config(env: &Env, cfg: &Config) {
    env.storage().instance().set(&DataKey::Config, cfg);
    bump(env);
}

fn bump(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn check_limits(env: &Env, cap: i128, budget: i128, window_secs: u64) {
    if cap <= 0 || budget <= 0 || cap > budget || window_secs == 0 {
        panic_with_error!(env, Error::InvalidLimits);
    }
}

fn is_allowed(env: &Env, merchant: &Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::Merchant(merchant.clone()))
        .unwrap_or(false)
}

/// (window start, spent in window) for `now`, without writing.
fn current_window(env: &Env, cfg: &Config, now: u64) -> (u64, i128) {
    let s = env.storage().instance();
    let start: u64 = s.get(&DataKey::WindowStart).unwrap_or(now);
    let spent: i128 = s.get(&DataKey::Spent).unwrap_or(0);
    if now >= start.saturating_add(cfg.window_secs) {
        let elapsed = now - start;
        (start + (elapsed / cfg.window_secs) * cfg.window_secs, 0)
    } else {
        (start, spent)
    }
}

fn roll_window(env: &Env, cfg: &Config) -> i128 {
    let (start, spent) = current_window(env, cfg, env.ledger().timestamp());
    let s = env.storage().instance();
    s.set(&DataKey::WindowStart, &start);
    s.set(&DataKey::Spent, &spent);
    spent
}

fn set_spent(env: &Env, spent: i128) {
    env.storage().instance().set(&DataKey::Spent, &spent);
}

fn transfer_out(env: &Env, cfg: &Config, to: &Address, amount: i128) {
    let client = token::Client::new(env, &cfg.token);
    let me = env.current_contract_address();
    if client.balance(&me) < amount {
        panic_with_error!(env, Error::InsufficientBalance);
    }
    client.transfer(&me, to, &amount);
}

fn open_request(
    env: &Env,
    kind: RequestKind,
    merchant: Address,
    amount: i128,
    memo: String,
) -> u64 {
    let s = env.storage().instance();
    let id: u64 = s.get(&DataKey::NextRequestId).unwrap_or(1);
    s.set(&DataKey::NextRequestId, &(id + 1));
    save_request(
        env,
        &PaymentRequest {
            id,
            kind: kind.clone(),
            merchant: merchant.clone(),
            amount,
            memo: memo.clone(),
            created_at: env.ledger().timestamp(),
            status: RequestStatus::Pending,
        },
    );
    ApprovalNeeded {
        request_id: id,
        kind,
        merchant,
        amount,
        memo,
    }
    .publish(env);
    id
}

fn pending_request(env: &Env, id: u64) -> PaymentRequest {
    let req: PaymentRequest = env
        .storage()
        .persistent()
        .get(&DataKey::Request(id))
        .unwrap_or_else(|| panic_with_error!(env, Error::RequestNotFound));
    if req.status != RequestStatus::Pending {
        panic_with_error!(env, Error::RequestNotPending);
    }
    req
}

fn save_request(env: &Env, req: &PaymentRequest) {
    let key = DataKey::Request(req.id);
    env.storage().persistent().set(&key, req);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[cfg(test)]
mod test;
