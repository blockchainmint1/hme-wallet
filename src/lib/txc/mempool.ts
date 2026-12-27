/**
 * Minimal client for the mempool.texitcoin.org REST API.
 * Assumes the mempool.space-compatible endpoint shape used by the public instance.
 */
import { Transaction } from "bitcoinjs-lib";
import {
  conflictingTxcBroadcasts,
  finishTxcBroadcast,
  reserveTxcBroadcast,
} from "./broadcast-journal";
import {
  findBroadcastTx,
  submitTxcHex,
  TxcBroadcastRejectedError,
  TxcBroadcastUncertainError,
} from "./broadcast-submit";
export {
  findBroadcastTx,
  TxcBroadcastRejectedError,
  TxcBroadcastUncertainError,
} from "./broadcast-submit";
import { MEMPOOL_API, MEMPOOL_BASE } from "./network";

export interface MempoolAddressStats {
  address: string;
  chain_stats: { funded_txo_sum: number; spent_txo_sum: number; tx_count: number };
  mempool_stats: { funded_txo_sum: number; spent_txo_sum: number; tx_count: number };
}

export interface MempoolTx {
  txid: string;
  version: number;
  size: number;
  weight: number;
  fee: number;
  vin: {
    txid: string;
    vout: number;
    prevout: { scriptpubkey: string; scriptpubkey_address?: string; value: number } | null;
  }[];
  vout: { scriptpubkey: string; scriptpubkey_address?: string; value: number }[];
  status: { confirmed: boolean; block_height?: number; block_time?: number };
}

export interface MempoolUtxo {
  txid: string;
  vout: number;
  value: number;
  status: { confirmed: boolean; block_height?: number };
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${MEMPOOL_API}${path}`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`mempool ${path}: ${res.status} ${res.statusText}`);
  return (await res.json()) as T;
}

async function getText(path: string): Promise<string> {
  const res = await fetch(`${MEMPOOL_API}${path}`);
  if (!res.ok) throw new Error(`mempool ${path}: ${res.status} ${res.statusText}`);
  return res.text();
}

export function getAddressStats(address: string): Promise<MempoolAddressStats> {
  return getJson<MempoolAddressStats>(`/address/${address}`);
}

export function getAddressTxs(address: string): Promise<MempoolTx[]> {
  return getJson<MempoolTx[]>(`/address/${address}/txs`);
}

export function getAddressUtxos(address: string): Promise<MempoolUtxo[]> {
  return getJson<MempoolUtxo[]>(`/address/${address}/utxo`);
}

export interface TxStatus {
  confirmed: boolean;
  block_height?: number;
  block_time?: number;
}

/**
 * Where a transaction stands: confirmed, still in the mempool, or unknown to
 * the explorer. A 404 is "missing"; any other failure throws, because
 * "missing" and "couldn't check" must never be confused.
 */
export async function getTxStatus(txid: string): Promise<TxStatus | null> {
  if (!/^[0-9a-fA-F]{64}$/.test(txid)) throw new Error("Invalid TXC transaction ID.");
  const res = await fetch(`${MEMPOOL_API}/tx/${txid}/status`, {
    headers: { accept: "application/json" },
    cache: "no-store",
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`mempool /tx/${txid}/status: ${res.status} ${res.statusText}`);
  const j = (await res.json()) as unknown;
  if (!j || typeof j !== "object" || typeof (j as TxStatus).confirmed !== "boolean")
    throw new Error("TXC returned an invalid transaction status.");
  return j as TxStatus;
}

export function getTxHex(txid: string): Promise<string> {
  return getText(`/tx/${txid}/hex`);
}

/**
 * Raw transaction hex is immutable once a txid exists, so it never needs to be
 * re-fetched. Legacy (bip44) inputs require the full previous transaction to
 * sign, and on a busy T… wallet that was one HTTP round trip per UTXO on every
 * single refresh. Cache it in memory + localStorage.
 */
const TXHEX_PREFIX = "hme.txhex.";
const TXHEX_MAX_BYTES = 40_000; // don't persist giant consolidation txs
const txHexMemo = new Map<string, string>();

export async function getTxHexCached(txid: string): Promise<string> {
  const memo = txHexMemo.get(txid);
  if (memo) return memo;
  if (typeof localStorage !== "undefined") {
    try {
      const stored = localStorage.getItem(TXHEX_PREFIX + txid);
      if (stored) {
        txHexMemo.set(txid, stored);
        return stored;
      }
    } catch {
      // storage disabled — fall through to network
    }
  }
  const hex = await getTxHex(txid);
  txHexMemo.set(txid, hex);
  if (typeof localStorage !== "undefined" && hex.length <= TXHEX_MAX_BYTES) {
    try {
      localStorage.setItem(TXHEX_PREFIX + txid, hex);
    } catch {
      // quota — memory cache still helps for this session
    }
  }
  return hex;
}

export interface Outspend {
  spent: boolean;
  txid?: string;
  vin?: number;
  status?: { confirmed: boolean; block_height?: number };
}

/** Is this specific output still unspent (including by anything in the mempool)? */
export async function getOutspend(txid: string, vout: number): Promise<Outspend> {
  if (!/^[0-9a-fA-F]{64}$/.test(txid) || !Number.isSafeInteger(vout) || vout < 0) {
    throw new Error("Invalid TXC output reference.");
  }
  // TXC exposes the transaction-wide Esplora endpoint. Its singular
  // /outspend/:vout path returns the website shell without CORS headers.
  // Always make a fresh read; absence or malformed data never means unspent.
  let result: unknown;
  try {
    const res = await fetch(`${MEMPOOL_API}/tx/${txid}/outspends`, {
      headers: { accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`TXC service returned ${res.status}`);
    result = await res.json();
  } catch {
    throw new Error(
      "Could not check whether the TXC input is still unspent. Nothing was submitted. Try again when TXC is available.",
    );
  }
  const output: unknown = Array.isArray(result) ? result[vout] : undefined;
  if (
    !output ||
    typeof output !== "object" ||
    !("spent" in output) ||
    typeof output.spent !== "boolean"
  ) {
    throw new Error("TXC returned an invalid spent-input check. Nothing was submitted.");
  }
  return output as Outspend;
}

export interface FeeEstimates {
  fastestFee: number;
  halfHourFee: number;
  hourFee: number;
  minimumFee: number;
}

export function getFeeEstimates(): Promise<FeeEstimates> {
  return getJson<FeeEstimates>("/v1/fees/recommended");
}

export async function broadcastTx(hex: string): Promise<string> {
  const bytes = hex.trim();
  const tx = Transaction.fromHex(bytes);
  const txid = tx.getId();
  const inputs = tx.ins.map(
    (i) =>
      `${Array.from(i.hash)
        .reverse()
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")}:${i.index}`,
  );
  for (const prior of conflictingTxcBroadcasts(txid, inputs)) {
    let found = false;
    try {
      found = await findBroadcastTx(prior.txid);
    } catch {
      /* fail closed */
    }
    if (!found) throw new TxcBroadcastUncertainError(prior.txid);
    finishTxcBroadcast(prior.txid);
    if (prior.txid === txid) return txid;
    throw new Error(
      "An earlier payment already spent these TXC coins. Refresh your balance before sending again.",
    );
  }
  // Recheck after asynchronous reconciliation and persist before starting the POST.
  const conflict = conflictingTxcBroadcasts(txid, inputs)[0];
  if (conflict) throw new TxcBroadcastUncertainError(conflict.txid);
  reserveTxcBroadcast({ txid, inputs, attemptedAt: Date.now() });
  let accepted: string;
  try {
    accepted = await submitTxcHex(bytes);
  } catch (e) {
    // A definite node refusal with no such tx releases the reservation.
    if (e instanceof TxcBroadcastRejectedError) finishTxcBroadcast(txid);
    throw e;
  }
  finishTxcBroadcast(txid);
  return accepted;
}

export function explorerTxUrl(txid: string): string {
  return `${MEMPOOL_BASE}/tx/${txid}`;
}

export function explorerAddressUrl(address: string): string {
  return `${MEMPOOL_BASE}/address/${address}`;
}
