#![no_std]
//! # Leash policy contract
//!
//! A vault that an AI agent can spend from, but only inside rules the owner sets:
//!
//! * **Approved merchants only.** Payments to any other address are refused.
//! * **Per-payment cap.** A single payment above the cap is not refused; it is held
//!   as a pending request until the owner approves or rejects it.
//! * **Budget per window** (a day by default). Payments that would go over the
//!   budget are held for approval the same way.
//! * **Freeze switch.** The owner can stop all agent spending instantly.
//!
//! The owner can be any Stellar address, including a passkey smart account,
//! so approvals can come from a phone without a seed phrase.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, Env, String,
};

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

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
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub owner: Address,
    pub agent: Address,
    pub token: Address,
    /// Largest single payment the agent may make without approval.
    pub per_payment_cap: i128,
    /// Total the agent may spend per window without approval.
    pub budget: i128,
    /// Length of the budget window in seconds (86_400 = one day).
    pub window_secs: u64,
    pub frozen: bool,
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
    pub merchant: Address,
    pub amount: i128,
    pub memo: String,
    pub created_at: u64,
    pub status: RequestStatus,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PayOutcome {
    /// Paid immediately; inside every rule.
    Paid,
    /// Held for the owner's approval; carries the request id.
    NeedsApproval(u64),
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
}

// ---------- Events (indexed by the dashboard and the Telegram approver) ----------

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
        agent: Address,
        token: Address,
        per_payment_cap: i128,
        budget: i128,
        window_secs: u64,
    ) {
        check_limits(&env, per_payment_cap, budget, window_secs);
        let cfg = Config {
            owner,
            agent,
            token,
            per_payment_cap,
            budget,
            window_secs,
            frozen: false,
        };
        let s = env.storage().instance();
        s.set(&DataKey::Config, &cfg);
        s.set(&DataKey::WindowStart, &env.ledger().timestamp());
        s.set(&DataKey::Spent, &0i128);
        s.set(&DataKey::NextRequestId, &1u64);
    }

    // ---------------- Agent ----------------

    /// Called by the agent. Pays at once if every rule is met, otherwise holds
    /// the payment for the owner's approval. Unapproved merchants are refused.
    pub fn pay(env: Env, merchant: Address, amount: i128, memo: String) -> PayOutcome {
        let cfg = config(&env);
        cfg.agent.require_auth();
        bump(&env);

        if cfg.frozen {
            panic_with_error!(&env, Error::Frozen);
        }
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        if !is_allowed(&env, &merchant) {
            panic_with_error!(&env, Error::MerchantNotAllowed);
        }

        let spent = roll_window(&env, &cfg);
        let within_cap = amount <= cfg.per_payment_cap;
        let within_budget = spent
            .checked_add(amount)
            .map(|t| t <= cfg.budget)
            .unwrap_or(false);

        if within_cap && within_budget {
            transfer_out(&env, &cfg, &merchant, amount);
            env.storage()
                .instance()
                .set(&DataKey::Spent, &(spent + amount));
            Paid {
                merchant,
                amount,
                memo,
            }
            .publish(&env);
            return PayOutcome::Paid;
        }

        let id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextRequestId)
            .unwrap_or(1);
        env.storage()
            .instance()
            .set(&DataKey::NextRequestId, &(id + 1));
        let req = PaymentRequest {
            id,
            merchant: merchant.clone(),
            amount,
            memo: memo.clone(),
            created_at: env.ledger().timestamp(),
            status: RequestStatus::Pending,
        };
        save_request(&env, &req);
        ApprovalNeeded {
            request_id: id,
            merchant,
            amount,
            memo,
        }
        .publish(&env);
        PayOutcome::NeedsApproval(id)
    }

    // ---------------- Owner ----------------

    /// Owner approves a held payment. It is sent immediately and counted
    /// toward the current window's spending.
    pub fn approve(env: Env, request_id: u64) {
        let cfg = config(&env);
        cfg.owner.require_auth();
        bump(&env);
        let mut req = pending_request(&env, request_id);

        transfer_out(&env, &cfg, &req.merchant, req.amount);
        let spent = roll_window(&env, &cfg);
        env.storage()
            .instance()
            .set(&DataKey::Spent, &spent.saturating_add(req.amount));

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
        let cfg = config(&env);
        cfg.owner.require_auth();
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
        env.storage().instance().set(&DataKey::Config, &cfg);
        bump(&env);
    }

    pub fn set_agent(env: Env, agent: Address) {
        let mut cfg = config(&env);
        cfg.owner.require_auth();
        cfg.agent = agent;
        env.storage().instance().set(&DataKey::Config, &cfg);
        bump(&env);
    }

    pub fn set_frozen(env: Env, frozen: bool) {
        let mut cfg = config(&env);
        cfg.owner.require_auth();
        cfg.frozen = frozen;
        env.storage().instance().set(&DataKey::Config, &cfg);
        bump(&env);
        FrozenSet { frozen }.publish(&env);
    }

    /// Owner takes funds back out of the vault.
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

    pub fn budget_status(env: Env) -> BudgetStatus {
        let cfg = config(&env);
        let now = env.ledger().timestamp();
        let (start, spent) = current_window(&env, &cfg, now);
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

// ---------------- Internal helpers ----------------

fn config(env: &Env) -> Config {
    env.storage().instance().get(&DataKey::Config).unwrap()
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

/// Returns (window start, spent in window) for `now` without writing.
fn current_window(env: &Env, cfg: &Config, now: u64) -> (u64, i128) {
    let s = env.storage().instance();
    let start: u64 = s.get(&DataKey::WindowStart).unwrap_or(now);
    let spent: i128 = s.get(&DataKey::Spent).unwrap_or(0);
    if now >= start.saturating_add(cfg.window_secs) {
        // Align to whole windows so resets happen at predictable times.
        let elapsed = now - start;
        let new_start = start + (elapsed / cfg.window_secs) * cfg.window_secs;
        (new_start, 0)
    } else {
        (start, spent)
    }
}

/// Moves to a new window if the old one has ended; returns spent in the current window.
fn roll_window(env: &Env, cfg: &Config) -> i128 {
    let now = env.ledger().timestamp();
    let (start, spent) = current_window(env, cfg, now);
    let s = env.storage().instance();
    s.set(&DataKey::WindowStart, &start);
    s.set(&DataKey::Spent, &spent);
    spent
}

fn transfer_out(env: &Env, cfg: &Config, to: &Address, amount: i128) {
    let client = token::Client::new(env, &cfg.token);
    let me = env.current_contract_address();
    if client.balance(&me) < amount {
        panic_with_error!(env, Error::InsufficientBalance);
    }
    client.transfer(&me, to, &amount);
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
