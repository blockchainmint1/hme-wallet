// HME-CORE-006: the fee an ordinary send pays is bound to authenticated
// previous outputs, never to an explorer's number.
import { describe, expect, it } from "vitest";
import { payments, Transaction } from "bitcoinjs-lib";
import { TXC_NETWORK, DERIVATION_PATHS } from "@/lib/txc/network";
import { rootFromSeed, buildAndSignTx as buildTxc, deriveAddress as deriveTxc } from "@/lib/txc/wallet";
import { buildAndSignTx as buildBtc, deriveAddress as deriveBtc } from "@/lib/btc/wallet";
import { buildAndSignTx as buildDoge, deriveAddress as deriveDoge } from "@/lib/doge/wallet";
import { BTC_NETWORK } from "@/lib/btc/network";
import { DOGE_NETWORK } from "@/lib/doge/network";

const root = rootFromSeed(new Uint8Array(32).fill(9));

function coin(address: string, network: typeof TXC_NETWORK, value: number, salt = 1): Transaction {
  const tx = new Transaction();
  tx.addInput(new Uint8Array(32).fill(salt), 0);
  tx.addOutput(payments.p2pkh({ address, network }).output!, BigInt(value));
  return tx;
}

describe("TXC legacy send binds fee to the previous transaction", () => {
  const me = deriveTxc(root, "bip44", 0, 0);
  const change = deriveTxc(root, "bip44", 1, 0);
  const to = deriveTxc(root, "bip44", 0, 5).address;
  const prev = coin(me.address, TXC_NETWORK, 1_000_000);
  const input = (value: number) => ({ txid: prev.getId(), vout: 0, value, nonWitnessUtxoHex: prev.toHex(), change: 0 as const, index: 0, kind: "bip44" as const });

  it("signs when the coin's value matches its transaction and pays exactly the planned fee", () => {
    const r = buildTxc({ root, kind: "bip44", inputs: [input(1_000_000)], outputs: [{ address: to, valueSats: 500_000 }], changeAddress: change.address, changeIndex: 0, feeSats: 1_000 });
    const tx = Transaction.fromHex(r.hex);
    const paid = 1_000_000n - tx.outs.reduce((s, o) => s + BigInt(o.value), 0n);
    expect(paid).toBe(1_000n);
  });

  it("refuses when the explorer understates the coin (the difference would become fee)", () => {
    expect(() =>
      buildTxc({ root, kind: "bip44", inputs: [input(600_000)], outputs: [{ address: to, valueSats: 500_000 }], changeAddress: change.address, changeIndex: 0, feeSats: 1_000 }),
    ).toThrow(/value does not match/);
  });

  it("refuses a coin that belongs to another key, a wrong txid and a duplicate coin", () => {
    const other = deriveTxc(root, "bip44", 0, 7);
    const foreign = coin(other.address, TXC_NETWORK, 1_000_000, 2);
    expect(() =>
      buildTxc({ root, kind: "bip44", inputs: [{ ...input(1_000_000), txid: foreign.getId(), nonWitnessUtxoHex: foreign.toHex() }], outputs: [{ address: to, valueSats: 500_000 }], changeAddress: change.address, changeIndex: 0, feeSats: 1_000 }),
    ).toThrow(/does not belong/);
    expect(() =>
      buildTxc({ root, kind: "bip44", inputs: [{ ...input(1_000_000), txid: "11".repeat(32) }], outputs: [{ address: to, valueSats: 500_000 }], changeAddress: change.address, changeIndex: 0, feeSats: 1_000 }),
    ).toThrow(/does not match its id/);
    expect(() =>
      buildTxc({ root, kind: "bip44", inputs: [input(1_000_000), input(1_000_000)], outputs: [{ address: to, valueSats: 500_000 }], changeAddress: change.address, changeIndex: 0, feeSats: 1_000 }),
    ).toThrow(/listed twice/);
  });

  it("refuses a witness coin whose script is not this key's", () => {
    const w = deriveTxc(root, "bip84", 0, 0);
    const wrongScript = payments.p2wpkh({ pubkey: deriveTxc(root, "bip84", 0, 1).pubkey, network: TXC_NETWORK }).output!;
    expect(() =>
      buildTxc({ root, kind: "bip84", inputs: [{ txid: "22".repeat(32), vout: 0, value: 1_000_000, witnessScriptHex: Buffer.from(wrongScript).toString("hex"), change: 0, index: 0 }], outputs: [{ address: w.address, valueSats: 500_000 }], changeAddress: change.address, changeIndex: 0, feeSats: 1_000 }),
    ).toThrow(/does not belong to this wallet's key/);
  });

  it("refuses an absurd planned fee even when the numbers are consistent", () => {
    const big = coin(me.address, TXC_NETWORK, 10_000_000, 3);
    expect(() =>
      buildTxc({ root, kind: "bip44", inputs: [{ ...input(10_000_000), txid: big.getId(), nonWitnessUtxoHex: big.toHex() }], outputs: [{ address: to, valueSats: 500_000 }], changeAddress: change.address, changeIndex: 0, feeSats: 6_000_000 }),
    ).toThrow(/unusually high/);
  });
  void DERIVATION_PATHS;
});

describe("BTC and DOGE legacy sends bind fee the same way", () => {
  it("BTC refuses an understated legacy coin", () => {
    const me = deriveBtc(root, "bip44", 0, 0);
    const prev = coin(me.address, BTC_NETWORK, 200_000);
    const to = deriveBtc(root, "bip44", 0, 3).address;
    const base = { root, kind: "bip44" as const, outputs: [{ address: to, valueSats: 100_000 }], changeAddress: deriveBtc(root, "bip44", 1, 0).address, changeIndex: 0, feeSats: 2_000 };
    expect(() => buildBtc({ ...base, inputs: [{ txid: prev.getId(), vout: 0, value: 150_000, nonWitnessUtxoHex: prev.toHex(), change: 0, index: 0 }] })).toThrow(/value does not match/);
    expect(() => buildBtc({ ...base, inputs: [{ txid: prev.getId(), vout: 0, value: 200_000, nonWitnessUtxoHex: prev.toHex(), change: 0, index: 0 }] })).not.toThrow();
  });
  it("DOGE refuses an understated legacy coin", () => {
    const me = deriveDoge(root, "bip44", 0, 0);
    const prev = coin(me.address, DOGE_NETWORK, 10_000_000_000);
    const to = deriveDoge(root, "bip44", 0, 3).address;
    const base = { root, kind: "bip44" as const, outputs: [{ address: to, valueSats: 5_000_000_000 }], changeAddress: deriveDoge(root, "bip44", 1, 0).address, changeIndex: 0, feeSats: 100_000_000 };
    expect(() => buildDoge({ ...base, inputs: [{ txid: prev.getId(), vout: 0, value: 8_000_000_000, nonWitnessUtxoHex: prev.toHex(), change: 0, index: 0 }] })).toThrow(/value does not match/);
    expect(() => buildDoge({ ...base, inputs: [{ txid: prev.getId(), vout: 0, value: 10_000_000_000, nonWitnessUtxoHex: prev.toHex(), change: 0, index: 0 }] })).not.toThrow();
  });
});
