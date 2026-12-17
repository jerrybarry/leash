# Leash 🐕

**Spending limits for AI agents on Stellar.**

AI agents can now pay for things on their own: API calls, data, compute (x402 and MPP went live on Stellar in 2026). But today the choice is either "give the agent a funded wallet and hope", or "approve every cent by hand". Leash sits in between.

You put money in a Leash wallet and set the rules on-chain:

- **Approved merchants only.** The agent can't pay anyone you haven't added.
- **A cap per payment** and **a budget per day.**
- **Anything over the limit waits for you.** You get a Telegram message with Approve / Reject buttons. Nothing moves until you tap.
- **A freeze switch** that stops all spending instantly.

The rules live in a Soroban contract, not in the agent's prompt or in a server you have to trust. Even if the agent is tricked or its key leaks, it cannot spend outside them.

Agents connect through an **MCP server**, so Claude Code, Cursor or any MCP client can use it in a minute.

**Who it's for:** developers and small teams running AI agents that need to pay for things, who want the agent to be useful without handing it a blank cheque.

---

## Status (honest)

| Part | State |
|---|---|
| Policy contract (`contracts/leash-policy`) | ✅ Working. 16 unit tests passing. |
| Core TypeScript client (`packages/core`) | ✅ Written, typechecks. Not yet run against testnet. |
| MCP server (`packages/mcp-server`) | ✅ `leash_status`, `leash_pay`, `leash_check_merchant`, `leash_check_request`. Typechecks; testnet run pending. |
| Telegram approver (`packages/approver`) | ✅ Written, typechecks; testnet run pending. |
| Testnet deployment | ⏳ Script ready (`scripts/deploy-testnet.sh`); contract ID and tx hashes go here once deployed. |
| x402 / MPP auto-pay (`leash_fetch`) | ⏳ Planned — see Roadmap. |
| Passkey owner via Smart Account Kit | ⏳ Planned. Owner is a normal key in the demo. |
| Dashboard | ⏳ Planned. |

Testnet only. The smart-account kits have not had a public audit, and neither has this contract.

## How it works

```
 Claude / Cursor ──MCP──▶ leash-mcp ──pay()──▶ Leash policy contract ──▶ merchant
                                                     │
                                          over limit │ approval_needed event
                                                     ▼
                       You on Telegram ◀── approver bot ──approve()/reject()──▶ contract
```

The agent's key can only call `pay`. The contract checks, in order:

1. Is the wallet frozen? → refused
2. Is the merchant approved? → refused if not
3. Is the amount within the per-payment cap **and** within what's left of today's budget? → paid now
4. Otherwise → held as a request; event `approval_needed` is emitted; the owner approves or rejects

Budget windows are aligned (a day after the window started, not a day after the last payment), so resets are predictable.

### Contract interface

| Function | Who | What |
|---|---|---|
| `pay(merchant, amount, memo) → Paid \| NeedsApproval(id)` | agent | Spend under the rules |
| `approve(id)` / `reject(id)` | owner | Settle a held payment |
| `set_merchant(addr, allowed)` | owner | Add or remove a merchant |
| `set_limits(cap, budget, window_secs)` | owner | Change the rules |
| `set_frozen(bool)` | owner | Emergency stop |
| `set_agent(addr)` | owner | Rotate the agent key |
| `withdraw(to, amount)` | owner | Take funds back |
| `config`, `budget_status`, `balance`, `request(id)`, `is_merchant` | anyone | Read |

Events: `paid`, `approval_needed`, `approved`, `rejected`, `merchant`, `frozen` (all under the `leash` topic).

## How to run

**Requirements:** Rust (stable) with the `wasm32v1-none` target, Stellar CLI 30.x, Node 22.12+.

```bash
# 1. Contract tests (no network needed)
cargo test

# 2. Install JS dependencies
npm install

# 3. Deploy to testnet: creates and funds keys, deploys, funds the vault,
#    approves a demo merchant, and writes .env
npm run deploy:testnet

# 4. Start the Telegram approver (add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to .env first)
set -a; source .env; set +a
npm run approver
```

### Use it from Claude Code

```bash
claude mcp add leash \
  -e LEASH_CONTRACT_ID=$LEASH_CONTRACT_ID \
  -e LEASH_AGENT_SECRET=$LEASH_AGENT_SECRET \
  -- npx tsx /absolute/path/to/leash/packages/mcp-server/src/index.ts
```

Then try: *"Check my Leash wallet, then pay 2 to `<DEMO_MERCHANT>` for a weather API call."* and *"Now pay 8 for a GPU hour."* (the second one goes to Telegram for approval).

### Environment variables

See `.env.example`. No secrets are committed; `npm run deploy:testnet` generates testnet keys locally.

## Testnet deployment

_To be filled after deployment:_

- Leash contract: `C…`
- Example payment inside limits: tx `…`
- Example held payment + approval: tx `…`, tx `…`
- Example refused merchant: (simulation error `MerchantNotAllowed`)

## Roadmap (during the hackathon)

- [ ] `leash_fetch` MCP tool: call a paid HTTP endpoint and settle its x402 challenge through Leash
- [ ] MPP session support for streaming payments
- [ ] Owner as a passkey smart account (Smart Account Kit), fees sponsored via OpenZeppelin Relayer
- [ ] Dashboard: spend over time, per merchant, held and refused payments (from contract events)
- [ ] Fuzz tests for the budget window

## Built with

Soroban SDK 30, Stellar JS SDK 17, Model Context Protocol TypeScript SDK, Telegram Bot API.

## License

MIT © Jerry Barry
