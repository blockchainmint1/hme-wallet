/**
 * NectarPay → tap-card payment. Signed with HME_ECOSYSTEM:
 *   x-hme-timestamp: unix seconds, x-hme-signature: hex HMAC-SHA256(`${ts}.${rawBody}`)
 * POST { card_uid, invoice_id, nonce, pin? } → { status: paid|sending|pin_required|approval_required|declined|failed, ... }
 * GET ?id=<payment_id> (signature over `${ts}.${id}`) → current status.
 *
 * Settlement contract (audit HME-NFC-009): "paid" is reported only once the
 * token layer has confirmed that exactly this transfer moved the TSD
 * (`settlement: "tsd_settled"`). A transaction the TXC network accepted but
 * the token layer has not yet judged is "sending" with
 * `settlement: "txc_accepted"` and the txid; poll GET until it settles. A
 * transfer the token layer refused is "failed" with `settlement: "tsd_rejected"`.
 * Set CARD_PAID_ON_TXC_ACCEPT=1 to keep the earlier contract (paid on TXC
 * acceptance) for a partner that has not moved yet.
 */
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { escapeTelegramHtml } from "@/lib/card/payment-policy";

const body = z.object({
  card_uid: z.string().min(4).max(64),
  invoice_id: z.string().min(1).max(100),
  nonce: z.string().min(1).max(200),
  pin: z
    .string()
    .regex(/^\d{4,8}$/)
    .optional(),
});

const json = (b: unknown, status = 200) =>
  Response.json(b, { status, headers: { "Cache-Control": "no-store" } });

type Settled = { status: string; txid?: string | null; reason?: string | null; settlement?: string };

/** The status the merchant sees for a payment the TXC network accepted, by what the token layer has said. */
function merchantStatus(r: Settled): Settled {
  if (r.status !== "paid") return r;
  if (process.env["CARD_PAID_ON_TXC_ACCEPT"] === "1") return r;
  if (r.settlement === "tsd_settled") return r;
  if (r.settlement === "tsd_rejected") return { ...r, status: "failed", reason: r.reason ?? "The token layer did not accept the TSD transfer." };
  return { ...r, status: "sending", settlement: "txc_accepted", reason: "The TXC network accepted the payment; the TSD settles once it is in a block." };
}

export const Route = createFileRoute("/api/public/card/pay")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const s = await import("@/lib/card/card.server");
        const id = new URL(request.url).searchParams.get("id") ?? "";
        if (
          !s.verifyPartner(
            request.headers.get("x-hme-timestamp") ?? "",
            request.headers.get("x-hme-signature") ?? "",
            id,
          )
        )
          return json({ error: "bad signature" }, 401);
        if (!z.string().uuid().safeParse(id).success) return json({ error: "bad id" }, 400);
        const db = await s.admin();
        const { data: p } = await db
          .from("nfc_card_payments")
          .select("id, status, txid, reason, created_at, attempt_at, attempt_token, tsd_valid, card_id, pay_to, amount_units")
          .eq("id", id)
          .maybeSingle();
        if (!p) return json({ error: "not found" }, 404);
        if (p.status === "pending" && p.txid) {
          const result = await s.executePayment(id); // exact-tx read only, never signs again
          if (result.status === "paid") {
            const settlement = await s.settlementOf({ ...p, status: "paid", txid: result.txid ?? p.txid }, db);
            return json(merchantStatus({ status: "paid", txid: result.txid, reason: result.reason, settlement }));
          }
          return json({ status: result.status, txid: result.txid, reason: result.reason, settlement: result.settlement });
        }
        if (p.status === "pending") {
          // A claimed attempt that never saved a txid died before submitting; release it.
          const released = await s.releaseStalePending(p, db);
          if (released) return json(released);
        }
        if (p.status === "paid")
          return json(merchantStatus({ status: "paid", txid: p.txid, reason: p.reason, settlement: await s.settlementOf(p, db) }));
        let status =
          p.status === "approval"
            ? "approval_required"
            : p.status === "pending"
              ? "sending"
              : p.status;
        if (
          p.status === "approval" &&
          Date.now() - new Date(p.created_at).getTime() > s.CARD_APPROVAL_TTL_MS
        )
          status = "declined";
        return json({ status, txid: p.txid, reason: p.reason });
      },
      POST: async ({ request }) => {
        const s = await import("@/lib/card/card.server");
        const { readBoundedText } = await import("@/lib/security/json-proxy.server");
        let raw: string;
        try {
          raw = await readBoundedText(request, 4096);
        } catch {
          return json({ error: "bad request" }, 400);
        }
        if (
          !s.verifyPartner(
            request.headers.get("x-hme-timestamp") ?? "",
            request.headers.get("x-hme-signature") ?? "",
            raw,
          )
        )
          return json({ error: "bad signature" }, 401);
        let b: z.infer<typeof body>;
        try {
          b = body.parse(JSON.parse(raw));
        } catch {
          return json({ error: "bad request" }, 400);
        }
        const db = await s.admin();
        // One live card per UID; a removed card's UID may have been linked again.
        const { data: card } = await db
          .from("nfc_cards")
          .select("*")
          .eq("uid_hash", s.uidHash(b.card_uid))
          .neq("status", "killed")
          .maybeSingle();
        if (!card) return json({ status: "declined", reason: "Card not recognised" });
        if (!card.enabled)
          return json({ status: "declined", reason: "Card is turned off in the wallet" });
        if (card.status === "locked")
          return json({
            status: "declined",
            reason: "Card locked — owner must unlock it in the wallet",
          });

        let inv;
        try {
          inv = await s.resolveTsdInvoice(b.invoice_id, b.nonce);
        } catch (e) {
          return json({ status: "declined", reason: (e as Error).message });
        }

        if (!card.pin_hash || !card.pin_salt)
          return json({ status: "declined", reason: "Set a card PIN in the wallet before paying" });
        if (!b.pin) return json({ status: "pin_required", usd: inv.usd });
        const h = await s.hashPin(b.pin, card.pin_salt);
        const { data: pinResult, error: pinError } = await db.rpc("card_check_pin", {
          p_card_id: card.id,
          p_hash: h.hash,
        });
        if (pinError || pinResult !== "ok")
          return json({
            status: "declined",
            reason:
              pinResult === "locked"
                ? "Card locked — owner must unlock it"
                : "Wrong PIN or card unavailable",
          });

        const spent = await s.spentLast24h(card.id);
        const { data: pay, error } = await db
          .from("nfc_card_payments")
          .insert({
            card_id: card.id,
            invoice_id: b.invoice_id,
            merchant: inv.merchant,
            pay_to: inv.address,
            amount_units: Number(inv.units),
            usd: inv.usd,
            invoice_nonce: b.nonce,
            status: "pending",
          })
          .select("id, status")
          .single();
        if (error || !pay)
          return json({ status: "declined", reason: "This invoice is already being paid" });

        if (pay.status === "approval") {
          const chats: number[] = (card.approver_chat_ids ?? []).map(Number);
          if (chats.length === 0) {
            await db
              .from("nfc_card_payments")
              .update({ status: "declined", reason: "Over limit and no Telegram approver linked" })
              .eq("id", pay.id);
            return json({ status: "declined", reason: "Over the card's limit" });
          }
          const text = `💳 <b>${escapeTelegramHtml(card.label)}</b>: approve <b>${s.fmtUsd(inv.usd)}</b> at <b>${escapeTelegramHtml(inv.merchant)}</b>?\nSpent today: ${s.fmtUsd(spent)} of ${s.fmtUsd(Number(card.daily_usd))}.`;
          await Promise.all(
            chats.map((chat_id) =>
              s
                .tg("sendMessage", {
                  chat_id,
                  text,
                  parse_mode: "HTML",
                  reply_markup: {
                    inline_keyboard: [
                      [
                        { text: "✅ Approve", callback_data: `cp:a:${pay.id}` },
                        { text: "❌ Decline", callback_data: `cp:d:${pay.id}` },
                      ],
                    ],
                  },
                })
                .catch(() => null),
            ),
          );
          return json({ status: "approval_required", payment_id: pay.id, usd: inv.usd });
        }

        const r = await s.executePayment(pay.id);
        if (r.status === "paid") {
          for (const chat_id of (card.approver_chat_ids ?? []).map(Number))
            void s
              .tg("sendMessage", {
                chat_id,
                text: `💳 ${card.label}: sent ${s.fmtUsd(inv.usd)} at ${inv.merchant}. The TSD settles once the network confirms it.`,
              })
              .catch(() => null);
        }
        return json({ ...merchantStatus(r), payment_id: pay.id, usd: inv.usd });
      },
    },
  },
});
