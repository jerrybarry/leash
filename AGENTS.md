# AGENTS.md

Instructions for AI agents (and humans) building, testing or running Leash.

## Layout

- `contracts/leash-policy/` — Soroban contract (Rust). Logic in `src/lib.rs`, tests in `src/test.rs`.
- `packages/core/` — TypeScript client for the contract (`LeashClient`).
- `packages/mcp-server/` — MCP server exposing the wallet to agents over stdio.
- `packages/approver/` — Telegram bot for approving held payments.
- `scripts/deploy-testnet.sh` — one-shot testnet deploy; writes `.env`.

## Verify the project (no network, no keys)

```bash
cargo test                 # 16 contract tests
npm install
npm run typecheck          # all TypeScript packages
```

Both must pass. CI (`.github/workflows/ci.yml`) runs the same plus `cargo clippy -D warnings` and a wasm build.

## Run the demo on testnet

```bash
npm run deploy:testnet     # needs Stellar CLI 30.x; creates funded testnet keys
set -a; source .env; set +a
npm run mcp                # MCP server on stdio
npm run approver           # needs TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env
```

The one command that shows the contract works without any setup is `cargo test`.

## Rules for changes

- Keep error codes in `contracts/leash-policy/src/lib.rs` (`Error`) and `packages/core/src/index.ts` (`LEASH_ERRORS`) in sync.
- Every new contract rule needs a test that shows it allowing and refusing.
- Testnet keys only. Never commit `.env`.
