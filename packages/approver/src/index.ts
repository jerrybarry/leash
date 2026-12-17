/**
 * Leash approver: a Telegram bot that tells the owner when the agent wants to
 * spend more than its rules allow, with Approve / Reject buttons.
 *
 * It polls the contract's `approval_needed` events from Stellar RPC and long-polls
 * Telegram for button presses. No server, database or webhook needed.
 *
 * Env:
 *   LEASH_CONTRACT_ID     the deployed policy contract
 *   LEASH_OWNER_SECRET    owner key that signs approvals (testnet demo; see README
 *                         for moving this to a passkey smart account)
 *   TELEGRAM_BOT_TOKEN    from @BotFather
 *   TELEGRAM_CHAT_ID      the owner's chat id (only this chat can approve)
 *   LEASH_RPC_URL       optional
 */
import { Keypair } from "@stellar/stellar-sdk";
import { fromUnits, LeashClient, LeashError, TESTNET } from "@leash/core";

const leash = new LeashClient({
  contractId: need("LEASH_CONTRACT_ID"),
  rpcUrl: process.env.LEASH_RPC_URL,
});
const owner = Keypair.fromSecret(need("LEASH_OWNER_SECRET"));
const botToken = need("TELEGRAM_BOT_TOKEN");
const chatId = need("TELEGRAM_CHAT_ID");
async function tg(method: string, body: unknown) {
  const res = (await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then((r) => r.json())) as { ok: boolean; result?: any; description?: string };
  if (!res.ok) console.error(`telegram ${method} failed: ${res.description}`);
  return res;
}

// ---------- watch the chain ----------

async function watchEvents() {
  // Look back about an hour so a restart still finds open requests.
  let cursor = (await leash.server.getLatestLedger()).sequence - 720; // about an hour
  for (;;) {
    try {
      const { latestLedger, events } = await leash.events(cursor, "approval_needed");
      if (events.length) console.log(`found ${events.length} approval request(s)`);
      for (const ev of events) {
        const id = BigInt(ev.topics[2] as bigint);
        const { merchant, amount, memo, kind } = ev.value as {
          merchant: string;
          amount: bigint;
          memo: string;
          kind: unknown;
        };
        const isPass = Array.isArray(kind) ? kind[0] === "Pass" : kind === "Pass";
        // The event may be older than the current state; only ask about live requests.
        const req = await leash.request(id);
        if (req.status !== "Pending") {
          console.log(`request #${id} already ${req.status.toLowerCase()}, skipping`);
          continue;
        }
        console.log(`asking owner about request #${id}`);
        await tg("sendMessage", {
          chat_id: chatId,
          parse_mode: "HTML",
          text:
            `🐕 <b>Your agent wants to spend ${fromUnits(BigInt(amount))}</b>\n` +
            `For: ${escape(memo)}\n` +
            `To: <code>${merchant}</code>\n` +
            (isPass
              ? `It's a paid API call over the agent's limit. Approving lets it make this one payment in the next hour.`
              : `This is over its limit. Approving sends it now.`),
          reply_markup: {
            inline_keyboard: [
              [
                { text: "✅ Approve", callback_data: `approve:${id}` },
                { text: "❌ Reject", callback_data: `reject:${id}` },
              ],
            ],
          },
        });
      }
      cursor = latestLedger + 1;
    } catch (err) {
      const msg = (err as Error).message;
      // Asking for ledgers that don't exist yet is normal between polls.
      if (!/start.*(after|greater)|ledger range/i.test(msg)) console.error("event poll failed:", msg);
    }
    await sleep(5_000);
  }
}

// ---------- listen for button presses ----------

async function watchTelegram() {
  let offset = 0;
  for (;;) {
    try {
      const res = await tg("getUpdates", { offset, timeout: 30, allowed_updates: ["callback_query"] });
      for (const u of res.result ?? []) {
        offset = u.update_id + 1;
        const q = u.callback_query;
        if (!q) continue;
        if (String(q.message?.chat?.id) !== chatId) {
          await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Not allowed." });
          continue;
        }
        const [action, raw] = String(q.data).split(":");
        const id = BigInt(raw);
        let text: string;
        try {
          const hash =
            action === "approve" ? await leash.approve(owner, id) : await leash.reject(owner, id);
          text =
            (action === "approve" ? "✅ Approved." : "❌ Rejected. Nothing was sent.") +
            `\n<a href="${TESTNET.explorerTx(hash)}">View transaction</a>`;
        } catch (err) {
          text =
            err instanceof LeashError && err.code === "RequestNotPending"
              ? "Already handled."
              : `Couldn't do that: ${(err as Error).message}`;
        }
        await tg("answerCallbackQuery", { callback_query_id: q.id });
        await tg("editMessageText", {
          chat_id: chatId,
          message_id: q.message.message_id,
          parse_mode: "HTML",
          text: `${q.message.text}\n\n${text}`,
          disable_web_page_preview: true,
        });
      }
    } catch (err) {
      console.error("telegram poll failed:", (err as Error).message);
      await sleep(3_000);
    }
  }
}

console.log(`Leash approver watching ${leash.contractId}`);
const hello = await tg("sendMessage", {
  chat_id: chatId,
  text: `🐕 Leash approver is on. I'll ask you here when your agent wants to spend over its limit.`,
});
if (!hello.ok) {
  console.error("Can't message you on Telegram. Check TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID, and that you've pressed Start in the bot.");
  process.exit(1);
}
console.log("Sent a hello message on Telegram.");
await Promise.all([watchEvents(), watchTelegram()]);

// ---------- helpers ----------

function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing env ${name}. See README "How to run".`);
    process.exit(1);
  }
  return v;
}
function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
function escape(s: string) {
  return s.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]!);
}
