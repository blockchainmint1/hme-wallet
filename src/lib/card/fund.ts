/**
 * Load a tap card from the main wallet in one transaction: TSD (an Omni
 * simple send to the pocket) and fee TXC delivered as several separate coins
 * (see txc-parts.ts), signed here with the wallet's own keys and broadcast
 * through the shared TXC journal.
 *
 * Omni takes the token sender from the FIRST input, so when TSD is included
 * the first coin spent belongs to the address that holds it; the other coins
 * can come from anywhere in the wallet.
 */
import type { BIP32Interface } from "bip32";
import type { AccountSnapshot, AccountUtxo } from "@/lib/txc/scan";
import { buildAndSignTx, DUST_SATS } from "@/lib/txc/wallet";
import { actualFee, assertSaneFee, verifyPrevout, type VerifiedPrevout } from "@/lib/txc/prevout-check";
import { address as addressLib } from "bitcoinjs-lib";
import { TXC_NETWORK } from "@/lib/txc/network";
import { txcVsizeFor } from "@/lib/txc/fees";
import { broadcastTx } from "@/lib/txc/mempool";
import { DERIVATION_PATHS, scriptKindOf, type DerivationKind } from "@/lib/txc/network";
import { filterReserved, reserveOutpoints } from "@/lib/txc/spent-outpoints";
import { buildSimpleSendPayload } from "@/lib/txc/tokens";
import { pickOmniSender, type PerAddressTokenBalances } from "@/lib/txc/omni-sender";
import { TSD_PROPERTY_ID } from "@/lib/cashout/tsd";
import { splitSats, txcPartsFor } from "./txc-parts";

/** Omni reference-output dust, matching the send screen. */
export const OMNI_DUST_SATS = DUST_SATS;

/** The outputs one funding transaction pays to the pocket, and its token payload. */
export function fundOutputs(
  pocket: string,
  tsdUnits: bigint,
  txcSats: number,
): { outputs: { address: string; valueSats: number }[]; opReturnData?: Uint8Array } {
  if (!/^T/.test(pocket)) throw new Error("Card pockets are T… addresses");
  if (tsdUnits < 0n || !Number.isSafeInteger(txcSats) || txcSats < 0) throw new Error("Invalid amount");
  if (tsdUnits === 0n && txcSats === 0) throw new Error("Enter an amount");
  if (txcSats > 0 && txcSats < DUST_SATS)
    throw new Error(`Send at least ${DUST_SATS / 1e8} TXC`);
  const outputs =
    txcSats > 0
      ? splitSats(txcSats, txcPartsFor(txcSats)).map((valueSats) => ({ address: pocket, valueSats }))
      : [{ address: pocket, valueSats: OMNI_DUST_SATS }];
  return tsdUnits > 0n
    ? { outputs, opReturnData: buildSimpleSendPayload(TSD_PROPERTY_ID, tsdUnits) }
    : { outputs };
}

function kindFromPath(path: string): DerivationKind | null {
  for (const [kind, prefix] of Object.entries(DERIVATION_PATHS))
    if (path.startsWith(prefix + "/")) return kind as DerivationKind;
  return null;
}

export type FundPlan = {
  inputs: AccountUtxo[];
  outputs: { address: string; valueSats: number }[];
  opReturnData?: Uint8Array;
  changeAddress: string;
  feeSats: number;
};

/** Choose the coins, in Omni order, and size the fee. Pure: no keys, no network. */
export function planFunding(args: {
  snapshot: AccountSnapshot;
  walletKind: DerivationKind;
  perAddr: PerAddressTokenBalances | null | undefined;
  pocket: string;
  tsdUnits: bigint;
  txcSats: number;
  feeRate: number;
}): FundPlan {
  const { snapshot, walletKind, pocket, tsdUnits, txcSats, feeRate } = args;
  const { outputs, opReturnData } = fundOutputs(pocket, tsdUnits, txcSats);
  const spendable = filterReserved(snapshot.utxos).sort((a, b) => b.value - a.value);
  let ordered = spendable;
  let changeAddress = snapshot.nextChangeAddress;
  if (tsdUnits > 0n) {
    const own = [...snapshot.external, ...snapshot.internal].map((d) => d.address);
    const sender = pickOmniSender(own, args.perAddr, TSD_PROPERTY_ID, tsdUnits);
    if (!sender) throw new Error("No single address in this wallet holds that much TSD.");
    const holder = spendable.filter((u) => u.address === sender);
    if (holder.length === 0)
      throw new Error(
        "The address holding your TSD has no TXC to pay the fee yet. Open Send, choose TSD and send from there: it funds that address first.",
      );
    ordered = [...holder, ...spendable.filter((u) => u.address !== sender)];
    // TXC change returns to the holder so it keeps fee money for the next transfer.
    changeAddress = sender;
  }
  const needed = outputs.reduce((s, o) => s + o.valueSats, 0);
  const inputs: AccountUtxo[] = [];
  let acc = 0;
  let feeSats = 0;
  for (const u of ordered) {
    inputs.push(u);
    acc += u.value;
    const vsize = txcVsizeFor(
      inputs.map((i) => scriptKindOf(i.kind ?? walletKind)),
      [...outputs.map((o) => o.address), changeAddress],
      opReturnData?.length ?? 0,
    );
    feeSats = Math.ceil(vsize * feeRate);
    if (acc >= needed + feeSats) break;
  }
  if (acc < needed + feeSats) throw new Error("Not enough TXC in this wallet to load the card.");
  return { inputs, outputs, opReturnData, changeAddress, feeSats };
}

/**
 * The fee a signed funding transaction really pays, from each coin's raw
 * previous transaction rather than the wallet scan's metadata. Legacy coins
 * carry that transaction; a segwit coin carries only its script and value,
 * which the shared builder already uses, so only legacy coins can be fully
 * verified here and a funding plan is refused if any coin cannot be.
 */
export function verifyFundingFee(hex: string, inputs: readonly AccountUtxo[], intendedFeeSats: number): void {
  const prevouts: VerifiedPrevout[] = inputs.map((u) => {
    if (!u.nonWitnessUtxoHex)
      throw new Error("A coin in this transfer cannot be verified against its transaction, so nothing was sent.");
    return verifyPrevout(u.txid, u.vout, u.nonWitnessUtxoHex, {
      script: new Uint8Array(addressLib.toOutputScript(u.address, TXC_NETWORK)),
      value: u.value,
    });
  });
  const real = actualFee(hex, prevouts);
  assertSaneFee({ feeSats: real.feeSats, vsize: real.vsize, intendedFeeSats });
}

/** Sign and broadcast a plan. Returns the txid. */
export async function sendFunding(
  plan: FundPlan,
  root: BIP32Interface,
  walletKind: DerivationKind,
  changeIndex: number,
): Promise<{ txid: string; feeSats: number }> {
  const built = buildAndSignTx({
    root,
    kind: walletKind,
    inputs: plan.inputs,
    outputs: plan.outputs,
    changeAddress: plan.changeAddress,
    changeIndex,
    feeSats: plan.feeSats,
    opReturnData: plan.opReturnData,
  });
  // The shared builder may add dust change to the fee; what it reports is what must be paid, and no more.
  verifyFundingFee(built.hex, plan.inputs, built.feeSats);
  const txid = await broadcastTx(built.hex);
  reserveOutpoints(plan.inputs.map((u) => ({ txid: u.txid, vout: u.vout })));
  return { txid, feeSats: built.feeSats };
}
