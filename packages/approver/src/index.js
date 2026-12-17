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
 *   STELLAR_RPC_URL       optional
 */
import { Keypair } from "@stellar/stellar-sdk";
import { fromUnits, LeashClient, LeashError, TESTNET } from "@leash/core";
const leash = new LeashClient({
    contractId: need("LEASH_CONTRACT_ID"),
    rpcUrl: process.env.STELLAR_RPC_URL,
});
const owner = Keypair.fromSecret(need("LEASH_OWNER_SECRET"));
const botToken = need("TELEGRAM_BOT_TOKEN");
const chatId = need("TELEGRAM_CHAT_ID");
const tg = (method, body) => fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
}).then((r) => r.json());
// ---------- watch the chain ----------
async function watchEvents() {
    // Start a little behind the tip so a restart doesn't miss a request.
    let cursor = (await leash.server.getLatestLedger()).sequence - 50;
    for (;;) {
        try {
            const { latestLedger, events } = await leash.events(cursor, "approval_needed");
            for (const ev of events) {
                const id = BigInt(ev.topics[2]);
                const { merchant, amount, memo } = ev.value;
                // The event may be older than the current state; only ask about live requests.
                const req = await leash.request(id);
                if (req.status !== "Pending")
                    continue;
                await tg("sendMessage", {
                    chat_id: chatId,
                    parse_mode: "HTML",
                    text: `🐕 <b>Your agent wants to spend ${fromUnits(BigInt(amount))}</b>\n` +
                        `For: ${escape(memo)}\n` +
                        `To: <code>${merchant}</code>\n` +
                        `This is over its limit, so it needs your OK.`,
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
        }
        catch (err) {
            console.error("event poll failed:", err.message);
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
                if (!q)
                    continue;
                if (String(q.message?.chat?.id) !== chatId) {
                    await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Not allowed." });
                    continue;
                }
                const [action, raw] = String(q.data).split(":");
                const id = BigInt(raw);
                let text;
                try {
                    const hash = action === "approve" ? await leash.approve(owner, id) : await leash.reject(owner, id);
                    text =
                        (action === "approve" ? "✅ Approved and paid." : "❌ Rejected. Nothing was sent.") +
                            `\n<a href="${TESTNET.explorerTx(hash)}">View transaction</a>`;
                }
                catch (err) {
                    text =
                        err instanceof LeashError && err.code === "RequestNotPending"
                            ? "Already handled."
                            : `Couldn't do that: ${err.message}`;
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
        }
        catch (err) {
            console.error("telegram poll failed:", err.message);
            await sleep(3_000);
        }
    }
}
console.log(`Leash approver watching ${leash.contractId}`);
await Promise.all([watchEvents(), watchTelegram()]);
// ---------- helpers ----------
function need(name) {
    const v = process.env[name];
    if (!v) {
        console.error(`Missing env ${name}. See README "How to run".`);
        process.exit(1);
    }
    return v;
}
function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
function escape(s) {
    return s.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]);
}
