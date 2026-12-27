/**
 * Reliable EVM broadcast helper.
 *
 * Why sends used to stall:
 *  1. Thin fees — viem caps maxFeePerGas at 1.2x base fee, so a short fee
 *     spike leaves the tx parked in the mempool.
 *  2. Nonce gaps — we reserved nonces locally (needed for ZCU's node, which
 *     under-reports pending txs). On Ethereum/Base/BNB a dropped earlier tx
 *     left a stale reservation, so the next send used a nonce ahead of the
 *     chain and could NEVER be mined.
 *  3. Silent drops — once broadcast we never checked the node kept the tx.
 *
 * Fix: the node's pending nonce is authoritative on public chains (local
 * reservation only on ZCU), fees get real headroom, we sign locally and keep
 * the raw tx so it can be re-broadcast until it's mined, and we confirm the
 * node actually has it before reporting success.
 *
 * Safety rules (HME-CORE-007 / 010):
 *  - A signed transaction is recorded on this device BEFORE it is broadcast,
 *    and the record is verified. If it cannot be recorded, nothing is sent.
 *  - When the node rejects a broadcast because of its nonce, the earlier
 *    signed attempt is resolved first: if the network has it, that hash is the
 *    result; if its nonce slot went to another transaction it is marked
 *    rejected and never re-broadcast. Only then is a new nonce signed. If the
 *    network cannot be asked, nothing more is signed.
 *  - Callers that show the user a fee pass the approved ceiling; the signed
 *    transaction may not exceed it.
 *  - The hash the node returns must be the hash of the bytes we signed.
 */
import type { Address, Hex, WalletClient } from "viem";
import { evmClient, type EvmChainId } from "./evm";

export interface EvmTxRequest {
  to: Address;
  data?: `0x${string}`;
  value?: bigint;
  gas?: bigint;
}

export interface EvmSendOptions {
  /** The most the user approved paying in network fees, in wei. Enforced on the prepared request. */
  maxFeeWei?: bigint;
}

const KEY = (chain: EvmChainId, address: string) => `evm-nonce:${chain}:${address.toLowerCase()}`;
const RAW_KEY = "hme.evm-raw-tx.v1";

function readReserved(chain: EvmChainId, address: string): number | null {
  try {
    const raw = localStorage.getItem(KEY(chain, address));
    if (!raw) return null;
    const { nonce, at } = JSON.parse(raw) as { nonce: number; at: number };
    if (!Number.isFinite(nonce) || Date.now() - at > 60 * 60_000) return null;
    return nonce;
  } catch {
    return null;
  }
}

function writeReserved(chain: EvmChainId, address: string, nonce: number) {
  try {
    localStorage.setItem(KEY(chain, address), JSON.stringify({ nonce, at: Date.now() }));
  } catch {
    /* ignore */
  }
}

/** Signed raw txs we may need to re-broadcast (public data only). */
export type RawTxStatus = "rejected" | "dropped" | "mined";
export type RawTxEntry = { chain: EvmChainId; raw: Hex; nonce: number; from: string; at: number; status?: RawTxStatus };
type RawStore = Record<string, RawTxEntry>;

function readRaw(): RawStore {
  try {
    const s = JSON.parse(localStorage.getItem(RAW_KEY) ?? "{}") as RawStore;
    if (!s || typeof s !== "object" || Array.isArray(s)) return {};
    const now = Date.now();
    // Only settled entries age out. An unresolved one stays until it is resolved.
    for (const k of Object.keys(s)) if (s[k]!.status && now - s[k]!.at > 24 * 60 * 60_000) delete s[k];
    return s;
  } catch {
    return {};
  }
}
class RecordError extends Error {
  constructor() {
    super("This device could not record the transaction before sending it, so nothing was sent. Free some storage and try again.");
    this.name = "EvmRecordError";
  }
}
/** Write the store and prove the entry for `hash` is really there. */
function writeRaw(s: RawStore, mustContain?: string) {
  try {
    localStorage.setItem(RAW_KEY, JSON.stringify(s));
  } catch {
    if (mustContain) throw new RecordError();
    return;
  }
  if (mustContain) {
    const back = readRaw()[mustContain.toLowerCase()];
    if (!back || back.raw !== s[mustContain.toLowerCase()]?.raw) throw new RecordError();
  }
}
export function forgetRawTx(hash: string) {
  const s = readRaw();
  delete s[hash.toLowerCase()];
  writeRaw(s);
}
function markRaw(hash: string, status: RawTxStatus) {
  const s = readRaw();
  const e = s[hash.toLowerCase()];
  if (e) {
    e.status = status;
    writeRaw(s);
  }
}
/** Signed transactions recorded on this device that have not settled. */
export function unresolvedRawTxs(chain?: EvmChainId): { hash: string; entry: RawTxEntry }[] {
  return Object.entries(readRaw())
    .filter(([, e]) => !e.status && (!chain || e.chain === chain))
    .map(([hash, entry]) => ({ hash, entry }));
}

function msgOf(e: unknown): string {
  const err = e as { message?: string; details?: string; shortMessage?: string };
  return `${err?.message ?? ""} ${err?.details ?? ""} ${err?.shortMessage ?? ""}`.toLowerCase();
}
const isAlreadyKnown = (m: string) =>
  m.includes("already known") || m.includes("known transaction");
const isNonceCollision = (m: string) =>
  m.includes("replacement transaction underpriced") ||
  m.includes("replacement_underpriced") ||
  m.includes("nonce too low");
const isNotFound = (e: unknown) => {
  const name = (e as { name?: string })?.name ?? "";
  return name === "TransactionNotFoundError" || name === "TransactionReceiptNotFoundError";
};

export class EvmNetworkUnknownError extends Error {
  constructor(public readonly hash: Hex) {
    super(`The network could not be asked whether the signed transaction ${hash} went through. Nothing more was sent. Check the pending list in a moment.`);
    this.name = "EvmNetworkUnknownError";
  }
}

/**
 * "seen": the network has the transaction (pending or mined).
 * "absent": the network does not have it and its nonce slot is still open.
 * "slot_taken": its nonce slot was used by a different transaction, so it can never be mined.
 * Throws EvmNetworkUnknownError if the network cannot be asked.
 */
async function resolveSigned(
  pub: ReturnType<typeof evmClient>,
  hash: Hex,
  from: Address,
  nonce: number,
): Promise<"seen" | "absent" | "slot_taken"> {
  try {
    const receipt = await pub.getTransactionReceipt({ hash }).catch((e) => {
      if (isNotFound(e)) return null;
      throw e;
    });
    if (receipt) return "seen";
    const seen = await pub.getTransaction({ hash }).catch((e) => {
      if (isNotFound(e)) return null;
      throw e;
    });
    if (seen) return "seen";
    const latest = await pub.getTransactionCount({ address: from, blockTag: "latest" });
    return latest > nonce ? "slot_taken" : "absent";
  } catch {
    throw new EvmNetworkUnknownError(hash);
  }
}

async function fees(chainId: EvmChainId) {
  const pub = evmClient(chainId);
  try {
    const block = await pub.getBlock({ blockTag: "latest" });
    if (block.baseFeePerGas == null) return {};
    const minTip = chainId === "eth" ? 1_500_000_000n : 100_000_000n;
    let tip = await pub.estimateMaxPriorityFeePerGas().catch(() => minTip);
    if (tip < minTip) tip = minTip;
    // 2x base fee headroom survives ~6 consecutive full blocks of fee rises.
    return { maxPriorityFeePerGas: tip, maxFeePerGas: block.baseFeePerGas * 2n + tip };
  } catch {
    return {};
  }
}

export interface EvmFeeEstimate {
  gas: bigint;
  /** Per-gas ceiling the transaction will carry (maxFeePerGas, or gasPrice on legacy chains). */
  perGas: bigint;
  /** gas × perGas: the most this transaction can cost in network fees. */
  maxCostWei: bigint;
}

/**
 * What a transaction can cost at most, from the same fee fields the send uses.
 * Shown to the user before they approve; the approved figure is enforced at
 * signing time.
 */
export async function estimateEvmSendCost(chainId: EvmChainId, from: Address, tx: EvmTxRequest): Promise<EvmFeeEstimate> {
  const pub = evmClient(chainId);
  const feeFields = await fees(chainId);
  const perGas = feeFields.maxFeePerGas ?? (await pub.getGasPrice());
  const estimated = tx.gas ?? (await pub.estimateGas({ account: from, to: tx.to, data: tx.data, value: tx.value }));
  // viem adds no buffer of its own; a fifth covers state drift between estimate and inclusion.
  const gas = tx.gas ?? (estimated * 120n) / 100n;
  return { gas, perGas, maxCostWei: gas * perGas };
}

type Prepared = {
  to?: Address | null;
  data?: Hex;
  value?: bigint;
  chainId?: number;
  account?: unknown;
  gas?: bigint;
  maxFeePerGas?: bigint;
  gasPrice?: bigint;
  nonce?: number;
};

/** The most the prepared request can spend on fees. */
export function preparedMaxFeeWei(request: Prepared): bigint {
  const perGas = request.maxFeePerGas ?? request.gasPrice;
  if (request.gas == null || perGas == null) throw new Error("The prepared transaction has no fee fields, so nothing was sent.");
  return request.gas * perGas;
}

export async function sendEvmTransaction(
  chainId: EvmChainId,
  walletClient: WalletClient,
  tx: EvmTxRequest,
  beforeSign?: (request: Prepared) => void | Promise<void>,
  /** Called with the signed transaction's hash BEFORE it is broadcast, so callers can record the attempt. */
  onSigned?: (hash: Hex) => void | Promise<void>,
  options: EvmSendOptions = {},
): Promise<`0x${string}`> {
  const pub = evmClient(chainId);
  const account = walletClient.account;
  if (!account) throw new Error("Wallet locked");
  const address = account.address as Address;

  const [latest, pending] = await Promise.all([
    pub.getTransactionCount({ address, blockTag: "latest" }),
    pub.getTransactionCount({ address, blockTag: "pending" }).catch(() => 0),
  ]);
  let nonce = Math.max(latest, pending);
  // Only ZCU's node under-reports pending txs; elsewhere a local reservation
  // can only create a gap that blocks the tx forever.
  if (chainId === "zcu") {
    const reserved = readReserved(chainId, address);
    if (reserved != null) nonce = Math.max(nonce, reserved + 1);
  }

  const feeFields = await fees(chainId);
  // With an approved ceiling, gas is estimated up front so the check below
  // sees the real figure instead of viem's late fill-in. Other callers keep
  // viem's own estimation.
  const gas =
    tx.gas ??
    (options.maxFeeWei != null
      ? ((await pub.estimateGas({ account: address, to: tx.to, data: tx.data, value: tx.value })) * 120n) / 100n
      : undefined);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    const request = (await walletClient.prepareTransactionRequest({
      account,
      chain: walletClient.chain,
      ...feeFields,
      ...tx,
      ...(gas != null ? { gas } : {}),
      nonce,
    } as Parameters<WalletClient["prepareTransactionRequest"]>[0])) as Prepared;
    // The approved fee ceiling and the caller's guard see the actual prepared
    // bytes on EVERY attempt.
    if (options.maxFeeWei != null && preparedMaxFeeWei(request) > options.maxFeeWei)
      throw new Error("The network fee is now higher than the amount you approved, so nothing was sent. Review the fee and try again.");
    await beforeSign?.(request);
    const raw = await walletClient.signTransaction(
      request as Parameters<WalletClient["signTransaction"]>[0],
    );
    const { keccak256 } = await import("viem");
    const hash: Hex = keccak256(raw);
    // Keep the signed bytes and tell the caller before broadcasting: a lost
    // reply must still leave a record that Check again can resolve. If the
    // record cannot be written, nothing is sent.
    const s = readRaw();
    s[hash.toLowerCase()] = { chain: chainId, raw, nonce, from: address, at: Date.now() };
    writeRaw(s, hash);
    await onSigned?.(hash);
    try {
      const returned = await pub.sendRawTransaction({ serializedTransaction: raw });
      if (typeof returned === "string" && returned.toLowerCase() !== hash.toLowerCase())
        throw new Error(`The node accepted the transaction but reported a different id (${returned}). Track ${hash}; do not send again until it settles.`);
    } catch (e) {
      const m = msgOf(e);
      if (isAlreadyKnown(m)) {
        /* the network already has these exact bytes */
      } else if (isNonceCollision(m)) {
        lastErr = e;
        // Resolve the attempt we just signed before anything else is signed.
        const state = await resolveSigned(pub, hash, address, nonce);
        if (state === "seen") return hash;
        // "absent": another pending transaction holds this nonce; "slot_taken":
        // the nonce was mined by something else. Either way ours was refused
        // and is marked so it is never re-broadcast; move past the slot.
        markRaw(hash, "rejected");
        const fresh = await pub.getTransactionCount({ address, blockTag: "pending" }).catch(() => null);
        if (fresh == null) throw new EvmNetworkUnknownError(hash);
        nonce = Math.max(fresh, nonce + 1);
        continue;
      } else {
        throw e;
      }
    }
    if (chainId === "zcu") writeReserved(chainId, address, nonce);
    // Make sure the node really kept it; re-push once if not.
    await new Promise((r) => setTimeout(r, 2500));
    const seen = await pub.getTransaction({ hash }).catch(() => null);
    if (!seen)
      await pub.sendRawTransaction({ serializedTransaction: raw }).catch(() => undefined);
    return hash;
  }
  const detail = lastErr instanceof Error ? ` (${lastErr.message.split("\n")[0]})` : "";
  throw new Error(
    `Couldn't broadcast: earlier transactions from this wallet are still pending. Wait for one to confirm, then try again.${detail}`,
  );
}

/**
 * Called while a tx is pending. Re-broadcasts the signed tx if the node lost
 * it; reports "dropped" only when its nonce slot was provably filled by
 * something else (funds never moved), "mined" when a receipt exists, and
 * "unknown" when the network could not be asked or nothing is recorded.
 */
export async function checkPendingEvmTx(
  chainId: EvmChainId,
  hash: string,
): Promise<"pending" | "dropped" | "mined" | "unknown"> {
  const entry = readRaw()[hash.toLowerCase()];
  if (!entry) return "unknown";
  if (entry.status === "rejected" || entry.status === "dropped") return "dropped";
  if (entry.status === "mined") return "mined";
  const pub = evmClient(chainId);
  let receipt: unknown = null;
  try {
    receipt = await pub.getTransactionReceipt({ hash: hash as Hex }).catch((e) => {
      if (isNotFound(e)) return null;
      throw e;
    });
  } catch {
    return "unknown";
  }
  if (receipt) {
    markRaw(hash, "mined");
    return "mined";
  }
  let seen: unknown = null;
  try {
    seen = await pub.getTransaction({ hash: hash as Hex }).catch((e) => {
      if (isNotFound(e)) return null;
      throw e;
    });
  } catch {
    return "unknown";
  }
  if (seen) return "pending";
  let mined: number;
  try {
    mined = await pub.getTransactionCount({ address: entry.from as Address, blockTag: "latest" });
  } catch {
    return "unknown";
  }
  if (mined > entry.nonce) {
    markRaw(hash, "dropped");
    return "dropped";
  }
  await pub.sendRawTransaction({ serializedTransaction: entry.raw }).catch(() => undefined);
  return "pending";
}
