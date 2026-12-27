/**
 * Everything the cards pages share: the owner's card list, pocket balances,
 * signed server calls, and the dependencies the emptying / removal rules need
 * from this device. Keys never leave the unlocked wallet in memory.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useQuery } from "@tanstack/react-query";
import { useWallet } from "@/lib/txc/wallet-context";
import { checkCardUid, killCard, linkCard, listCards, updateCard } from "@/lib/card/card.functions";
import { cardPocket, cardPocketNode, returnAddress, signEnvelope } from "@/lib/card/client";
import { buildPocketSweep } from "@/lib/card/pocket-sweep";
import { devicePendingStore, type RemovalDeps } from "@/lib/card/card-removal";
import {
  broadcastTx,
  getAddressStats,
  getAddressUtxos,
  getFeeEstimates,
  getTxHexCached,
  getTxStatus,
} from "@/lib/txc/mempool";
import { txcFeeRate } from "@/lib/txc/fees";
import { getOmniTxValidity, getTxcTokenBalance } from "@/lib/txc/tokens.functions";
import { useTxcTokenPerAddress } from "@/hooks/use-txc-token-balances";
import { TSD_PROPERTY_ID } from "@/lib/cashout/tsd";
import { scanAccount } from "@/lib/txc/scan";
import { rootFingerprintHex } from "@/lib/txc/fingerprint";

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

export function useCards() {
  const { seed, root, unlocked, activeProfileId } = useWallet();
  const list = useServerFn(listCards);
  const link = useServerFn(linkCard);
  const update = useServerFn(updateCard);
  const kill = useServerFn(killCard);
  const check = useServerFn(checkCardUid);
  const tsdBalance = useServerFn(getTxcTokenBalance);
  const omniValidity = useServerFn(getOmniTxValidity);
  const perAddr = useTxcTokenPerAddress();

  const [data, setData] = useState<CardList | null>(null);
  const [balances, setBalances] = useState<Record<string, Balance>>({});
  const [error, setError] = useState<string | null>(null);

  const seedOk = !!seed && (unlocked?.mode ?? "seed") === "seed";
  const wallet = useMemo(() => (seed && seedOk ? returnAddress(seed) : null), [seed, seedOk]);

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
        const raw = tsd?.[a]?.[TSD_PROPERTY_ID];
        out[a] = { tsdUnits: tsd && raw != null ? BigInt(raw) : tsd ? 0n : null, txcSats: txc[i] ?? null };
      });
      setBalances(out);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load cards");
    }
  }, [seed, seedOk, list, perAddr]);

  useEffect(() => {
    void refresh();
  }, [refresh, activeProfileId]);

  /** The main wallet's coins, for loading a card. Shares the Send screen's cache. */
  const account = useQuery({
    queryKey: ["account", unlocked?.kind, root ? rootFingerprintHex(root) : null],
    enabled: !!root && !!unlocked && seedOk,
    queryFn: () => {
      if (!root || !unlocked) throw new Error("Wallet locked");
      return scanAccount(root, unlocked.kind);
    },
    staleTime: 30_000,
  });

  // Everything the emptying and removal rules need from this device.
  const removal = useMemo<RemovalDeps | null>(() => {
    if (!seed || !wallet || !seedOk) return null;
    return {
      balance: async (address) => {
        const [txc, tsd] = await Promise.all([
          txcSatsOf(address),
          tsdBalance({ data: { address, propertyId: TSD_PROPERTY_ID } }),
        ]);
        return { tsdUnits: BigInt(tsd.balance), txcSats: txc.sats, pendingTxs: txc.pendingTxs };
      },
      build: async (card, reading) => {
        // The pocket comes from this wallet's own derivation; the server's address must agree.
        const from = verifiedPocketAddress(seed, { pocketIndex: card.index, pocketAddress: card.address });
        const [coins, fees] = await Promise.all([getAddressUtxos(from), getFeeEstimates().catch(() => null)]);
        const txHex: Record<string, string> = {};
        await Promise.all(
          [...new Set(coins.map((c) => c.txid))].map(async (txid) => {
            txHex[txid] = await getTxHexCached(txid);
          }),
        );
        // Funds go home to this wallet's own first receive address, never to a server-supplied one.
        return buildPocketSweep({
          node: cardPocketNode(seed, card.index),
          from,
          to: wallet,
          tsdUnits: reading.tsdUnits,
          coins,
          txHex,
          feeRate: txcFeeRate(fees),
        });
      },
      broadcast: (hex) => broadcastTx(hex),
      status: async (txid, expectTsd) => {
        const st = await getTxStatus(txid);
        if (!st) return { state: "missing" };
        if (!st.confirmed) return { state: "pending" };
        if (!expectTsd) return { state: "confirmed" };
        const v = await omniValidity({ data: { txids: [txid] } }).catch(() => ({}) as Record<string, { valid: boolean }>);
        return { state: "confirmed", omniValid: v[txid] ? v[txid].valid : null };
      },
      disable: async (cardId) => {
        await update({ data: signEnvelope(seed, "update", { cardId, enabled: false }) });
      },
      kill: async (cardId, sweep) => kill({ data: signEnvelope(seed, "kill", { cardId, sweep }) }),
      store: devicePendingStore(wallet),
      now: () => Date.now(),
    };
  }, [seed, wallet, seedOk, tsdBalance, omniValidity, update, kill]);

  return {
    seed: seedOk ? seed : null,
    root,
    unlocked,
    wallet,
    data,
    balances,
    error,
    refresh,
    account,
    removal,
    fns: { link, update, kill, check },
  };
}

export type CardsApi = ReturnType<typeof useCards>;
