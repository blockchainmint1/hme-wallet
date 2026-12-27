import { describe, expect, it } from "vitest";
import type { AccountSnapshot, AccountUtxo } from "@/lib/txc/scan";
import { DUST_SATS } from "@/lib/txc/wallet";
import { fundOutputs, planFunding, verifyFundingFee } from "./fund";
import { payments, Psbt, Transaction } from "bitcoinjs-lib";
import * as ecc from "@bitcoinerlab/secp256k1";
import { TXC_NETWORK } from "@/lib/txc/network";
import { rootFromSeed } from "@/lib/txc/wallet";

const POCKET = "TKh8nXKf5fThMpukgcp9Ujk2SDpP8dMx9q";
const HOLDER = "TXYS4a6Xr9n3GjMkBmcGLDo6V2DTDBx3Lb";
const OTHER = "TMsVokbQ1Z8qTsmsDxZZZrN7sCzu5cq2qv";
const CHANGE = "TNnB6vnpcYrzZ3a2k9T8oFVEx9r5Nf1tpa";

const coin = (address: string, value: number, i: number): AccountUtxo => ({
  txid: `${i.toString(16).padStart(2, "0")}`.repeat(32),
  vout: 0,
  value,
  address,
  change: 0,
  index: i,
  kind: "bip44",
  nonWitnessUtxoHex: "00",
});
const snapshot = (utxos: AccountUtxo[]): AccountSnapshot => ({
  external: [HOLDER, OTHER].map((address, index) => ({ index, change: 0, path: `m/44'/696969'/0'/0/${index}`, address, pubkey: new Uint8Array() })),
  internal: [],
  nextReceiveAddress: OTHER,
  nextReceiveIndex: 2,
  nextChangeAddress: CHANGE,
  nextChangeIndex: 0,
  balanceSats: utxos.reduce((s, u) => s + u.value, 0),
  utxos,
});

describe("what one funding transaction pays the card", () => {
  it("TXC arrives as several coins, TSD rides on the first", () => {
    const r = fundOutputs(POCKET, 100_00000000n, 50_000_000);
    expect(r.outputs).toHaveLength(8);
    expect(r.outputs.every((o) => o.address === POCKET)).toBe(true);
    expect(r.outputs.reduce((s, o) => s + o.valueSats, 0)).toBe(50_000_000);
    expect(r.opReturnData).toBeInstanceOf(Uint8Array);
  });
  it("TSD alone needs only the Omni reference dust; a small TXC amount stays one coin", () => {
    expect(fundOutputs(POCKET, 5n, 0).outputs).toEqual([{ address: POCKET, valueSats: DUST_SATS }]);
    expect(fundOutputs(POCKET, 0n, 150_000)).toEqual({ outputs: [{ address: POCKET, valueSats: 150_000 }] });
  });
  it("refuses nothing, dust, and non-T addresses", () => {
    expect(() => fundOutputs(POCKET, 0n, 0)).toThrow("Enter an amount");
    expect(() => fundOutputs(POCKET, 0n, DUST_SATS - 1)).toThrow("at least");
    expect(() => fundOutputs("txc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", 1n, 0)).toThrow("T…");
  });
});

describe("choosing the wallet's coins", () => {
  it("TXC only: biggest coins first, change to the wallet's next change address", () => {
    const plan = planFunding({
      snapshot: snapshot([coin(OTHER, 2_000_000, 1), coin(HOLDER, 300_000, 2)]),
      walletKind: "bip44",
      perAddr: null,
      pocket: POCKET,
      tsdUnits: 0n,
      txcSats: 1_000_000,
      feeRate: 1,
    });
    expect(plan.inputs.map((u) => u.address)).toEqual([OTHER]);
    expect(plan.changeAddress).toBe(CHANGE);
    expect(plan.feeSats).toBeGreaterThan(0);
  });
  it("with TSD: the first coin belongs to the address holding the TSD, and its change returns there", () => {
    const plan = planFunding({
      snapshot: snapshot([coin(OTHER, 2_000_000, 1), coin(HOLDER, 300_000, 2)]),
      walletKind: "bip44",
      perAddr: { [HOLDER]: { 39: "10000000000" }, [OTHER]: { 39: "0" } },
      pocket: POCKET,
      tsdUnits: 50_00000000n,
      txcSats: 1_000_000,
      feeRate: 1,
    });
    expect(plan.inputs[0]!.address).toBe(HOLDER);
    expect(plan.inputs.map((u) => u.address)).toEqual([HOLDER, OTHER]);
    expect(plan.changeAddress).toBe(HOLDER);
    expect(plan.opReturnData).toBeDefined();
  });
  it("says so when no address holds enough TSD, or the holder has no fee coin", () => {
    const base = { snapshot: snapshot([coin(OTHER, 2_000_000, 1)]), walletKind: "bip44" as const, pocket: POCKET, tsdUnits: 50_00000000n, txcSats: 0, feeRate: 1 };
    expect(() => planFunding({ ...base, perAddr: { [HOLDER]: { 39: "100" } } })).toThrow("holds that much TSD");
    expect(() => planFunding({ ...base, perAddr: { [HOLDER]: { 39: "10000000000" } } })).toThrow("no TXC to pay the fee");
  });
  it("refuses when the wallet cannot cover amount plus fee", () => {
    expect(() =>
      planFunding({ snapshot: snapshot([coin(OTHER, 1_000_000, 1)]), walletKind: "bip44", perAddr: null, pocket: POCKET, tsdUnits: 0n, txcSats: 1_000_000, feeRate: 1 }),
    ).toThrow("Not enough TXC");
  });
});

describe("the fee a signed funding transaction really pays", () => {
  const root = rootFromSeed(new Uint8Array(32).fill(8));
  const key = root.derive(0);
  const addr = payments.p2pkh({ pubkey: key.publicKey, network: TXC_NETWORK }).address!;
  const pocket = payments.p2pkh({ pubkey: root.derive(2).publicKey, network: TXC_NETWORK }).address!;
  const prev = new Transaction();
  prev.addInput(new Uint8Array(32).fill(1), 0);
  prev.addOutput(payments.p2pkh({ address: addr, network: TXC_NETWORK }).output!, 200_000n);
  const input: AccountUtxo = { txid: prev.getId(), vout: 0, value: 200_000, address: addr, change: 0, index: 0, kind: "bip44", nonWitnessUtxoHex: prev.toHex() };
  const sign = (out: number) => {
    const psbt = new Psbt({ network: TXC_NETWORK, maximumFeeRate: 10_000_000 });
    psbt.addInput({ hash: prev.getId(), index: 0, nonWitnessUtxo: Buffer.from(prev.toHex(), "hex") });
    psbt.addOutput({ address: pocket, value: BigInt(out) });
    psbt.signInput(0, { publicKey: key.publicKey, sign: (h: Uint8Array) => ecc.sign(h, key.privateKey!) } as never);
    psbt.finalizeAllInputs();
    return psbt.extractTransaction().toHex();
  };
  it("passes when it is the planned fee", () => {
    expect(() => verifyFundingFee(sign(199_000), [input], 1_000)).not.toThrow();
  });
  it("refuses a fee that is not the planned one, or a coin whose metadata understates its value", () => {
    expect(() => verifyFundingFee(sign(198_000), [input], 1_000)).toThrow("not the fee that was planned");
    expect(() => verifyFundingFee(sign(199_000), [{ ...input, value: 150_000 }], 1_000)).toThrow("value does not match");
    expect(() => verifyFundingFee(sign(199_000), [{ ...input, nonWitnessUtxoHex: undefined }], 1_000)).toThrow("cannot be verified");
  });
});
