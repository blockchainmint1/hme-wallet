/**
 * What this server has just broadcast from a card pocket, kept in memory for
 * a few minutes (server only).
 *
 * Why: the block explorer needs a few seconds to notice a new transaction.
 * A second tap inside that window was built from the explorer's stale list:
 * it picked the coin the first tap had already spent, and the network refused
 * it as a conflict. Here the server remembers which coins it spent and the
 * change it sent back to the pocket, so the next payment is built from what
 * is true now rather than from what the explorer has caught up with. Taps
 * from one pocket also run one at a time.
 *
 * Memory only: a restart forgets it and payments fall back to the explorer's
 * view, exactly as before this file existed. No keys and nothing secret.
 */
import { address as addressLib, Transaction } from "bitcoinjs-lib";
import { TXC_NETWORK } from "@/lib/txc/network";

/** An unconfirmed coin we know exists because we broadcast the transaction that made it. */
export type KnownCoin = { txid: string; vout: number; value: number; hex: string };

/** How long a broadcast is remembered. Long enough for any explorer delay, short enough to recover alone. */
export const POCKET_SPEND_TTL_MS = 10 * 60 * 1000;

type Entry = { at: number; spent: string[]; made: KnownCoin[] };

export function createPocketSpends(now: () => number = Date.now, ttlMs = POCKET_SPEND_TTL_MS) {
  const byAddress = new Map<string, Entry[]>();
  const queues = new Map<string, Promise<unknown>>();

  function live(address: string): Entry[] {
    const kept = (byAddress.get(address) ?? []).filter((e) => now() - e.at < ttlMs);
    if (kept.length) byAddress.set(address, kept);
    else byAddress.delete(address);
    return kept;
  }

  return {
    /** Record a transaction this server just broadcast from `address`. */
    note(address: string, rawHex: string): void {
      const tx = Transaction.fromHex(rawHex);
      const txid = tx.getId();
      const own = Buffer.from(addressLib.toOutputScript(address, TXC_NETWORK));
      const spent = tx.ins.map(
        (i) => `${Buffer.from(i.hash).reverse().toString("hex")}:${i.index}`,
      );
      const made: KnownCoin[] = [];
      tx.outs.forEach((o, vout) => {
        if (Buffer.from(o.script).equals(own))
          made.push({ txid, vout, value: Number(o.value), hex: rawHex });
      });
      byAddress.set(address, [...live(address), { at: now(), spent, made }]);
      // Addresses that are never used again must not pile up.
      if (byAddress.size > 500) for (const a of [...byAddress.keys()]) live(a);
    },

    /** Coins to skip and coins to add when building the next payment from `address`. */
    view(address: string): { exclude: string[]; known: KnownCoin[] } {
      const entries = live(address);
      const exclude = [...new Set(entries.flatMap((e) => e.spent))];
      const gone = new Set(exclude);
      const known = entries.flatMap((e) => e.made).filter((c) => !gone.has(`${c.txid}:${c.vout}`));
      return { exclude, known };
    },

    /** Drop what is remembered for `address` (used when the network disagrees with it). */
    forget(address: string): void {
      byAddress.delete(address);
    },

    /** One payment at a time per address, so two taps at once never pick the same coin. */
    run<T>(address: string, job: () => Promise<T>): Promise<T> {
      const before = queues.get(address) ?? Promise.resolve();
      const mine = before.then(job, job);
      const settled = mine.then(
        () => undefined,
        () => undefined,
      );
      queues.set(address, settled);
      void settled.then(() => {
        if (queues.get(address) === settled) queues.delete(address);
      });
      return mine;
    },
  };
}

/** The one ledger this server process uses for card pockets. */
export const pocketSpends = createPocketSpends();

/** Does this failure mean the network's view of the coins differs from ours? */
export function isCoinConflict(e: unknown): boolean {
  const m = (e instanceof Error ? e.message : String(e)).toLowerCase();
  return (
    m.includes("mempool-conflict") ||
    m.includes("missingorspent") ||
    m.includes("missing-inputs") ||
    m.includes("missing inputs")
  );
}
