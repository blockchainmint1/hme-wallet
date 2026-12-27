/**
 * Everything the cards pages share: the owner's card list, pocket balances,
 * signed server calls, and the dependencies the emptying / removal rules need
 * from this device. Keys never leave the unlocked wallet in memory.
 *
 * Nothing about where money goes is taken from the service: each card's
 * pocket address is re-derived from the seed and compared with the record,
 * the return address is this wallet's own first receive address, and a card
 * whose record disagrees is shown as such and cannot be acted on.
 *
 * Every signature is preceded by a session check: the wallet session
 * generation, the active profile and the root fingerprint must be the ones
 * these dependencies were built for, or nothing is signed.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useQuery } from "@tanstack/react-query";
import { useWallet } from "@/lib/txc/wallet-context";
import { cardInFlight, checkCardUid, killCard, linkCard, listCards, updateCard } from "@/lib/card/card.functions";
import { cardPocket, cardPocketNode, returnAddress, signEnvelope } from "@/lib/card/client";
import { planPocketSweep, signPocketSweep, type SweepArgs } from "@/lib/card/pocket-sweep";
import { approveCardAction } from "@/lib/card/approval";
import { devicePendingStore, type PocketCard, type PocketReading, type RemovalDeps, type TsdVerdict } from "@/lib/card/card-removal";
import {
  broadcastTx,
  getAddressStats,
  getAddressUtxos,
  getFeeEstimates,
  getOutspend,
  getTxHexCached,
  getTxStatus,
} from "@/lib/txc/mempool";
import { txcFeeRate } from "@/lib/txc/fees";
import { getOmniTxDetails, getTxcTokenBalance } from "@/lib/txc/tokens.functions";
import { useTxcTokenPerAddress } from "@/hooks/use-txc-token-balances";
import { TSD_PROPERTY_ID } from "@/lib/cashout/tsd";
import { scanAccount } from "@/lib/txc/scan";
import { rootFingerprintHex } from "@/lib/txc/fingerprint";
import { assertSessionGeneration, sessionGeneration } from "@/lib/txc/session-cache";

export type CardList = Awaited<ReturnType<typeof listCards>>;
export type CardRow = CardList["cards"][number];
export type Balance = { tsdUnits: bigint | null; txcSats: number | null };

/** TXC on an address right now: confirmed plus unconfirmed, in satoshis. */
export async function txcSatsOf(address: string): Promise<{ sats: number; pendingTxs: number }> {
  const s = await getAddressStats(address);
  return {
    sats:
      s.chain_stats.funded_txo_sum -
      s.chain_stats.spent_txo_sum +
      s.mempool_stats.funded_txo_sum -
      s.mempool_stats.spent_txo_sum,
    pendingTxs: s.mempool_stats.tx_count,
  };
}

/**
 * The pocket address this wallet derives for a card. Money only ever goes to
 * an address this device worked out itself: the server's copy is checked
 * against it, never trusted on its own.
 */
export function verifiedPocketAddress(seed: Uint8Array, card: { pocketIndex: number; pocketAddress: string }): string {
  const derived = cardPocket(seed, card.pocketIndex).address;
  if (derived !== card.pocketAddress)
    throw new Error("This card's pocket doesn't belong to this wallet, so nothing was sent.");
  return derived;
}

/** Why a card's record cannot be acted on from this wallet, or null when it checks out. */
export function cardMismatch(seed: Uint8Array, card: Pick<CardRow, "pocketIndex" | "pocketAddress" | "returnAddress">): string | null {
  if (cardPocket(seed, card.pocketIndex).address !== card.pocketAddress)
    return "Its pocket address is not the one this wallet derives for that pocket number.";
  if (returnAddress(seed) !== card.returnAddress)
    return "Its return address is not this wallet's own address.";
  return null;
}

/**
 * The card as the rules see it: pocket re-derived here, never copied from the
 * service. This is the one verified context every privileged action starts
 * from; it throws on any mismatch, so a stale or lying record can do nothing.
 */
export function verifiedPocket(seed: Uint8Array, card: CardRow): PocketCard {
  const why = cardMismatch(seed, card);
  if (why) throw new Error(`This card's record does not match your wallet. ${why} Nothing was done.`);
  return { id: card.id, index: card.pocketIndex, address: card.pocketAddress, enabled: card.enabled && card.status !== "killed" };
}

/** "12.5" → 1250000000n: decimal TSD as the node prints it. Null for anything else: never a guess. */
export function tsdDecimalToUnits(s: unknown): bigint | null {
  if (typeof s !== "string") return null;
  const m = /^(\d+)(?:\.(\d{1,8}))?$/.exec(s.trim());
  if (!m) return null;
  return BigInt(m[1]!) * 100_000_000n + BigInt(((m[2] ?? "") + "00000000").slice(0, 8));
}

/** An integer unit count as the per-address balance call returns it. Null for anything else. */
export function tsdUnitsFrom(s: unknown): bigint | null {
  return typeof s === "string" && /^\d+$/.test(s) ? BigInt(s) : null;
}

export type PocketTsd = { available: bigint; reserved: bigint };

/**
 * The pocket's TSD from the node's reply, available and reserved kept apart.
 * Throws (never zero) when either figure is missing or not a decimal: an
 * unreadable balance must stop a transfer, not shrink it.
 */
export function readPocketTsd(reply: unknown): PocketTsd {
  const r = reply as { balance?: unknown; reserved?: unknown } | null | undefined;
  const available = tsdDecimalToUnits(r?.balance);
  const reserved = r?.reserved === undefined ? 0n : tsdDecimalToUnits(r.reserved);
  if (available === null || reserved === null)
    throw new Error("Couldn't read this card's TSD balance — the node answered in an unexpected form");
  return { available, reserved };
}

/** The token layer's verdict on a confirmed transfer, checked against what this device sent. */
export function verdictFrom(
  d: { confirmed: boolean; valid: boolean | null; reason?: string; sendingaddress?: string; referenceaddress?: string; propertyid?: number; amount?: string } | undefined,
  sent: { from: string; to: string; tsdUnits: bigint },
): TsdVerdict {
  if (!d || !d.confirmed || d.valid === null) return { kind: "unknown" };
  if (d.valid === false) return { kind: "rejected", reason: d.reason };
  const amount = d.amount ? tsdDecimalToUnits(d.amount) : null;
  if (d.referenceaddress !== sent.to) return { kind: "mismatch", why: "it pays a different address" };
  if (d.sendingaddress !== sent.from) return { kind: "mismatch", why: "it was sent from a different address" };
  if (d.propertyid !== TSD_PROPERTY_ID) return { kind: "mismatch", why: "it moves a different token" };
  if (amount === null || amount !== sent.tsdUnits) return { kind: "mismatch", why: "it moves a different amount" };
  return { kind: "settled" };
}

export function useCards() {
  const { seed, root, unlocked, activeProfileId } = useWallet();
  const list = useServerFn(listCards);
  const link = useServerFn(linkCard);
  const update = useServerFn(updateCard);
  const kill = useServerFn(killCard);
  const check = useServerFn(checkCardUid);
  const inFlight = useServerFn(cardInFlight);
  const tsdBalance = useServerFn(getTxcTokenBalance);
  const omniDetails = useServerFn(getOmniTxDetails);
  const perAddr = useTxcTokenPerAddress();

  const [data, setData] = useState<CardList | null>(null);
  const [balances, setBalances] = useState<Record<string, Balance>>({});
  const [error, setError] = useState<string | null>(null);

  const seedOk = !!seed && (unlocked?.mode ?? "seed") === "seed";
  const wallet = useMemo(() => (seed && seedOk ? returnAddress(seed) : null), [seed, seedOk]);

  // Which wallet, profile and session these rules belong to; checked again before anything is signed.
  const fingerprint = root && seedOk ? rootFingerprintHex(root) : null;
  const session = fingerprint ? `${activeProfileId}:${fingerprint}` : null;
  const sessionRef = useRef(session);
  sessionRef.current = session;

  /**
   * Throws unless the wallet session is still the one `started` names: same
   * generation (no lock, unlock, switch or erase since), same profile, same
   * root. Call it right before every signature and after every await.
   */
  const assertSessionFor = useCallback(
    (started: { session: string; generation: number; profileId: string }) => {
      assertSessionGeneration(started.generation, started.profileId);
      if (sessionRef.current !== started.session)
        throw new Error("The wallet changed while this was running. Nothing was sent; open the card again.");
    },
    [],
  );

  /** A session check bound to now, for the page's own actions (load, program, settings, link). */
  const sessionCheck = useCallback((): (() => void) => {
    if (!session) throw new Error("Wallet locked");
    const started = { session, generation: sessionGeneration(), profileId: activeProfileId };
    return () => assertSessionFor(started);
  }, [session, activeProfileId, assertSessionFor]);

  const refresh = useCallback(async () => {
    if (!seed || !seedOk) return;
    try {
      const res = await list({ data: signEnvelope(seed, "list", {}) });
      setData(res);
      setError(null);
      const addrs = res.cards.map((c) => c.pocketAddress);
      const out: Record<string, Balance> = {};
      const [tsd, txc] = await Promise.all([
        addrs.length ? perAddr({ data: { addresses: addrs, propertyIds: [TSD_PROPERTY_ID] } }).catch(() => null) : null,
        Promise.all(addrs.map((a) => txcSatsOf(a).then((r) => r.sats).catch(() => null))),
      ]);
      addrs.forEach((a, i) => {
        // The per-address call returns integer units; anything else is shown as unknown, never as zero.
        const units = tsd ? tsdUnitsFrom(tsd[a]?.[TSD_PROPERTY_ID]) : null;
        out[a] = { tsdUnits: units, txcSats: txc[i] ?? null };
      });
      setBalances(out);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load cards");
    }
  }, [seed, seedOk, list, perAddr]);

  useEffect(() => {
    void refresh();
  }, [refresh, activeProfileId]);

  /** Cards whose record does not match this wallet, by id, with the reason. */
  const mismatches = useMemo(() => {
    const out: Record<string, string> = {};
    if (!seed || !seedOk || !data) return out;
    for (const c of data.cards) {
      const why = cardMismatch(seed, c);
      if (why) out[c.id] = why;
    }
    return out;
  }, [seed, seedOk, data]);

  /** The main wallet's coins, for loading a card. Shares the Send screen's cache. */
  const account = useQuery({
    queryKey: ["account", unlocked?.kind, fingerprint],
    enabled: !!root && !!unlocked && seedOk,
    queryFn: () => {
      if (!root || !unlocked) throw new Error("Wallet locked");
      return scanAccount(root, unlocked.kind);
    },
    staleTime: 30_000,
  });

  // Everything the emptying and removal rules need from this device.
  const removal = useMemo<RemovalDeps | null>(() => {
    if (!seed || !wallet || !seedOk || !session) return null;
    const started = { session, generation: sessionGeneration(), profileId: activeProfileId };
    const assertSession = () => assertSessionFor(started);
    /** The pocket's coins and their raw transactions, for the planner and the signer alike. */
    const sweepArgs = async (card: PocketCard, tsdUnits: bigint): Promise<SweepArgs> => {
      // The pocket comes from this wallet's own derivation; the record must agree.
      const from = verifiedPocketAddress(seed, { pocketIndex: card.index, pocketAddress: card.address });
      const [coins, fees] = await Promise.all([getAddressUtxos(from), getFeeEstimates().catch(() => null)]);
      const txHex: Record<string, string> = {};
      await Promise.all(
        [...new Set(coins.map((c) => c.txid))].map(async (txid) => {
          txHex[txid] = await getTxHexCached(txid);
        }),
      );
      // Funds go home to this wallet's own first receive address, never to a server-supplied one.
      return { from, to: wallet, tsdUnits, coins, txHex, feeRate: txcFeeRate(fees) };
    };
    return {
      balance: async (address): Promise<PocketReading> => {
        const [txc, tsd] = await Promise.all([
          txcSatsOf(address),
          tsdBalance({ data: { address, propertyId: TSD_PROPERTY_ID } }),
        ]);
        const { available, reserved } = readPocketTsd(tsd);
        return { tsdUnits: available, tsdReservedUnits: reserved, txcSats: txc.sats, pendingTxs: txc.pendingTxs };
      },
      inFlight: async (cardId) => (await inFlight({ data: signEnvelope(seed, "inflight", { cardId }) })).inFlight,
      // No key is touched here: the plan only verifies coins and sizes the fee.
      plan: async (card, reading) => planPocketSweep(await sweepArgs(card, reading.tsdUnits)),
      sign: async (card, reading) => {
        const args = await sweepArgs(card, reading.tsdUnits);
        // The last word before the key is used: still the same wallet, profile and session.
        assertSession();
        return signPocketSweep({ ...args, node: cardPocketNode(seed, card.index) });
      },
      approve: (reason) => approveCardAction(reason),
      broadcast: (hex) => broadcastTx(hex),
      status: async (t) => {
        const st = await getTxStatus(t.txid);
        if (!st) return { state: "missing" };
        if (!st.confirmed) return { state: "pending" };
        const tsdUnits = BigInt(t.tsdUnits);
        if (tsdUnits === 0n) return { state: "confirmed", tsd: { kind: "none" } };
        let details: Awaited<ReturnType<typeof omniDetails>>;
        try {
          details = await omniDetails({ data: { txids: [t.txid] } });
        } catch {
          return { state: "confirmed", tsd: { kind: "unknown" } };
        }
        const from = cardPocket(seed, t.index).address;
        return { state: "confirmed", tsd: verdictFrom(details[t.txid], { from, to: t.to, tsdUnits }) };
      },
      outspent: async (inputs) => {
        const out: ("spent" | "unspent")[] = [];
        for (const key of inputs) {
          const [txid, vout] = key.split(":");
          // getOutspend throws unless the answer is a definite boolean.
          const r = await getOutspend(txid!, Number(vout));
          if (typeof r.spent !== "boolean") throw new Error("Couldn't check whether the earlier transfer's coins are still unspent");
          out.push(r.spent ? "spent" : "unspent");
        }
        return out;
      },
      lock: async (cardId) => {
        const r = await update({ data: signEnvelope(seed, "update", { cardId, removing: true }) });
        if (typeof r.inFlight !== "number") throw new Error("Couldn't lock the card for removal");
        return { inFlight: r.inFlight };
      },
      unlock: async (cardId) => {
        await update({ data: signEnvelope(seed, "update", { cardId, removing: false }) });
      },
      kill: async (card, sweep) =>
        kill({
          data: signEnvelope(seed, "kill", {
            cardId: card.id,
            sweep,
            pocketIndex: card.index,
            pocketAddress: card.address,
            returnAddress: wallet,
          }),
        }),
      assertSession,
      store: devicePendingStore(wallet),
      now: () => Date.now(),
    };
  }, [seed, wallet, seedOk, session, activeProfileId, assertSessionFor, tsdBalance, omniDetails, inFlight, update, kill]);

  return {
    seed: seedOk ? seed : null,
    root,
    unlocked,
    wallet,
    data,
    balances,
    mismatches,
    error,
    refresh,
    account,
    removal,
    sessionCheck,
    fns: { link, update, kill, check, list },
  };
}

export type CardsApi = ReturnType<typeof useCards>;
