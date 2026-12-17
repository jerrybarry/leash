#!/usr/bin/env bash
# Deploys Leash to Stellar testnet and writes .env for the MCP server and approver.
# Needs: Stellar CLI 30.x (https://developers.stellar.org/docs/tools/cli)
set -euo pipefail
NET=testnet

# Demo limits (7 decimals): 5 per payment, 20 per day, vault funded with 100.
CAP=${CAP:-50000000}
BUDGET=${BUDGET:-200000000}
WINDOW=${WINDOW:-86400}
FUND=${FUND:-1000000000}

echo "→ Creating and funding testnet keys (owner, agent, merchant)…"
for k in leash-owner leash-agent leash-merchant; do
  stellar keys generate "$k" --network $NET --fund 2>/dev/null || stellar keys fund "$k" --network $NET >/dev/null 2>&1 || true
done
OWNER=$(stellar keys address leash-owner)
AGENT=$(stellar keys address leash-agent)
MERCHANT=$(stellar keys address leash-merchant)

# Testnet demo uses native XLM through its Stellar Asset Contract.
# Swap TOKEN for testnet USDC's contract to run the same flow in dollars.
TOKEN=${TOKEN:-$(stellar contract id asset --asset native --network $NET)}

echo "→ Building contract…"
stellar contract build
WASM=target/wasm32v1-none/release/leash_policy.wasm

echo "→ Deploying…"
LEASH=$(stellar contract deploy --wasm "$WASM" --source leash-owner --network $NET -- \
  --owner "$OWNER" --agent "$AGENT" --token "$TOKEN" \
  --per_payment_cap "$CAP" --budget "$BUDGET" --window_secs "$WINDOW")
echo "   Leash contract: $LEASH"

echo "→ Funding the vault and approving the demo merchant…"
stellar contract invoke --id "$TOKEN" --source leash-owner --network $NET -- \
  transfer --from "$OWNER" --to "$LEASH" --amount "$FUND" >/dev/null
stellar contract invoke --id "$LEASH" --source leash-owner --network $NET -- \
  set_merchant --merchant "$MERCHANT" --allowed true >/dev/null

cat > .env <<ENV
LEASH_CONTRACT_ID=$LEASH
LEASH_AGENT_SECRET=$(stellar keys show leash-agent)
LEASH_OWNER_SECRET=$(stellar keys show leash-owner)
DEMO_MERCHANT=$MERCHANT
STELLAR_RPC_URL=https://soroban-testnet.stellar.org
# Fill these in for the approver bot:
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
ENV

echo
echo "✓ Done. Wrote .env (testnet keys only — never put mainnet keys here)."
echo "  Contract: https://stellar.expert/explorer/testnet/contract/$LEASH"
