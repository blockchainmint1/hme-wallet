/**
 * Emptying and removing a tap card, as rules with no screen attached.
 *
 * One promise holds this together: a card leaves the owner's list only after
 * EVERY transfer this device ever sent from its pocket is confirmed in a block,
 * the token layer has confirmed any TSD each of them carried, AND a fresh read
 * shows the pocket empty. A broadcast is not proof that funds arrived: the
 * network can drop a transaction, the token layer can refuse the TSD part
 * while the TXC still moves, and a pocket with more than 100 coins needs more
 * than one transfer. Until all of that is settled the card stays listed,
 * turned off, with each transfer recorded on this device BEFORE it is
 * broadcast, so a closed tab or a lost reply never loses track of what was
 * attempted, and no later transfer can push an earlier unsettled one out of
 * the record.
 *
 * The card's pocket address comes from this wallet's own derivation (the
 * caller verifies it against the service's record before building a
 * PocketCard), and every transfer pays the wallet's own first receive address.
 *
 * Nothing is signed until the owner has passed a fresh check: the pocket is
 * inspected with an unsigned plan, and only `sign` touches the key. A
 * transfer the network never listed is submitted again byte for byte, never
 * rebuilt, until the node has definitely refused it.
 *
 * Everything that touches the network, the keys or storage is passed in, so
 * the same rules run on the cards page and in tests.
 */
import type { BuiltSweep, SweepPlan } from "./pocket-sweep";

/** A card whose pocket address THIS device derived and checked against the service's record. */
export type PocketCard = { id: string; index: number; address: string; enabled: boolean };

export type PocketReading = {
  /** TSD the pocket can spend now. */
  tsdUnits: bigint | null;
  /** TSD the token layer is holding for the pocket (a pending trade or send): not movable yet. */
  tsdReservedUnits: bigint | null;
  txcSats: number | null;
  /** Unconfirmed transactions touching the pocket; null when unknown. */
  pendingTxs: number | null;
};

/** The token layer's verdict on a transfer that carried TSD. */
export type TsdVerdict =
  /** The transfer carried no TSD. */
  | { kind: "none" }
  /** Not judged yet, or the node could not be asked. */
  | { kind: "unknown" }
  /** Valid, to the expected wallet, property and amount. */
  | { kind: "settled" }
  /** The token layer refused the TSD part; the TXC still moved. */
  | { kind: "rejected"; reason?: string }
  /** Valid, but not the recipient, property or amount this device sent. Never trusted. */
  | { kind: "mismatch"; why: string };

export type TransferState =
  | { state: "pending" | "missing" | "unknown" }
  | { state: "confirmed"; tsd: TsdVerdict };

/**
 * A transfer this device built out of a card pocket. It stays on record,
 * whatever happens to it, until the card is removed or every transfer from
 * the pocket is settled and the owner has seen the result.
 *
 * submitting: recorded, broadcast not yet answered.
 * sent:       the network took it (or listed it later).
 * settled:    confirmed in a block, and its TSD (if any) judged by the token layer: see `verdict`.
 * rejected:   the node definitely refused these bytes, with the exact transaction absent; nothing moved.
 */
export type PendingTransfer = {
  cardId: string;
  index: number;
  txid: string;
  /** The exact coins it spends, as txid:vout. */
  inputs: string[];
  /** The wallet address it pays. */
  to: string;
  /** TSD units carried, as a decimal string (0 when it carried TXC only). */
  tsdUnits: string;
  /** Everything the wallet receives in TXC from this transfer, in satoshis. */
  txcSats: number;
  feeSats: number;
  /** The pocket held more coins than one transfer can carry. */
  moreCoins: boolean;
  /** The signed bytes, so exactly this transaction can be submitted again. Absent on records from older builds. */
  hex?: string;
  state: "submitting" | "sent" | "settled" | "rejected";
  /** Set once settled: what the token layer said about the TSD it carried. */
  verdict?: "none" | "settled" | "rejected";
  at: number;
};

export const isOpen = (t: PendingTransfer): boolean => t.state === "submitting" || t.state === "sent";

/**
 * What this device remembers about cards between visits: every transfer it
 * sent from each pocket, and which cards the owner asked to remove. The two
 * are kept apart because a removal can be wanted before any transfer exists
 * (the pocket had no fee money, or the transfer could not be sent).
 * Every method may throw when the device's storage fails or a card's record
 * is damaged; the rules treat that as a reason to do nothing.
 */
export interface PendingStore {
  /** Every transfer on record for the card, oldest first. */
  list(cardId: string): PendingTransfer[];
  /** The latest transfer still open (submitting or sent), if any. */
  get(cardId: string): PendingTransfer | null;
  /** Add or replace (by txid) a transfer. */
  set(p: PendingTransfer): void;
  /** Forget the card's transfers once they are all settled. The wish to remove the card, if any, is kept. */
  clear(cardId: string): void;
  all(): PendingTransfer[];
  removing(cardId: string): boolean;
  setRemoving(cardId: string, on: boolean): void;
  /** Every card with a transfer on record, a removal wanted, or a damaged record. */
  tracked(): string[];
  /** Forget everything about a card that is gone. */
  forget(cardId: string): void;
}

export type KillOutcome = {
  /** True only when the service reports the card shut down and its key deleted. */
  killed: boolean;
  txid?: string | null;
  note?: string;
};

export type RemovalDeps = {
  balance(address: string): Promise<PocketReading>;
  /** Taps the card service has claimed or submitted and not finished with. */
  inFlight(cardId: string): Promise<number>;
  /** Inspect the pocket and work out, without any key, what emptying it would take. */
  plan(card: PocketCard, reading: { tsdUnits: bigint; txcSats: number }): Promise<SweepPlan>;
  /** Sign, on this device, the transfer that empties the pocket. Called only after `approve`. Never broadcasts. */
  sign(card: PocketCard, reading: { tsdUnits: bigint; txcSats: number }): Promise<BuiltSweep>;
  /** A fresh owner check (fingerprint, Face ID or password) right before this device signs or overrides. */
  approve(reason: string): Promise<boolean>;
  broadcast(hex: string): Promise<string>;
  status(transfer: PendingTransfer): Promise<TransferState>;
  /** For each coin, whether anything has spent it (mempool included). */
  outspent(inputs: readonly string[]): Promise<("spent" | "unspent")[]>;
  /**
   * Take the service's removal lock: the card is off, cannot be turned on
   * from any device, and no tap can be claimed. Idempotent. Returns how many
   * taps are still in flight there.
   */
  lock(cardId: string): Promise<{ inFlight: number }>;
  /** Release the removal lock; the card stays off. */
  unlock(cardId: string): Promise<void>;
  /**
   * Shut the card down for good: the service deletes its copy of the pocket
   * key. With `sweep`, the service first sends whatever it can find in the
   * pocket home (the owner's override, used only when this device could not).
   */
  kill(card: PocketCard, sweep: boolean): Promise<KillOutcome>;
  /** Throws when the unlocked wallet, profile or session is no longer the one these rules started with. */
  assertSession(): void;
  store: PendingStore;
  now(): number;
};

/** How long a transfer the network has no record of is still treated as "on its way". */
export const MISSING_GRACE_MS = 20 * 60 * 1000;

export type Outcome =
  /** Nothing in progress for this card. */
  | { kind: "idle" }
  /** Move back found nothing worth moving. */
  | { kind: "nothing" }
  /** The owner did not pass the fresh check; nothing was signed or changed. */
  | { kind: "not-approved" }
  /** A transfer was just broadcast. Not yet confirmed. */
  | { kind: "sent"; transfer: PendingTransfer }
  /** A transfer is on its way; nothing to do but wait. */
  | { kind: "waiting"; transfer: PendingTransfer }
  /** The pocket has unconfirmed activity, reserved TSD, or the service is mid-tap: not ours to judge yet. */
  | { kind: "busy"; why?: string }
  /** Status or balance could not be read, or two sources disagree. The card stays where it is. */
  | { kind: "unknown"; why: string; transfer?: PendingTransfer }
  /** The network has had no record of the transfer for a while and its coins are unspent. Safe to submit again. */
  | { kind: "not-found"; transfer: PendingTransfer }
  /** The TXC network confirmed the transfer; the token layer has not yet confirmed the TSD it carried. */
  | { kind: "tsd-unverified"; transfer: PendingTransfer }
  /** The card is turned off for removal and still holds funds; nothing is on its way. */
  | { kind: "holding"; tsd: number; txc: number }
  /** TXC too small to pay for its own transfer. Only the owner's override moves on. */
  | { kind: "dust"; txc: number; transfer?: PendingTransfer }
  /** Confirmed, but TXC remains (more coins than one transfer carries). */
  | { kind: "more-coins"; txc: number; transfer?: PendingTransfer }
  /** Confirmed, but TSD is still in the pocket and can be sent again. */
  | { kind: "tsd-left"; tsd: number; rejected: boolean; transfer?: PendingTransfer }
  /** TSD is in the pocket and there is too little TXC to pay for moving it. */
  | { kind: "needs-fee"; tsd: number; txc: number; transfer?: PendingTransfer }
  /** Move back finished: confirmed and the pocket is empty. */
  | { kind: "done"; transfer: PendingTransfer }
  /** The card has been shut down and has left the list. `serviceTxid` is set
   *  when the owner's override asked the service to sweep what was left. */
  | { kind: "removed"; transfer?: PendingTransfer; serviceTxid?: string | null; note?: string }
  /** The service submitted a sweep it could not confirm. The card stays, with its key, until it is. */
  | { kind: "remove-uncertain"; txid?: string | null; note?: string; transfer?: PendingTransfer }
  /** Shutting the card down failed. It will be tried again. */
  | { kind: "remove-failed"; why: string; transfer?: PendingTransfer };

const message = (e: unknown, fallback: string) =>
  e instanceof Error && e.message ? e.message : fallback;

export const tsdOf = (units: bigint): number => Number(units) / 1e8;
export const txcOf = (sats: number): number => sats / 1e8;

type Pocket =
  | { kind: "unknown"; why: string }
  | { kind: "busy"; why: string }
  | { kind: "empty"; settled: boolean }
  | { kind: "dust"; txc: number }
  | { kind: "needs-fee"; tsd: number; txc: number }
  | { kind: "funds"; tsdUnits: bigint; txcSats: number };

const wholeSats = (n: number | null): n is number => n != null && Number.isSafeInteger(n) && n >= 0;

/**
 * Read the pocket fresh and work out, without any key, what emptying it would
 * take. "Empty" means the balance reads zero AND the coin list is empty: the
 * two sources must agree, and the planner is the judge of whether TXC can pay
 * for its own transfer, so the rules never guess at fee levels.
 */
async function inspect(deps: RemovalDeps, card: PocketCard): Promise<Pocket> {
  let bal: PocketReading;
  try {
    bal = await deps.balance(card.address);
  } catch (e) {
    return { kind: "unknown", why: message(e, "Couldn't read this card's balance") };
  }
  if (bal.tsdUnits == null || bal.tsdUnits < 0n || bal.tsdReservedUnits == null || bal.tsdReservedUnits < 0n || !wholeSats(bal.txcSats))
    return { kind: "unknown", why: "Couldn't read this card's balance — try again in a moment" };
  // Without the count of unconfirmed transactions "empty" can't be trusted yet.
  if (!wholeSats(bal.pendingTxs))
    return { kind: "unknown", why: "Couldn't tell whether this card's pocket has settled — try again in a moment" };
  let inFlight: number;
  try {
    inFlight = await deps.inFlight(card.id);
  } catch (e) {
    return { kind: "unknown", why: message(e, "Couldn't check the card service's payments") };
  }
  if (inFlight > 0)
    return { kind: "busy", why: "A tap on this card is still being sent by the card service. Try again in a minute." };
  // TSD the token layer is holding is still the owner's, and cannot be moved until it is released.
  if (bal.tsdReservedUnits > 0n)
    return { kind: "busy", why: `${tsdOf(bal.tsdReservedUnits).toFixed(2)} TSD in this pocket is still settling in the token layer. Try again in a few minutes.` };
  const settled = bal.pendingTxs === 0;
  let plan: SweepPlan;
  try {
    plan = await deps.plan(card, { tsdUnits: bal.tsdUnits, txcSats: bal.txcSats });
  } catch (e) {
    return { kind: "unknown", why: message(e, "Couldn't prepare the transfer") };
  }
  if (plan.kind === "planned") {
    // The verified coins must add up to the balance the explorer reports.
    if (plan.plan.totalSats !== bal.txcSats)
      return { kind: "unknown", why: "The network's balance and coin list for this pocket disagree — try again in a moment" };
    return { kind: "funds", tsdUnits: bal.tsdUnits, txcSats: bal.txcSats };
  }
  // The balance and the coin list must tell the same story.
  if (plan.totalSats !== bal.txcSats || (plan.coins === 0) !== (bal.txcSats === 0))
    return { kind: "unknown", why: "The network's balance and coin list for this pocket disagree — try again in a moment" };
  if (plan.kind === "needs-fee") return { kind: "needs-fee", tsd: tsdOf(bal.tsdUnits), txc: txcOf(bal.txcSats) };
  if (plan.coins > 0) return { kind: "dust", txc: txcOf(plan.totalSats) };
  if (bal.tsdUnits > 0n) return { kind: "needs-fee", tsd: tsdOf(bal.tsdUnits), txc: 0 };
  return { kind: "empty", settled };
}

/**
 * Where an earlier transfer from this pocket stands. While it is unresolved
 * (on its way, or its status can't be read) nothing new may be sent.
 */
async function standing(
  deps: RemovalDeps,
  p: PendingTransfer,
): Promise<
  | { blocked: Outcome }
  | { blocked: null; state: "missing" }
  | { blocked: null; state: "confirmed"; tsd: TsdVerdict }
> {
  let st: TransferState;
  try {
    st = await deps.status(p);
  } catch (e) {
    return { blocked: { kind: "unknown", why: message(e, "Couldn't check the transfer"), transfer: p } };
  }
  if (st.state === "confirmed") return { blocked: null, state: "confirmed", tsd: st.tsd };
  if (st.state === "unknown")
    return { blocked: { kind: "unknown", why: "Couldn't check the transfer just now", transfer: p } };
  if (st.state === "pending") return { blocked: { kind: "waiting", transfer: p } };
  if (deps.now() - p.at < MISSING_GRACE_MS) return { blocked: { kind: "waiting", transfer: p } };
  return { blocked: null, state: "missing" };
}

/**
 * A transfer the network has had no record of for a while may be submitted
 * again only if every coin it spent is still unspent. A spent coin means
 * something else moved it: never send, never remove, say so.
 */
async function resendable(deps: RemovalDeps, p: PendingTransfer): Promise<Outcome | null> {
  let spends: ("spent" | "unspent")[];
  try {
    spends = await deps.outspent(p.inputs);
  } catch (e) {
    return { kind: "unknown", why: message(e, "Couldn't check the earlier transfer's coins"), transfer: p };
  }
  if (spends.length !== p.inputs.length || spends.some((s) => s !== "unspent"))
    return {
      kind: "unknown",
      why: "A coin from the earlier transfer was spent by a transaction this wallet does not know. Check the pocket's history before anything else is sent.",
      transfer: p,
    };
  return null;
}

/**
 * Account for one confirmed transfer: its TSD verdict decides whether it is
 * settled. Returns the outcome that blocks (unknown verdict, mismatch) or
 * null once the transfer is settled on record.
 */
function settle(deps: RemovalDeps, p: PendingTransfer, tsd: TsdVerdict): Outcome | null {
  if (BigInt(p.tsdUnits) > 0n) {
    if (tsd.kind === "none" || tsd.kind === "unknown") return { kind: "tsd-unverified", transfer: p };
    if (tsd.kind === "mismatch")
      return { kind: "unknown", why: `The confirmed transfer is not what this wallet sent (${tsd.why}). Nothing is removed until this is understood.`, transfer: p };
  }
  const verdict: PendingTransfer["verdict"] = BigInt(p.tsdUnits) > 0n ? (tsd.kind === "rejected" ? "rejected" : "settled") : "none";
  deps.store.set({ ...p, state: "settled", verdict });
  return null;
}

/**
 * Bring every open transfer on record up to date. Returns the outcome that
 * blocks everything else, or, with nothing open, the latest transfer the
 * network never listed (so the caller may submit exactly it again) or null.
 */
async function accountForAll(
  deps: RemovalDeps,
  card: PocketCard,
): Promise<{ blocked: Outcome } | { blocked: null; missing: PendingTransfer | null }> {
  let missing: PendingTransfer | null = null;
  for (const p of deps.store.list(card.id).filter(isOpen)) {
    const was = await standing(deps, p);
    if (was.blocked) return { blocked: was.blocked };
    if (was.state === "missing") {
      const stop = await resendable(deps, p);
      if (stop) return { blocked: stop };
      missing = p;
      continue;
    }
    const stop = settle(deps, p, was.tsd);
    if (stop) return { blocked: stop };
  }
  return { blocked: null, missing };
}

/**
 * Send one emptying transfer from the pocket and record it. Never sends while
 * an earlier transfer is unresolved, and never discards an earlier transfer's
 * record. A transfer the network never listed is submitted again byte for
 * byte; only after the node has definitely refused it is a new one built.
 * Returns without sending when there is nothing to move, when TSD has no fee
 * money, or when the pocket can't be read.
 */
async function sendBatch(
  deps: RemovalDeps,
  card: PocketCard,
  reason: string,
): Promise<Outcome | { kind: "empty"; settled: boolean }> {
  const earlier = await accountForAll(deps, card);
  if (earlier.blocked) return earlier.blocked;
  if (earlier.missing && earlier.missing.hex) {
    const p = earlier.missing;
    const hex = earlier.missing.hex;
    deps.assertSession();
    if (!(await deps.approve(reason))) return { kind: "not-approved" };
    deps.assertSession();
    return submit(deps, { ...p, at: deps.now() }, hex);
  }
  if (earlier.missing) {
    // A record from an older build kept no bytes: its coins are proven unspent
    // and the transaction absent, so it is closed as refused and a new one built.
    deps.store.set({ ...earlier.missing, state: "rejected" });
  }
  const pocket = await inspect(deps, card);
  const last = deps.store.get(card.id) ?? undefined;
  if (pocket.kind === "unknown") return { kind: "unknown", why: pocket.why, transfer: last };
  if (pocket.kind === "busy") return { kind: "busy", why: pocket.why };
  if (pocket.kind === "needs-fee")
    return { kind: "needs-fee", tsd: pocket.tsd, txc: pocket.txc, transfer: last };
  if (pocket.kind === "dust") return { kind: "dust", txc: pocket.txc, transfer: last };
  if (pocket.kind === "empty") return pocket;

  deps.assertSession();
  if (!(await deps.approve(reason))) return { kind: "not-approved" };
  deps.assertSession();
  const built = await deps.sign(card, { tsdUnits: pocket.tsdUnits, txcSats: pocket.txcSats });
  deps.assertSession();
  const transfer: PendingTransfer = {
    cardId: card.id,
    index: card.index,
    txid: built.txid,
    inputs: built.inputs,
    to: built.to,
    tsdUnits: built.tsdUnits.toString(),
    txcSats: built.recipientSats,
    feeSats: built.feeSats,
    moreCoins: built.remainingInputs > 0,
    hex: built.hex,
    state: "submitting",
    at: deps.now(),
  };
  return submit(deps, transfer, built.hex);
}

/**
 * Put the transfer on record, then broadcast exactly these bytes. On record
 * before it leaves this device: a lost reply or a closed tab must never lose
 * what was attempted. If the record can't be kept, nothing is sent.
 */
async function submit(deps: RemovalDeps, transfer: PendingTransfer, hex: string): Promise<Outcome> {
  deps.store.set({ ...transfer, state: "submitting" });
  let txid: string;
  try {
    txid = await deps.broadcast(hex);
  } catch (e) {
    // A definite refusal with the exact transaction absent: nothing moved. The record says so and stays.
    if (isDefiniteRejection(e)) deps.store.set({ ...transfer, state: "rejected" });
    throw e;
  }
  if (txid !== transfer.txid) {
    // The network answered with a different id: keep the record and stop here.
    throw new Error("The network returned a different transaction id; check the pocket before doing anything else.");
  }
  const sent: PendingTransfer = { ...transfer, state: "sent" };
  deps.store.set(sent);
  return { kind: "sent", transfer: sent };
}

/** The TXC node refused the transaction outright (shared broadcast transport marks these). */
function isDefiniteRejection(e: unknown): boolean {
  return !!e && typeof e === "object" && (e as { name?: string }).name === "TxcBroadcastRejectedError";
}

/** Shut the card down for good. Only ever called with an empty pocket or on the owner's explicit override. */
async function shutDown(
  deps: RemovalDeps,
  card: PocketCard,
  transfer: PendingTransfer | undefined,
  sweep: boolean,
): Promise<Outcome> {
  if (sweep) {
    deps.assertSession();
    if (!(await deps.approve("Approve removing this card now"))) return { kind: "not-approved" };
  }
  deps.assertSession();
  let r: KillOutcome;
  try {
    r = await deps.kill(card, sweep);
  } catch (e) {
    return { kind: "remove-failed", why: message(e, "Couldn't remove the card"), transfer };
  }
  if (!r.killed) return { kind: "remove-uncertain", txid: r.txid, note: r.note, transfer };
  deps.store.forget(card.id);
  return { kind: "removed", transfer, serviceTxid: sweep ? (r.txid ?? null) : undefined, note: r.note };
}

/** The transfer to show for a card: the open one, else the latest on record. */
function latest(deps: RemovalDeps, card: PocketCard): PendingTransfer | undefined {
  const all = deps.store.list(card.id);
  return deps.store.get(card.id) ?? all[all.length - 1];
}

/**
 * "Move back": send the pocket's TSD and TXC home. The card stays as it is.
 */
export async function moveBack(deps: RemovalDeps, card: PocketCard): Promise<Outcome> {
  const r = await sendBatch(deps, card, "Approve moving this card's funds back");
  if (r.kind !== "empty") return r;
  if (!r.settled) return { kind: "busy" };
  // Transfers on record that are confirmed with nothing left: finish accounting for them.
  if (deps.store.list(card.id).length > 0) return reconcile(deps, card);
  return { kind: "nothing" };
}

/**
 * "Lost/Remove": take the service's removal lock so taps stop at once and the
 * card cannot be turned on from any device, then start emptying it. The card
 * is shut down here only when its pocket is already empty and settled and
 * nothing is on record. With a transfer on record the decision belongs to
 * `reconcile`, so pressing this again can never remove a card that "Check
 * now" would keep. Throws if the lock cannot be taken: nothing else happens.
 */
export async function beginRemoval(deps: RemovalDeps, card: PocketCard): Promise<Outcome> {
  // Always asked of the service: its view of "on" is the one that counts, not this page's copy.
  const { inFlight } = await deps.lock(card.id);
  // Remembered from here on, so a failed or interrupted transfer still ends in removal.
  deps.store.setRemoving(card.id, true);
  if (inFlight > 0)
    return { kind: "busy", why: "The card is off. A tap it had already started is still being sent; its funds move once that settles." };
  const r = await sendBatch(deps, card, "Approve moving this card's funds back");
  if (r.kind !== "empty") return r;
  if (!r.settled) return { kind: "busy" };
  // Transfers on record have to be accounted for first, by the one rule that
  // does that. An empty pocket alone does not show where its funds went.
  if (deps.store.list(card.id).length > 0) return reconcile(deps, card);
  return shutDown(deps, card, undefined, false);
}

/**
 * Account for every recorded transfer: is each confirmed, did its TSD settle,
 * and is the pocket empty now? Finishes a removal when it is. Safe to call as
 * often as needed, on every page load and on a timer; it never signs or sends.
 */
export async function reconcile(deps: RemovalDeps, card: PocketCard): Promise<Outcome> {
  const history = deps.store.list(card.id);
  const removing = deps.store.removing(card.id);
  if (history.length === 0 && !removing) return { kind: "idle" };
  const earlier = await accountForAll(deps, card);
  if (earlier.blocked) return earlier.blocked;
  if (earlier.missing) return { kind: "not-found", transfer: earlier.missing };
  const settledAll = deps.store.list(card.id);
  // Transfers that moved something; a refused attempt moved nothing and does not count as "sent".
  const moved = settledAll.filter((t) => t.state !== "rejected");
  const transfer = moved[moved.length - 1];
  const lastRejectedTsd = settledAll.some((t) => t.state === "settled" && t.verdict === "rejected");
  const pocket = await inspect(deps, card);
  if (pocket.kind === "unknown") return { kind: "unknown", why: pocket.why, transfer };
  if (pocket.kind === "busy") return { kind: "busy", why: pocket.why };
  if (pocket.kind === "needs-fee") return { kind: "needs-fee", tsd: pocket.tsd, txc: pocket.txc, transfer };
  if (pocket.kind === "dust") return { kind: "dust", txc: pocket.txc, transfer };
  if (pocket.kind === "funds") {
    // Removal wanted but nothing was ever sent: say what the card holds.
    if (!transfer) return { kind: "holding", tsd: tsdOf(pocket.tsdUnits), txc: txcOf(pocket.txcSats) };
    return pocket.tsdUnits > 0n
      ? { kind: "tsd-left", tsd: tsdOf(pocket.tsdUnits), rejected: lastRejectedTsd, transfer }
      : { kind: "more-coins", txc: txcOf(pocket.txcSats), transfer };
  }
  if (!pocket.settled) return { kind: "busy" };
  // Refused TSD that was never moved by a later transfer, yet the pocket reads empty: a contradiction.
  const tsdMovedLater = settledAll.some((t) => t.state === "settled" && t.verdict === "settled" && BigInt(t.tsdUnits) > 0n);
  if (lastRejectedTsd && !tsdMovedLater)
    return {
      kind: "unknown",
      why: "The token layer refused the TSD part of the transfer, yet the pocket now reads empty. Nothing is removed until this is understood.",
      transfer,
    };
  if (removing) return shutDown(deps, card, transfer, false);
  deps.store.clear(card.id);
  return transfer ? { kind: "done", transfer } : { kind: "idle" };
}

/** After "more coins", "TSD left" or "not found": send the next transfer, or the same one again. Same guards as the first. */
export async function continueEmptying(deps: RemovalDeps, card: PocketCard): Promise<Outcome> {
  const r = await sendBatch(deps, card, "Approve moving this card's funds back");
  if (r.kind !== "empty") return r;
  return reconcile(deps, card);
}

/** The owner changed their mind: the service's lock is released, the card stays (off), whatever is already on its way home still arrives. */
export async function keepCard(deps: RemovalDeps, card: PocketCard): Promise<void> {
  deps.assertSession();
  await deps.unlock(card.id);
  deps.store.setRemoving(card.id, false);
}

/**
 * The explicit override: remove the card now, whatever its pocket holds. The
 * caller shows what that is first. Every transfer this device sent must be
 * accounted for first (a transfer still on its way is never abandoned); then
 * the service is asked to sweep what it can still find before it deletes the
 * key, so a pocket this device could not empty is not simply abandoned.
 * Needs the owner's fresh approval.
 */
export async function forceRemove(deps: RemovalDeps, card: PocketCard): Promise<Outcome> {
  await deps.lock(card.id);
  deps.store.setRemoving(card.id, true);
  const earlier = await accountForAll(deps, card);
  if (earlier.blocked) return earlier.blocked;
  if (earlier.missing) return { kind: "not-found", transfer: earlier.missing };
  return shutDown(deps, card, latest(deps, card), true);
}

// ---------- Where pending transfers are kept ----------

export function memoryPendingStore(
  seed: PendingTransfer[] = [],
  removing: string[] = [],
): PendingStore {
  const map = new Map<string, PendingTransfer[]>();
  for (const p of seed) map.set(p.cardId, [...(map.get(p.cardId) ?? []), p]);
  const wanted = new Set(removing);
  const upsert = (p: PendingTransfer) => {
    if (!isPending(p)) throw new Error("The card record is not in a form this device can keep, so nothing was sent");
    const list = map.get(p.cardId) ?? [];
    const i = list.findIndex((t) => t.txid === p.txid);
    if (i >= 0) list[i] = p;
    else list.push(p);
    map.set(p.cardId, list);
  };
  return {
    list: (id) => [...(map.get(id) ?? [])],
    get: (id) => [...(map.get(id) ?? [])].reverse().find(isOpen) ?? null,
    set: upsert,
    clear: (id) => void map.delete(id),
    all: () => [...map.values()].flat(),
    removing: (id) => wanted.has(id),
    setRemoving: (id, on) => void (on ? wanted.add(id) : wanted.delete(id)),
    tracked: () => [...new Set([...map.keys(), ...wanted])],
    forget: (id) => {
      map.delete(id);
      wanted.delete(id);
    },
  };
}

const OUTPOINT_RE = /^[0-9a-f]{64}:\d+$/;

export function isPending(v: unknown): v is PendingTransfer {
  const p = v as PendingTransfer;
  return (
    !!p &&
    typeof p === "object" &&
    typeof p.cardId === "string" &&
    Number.isInteger(p.index) &&
    typeof p.txid === "string" &&
    /^[0-9a-f]{64}$/.test(p.txid) &&
    Array.isArray(p.inputs) &&
    p.inputs.length > 0 &&
    p.inputs.every((i) => typeof i === "string" && OUTPOINT_RE.test(i)) &&
    typeof p.to === "string" &&
    p.to.length > 0 &&
    typeof p.tsdUnits === "string" &&
    /^\d+$/.test(p.tsdUnits) &&
    Number.isSafeInteger(p.txcSats) &&
    Number.isSafeInteger(p.feeSats) &&
    typeof p.moreCoins === "boolean" &&
    (p.hex === undefined || (typeof p.hex === "string" && /^(?:[0-9a-f]{2})+$/i.test(p.hex))) &&
    (p.state === "submitting" || p.state === "sent" || p.state === "settled" || p.state === "rejected") &&
    (p.verdict === undefined || p.verdict === "none" || p.verdict === "settled" || p.verdict === "rejected") &&
    typeof p.at === "number"
  );
}

type KeyValue = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** The journal as kept on the device. Version 3: a list of transfers per card, and damaged records kept verbatim. */
type Saved = {
  v: 3;
  transfers: Record<string, PendingTransfer[]>;
  removing: string[];
  /** Records that could not be read as transfers, by card, kept so nothing is ever silently dropped. */
  damaged: Record<string, unknown[]>;
};

export const JOURNAL_VERSION = 3;
const journalKey = (owner: string, version: number) => `hme:card-removal:v${version}:${owner}`;

/**
 * The same record kept on this device, per wallet, so it survives a reload or
 * reopening the app. Nothing secret is stored: transaction ids, signed public
 * bytes, coin references, public amounts and card ids.
 *
 * Fail closed, always: storage that cannot be read or written throws, and the
 * rules then do nothing; a record that cannot be kept means no transfer is
 * sent, and a record that cannot be read means no card is removed. A record
 * of the wrong shape is never skipped: it is kept as damaged, and every
 * operation on that card refuses until a person has looked. Journals written
 * by earlier builds (v1, v2: one transfer per card) are carried over the
 * first time this build opens them, then removed. With no storage at all
 * (`null`) nothing is remembered and the rules refuse to send, since they
 * could not keep their promise.
 */
export function devicePendingStore(
  owner: string,
  storage: KeyValue | null = typeof window === "undefined" ? null : window.localStorage,
): PendingStore {
  const key = journalKey(owner, JOURNAL_VERSION);
  const legacyKeys = [journalKey(owner, 2), journalKey(owner, 1)];
  const getRaw = (k: string): string | null => {
    try {
      return storage!.getItem(k);
    } catch {
      throw new Error("This device's card records can't be read right now");
    }
  };
  const parse = (raw: string): Record<string, unknown> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("This device's card records are damaged. Nothing will be sent or removed until they can be read.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("This device's card records are damaged. Nothing will be sent or removed until they can be read.");
    return parsed as Record<string, unknown>;
  };
  /** Sort incoming records into transfers and damaged, dropping nothing. */
  const absorb = (out: Saved, cardId: string, items: unknown[]) => {
    for (const v of items) {
      if (isPending(v) && v.cardId === cardId) {
        const list = out.transfers[cardId] ?? [];
        if (!list.some((t) => t.txid === v.txid)) list.push(v);
        out.transfers[cardId] = list;
      } else {
        out.damaged[cardId] = [...(out.damaged[cardId] ?? []), v];
      }
    }
  };
  const fromAny = (parsed: Record<string, unknown>, out: Saved) => {
    const transfers = parsed["transfers"];
    if (transfers && typeof transfers === "object" && !Array.isArray(transfers)) {
      for (const [id, v] of Object.entries(transfers as Record<string, unknown>)) {
        if (typeof id !== "string" || id.length === 0 || id.length > 64) continue;
        absorb(out, id, Array.isArray(v) ? v : [v]);
      }
    } else if (transfers !== undefined) {
      out.damaged["*"] = [...(out.damaged["*"] ?? []), transfers];
    }
    const removing = parsed["removing"];
    if (Array.isArray(removing))
      out.removing = [...new Set([...out.removing, ...removing.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 64)])];
    const damaged = parsed["damaged"];
    if (damaged && typeof damaged === "object" && !Array.isArray(damaged))
      for (const [id, v] of Object.entries(damaged as Record<string, unknown>))
        if (Array.isArray(v) && v.length > 0) out.damaged[id] = [...(out.damaged[id] ?? []), ...v];
  };
  const write = (all: Saved) => {
    if (!storage) throw new Error("This device can't keep card records, so nothing was sent");
    const empty = Object.keys(all.transfers).length === 0 && all.removing.length === 0 && Object.keys(all.damaged).length === 0;
    const text = JSON.stringify(all);
    try {
      if (empty) storage.removeItem(key);
      else storage.setItem(key, text);
    } catch {
      throw new Error("Couldn't save the card record on this device (storage full or blocked), so nothing was sent");
    }
    // Read back: the record must really be there before anything leaves this device.
    const check = storage.getItem(key);
    if (empty ? check !== null : check !== text)
      throw new Error("The card record did not save on this device, so nothing was sent");
  };
  const read = (): Saved => {
    const out: Saved = { v: 3, transfers: {}, removing: [], damaged: {} };
    if (!storage) return out;
    const raw = getRaw(key);
    if (raw) fromAny(parse(raw), out);
    // Journals from earlier builds are carried over once, in full, then removed.
    const legacy = legacyKeys.map((k) => [k, getRaw(k)] as const).filter((x): x is readonly [string, string] => !!x[1]);
    if (legacy.length > 0) {
      for (const [, text] of legacy) fromAny(parse(text), out);
      write(out);
      for (const [k] of legacy) {
        try {
          storage.removeItem(k);
        } catch {
          /* the next read merges it again, harmlessly */
        }
      }
    }
    return out;
  };
  /** A card whose record could not be read refuses everything until a person has looked. */
  const guard = (all: Saved, id: string) => {
    if (all.damaged[id] || all.damaged["*"])
      throw new Error("This device's record for this card is damaged. Nothing will be sent or removed for it until the record is checked.");
  };
  return {
    list: (id) => {
      const all = read();
      guard(all, id);
      return [...(all.transfers[id] ?? [])].sort((a, b) => a.at - b.at);
    },
    get: (id) => {
      const all = read();
      guard(all, id);
      return [...(all.transfers[id] ?? [])].sort((a, b) => a.at - b.at).reverse().find(isOpen) ?? null;
    },
    set: (p) => {
      if (!isPending(p)) throw new Error("The card record is not in a form this device can keep, so nothing was sent");
      const all = read();
      guard(all, p.cardId);
      const list = all.transfers[p.cardId] ?? [];
      const i = list.findIndex((t) => t.txid === p.txid);
      if (i >= 0) list[i] = p;
      else list.push(p);
      all.transfers[p.cardId] = list;
      write(all);
    },
    clear: (id) => {
      const all = read();
      guard(all, id);
      delete all.transfers[id];
      write(all);
    },
    all: () => Object.values(read().transfers).flat(),
    removing: (id) => {
      const all = read();
      guard(all, id);
      return all.removing.includes(id);
    },
    setRemoving: (id, on) => {
      const all = read();
      guard(all, id);
      all.removing = on ? [...new Set([...all.removing, id])] : all.removing.filter((x) => x !== id);
      write(all);
    },
    tracked: () => {
      const all = read();
      return [...new Set([...Object.keys(all.transfers), ...all.removing, ...Object.keys(all.damaged)])];
    },
    forget: (id) => {
      const all = read();
      guard(all, id);
      delete all.transfers[id];
      all.removing = all.removing.filter((x) => x !== id);
      write(all);
    },
  };
}

// ---------- Words ----------

/** Exactly what the wallet receives from a transfer: the TSD and the whole TXC output. */
export function received(t: PendingTransfer): string {
  const txc = `${txcOf(t.txcSats).toFixed(8).replace(/0+$/, "").replace(/\.$/, "")} TXC`;
  const tsd = BigInt(t.tsdUnits);
  return tsd > 0n ? `${tsdOf(tsd).toFixed(2)} TSD and ${txc}` : txc;
}

/** What to say when a card has been removed. Only what is known is claimed. */
export function removedText(
  label: string,
  out: Extract<Outcome, { kind: "removed" }>,
  withTransfer = false,
): string {
  const parts = [`"${label}" removed.`];
  if (withTransfer && out.transfer && out.transfer.state === "settled") parts.push(`${received(out.transfer)} is back in your wallet.`);
  if (out.serviceTxid)
    parts.push(
      `The card service submitted a transfer of what it found in the pocket (${out.serviceTxid.slice(0, 10)}…). It is not confirmed yet: check your wallet's history for it.`,
    );
  else if (out.serviceTxid === null && out.note) parts.push(`Nothing more was moved (${out.note}).`);
  else if (out.note) parts.push(out.note);
  return parts.join(" ");
}
