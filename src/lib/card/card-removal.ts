/**
 * Emptying and removing a tap card, as rules with no screen attached.
 *
 * One promise holds this together: a card leaves the owner's list only after
 * its transfer is confirmed in a block, the token layer has confirmed any TSD
 * it carried, AND a fresh read shows its pocket empty. A broadcast is not
 * proof that funds arrived: the network can drop a transaction, the token
 * layer can refuse the TSD part while the TXC still moves, and a pocket with
 * more than 100 coins needs more than one transfer. Until all of that is
 * settled the card stays listed, turned off, with its transfer recorded on
 * this device BEFORE it is broadcast, so a closed tab or a lost reply never
 * loses track of what was attempted.
 *
 * The card's pocket address comes from this wallet's own derivation (the
 * caller verifies it against the service's record before building a
 * PocketCard), and every transfer pays the wallet's own first receive address.
 *
 * Everything that touches the network, the keys or storage is passed in, so
 * the same rules run on the cards page and in tests.
 */
import type { SweepPlan } from "./pocket-sweep";

/** A card whose pocket address THIS device derived and checked against the service's record. */
export type PocketCard = { id: string; index: number; address: string; enabled: boolean };

export type PocketReading = {
  tsdUnits: bigint | null;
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

/** A transfer this device built out of a card pocket and has not finished accounting for. */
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
  /** "submitting": recorded, broadcast not yet answered. "sent": the network took it. */
  state: "submitting" | "sent";
  at: number;
};

/**
 * What this device remembers about cards between visits: the transfer it last
 * sent from each pocket, and which cards the owner asked to remove. The two
 * are kept apart because a removal can be wanted before any transfer exists
 * (the pocket had no fee money, or the transfer could not be sent).
 * Every method may throw when the device's storage fails; the rules treat
 * that as a reason to do nothing.
 */
export interface PendingStore {
  get(cardId: string): PendingTransfer | null;
  set(p: PendingTransfer): void;
  /** Forget the transfer. The wish to remove the card, if any, is kept. */
  clear(cardId: string): void;
  all(): PendingTransfer[];
  removing(cardId: string): boolean;
  setRemoving(cardId: string, on: boolean): void;
  /** Every card with a transfer on record or a removal wanted. */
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
  /** Build and sign, on this device, the transfer that empties the pocket. Never broadcasts. */
  build(card: PocketCard, reading: { tsdUnits: bigint; txcSats: number }): Promise<SweepPlan>;
  /** A fresh owner check (fingerprint, Face ID or password) right before this device signs or overrides. */
  approve(reason: string): Promise<boolean>;
  broadcast(hex: string): Promise<string>;
  status(transfer: PendingTransfer): Promise<TransferState>;
  /** For each coin, whether anything has spent it (mempool included). */
  outspent(inputs: readonly string[]): Promise<("spent" | "unspent")[]>;
  /** Turn the card off at the service. Returns how many taps are still in flight there. */
  disable(cardId: string): Promise<{ inFlight: number }>;
  /**
   * Shut the card down for good: the service deletes its copy of the pocket
   * key. With `sweep`, the service first sends whatever it can find in the
   * pocket home (the owner's override, used only when this device could not).
   */
  kill(card: PocketCard, sweep: boolean): Promise<KillOutcome>;
  /** Throws when the unlocked wallet or profile is no longer the one these rules started with. */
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
  /** The pocket has unconfirmed activity, or the service is mid-tap: not ours to judge yet. */
  | { kind: "busy"; why?: string }
  /** Status or balance could not be read, or two sources disagree. The card stays where it is. */
  | { kind: "unknown"; why: string; transfer?: PendingTransfer }
  /** The network has had no record of the transfer for a while and its coins are unspent. Safe to try again. */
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
  | { kind: "funds"; tsdUnits: bigint; txcSats: number; built: Extract<SweepPlan, { kind: "built" }>["built"] };

const wholeSats = (n: number | null): n is number => n != null && Number.isSafeInteger(n) && n >= 0;

/**
 * Read the pocket fresh and build what emptying it would take. "Empty" means
 * the balance reads zero AND the coin list is empty: the two sources must
 * agree, and the builder is the judge of whether TXC can pay for its own
 * transfer, so the rules never guess at fee levels.
 */
async function inspect(deps: RemovalDeps, card: PocketCard): Promise<Pocket> {
  let bal: PocketReading;
  try {
    bal = await deps.balance(card.address);
  } catch (e) {
    return { kind: "unknown", why: message(e, "Couldn't read this card's balance") };
  }
  if (bal.tsdUnits == null || bal.tsdUnits < 0n || !wholeSats(bal.txcSats))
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
  const settled = bal.pendingTxs === 0;
  let plan: SweepPlan;
  try {
    plan = await deps.build(card, { tsdUnits: bal.tsdUnits, txcSats: bal.txcSats });
  } catch (e) {
    return { kind: "unknown", why: message(e, "Couldn't prepare the transfer") };
  }
  if (plan.kind === "built") return { kind: "funds", tsdUnits: bal.tsdUnits, txcSats: bal.txcSats, built: plan.built };
  // The balance and the coin list must tell the same story.
  if ((plan.coins === 0) !== (bal.txcSats === 0))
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
 * A transfer the network has had no record of for a while may be sent again
 * only if every coin it spent is still unspent. A spent coin means something
 * else moved it: never send, never remove, say so.
 */
async function resendable(deps: RemovalDeps, p: PendingTransfer): Promise<Outcome | null> {
  let spends: ("spent" | "unspent")[];
  try {
    spends = await deps.outspent(p.inputs);
  } catch (e) {
    return { kind: "unknown", why: message(e, "Couldn't check the earlier transfer's coins"), transfer: p };
  }
  if (spends.length !== p.inputs.length || spends.some((s) => s === "spent"))
    return {
      kind: "unknown",
      why: "A coin from the earlier transfer was spent by a transaction this wallet does not know. Check the pocket's history before anything else is sent.",
      transfer: p,
    };
  return null;
}

/**
 * Send one emptying transfer from the pocket and record it. Never sends while
 * an earlier transfer is unresolved. Returns without sending when there is
 * nothing to move, when TSD has no fee money, or when the pocket can't be read.
 */
async function sendBatch(
  deps: RemovalDeps,
  card: PocketCard,
  reason: string,
): Promise<Outcome | { kind: "empty"; settled: boolean }> {
  const earlier = deps.store.get(card.id);
  if (earlier) {
    const was = await standing(deps, earlier);
    if (was.blocked) return was.blocked;
    if (was.state === "missing") {
      const stop = await resendable(deps, earlier);
      if (stop) return stop;
    }
  }
  const pocket = await inspect(deps, card);
  if (pocket.kind === "unknown") return { kind: "unknown", why: pocket.why, transfer: earlier ?? undefined };
  if (pocket.kind === "busy") return { kind: "busy", why: pocket.why };
  if (pocket.kind === "needs-fee")
    return { kind: "needs-fee", tsd: pocket.tsd, txc: pocket.txc, transfer: earlier ?? undefined };
  if (pocket.kind === "dust") return { kind: "dust", txc: pocket.txc, transfer: earlier ?? undefined };
  if (pocket.kind === "empty") return pocket;

  deps.assertSession();
  if (!(await deps.approve(reason))) return { kind: "not-approved" };
  deps.assertSession();
  // On record before it leaves this device: a lost reply or a closed tab
  // must never lose what was attempted. If the record can't be kept, nothing is sent.
  const transfer: PendingTransfer = {
    cardId: card.id,
    index: card.index,
    txid: pocket.built.txid,
    inputs: pocket.built.inputs,
    to: pocket.built.to,
    tsdUnits: pocket.built.tsdUnits.toString(),
    txcSats: pocket.built.recipientSats,
    feeSats: pocket.built.feeSats,
    moreCoins: pocket.built.remainingInputs > 0,
    state: "submitting",
    at: deps.now(),
  };
  deps.store.set(transfer);
  let txid: string;
  try {
    txid = await deps.broadcast(pocket.built.hex);
  } catch (e) {
    // A definite refusal with no such transaction leaves nothing to account for.
    if (isDefiniteRejection(e)) deps.store.clear(card.id);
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

/**
 * "Move back": send the pocket's TSD and TXC home. The card stays as it is.
 */
export async function moveBack(deps: RemovalDeps, card: PocketCard): Promise<Outcome> {
  const r = await sendBatch(deps, card, "Approve moving this card's funds back");
  if (r.kind !== "empty") return r;
  if (!r.settled) return { kind: "busy" };
  // A transfer on record that is confirmed with nothing left: finish accounting for it.
  if (deps.store.get(card.id)) return reconcile(deps, card);
  return { kind: "nothing" };
}

/**
 * "Lost/Remove": turn the card off so taps stop at once, then start emptying
 * it. The card is shut down here only when its pocket is already empty and
 * settled and no transfer is on record. With a transfer on record the
 * decision belongs to `reconcile`, so pressing this again can never remove a
 * card that "Check now" would keep.
 * Throws if the card cannot be turned off: nothing else happens in that case.
 */
export async function beginRemoval(deps: RemovalDeps, card: PocketCard): Promise<Outcome> {
  let inFlight = 0;
  if (card.enabled) inFlight = (await deps.disable(card.id)).inFlight;
  // Remembered from here on, so a failed or interrupted transfer still ends in removal.
  deps.store.setRemoving(card.id, true);
  if (inFlight > 0)
    return { kind: "busy", why: "The card is off. A tap it had already started is still being sent; its funds move once that settles." };
  const r = await sendBatch(deps, card, "Approve moving this card's funds back");
  if (r.kind !== "empty") return r;
  if (!r.settled) return { kind: "busy" };
  // A transfer on record has to be accounted for first, by the one rule that
  // does that. An empty pocket alone does not show where its funds went.
  if (deps.store.get(card.id)) return reconcile(deps, card);
  return shutDown(deps, card, undefined, false);
}

/**
 * Account for a recorded transfer: is it confirmed, did its TSD settle, and
 * is the pocket empty now? Finishes a removal when it is. Safe to call as
 * often as needed, on every page load and on a timer; it never sends funds.
 */
export async function reconcile(deps: RemovalDeps, card: PocketCard): Promise<Outcome> {
  const p = deps.store.get(card.id);
  const removing = deps.store.removing(card.id);
  if (!p && !removing) return { kind: "idle" };
  let verdict: TsdVerdict = { kind: "none" };
  if (p) {
    const st = await standing(deps, p);
    if (st.blocked) return st.blocked;
    if (st.state === "missing") {
      const stop = await resendable(deps, p);
      return stop ?? { kind: "not-found", transfer: p };
    }
    verdict = st.tsd;
    if (BigInt(p.tsdUnits) > 0n) {
      if (verdict.kind === "none" || verdict.kind === "unknown") return { kind: "tsd-unverified", transfer: p };
      if (verdict.kind === "mismatch")
        return { kind: "unknown", why: `The confirmed transfer is not what this wallet sent (${verdict.why}). Nothing is removed until this is understood.`, transfer: p };
    }
  }
  const transfer = p ?? undefined;
  const pocket = await inspect(deps, card);
  if (pocket.kind === "unknown") return { kind: "unknown", why: pocket.why, transfer };
  if (pocket.kind === "busy") return { kind: "busy", why: pocket.why };
  if (pocket.kind === "needs-fee") return { kind: "needs-fee", tsd: pocket.tsd, txc: pocket.txc, transfer };
  if (pocket.kind === "dust") return { kind: "dust", txc: pocket.txc, transfer };
  if (pocket.kind === "funds") {
    // Removal wanted but nothing was ever sent: say what the card holds.
    if (!p) return { kind: "holding", tsd: tsdOf(pocket.tsdUnits), txc: txcOf(pocket.txcSats) };
    return pocket.tsdUnits > 0n
      ? { kind: "tsd-left", tsd: tsdOf(pocket.tsdUnits), rejected: verdict.kind === "rejected", transfer }
      : { kind: "more-coins", txc: txcOf(pocket.txcSats), transfer };
  }
  if (!pocket.settled) return { kind: "busy" };
  if (p && BigInt(p.tsdUnits) > 0n && verdict.kind === "rejected")
    return {
      kind: "unknown",
      why: "The token layer refused the TSD part of the transfer, yet the pocket now reads empty. Nothing is removed until this is understood.",
      transfer,
    };
  if (removing) return shutDown(deps, card, transfer, false);
  deps.store.clear(card.id);
  return p ? { kind: "done", transfer: p } : { kind: "idle" };
}

/** After "more coins", "TSD left" or "not found": send the next transfer. Same guards as the first. */
export async function continueEmptying(deps: RemovalDeps, card: PocketCard): Promise<Outcome> {
  const r = await sendBatch(deps, card, "Approve moving this card's funds back");
  if (r.kind !== "empty") return r;
  return reconcile(deps, card);
}

/** The owner changed their mind: the card stays, whatever is already on its way home still arrives. */
export function keepCard(deps: RemovalDeps, card: PocketCard): void {
  deps.store.setRemoving(card.id, false);
}

/**
 * The explicit override: remove the card now, whatever its pocket holds. The
 * caller shows what that is first. The service is asked to sweep what it can
 * still find before it deletes the key, so a pocket this device could not
 * empty is not simply abandoned. Needs the owner's fresh approval.
 */
export async function forceRemove(deps: RemovalDeps, card: PocketCard): Promise<Outcome> {
  if (card.enabled) await deps.disable(card.id);
  const transfer = deps.store.get(card.id) ?? undefined;
  return shutDown(deps, card, transfer, true);
}

// ---------- Where pending transfers are kept ----------

export function memoryPendingStore(
  seed: PendingTransfer[] = [],
  removing: string[] = [],
): PendingStore {
  const map = new Map(seed.map((p) => [p.cardId, p]));
  const wanted = new Set(removing);
  return {
    get: (id) => map.get(id) ?? null,
    set: (p) => void map.set(p.cardId, p),
    clear: (id) => void map.delete(id),
    all: () => [...map.values()],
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

function isPending(v: unknown): v is PendingTransfer {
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
    (p.state === "submitting" || p.state === "sent") &&
    typeof p.at === "number"
  );
}

type KeyValue = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Saved = { transfers: Record<string, PendingTransfer>; removing: string[] };

/**
 * The same record kept on this device, per wallet, so it survives a reload or
 * reopening the app. Nothing secret is stored: transaction ids, coin
 * references, public amounts and card ids. Storage that cannot be read or
 * written throws, and the rules then do nothing: a record that cannot be kept
 * means no transfer is sent, and a record that cannot be read means no card
 * is removed. With no storage at all (`null`) nothing is remembered and the
 * rules refuse to send, since they could not keep their promise.
 */
export function devicePendingStore(
  owner: string,
  storage: KeyValue | null = typeof window === "undefined" ? null : window.localStorage,
): PendingStore {
  const key = `hme:card-removal:v2:${owner}`;
  const read = (): Saved => {
    const out: Saved = { transfers: {}, removing: [] };
    if (!storage) return out;
    let raw: string | null;
    try {
      raw = storage.getItem(key);
    } catch {
      throw new Error("This device's card records can't be read right now");
    }
    if (!raw) return out;
    let parsed: Partial<Saved> | null;
    try {
      parsed = JSON.parse(raw) as Partial<Saved> | null;
    } catch {
      throw new Error("This device's card records are damaged. Nothing will be sent or removed until they can be read.");
    }
    if (!parsed || typeof parsed !== "object") return out;
    for (const [id, v] of Object.entries(parsed.transfers ?? {}))
      if (isPending(v) && v.cardId === id) out.transfers[id] = v;
    if (Array.isArray(parsed.removing))
      out.removing = [...new Set(parsed.removing.filter((x): x is string => typeof x === "string" && x.length <= 64))];
    return out;
  };
  const write = (all: Saved) => {
    if (!storage) throw new Error("This device can't keep card records, so nothing was sent");
    try {
      if (Object.keys(all.transfers).length === 0 && all.removing.length === 0) storage.removeItem(key);
      else storage.setItem(key, JSON.stringify(all));
    } catch {
      throw new Error("Couldn't save the card record on this device (storage full or blocked), so nothing was sent");
    }
    // Read back: the record must really be there before anything leaves this device.
    const check = storage.getItem(key);
    const wantEmpty = Object.keys(all.transfers).length === 0 && all.removing.length === 0;
    if (wantEmpty ? check !== null : check !== JSON.stringify(all))
      throw new Error("The card record did not save on this device, so nothing was sent");
  };
  return {
    get: (id) => read().transfers[id] ?? null,
    set: (p) => {
      const all = read();
      all.transfers[p.cardId] = p;
      write(all);
    },
    clear: (id) => {
      const all = read();
      delete all.transfers[id];
      write(all);
    },
    all: () => Object.values(read().transfers),
    removing: (id) => read().removing.includes(id),
    setRemoving: (id, on) => {
      const all = read();
      all.removing = on ? [...new Set([...all.removing, id])] : all.removing.filter((x) => x !== id);
      write(all);
    },
    tracked: () => {
      const all = read();
      return [...new Set([...Object.keys(all.transfers), ...all.removing])];
    },
    forget: (id) => {
      const all = read();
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

/** What to say when a card has been removed. */
export function removedText(
  label: string,
  out: Extract<Outcome, { kind: "removed" }>,
  withTransfer = false,
): string {
  const parts = [`"${label}" removed.`];
  if (withTransfer && out.transfer) parts.push(`${received(out.transfer)} is back in your wallet.`);
  if (out.serviceTxid) parts.push("The card service sent what was left in its pocket to your wallet.");
  else if (out.serviceTxid === null && out.note) parts.push(`Nothing more was moved (${out.note}).`);
  return parts.join(" ");
}
