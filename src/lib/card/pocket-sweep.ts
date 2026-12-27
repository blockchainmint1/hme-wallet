/**
 * Build and sign, on this device, the transaction that moves a card pocket's
 * TSD and TXC back to the owner's wallet. The pocket key is derived from the
 * unlocked seed (m/44'/696969'/1107'/0/N); nothing is asked of the card
 * service. Pure given its inputs, so it is tested with a synthetic key.
 *
 * Nothing the explorer says about a coin is taken on trust: each coin is
 * checked against its raw previous transaction (id, output, script, value)
 * before it is spent, and the fee is recomputed from those verified values
 * after signing. One transfer carries at most MAX_SWEEP_INPUTS coins. The TSD
 * rides on the first transfer (Omni takes the sender from the first input and
 * the recipient from the first non-data output), the remaining coins follow.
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
  | { kind: "built"; built: BuiltSweep }
  /**
   * No TSD, and no TXC worth moving. `coins` says how many coins the pocket
   * has and `totalSats` what they add up to: zero coins is an empty pocket,
   * coins that cannot pay their own fee are dust the owner must decide about.
   */
  | { kind: "empty"; coins: number; totalSats: number }
  /** TSD is in the pocket but there is too little TXC to pay for moving it. */
  | { kind: "needs-fee"; coins: number; totalSats: number };

export function buildPocketSweep(args: {
  node: BIP32Interface;
  /** The pocket's own address; every coin must belong to it. */
  from: string;
  /** The owner's wallet address: a T… address so the TSD can follow. */
  to: string;
  tsdUnits: bigint;
  coins: PocketCoin[];
  /** Raw hex of each coin's transaction, by txid. */
  txHex: Record<string, string>;
  feeRate: number;
}): SweepPlan {
  const { node, from, to, tsdUnits, feeRate } = args;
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
  const total = picked.reduce((s, c) => s + c.value, 0n);
  const vsize = txcVsizeFor(
    picked.map(() => "bip44" as const),
    [to],
    payload ? payload.length : 0,
  );
  let feeSats = Math.ceil(vsize * feeRate);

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
    const r = attempt(feeSats);
    if (!r) return withTsd ? { kind: "needs-fee", ...none } : { kind: "empty", ...none };
    const real = r.tx.virtualSize();
    if (feeSats / real >= TXC_MAX_FEE_RATE)
      throw new Error("The TXC network fee is unusually high right now, so nothing was sent.");
    const floor = Math.ceil(real);
    if (feeSats >= floor) {
      const out = r.tx.outs.find((o) => o.value > 0n);
      if (!out || payments.p2pkh({ output: Buffer.from(out.script), network: TXC_NETWORK }).address !== to)
        throw new Error("The transfer did not pay the wallet address");
      if (r.tx.outs.filter((o) => o.value > 0n).length !== 1)
        throw new Error("The transfer pays more than one address");
      const hex = r.tx.toHex();
      // The fee the network takes, from verified coin values, is exactly the planned one.
      const check = actualFee(hex, picked);
      assertSaneFee({ feeSats: check.feeSats, vsize: check.vsize, intendedFeeSats: feeSats });
      return {
        kind: "built",
        built: {
          hex,
          txid: r.tx.getId(),
          inputs: picked.map((c) => `${c.txid}:${c.vout}`),
          to,
          tsdUnits,
          recipientSats: Number(r.send),
          feeSats,
          remainingInputs,
        },
      };
    }
    const shortfall = floor - feeSats;
    if (round >= 3 || bumped + shortfall > txcFeeFloorBumpCap(real))
      throw new Error("The TXC network fee came out below the network minimum, so nothing was sent.");
    feeSats += shortfall;
    bumped += shortfall;
  }
}
