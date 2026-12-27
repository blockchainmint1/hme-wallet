/**
 * The transaction that moves a card pocket's TSD and TXC back to the owner's
 * wallet, in two steps that are kept apart on purpose:
 *
 *   planPocketSweep  – no key, no signature: checks every coin against its raw
 *                      previous transaction, decides whether the pocket is
 *                      empty, dust, stuck TSD or worth moving, and estimates
 *                      the fee. Safe to run on every page load.
 *   signPocketSweep  – after the owner's fresh approval: derives the pocket key
 *                      from the unlocked seed (m/44'/696969'/1107'/0/N), signs,
 *                      and checks the signed fee against the verified values.
 *
 * Nothing is asked of the card service. Pure given its inputs, so it is tested
 * with a synthetic key. One transfer carries at most MAX_SWEEP_INPUTS coins.
 * The TSD rides on the first transfer (Omni takes the sender from the first
 * input and the recipient from the first non-data output), the remaining
 * coins follow.
 */
import type { BIP32Interface } from "bip32";
import { payments, Psbt } from "bitcoinjs-lib";
import { TXC_NETWORK } from "@/lib/txc/network";
import { txcVsizeFor } from "@/lib/txc/fees";
import { DUST_SATS, TXC_MAX_FEE_RATE, txcFeeFloorBumpCap } from "@/lib/txc/wallet";
import { buildSimpleSendPayload } from "@/lib/txc/tokens";
import { TSD_PROPERTY_ID } from "@/lib/cashout/tsd";
import { signPocketInput } from "@/lib/seeds/pocket";
import { actualFee, assertSaneFee, hexToBytes, verifyPrevout, type VerifiedPrevout } from "@/lib/txc/prevout-check";

export const MAX_SWEEP_INPUTS = 100;

export type PocketCoin = { txid: string; vout: number; value: number };

/** What a transfer would do, before anything is signed. */
export type SweepEstimate = {
  /** The coins it would spend, as txid:vout. */
  inputs: string[];
  to: string;
  tsdUnits: bigint;
  /** What the wallet would receive in TXC, in satoshis, at the estimated fee. */
  recipientSats: number;
  /** Estimated; the signed transaction's fee may be a few satoshis higher. */
  feeSats: number;
  /** Coins left in the pocket for a later transfer. */
  remainingInputs: number;
  /** Every coin in the pocket, verified, in satoshis. */
  totalSats: number;
};

export type BuiltSweep = {
  hex: string;
  txid: string;
  /** The coins this transfer spends, as txid:vout. */
  inputs: string[];
  /** Where it pays. */
  to: string;
  /** TSD units carried by this transfer (0 when it moves TXC only). */
  tsdUnits: bigint;
  /** What the wallet receives in TXC, in satoshis. */
  recipientSats: number;
  feeSats: number;
  /** Coins left in the pocket for a later transfer. */
  remainingInputs: number;
};

export type SweepPlan =
  | { kind: "planned"; plan: SweepEstimate }
  /**
   * No TSD, and no TXC worth moving. `coins` says how many coins the pocket
   * has and `totalSats` what they add up to: zero coins is an empty pocket,
   * coins that cannot pay their own fee are dust the owner must decide about.
   */
  | { kind: "empty"; coins: number; totalSats: number }
  /** TSD is in the pocket but there is too little TXC to pay for moving it. */
  | { kind: "needs-fee"; coins: number; totalSats: number };

export type SweepArgs = {
  /** The pocket's own address; every coin must belong to it. */
  from: string;
  /** The owner's wallet address: a T… address so the TSD can follow. */
  to: string;
  tsdUnits: bigint;
  coins: PocketCoin[];
  /** Raw hex of each coin's transaction, by txid. */
  txHex: Record<string, string>;
  feeRate: number;
};

type Verified = {
  picked: VerifiedPrevout[];
  remainingInputs: number;
  totalSats: number;
  payload: Uint8Array | null;
  feeSats: number;
};

/** Everything both steps agree on: verified coins, the batch, the payload and the fee estimate. */
function prepare(args: SweepArgs): { kind: "ok"; v: Verified } | Exclude<SweepPlan, { kind: "planned" }> {
  const { from, to, tsdUnits, feeRate } = args;
  const withTsd = tsdUnits > 0n;
  if (withTsd && !/^T/.test(to)) throw new Error("TSD can only be moved to a T… address");
  if (!Number.isFinite(feeRate) || feeRate < 1) throw new Error("Invalid fee rate");
  const pocketScript = payments.p2pkh({ address: from, network: TXC_NETWORK }).output;
  if (!pocketScript) throw new Error("Invalid pocket address");

  // Every coin is checked against its own transaction before anything else.
  const seen = new Set<string>();
  const verified: VerifiedPrevout[] = [];
  for (const c of args.coins) {
    const key = `${c.txid}:${c.vout}`;
    if (seen.has(key)) throw new Error("The same coin was listed twice");
    seen.add(key);
    const hex = args.txHex[c.txid];
    if (!hex) throw new Error("Missing transaction data for a pocket coin");
    verified.push(verifyPrevout(c.txid, c.vout, hex, { script: new Uint8Array(pocketScript), value: c.value }));
  }
  const sorted = [...verified].sort((a, b) => Number(b.value - a.value));
  const picked = sorted.slice(0, MAX_SWEEP_INPUTS);
  const remainingInputs = sorted.length - picked.length;
  const totalSats = Number(sorted.reduce((s, c) => s + c.value, 0n));
  const none = { coins: sorted.length, totalSats };
  if (picked.length === 0) return withTsd ? { kind: "needs-fee", ...none } : { kind: "empty", ...none };

  const payload = withTsd ? buildSimpleSendPayload(TSD_PROPERTY_ID, tsdUnits) : null;
  const vsize = txcVsizeFor(
    picked.map(() => "bip44" as const),
    [to],
    payload ? payload.length : 0,
  );
  const feeSats = Math.ceil(vsize * feeRate);
  if (feeSats / vsize >= TXC_MAX_FEE_RATE) throw new Error("The TXC network fee is unusually high right now, so nothing was sent.");
  const total = picked.reduce((s, c) => s + c.value, 0n);
  if (total - BigInt(feeSats) < BigInt(DUST_SATS)) return withTsd ? { kind: "needs-fee", ...none } : { kind: "empty", ...none };
  return { kind: "ok", v: { picked, remainingInputs, totalSats, payload, feeSats } };
}

/** Step one: what emptying the pocket would take. Never touches a key. */
export function planPocketSweep(args: SweepArgs): SweepPlan {
  const r = prepare(args);
  if (r.kind !== "ok") return r;
  const { picked, remainingInputs, totalSats, feeSats } = r.v;
  const total = picked.reduce((s, c) => s + c.value, 0n);
  return {
    kind: "planned",
    plan: {
      inputs: picked.map((c) => `${c.txid}:${c.vout}`),
      to: args.to,
      tsdUnits: args.tsdUnits,
      recipientSats: Number(total - BigInt(feeSats)),
      feeSats,
      remainingInputs,
      totalSats,
    },
  };
}

/**
 * Step two: sign exactly what was planned. Verifies the coins again from the
 * same inputs, so a plan cannot be swapped under the signature. Throws if the
 * pocket is not worth moving (the caller should have planned first).
 */
export function signPocketSweep(args: SweepArgs & { node: BIP32Interface }): BuiltSweep {
  const r = prepare(args);
  if (r.kind !== "ok") throw new Error("Nothing to move from this pocket");
  const { node, to } = args;
  const { picked, remainingInputs, payload } = r.v;
  const total = picked.reduce((s, c) => s + c.value, 0n);
  let feeSats = r.v.feeSats;

  const attempt = (fee: number) => {
    const send = total - BigInt(fee);
    if (send < BigInt(DUST_SATS)) return null;
    // The explicit rate and fee checks below give the owner a clear reason; the library's own cap stays out of the way.
    const psbt = new Psbt({ network: TXC_NETWORK, maximumFeeRate: 10_000_000 });
    for (const c of picked)
      psbt.addInput({ hash: c.txid, index: c.vout, nonWitnessUtxo: hexToBytes(args.txHex[c.txid]!) });
    if (payload) {
      const embed = payments.embed({ data: [payload as unknown as Buffer] });
      if (!embed.output) throw new Error("Failed to build the token output");
      psbt.addOutput({ script: embed.output, value: 0n });
    }
    psbt.addOutput({ address: to, value: send });
    picked.forEach((_, i) => signPocketInput(psbt, i, node));
    psbt.finalizeAllInputs();
    return { tx: psbt.extractTransaction(), send };
  };

  // The only exact size is the signed one: raise the fee by any shortfall,
  // within the shared cap, and sign again rather than broadcast a transaction
  // the node would refuse.
  let bumped = 0;
  for (let round = 0; ; round++) {
    const made = attempt(feeSats);
    if (!made) throw new Error("Not enough TXC in this pocket to pay for its own transfer");
    const real = made.tx.virtualSize();
    if (feeSats / real >= TXC_MAX_FEE_RATE)
      throw new Error("The TXC network fee is unusually high right now, so nothing was sent.");
    const floor = Math.ceil(real);
    if (feeSats >= floor) {
      const out = made.tx.outs.find((o) => o.value > 0n);
      if (!out || payments.p2pkh({ output: Buffer.from(out.script), network: TXC_NETWORK }).address !== to)
        throw new Error("The transfer did not pay the wallet address");
      if (made.tx.outs.filter((o) => o.value > 0n).length !== 1)
        throw new Error("The transfer pays more than one address");
      const hex = made.tx.toHex();
      // The fee the network takes, from verified coin values, is exactly the planned one.
      const check = actualFee(hex, picked);
      assertSaneFee({ feeSats: check.feeSats, vsize: check.vsize, intendedFeeSats: feeSats });
      return {
        hex,
        txid: made.tx.getId(),
        inputs: picked.map((c) => `${c.txid}:${c.vout}`),
        to,
        tsdUnits: args.tsdUnits,
        recipientSats: Number(made.send),
        feeSats,
        remainingInputs,
      };
    }
    const shortfall = floor - feeSats;
    if (round >= 3 || bumped + shortfall > txcFeeFloorBumpCap(real))
      throw new Error("The TXC network fee came out below the network minimum, so nothing was sent.");
    feeSats += shortfall;
    bumped += shortfall;
  }
}

/**
 * Plan and sign in one call, for callers that already hold the owner's
 * approval. Kept for the tests of the signed transaction's shape.
 */
export function buildPocketSweep(args: SweepArgs & { node: BIP32Interface }): { kind: "built"; built: BuiltSweep } | Exclude<SweepPlan, { kind: "planned" }> {
  const plan = planPocketSweep(args);
  if (plan.kind !== "planned") return plan;
  return { kind: "built", built: signPocketSweep(args) };
}
