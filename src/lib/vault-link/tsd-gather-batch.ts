/**
 * TSD gather groups for HME Vault (`hm-tsd-gather-batch`, Vault 1.0.7+).
 *
 * Many ordinary "gather TSD to address #0" payments, approved once on the Vault.
 * Every item is an unchanged buildTsdGatherPsbt request, and each one needs its
 * own CONFIRMED coin: a legacy payment's id does not exist until it is signed,
 * so one item can never name another item's change. Holders that cannot pay
 * their own fee therefore get one confirmed address-#0 fee coin each, made in
 * advance by an ordinary #0 -> #0 split payment (one extra signing round).
 *
 * Nothing here signs or broadcasts. Off unless the pairing carries the
 * "tsd-gather-batch" capability.
 */
import { Psbt } from "bitcoinjs-lib";
import { sha256 } from "@noble/hashes/sha2.js";
import { TXC_NETWORK } from "@/lib/txc/network";
import type { VaultPairing } from "./pairing";
import type { VaultUtxo } from "./scan";
import { vaultBytesToBase64 } from "./psbt-build";
import { TSD_REFERENCE_SATS, vaultTsdHolder } from "./tsd-send";
import { addHolderInputs, gatherFee, holderScript, verifyTsdGatherSigned } from "./tsd-gather";

export const GATHER_BATCH_CAP = "tsd-gather-batch";
export const GATHER_BATCH_FORMAT = "hm-tsd-gather-batch";
export const GATHER_REPLY_FORMAT = "hm-tsd-signed-batch";
/** Vault's own limits (src/lib/signer/tsd-gather.ts at 20db46a2). Never exceed them. */
export const GATHER_BATCH_MAX_ITEMS = 20;
export const GATHER_BATCH_MAX_TEXT = 32_768;
export const GATHER_BATCH_MAX_INPUTS = 10;
/** 0.02 TXC per payment (Vault's 5,000/vB cap on a 373-vB gather is ~0.019), twenty times that per group. */
export const GATHER_ITEM_FEE_LIMIT_SATS = 2_000_000;
export const GATHER_GROUP_FEE_LIMIT_SATS = GATHER_ITEM_FEE_LIMIT_SATS * GATHER_BATCH_MAX_ITEMS;
/** Fee coins are sized for twice today's fee rate so a rise before the group is signed cannot strand them. */
export const FEE_COIN_RATE_MARGIN = 2;
const MAX_FEE_RATE = 5_000;
const DUST = 10_000;
const SPLIT_MAX_OUTPUTS = 150;
const MAX_REPLY_TEXT = 400_000;
const bytes = (hex: string) =>
  Uint8Array.from(hex.match(/.{2}/g) ?? [], (h) => Number.parseInt(h, 16));
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const coinKey = (u: { txid: string; vout: number }) => `${u.txid}:${u.vout}`;
const sum = (coins: VaultUtxo[]) => coins.reduce((s, u) => s + u.value, 0);

function checkRate(feeRate: number) {
  if (!Number.isSafeInteger(feeRate) || feeRate < 1 || feeRate >= MAX_FEE_RATE)
    throw new Error("The TXC fee estimate is unavailable or exceeds Vault's safety limit.");
}

/** True when the holder's own confirmed TXC pays its gather fee and leaves the minimum output. */
export function holderPaysOwnFee(holderInputs: VaultUtxo[], feeRate: number): boolean {
  return sum(holderInputs) - gatherFee(holderInputs.length, feeRate) >= TSD_REFERENCE_SATS;
}

/** True when this one #0 coin, added after the holder's coins, covers the fee. */
export function feeCoinCovers(
  holderInputs: VaultUtxo[],
  coin: VaultUtxo,
  feeRate: number,
): boolean {
  return (
    sum(holderInputs) + coin.value - gatherFee(holderInputs.length + 1, feeRate) >=
    TSD_REFERENCE_SATS
  );
}

export interface FeeCoinPlan {
  /** Holders whose own TXC covers the fee: no #0 coin at all. */
  selfPaying: number[];
  /** Holders that need exactly one #0 fee coin. */
  needy: number[];
  /** Holders left for the one-by-one flow: no confirmed coin, or too many inputs for a group. */
  skipped: number[];
  /** Value every new fee coin gets (covers the hungriest holder at the margin rate). */
  coinSats: number;
  /** Confirmed #0 coins already big enough to serve as fee coins, smallest first. */
  usable: VaultUtxo[];
  /** Null when enough fee coins already exist; otherwise the one split payment to sign first. */
  split: { inputs: VaultUtxo[]; outputs: number; feeSats: number; changeSats: number } | null;
}

const splitFee = (inputs: number, outputs: number, feeRate: number) =>
  (10 + inputs * 149 + outputs * 34) * feeRate;

/**
 * Decide which holders need a #0 fee coin and whether #0 must first be split.
 * `addr0` is CONFIRMED, unreserved #0 coins only; unconfirmed change is never planned on.
 */
export function planGatherFeeCoins(req: {
  holders: { index: number; inputs: VaultUtxo[] }[];
  addr0: VaultUtxo[];
  feeRate: number;
}): FeeCoinPlan {
  checkRate(req.feeRate);
  if (new Set(req.holders.map((h) => h.index)).size !== req.holders.length)
    throw new Error("The same address appears twice in this consolidation.");
  const marginRate = Math.min(req.feeRate * FEE_COIN_RATE_MARGIN, MAX_FEE_RATE - 1);
  const selfPaying: number[] = [];
  const needy: number[] = [];
  const skipped: number[] = [];
  let coinSats = DUST;
  for (const h of req.holders) {
    const n = h.inputs.length;
    if (n === 0 || n > GATHER_BATCH_MAX_INPUTS) skipped.push(h.index);
    else if (holderPaysOwnFee(h.inputs, req.feeRate)) selfPaying.push(h.index);
    else if (n + 1 > GATHER_BATCH_MAX_INPUTS) skipped.push(h.index);
    else {
      needy.push(h.index);
      coinSats = Math.max(
        coinSats,
        TSD_REFERENCE_SATS + gatherFee(n + 1, marginRate) - sum(h.inputs),
      );
    }
  }
  const sorted = [...req.addr0].sort((a, b) => a.value - b.value);
  const usable = sorted.filter((u) => u.value >= coinSats);
  if (usable.length >= needy.length)
    return { selfPaying, needy, skipped, coinSats, usable, split: null };

  // Spend the largest #0 coins; whatever stays untouched and big enough still counts as a fee coin.
  const picked: VaultUtxo[] = [];
  const pickedKeys = new Set<string>();
  for (const u of [...sorted].reverse()) {
    picked.push(u);
    pickedKeys.add(coinKey(u));
    const kept = usable.filter((c) => !pickedKeys.has(coinKey(c)));
    const outputs = Math.min(needy.length - kept.length, SPLIT_MAX_OUTPUTS);
    // A very wide run makes at most SPLIT_MAX_OUTPUTS coins now; the next pass splits again.
    const feeSats = splitFee(picked.length, outputs + 1, req.feeRate);
    const changeSats = sum(picked) - outputs * coinSats - feeSats;
    if (changeSats < 0) continue;
    const dustChange = changeSats > 0 && changeSats < DUST;
    return {
      selfPaying,
      needy,
      skipped,
      coinSats,
      usable: kept,
      split: {
        inputs: picked,
        outputs,
        feeSats: dustChange ? feeSats + changeSats : feeSats,
        changeSats: dustChange ? 0 : changeSats,
      },
    };
  }
  const short = needy.length * coinSats;
  throw new Error(
    `Address #0 needs about ${(short / 1e8).toFixed(4)} confirmed TXC to pay the fees for ${needy.length} address${needy.length === 1 ? "" : "es"}. Add TXC to address #0 and wait for a confirmation.`,
  );
}

export interface FeeSplitIntent {
  kind: "fee-split";
  address: string;
  coins: number;
  coinSats: number;
  feeSats: number;
  changeSats: number;
}

/** One ordinary TXC payment from address #0 to itself: `outputs` equal fee coins plus the rest back to #0. */
export function buildFeeSplitPsbt(req: {
  pairing: VaultPairing;
  plan: FeeCoinPlan;
  prevTxHex: Record<string, string>;
}): { psbtBase64: string; intent: FeeSplitIntent } {
  const split = req.plan.split;
  if (!split || split.outputs < 1 || split.outputs > SPLIT_MAX_OUTPUTS)
    throw new Error("No fee coins need to be prepared.");
  const dest = vaultTsdHolder(req.pairing);
  const psbt = new Psbt({ network: TXC_NETWORK });
  const total = addHolderInputs(psbt, req.pairing, dest, split.inputs, req.prevTxHex, "Fee");
  if (
    req.plan.coinSats < DUST ||
    total !== split.outputs * req.plan.coinSats + split.changeSats + split.feeSats ||
    split.feeSats <= 0 ||
    split.feeSats > GATHER_ITEM_FEE_LIMIT_SATS ||
    (split.changeSats !== 0 && split.changeSats < DUST)
  )
    throw new Error("The fee-coin payment does not add up. Nothing was prepared.");
  const out = {
    script: holderScript(dest),
    bip32Derivation: [
      { masterFingerprint: bytes(req.pairing.fp), path: dest.path, pubkey: dest.pubkey },
    ],
  };
  for (let i = 0; i < split.outputs; i++)
    psbt.addOutput({ ...out, value: BigInt(req.plan.coinSats) });
  if (split.changeSats > 0) psbt.addOutput({ ...out, value: BigInt(split.changeSats) });
  const psbtBase64 = vaultBytesToBase64(psbt.toBuffer());
  if (psbtBase64.length > 250_000)
    throw new Error("This request exceeds Vault's QR signing limit.");
  return {
    psbtBase64,
    intent: {
      kind: "fee-split",
      address: dest.address,
      coins: split.outputs,
      coinSats: req.plan.coinSats,
      feeSats: split.feeSats,
      changeSats: split.changeSats,
    },
  };
}

/** Same binding as a gather step: every byte fixed to the request, genuine SIGHASH_ALL signatures. */
export const verifyFeeSplitSigned = (hex: string, psbtBase64: string) =>
  verifyTsdGatherSigned(hex, psbtBase64);

export interface GatherBatchItem {
  index: number;
  psbtBase64: string;
  feeSats: number;
}

export const gatherBatchText = (fp: string, items: string[]) =>
  JSON.stringify({ format: GATHER_BATCH_FORMAT, v: 1, coin: "TXC", fp, items });

function itemCoins(psbtBase64: string): string[] {
  const psbt = Psbt.fromBase64(psbtBase64, { network: TXC_NETWORK });
  if (psbt.inputCount < 1 || psbt.inputCount > GATHER_BATCH_MAX_INPUTS)
    throw new Error(`A gather payment may use at most ${GATHER_BATCH_MAX_INPUTS} coins.`);
  return psbt.txInputs.map((i) => `${toHex(Uint8Array.from(i.hash).reverse())}:${i.index}`);
}

/**
 * Whether `next` may join `items` in one request: Vault's count and text limits, the fee
 * limits, no holder twice, no coin twice. Sized by request length, not by count.
 */
export function gatherItemFits(
  fp: string,
  items: GatherBatchItem[],
  next: GatherBatchItem,
): boolean {
  if (!/^[0-9a-f]{8}$/.test(fp)) throw new Error("Invalid Vault fingerprint.");
  if (!/^cHNidP8[A-Za-z0-9+/]*={0,2}$/.test(next.psbtBase64))
    throw new Error("Invalid gather payment encoding.");
  if (
    !Number.isSafeInteger(next.feeSats) ||
    next.feeSats <= 0 ||
    next.feeSats > GATHER_ITEM_FEE_LIMIT_SATS
  )
    throw new Error(`The fee for address #${next.index} is above the per-payment limit.`);
  if (items.some((i) => i.index === next.index))
    throw new Error(`Address #${next.index} appears twice.`);
  const seen = new Set(items.flatMap((i) => itemCoins(i.psbtBase64)));
  const coins = itemCoins(next.psbtBase64);
  if (new Set(coins).size !== coins.length || coins.some((c) => seen.has(c)))
    throw new Error("The same coin is used twice in this group.");
  if (items.length >= GATHER_BATCH_MAX_ITEMS) return false;
  if (items.reduce((s, i) => s + i.feeSats, 0) + next.feeSats > GATHER_GROUP_FEE_LIMIT_SATS)
    return false;
  const text = gatherBatchText(
    fp,
    [...items, next].map((i) => i.psbtBase64),
  );
  if (text.length > GATHER_BATCH_MAX_TEXT) {
    if (!items.length)
      throw new Error(`Address #${next.index} is too large for a group. Gather it on its own.`);
    return false;
  }
  return true;
}

export const gatherRequestHash = (text: string) => toHex(sha256(new TextEncoder().encode(text)));

/**
 * Check Vault's reply against the exact request text shown as the QR. Returns the signed
 * payments in request order only when EVERY one matches its unsigned request byte for byte
 * and carries genuine signatures; otherwise throws and nothing may be sent.
 */
export function verifyGatherBatchReply(
  reply: string,
  requestText: string,
  items: readonly Pick<GatherBatchItem, "index" | "psbtBase64">[],
): { index: number; txid: string; hex: string }[] {
  const bad = (m: string): never => {
    throw new Error(`${m} Nothing was broadcast.`);
  };
  if (reply.length > MAX_REPLY_TEXT) bad("That signed group is too large.");
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(reply) as Record<string, unknown>;
  } catch {
    return bad("That QR isn't a signed TSD gather group.");
  }
  if (!o || typeof o !== "object" || Array.isArray(o))
    bad("That QR isn't a signed TSD gather group.");
  const keys = Object.keys(o).sort().join(",");
  if (keys !== "format,items,requestHash,v" || o["format"] !== GATHER_REPLY_FORMAT || o["v"] !== 1)
    bad("That QR isn't a signed TSD gather group.");
  if (o["requestHash"] !== gatherRequestHash(requestText))
    bad("That signed group answers a different request.");
  const signed = o["items"];
  if (!Array.isArray(signed) || signed.length !== items.length || !items.length)
    return bad("The signed group does not have one payment per address.");
  const out: { index: number; txid: string; hex: string }[] = [];
  const ids = new Set<string>();
  signed.forEach((entry: unknown, n: number) => {
    const want = items[n];
    const e = entry as Record<string, unknown> | null;
    if (!want || !e || typeof e !== "object" || Object.keys(e).sort().join(",") !== "tx,txid")
      return bad(`Signed payment ${n + 1} is malformed.`);
    const tx = e["tx"];
    const txid = e["txid"];
    if (
      typeof tx !== "string" ||
      typeof txid !== "string" ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(tx) ||
      tx.length > 140_000
    )
      return bad(`Signed payment ${n + 1} is malformed.`);
    let hex: string;
    try {
      hex = toHex(Uint8Array.from(atob(tx), (c) => c.charCodeAt(0)));
    } catch {
      return bad(`Signed payment ${n + 1} is malformed.`);
    }
    // Our own id, from the bytes we will send; Vault's claimed id only has to agree.
    const real = verifyTsdGatherSigned(hex, want.psbtBase64);
    if (real !== txid.toLowerCase() || ids.has(real))
      return bad(`Signed payment ${n + 1} does not match its request.`);
    ids.add(real);
    out.push({ index: want.index, txid: real, hex });
  });
  return out;
}
