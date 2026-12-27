/**
 * Owner-side tap-card actions. Every call carries an envelope signed by the
 * wallet's card-owner key (m/44'/696969'/1107'/1/0) — no accounts or emails.
 * Each envelope carries a random tag inside the signed body and is single-use
 * (burnEnvelope), so a captured request cannot be replayed inside the
 * signature window. Requests from wallet builds without the tag are refused.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { findBroadcastTx, submitTxcHex, TxcBroadcastRejectedError, TxcBroadcastUncertainError } from "@/lib/txc/broadcast-submit";
import { recheckTxcAttempt } from "@/lib/txc/broadcast-recheck";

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

/** What a kill request must say about the card, so the signed intent names the pocket it shuts down. */
const cardBinding = z.object({
  cardId: z.string().uuid(),
  pocketIndex: z.number().int().min(0).max(999),
  pocketAddress: z.string().min(26).max(40),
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

/**
 * Payments on this card the service has not finished with: every pending row,
 * whether claimed, submitted or waiting. The same rule card_kill applies, so
 * nothing this reports as clear can still block the final step.
 */
async function inFlightCount(db: Awaited<ReturnType<typeof import("./card.server").admin>>, cardId: string): Promise<number> {
  const { count, error } = await db
    .from("nfc_card_payments")
    .select("id", { count: "exact", head: true })
    .eq("card_id", cardId)
    .eq("status", "pending");
  if (error || typeof count !== "number") throw new Error("Couldn't check this card's payments");
  return count;
}

function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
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
    // Card and key in one transaction; the pocket number must be the owner's
    // next one, and the database refuses a UID that is live or a pocket ever used.
    const { data: id, error } = await db.rpc("card_link", {
      p_owner: owner,
      p_uid_hash: s.uidHash(uid),
      p_uid_hint: uid.slice(-4),
      p_label: b.label,
      p_pocket_account: b.pocketIndex,
      p_pocket_address: b.pocketAddress,
      p_return_address: b.returnAddress,
      p_pin_hash: pin.hash,
      p_pin_salt: pin.salt,
      p_per_tap_usd: b.perTapUsd,
      p_daily_usd: b.dailyUsd,
      p_telegram_code: code(),
      p_enc_key: await s.encryptKey(b.pocketKeyHex),
    });
    if (error || !id) {
      const m = error?.message ?? "";
      if (/pocket_index_stale/.test(m)) throw new Error("Pocket number out of date — try again");
      if (error?.code === "23505" && /uid/.test(m)) throw new Error("That card is already linked");
      if (error?.code === "23505") throw new Error("That pocket is already in use — try again");
      throw new Error("Couldn't link the card");
    }
    return { id: id as string };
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
        /** true: take the removal lock (off, cannot be turned on, no new taps). false: release it; the card stays off. */
        removing: z.boolean().optional(),
        unlock: z.boolean().optional(),
        newTelegramCode: z.boolean().optional(),
        clearApprovers: z.boolean().optional(),
      })
      .parse(data.body);
    const db = await s.admin();
    const { data: card, error: readError } = await db
      .from("nfc_cards")
      .select("id, status, pin_hash, removing_since")
      .eq("id", b.cardId)
      .eq("owner_address", owner)
      .maybeSingle();
    if (readError) throw new Error("Couldn't read the card");
    if (!card || card.status === "killed") throw new Error("Card not found");
    let inFlight = 0;
    // Lifecycle changes go through the database functions, which make the
    // state change and the cancellation of waiting taps one transaction and
    // move the card's lifecycle version so no older view can act on it.
    if (b.removing === true) {
      const { data: r, error } = await db.rpc("card_begin_removal", { p_card_id: card.id, p_owner: owner });
      if (error) throw new Error(error.message.includes("not found") ? "Card not found" : "Couldn't lock the card for removal");
      inFlight = num((r as { in_flight?: unknown } | null)?.in_flight, Number.NaN);
      if (!Number.isFinite(inFlight)) throw new Error("Couldn't lock the card for removal");
    } else if (b.removing === false) {
      const { error } = await db.rpc("card_keep", { p_card_id: card.id, p_owner: owner });
      if (error) throw new Error("Couldn't keep the card");
    }
    if (b.enabled != null) {
      if (b.enabled && !b.pin && !card.pin_hash) throw new Error("Set a PIN before activating the card");
      if (b.enabled && card.removing_since) throw new Error("This card is being removed and cannot be turned on");
    }
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (b.label) patch["label"] = b.label;
    if (b.pinRule) patch["pin_rule"] = "always";
    if (b.pinAboveUsd != null) patch["pin_above_usd"] = b.pinAboveUsd;
    if (b.perTapUsd != null) patch["per_tap_usd"] = b.perTapUsd;
    if (b.dailyUsd != null) patch["daily_usd"] = b.dailyUsd;
    if (b.pin) {
      const h = await s.hashPin(b.pin);
      patch["pin_hash"] = h.hash;
      patch["pin_salt"] = h.salt;
    }
    if ((b.pinRule || b.unlock) && !b.pin && !card.pin_hash) throw new Error("Set a PIN before activating the card");
    if (b.unlock) {
      patch["status"] = "active";
      patch["wrong_pins"] = 0;
    }
    if (b.newTelegramCode) patch["telegram_code"] = code();
    if (b.clearApprovers) patch["approver_chat_ids"] = [];
    if (Object.keys(patch).length > 1) {
      // The write names the owner and refuses a removed card; it must change exactly one row.
      const { data: written, error } = await db
        .from("nfc_cards")
        .update(patch as never)
        .eq("id", card.id)
        .eq("owner_address", owner)
        .neq("status", "killed")
        .select("id");
      if (error || !written?.length) throw new Error("Couldn't save the card settings");
    }
    if (b.enabled != null) {
      const { data: r, error } = await db.rpc("card_set_enabled", { p_card_id: card.id, p_owner: owner, p_enabled: b.enabled });
      if (error) {
        if (/being removed/.test(error.message)) throw new Error("This card is being removed and cannot be turned on");
        if (/PIN/.test(error.message)) throw new Error("Set a PIN before activating the card");
        throw new Error(b.enabled ? "Couldn't turn the card on" : "The card could not be turned off — check its spends");
      }
      inFlight = num((r as { in_flight?: unknown } | null)?.in_flight, Number.NaN);
      if (!Number.isFinite(inFlight)) throw new Error("The card's state could not be confirmed — check its spends");
    }
    return { ok: true, inFlight };
  });

export type KillResult = {
  /** True only when the card is now shut down and its key deleted. */
  killed: boolean;
  /** The service's sweep, when one was broadcast. */
  txid: string | null;
  note: string;
};

/** One fallback sweep the service journaled, as the database keeps it. */
type SweepRow = { txid: string; hex: string; inputs: string[] | null; status: string; created_at: string; tsd_units: number };

/**
 * Account for every fallback sweep journaled for this card before anything
 * new is built or deleted. A sweep the network has is marked sent; one that
 * is proven absent with its coins unspent is marked not_sent (and, when its
 * exact bytes can still be submitted, they are submitted again rather than a
 * new transaction built); anything in between stays unresolved and blocks.
 * Returns the open sweep when one remains, else null.
 */
async function reconcileSweeps(
  db: Awaited<ReturnType<typeof import("./card.server").admin>>,
  cardId: string,
): Promise<{ open: SweepRow | null; lastSent: SweepRow | null }> {
  const { data, error } = await db
    .from("nfc_card_sweeps")
    .select("txid, hex, inputs, status, created_at, tsd_units")
    .eq("card_id", cardId)
    .order("created_at", { ascending: true });
  if (error) throw new Error("Couldn't read this card's earlier transfers");
  const mark = async (txid: string, status: string, note?: string) => {
    const { data: w, error: e } = await db
      .from("nfc_card_sweeps")
      .update({ status, resolved_at: new Date().toISOString(), ...(note ? { note: note.slice(0, 200) } : {}) })
      .eq("txid", txid)
      .select("txid");
    if (e || !w?.length) throw new Error("Couldn't record the earlier transfer's state");
  };
  let lastSent: SweepRow | null = null;
  for (const row of (data ?? []) as SweepRow[]) {
    if (row.status === "sent" || row.status === "confirmed") {
      lastSent = row;
      continue;
    }
    if (row.status === "rejected" || row.status === "not_sent") continue;
    // submitting or uncertain: ask the network about exactly this transaction.
    let found: boolean;
    try {
      found = await findBroadcastTx(row.txid);
    } catch {
      return { open: row, lastSent };
    }
    if (found) {
      await mark(row.txid, "sent");
      lastSent = row;
      continue;
    }
    const verdict = await recheckTxcAttempt(row.txid, row.inputs ?? [], Date.parse(row.created_at));
    if (verdict !== "not-sent") return { open: row, lastSent };
    // Proven absent with its coins still in the pocket: the exact bytes go again.
    try {
      const txid = await submitTxcHex(row.hex);
      if (txid !== row.txid) throw new Error("The network returned a different transaction id");
      await mark(row.txid, "sent");
      lastSent = row;
    } catch (e) {
      if (e instanceof TxcBroadcastRejectedError) {
        await mark(row.txid, "rejected", e.message);
        continue;
      }
      if (e instanceof TxcBroadcastUncertainError) {
        await mark(row.txid, "uncertain");
        return { open: row, lastSent };
      }
      throw e;
    }
  }
  return { open: null, lastSent };
}

/**
 * Stop the card for good and delete the service's copy of its key. The
 * wallet empties the pocket on-device first (Move back / Lost-Remove rules);
 * `sweep` asks the service to send whatever it still finds in the pocket to
 * the card's return address before the key goes — the owner's "Remove
 * anyway" override. The request names the pocket and return address the
 * wallet derived; they must match the card's record, the stored key must
 * derive that pocket, every earlier fallback sweep must be accounted for, and
 * the database re-checks the binding at the final step, or nothing happens.
 * A sweep is never a reason to delete the key on an uncertain outcome.
 */
export const killCard = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) => envelope.parse(raw))
  .handler(async ({ data }): Promise<KillResult> => {
    const s = await import("./card.server");
    const owner = await open(s, data, "kill");
    const b = cardBinding.extend({ sweep: z.boolean().optional() }).parse(data.body);
    const sweep = b.sweep ?? false;
    const db = await s.admin();
    const { data: card, error: readError } = await db
      .from("nfc_cards")
      .select("*")
      .eq("id", b.cardId)
      .eq("owner_address", owner)
      .maybeSingle();
    if (readError) throw new Error("Couldn't read the card");
    if (!card) throw new Error("Card not found");
    if (card.pocket_account !== b.pocketIndex || card.pocket_address !== b.pocketAddress || card.return_address !== b.returnAddress)
      throw new Error("This card's record does not match your wallet, so nothing was changed");
    if (card.status === "killed") return { killed: true, txid: null, note: "" };
    // The removal lock first: off, no new claims, and no re-enable from anywhere while this runs.
    const { data: lock, error: lockError } = await db.rpc("card_begin_removal", { p_card_id: card.id, p_owner: owner });
    if (lockError) throw new Error("Couldn't turn the card off");
    if (num((lock as { in_flight?: unknown } | null)?.in_flight, Number.NaN) !== 0)
      throw new Error("A tap on this card is still being sent — try again in a minute");
    const { data: k, error: keyError } = await db.from("nfc_card_keys").select("enc_key").eq("card_id", card.id).maybeSingle();
    if (keyError) throw new Error("Couldn't read the card's key record");
    let note = "";
    if (!k) {
      // A live card with no key on file: the service cannot spend from it, so
      // shutting it down is safe, but the state is named rather than passed off.
      note = "The card service had no key on file for this card; its pocket was not touched.";
    } else if (!(await s.keyDerivesPocket(k.enc_key, card.pocket_address))) {
      throw new Error("The card service's key record does not derive this card's pocket. Nothing was changed; contact support before removing this card.");
    }
    // Every earlier fallback sweep is accounted for before anything new is built or deleted.
    const earlier = await reconcileSweeps(db, card.id);
    if (earlier.open)
      return {
        killed: false,
        txid: earlier.open.txid,
        note: "An earlier transfer from this card's pocket is not yet confirmed by the network. The card was not removed; try again in a few minutes.",
      };
    let txid: string | null = earlier.lastSent?.txid ?? null;
    if (k && sweep) {
      const ledger = await s.pocketSpendsLedger();
      try {
        const r = await ledger.run(card.pocket_address, async () => {
          // Unknown TSD is never treated as zero: that would move the fee money and strand the TSD.
          // Reserved TSD is still settling in the token layer and cannot be moved yet.
          const tsd = await s.tsdPocketBalance(card.pocket_address);
          if (tsd.reserved > 0n) throw new ReservedTsdError();
          return s.sendFromPocketDetailed(k.enc_key, card.return_address, tsd.available, {
            sweepAll: true,
            expectFrom: card.pocket_address,
            beforeBroadcast: async (localTxid, inputs, hex) => {
              const { error } = await db.from("nfc_card_sweeps").insert({
                txid: localTxid,
                card_id: card.id,
                pocket_address: card.pocket_address,
                to_address: card.return_address,
                tsd_units: Number(tsd.available),
                inputs,
                hex,
              });
              if (error && error.code !== "23505") throw new Error("Couldn't record the sweep, so nothing was sent");
            },
          });
        });
        txid = r.txid;
        const { data: w, error } = await db.from("nfc_card_sweeps").update({ status: "sent" }).eq("txid", r.txid).select("txid");
        if (error || !w?.length)
          return { killed: false, txid: r.txid, note: "The transfer was sent but its record could not be updated. The card was not removed; try again in a few minutes." };
        if (r.remainingInputs > 0)
          return {
            killed: false,
            txid: r.txid,
            note: `The pocket held more coins than one transfer carries; ${r.remainingInputs} remain. The card was not removed; try again once this transfer confirms.`,
          };
      } catch (e) {
        if (e instanceof TxcBroadcastUncertainError) {
          // The transaction may or may not be out there. Keep the key and the record; the owner tries again later.
          await db.from("nfc_card_sweeps").update({ status: "uncertain" }).eq("txid", e.txid);
          return { killed: false, txid: e.txid, note: "The sweep was submitted but not confirmed by the network. The card was not removed; try again in a few minutes." };
        }
        if (e instanceof TxcBroadcastRejectedError) {
          const { error } = await db.from("nfc_card_sweeps").update({ status: "rejected", note: e.message.slice(0, 200) }).eq("txid", e.txid);
          if (error) return { killed: false, txid: e.txid, note: "The network refused the transfer and its record could not be updated. The card was not removed." };
          note = e.message.slice(0, 160);
        } else if (e instanceof ReservedTsdError) {
          return { killed: false, txid: null, note: e.message };
        } else if (/no TXC|Not enough TXC|needs a little more TXC/.test((e as Error).message)) {
          note = (e as Error).message;
        } else {
          throw e; // unknown balance, bad key, bad fee: the card stays as it is
        }
      }
    }
    const { data: killed, error: killError } = await db.rpc("card_kill", {
      p_card_id: card.id,
      p_owner: owner,
      p_pocket_account: b.pocketIndex,
      p_pocket_address: b.pocketAddress,
      p_return_address: b.returnAddress,
    });
    if (killError || killed !== true) {
      const m = killError?.message ?? "";
      if (m.includes("still being sent")) throw new Error("A tap on this card is still being sent — try again in a minute");
      if (m.includes("not yet accounted")) throw new Error("An earlier transfer from this card is not yet confirmed — try again in a few minutes");
      if (m.includes("does not match")) throw new Error("This card's record does not match your wallet, so nothing was changed");
      throw new Error("Couldn't remove the card");
    }
    return { killed: true, txid, note };
  });

class ReservedTsdError extends Error {
  constructor() {
    super("Some of this card's TSD is reserved by the token layer and cannot be moved yet. The card was not removed; try again in a few minutes.");
    this.name = "ReservedTsdError";
  }
}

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

/** How many taps the service has claimed or submitted on this card and not finished with. */
export const cardInFlight = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) => envelope.parse(raw))
  .handler(async ({ data }) => {
    const s = await import("./card.server");
    const owner = await open(s, data, "inflight");
    const b = z.object({ cardId: z.string().uuid() }).parse(data.body);
    const db = await s.admin();
    const { data: card, error } = await db.from("nfc_cards").select("id").eq("id", b.cardId).eq("owner_address", owner).maybeSingle();
    if (error) throw new Error("Couldn't read the card");
    if (!card) throw new Error("Card not found");
    return { inFlight: await inFlightCount(db, card.id) };
  });

export const listCards = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) => envelope.parse(raw))
  .handler(async ({ data }) => {
    const s = await import("./card.server");
    const owner = await open(s, data, "list");
    const db = await s.admin();
    const { data: cards, error } = await db
      .from("nfc_cards")
      .select("id, label, status, enabled, uid_hint, pocket_account, pocket_address, return_address, pin_rule, pin_above_usd, per_tap_usd, daily_usd, telegram_code, approver_chat_ids, wrong_pins, created_at, removing_since, lifecycle_version")
      .eq("owner_address", owner)
      .neq("status", "killed")
      .order("created_at");
    if (error) throw new Error("Couldn't load your cards");
    const out = [];
    for (const c of cards ?? []) {
      const { data: pays, error: payError } = await db
        .from("nfc_card_payments")
        .select("id, merchant, usd, status, reason, txid, created_at, tsd_valid, card_id, pay_to, amount_units")
        .eq("card_id", c.id)
        .order("created_at", { ascending: false })
        .limit(20);
      if (payError) throw new Error("Couldn't load this card's spends");
      out.push({
        id: c.id,
        label: c.label,
        status: c.status,
        enabled: c.enabled,
        /** The removal lock is held (by this or another of the owner's devices). */
        removing: !!c.removing_since,
        lifecycle: c.lifecycle_version,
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
        payments: await Promise.all((pays ?? []).map(async (p) => ({
          id: p.id,
          merchant: p.merchant,
          usd: Number(p.usd),
          status: p.status,
          reason: p.reason,
          txid: p.txid,
          created_at: p.created_at,
          settlement: p.status === "paid" ? ((await s.settlementOf(p, db, c.pocket_address)) ?? "txc_accepted") : null,
        }))),
      });
    }
    // Pocket numbers already used by this owner, killed cards included, so a
    // new card never reuses a pocket whose key the service once held.
    const { data: used, error: usedError } = await db.from("nfc_cards").select("pocket_account").eq("owner_address", owner);
    if (usedError) throw new Error("Couldn't load your cards");
    return {
      cards: out,
      usedIndices: (used ?? []).map((u) => u.pocket_account),
      bot: process.env["CARD_TELEGRAM_BOT"] || "hme_notify_bot",
    };
  });
