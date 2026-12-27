/**
 * Telegram bot webhook for tap-card approvers: "/start CODE" links a chat to a
 * card; the Approve/Decline buttons settle over-limit payments.
 *
 * Every call must carry the webhook secret; a service with no bot configured
 * has no secret and refuses every call. Linking, approving and declining are
 * database functions that check the approver, the card's state and the
 * request's age under the card's row lock, so a revoked approver, a turned-off
 * card or a stale button can never move a payment.
 */
import { createFileRoute } from "@tanstack/react-router";

interface Update {
  message?: { chat: { id: number }; text?: string };
  callback_query?: {
    id: string;
    data?: string;
    message?: { chat: { id: number }; message_id: number; text?: string };
  };
}

export const Route = createFileRoute("/api/public/telegram/webhook")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const s = await import("@/lib/card/card.server");
        const secret = s.telegramWebhookSecret();
        if (!secret || !s.safeEq(request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "", secret))
          return new Response("Unauthorized", { status: 401 });
        const { readBoundedText } = await import("@/lib/security/json-proxy.server");
        let u: Update;
        try {
          u = JSON.parse(await readBoundedText(request)) as Update;
        } catch {
          return Response.json({ error: "Invalid update" }, { status: 400 });
        }
        const db = await s.admin();

        if (u.message?.text) {
          const chat = u.message.chat.id;
          if (!Number.isSafeInteger(chat)) return Response.json({ ok: true });
          const m = u.message.text.trim().match(/^(?:\/start\s+)?([A-Z0-9]{6,12})$/i);
          if (!m) return Response.json({ ok: true });
          const code = m[1];
          if (!code) return Response.json({ ok: true });
          const { data: linked, error } = await db.rpc("card_link_approver", { p_code: code.toUpperCase(), p_chat_id: chat });
          const r = (linked ?? null) as { ok?: boolean; label?: string } | null;
          if (error || !r?.ok) {
            await s
              .tg("sendMessage", {
                chat_id: chat,
                text: "That code isn't valid any more. Get a fresh one in the wallet under Settings → NFC Tap to Pay.",
              })
              .catch(() => null);
            return Response.json({ ok: true });
          }
          await s
            .tg("sendMessage", {
              chat_id: chat,
              text: `✅ You'll approve over-limit taps for "${r.label ?? "this card"}" here.`,
            })
            .catch(() => null);
          return Response.json({ ok: true });
        }

        const cq = u.callback_query;
        const m = cq?.data?.match(/^cp:([ad]):([0-9a-f-]{36})$/);
        if (!cq || !m || !cq.message) return Response.json({ ok: true });
        const chat = cq.message.chat.id;
        const paymentId = m[2];
        if (!paymentId || !Number.isSafeInteger(chat)) return Response.json({ ok: true });
        const { data: p } = await db
          .from("nfc_card_payments")
          .select("id, card_id, status, usd, merchant, created_at")
          .eq("id", paymentId)
          .maybeSingle();
        let reply = "This request is no longer open.";
        if (p) {
          if (m[1] === "d") {
            const { data: r } = await db.rpc("card_decline_payment", { p_payment_id: p.id, p_chat_id: chat });
            if (r === "ok") reply = `❌ Declined ${s.fmtUsd(Number(p.usd))} at ${p.merchant}.`;
            else if (r === "not_allowed") reply = "You are not an approver for this card any more.";
          } else {
            const { data: r, error } = await db.rpc("card_approve_payment", {
              p_payment_id: p.id,
              p_chat_id: chat,
              p_ttl_seconds: Math.floor(s.CARD_APPROVAL_TTL_MS / 1000),
            });
            if (error) reply = "Another payment on this card is still being sent. Try again in a minute.";
            else if (r === "ok") {
              const result = await s.executePayment(p.id);
              reply =
                result.status === "paid"
                  ? `✅ Sent ${s.fmtUsd(Number(p.usd))} at ${p.merchant}. The TSD settles once the network confirms it.`
                  : result.status === "sending"
                    ? `⚠️ Sending not confirmed. Do not pay this invoice again. ${result.reason ?? ""}`
                    : `⚠️ Approved, but sending failed: ${result.reason}`;
            } else if (r === "expired") reply = "Too late — this request expired.";
            else if (r === "card_off") reply = "The card is no longer active.";
            else if (r === "not_allowed") reply = "You are not an approver for this card any more.";
          }
        }
        await s.tg("answerCallbackQuery", { callback_query_id: cq.id }).catch(() => null);
        await s
          .tg("editMessageText", { chat_id: chat, message_id: cq.message.message_id, text: reply })
          .catch(() => null);
        return Response.json({ ok: true });
      },
    },
  },
});
