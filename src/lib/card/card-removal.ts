/**
 * Emptying and removing a tap card, as rules with no screen attached.
 *
 * One promise holds this together: a card leaves the owner's list only after
 * its transfer is confirmed in a block AND a fresh balance read shows its
 * pocket empty. A broadcast is not proof that funds arrived: the network can
 * drop a transaction, the token layer can refuse the TSD part while the TXC
 * still moves, and a pocket with more than 100 coins needs more than one
 * transfer. Until all of that is settled the card stays listed, turned off,
 * with its transfer recorded on this device so a reload picks it up again.
 *
 * Everything that touches the network, the keys or storage is passed in, so
 * the same rules run on the cards page and in tests.
 */
import type { SweepPlan } from "./pocket-sweep";

export type PocketCard = { id: string; index: number; address: string; enabled: boolean };

export type PocketReading = {
  tsdUnits: bigint | null;
  txcSats: number | null;
  /** Unconfirmed transactions touching the pocket; null when unknown. */
  pendingTxs: number | null;
};

export type TransferState = {
  state: "confirmed" | "pending" | "missing" | "unknown";
  /** For a transfer carrying TSD: the token layer's verdict once confirmed. */
  omniValid?: boolean | null;
};

/** A transfer this device sent out of a card pocket and has not finished accounting for. */
export type PendingTransfer = {
  cardId: string;
  index: number;
  txid: string;
  /** TSD units carried, as a decimal string (0 when it carried TXC only). */
  tsdUnits: string;
  /** Everything the wallet receives in TXC from this transfer, in satoshis. */
  txcSats: number;
  feeSats: number;
  /** The pocket held more coins than one transfer can carry. */
  moreCoins: boolean;
  at: number;
};

/**
 * What this device remembers about cards between visits: the transfer it last
 * sent from each pocket, and which cards the owner asked to remove. The two
 * are kept apart because a removal can be wanted before any transfer exists
 * (the pocket had no fee money, or the transfer could not be sent).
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

export type RemovalDeps = {
  balance(address: string): Promise<PocketReading>;
  /** Build and sign, on this device, the transfer that empties the pocket. Never broadcasts. */
  build(card: PocketCard, reading: { tsdUnits: bigint; txcSats: number }): Promise<SweepPlan>;
  broadcast(hex: string): Promise<string>;
  status(txid: string, expectTsd: boolean): Promise<TransferState>;
  disable(cardId: string): Promise<void>;
  /**
   * Shut the card down for good: the service deletes its copy of the pocket
   * key. With `sweep`, the service first sends whatever it can find in the
   * pocket home (the owner's override, used only when this device could not).
   */
  kill(cardId: string, sweep: boolean): Promise<{ txid?: string | null; note?: string }>;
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
  /** A transfer was just broadcast. Not yet confirmed. */
  | { kind: "sent"; transfer: PendingTransfer }
  /** A transfer is on its way; nothing to do but wait. */
  | { kind: "waiting"; transfer: PendingTransfer }
  /** The pocket has unconfirmed activity that is not ours to judge yet. */
  | { kind: "busy" }
  /** Status or balance could not be read. The card stays where it is. */
  | { kind: "unknown"; why: string; transfer?: PendingTransfer }
  /** The network has had no record of the transfer for a while. Safe to try again: it would spend the same coins. */
  | { kind: "not-found"; transfer: PendingTransfer }
  /** The card is turned off for removal and still holds funds; nothing is on its way. */
  | { kind: "holding"; tsd: number; txc: number }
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
  /** The pocket is empty but shutting the card down failed. It will be tried again. */
  | { kind: "remove-failed"; why: string; transfer?: PendingTransfer };

const message = (e: unknown, fallback: string) =>
  e instanceof Error && e.message ? e.message : fallback;

export const tsdOf = (units: bigint): number => Number(units) / 1e8;
export const txcOf = (sats: number): number => sats / 1e8;

type Pocket =
  | { kind: "unknown"; why: string }
  | { kind: "empty"; settled: boolean }
  | { kind: "needs-fee"; tsd: number; txc: number }
  | { kind: "funds"; tsdUnits: bigint; txcSats: number; built: Extract<SweepPlan, { kind: "built" }>["built"] };

/**
 * Read the pocket fresh and build what emptying it would take. "Empty" means
 * no TSD and no TXC that can pay for its own transfer; the builder is the
 * judge of the second, so the rules never guess at fee levels.
 */
async function inspect(deps: RemovalDeps, card: PocketCard): Promise<Pocket> {
  let bal: PocketReading;
  try {
    bal = await deps.balance(card.address);
  } catch (e) {
    return { kind: "unknown", why: message(e, "Couldn't read this card's balance") };
  }
  if (bal.tsdUnits == null || bal.txcSats == null)
    return { kind: "unknown", why: "Couldn't read this card's balance — try again in a moment" };
  // Without the count of unconfirmed transactions "empty" can't be trusted yet.
  if (bal.pendingTxs == null)
    return {
      kind: "unknown",
      why: "Couldn't tell whether this card's pocket has settled — try again in a moment",
    };
  const settled = bal.pendingTxs === 0;
  if (bal.tsdUnits <= 0n && bal.txcSats <= 0) return { kind: "empty", settled };
  let plan: SweepPlan;
  try {
    plan = await deps.build(card, { tsdUnits: bal.tsdUnits, txcSats: bal.txcSats });
  } catch (e) {
    return { kind: "unknown", why: message(e, "Couldn't prepare the transfer") };
  }
  if (plan.kind === "empty") return { kind: "empty", settled };
  if (plan.kind === "needs-fee")
    return { kind: "needs-fee", tsd: tsdOf(bal.tsdUnits), txc: txcOf(bal.txcSats) };
  return { kind: "funds", tsdUnits: bal.tsdUnits, txcSats: bal.txcSats, built: plan.built };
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
  | { blocked: null; state: "confirmed" | "missing"; omniValid: boolean | null }
> {
  let st: TransferState;
  try {
    st = await deps.status(p.txid, BigInt(p.tsdUnits) > 0n);
  } catch (e) {
    return {
      blocked: { kind: "unknown", why: message(e, "Couldn't check the transfer"), transfer: p },
    };
  }
  if (st.state === "unknown")
    return {
      blocked: { kind: "unknown", why: "Couldn't check the transfer just now", transfer: p },
    };
  if (st.state === "pending") return { blocked: { kind: "waiting", transfer: p } };
  if (st.state === "missing" && deps.now() - p.at < MISSING_GRACE_MS)
    return { blocked: { kind: "waiting", transfer: p } };
  // Confirmed, or gone for good. A new transfer cannot duplicate either: a
  // confirmed one already spent its coins, a dropped one would spend the same.
  return { blocked: null, state: st.state, omniValid: st.omniValid ?? null };
}

/**
 * Send one emptying transfer from the pocket and record it. Never sends while
 * an earlier transfer is unresolved. Returns without sending when there is
 * nothing to move, when TSD has no fee money, or when the pocket can't be read.
 */
async function sendBatch(
  deps: RemovalDeps,
  card: PocketCard,
): Promise<Outcome | { kind: "empty"; settled: boolean }> {
  const earlier = deps.store.get(card.id);
  if (earlier) {
    const was = await standing(deps, earlier);
    if (was.blocked) return was.blocked;
  }
  const pocket = await inspect(deps, card);
  if (pocket.kind === "unknown")
    return { kind: "unknown", why: pocket.why, transfer: earlier ?? undefined };
  if (pocket.kind === "needs-fee")
    return { kind: "needs-fee", tsd: pocket.tsd, txc: pocket.txc, transfer: earlier ?? undefined };
  if (pocket.kind === "empty") return pocket;

  const txid = await deps.broadcast(pocket.built.hex);
  const transfer: PendingTransfer = {
    cardId: card.id,
    index: card.index,
    txid,
    tsdUnits: pocket.built.tsdUnits.toString(),
    txcSats: pocket.built.recipientSats,
    feeSats: pocket.built.feeSats,
    moreCoins: pocket.built.remainingInputs > 0,
    at: deps.now(),
  };
  deps.store.set(transfer);
  return { kind: "sent", transfer };
}

/** Shut the card down for good. Only ever called with an empty pocket or on the owner's explicit override. */
async function shutDown(
  deps: RemovalDeps,
  card: PocketCard,
  transfer: PendingTransfer | undefined,
  sweep: boolean,
): Promise<Outcome> {
  let r: { txid?: string | null; note?: string };
  try {
    r = await deps.kill(card.id, sweep);
  } catch (e) {
    return { kind: "remove-failed", why: message(e, "Couldn't remove the card"), transfer };
  }
  deps.store.forget(card.id);
  return { kind: "removed", transfer, serviceTxid: sweep ? (r.txid ?? null) : undefined, note: r.note };
}

/**
 * "Move back": send the pocket's TSD and TXC home. The card stays as it is.
 */
export async function moveBack(deps: RemovalDeps, card: PocketCard): Promise<Outcome> {
  const r = await sendBatch(deps, card);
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
  if (card.enabled) await deps.disable(card.id);
  // Remembered from here on, so a failed or interrupted transfer still ends in removal.
  deps.store.setRemoving(card.id, true);
  const r = await sendBatch(deps, card);
  if (r.kind !== "empty") return r;
  if (!r.settled) return { kind: "busy" };
  // A transfer on record has to be accounted for first, by the one rule that
  // does that. An empty pocket alone does not show where its funds went.
  if (deps.store.get(card.id)) return reconcile(deps, card);
  return shutDown(deps, card, undefined, false);
}

/**
 * Account for a recorded transfer: is it confirmed, and is the pocket empty
 * now? Finishes a removal when it is. Safe to call as often as needed, on
 * every page load and on a timer; it never sends funds.
 */
export async function reconcile(deps: RemovalDeps, card: PocketCard): Promise<Outcome> {
  const p = deps.store.get(card.id);
  const removing = deps.store.removing(card.id);
  if (!p && !removing) return { kind: "idle" };
  let omniValid: boolean | null = null;
  if (p) {
    const st = await standing(deps, p);
    if (st.blocked) return st.blocked;
    if (st.state === "missing") return { kind: "not-found", transfer: p };
    omniValid = st.omniValid;
  }
  const transfer = p ?? undefined;
  const pocket = await inspect(deps, card);
  if (pocket.kind === "unknown") return { kind: "unknown", why: pocket.why, transfer };
  if (pocket.kind === "needs-fee")
    return { kind: "needs-fee", tsd: pocket.tsd, txc: pocket.txc, transfer };
  if (pocket.kind === "funds") {
    // Removal wanted but nothing was ever sent: say what the card holds.
    if (!p) return { kind: "holding", tsd: tsdOf(pocket.tsdUnits), txc: txcOf(pocket.txcSats) };
    return pocket.tsdUnits > 0n
      ? { kind: "tsd-left", tsd: tsdOf(pocket.tsdUnits), rejected: omniValid === false, transfer }
      : { kind: "more-coins", txc: txcOf(pocket.txcSats), transfer };
  }
  if (!pocket.settled) return { kind: "busy" };
  if (removing) return shutDown(deps, card, transfer, false);
  deps.store.clear(card.id);
  return p ? { kind: "done", transfer: p } : { kind: "idle" };
}

/** After "more coins", "TSD left" or "not found": send the next transfer. Same guards as the first. */
export async function continueEmptying(deps: RemovalDeps, card: PocketCard): Promise<Outcome> {
  const r = await sendBatch(deps, card);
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
 * empty is not simply abandoned.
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

function isPending(v: unknown): v is PendingTransfer {
  const p = v as PendingTransfer;
  return (
    !!p &&
    typeof p === "object" &&
    typeof p.cardId === "string" &&
    Number.isInteger(p.index) &&
    typeof p.txid === "string" &&
    /^[0-9a-f]{64}$/.test(p.txid) &&
    typeof p.tsdUnits === "string" &&
    /^\d+$/.test(p.tsdUnits) &&
    Number.isSafeInteger(p.txcSats) &&
    Number.isSafeInteger(p.feeSats) &&
    typeof p.moreCoins === "boolean" &&
    typeof p.at === "number"
  );
}

type KeyValue = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Saved = { transfers: Record<string, PendingTransfer>; removing: string[] };

/**
 * The same record kept on this device, per wallet, so it survives a reload or
 * reopening the app. Nothing secret is stored: transaction ids, public
 * amounts and card ids. If storage is unavailable or unreadable the record is
 * simply empty, and the card stays listed and turned off for the owner to
 * deal with.
 */
export function devicePendingStore(
  owner: string,
  storage: KeyValue | null = typeof window === "undefined" ? null : window.localStorage,
): PendingStore {
  const key = `hme:card-removal:v1:${owner}`;
  const read = (): Saved => {
    const out: Saved = { transfers: {}, removing: [] };
    try {
      const raw = storage?.getItem(key);
      const parsed = raw ? (JSON.parse(raw) as Partial<Saved> | null) : null;
      if (!parsed || typeof parsed !== "object") return out;
      for (const [id, v] of Object.entries(parsed.transfers ?? {}))
        if (isPending(v) && v.cardId === id) out.transfers[id] = v;
      if (Array.isArray(parsed.removing))
        out.removing = [
          ...new Set(
            parsed.removing.filter((x): x is string => typeof x === "string" && x.length <= 64),
          ),
        ];
    } catch {
      /* unreadable: treat as empty */
    }
    return out;
  };
  const write = (all: Saved) => {
    try {
      if (Object.keys(all.transfers).length === 0 && all.removing.length === 0)
        storage?.removeItem(key);
      else storage?.setItem(key, JSON.stringify(all));
    } catch {
      /* storage full or blocked: the card simply stays listed */
    }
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
      all.removing = on
        ? [...new Set([...all.removing, id])]
        : all.removing.filter((x) => x !== id);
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
