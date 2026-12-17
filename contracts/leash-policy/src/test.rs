#![cfg(test)]
extern crate std;

use super::*;
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{
    auth::{Context, ContractContext},
    symbol_short,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, IntoVal, String, Symbol, Val,
};

const DAY: u64 = 86_400;
const USDC: i128 = 10_000_000; // 7 decimals

struct Setup<'a> {
    env: Env,
    owner: Address,
    agent: SigningKey,
    merchant: Address,
    stranger: Address,
    token: TokenClient<'a>,
    leash: LeashPolicyClient<'a>,
}

/// Wallet holds 100. Agent may pay up to 5 at a time and 20 per day.
fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);

    let owner = Address::generate(&env);
    let merchant = Address::generate(&env);
    let stranger = Address::generate(&env);
    let agent = SigningKey::from_bytes(&[7u8; 32]);

    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let token = TokenClient::new(&env, &sac.address());

    let leash_id = env.register(
        LeashPolicy,
        (
            owner.clone(),
            BytesN::<32>::from_array(&env, &agent.verifying_key().to_bytes()),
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

fn e(err: Error) -> soroban_sdk::Error {
    err.into()
}

// ---------- helpers for __check_auth ----------

fn signed(t: &Setup, key: &SigningKey, payload: &BytesN<32>) -> Val {
    let sig = key.sign(&payload.to_array());
    AgentSignature {
        public_key: BytesN::from_array(&t.env, &key.verifying_key().to_bytes()),
        signature: BytesN::from_array(&t.env, &sig.to_bytes()),
    }
    .into_val(&t.env)
}

fn transfer_ctx(t: &Setup, from: &Address, to: &Address, amount: i128) -> Context {
    Context::Contract(ContractContext {
        contract: t.token.address.clone(),
        fn_name: symbol_short!("transfer"),
        args: (from.clone(), to.clone(), amount).into_val(&t.env),
    })
}

fn check_auth(
    t: &Setup,
    contexts: soroban_sdk::Vec<Context>,
) -> Result<(), Result<Error, soroban_sdk::InvokeError>> {
    let payload = BytesN::from_array(&t.env, &[42u8; 32]);
    let sig = signed(t, &t.agent, &payload);
    t.env
        .try_invoke_contract_check_auth::<Error>(&t.leash.address, &payload, sig, &contexts)
}

fn pay_x402(t: &Setup, amount: i128) -> Result<(), Result<Error, soroban_sdk::InvokeError>> {
    check_auth(
        t,
        vec![
            &t.env,
            transfer_ctx(t, &t.leash.address, &t.merchant, amount),
        ],
    )
}

// =====================================================================
// x402 path: token transfers authorised through __check_auth
// =====================================================================

#[test]
fn x402_transfer_within_limits_is_authorised_and_counted() {
    let t = setup();
    assert_eq!(pay_x402(&t, 3 * USDC), Ok(()));
    assert_eq!(t.leash.budget_status().spent, 3 * USDC);
}

#[test]
fn x402_wrong_key_is_refused() {
    let t = setup();
    let intruder = SigningKey::from_bytes(&[9u8; 32]);
    let payload = BytesN::from_array(&t.env, &[1u8; 32]);
    let ctx = vec![
        &t.env,
        transfer_ctx(&t, &t.leash.address, &t.merchant, USDC),
    ];
    let res = t.env.try_invoke_contract_check_auth::<Error>(
        &t.leash.address,
        &payload,
        signed(&t, &intruder, &payload),
        &ctx,
    );
    assert_eq!(res, Err(Ok(Error::NotAgent)));
}

#[test]
fn x402_forged_signature_is_refused() {
    let t = setup();
    // Agent's public key, but a signature over a different payload.
    let payload = BytesN::from_array(&t.env, &[1u8; 32]);
    let other = BytesN::from_array(&t.env, &[2u8; 32]);
    let ctx = vec![
        &t.env,
        transfer_ctx(&t, &t.leash.address, &t.merchant, USDC),
    ];
    let res = t.env.try_invoke_contract_check_auth::<Error>(
        &t.leash.address,
        &payload,
        signed(&t, &t.agent, &other),
        &ctx,
    );
    assert!(res.is_err());
    assert_eq!(t.leash.budget_status().spent, 0);
}

#[test]
fn x402_unknown_merchant_is_refused() {
    let t = setup();
    let res = check_auth(
        &t,
        vec![
            &t.env,
            transfer_ctx(&t, &t.leash.address, &t.stranger, USDC),
        ],
    );
    assert_eq!(res, Err(Ok(Error::MerchantNotAllowed)));
}

#[test]
fn x402_over_cap_needs_a_pass_which_works_once() {
    let t = setup();
    assert_eq!(pay_x402(&t, 8 * USDC), Err(Ok(Error::OverLimit)));

    let id = t
        .leash
        .request_approval(&t.merchant, &(8 * USDC), &memo(&t.env, "gpu hour"));
    let req = t.leash.request(&id);
    assert_eq!(req.kind, RequestKind::Pass);
    // Asking is not enough.
    assert_eq!(pay_x402(&t, 8 * USDC), Err(Ok(Error::OverLimit)));

    t.leash.approve(&id);
    assert_eq!(
        t.leash.check(&t.merchant, &(8 * USDC)),
        SpendCheck::AllowedByPass
    );
    assert_eq!(pay_x402(&t, 8 * USDC), Ok(()));
    assert_eq!(t.leash.budget_status().spent, 8 * USDC);
    // Approving a pass moves no money by itself.
    assert_eq!(t.leash.balance(), 100 * USDC);

    // Used up.
    assert_eq!(pay_x402(&t, 8 * USDC), Err(Ok(Error::OverLimit)));
}

#[test]
fn x402_pass_is_for_that_exact_amount() {
    let t = setup();
    let id = t
        .leash
        .request_approval(&t.merchant, &(8 * USDC), &memo(&t.env, "x"));
    t.leash.approve(&id);
    assert_eq!(pay_x402(&t, 9 * USDC), Err(Ok(Error::OverLimit)));
}

#[test]
fn x402_pass_expires() {
    let t = setup();
    let id = t
        .leash
        .request_approval(&t.merchant, &(8 * USDC), &memo(&t.env, "x"));
    t.leash.approve(&id);
    t.env
        .ledger()
        .with_mut(|l| l.timestamp += PASS_TTL_SECS + 1);
    assert_eq!(pay_x402(&t, 8 * USDC), Err(Ok(Error::OverLimit)));
}

#[test]
fn x402_cannot_split_past_the_budget_in_one_transaction() {
    let t = setup();
    // Four payments of 5 in one authorisation would be fine; a fifth is not.
    let to = |a| transfer_ctx(&t, &t.leash.address, &t.merchant, a);
    let ctx = vec![
        &t.env,
        to(5 * USDC),
        to(5 * USDC),
        to(5 * USDC),
        to(5 * USDC),
        to(5 * USDC),
    ];
    assert_eq!(check_auth(&t, ctx), Err(Ok(Error::OverLimit)));
    // Nothing was recorded, because the whole authorisation failed.
    assert_eq!(t.leash.budget_status().spent, 0);
}

#[test]
fn x402_frozen_wallet_authorises_nothing() {
    let t = setup();
    t.leash.set_frozen(&true);
    assert_eq!(pay_x402(&t, USDC), Err(Ok(Error::Frozen)));
}

#[test]
fn agent_cannot_approve_token_allowances() {
    let t = setup();
    let ctx = Context::Contract(ContractContext {
        contract: t.token.address.clone(),
        fn_name: symbol_short!("approve"),
        args: (
            t.leash.address.clone(),
            t.stranger.clone(),
            100 * USDC,
            1_000u32,
        )
            .into_val(&t.env),
    });
    assert_eq!(
        check_auth(&t, vec![&t.env, ctx]),
        Err(Ok(Error::UnsupportedAuthContext))
    );
}

#[test]
fn agent_cannot_call_other_contracts() {
    let t = setup();
    let ctx = Context::Contract(ContractContext {
        contract: t.stranger.clone(),
        fn_name: symbol_short!("transfer"),
        args: (t.leash.address.clone(), t.merchant.clone(), USDC).into_val(&t.env),
    });
    assert_eq!(
        check_auth(&t, vec![&t.env, ctx]),
        Err(Ok(Error::UnsupportedAuthContext))
    );
}

#[test]
fn agent_cannot_call_owner_functions() {
    let t = setup();
    let ctx = Context::Contract(ContractContext {
        contract: t.leash.address.clone(),
        fn_name: Symbol::new(&t.env, "set_merchant"),
        args: (t.stranger.clone(), true).into_val(&t.env),
    });
    assert_eq!(
        check_auth(&t, vec![&t.env, ctx]),
        Err(Ok(Error::UnsupportedAuthContext))
    );
}

#[test]
fn agent_can_authorise_its_own_entry_points() {
    let t = setup();
    for name in ["pay", "request_approval"] {
        let ctx = Context::Contract(ContractContext {
            contract: t.leash.address.clone(),
            fn_name: Symbol::new(&t.env, name),
            args: (t.merchant.clone(), USDC, memo(&t.env, "x")).into_val(&t.env),
        });
        assert_eq!(check_auth(&t, vec![&t.env, ctx]), Ok(()));
    }
}

#[test]
fn transfer_from_someone_else_is_refused() {
    let t = setup();
    let ctx = transfer_ctx(&t, &t.stranger, &t.merchant, USDC);
    assert_eq!(
        check_auth(&t, vec![&t.env, ctx]),
        Err(Ok(Error::UnsupportedAuthContext))
    );
}

#[test]
fn rotated_agent_key_takes_over() {
    let t = setup();
    let new_agent = SigningKey::from_bytes(&[11u8; 32]);
    t.leash.set_agent(&BytesN::from_array(
        &t.env,
        &new_agent.verifying_key().to_bytes(),
    ));
    // Old key no longer works.
    assert_eq!(pay_x402(&t, USDC), Err(Ok(Error::NotAgent)));
    let payload = BytesN::from_array(&t.env, &[3u8; 32]);
    let ctx = vec![
        &t.env,
        transfer_ctx(&t, &t.leash.address, &t.merchant, USDC),
    ];
    let res = t.env.try_invoke_contract_check_auth::<Error>(
        &t.leash.address,
        &payload,
        signed(&t, &new_agent, &payload),
        &ctx,
    );
    assert_eq!(res, Ok(()));
}

// =====================================================================
// Direct path: the wallet's own pay()
// =====================================================================

#[test]
fn pay_within_limits() {
    let t = setup();
    assert_eq!(
        t.leash
            .pay(&t.merchant, &(3 * USDC), &memo(&t.env, "weather api")),
        PayOutcome::Paid
    );
    assert_eq!(t.token.balance(&t.merchant), 3 * USDC);
    assert_eq!(t.leash.balance(), 97 * USDC);
    assert_eq!(t.leash.budget_status().remaining, 17 * USDC);
}

#[test]
fn pay_is_authorised_by_the_wallet_itself() {
    let t = setup();
    t.leash.pay(&t.merchant, &USDC, &memo(&t.env, "x"));
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    // The wallet address, i.e. the agent through __check_auth.
    assert_eq!(auths[0].0, t.leash.address);
}

#[test]
fn pay_refuses_unknown_merchant_and_bad_amounts() {
    let t = setup();
    assert_eq!(
        t.leash.try_pay(&t.stranger, &USDC, &memo(&t.env, "")),
        Err(Ok(e(Error::MerchantNotAllowed)))
    );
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
fn pay_over_cap_is_held_then_approved() {
    let t = setup();
    assert_eq!(
        t.leash
            .pay(&t.merchant, &(8 * USDC), &memo(&t.env, "gpu hour")),
        PayOutcome::NeedsApproval(1)
    );
    assert_eq!(t.token.balance(&t.merchant), 0);
    assert_eq!(t.leash.request(&1).kind, RequestKind::Payment);

    t.leash.approve(&1);
    assert_eq!(t.env.auths()[0].0, t.owner);
    assert_eq!(t.token.balance(&t.merchant), 8 * USDC);
    assert_eq!(t.leash.request(&1).status, RequestStatus::Approved);
    assert_eq!(t.leash.budget_status().spent, 8 * USDC);
}

#[test]
fn pay_over_budget_waits_for_next_window() {
    let t = setup();
    for _ in 0..4 {
        assert_eq!(
            t.leash.pay(&t.merchant, &(5 * USDC), &memo(&t.env, "call")),
            PayOutcome::Paid
        );
    }
    assert_eq!(
        t.leash.pay(&t.merchant, &USDC, &memo(&t.env, "one more")),
        PayOutcome::NeedsApproval(1)
    );
    assert_eq!(t.leash.check(&t.merchant, &USDC), SpendCheck::NeedsApproval);

    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert_eq!(t.leash.check(&t.merchant, &USDC), SpendCheck::Allowed);
    assert_eq!(
        t.leash.pay(&t.merchant, &USDC, &memo(&t.env, "next day")),
        PayOutcome::Paid
    );
}

#[test]
fn window_resets_on_aligned_boundaries() {
    let t = setup();
    t.leash.pay(&t.merchant, &USDC, &memo(&t.env, "a"));
    let start = t.leash.budget_status().window_started_at;
    t.env
        .ledger()
        .with_mut(|l| l.timestamp += 2 * DAY + DAY / 2);
    let b = t.leash.budget_status();
    assert_eq!(b.window_started_at, start + 2 * DAY);
    assert_eq!(b.resets_at, start + 3 * DAY);
    assert_eq!(b.spent, 0);
}

#[test]
fn reject_keeps_funds_and_cannot_be_reapproved() {
    let t = setup();
    t.leash
        .pay(&t.merchant, &(9 * USDC), &memo(&t.env, "too much"));
    t.leash.reject(&1);
    assert_eq!(t.leash.request(&1).status, RequestStatus::Rejected);
    assert_eq!(t.leash.balance(), 100 * USDC);
    assert_eq!(
        t.leash.try_approve(&1),
        Err(Ok(e(Error::RequestNotPending)))
    );
}

#[test]
fn cannot_approve_twice_or_unknown() {
    let t = setup();
    t.leash.pay(&t.merchant, &(9 * USDC), &memo(&t.env, "x"));
    t.leash.approve(&1);
    assert_eq!(
        t.leash.try_approve(&1),
        Err(Ok(e(Error::RequestNotPending)))
    );
    assert_eq!(t.leash.try_approve(&42), Err(Ok(e(Error::RequestNotFound))));
    assert_eq!(t.leash.try_reject(&42), Err(Ok(e(Error::RequestNotFound))));
}

#[test]
fn freeze_stops_everything_the_agent_does() {
    let t = setup();
    t.leash.set_frozen(&true);
    assert_eq!(
        t.leash.try_pay(&t.merchant, &USDC, &memo(&t.env, "x")),
        Err(Ok(e(Error::Frozen)))
    );
    assert_eq!(
        t.leash
            .try_request_approval(&t.merchant, &USDC, &memo(&t.env, "x")),
        Err(Ok(e(Error::Frozen)))
    );
    assert_eq!(
        t.leash.check(&t.merchant, &USDC),
        SpendCheck::Refused(Error::Frozen as u32)
    );
    t.leash.set_frozen(&false);
    assert_eq!(
        t.leash.pay(&t.merchant, &USDC, &memo(&t.env, "x")),
        PayOutcome::Paid
    );
}

#[test]
fn removing_merchant_blocks_both_paths() {
    let t = setup();
    t.leash.set_merchant(&t.merchant, &false);
    assert!(!t.leash.is_merchant(&t.merchant));
    assert_eq!(
        t.leash.try_pay(&t.merchant, &USDC, &memo(&t.env, "x")),
        Err(Ok(e(Error::MerchantNotAllowed)))
    );
    assert_eq!(pay_x402(&t, USDC), Err(Ok(Error::MerchantNotAllowed)));
    assert_eq!(
        t.leash
            .try_request_approval(&t.merchant, &USDC, &memo(&t.env, "x")),
        Err(Ok(e(Error::MerchantNotAllowed)))
    );
}

#[test]
fn approval_fails_cleanly_when_wallet_is_short() {
    let t = setup();
    t.leash.pay(&t.merchant, &(50 * USDC), &memo(&t.env, "big"));
    t.leash.withdraw(&t.owner, &(60 * USDC));
    assert_eq!(
        t.leash.try_approve(&1),
        Err(Ok(e(Error::InsufficientBalance)))
    );
    assert_eq!(t.leash.request(&1).status, RequestStatus::Pending);
}

#[test]
fn limits_are_validated() {
    let t = setup();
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
        t.leash.check(&t.merchant, &(3 * USDC)),
        SpendCheck::NeedsApproval
    );
}

#[test]
fn request_ids_increment_across_kinds() {
    let t = setup();
    assert_eq!(
        t.leash.pay(&t.merchant, &(6 * USDC), &memo(&t.env, "a")),
        PayOutcome::NeedsApproval(1)
    );
    assert_eq!(
        t.leash
            .request_approval(&t.merchant, &(7 * USDC), &memo(&t.env, "b")),
        2
    );
}
