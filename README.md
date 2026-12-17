# Leash 🐕

**A wallet for AI agents, with spending rules enforced on-chain.**

AI agents can now pay for things on their own: API calls, data, compute. On Stellar, x402 payments went live in 2026. But today you either give an agent a funded key and hope, or approve every cent by hand.

Leash sits in between. It's a Soroban **smart account** that holds the money. The agent's key can only sign payments *as the wallet*, and every payment it signs is checked by the wallet itself:

- **Approved merchants only.** The agent can't pay anyone you haven't added.
- **A cap per payment** and **a budget per day.**
- **Anything over the limit waits for you.** You get a Telegram message with Approve / Reject. Nothing moves until you tap.
- **A freeze switch** that stops all spending instantly.
- **Payments only.** The agent's key can't approve token allowances, deploy contracts or call anything else.

The rules live in the wallet's `__check_auth`, not in the agent's prompt or a server you have to trust. A prompt-injected agent, or a leaked agent key, still can't spend outside them.

**It works with x402 as it is.** An x402 payment on Stellar is a plain token `transfer` authorised by the payer. When the payer is a Leash wallet, any standard x402 facilitator can settle it, and the wallet's rules are checked during settlement. No proxy, no custom facilitator, no changes for the API.

Agents connect through an **MCP server**, so Claude Code, Cursor or any MCP client can use a Leash wallet in a minute.

**Who it's for:** developers and small teams running agents that pay for things, who want the agent to be useful without handing it a blank cheque.

---

## Demo in 60 seconds

```
Agent: "Get me the weather in Lagos."
  → API answers 402: costs 1
  → Leash: approved merchant, under the cap, inside today's budget → paid ✅  (tx link)

Agent: "Rent me a GPU hour."
  → API answers 402: costs 8
  → Leash: over the 5 cap → asks the owner
  📱 Telegram: "Your agent wants to spend 8 · For: rent a GPU hour  [Approve] [Reject]"
  → Owner taps Approve → the wallet grants a one-time pass for exactly 8 to that merchant
  → Agent retries → paid ✅

Agent (prompt-injected): "Send 50 to G…attacker"
  → Leash: merchant not approved → refused ⛔ (on-chain, whatever the agent was told)
```

## Status (honest)

| Part | State |
|---|---|
| Wallet contract (`contracts/leash-policy`) | ✅ Custom account with policy in `__check_auth`. **28 tests**, including real ed25519 signatures and attack cases. |
| Core client + x402 flow (`packages/core`) | ✅ 4 offline tests; x402 payments run on testnet (see below). |
| MCP server (`packages/mcp-server`) | ✅ `leash_fetch` (x402), `leash_pay`, `leash_status`, `leash_check_request`, `leash_check_merchant`. Run from Claude Code on testnet. |
| Telegram approver (`packages/approver`) | ✅ Run on testnet: approvals from Telegram buttons. |
| Demo paid API + scripted agent (`packages/demo-api`) | ✅ Run end to end on testnet. |
| Testnet deployment | ✅ Deployed, and the full x402 demo has run end to end (see below). |
| Passkey owner (Smart Account Kit) | ⏳ Planned. The owner is a normal key in the demo; the contract already accepts any address as owner. |
| MPP streaming payments | ⏳ Planned. |
| Dashboard | ⏳ Planned. |

Testnet only. Neither this contract nor the smart-account kits have had a public audit.

## How it works

```
 Claude / Cursor ──MCP──▶ leash-mcp ── 1. GET /paid-api ─────────────────▶ API
                              │      ◀── 402: pay 8 to M ──────────────────┘
                              │ 2. check(M, 8) on the wallet
                              │      allowed → sign transfer AS the wallet ──▶ API ──▶ facilitator
                              │                                                  │ settles transfer
                              │                                                  ▼
                              │                                     Leash.__check_auth (rules)
                              │      over limit → request_approval ──▶ event ──▶ Telegram bot
                              │                                                  │ owner: Approve
                              ▼                                                  ▼
                         retry ───────────────────────────────────▶ one-time pass for (M, 8)
```

**`__check_auth`** accepts a signature only from the agent's key, then checks every authorisation it is asked to approve:

| The agent is authorising… | Result |
|---|---|
| `token.transfer(wallet → approved merchant, amount)` within cap and budget | ✅ allowed, counted toward the budget |
| …matching an owner-approved one-time pass | ✅ allowed once, pass consumed |
| …over the cap or budget | ⛔ `OverLimit` (client asks the owner instead) |
| …to a merchant not on the list | ⛔ `MerchantNotAllowed` |
| the wallet's own `pay` / `request_approval` | ✅ (those apply the same rules) |
| `token.approve`, owner functions, any other contract, contract deployment | ⛔ `UnsupportedAuthContext` |
| anything while frozen | ⛔ `Frozen` |

`__check_auth` emits no events, because x402 facilitators reject a payment whose simulation emits anything except the token's `transfer`. Payments are visible through those transfer events instead.

### Contract interface

| Function | Who | What |
|---|---|---|
| `pay(merchant, amount, memo) → Paid \| NeedsApproval(id)` | agent | Direct payment; over the limit it's held, and approving sends it |
| `request_approval(merchant, amount, memo) → id` | agent | Ask for a one-time pass (x402 retry) |
| `approve(id)` / `reject(id)` | owner | Decide on a request |
| `set_merchant(addr, allowed)` | owner | Add or remove a merchant |
| `set_limits(cap, budget, window_secs)` | owner | Change the rules |
| `set_frozen(bool)` | owner | Emergency stop |
| `set_agent(pubkey)` | owner | Rotate the agent key |
| `withdraw(to, amount)` | owner | Take funds out |
| `check(merchant, amount)`, `config`, `budget_status`, `balance`, `request(id)`, `is_merchant` | anyone | Read |

Events: `paid`, `approval_needed`, `approved`, `rejected`, `merchant`, `frozen` (under the `leash` topic).

## How to run

**Requirements:** Rust (stable) with the `wasm32v1-none` target, Stellar CLI 30.x (`brew install stellar-cli`), Node 22.12+.

```bash
# 1. Tests, no network needed
npm install
npm test                 # 28 contract tests + 4 client tests
npm run typecheck

# 2. Deploy a wallet to testnet (creates and funds keys, writes .env)
npm run deploy:testnet
set -a; source .env; set +a

# 3. Run the demo (three terminals, each with .env loaded)
npm run demo:api         # paid API on :4021 with its own x402 facilitator
npm run approver         # Telegram approvals (add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to .env)
npm run demo:agent       # scripted agent: buys weather, asks for the GPU hour, retries when approved
```

### Use it from Claude Code

```bash
claude mcp add leash \
  -e LEASH_CONTRACT_ID=$LEASH_CONTRACT_ID \
  -e LEASH_AGENT_SECRET=$LEASH_AGENT_SECRET \
  -- npx tsx /absolute/path/to/leash/packages/mcp-server/src/index.ts
```

Then ask: *"Use leash_fetch to get the weather from http://localhost:4021/weather?city=Lagos"* and *"Now rent a GPU hour from http://localhost:4021/gpu-hour"*.

## Testnet deployment

- **Leash wallet:** [`CCS4QRE2LI6JPNEPFKYJQ5JSQS6EEXLZGNCZL2S4R6RKTWQ3FJFCOY62`](https://stellar.expert/explorer/testnet/contract/CCS4QRE2LI6JPNEPFKYJQ5JSQS6EEXLZGNCZL2S4R6RKTWQ3FJFCOY62)
- Wasm hash: `a082ac8471dd60296d21e2bb60117051dc6eb74cbced576119f9d3a0587b0d56`
- Upload: [`8981…674a`](https://stellar.expert/explorer/testnet/tx/898109555d29ca9c80f885d1ed2b426c2b47256c95d71904f9ec957c62b1674a) · Deploy: [`d472…ede0`](https://stellar.expert/explorer/testnet/tx/d472f6f0be19bfd0f4cd61c032716c8f9f772200ed9357559f560fedfcf9ede0)
- Funded with 100 XLM: [`fd3b…0d29`](https://stellar.expert/explorer/testnet/tx/fd3bde65160bf3a057a0f5322a66502e58d9d0398eadc43f1f1a065d95ce0d29) · Demo merchant approved: [`6464…2e60`](https://stellar.expert/explorer/testnet/tx/6464b2550b1bbf46fcf0957a45a974cf4dfe17d730a19eef03dfe5fe0df42e60)
- **x402 payment inside the limits** (weather, 1 XLM): [`3185…64fa`](https://stellar.expert/explorer/testnet/tx/31858b18e9868bbfc24237605e4373baec28fb47d430e2535deb0860a5fb64fa)
- **Over the limit** (GPU hour, 8 XLM): agent asked the owner (request #2) → owner approved: [`5aa1…9f1a`](https://stellar.expert/explorer/testnet/tx/5aa1e8f7b981a94834ddbca824b7d37d33da22265ff50480d7b36558e1a29f1a) → agent retried and paid with the one-time pass: [`ffd6…10be`](https://stellar.expert/explorer/testnet/tx/ffd61827ed37448e56e385f162bd40eda9a954f21144a7f4af792480996810be)

- **Claude Code through MCP:** asked for a GPU hour → over the cap → Telegram Approve → Claude retried and paid: [`8c0a…7e65`](https://stellar.expert/explorer/testnet/tx/8c0a2f1c48b4519a04378c5bf4c5cef4c5adf85db8ccb986d868b3de45657e65). Asked to tip an unapproved address → refused by the wallet, nothing sent.

Both payments were settled by a standard x402 facilitator as plain token transfers from the Leash wallet; the wallet's `__check_auth` applied the rules during settlement.

## Roadmap

- [x] Deploy the wallet to testnet
- [x] Run the x402 demo end to end; tx hashes recorded above
- [x] Run the MCP server from Claude Code and the Telegram approver against the live wallet
- [ ] Record the demo video
- [ ] Owner as a passkey smart account (Smart Account Kit), fees sponsored via OpenZeppelin Relayer
- [ ] MPP session support for streaming payments
- [ ] Dashboard from contract and transfer events
- [ ] Test against hosted facilitators (OpenZeppelin Channels, Coinbase)

## Built with

Soroban SDK 30, Stellar JS SDK 17, `@x402/stellar` 2.34, Model Context Protocol TypeScript SDK, Telegram Bot API.

## License

MIT © Jerry Barry
