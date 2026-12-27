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
import { address as addressLib, Transaction } from "bitcoinjs-lib";
import { TXC_NETWORK } from "@/lib/txc/network";
import { txcVsizeFor } from "@/lib/txc/fees";
import { broadcastTx, getTxHexCached } from "@/lib/txc/mempool";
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
  if (new Set(spendable.map((u) => `${u.txid}:${u.vout}`)).size !== spendable.length)
    throw new Error("The wallet's coin list names a coin twice; refresh and try again.");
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
 * Each coin checked against its own raw previous transaction: id, output,
 * script (the address the wallet scan says it belongs to) and value. A coin
 * listed twice, or one without its transaction, refuses the lot.
 */
export function verifyPrevoutsOf(inputs: readonly AccountUtxo[]): VerifiedPrevout[] {
  const seen = new Set<string>();
  return inputs.map((u) => {
    const key = `${u.txid}:${u.vout}`;
    if (seen.has(key)) throw new Error("The same coin was listed twice, so nothing was sent.");
    seen.add(key);
    if (!u.nonWitnessUtxoHex) throw new Error("A coin in this transfer cannot be verified against its transaction, so nothing was sent.");
    return verifyPrevout(u.txid, u.vout, u.nonWitnessUtxoHex, {
      script: new Uint8Array(addressLib.toOutputScript(u.address, TXC_NETWORK)),
      value: u.value,
    });
  });
}

/**
 * Every coin a funding transaction would spend, verified before anything is
 * signed. Coins the wallet scan carried no raw transaction for (witness
 * coins) are fetched here, so legacy, witness and mixed wallets all get the
 * same check. A coin whose transaction cannot be fetched refuses the plan.
 */
export async function verifyFundingInputs(
  inputs: readonly AccountUtxo[],
  fetchHex: (txid: string) => Promise<string> = getTxHexCached,
): Promise<{ prevouts: VerifiedPrevout[]; inputs: AccountUtxo[] }> {
  const filled: AccountUtxo[] = [];
  for (const u of inputs) {
    let hex = u.nonWitnessUtxoHex;
    if (!hex) {
      try {
        hex = await fetchHex(u.txid);
      } catch {
        throw new Error("A coin in this transfer cannot be verified against its transaction, so nothing was sent.");
      }
    }
    filled.push({ ...u, nonWitnessUtxoHex: hex });
  }
  return { prevouts: verifyPrevoutsOf(filled), inputs: filled };
}

/**
 * The fee a signed funding transaction really pays, from the verified
 * previous outputs rather than the wallet scan's metadata, must be the one
 * the builder reported, and within the card ceilings.
 */
export function verifyFundingFee(hex: string, inputs: readonly AccountUtxo[], intendedFeeSats: number): void {
  const real = actualFee(hex, verifyPrevoutsOf(inputs));
  assertSaneFee({ feeSats: real.feeSats, vsize: real.vsize, intendedFeeSats });
}

/**
 * Verify, sign and broadcast a plan. Every coin is checked before the key is
 * touched; the signed bytes are checked again before they leave. Returns the
 * txid and the fee actually paid (the shared builder may add dust change to
 * the fee, so this can be a little more than the plan).
 */
export async function sendFunding(
  plan: FundPlan,
  root: BIP32Interface,
  walletKind: DerivationKind,
  changeIndex: number,
  io: { fetchHex?: (txid: string) => Promise<string>; broadcast?: (hex: string) => Promise<string>; beforeSign?: () => void } = {},
): Promise<{ txid: string; feeSats: number }> {
  const { inputs } = await verifyFundingInputs(plan.inputs, io.fetchHex);
  io.beforeSign?.();
  const built = buildAndSignTx({
    root,
    kind: walletKind,
    inputs,
    outputs: plan.outputs,
    changeAddress: plan.changeAddress,
    changeIndex,
    feeSats: plan.feeSats,
    opReturnData: plan.opReturnData,
  });
  // What the builder reports is what must be paid, and no more.
  verifyFundingFee(built.hex, inputs, built.feeSats);
  // The transaction must pay exactly the planned outputs and nothing else but change.
  const tx = Transaction.fromHex(built.hex);
  const paid = tx.outs.filter((o) => o.value > 0n).map((o) => ({ script: Buffer.from(o.script).toString("hex"), value: Number(o.value) }));
  for (const o of plan.outputs) {
    const script = Buffer.from(addressLib.toOutputScript(o.address, TXC_NETWORK)).toString("hex");
    const i = paid.findIndex((x) => x.script === script && x.value === o.valueSats);
    if (i < 0) throw new Error("The signed transfer does not pay what was planned, so nothing was sent.");
    paid.splice(i, 1);
  }
  const changeScript = Buffer.from(addressLib.toOutputScript(plan.changeAddress, TXC_NETWORK)).toString("hex");
  if (paid.some((x) => x.script !== changeScript)) throw new Error("The signed transfer pays an address that was not planned, so nothing was sent.");
  const txid = await (io.broadcast ?? broadcastTx)(built.hex);
  reserveOutpoints(plan.inputs.map((u) => ({ txid: u.txid, vout: u.vout })));
  return { txid, feeSats: built.feeSats };
}
