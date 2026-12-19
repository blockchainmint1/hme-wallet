import { describe, expect, it } from "vitest";
import { Psbt, payments, Transaction } from "bitcoinjs-lib";
import { rootFromSeed } from "@/lib/txc/wallet";
import { TXC_NETWORK } from "@/lib/txc/network";
import { deriveVaultAddress } from "./derive";
import { mergeRefreshedPairing, parsePairing, vaultCan, type VaultPairing } from "./pairing";
import type { VaultUtxo } from "./scan";
import { buildTsdGatherPsbt } from "./tsd-gather";
import {
  buildFeeSplitPsbt,
  feeCoinCovers,
  GATHER_BATCH_MAX_ITEMS,
  GATHER_BATCH_MAX_TEXT,
  gatherBatchText,
  gatherItemFits,
  gatherRequestHash,
  planGatherFeeCoins,
  verifyFeeSplitSigned,
  verifyGatherBatchReply,
  type GatherBatchItem,
} from "./tsd-gather-batch";

const root = rootFromSeed(new Uint8Array(32).fill(7));
const xpub = root.derivePath("m/44'/696969'/0'").neutered().toBase58();
const pairing: VaultPairing = {
  v: 1,
  fp: Buffer.from(root.fingerprint).toString("hex"),
  pairedAt: 0,
  chains: { txc: { "44": xpub } },
};
let nonce = 0;
/** A coin on receive address #index; `extraOutputs` pads its previous transaction like a wide split. */
function coin(index: number, value: number, extraOutputs = 0) {
  const a = deriveVaultAddress(pairing, "txc", 44, 0, index);
  const script = payments.p2pkh({ pubkey: a.pubkey, network: TXC_NETWORK }).output!;
  const prev = new Transaction();
  const seed = new Uint8Array(32);
  new DataView(seed.buffer).setUint32(0, ++nonce);
  prev.addInput(seed, 0);
  prev.addOutput(script, BigInt(value));
  for (let i = 0; i < extraOutputs; i++) prev.addOutput(script, 12_345n);
  const u: VaultUtxo = { ...a, txid: prev.getId(), vout: 0, value };
  return { a, u, hex: { [`${u.txid}:0`]: prev.toHex() } };
}
const addr0 = deriveVaultAddress(pairing, "txc", 44, 0, 0);

function sign(psbtBase64: string) {
  const psbt = Psbt.fromBase64(psbtBase64, { network: TXC_NETWORK });
  psbt.data.inputs.forEach((input, i) =>
    psbt.signInput(i, root.derivePath(input.bip32Derivation![0]!.path)),
  );
  psbt.finalizeAllInputs();
  return psbt.extractTransaction();
}
/** One gather item: a 10,000-sat holder coin plus one #0 fee coin. */
function item(index: number, wide = 0): GatherBatchItem {
  const marker = coin(index, 10_000);
  const fee = coin(0, 20_000, wide);
  const b = buildTsdGatherPsbt({
    pairing,
    index,
    balance: "400",
    feeRate: 1,
    holderInputs: [marker.u],
    feeInputs: [fee.u],
    prevTxHex: { ...marker.hex, ...fee.hex },
  });
  return { index, psbtBase64: b.psbtBase64, feeSats: b.intent.feeSats };
}
const reply = (
  requestText: string,
  items: GatherBatchItem[],
  edit?: (o: Record<string, unknown>) => void,
) => {
  const o: Record<string, unknown> = {
    format: "hm-tsd-signed-batch",
    v: 1,
    requestHash: gatherRequestHash(requestText),
    items: items.map((i) => {
      const tx = sign(i.psbtBase64);
      return { txid: tx.getId(), tx: Buffer.from(tx.toHex(), "hex").toString("base64") };
    }),
  };
  edit?.(o);
  return JSON.stringify(o);
};

describe("Vault TSD gather groups: capability switch", () => {
  it("adds Vault's advertised capability on re-pairing without replacing wallet keys", () => {
    const base = { hmvault: 1, fp: pairing.fp, txc: { "44": xpub } };
    const current = parsePairing(JSON.stringify(base));
    const fresh = parsePairing(JSON.stringify({ ...base, caps: ["tsd-gather"] }));
    const merged = mergeRefreshedPairing(current, fresh);
    expect(vaultCan(merged, "tsd-gather")).toBe(true);
    expect(merged.chains).toEqual(current.chains);
    expect(merged.fp).toBe(current.fp);
    expect(merged.pairedAt).toBe(current.pairedAt);
    expect(parsePairing(JSON.stringify({ ...base, caps: ["tsd-gather-batch"] })).caps).toBeUndefined();
    expect(() => mergeRefreshedPairing(current, { ...fresh, fp: "ffffffff" })).toThrow("different Vault");
  });
  it("stays off unless the Vault pairing advertises it", () => {
    const base = { hmvault: 1, fp: pairing.fp, txc: { "44": xpub } };
    expect(vaultCan(parsePairing(JSON.stringify(base)), "tsd-gather")).toBe(false);
    expect(
      vaultCan(
        parsePairing(JSON.stringify({ ...base, caps: ["sweep-batch"] })),
        "tsd-gather",
      ),
    ).toBe(false);
    expect(
      vaultCan(
        parsePairing(JSON.stringify({ ...base, caps: ["tsd-gather"] })),
        "tsd-gather",
      ),
    ).toBe(true);
  });
});

describe("Vault TSD gather groups: fee coins", () => {
  it("gives no #0 coin to a holder that pays its own fee", () => {
    const plan = planGatherFeeCoins({
      holders: [{ index: 3, inputs: [coin(3, 50_000).u] }],
      addr0: [],
      feeRate: 1,
    });
    expect(plan).toMatchObject({ selfPaying: [3], needy: [], split: null });
  });
  it("uses existing confirmed #0 coins, one per holder, before asking for a split", () => {
    const holders = [1, 2].map((index) => ({ index, inputs: [coin(index, 10_000).u] }));
    const plan = planGatherFeeCoins({
      holders,
      addr0: [coin(0, 30_000).u, coin(0, 40_000).u],
      feeRate: 1,
    });
    expect(plan.needy).toEqual([1, 2]);
    expect(plan.split).toBeNull();
    expect(plan.usable.map((u) => u.value)).toEqual([30_000, 40_000]);
  });
  it("splits one large #0 coin into exactly the missing fee coins and returns the rest to #0", () => {
    const holders = [1, 2, 3].map((index) => ({ index, inputs: [coin(index, 10_000).u] }));
    const ready = coin(0, 30_000);
    const big = coin(0, 5_000_000);
    const plan = planGatherFeeCoins({ holders, addr0: [ready.u, big.u], feeRate: 1 });
    // The untouched 30,000 coin serves one holder; two new coins are made.
    expect(plan.usable).toEqual([ready.u]);
    expect(plan.split).toMatchObject({ inputs: [big.u], outputs: 2 });
    const s = plan.split!;
    expect(2 * plan.coinSats + s.changeSats + s.feeSats).toBe(5_000_000);
    expect(s.feeSats).toBe(10 + 149 + 3 * 34);
    // A new coin still covers the gather if the fee rate doubles before the group is signed.
    expect(feeCoinCovers(holders[0]!.inputs, { ...big.u, value: plan.coinSats }, 2)).toBe(true);

    const built = buildFeeSplitPsbt({ pairing, plan, prevTxHex: big.hex });
    const psbt = Psbt.fromBase64(built.psbtBase64, { network: TXC_NETWORK });
    expect(psbt.txOutputs.map((o) => o.address)).toEqual([
      addr0.address,
      addr0.address,
      addr0.address,
    ]);
    expect(psbt.txOutputs.map((o) => o.value)).toEqual([
      BigInt(plan.coinSats),
      BigInt(plan.coinSats),
      BigInt(s.changeSats),
    ]);
    expect(psbt.data.outputs.every((o) => o.bip32Derivation?.[0]?.path === addr0.path)).toBe(true);
    const tx = sign(built.psbtBase64);
    expect(verifyFeeSplitSigned(tx.toHex(), built.psbtBase64)).toBe(tx.getId());
    tx.outs[0]!.value += 1n;
    expect(() => verifyFeeSplitSigned(tx.toHex(), built.psbtBase64)).toThrow(/does not match/);
  });
  it("leaves holders with no coin or too many coins to the one-by-one flow, and refuses an underfunded #0", () => {
    const many = Array.from({ length: 10 }, () => coin(5, 1_000).u);
    const plan = planGatherFeeCoins({
      holders: [
        { index: 4, inputs: [] },
        { index: 5, inputs: many },
      ],
      addr0: [],
      feeRate: 1,
    });
    expect(plan).toMatchObject({ skipped: [4, 5], needy: [], split: null });
    expect(() =>
      planGatherFeeCoins({
        holders: [{ index: 1, inputs: [coin(1, 10_000).u] }],
        addr0: [coin(0, 5_000).u],
        feeRate: 1,
      }),
    ).toThrow(/Address #0 needs about/);
    expect(() =>
      planGatherFeeCoins({
        holders: [
          { index: 1, inputs: [] },
          { index: 1, inputs: [] },
        ],
        addr0: [],
        feeRate: 1,
      }),
    ).toThrow(/twice/);
  });
});

describe("Vault TSD gather groups: request", () => {
  it("is sized by request length, under Vault's 32,768 characters and 20 payments", () => {
    // Fee coins cut from one wide split carry a large previous transaction each.
    const wide: GatherBatchItem[] = [];
    for (let index = 1; index <= 30; index++) {
      const next = item(index, 46);
      if (!gatherItemFits(pairing.fp, wide, next)) break;
      wide.push(next);
    }
    expect(wide.length).toBeGreaterThan(1);
    expect(wide.length).toBeLessThan(GATHER_BATCH_MAX_ITEMS);
    expect(
      gatherBatchText(
        pairing.fp,
        wide.map((i) => i.psbtBase64),
      ).length,
    ).toBeLessThanOrEqual(GATHER_BATCH_MAX_TEXT);

    const small: GatherBatchItem[] = [];
    for (let index = 1; index <= 30; index++) {
      const next = item(index);
      if (!gatherItemFits(pairing.fp, small, next)) break;
      small.push(next);
    }
    expect(small).toHaveLength(GATHER_BATCH_MAX_ITEMS);
    expect(
      JSON.parse(
        gatherBatchText(
          pairing.fp,
          small.map((i) => i.psbtBase64),
        ),
      ),
    ).toMatchObject({
      format: "hm-tsd-gather-batch",
      v: 1,
      coin: "TXC",
      fp: pairing.fp,
    });
  });
  it("refuses a holder or a coin twice and a fee above the per-payment limit", () => {
    const a = item(1);
    expect(() => gatherItemFits(pairing.fp, [a], { ...item(2), index: 1 })).toThrow(
      /appears twice/,
    );
    expect(() => gatherItemFits(pairing.fp, [a], { ...a, index: 2 })).toThrow(/same coin/);
    expect(() => gatherItemFits(pairing.fp, [], { ...a, feeSats: 2_000_001 })).toThrow(
      /per-payment limit/,
    );
  });
});

describe("Vault TSD gather groups: signed reply", () => {
  const items = [item(1), item(2), item(3)];
  const text = gatherBatchText(
    pairing.fp,
    items.map((i) => i.psbtBase64),
  );
  it("accepts a reply only when every payment matches its own request", () => {
    const out = verifyGatherBatchReply(reply(text, items), text, items);
    expect(out.map((o) => o.index)).toEqual([1, 2, 3]);
    expect(
      out.every(
        (o, n) =>
          Transaction.fromHex(o.hex).getId() === o.txid &&
          o.txid === sign(items[n]!.psbtBase64).getId(),
      ),
    ).toBe(true);
  });
  it("refuses a reply for another request, reordered, short, padded or with a wrong id", () => {
    const other = gatherBatchText(
      pairing.fp,
      items.slice(0, 2).map((i) => i.psbtBase64),
    );
    expect(() => verifyGatherBatchReply(reply(other, items), text, items)).toThrow(
      /different request/,
    );
    expect(() =>
      verifyGatherBatchReply(reply(text, [items[1]!, items[0]!, items[2]!]), text, items),
    ).toThrow(/Nothing was broadcast|does not match/);
    expect(() => verifyGatherBatchReply(reply(text, items.slice(0, 2)), text, items)).toThrow(
      /one payment per address/,
    );
    expect(() =>
      verifyGatherBatchReply(
        reply(text, items, (o) => {
          o["extra"] = 1;
        }),
        text,
        items,
      ),
    ).toThrow(/isn't a signed/);
    expect(() =>
      verifyGatherBatchReply(
        reply(text, items, (o) => {
          (o["items"] as { txid: string }[])[0]!.txid = "0".repeat(64);
        }),
        text,
        items,
      ),
    ).toThrow(/does not match its request/);
    expect(() => verifyGatherBatchReply("deadbeef", text, items)).toThrow(/isn't a signed/);
  });
  it("refuses the whole group when one payment's bytes were changed after signing", () => {
    const tampered = reply(text, items, (o) => {
      const list = o["items"] as { txid: string; tx: string }[];
      const tx = Transaction.fromBuffer(Buffer.from(list[2]!.tx, "base64"));
      tx.outs[1]!.value -= 1n;
      list[2] = { txid: tx.getId(), tx: Buffer.from(tx.toHex(), "hex").toString("base64") };
    });
    expect(() => verifyGatherBatchReply(tampered, text, items)).toThrow(/does not match/);
  });
});
