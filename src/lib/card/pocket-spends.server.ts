/**
 * Coin reservations for card pockets (server only).
 *
 * Why: the block explorer needs a few seconds to notice a new transaction.
 * A second tap inside that window was built from the explorer's stale list:
 * it picked the coin the first tap had already spent, and the network refused
 * it as a conflict. Here the service reserves the coins of every transaction
 * it is about to submit, BEFORE it submits, so the next payment is built from
 * what is true now rather than from what the explorer has caught up with, and
 * a crash between submit and bookkeeping cannot lose the reservation.
 *
 * A reservation is released only on evidence: the node refused the bytes, or
 * the exact transaction is absent and every coin it spent is still unspent
 * once the explorer has had time to catch up. Age alone releases nothing; a
 * reservation the network's view can't settle keeps its coins out of the next
 * payment. A conflict releases that one reservation, never the others.
 *
 * The record lives in the database (table nfc_pocket_spends) so every server
 * process and a restarted one see the same thing; an in-memory store exists
 * for tests. Payments from one pocket also run one at a time in this process,
 * and the database's own claim (card_claim_payment, one fenced attempt per
 * card) serialises them across processes. No keys and nothing secret.
 */
import { address as addressLib, Transaction } from "bitcoinjs-lib";
import { TXC_NETWORK } from "@/lib/txc/network";

/** An unconfirmed coin we know exists because we broadcast the transaction that made it. */
export type KnownCoin = { txid: string; vout: number; value: number; hex: string };

/** How long the explorer is given before an unresolved reservation is checked against the network. */
export const POCKET_SPEND_TTL_MS = 10 * 60 * 1000;
/** How long a transaction the network took stays on record so its change is known to be ours (six TTLs). */
export const POCKET_SPEND_KEEP_MS = 6 * POCKET_SPEND_TTL_MS;

/**
 * reserving: written before submission; its coins are held.
 * submitted: the network answered OK; its coins are spent and its change is ours.
 * sent:      seen on the network later (after an uncertain submit).
 * rejected:  the node refused it, or it was proven absent with its coins unspent: released.
 */
export type SpendStatus = "reserving" | "submitted" | "sent" | "rejected";

export type SpendRow = {
  txid: string;
  pocket_address: string;
  hex: string;
  inputs: string[];
  status: SpendStatus;
  created_at: string;
  resolved_at?: string | null;
};

/** Where the records are kept. */
export interface SpendStore {
  insert(row: SpendRow): Promise<void>;
  /** Every row for `address` that is not released, any order. */
  list(address: string): Promise<SpendRow[]>;
  /** Change a row's status. Throws when the store cannot be written. */
  setStatus(txid: string, status: SpendStatus, resolvedAt: string): Promise<void>;
  /** Drop released rows, and accepted rows older than `sentBefore` (ISO time). Best effort. */
  purge(sentBefore: string): Promise<void>;
}

/** What one transaction spent from `address` and what it gave back to it. Pure. */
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

export function memorySpendStore(): SpendStore & { rows: SpendRow[] } {
  const rows: SpendRow[] = [];
  return {
    rows,
    insert: async (row) => {
      if (rows.some((r) => r.txid === row.txid)) return;
      rows.push({ ...row });
    },
    list: async (address) => rows.filter((r) => r.pocket_address === address && r.status !== "rejected").map((r) => ({ ...r })),
    setStatus: async (txid, status, resolvedAt) => {
      const r = rows.find((x) => x.txid === txid);
      if (r) {
        r.status = status;
        r.resolved_at = resolvedAt;
      }
    },
    purge: async (sentBefore) => {
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i]!;
        if (r.status === "rejected" || ((r.status === "submitted" || r.status === "sent") && r.created_at < sentBefore)) rows.splice(i, 1);
      }
    },
  };
}

type Db = {
  from(table: "nfc_pocket_spends"): {
    insert(row: SpendRow): PromiseLike<{ error: { code?: string; message?: string } | null }>;
    select(cols: string): {
      eq(col: string, v: string): {
        neq(col: string, v: string): PromiseLike<{ data: SpendRow[] | null; error: { message?: string } | null }>;
      };
    };
    update(patch: Partial<SpendRow>): {
      eq(col: string, v: string): PromiseLike<{ data: unknown; error: { message?: string } | null }>;
    };
    delete(): {
      eq(col: string, v: string): PromiseLike<{ error: { message?: string } | null }>;
      in(col: string, v: string[]): { lt(col: string, v: string): PromiseLike<{ error: { message?: string } | null }> };
    };
  };
};

/** The database-backed store. */
export function dbSpendStore(db: Db): SpendStore {
  return {
    insert: async (row) => {
      const { error } = await db.from("nfc_pocket_spends").insert(row);
      // The same transaction reserved twice is not an error.
      if (error && error.code !== "23505") throw new Error("Couldn't reserve the pocket's coins");
    },
    list: async (address) => {
      const { data, error } = await db.from("nfc_pocket_spends").select("*").eq("pocket_address", address).neq("status", "rejected");
      if (error) throw new Error("Couldn't read the pocket's reservations");
      return (data ?? []).map((r) => ({ ...r, inputs: r.inputs ?? [], status: (r.status ?? "submitted") as SpendStatus }));
    },
    setStatus: async (txid, status, resolvedAt) => {
      const { error } = await db.from("nfc_pocket_spends").update({ status, resolved_at: resolvedAt }).eq("txid", txid);
      if (error) throw new Error("Couldn't update the pocket's reservation");
    },
    purge: async (sentBefore) => {
      await db.from("nfc_pocket_spends").delete().eq("status", "rejected").then(() => undefined, () => undefined);
      await db
        .from("nfc_pocket_spends")
        .delete()
        .in("status", ["submitted", "sent"])
        .lt("created_at", sentBefore)
        .then(() => undefined, () => undefined);
    },
  };
}

/** Asks the network whether an unresolved reservation was in fact sent. */
export type SpendProbe = (txid: string, inputs: readonly string[], attemptedAt: number) => Promise<"sent" | "not-sent" | "unknown">;

export function createPocketSpends(
  store: SpendStore,
  now: () => number = Date.now,
  ttlMs = POCKET_SPEND_TTL_MS,
  probe: SpendProbe = async () => "unknown",
) {
  const queues = new Map<string, Promise<unknown>>();
  const iso = () => new Date(now()).toISOString();
  return {
    /** Hold the coins `rawHex` spends, before it is submitted. Throws if the hold cannot be recorded: then nothing is submitted. */
    async reserve(address: string, rawHex: string): Promise<void> {
      const { txid, spent } = spendEffects(address, rawHex);
      await store.purge(new Date(now() - 6 * ttlMs).toISOString());
      await store.insert({ txid, pocket_address: address, hex: rawHex, inputs: spent, status: "reserving", created_at: iso() });
    },
    /** The network took it. Best effort: an unresolved hold is checked against the network later anyway. */
    async submitted(txid: string): Promise<void> {
      await store.setStatus(txid, "submitted", iso()).catch(() => undefined);
    },
    /** Definite non-acceptance: the node refused the bytes, or the coins were proven unspent with the transaction absent. */
    async release(txid: string): Promise<void> {
      await store.setStatus(txid, "rejected", iso());
    },

    /**
     * Coins to skip and coins to add when building the next payment from
     * `address`. Holds older than the TTL that the network never confirmed are
     * checked: proven absent, they are released; otherwise they stay held.
     */
    async view(address: string): Promise<{ exclude: string[]; known: KnownCoin[] }> {
      const rows = await store.list(address);
      const live: SpendRow[] = [];
      for (const r of rows) {
        const age = now() - Date.parse(r.created_at);
        if (r.status === "reserving" && age > ttlMs) {
          const verdict = await probe(r.txid, r.inputs, Date.parse(r.created_at));
          if (verdict === "not-sent") {
            await store.setStatus(r.txid, "rejected", iso()).catch(() => undefined);
            continue;
          }
          if (verdict === "sent") {
            await store.setStatus(r.txid, "sent", iso()).catch(() => undefined);
            live.push({ ...r, status: "sent" });
            continue;
          }
        }
        live.push(r);
      }
      const effects = live.map((r) => spendEffects(address, r.hex));
      const exclude = [...new Set(effects.flatMap((e) => e.spent))];
      const gone = new Set(exclude);
      // Only change from transactions the network accepted is ours to spend; a hold still awaiting its answer is not.
      const known = effects
        .filter((_, i) => live[i]!.status !== "reserving")
        .flatMap((e) => e.made)
        .filter((c) => !gone.has(`${c.txid}:${c.vout}`));
      return { exclude, known };
    },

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
/** The ledger this server uses for card pockets, backed by the database and the explorer. */
export async function pocketSpendsLedger(): Promise<PocketSpends> {
  if (!shared) {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { recheckTxcAttempt } = await import("@/lib/txc/broadcast-recheck");
    shared = createPocketSpends(dbSpendStore(supabaseAdmin as unknown as Db), Date.now, POCKET_SPEND_TTL_MS, (txid, inputs, at) =>
      recheckTxcAttempt(txid, inputs, at),
    );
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
