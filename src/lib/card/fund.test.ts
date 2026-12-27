import { describe, expect, it } from "vitest";
import type { AccountSnapshot, AccountUtxo } from "@/lib/txc/scan";
import { DUST_SATS } from "@/lib/txc/wallet";
import { fundOutputs, planFunding, sendFunding, verifyFundingFee, verifyFundingInputs } from "./fund";
import { payments, Psbt, Transaction } from "bitcoinjs-lib";
import * as ecc from "@bitcoinerlab/secp256k1";
import { TXC_NETWORK } from "@/lib/txc/network";
import { deriveAddress, rootFromSeed } from "@/lib/txc/wallet";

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

describe("every coin is verified before the key is touched (audit HME-NFC-008)", () => {
  const root = rootFromSeed(new Uint8Array(32).fill(9));
  const key = root.derive(0);
  const addr = payments.p2pkh({ pubkey: key.publicKey, network: TXC_NETWORK }).address!;
  const prev = new Transaction();
  prev.addInput(new Uint8Array(32).fill(2), 0);
  prev.addOutput(payments.p2pkh({ address: addr, network: TXC_NETWORK }).output!, 200_000n);
  const witnessCoin: AccountUtxo = { txid: prev.getId(), vout: 0, value: 200_000, address: addr, change: 0, index: 0, kind: "bip44" };
  it("fetches the raw transaction of a coin the scan carried none for, and verifies it", async () => {
    const fetched: string[] = [];
    const { prevouts, inputs } = await verifyFundingInputs([witnessCoin], async (txid) => (fetched.push(txid), prev.toHex()));
    expect(fetched).toEqual([prev.getId()]);
    expect(prevouts[0]!.value).toBe(200_000n);
    expect(inputs[0]!.nonWitnessUtxoHex).toBe(prev.toHex());
  });
  it("refuses when the transaction cannot be fetched, when the value is overstated, or when a coin repeats", async () => {
    await expect(verifyFundingInputs([witnessCoin], async () => { throw new Error("404"); })).rejects.toThrow("cannot be verified");
    await expect(verifyFundingInputs([{ ...witnessCoin, value: 250_000 }], async () => prev.toHex())).rejects.toThrow("value does not match");
    await expect(verifyFundingInputs([witnessCoin, witnessCoin], async () => prev.toHex())).rejects.toThrow("listed twice");
  });
  it("sendFunding verifies, then signs, then checks the signed bytes; the actual fee is what it reports", async () => {
    // The wallet's own first receive address, as the shared builder derives it.
    const own = deriveAddress(root, "bip44", 0, 0).address;
    const ownPrev = new Transaction();
    ownPrev.addInput(new Uint8Array(32).fill(3), 0);
    ownPrev.addOutput(payments.p2pkh({ address: own, network: TXC_NETWORK }).output!, 200_000n);
    const ownCoin: AccountUtxo = { txid: ownPrev.getId(), vout: 0, value: 200_000, address: own, change: 0, index: 0, kind: "bip44", nonWitnessUtxoHex: ownPrev.toHex() };
    const change = deriveAddress(root, "bip44", 1, 0).address;
    const snapshot: AccountSnapshot = {
      external: [{ index: 0, change: 0, path: "m/44'/696969'/0'/0/0", address: own, pubkey: new Uint8Array() }],
      internal: [],
      nextReceiveAddress: own,
      nextReceiveIndex: 1,
      nextChangeAddress: change,
      nextChangeIndex: 0,
      balanceSats: 200_000,
      utxos: [ownCoin],
    };
    const pocket = payments.p2pkh({ pubkey: root.derive(5).publicKey, network: TXC_NETWORK }).address!;
    const plan = planFunding({ snapshot, walletKind: "bip44", perAddr: null, pocket, tsdUnits: 0n, txcSats: 50_000, feeRate: 1 });
    const order: string[] = [];
    const r = await sendFunding(plan, root, "bip44", 0, {
      fetchHex: async () => (order.push("fetch"), ownPrev.toHex()),
      beforeSign: () => order.push("sign"),
      broadcast: async (hex) => (order.push("broadcast"), Transaction.fromHex(hex).getId()),
    });
    expect(order).toEqual(["sign", "broadcast"]); // the coin carried its hex; nothing fetched
    expect(r.feeSats).toBeGreaterThanOrEqual(plan.feeSats);
    expect(r.txid).toMatch(/^[0-9a-f]{64}$/);
  });
});
