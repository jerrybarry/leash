# AGENTS.md

Instructions for AI agents (and humans) building, testing or running Leash.

## Layout

- `contracts/leash-policy/` — the wallet: a Soroban custom account. Rules live in `__check_auth` (`src/lib.rs`); tests in `src/test.rs`.
- `packages/core/` — TypeScript client (`LeashClient`), agent signing for the wallet (`signAsWallet`), and the x402 flow (`LeashX402`). Tests in `test/`.
- `packages/mcp-server/` — MCP server exposing the wallet to agents over stdio.
- `packages/approver/` — Telegram bot for approving over-limit requests.
- `packages/demo-api/` — a paid x402 API with an in-process facilitator (`server.ts`) and a scripted agent (`agent.ts`).
- `scripts/deploy-testnet.sh` — one-shot testnet deploy; writes `.env`.

## Verify the project (no network, no keys)

```bash
npm install
npm test            # 28 contract tests + 4 client tests
npm run typecheck   # all TypeScript packages
```

Both must pass. CI also runs `cargo clippy -D warnings` and a wasm build.

## Run the full demo on testnet

```bash
npm run deploy:testnet          # needs Stellar CLI 30.x
set -a; source .env; set +a
npm run demo:api                # terminal 1
npm run approver                # terminal 2 (needs TELEGRAM_* in .env)
npm run demo:agent              # terminal 3
```

## Rules for changes

- Keep error codes in `contracts/leash-policy/src/lib.rs` (`Error`) and `packages/core/src/index.ts` (`LEASH_ERRORS`) in sync.
- Never publish events from `__check_auth` (x402 facilitators reject payments whose simulation emits non-transfer events).
- Every new rule needs a test that shows it both allowing and refusing.
- Testnet keys only. Never commit `.env`.
