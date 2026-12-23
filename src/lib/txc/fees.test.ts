import { describe, expect, it } from "vitest";
import { txcFeeRate } from "./fees";

describe("txcFeeRate", () => {
  it("pays 1 sat/vB when the network asks for 1", () => {
    expect(txcFeeRate({ fastestFee: 1, halfHourFee: 1, hourFee: 1, minimumFee: 1 })).toBe(1);
  });
  it("follows a higher estimate for the chosen speed", () => {
    expect(txcFeeRate({ fastestFee: 12, halfHourFee: 7, hourFee: 3, minimumFee: 1 }, "fastestFee")).toBe(12);
    expect(txcFeeRate({ fastestFee: 12, halfHourFee: 7, hourFee: 3, minimumFee: 1 }, "hourFee")).toBe(3);
  });
  it("never goes below the node's reported minimum", () => {
    expect(txcFeeRate({ hourFee: 1, minimumFee: 4 }, "hourFee")).toBe(4);
  });
  it("rounds fractional rates up to whole sats", () => {
    expect(txcFeeRate({ halfHourFee: 1.2, minimumFee: 1 })).toBe(2);
  });
  it("falls back to 10 sat/vB when the estimate is missing or broken", () => {
    expect(txcFeeRate(null)).toBe(10);
    expect(txcFeeRate({ halfHourFee: Number.NaN, minimumFee: 0 })).toBe(10);
  });
});

import { payments, Psbt, Transaction } from "bitcoinjs-lib";
import * as ecc from "@bitcoinerlab/secp256k1";
import { buildAndSignTx, deriveAddress, rootFromSeed, txcFeeFloorBumpCap } from "./wallet";
import { DERIVATION_PATHS, TXC_NETWORK, type ScriptKind } from "./network";
import { txcOutputVbytes, txcVsizeFor, TXC_INPUT_VB } from "./fees";

describe("buildAndSignTx fee floor", () => {
  const root = rootFromSeed(new Uint8Array(64).fill(7));
  const own = deriveAddress(root, "bip84", 0, 0);
  const script = payments.p2wpkh({ pubkey: own.pubkey, network: TXC_NETWORK }).output!;
  const hex = Array.from(script, (b) => b.toString(16).padStart(2, "0")).join("");
  const args = (feeSats: number) => ({
    root,
    kind: "bip84" as const,
    inputs: [{ txid: "11".repeat(32), vout: 0, value: 1_000_000, witnessScriptHex: hex, change: 0 as const, index: 0 }],
    outputs: [{ address: deriveAddress(root, "bip84", 0, 1).address, valueSats: 500_000 }],
    changeAddress: deriveAddress(root, "bip84", 1, 0).address,
    changeIndex: 0,
    feeSats,
  });

  it("refuses a fee far below 1 sat per vbyte of the signed size", () => {
    expect(() => buildAndSignTx(args(100))).toThrow(/below the network minimum/);
  });
  it("accepts 1 sat/vB when the estimate matches the signed size", () => {
    const built = buildAndSignTx(args(11 + 68 + 31 * 2));
    expect(built.feeSats).toBe(141);
  });
  it("tops a slightly short fee up to the floor from change instead of refusing", () => {
    const built = buildAndSignTx(args(135));
    expect(built.feeSats).toBe(141);
    expect(built.changeSats).toBe(1_000_000 - 500_000 - 141);
  });
  it("never bumps by more than the small estimation-error allowance", () => {
    const cap = txcFeeFloorBumpCap(141);
    expect(cap).toBeLessThan(30);
    expect(() => buildAndSignTx(args(141 - cap - 1))).toThrow(/below the network minimum/);
  });
});

describe("txcVsizeFor (ticket #02fea3e1: 214 vB estimate, 215 vB signed)", () => {
  const root = rootFromSeed(new Uint8Array(64).fill(3));
  const legacyTo = deriveAddress(root, "bip44", 0, 7).address;
  const segwitTo = deriveAddress(root, "bip84", 0, 7).address;

  it("sizes an output by its destination script, not the wallet's own type", () => {
    expect(txcOutputVbytes(legacyTo)).toBe(34);
    expect(txcOutputVbytes(segwitTo)).toBe(31);
    expect(txcOutputVbytes(deriveAddress(root, "bip49", 0, 7).address)).toBe(32);
    expect(txcOutputVbytes("not an address")).toBe(34);
  });

  it("a segwit wallet paying a legacy address at 1 sat/vB now clears the floor", () => {
    expect(txcVsizeFor(["bip84"], [legacyTo, legacyTo])).toBe(11 + 69 + 34 + 34);
  });

  /** Sign a real transaction of this shape and return its virtual size. */
  function signedVsize(kinds: ScriptKind[], outs: string[], salt: number): number {
    const psbt = new Psbt({ network: TXC_NETWORK, maximumFeeRate: 10_000_000 });
    const nodes = kinds.map((k, i) => root.derivePath(`${DERIVATION_PATHS[k]}/0/${salt * 10 + i}`));
    kinds.forEach((k, i) => {
      const node = nodes[i];
      const hash = new Uint8Array(32).fill((salt + i) % 250 + 1);
      if (k === "bip84") {
        const p = payments.p2wpkh({ pubkey: node.publicKey, network: TXC_NETWORK });
        psbt.addInput({ hash, index: 0, witnessUtxo: { script: p.output!, value: 1_000_000n } });
      } else if (k === "bip49") {
        const inner = payments.p2wpkh({ pubkey: node.publicKey, network: TXC_NETWORK });
        const p = payments.p2sh({ redeem: inner, network: TXC_NETWORK });
        psbt.addInput({ hash, index: 0, witnessUtxo: { script: p.output!, value: 1_000_000n }, redeemScript: inner.output });
      } else {
        const p = payments.p2pkh({ pubkey: node.publicKey, network: TXC_NETWORK });
        const prev = new Transaction();
        prev.addInput(hash, 0);
        prev.addOutput(p.output!, 1_000_000n);
        psbt.addInput({ hash: prev.getId(), index: 0, nonWitnessUtxo: prev.toBuffer() });
      }
    });
    for (const o of outs) psbt.addOutput({ address: o, value: 100_000n });
    nodes.forEach((node, i) =>
      psbt.signInput(i, { publicKey: node.publicKey, sign: (h) => ecc.sign(h, node.privateKey!) }),
    );
    psbt.finalizeAllInputs();
    return psbt.extractTransaction().virtualSize();
  }

  const shapes: [ScriptKind[], string[]][] = [
    [["bip84"], [legacyTo, legacyTo]],
    [["bip84", "bip84"], [legacyTo, legacyTo]],
    [["bip84"], [segwitTo, segwitTo]],
    [["bip49"], [legacyTo, legacyTo]],
    [["bip49", "bip49"], [legacyTo, segwitTo]],
    [["bip44"], [legacyTo, legacyTo]],
    [["bip44", "bip84"], [legacyTo, legacyTo]],
  ];
  it.each(shapes)("estimate is never below the signed size: inputs %j", (kinds, outs) => {
    const est = txcVsizeFor(kinds, outs);
    for (let salt = 0; salt < 40; salt++) {
      const real = signedVsize(kinds, outs, salt);
      expect(real).toBeLessThanOrEqual(est);
      // and not wastefully high: within the per-input signature slack
      expect(est - real).toBeLessThanOrEqual(2 * kinds.length + 1);
    }
  });

  it("input table is the worst case per script type", () => {
    expect(TXC_INPUT_VB).toEqual({ bip84: 69, bip49: 92, bip44: 149 });
  });
});
