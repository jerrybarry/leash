#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, AuthorizedFunction, Ledger},
    token::{StellarAssetClient, TokenClient},
    Address, Env, IntoVal, String, Symbol,
};

const DAY: u64 = 86_400;
const USDC: i128 = 10_000_000; // 7 decimals

struct Setup<'a> {
    env: Env,
    owner: Address,
    agent: Address,
    merchant: Address,
    stranger: Address,
    token: TokenClient<'a>,
    leash: LeashPolicyClient<'a>,
}

/// Vault holds 100 USDC. Agent may pay up to 5 USDC at a time and 20 USDC per day.
fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);

    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let merchant = Address::generate(&env);
    let stranger = Address::generate(&env);

    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let token = TokenClient::new(&env, &sac.address());

    let leash_id = env.register(
        LeashPolicy,
        (
            owner.clone(),
            agent.clone(),
            sac.address(),
            5 * USDC,
            20 * USDC,
            DAY,
        ),
    );
    let leash = LeashPolicyClient::new(&env, &leash_id);
    StellarAssetClient::new(&env, &sac.address()).mint(&leash_id, &(100 * USDC));
    leash.set_merchant(&merchant, &true);

    Setup {
        env,
        owner,
        agent,
        merchant,
        stranger,
        token,
        leash,
    }
}

fn memo(env: &Env, s: &str) -> String {
    String::from_str(env, s)
}

#[test]
fn pays_approved_merchant_within_limits() {
    let t = setup();
    let out = t.leash.pay(&t.merchant, &(3 * USDC), &memo(&t.env, "weather api"));
    assert_eq!(out, PayOutcome::Paid);
    assert_eq!(t.token.balance(&t.merchant), 3 * USDC);
    assert_eq!(t.leash.balance(), 97 * USDC);
    let b = t.leash.budget_status();
    assert_eq!(b.spent, 3 * USDC);
    assert_eq!(b.remaining, 17 * USDC);
}

#[test]
fn pay_requires_agent_auth() {
    let t = setup();
    t.leash.pay(&t.merchant, &USDC, &memo(&t.env, "x"));
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    let (who, invocation) = &auths[0];
    assert_eq!(who, &t.agent);
    assert_eq!(
        invocation.function,
        AuthorizedFunction::Contract((
            t.leash.address.clone(),
            Symbol::new(&t.env, "pay"),
            (t.merchant.clone(), USDC, memo(&t.env, "x")).into_val(&t.env),
        ))
    );
}

#[test]
fn refuses_unknown_merchant() {
    let t = setup();
    let res = t
        .leash
        .try_pay(&t.stranger, &USDC, &memo(&t.env, "sketchy"));
    assert_eq!(res, Err(Ok(e(Error::MerchantNotAllowed))));
    assert_eq!(t.token.balance(&t.stranger), 0);
}

#[test]
fn refuses_zero_or_negative_amount() {
    let t = setup();
    assert_eq!(
        t.leash.try_pay(&t.merchant, &0, &memo(&t.env, "")),
        Err(Ok(e(Error::InvalidAmount)))
    );
    assert_eq!(
        t.leash.try_pay(&t.merchant, &-1, &memo(&t.env, "")),
        Err(Ok(e(Error::InvalidAmount)))
    );
}

#[test]
fn over_cap_is_held_then_approved() {
    let t = setup();
    let out = t.leash.pay(&t.merchant, &(8 * USDC), &memo(&t.env, "gpu hour"));
    assert_eq!(out, PayOutcome::NeedsApproval(1));
    assert_eq!(t.token.balance(&t.merchant), 0);

    let req = t.leash.request(&1);
    assert_eq!(req.status, RequestStatus::Pending);
    assert_eq!(req.amount, 8 * USDC);

    t.leash.approve(&1);
    // Owner, not agent, authorised the approval.
    assert_eq!(t.env.auths()[0].0, t.owner);

    assert_eq!(t.token.balance(&t.merchant), 8 * USDC);
    assert_eq!(t.leash.request(&1).status, RequestStatus::Approved);
    assert_eq!(t.leash.budget_status().spent, 8 * USDC);
}

#[test]
fn over_budget_is_held_until_window_resets() {
    let t = setup();
    for _ in 0..4 {
        assert_eq!(
            t.leash.pay(&t.merchant, &(5 * USDC), &memo(&t.env, "call")),
            PayOutcome::Paid
        );
    }
    // 20 spent, budget is 20: the next one is held.
    assert_eq!(
        t.leash.pay(&t.merchant, &USDC, &memo(&t.env, "one more")),
        PayOutcome::NeedsApproval(1)
    );

    // A day later the budget is fresh.
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert_eq!(t.leash.budget_status().remaining, 20 * USDC);
    assert_eq!(
        t.leash.pay(&t.merchant, &USDC, &memo(&t.env, "next day")),
        PayOutcome::Paid
    );
    assert_eq!(t.token.balance(&t.merchant), 21 * USDC);
}

#[test]
fn window_resets_on_aligned_boundaries() {
    let t = setup();
    t.leash.pay(&t.merchant, &USDC, &memo(&t.env, "a"));
    let start = t.leash.budget_status().window_started_at;
    // Jump 2.5 days ahead: new window starts at start + 2 days, not "now".
    t.env.ledger().with_mut(|l| l.timestamp += 2 * DAY + DAY / 2);
    let b = t.leash.budget_status();
    assert_eq!(b.window_started_at, start + 2 * DAY);
    assert_eq!(b.resets_at, start + 3 * DAY);
    assert_eq!(b.spent, 0);
}

#[test]
fn rejected_request_keeps_funds() {
    let t = setup();
    t.leash.pay(&t.merchant, &(9 * USDC), &memo(&t.env, "too much"));
    t.leash.reject(&1);
    assert_eq!(t.leash.request(&1).status, RequestStatus::Rejected);
    assert_eq!(t.leash.balance(), 100 * USDC);
    assert_eq!(t.leash.try_approve(&1), Err(Ok(e(Error::RequestNotPending))));
}

#[test]
fn cannot_approve_twice() {
    let t = setup();
    t.leash.pay(&t.merchant, &(9 * USDC), &memo(&t.env, "x"));
    t.leash.approve(&1);
    assert_eq!(t.leash.try_approve(&1), Err(Ok(e(Error::RequestNotPending))));
    assert_eq!(t.token.balance(&t.merchant), 9 * USDC);
}

#[test]
fn unknown_request_errors() {
    let t = setup();
    assert_eq!(t.leash.try_approve(&42), Err(Ok(e(Error::RequestNotFound))));
    assert_eq!(t.leash.try_reject(&42), Err(Ok(e(Error::RequestNotFound))));
}

#[test]
fn freeze_stops_agent() {
    let t = setup();
    t.leash.set_frozen(&true);
    assert_eq!(
        t.leash.try_pay(&t.merchant, &USDC, &memo(&t.env, "x")),
        Err(Ok(e(Error::Frozen)))
    );
    t.leash.set_frozen(&false);
    assert_eq!(
        t.leash.pay(&t.merchant, &USDC, &memo(&t.env, "x")),
        PayOutcome::Paid
    );
}

#[test]
fn removing_merchant_blocks_it() {
    let t = setup();
    t.leash.set_merchant(&t.merchant, &false);
    assert!(!t.leash.is_merchant(&t.merchant));
    assert_eq!(
        t.leash.try_pay(&t.merchant, &USDC, &memo(&t.env, "x")),
        Err(Ok(e(Error::MerchantNotAllowed)))
    );
}

#[test]
fn approval_fails_cleanly_when_vault_is_short() {
    let t = setup();
    t.leash.pay(&t.merchant, &(50 * USDC), &memo(&t.env, "big"));
    t.leash.withdraw(&t.owner, &(60 * USDC));
    assert_eq!(t.leash.try_approve(&1), Err(Ok(e(Error::InsufficientBalance))));
    assert_eq!(t.leash.request(&1).status, RequestStatus::Pending);
}

#[test]
fn limits_are_validated() {
    let t = setup();
    // cap above budget
    assert_eq!(
        t.leash.try_set_limits(&(30 * USDC), &(20 * USDC), &DAY),
        Err(Ok(e(Error::InvalidLimits)))
    );
    assert_eq!(
        t.leash.try_set_limits(&USDC, &(20 * USDC), &0),
        Err(Ok(e(Error::InvalidLimits)))
    );
    t.leash.set_limits(&(2 * USDC), &(10 * USDC), &3600);
    assert_eq!(
        t.leash.pay(&t.merchant, &(3 * USDC), &memo(&t.env, "x")),
        PayOutcome::NeedsApproval(1)
    );
}

#[test]
fn agent_can_be_rotated() {
    let t = setup();
    let new_agent = Address::generate(&t.env);
    t.leash.set_agent(&new_agent);
    assert_eq!(t.leash.config().agent, new_agent);
    t.leash.pay(&t.merchant, &USDC, &memo(&t.env, "x"));
    assert_eq!(t.env.auths()[0].0, new_agent);
}

#[test]
fn request_ids_increment() {
    let t = setup();
    assert_eq!(
        t.leash.pay(&t.merchant, &(6 * USDC), &memo(&t.env, "a")),
        PayOutcome::NeedsApproval(1)
    );
    assert_eq!(
        t.leash.pay(&t.merchant, &(7 * USDC), &memo(&t.env, "b")),
        PayOutcome::NeedsApproval(2)
    );
}

fn e(err: Error) -> soroban_sdk::Error {
    err.into()
}
