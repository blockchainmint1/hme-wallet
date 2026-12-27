/**
 * Owner-side tap-card actions. Every call carries an envelope signed by the
 * wallet's card-owner key (m/44'/696969'/1107'/1/0) — no accounts or emails.
 * Each envelope is single-use (burnEnvelope) so a captured request cannot be
 * replayed inside the signature window.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

const envelope = z.object({
  owner: z.string().min(26).max(64),
  ts: z.number().int(),
  action: z.string(),
  body: z.unknown(),
  sig: z.string().min(80).max(120),
});
type Env = z.infer<typeof envelope>;

const rules = z.object({
  label: z.string().trim().min(1).max(40),
  pinRule: z.enum(["always", "above", "never"]),
  pin: z.string().regex(/^\d{4,8}$/).optional(),
  pinAboveUsd: z.number().min(0).max(100_000),
  perTapUsd: z.number().min(0).max(100_000),
  dailyUsd: z.number().min(0).max(1_000_000),
});

const linkBody = rules.extend({
  uid: z.string().min(4).max(64),
  pocketIndex: z.number().int().min(0).max(999),
  pocketAddress: z.string().min(26).max(40),
  pocketKeyHex: z.string().regex(/^[0-9a-f]{64}$/),
  returnAddress: z.string().min(26).max(40),
});

function code(): string {
  const b = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(b, (x) => x.toString(36).padStart(2, "0")).join("").slice(0, 10).toUpperCase();
}

/** Verify the owner signature, then burn the request so it can't be sent twice. */
async function open(s: typeof import("./card.server"), data: Env, action: string): Promise<string> {
  const owner = s.verifyOwner(data, action);
  await s.burnEnvelope(data);
  return owner;
}

export const linkCard = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) => envelope.parse(raw))
  .handler(async ({ data }) => {
    const s = await import("./card.server");
    const owner = await open(s, data, "link");
    const b = linkBody.parse(data.body);
    if (s.p2pkhFromPriv(Buffer.from(b.pocketKeyHex, "hex")) !== b.pocketAddress) throw new Error("Pocket key doesn't match its address");
    if (!b.pin) throw new Error("A PIN is required for every tap");
    const uid = s.normalizeUid(b.uid);
    if (uid.length < 4) throw new Error("Card ID looks too short");
    const pin = await s.hashPin(b.pin);
    const db = await s.admin();
    const telegram_code = code();
    const { data: card, error } = await db
      .from("nfc_cards")
      .insert({
        owner_address: owner,
        uid_hash: s.uidHash(uid),
        uid_hint: uid.slice(-4),
        label: b.label,
        pocket_account: b.pocketIndex,
        pocket_address: b.pocketAddress,
        return_address: b.returnAddress,
        pin_hash: pin.hash,
        pin_salt: pin.salt,
        pin_rule: "always",
        pin_above_usd: b.pinAboveUsd,
        per_tap_usd: b.perTapUsd,
        daily_usd: b.dailyUsd,
        telegram_code,
        enabled: true,
      })
      .select("id")
      .single();
    if (error) throw new Error(error.code === "23505" ? "That card is already linked" : "Couldn't link the card");
    const { error: kErr } = await db.from("nfc_card_keys").insert({ card_id: card.id, enc_key: await s.encryptKey(b.pocketKeyHex) });
    if (kErr) {
      await db.from("nfc_cards").delete().eq("id", card.id);
      throw new Error("Couldn't store the card key");
    }
    return { id: card.id };
  });

export const updateCard = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) => envelope.parse(raw))
  .handler(async ({ data }) => {
    const s = await import("./card.server");
    const owner = await open(s, data, "update");
    const b = rules
      .partial()
      .extend({
        cardId: z.string().uuid(),
        enabled: z.boolean().optional(),
        unlock: z.boolean().optional(),
        newTelegramCode: z.boolean().optional(),
        clearApprovers: z.boolean().optional(),
      })
      .parse(data.body);
    const db = await s.admin();
    const { data: card } = await db.from("nfc_cards").select("id, status, pin_hash").eq("id", b.cardId).eq("owner_address", owner).single();
    if (!card || card.status === "killed") throw new Error("Card not found");
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (b.label) patch["label"] = b.label;
    if (b.pinRule) patch["pin_rule"] = "always";
    if (b.pinAboveUsd != null) patch["pin_above_usd"] = b.pinAboveUsd;
    if (b.perTapUsd != null) patch["per_tap_usd"] = b.perTapUsd;
    if (b.dailyUsd != null) patch["daily_usd"] = b.dailyUsd;
    if (b.enabled != null) patch["enabled"] = b.enabled;
    if (b.pin) {
      const h = await s.hashPin(b.pin);
      patch["pin_hash"] = h.hash;
      patch["pin_salt"] = h.salt;
    }
    if ((b.pinRule || b.unlock || b.enabled) && !b.pin && !card.pin_hash) throw new Error("Set a PIN before activating the card");
    if (b.unlock) {
      patch["status"] = "active";
      patch["wrong_pins"] = 0;
    }
    if (b.newTelegramCode) patch["telegram_code"] = code();
    if (b.clearApprovers) patch["approver_chat_ids"] = [];
    const { error } = await db.from("nfc_cards").update(patch as never).eq("id", card.id);
    if (error) throw new Error("Couldn't save the card settings");
    return { ok: true };
  });

/**
 * Stop the card for good and delete the service's copy of its key. The
 * wallet empties the pocket on-device first (Move back / Lost-Remove rules);
 * `sweep` asks the service to send whatever it still finds to the return
 * address before the key goes — the owner's "Remove anyway" override, and
 * the behaviour older clients expect.
 */
export const killCard = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) => envelope.parse(raw))
  .handler(async ({ data }) => {
    const s = await import("./card.server");
    const owner = await open(s, data, "kill");
    const b = z.object({ cardId: z.string().uuid(), sweep: z.boolean().optional() }).parse(data.body);
    const sweep = b.sweep ?? true;
    const db = await s.admin();
    const { data: card } = await db.from("nfc_cards").select("*").eq("id", b.cardId).eq("owner_address", owner).single();
    if (!card) throw new Error("Card not found");
    await db
      .from("nfc_cards")
      .update({ status: "killed", enabled: false, telegram_code: null, updated_at: new Date().toISOString() })
      .eq("id", card.id);
    await db
      .from("nfc_card_payments")
      .update({ status: "declined", reason: "Card removed", decided_at: new Date().toISOString() })
      .eq("card_id", card.id)
      .eq("status", "approval");
    const { data: k } = await db.from("nfc_card_keys").select("enc_key").eq("card_id", card.id).maybeSingle();
    let txid: string | null = null;
    let note = "";
    if (k) {
      if (sweep) {
        try {
          txid = await s.pocketSpends.run(card.pocket_address, async () => {
            const tsd = await s.tsdBalanceUnits(card.pocket_address);
            return s.sendFromPocket(k.enc_key, card.return_address, tsd, true);
          });
        } catch (e) {
          note = (e as Error).message;
        }
      }
      await db.from("nfc_card_keys").delete().eq("card_id", card.id);
    }
    return { txid, note };
  });

/** Read-only check that a physical card is the linked one; never returns its ID. */
export const checkCardUid = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) => envelope.parse(raw))
  .handler(async ({ data }) => {
    const s = await import("./card.server");
    const owner = await open(s, data, "check");
    const b = z.object({ cardId: z.string().uuid(), uid: z.string().min(4).max(64) }).parse(data.body);
    const db = await s.admin();
    const { data: card, error } = await db
      .from("nfc_cards")
      .select("id")
      .eq("id", b.cardId)
      .eq("owner_address", owner)
      .eq("uid_hash", s.uidHash(b.uid))
      .neq("status", "killed")
      .maybeSingle();
    if (error) throw new Error("Couldn't verify this card");
    return { matches: !!card };
  });

export const listCards = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) => envelope.parse(raw))
  .handler(async ({ data }) => {
    const s = await import("./card.server");
    const owner = await open(s, data, "list");
    const db = await s.admin();
    const { data: cards } = await db
      .from("nfc_cards")
      .select("id, label, status, enabled, uid_hint, pocket_account, pocket_address, return_address, pin_rule, pin_above_usd, per_tap_usd, daily_usd, telegram_code, approver_chat_ids, wrong_pins, created_at")
      .eq("owner_address", owner)
      .neq("status", "killed")
      .order("created_at");
    const out = [];
    for (const c of cards ?? []) {
      const { data: pays } = await db
        .from("nfc_card_payments")
        .select("id, merchant, usd, status, reason, txid, created_at")
        .eq("card_id", c.id)
        .order("created_at", { ascending: false })
        .limit(20);
      out.push({
        id: c.id,
        label: c.label,
        status: c.status,
        enabled: c.enabled,
        uidHint: c.uid_hint,
        pocketIndex: c.pocket_account,
        pocketAddress: c.pocket_address,
        returnAddress: c.return_address,
        pinRule: c.pin_rule,
        pinAboveUsd: Number(c.pin_above_usd),
        perTapUsd: Number(c.per_tap_usd),
        dailyUsd: Number(c.daily_usd),
        telegramCode: c.telegram_code,
        approvers: (c.approver_chat_ids ?? []).length,
        wrongPins: c.wrong_pins,
        payments: (pays ?? []).map((p) => ({ ...p, usd: Number(p.usd) })),
      });
    }
    // Pocket numbers already used by this owner, killed cards included, so a
    // new card never reuses a pocket whose key the service once held.
    const { data: used } = await db.from("nfc_cards").select("pocket_account").eq("owner_address", owner);
    return {
      cards: out,
      usedIndices: (used ?? []).map((u) => u.pocket_account),
      bot: process.env["CARD_TELEGRAM_BOT"] || "hme_notify_bot",
    };
  });
