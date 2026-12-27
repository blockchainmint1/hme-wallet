/**
 * What the service has just broadcast from a card pocket (server only).
 *
 * Why: the block explorer needs a few seconds to notice a new transaction.
 * A second tap inside that window was built from the explorer's stale list:
 * it picked the coin the first tap had already spent, and the network refused
 * it as a conflict. Here the service records each transaction it broadcasts,
 * so the next payment is built from what is true now rather than from what
 * the explorer has caught up with.
 *
 * The record lives in the database (table nfc_pocket_spends) so every server
 * process and a restarted one see the same thing; an in-memory store exists
 * for tests. Payments from one pocket also run one at a time in this process,
 * and the database's own claim (card_claim_payment, one pending attempt per
 * card) serialises them across processes. No keys and nothing secret.
 */
import { address as addressLib, Transaction } from "bitcoinjs-lib";
import { TXC_NETWORK } from "@/lib/txc/network";

/** An unconfirmed coin we know exists because we broadcast the transaction that made it. */
export type KnownCoin = { txid: string; vout: number; value: number; hex: string };

/** How long a broadcast is remembered. Long enough for any explorer delay, short enough to recover alone. */
export const POCKET_SPEND_TTL_MS = 10 * 60 * 1000;

export type SpendRow = { txid: string; pocket_address: string; hex: string; created_at: string };

/** Where the records are kept. */
export interface SpendStore {
  insert(row: SpendRow): Promise<void>;
  /** Rows for `address` made after `since` (ISO time), any order. */
  list(address: string, since: string): Promise<SpendRow[]>;
  /** Drop every row for `address`. */
  clear(address: string): Promise<void>;
}

/** What one broadcast transaction spent from `address` and what it gave back to it. Pure. */
export function spendEffects(address: string, rawHex: string): { txid: string; spent: string[]; made: KnownCoin[] } {
  const tx = Transaction.fromHex(rawHex);
  const txid = tx.getId();
  const own = Buffer.from(addressLib.toOutputScript(address, TXC_NETWORK));
  const spent = tx.ins.map((i) => `${Buffer.from(i.hash).reverse().toString("hex")}:${i.index}`);
  const made: KnownCoin[] = [];
  tx.outs.forEach((o, vout) => {
    if (Buffer.from(o.script).equals(own)) made.push({ txid, vout, value: Number(o.value), hex: rawHex });
  });
  return { txid, spent, made };
}

export function memorySpendStore(): SpendStore {
  const rows: SpendRow[] = [];
  return {
    insert: async (row) => void rows.push(row),
    list: async (address, since) => rows.filter((r) => r.pocket_address === address && r.created_at > since),
    clear: async (address) => {
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.pocket_address === address) rows.splice(i, 1);
    },
  };
}

type Db = {
  from(table: "nfc_pocket_spends"): {
    insert(row: SpendRow): PromiseLike<{ error: { code?: string; message?: string } | null }>;
    select(cols: string): {
      eq(col: string, v: string): {
        gt(col: string, v: string): PromiseLike<{ data: SpendRow[] | null; error: { message?: string } | null }>;
      };
    };
    delete(): {
      eq(col: string, v: string): PromiseLike<{ error: { message?: string } | null }>;
      lt(col: string, v: string): PromiseLike<{ error: { message?: string } | null }>;
    };
  };
};

/** The database-backed store. Old rows are tidied on each insert, best effort. */
export function dbSpendStore(db: Db, ttlMs = POCKET_SPEND_TTL_MS): SpendStore {
  return {
    insert: async (row) => {
      const { error } = await db.from("nfc_pocket_spends").insert(row);
      // The same transaction noted twice is not an error.
      if (error && error.code !== "23505") throw new Error("Couldn't record the pocket spend");
      await db
        .from("nfc_pocket_spends")
        .delete()
        .lt("created_at", new Date(Date.now() - ttlMs).toISOString())
        .then(() => undefined, () => undefined);
    },
    list: async (address, since) => {
      const { data, error } = await db.from("nfc_pocket_spends").select("*").eq("pocket_address", address).gt("created_at", since);
      if (error) throw new Error("Couldn't read the pocket's recent spends");
      return data ?? [];
    },
    clear: async (address) => {
      await db.from("nfc_pocket_spends").delete().eq("pocket_address", address);
    },
  };
}

export function createPocketSpends(store: SpendStore, now: () => number = Date.now, ttlMs = POCKET_SPEND_TTL_MS) {
  const queues = new Map<string, Promise<unknown>>();
  return {
    /** Record a transaction this service just broadcast from `address`. Throws if it cannot be recorded. */
    async note(address: string, rawHex: string): Promise<void> {
      const { txid } = spendEffects(address, rawHex);
      await store.insert({ txid, pocket_address: address, hex: rawHex, created_at: new Date(now()).toISOString() });
    },

    /** Coins to skip and coins to add when building the next payment from `address`. */
    async view(address: string): Promise<{ exclude: string[]; known: KnownCoin[] }> {
      const rows = await store.list(address, new Date(now() - ttlMs).toISOString());
      const effects = rows.map((r) => spendEffects(address, r.hex));
      const exclude = [...new Set(effects.flatMap((e) => e.spent))];
      const gone = new Set(exclude);
      const known = effects.flatMap((e) => e.made).filter((c) => !gone.has(`${c.txid}:${c.vout}`));
      return { exclude, known };
    },

    /** Drop what is remembered for `address` (used when the network disagrees with it). */
    forget: (address: string) => store.clear(address),

    /** One job at a time per address in this process, so two taps at once never pick the same coin. */
    run<T>(address: string, job: () => Promise<T>): Promise<T> {
      const before = queues.get(address) ?? Promise.resolve();
      const mine = before.then(job, job);
      const settled = mine.then(() => undefined, () => undefined);
      queues.set(address, settled);
      void settled.then(() => {
        if (queues.get(address) === settled) queues.delete(address);
      });
      return mine;
    },
  };
}

export type PocketSpends = ReturnType<typeof createPocketSpends>;

let shared: PocketSpends | null = null;
/** The ledger this server uses for card pockets, backed by the database. */
export async function pocketSpendsLedger(): Promise<PocketSpends> {
  if (!shared) {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    shared = createPocketSpends(dbSpendStore(supabaseAdmin as unknown as Db));
  }
  return shared;
}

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
