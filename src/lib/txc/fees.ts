/**
 * TEXITcoin fee-rate rule shared by every TXC payment (phone, desktop, APK,
 * extension, card service, Seeds pocket).
 *
 * The node relays and miners confirm transactions at 1 sat/vB (verified on
 * mempool.texitcoin.org, Nov 2026), so we follow the live estimate down to
 * that floor. Only when the estimate can't be fetched do we fall back to a
 * cautious 10 sat/vB, because guessing low then risks a rejected payment.
 */
import { address as btcAddress } from "bitcoinjs-lib";
import { TXC_NETWORK, type ScriptKind } from "./network";

const { toOutputScript } = btcAddress;

export const TXC_MIN_RELAY_SAT_VB = 1;
export const TXC_FALLBACK_FEE_RATE = 10;
/**
 * Worst-case vbytes for a legacy (P2PKH, compressed key) input. Signatures are
 * 71–73 bytes, so 148 can undercount by one byte and, at 1 sat/vB, leave the
 * fee one sat short of the relay minimum.
 */
export const TXC_P2PKH_INPUT_VB = 149;
/**
 * Worst-case vbytes for the segwit inputs. A P2WPKH input is 68.5 vbytes
 * with a 72-byte signature (68 with 71), P2SH-P2WPKH 91.5. Sizing them at 68
 * and 91 left two-input payments one vbyte short at 1 sat/vB, which the
 * signed-size floor then refused (ticket #02fea3e1, Dec 2026).
 */
export const TXC_P2WPKH_INPUT_VB = 69;
export const TXC_P2SH_P2WPKH_INPUT_VB = 92;
export const TXC_INPUT_VB: Readonly<Record<ScriptKind, number>> = Object.freeze({
  bip84: TXC_P2WPKH_INPUT_VB,
  bip49: TXC_P2SH_P2WPKH_INPUT_VB,
  bip44: TXC_P2PKH_INPUT_VB,
});
/** Version + input count + output count + locktime; one more for the segwit marker and flag. */
export const TXC_TX_OVERHEAD_VB = 10;
export const TXC_SEGWIT_OVERHEAD_VB = 11;
/** Output size when the address cannot be decoded: the largest common script (P2PKH). */
export const TXC_P2PKH_OUTPUT_VB = 34;

/**
 * Vbytes of one output paying `address`: 8 (value) + 1 (script length) + the
 * script itself, so 34 for a legacy T… address, 32 for P2SH and 31 for txc1.
 * Outputs used to be sized by the WALLET's own address type, which undercounts
 * by 3 vbytes for every legacy recipient paid from a segwit wallet.
 */
export function txcOutputVbytes(address: string): number {
  try {
    return 9 + toOutputScript(address.trim(), TXC_NETWORK).length;
  } catch {
    return TXC_P2PKH_OUTPUT_VB;
  }
}

/**
 * Worst-case virtual size of a TXC payment: one entry per input by its own
 * script type, one output per destination address (change included), plus an
 * optional data output (`opReturnDataBytes` is the payload without OP_RETURN).
 * Estimating high by a vbyte costs one base unit; estimating low costs the send.
 */
export function txcVsizeFor(
  inputKinds: readonly ScriptKind[],
  outputAddresses: readonly string[],
  opReturnDataBytes = 0,
): number {
  const overhead = inputKinds.some((k) => k !== "bip44") ? TXC_SEGWIT_OVERHEAD_VB : TXC_TX_OVERHEAD_VB;
  const inputs = inputKinds.reduce((sum, k) => sum + TXC_INPUT_VB[k], 0);
  const outputs = outputAddresses.reduce((sum, a) => sum + txcOutputVbytes(a), 0);
  // OP_RETURN (1) + push opcode (1, payloads under 76 bytes) + payload, as an output.
  const data = opReturnDataBytes > 0 ? 9 + 2 + opReturnDataBytes : 0;
  return overhead + inputs + outputs + data;
}

export type TxcFeeTier = "fastestFee" | "halfHourFee" | "hourFee";
type Estimates = Partial<Record<TxcFeeTier | "minimumFee", number>>;

const usable = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/** Whole sat/vB to pay for a tier: live estimate, never below the node's minimum or 1. */
export function txcFeeRate(est: Estimates | null | undefined, tier: TxcFeeTier = "halfHourFee"): number {
  if (!est) return TXC_FALLBACK_FEE_RATE;
  const picks = [est[tier], est.minimumFee].filter(usable);
  if (picks.length === 0) return TXC_FALLBACK_FEE_RATE;
  return Math.max(TXC_MIN_RELAY_SAT_VB, ...picks.map((n) => Math.ceil(n)));
}
